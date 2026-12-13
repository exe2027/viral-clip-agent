// Verificador de subidas por cuenta (2026-12-04, orden del
// usuario: «Debe haber un verificador que vea si se están subiendo
// videos o no a las diferentes cuentas»).
//
// QUÉ HACE: por tenant × plataforma × idioma (los canales salen de
// las cuentas conectadas, igual que el contador «Hoy») dice cuántos
// vídeos se publicaron en las últimas 24 h, cuándo fue el último y
// hace cuánto, cuánto falta para el piso 3 y cuánto cabe hasta el
// tope 5 (por cola: clips y «sabías que» no compiten, cada una
// tiene su 3–5), cuánta cola publicable hay disponible y, si un
// canal está en cero o bajo el piso, el motivo exacto (sin material
// que pase el gate, credencial caída, cuota llena, jobs fallando).
//
// FUENTE ÚNICA: los publicados salen de computeDailyCounters, que a
// su vez usa countPublishedLast24h, la misma función del gate de
// publicación. El verificador nunca cuenta otra cosa que el gate.
//
// DÓNDE CORRE: solo, en el ciclo scheduled del Worker
// (maybeRunPublishHealthCheck, con throttle horario para no gastar
// cuota D1: el cron es cada 5 min y esto no necesita esa
// cadencia), y bajo demanda en GET /api/publish-health (misma
// sesión del panel; el tenant sale de la sesión, nunca del query).
// Cuando un canal lleva demasiado sin publicar o va a cerrar el
// día bajo el piso 3, primero intenta destrabar dentro de las
// reglas (el callback de index.ts encola lo publicable y dispara
// revalidación/generación por los caminos ya existentes, con sus
// throttles) y deja la alerta registrada en worker_events con la
// causa exacta. logWorkerEvent deduplica 6 h: una alerta por
// episodio, no una por ciclo.
//
// COSTE D1: computeDailyCounters (ya existía) + 1 consulta agregada
// de jobs + 1 de candidatos clips + 1 de «sabías que» listos, todo
// acotado con LIMIT. Una vez por hora y tenant.

import type { D1Database, Env } from "./cloudflare";
import type { Tenant } from "./auth";
import { computeDailyCounters, type ChannelCounter, type CounterQueueKind, type QueueCounter } from "./counters";
import {
  allVisiblePosted,
  effectiveSettings,
  sabiasQueToClipRow,
  getSettings,
  logWorkerEvent,
  saveSettings,
  santiagoDayKeyMs,
  santiagoWallToUtcMs,
  type ClipRow,
  type PanelPlatform,
  type SabiasQueRow,
} from "./db";
import {
  maybeAlertProjectedBelowSix,
  projectDayClose,
  type DayProjection,
  type MixAlertChannel,
  type MixNotifyResult,
} from "./daily-mix";
import { checkPostedVisibility, type VisibilityRunResult } from "./visibility";
import { publishGate, seoForPlatform } from "./gate";

/** Cada cuánto corre el verificador en el scheduled (2026-12-11,
 *  cuota D1 gratis): cada 2 h. El cron principal es cada 10 min y
 *  el espaciamiento entre publicaciones es 90–120 min, así que
 *  2 h detecta un canal parado sin gastar lecturas en cada
 *  ciclo; la alerta Telegram <6 sale en esta misma corrida, tras
 *  el intento de destrabado. */
export const PUBLISH_HEALTH_INTERVAL_MS = 2 * 3600 * 1000;
export const PUBLISH_HEALTH_LAST_KEY = "publish_health_last_at_ms";
/** Sin publicar más de esto (con cuota libre y sin jobs en curso)
 *  = canal parado: alerta. El espaciamiento normal es 90–180 min,
 *  así que 6 h sin subir no es cadencia, es un atasco. */
export const PUBLISH_HEALTH_STALE_MS = 6 * 3600 * 1000;
/** Colchón objetivo por idioma×formato: 3/día (mezcla 3+3) ×
 *  2 días. Generar solo para hoy dejaba la cola en cero mañana. */
export const BUFFER_TARGET_PER_QUEUE = 6;

export function gateReasonBucket(reason: string): string {
  const r = reason.toLowerCase();
  if (r.includes("seo")) return "seo";
  if (r.includes("subtítul") || r.includes("subtitul")) return "subtitulos";
  if (r.includes("viralidad") || r.includes("rescatado")) return "viralidad";
  if (r.includes("categoría") || r.includes("categoria")) return "categoria";
  if (r.includes("permiso")) return "permiso_streamer";
  if (r.includes("duración") || r.includes("duracion")) return "duracion";
  if (r.includes("retenido")) return "retenido_revision";
  if (r.includes("preview")) return "preview";
  if (r.includes("idioma") || r.includes("cuenta")) return "cuenta_idioma";
  return "gate_calidad";
}
/** Candidatos a evaluar por idioma al contar cola publicable.
 *  Acotado para D1; la Cola real es de cientos, no miles. */
