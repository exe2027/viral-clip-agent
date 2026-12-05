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

import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";
import { computeDailyCounters, type ChannelCounter, type CounterQueueKind, type QueueCounter } from "./counters";
import {
  effectiveSettings,
  getSettings,
  logWorkerEvent,
  saveSettings,
  type ClipRow,
  type PanelPlatform,
} from "./db";
import { publishGate, seoForPlatform } from "./gate";

/** Cada cuánto corre el verificador en el scheduled. El cron es
 *  cada 5 min; una hora basta para detectar un canal parado sin
 *  gastar lecturas D1 en cada ciclo. */
export const PUBLISH_HEALTH_INTERVAL_MS = 3600 * 1000;
export const PUBLISH_HEALTH_LAST_KEY = "publish_health_last_at_ms";
/** Sin publicar más de esto (con cuota libre y sin jobs en curso)
 *  = canal parado: alerta. El espaciamiento normal es 90–180 min,
 *  así que 6 h sin subir no es cadencia, es un atasco. */
export const PUBLISH_HEALTH_STALE_MS = 6 * 3600 * 1000;
/** Candidatos a evaluar por idioma al contar cola publicable.
 *  Acotado para D1; la Cola real es de cientos, no miles. */
const CLIP_CANDIDATE_LIMIT = 500;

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
  total: QueueCounter;
  last_published_at_ms: number | null;
  last_published_ago_ms: number | null;
  status: PublishHealthStatus;
  alerts: string[];
}

export interface PublishHealth {
  /** true si alguna consulta D1 falló: los ceros son DESCONOCIDO,
   *  no «sin material» (auditoría 2026-12-04). */
  degraded: boolean;
  tenant: Tenant;
  checked_at_ms: number;
  window_hours: 24;
  channels: ChannelHealth[];
  alerts: string[];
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
 *  VI, SEO por plataforma, permiso del streamer). Se evalúa el
 *  material, no la cuenta: credencial/cuota/espaciamiento van
 *  aparte (bloqueo y contadores), así «hay material pero la
 *  credencial está caída» se distingue de «no hay material». */
async function publishableClipsByChannel(
  db: D1Database,
  tenant: Tenant,
  channels: ChannelCounter[],
  settings: Record<string, unknown>,
  nowMs: number,
  degraded: { value: boolean },
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const languages = [...new Set(channels.map((c) => c.language))];
  for (const language of languages) {
    const rows = await db
      .prepare(
        "SELECT c.*, i.permission AS influencer_permission, i.active AS influencer_active " +
          "FROM clips c LEFT JOIN influencers i ON i.id = c.influencer_id AND i.tenant_id = c.tenant_id " +
          "WHERE c.tenant_id = ? AND c.archived = 0 AND c.language = ? " +
          "AND c.status IN ('en_carpeta','aprobado','programado') AND c.video_r2_key <> '' " +
          "ORDER BY c.score DESC, c.created_at DESC LIMIT ?",
      )
      .bind(tenant, language, CLIP_CANDIDATE_LIMIT)
      .all<ClipCandidate>()
      .catch(() => { degraded.value = true; return { results: [] as ClipCandidate[] }; });
    const candidates = rows.results ?? [];
    if (candidates.length === 0) continue;
    // Clips que ya tienen job publicado/programado en algún canal:
    // no son cola disponible para ese canal (mismo clip, misma
    // cuenta, no se repite).
    const busy = await db
      .prepare(
        "SELECT DISTINCT clip_id, platform FROM jobs WHERE tenant_id = ? AND kind = 'publish' " +
          "AND language = ? AND state IN ('posted','scheduled','processing','awaiting_captcha') AND clip_id IS NOT NULL",
      )
      .bind(tenant, language)
      .all<{ clip_id: number; platform: string }>()
      .catch(() => { degraded.value = true; return { results: [] as Array<{ clip_id: number; platform: string }> }; });
    const busySet = new Set((busy.results ?? []).map((r) => `${r.clip_id}|${r.platform}`));
    for (const ch of channels.filter((c) => c.language === language)) {
      let n = 0;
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
        if (reason === null) n++;
      }
      out.set(`${ch.platform}|${language}`, n);
    }
  }
  return out;
}

/** Cola publicable de «sabías que» por canal: filas `listo` con
 *  verificación plano por plano y vídeo (el mismo criterio del
 *  auto-enqueue), sin job vigente/publicado en ese canal, con SEO
 *  sobre la puerta de su cola si viene medido. */