const CLIP_CANDIDATE_LIMIT = 150; // 2026-12-11 cuota D1: antes 500 filas/idioma por corrida
/** Tope de escaneo paginado (2026-12-13): se pagina hasta que
 *  cada canal satura su conteo publicable o se agota la cola,
 *  con techo de filas escaneadas por idioma para la cuota D1. */
const CANDIDATE_MAX_SCANNED = 600;
/** Conteo publicable saturado por canal: por encima de 2× el
 *  colchón (6) el número exacto no cambia ninguna decisión
 *  (buffer, proyección y destrabado saturan antes). */
const PUBLISHABLE_COUNT_CAP = 12;

export type PublishHealthStatus = "ok" | "alerta" | "bloqueado" | "cuota_llena";

export interface QueueHealth extends QueueCounter {
  /** Material que pasa el gate y aún no tiene job en este canal. */
  publishable_queue: number;
  /** Jobs programados/en curso que ya van a salir por este canal. */
  scheduled_jobs: number;
  /** Jobs fallidos/borrador recientes (24 h) en este canal. */
  failed_jobs_24h: number;
  /** Último error de job en 24 h, si lo hay. */
  last_error: string | null;
  /** Publicados + programados: si ni así llega al piso 3, el día
   *  cierra bajo el mínimo salvo que entre material nuevo. */
  projected: number;
  /** Motivo exacto si está en cero o bajo el piso; null si va bien
   *  o si la cuota ya está llena (eso no es un fallo). */
  zero_reason: string | null;
}

export interface ChannelHealth {
  platform: PanelPlatform;
  language: "es" | "en";
  label: string;
  /** Bloqueo de cuenta (sin cuenta / credencial / día libre /
   *  calentamiento), el mismo literal del contador y del gate. */
  bloqueo: string | null;
  queues: Record<CounterQueueKind, QueueHealth>;
  total: QueueHealth;
  last_published_at_ms: number | null;
  last_published_ago_ms: number | null;
  status: PublishHealthStatus;
  alerts: string[];
  /** Día calendario Santiago (2026-12-11): publicados visibles
   *  hoy por cola (mezcla 3+3), programados de hoy y proyección
   *  de cierre contra el objetivo 6 (o tope efectivo menor). */
  day: {
    posted_today: number;
    scheduled_today: number;
    mix: { clips: number; sabias_que: number };
    projection: DayProjection;
  };
}

export interface PublishHealth {
  /** false si la consulta del día calendario falló: la
   *  proyección de cierre no es fiable y NO se alerta por
   *  Telegram con ella. */
  day_data_ok: boolean;
  /** true si alguna consulta D1 falló: los ceros son DESCONOCIDO,
   *  no «sin material» (auditoría 2026-12-04). */
  degraded: boolean;
  tenant: Tenant;
  checked_at_ms: number;
  window_hours: 24;
  channels: ChannelHealth[];
  alerts: string[];
  /** Colchón Fase 1: inventario futuro (publicable+programado,
   *  máximo entre canales del idioma = vídeos distintos aprox.)
   *  contra objetivo 6 = 3/día × 2 días por idioma×formato. */
  buffer: Record<string, { target: number; inventory: number; deficit: number }>;
  /** Embudo de rechazos de clips por idioma: candidatos
   *  evaluados con el gate real y motivos categorizados. */
  funnel: Record<string, { candidatos: number; publicables: number; rechazos: Record<string, number> }>;
  summary: {
    channels: number;
    ok: number;
    alerta: number;
    bloqueado: number;
    cuota_llena: number;
    published_24h: number;
  };
}

interface JobAggRow {
  platform: string;
  language: string;
  kind: string;
  last_posted_at: number | null;
  scheduled_jobs: number;
  failed_jobs_24h: number;
  last_error: string | null;
}

const QUEUE_JOB_KIND: Record<CounterQueueKind, string> = {
  clips: "publish",
  sabias_que: "publish_sabias_que",
};

function agoLabel(ms: number): string {
  const h = Math.floor(ms / 3600000);
  if (h >= 24) return `${Math.floor(h / 24)} d ${h % 24} h`;
  if (h >= 1) return `${h} h`;
  return `${Math.max(1, Math.floor(ms / 60000))} min`;
}

/** Jobs por canal+cola en UNA consulta agregada: última
 *  publicación (sin ventana: «hace cuánto» puede ser días),
 *  programados/en curso, fallidos de 24 h y último error. */
async function jobAggregates(db: D1Database, tenant: Tenant, nowMs: number, degraded: { value: boolean }): Promise<Map<string, JobAggRow>> {
  const rows = await db
    .prepare(
      "SELECT platform, language, kind, " +
        "MAX(CASE WHEN state = 'posted' THEN updated_at END) AS last_posted_at, " +
        "SUM(CASE WHEN state IN ('processing','awaiting_captcha') OR (state = 'scheduled' AND (next_run_at IS NULL OR next_run_at <= ?)) THEN 1 ELSE 0 END) AS scheduled_jobs, " +
        "SUM(CASE WHEN state IN ('failed','draft') AND updated_at > ? THEN 1 ELSE 0 END) AS failed_jobs_24h, " +
        "(SELECT last_error FROM jobs j2 WHERE j2.tenant_id = jobs.tenant_id AND j2.platform = jobs.platform " +
        "AND j2.language = jobs.language AND j2.kind = jobs.kind AND j2.state IN ('failed','draft') " +
        "AND j2.updated_at > ? AND j2.last_error IS NOT NULL AND j2.last_error <> '' " +
        "ORDER BY j2.updated_at DESC LIMIT 1) AS last_error " +
        "FROM jobs WHERE tenant_id = ? AND kind IN ('publish','publish_sabias_que') " +
        "GROUP BY platform, language, kind",
    )
    .bind(nowMs + 24 * 3600 * 1000, nowMs - 24 * 3600 * 1000, nowMs - 24 * 3600 * 1000, tenant)
    .all<JobAggRow>()
    .catch(() => { degraded.value = true; return { results: [] as JobAggRow[] }; });
  const out = new Map<string, JobAggRow>();
  for (const r of rows.results ?? []) {
    out.set(`${r.platform}|${r.language === "en" ? "en" : "es"}|${r.kind}`, r);
  }
  return out;
}

interface ClipCandidate extends ClipRow {
  influencer_permission: number | null;
  influencer_active: number | null;
}

/** Cola publicable de clips por canal: candidatos con vídeo, sin
 *  job vigente/publicado en ESE canal, evaluados con el MISMO
 *  publishGate del enqueue (calidad v2, subtítulos, duración, GTA
 *  VI/Fortnite, SEO por plataforma, permiso del streamer). Se
 *  evalúa el material, no la cuenta: credencial/cuota/
 *  espaciamiento van aparte (bloqueo y contadores), así «hay
 *  material pero la credencial está caída» se distingue de «no
 *  hay material».
 *
 *  2026-12-13: PREFILTRO publish_blocked=0 en SQL + PAGINACIÓN.
 *  Antes la única página de 150 por score incluía los retenidos
 *  (publish_blocked=1, que el gate frena siempre): con 150
 *  retenidos en cabeza el verificador afirmaba «0 publicables»
 *  habiendo material viable debajo, y el destrabado generaba en
 *  vez de encolar. Ahora se pagina hasta saturar el conteo por
 *  canal o agotar la cola (techo CANDIDATE_MAX_SCANNED). */