async function publishableSabiasQueByChannel(
  db: D1Database,
  tenant: Tenant,
  channels: ChannelCounter[],
  settings: Record<string, unknown>,
  degraded: { value: boolean },
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const minSeo = effectiveSettings(settings).sabias_que_min_seo;
  const rows = await db
    .prepare(
      "SELECT id, idioma, platforms, seo_score FROM sabias_que " +
        "WHERE tenant_id = ? AND estado = 'listo' AND video_r2_key <> '' AND TRIM(verificacion) <> '' LIMIT ?",
    )
    .bind(tenant, CLIP_CANDIDATE_LIMIT)
    .all<{ id: number; idioma: string; platforms: string; seo_score: number | null }>()
    .catch(() => { degraded.value = true; return { results: [] as Array<{ id: number; idioma: string; platforms: string; seo_score: number | null }> }; });
  const ready = (rows.results ?? []).filter(
    (r) => r.seo_score === null || r.seo_score === undefined || r.seo_score >= minSeo,
  );
  if (ready.length === 0) return out;
  const busy = await db
    .prepare(
      "SELECT DISTINCT sabias_que_id, platform FROM jobs WHERE tenant_id = ? AND kind = 'publish_sabias_que' " +
        "AND state IN ('posted','scheduled','processing','awaiting_captcha') AND sabias_que_id IS NOT NULL",
    )
    .bind(tenant)
    .all<{ sabias_que_id: number; platform: string }>()
    .catch(() => { degraded.value = true; return { results: [] as Array<{ sabias_que_id: number; platform: string }> }; });
  const busySet = new Set((busy.results ?? []).map((r) => `${r.sabias_que_id}|${r.platform}`));
  for (const ch of channels) {
    let n = 0;
    for (const sq of ready) {
      if ((sq.idioma === "en" ? "en" : "es") !== ch.language) continue;
      if (busySet.has(`${sq.id}|${ch.platform}`)) continue;
      let platforms: string[] = [];
      try {
        const parsed = JSON.parse(sq.platforms || "[]") as unknown;
        if (Array.isArray(parsed)) platforms = parsed.filter((p): p is string => typeof p === "string");
      } catch {
        platforms = [];
      }
      if (platforms.length > 0 && !platforms.includes(ch.platform)) continue;
      n++;
    }
    out.set(`${ch.platform}|${ch.language}`, n);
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

/** Estado de publicación del tenant ahora mismo. Solo lectura. */
export async function computePublishHealth(
  db: D1Database,
  tenant: Tenant,
  nowMs: number = Date.now(),
): Promise<PublishHealth> {
  const counters = await computeDailyCounters(db, tenant, nowMs);
  const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
  const degraded = { value: false };
  const [aggs, clipQueue, sqQueue] = await Promise.all([
    jobAggregates(db, tenant, nowMs, degraded),
    publishableClipsByChannel(db, tenant, counters.channels, settings, nowMs, degraded),
    publishableSabiasQueByChannel(db, tenant, counters.channels, settings, degraded),
  ]);

  const channels: ChannelHealth[] = [];
  const allAlerts: string[] = [];
  for (const ch of counters.channels) {
    const queues = {} as Record<CounterQueueKind, QueueHealth>;
    let lastPosted: number | null = null;
    for (const kind of ["clips", "sabias_que"] as const) {
      const counter = ch.queues[kind];
      const agg = aggs.get(`${ch.platform}|${ch.language}|${QUEUE_JOB_KIND[kind]}`);
      const publishable =
        (kind === "clips" ? clipQueue : sqQueue).get(`${ch.platform}|${ch.language}`) ?? 0;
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

    const alerts: string[] = [];
    const quotaFull =
      queues.clips.remaining_to_cap_efectivo <= 0 &&
      queues.sabias_que.remaining_to_cap_efectivo <= 0 &&
      ch.total.published > 0;
    // Día libre semanal: planificación, no atasco. El canal no
    // publica hoy a propósito; no genera alerta ni cuenta como
    // bloqueado (el motivo sigue visible en `bloqueo`).
    const restDay = !!ch.bloqueo && ch.bloqueo.startsWith("día libre");
    const hardBlocked = !!ch.bloqueo && queues.clips.cap_efectivo === 0 && !restDay;
    for (const kind of ["clips", "sabias_que"] as const) {
      const q = queues[kind];
      const queueLabel = kind === "clips" ? "clips" : "sabías que";
      // Va a cerrar bajo el piso: ni publicados ni programados
      // llegan a 3 y no hay cola publicable que lo salve sola.
      if (!hardBlocked && !restDay && q.projected < q.floor && q.publishable_queue === 0) {
        alerts.push(
          `${ch.label} (${queueLabel}): va a cerrar bajo el mínimo ${q.floor} ` +
            `(${q.published} publicados en 24 h, ${q.scheduled_jobs} programados, 0 en cola publicable)` +
            (q.zero_reason ? ` — ${q.zero_reason}` : ""),
        );
      }
    }
    // Demasiado sin publicar con cuota libre y nada en curso.
    const agoMs = lastPosted === null ? null : nowMs - lastPosted;
    const anyScheduled = queues.clips.scheduled_jobs + queues.sabias_que.scheduled_jobs > 0;
    if (!hardBlocked && !restDay && !quotaFull && !anyScheduled && (agoMs === null || agoMs > PUBLISH_HEALTH_STALE_MS)) {
      const reasons = [queues.clips.zero_reason, queues.sabias_que.zero_reason].filter(Boolean);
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
    channels.push({
      platform: ch.platform,
      language: ch.language,
      label: ch.label,
      bloqueo: ch.bloqueo,
      queues,
      total: ch.total,
      last_published_at_ms: lastPosted,
      last_published_ago_ms: agoMs,
      status,
      alerts,
    });
  }

  return {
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
): Promise<PublishHealthRunResult> {
  try {
    const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
    const last = typeof settings[PUBLISH_HEALTH_LAST_KEY] === "number"
      ? (settings[PUBLISH_HEALTH_LAST_KEY] as number)
      : 0;
    if (last > 0 && nowMs - last < PUBLISH_HEALTH_INTERVAL_MS) {
      return { ran: false, health: null, unblockAttempted: false };
    }
    // La marca va ANTES de trabajar: si algo falla a mitad, el
    // próximo intento es en una hora, no en el siguiente ciclo de
    // 5 min gastando D1 en bucle.
    await saveSettings(db, tenant, { ...settings, [PUBLISH_HEALTH_LAST_KEY]: nowMs }).catch(() => {});

    let health = await computePublishHealth(db, tenant, nowMs);
    let unblockAttempted = false;
    if (health.alerts.length > 0 && unblock) {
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
    return { ran: true, health, unblockAttempted };
  } catch {
    return { ran: false, health: null, unblockAttempted: false };
  }
}