async function publishableClipsByChannel(
  db: D1Database,
  tenant: Tenant,
  channels: ChannelCounter[],
  settings: Record<string, unknown>,
  nowMs: number,
  degraded: { value: boolean },
): Promise<{ counts: Map<string, number>; funnel: PublishHealth["funnel"] }> {
  const out = new Map<string, number>();
  const funnel: PublishHealth["funnel"] = {};
  const languages = [...new Set(channels.map((c) => c.language))];
  for (const language of languages) {
    const langChannels = channels.filter((c) => c.language === language);
    for (const ch of langChannels) out.set(`${ch.platform}|${language}`, 0);
    funnel[language] = { candidatos: 0, publicables: 0, rechazos: {} };
    // Clips que ya tienen job publicado/programado en algún canal:
    // no son cola disponible para ese canal (mismo clip, misma
    // cuenta, no se repite).
    const busy = await db
      .prepare(
        "SELECT DISTINCT clip_id, platform FROM jobs WHERE tenant_id = ? AND kind = 'publish' " +
          "AND language = ? AND (state IN ('scheduled','processing','awaiting_captcha') OR (state = 'posted' AND deleted_at IS NULL)) AND clip_id IS NOT NULL",
      )
      .bind(tenant, language)
      .all<{ clip_id: number; platform: string }>()
      .catch(() => { degraded.value = true; return { results: [] as Array<{ clip_id: number; platform: string }> }; });
    const busySet = new Set((busy.results ?? []).map((r) => `${r.clip_id}|${r.platform}`));
    let funnelChannel: string | null = null;
    for (let offset = 0; offset < CANDIDATE_MAX_SCANNED; offset += CLIP_CANDIDATE_LIMIT) {
      if (langChannels.every((ch) => (out.get(`${ch.platform}|${language}`) ?? 0) >= PUBLISHABLE_COUNT_CAP)) break;
      const rows = await db
        .prepare(
          "SELECT c.*, i.permission AS influencer_permission, i.active AS influencer_active " +
            "FROM clips c LEFT JOIN influencers i ON i.id = c.influencer_id AND i.tenant_id = c.tenant_id " +
            "WHERE c.tenant_id = ? AND c.archived = 0 AND c.language = ? AND c.publish_blocked = 0 " +
            "AND c.status IN ('en_carpeta','aprobado','programado') AND c.video_r2_key <> '' " +
            "ORDER BY c.score DESC, c.created_at DESC, c.id DESC LIMIT ? OFFSET ?",
        )
        .bind(tenant, language, CLIP_CANDIDATE_LIMIT, offset)
        .all<ClipCandidate>()
        .catch(() => { degraded.value = true; return { results: [] as ClipCandidate[] }; });
      const candidates = rows.results ?? [];
      if (candidates.length === 0) break;
      funnel[language].candidatos += candidates.length;
      for (const ch of langChannels) {
        const key = `${ch.platform}|${language}`;
        let n = out.get(key) ?? 0;
        if (funnelChannel === null) funnelChannel = key;
        for (const clip of candidates) {
          if (busySet.has(`${clip.id}|${ch.platform}`)) continue;
          const seo = seoForPlatform(clip, ch.platform);
          const reason = publishGate(ch.platform, {
            clip,
            seoScore: seo.score,
            seoOverride: seo.override,
            queue: "clips",
            publishedToday: 0,
            publishedLast24h: 0,
            lastPublishedAtMs: null,
            streamerAllowed:
              clip.influencer_id == null ||
              (clip.influencer_permission === 1 && clip.influencer_active === 1),
            settings,
            accountLanguage: language,
            accountReady: true,
            nowMs,
          });
          if (reason === null && n < PUBLISHABLE_COUNT_CAP) n++;
          if (funnelChannel === key) {
            if (reason === null) funnel[language].publicables++;
            else {
              const b = gateReasonBucket(reason);
              funnel[language].rechazos[b] = (funnel[language].rechazos[b] ?? 0) + 1;
            }
          }
        }
        out.set(key, n);
      }
      if (candidates.length < CLIP_CANDIDATE_LIMIT) break;
    }
  }
  return { counts: out, funnel };
}

/** Cola publicable de «sabías que» por canal: filas `listo` (y
 *  `en_cola` a las que les falta ESTE canal: completarlas es
 *  material publicable, 2026-12-13) con verificación plano por
 *  plano y vídeo, sin job vigente/publicado en ese canal, con
 *  score sobre la viralidad propia (45) y pasando el publishGate
 *  real de su cola (SEO 80 incluido). Paginado como clips. */
async function publishableSabiasQueByChannel(
  db: D1Database,
  tenant: Tenant,
  channels: ChannelCounter[],
  settings: Record<string, unknown>,
  degraded: { value: boolean },
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const ch of channels) out.set(`${ch.platform}|${ch.language}`, 0);
  const eff = effectiveSettings(settings);
  const busy = await db
    .prepare(
      "SELECT DISTINCT sabias_que_id, platform FROM jobs WHERE tenant_id = ? AND kind = 'publish_sabias_que' " +
        "AND (state IN ('scheduled','processing','awaiting_captcha') OR (state = 'posted' AND deleted_at IS NULL)) AND sabias_que_id IS NOT NULL",
    )
    .bind(tenant)
    .all<{ sabias_que_id: number; platform: string }>()
    .catch(() => { degraded.value = true; return { results: [] as Array<{ sabias_que_id: number; platform: string }> }; });
  const busySet = new Set((busy.results ?? []).map((r) => `${r.sabias_que_id}|${r.platform}`));
  for (let offset = 0; offset < CANDIDATE_MAX_SCANNED; offset += CLIP_CANDIDATE_LIMIT) {
    if (channels.every((ch) => (out.get(`${ch.platform}|${ch.language}`) ?? 0) >= PUBLISHABLE_COUNT_CAP)) break;
    const rows = await db
      .prepare(
        "SELECT * FROM sabias_que " +
          "WHERE tenant_id = ? AND estado IN ('listo','en_cola') AND video_r2_key <> '' AND TRIM(verificacion) <> '' " +
          "ORDER BY COALESCE(score, -1) DESC, id DESC LIMIT ? OFFSET ?",
      )
      .bind(tenant, CLIP_CANDIDATE_LIMIT, offset)
      .all<SabiasQueRow>()
      .catch((e: unknown) => {
        // Módulo sin instalar no es degradación: no hay cola.
        if (!(e instanceof Error && /no such table: sabias_que/i.test(e.message))) degraded.value = true;
        return { results: [] as SabiasQueRow[] };
      });
    const ready = rows.results ?? [];
    if (ready.length === 0) break;
    for (const ch of channels) {
      const key = `${ch.platform}|${ch.language}`;
      let n = out.get(key) ?? 0;
      for (const sq of ready) {
        if (n >= PUBLISHABLE_COUNT_CAP) break;
        if ((sq.idioma === "en" ? "en" : "es") !== ch.language) continue;
        if (busySet.has(`${sq.id}|${ch.platform}`)) continue;
        if (sq.score !== null && sq.score !== undefined && sq.score < eff.sabias_que_min_virality) continue;
        let platforms: string[] = [];
        try {
          const parsed = JSON.parse(sq.platforms || "[]") as unknown;
          if (Array.isArray(parsed)) platforms = parsed.filter((p): p is string => typeof p === "string");
        } catch {
          platforms = [];
        }
        if (platforms.length > 0 && !platforms.includes(ch.platform)) continue;
        const clip = sabiasQueToClipRow(sq);
        const seo = seoForPlatform(clip, ch.platform);
        const reason = publishGate(ch.platform, {
          clip,
          seoScore: seo.score,
          seoOverride: seo.override,
          queue: "sabias_que",
          publishedToday: 0,
          publishedLast24h: 0,
          lastPublishedAtMs: null,
          streamerAllowed: true,
          settings,
          accountLanguage: ch.language,
          accountReady: true,
        });
        if (reason === null) n++;
      }
      out.set(key, n);
    }
    if (ready.length < CLIP_CANDIDATE_LIMIT) break;
  }
  return out;
}

function queueZeroReason(args: {
  counter: QueueCounter;
  bloqueo: string | null;
  publishable: number;
  scheduled: number;
  failed: number;
  lastError: string | null;
  label: string;
  queueLabel: string;
}): string | null {
  const { counter, bloqueo, publishable, scheduled, failed, lastError, label, queueLabel } = args;
  if (counter.remaining_to_cap_efectivo <= 0 && counter.published >= counter.cap_efectivo && counter.cap_efectivo > 0) {
    return null; // Cuota llena: no es un fallo, es el tope.
  }
  if (bloqueo) return `${label} (${queueLabel}): ${bloqueo}`;
  if (counter.published >= counter.floor) return null;
  if (failed > 0 && scheduled === 0 && publishable === 0) {
    return `${label} (${queueLabel}): ${failed} job(s) fallando en 24 h y sin cola publicable` +
      (lastError ? ` — último error: ${lastError}` : "");
  }
  if (publishable === 0 && scheduled === 0) {
    return `${label} (${queueLabel}): sin material que pase el gate en cola (0 publicables, 0 programados)`;
  }
  if (failed > 0 && scheduled === 0) {
    return `${label} (${queueLabel}): ${failed} job(s) fallando en 24 h` +
      (lastError ? ` — último error: ${lastError}` : "");
  }
  return null;
}

interface DayAggRow {
  platform: string;
  language: string;
  kind: string;
  posted_today: number;
  scheduled_today: number;
  last_scheduled_at: number | null;
}

/** Agregado del día calendario por canal+cola en UNA consulta:
 *  posted visibles de hoy, programados con next_run_at hoy (o
 *  NULL = vence ya) y último programado (para los huecos de la
 *  proyección). */
async function dayAggregates(
  db: D1Database, tenant: Tenant, nowMs: number,
): Promise<{ ok: boolean; map: Map<string, DayAggRow> }> {
  const dayKey = santiagoDayKeyMs(nowMs);
  const dayStart = santiagoWallToUtcMs(dayKey, "00:00");
  const dayEnd = dayStart + 24 * 3600 * 1000;
  try {
    const rows = await allVisiblePosted<DayAggRow>(
      db,
      "SELECT platform, language, kind, " +
        "SUM(CASE WHEN state = 'posted' AND deleted_at IS NULL AND posted_day = ? THEN 1 ELSE 0 END) AS posted_today, " +
        "SUM(CASE WHEN state IN ('scheduled','processing') AND (next_run_at IS NULL OR (next_run_at >= ? AND next_run_at < ?)) THEN 1 ELSE 0 END) AS scheduled_today, " +
        "MAX(CASE WHEN state IN ('scheduled','processing') THEN next_run_at END) AS last_scheduled_at " +
        "FROM jobs WHERE tenant_id = ? AND kind IN ('publish','publish_sabias_que') " +
        "GROUP BY platform, language, kind",
      [dayKey, dayStart, dayEnd, tenant],
    );
    const map = new Map<string, DayAggRow>();
    for (const r of rows.results ?? []) {
      map.set(`${r.platform}|${r.language === "en" ? "en" : "es"}|${r.kind}`, r);
    }
    return { ok: true, map };
  } catch {
    return { ok: false, map: new Map() };
  }
}

/** Estado de publicación del tenant ahora mismo. Solo lectura. */
export async function computePublishHealth(
  db: D1Database,
  tenant: Tenant,
  nowMs: number = Date.now(),
): Promise<PublishHealth> {
  const counters = await computeDailyCounters(db, tenant, nowMs);
  const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
  const degraded = { value: false };
  const [aggs, clipRes, sqQueue, dayAgg] = await Promise.all([
    jobAggregates(db, tenant, nowMs, degraded),
    publishableClipsByChannel(db, tenant, counters.channels, settings, nowMs, degraded),
    publishableSabiasQueByChannel(db, tenant, counters.channels, settings, degraded),
    dayAggregates(db, tenant, nowMs),
  ]);
  const dayEndMs = santiagoWallToUtcMs(santiagoDayKeyMs(nowMs), "00:00") + 24 * 3600 * 1000;

  const channels: ChannelHealth[] = [];
  const allAlerts: string[] = [];
  for (const ch of counters.channels) {
    const queues = {} as Record<CounterQueueKind, QueueHealth>;
    let lastPosted: number | null = null;
    for (const kind of ["clips", "sabias_que"] as const) {
      const counter = ch.queues[kind];
      const agg = aggs.get(`${ch.platform}|${ch.language}|${QUEUE_JOB_KIND[kind]}`);
      const publishable =
        (kind === "clips" ? clipRes.counts : sqQueue).get(`${ch.platform}|${ch.language}`) ?? 0;
      const scheduled = Number(agg?.scheduled_jobs ?? 0);
      const failed = Number(agg?.failed_jobs_24h ?? 0);
      const lastError = agg?.last_error ?? null;
      if (agg?.last_posted_at != null) {
        lastPosted = lastPosted === null ? agg.last_posted_at : Math.max(lastPosted, agg.last_posted_at);
      }
      queues[kind] = {
        ...counter,
        publishable_queue: publishable,
        scheduled_jobs: scheduled,
        failed_jobs_24h: failed,
        last_error: lastError,
        projected: counter.published + scheduled,
        zero_reason: queueZeroReason({
          counter,
          bloqueo: ch.bloqueo,
          publishable,
          scheduled,
          failed,
          lastError,
          label: ch.label,
          queueLabel: kind === "clips" ? "clips" : "sabías que",
        }),
      };
    }

    const totalHealth: QueueHealth = {
      ...ch.total,
      publishable_queue: queues.clips.publishable_queue + queues.sabias_que.publishable_queue,
      scheduled_jobs: queues.clips.scheduled_jobs + queues.sabias_que.scheduled_jobs,
      failed_jobs_24h: queues.clips.failed_jobs_24h + queues.sabias_que.failed_jobs_24h,
      last_error: queues.clips.last_error ?? queues.sabias_que.last_error,
      projected: ch.total.published + queues.clips.scheduled_jobs + queues.sabias_que.scheduled_jobs,
      zero_reason: queueZeroReason({ counter: ch.total, bloqueo: ch.bloqueo, publishable: queues.clips.publishable_queue + queues.sabias_que.publishable_queue, scheduled: queues.clips.scheduled_jobs + queues.sabias_que.scheduled_jobs, failed: queues.clips.failed_jobs_24h + queues.sabias_que.failed_jobs_24h, lastError: queues.clips.last_error ?? queues.sabias_que.last_error, label: ch.label, queueLabel: "total canal" }),
    };
    const alerts: string[] = [];
    const quotaFull = ch.total.published >= ch.total.cap_efectivo && ch.total.cap_efectivo > 0;
    // Día libre semanal: planificación, no atasco. El canal no
    // publica hoy a propósito; no genera alerta ni cuenta como
    // bloqueado (el motivo sigue visible en `bloqueo`).
    const restDay = !!ch.bloqueo && ch.bloqueo.startsWith("día libre");
    const hardBlocked = !!ch.bloqueo && queues.clips.cap_efectivo === 0 && !restDay;
    if (!hardBlocked && !restDay && totalHealth.projected < totalHealth.floor && totalHealth.publishable_queue === 0) {
      alerts.push(`${ch.label} (total canal): va a cerrar bajo el mínimo ${totalHealth.floor} (${totalHealth.published} publicados en 24 h, ${totalHealth.scheduled_jobs} programados, 0 en cola publicable)` + (totalHealth.zero_reason ? ` — ${totalHealth.zero_reason}` : ""));
    }
    // Demasiado sin publicar con cuota libre y nada en curso.
    const agoMs = lastPosted === null ? null : nowMs - lastPosted;
    const anyScheduled = queues.clips.scheduled_jobs + queues.sabias_que.scheduled_jobs > 0;
    if (!hardBlocked && !restDay && !quotaFull && !anyScheduled && (agoMs === null || agoMs > PUBLISH_HEALTH_STALE_MS)) {
      const reasons = [totalHealth.zero_reason].filter(Boolean);
      alerts.push(
        `${ch.label}: ${lastPosted === null ? "nunca ha publicado" : `sin publicar desde hace ${agoLabel(agoMs!)}`} ` +
          `(${ch.total.published} en 24 h)` +
          (reasons.length ? ` — ${reasons.join("; ")}` : ""),
      );
    }
    if (hardBlocked && ch.bloqueo) {
      alerts.push(`${ch.label}: bloqueado — ${ch.bloqueo} (${ch.total.published} publicados en 24 h)`);
    }

    const status: PublishHealthStatus = hardBlocked
      ? "bloqueado"
      : alerts.length > 0
        ? "alerta"
        : quotaFull
          ? "cuota_llena"
          : "ok";
    allAlerts.push(...alerts);
    const dayClips = dayAgg.map.get(`${ch.platform}|${ch.language}|publish`);
    const daySq = dayAgg.map.get(`${ch.platform}|${ch.language}|publish_sabias_que`);
    const postedToday = Number(dayClips?.posted_today ?? 0) + Number(daySq?.posted_today ?? 0);
    const scheduledToday = Number(dayClips?.scheduled_today ?? 0) + Number(daySq?.scheduled_today ?? 0);
    const lastScheduledAt = Math.max(dayClips?.last_scheduled_at ?? 0, daySq?.last_scheduled_at ?? 0) || null;
    const target = ch.total.cap_efectivo > 0 ? Math.min(6, ch.total.cap_efectivo) : 6;
    channels.push({
      platform: ch.platform,
      language: ch.language,
      label: ch.label,
      bloqueo: ch.bloqueo,
      queues,
      total: totalHealth,
      last_published_at_ms: lastPosted,
      last_published_ago_ms: agoMs,
      status,
      alerts,
      day: {
        posted_today: postedToday,
        scheduled_today: scheduledToday,
        mix: {
          clips: Number(dayClips?.posted_today ?? 0),
          sabias_que: Number(daySq?.posted_today ?? 0),
        },
        projection: projectDayClose({
          postedToday,
          scheduledToday,
          publishable: totalHealth.publishable_queue,
          nowMs,
          dayEndMs,
          lastPostedAtMs: lastPosted,
          lastScheduledAtMs: lastScheduledAt,
          target,
        }),
      },
    });
  }

  const buffer: PublishHealth["buffer"] = {};
  for (const ch of channels) {
    if (ch.bloqueo) continue;
    for (const kind of ["clips", "sabias_que"] as const) {
      const key = `${ch.language}:${kind}`;
      const inv = ch.queues[kind].publishable_queue + ch.queues[kind].scheduled_jobs;
      const prev = buffer[key]?.inventory ?? 0;
      const inventory = Math.max(prev, inv);
      buffer[key] = {
        target: BUFFER_TARGET_PER_QUEUE,
        inventory,
        deficit: Math.max(0, BUFFER_TARGET_PER_QUEUE - inventory),
      };
    }
  }
  return {
    buffer,
    funnel: clipRes.funnel,
    day_data_ok: dayAgg.ok,
    degraded: degraded.value,
    tenant,
    checked_at_ms: nowMs,
    window_hours: 24,
    channels,
    alerts: degraded.value ? ["Verificador degradado: una consulta a la base falló; los ceros de esta corrida son desconocido, no «sin material»", ...allAlerts] : allAlerts,
    summary: {
      channels: channels.length,
      ok: channels.filter((c) => c.status === "ok").length,
      alerta: channels.filter((c) => c.status === "alerta").length,
      bloqueado: channels.filter((c) => c.status === "bloqueado").length,
      cuota_llena: channels.filter((c) => c.status === "cuota_llena").length,
      published_24h: channels.reduce((n, c) => n + c.total.published, 0),
    },
  };
}

export interface PublishHealthRunResult {
  ran: boolean;
  health: PublishHealth | null;
  unblockAttempted: boolean;
  visibility: VisibilityRunResult | null;
  telegram: MixNotifyResult | null;
}

/** Canales para alerta/informe Telegram: excluye día libre y
 *  bloqueo duro de cuenta (credencial caída: ya es alerta del
 *  verificador y del informe diario; repetirla cada 6 h por
 *  Telegram sería ruido conocido, p. ej. Meta de kaez). */
export function mixAlertChannels(
  health: PublishHealth,
  opts: { includeBlocked?: boolean } = {},
): Array<MixAlertChannel & { bloqueo: string | null }> {
  if (!health.day_data_ok || health.degraded) return [];
  return health.channels
    .filter((c) => opts.includeBlocked || (c.status !== "bloqueado" && !(c.bloqueo ?? "").startsWith("día libre")))
    .map((c) => ({
      platform: c.platform,
      language: c.language,
      label: c.label,
      projection: c.day.projection,
      mix: c.day.mix,
      reason: c.total.zero_reason ?? c.alerts[0] ?? null,
      bloqueo: c.bloqueo,
    }));
}

/** Corrida automática en el scheduled: throttle horario (marca en
 *  settings), primero intenta destrabar dentro de las reglas si hay
 *  alertas (callback de index.ts: auto-enqueue + dispatch de
 *  revalidación/generación por los caminos existentes), recalcula
 *  y deja cada alerta que siga viva registrada en worker_events
 *  con su causa exacta. Nunca tumba el ciclo. */
export async function maybeRunPublishHealthCheck(
  db: D1Database,
  tenant: Tenant,
  nowMs: number,
  unblock?: (health: PublishHealth) => Promise<void>,
  opts: { env?: Env; fetchFn?: typeof fetch } = {},
): Promise<PublishHealthRunResult> {
  try {
    const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
    const last = typeof settings[PUBLISH_HEALTH_LAST_KEY] === "number"
      ? (settings[PUBLISH_HEALTH_LAST_KEY] as number)
      : 0;
    if (last > 0 && nowMs - last < PUBLISH_HEALTH_INTERVAL_MS) {
      return { ran: false, health: null, unblockAttempted: false, visibility: null, telegram: null };
    }
    // La marca va ANTES de trabajar: si algo falla a mitad, el
    // próximo intento es en una hora, no en el siguiente ciclo de
    // 5 min gastando D1 en bucle.
    await saveSettings(db, tenant, { ...settings, [PUBLISH_HEALTH_LAST_KEY]: nowMs }).catch(() => {});

    // Visibilidad pública ANTES de contar: lo posted no visible
    // deja de contar y el destrabado re-encola reemplazo si hay
    // colchón (material + huecos hoy).
    const visibility = await checkPostedVisibility(db, tenant, nowMs, opts.fetchFn).catch(
      () => ({ checked: 0, invisible: [], unknown: 0 }) as VisibilityRunResult,
    );
    let health = await computePublishHealth(db, tenant, nowMs);
    let unblockAttempted = false;
    const dayBelowTarget = health.day_data_ok && health.channels.some(
      (c) => c.day.projection.projectedClose < c.day.projection.target && c.total.publishable_queue > 0,
    );
    // Fase 1: déficit de colchón dispara generación aunque hoy
    // cierre bien; sin esto mañana amanece en cero.
    const bufferDeficit = Object.values(health.buffer ?? {}).some((b) => b.deficit > 0);
    if ((health.alerts.length > 0 || visibility.invisible.length > 0 || dayBelowTarget || bufferDeficit) && unblock) {
      unblockAttempted = true;
      await unblock(health).catch(() => {});
      // Recalcular tras el intento: la alerta que queda registrada
      // es la que el destrabado NO pudo resolver, con su causa.
      health = await computePublishHealth(db, tenant, nowMs).catch(() => health);
    }
    for (const alert of health.alerts) {
      await logWorkerEvent(db, "verificador_subidas", `Verificador de subidas: ${alert}`, tenant).catch(() => {});
    }
    if (health.alerts.length === 0) {
      await logWorkerEvent(
        db,
        "verificador_subidas",
        `Verificador de subidas: ${health.summary.published_24h} vídeos en 24 h en ${health.summary.channels} canales, sin alertas.`,
        tenant,
      ).catch(() => {});
    }
    // Alerta Telegram inmediata SOLO si un canal proyecta
    // cerrar bajo su objetivo tras el destrabado (dedupe 6 h;
    // sin token/chat degrada a evento+log). Sin env no se
    // intenta (tests/llamadas internas sin contexto Telegram).
    let telegram: MixNotifyResult | null = null;
    if (opts.env) {
      telegram = await maybeAlertProjectedBelowSix(
        opts.env, tenant, mixAlertChannels(health), nowMs, opts.fetchFn,
      ).catch(() => null);
    }
    return { ran: true, health, unblockAttempted, visibility, telegram };
  } catch {
    return { ran: false, health: null, unblockAttempted: false, visibility: null, telegram: null };
  }
}
