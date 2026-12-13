// Mezcla diaria 3+3 (decisión del usuario 2026-12-11, opción B):
// de los 6 vídeos/día por canal (plataforma+idioma), 3 son clips
// y 3 son «sabías que», fijo. Si una cola no tiene material
// honesto suficiente para su mitad, la otra completa hasta 6
// (fallback) y queda registrado en worker_events — nunca se
// baja de 6 por la mezcla si hay material de alguna cola, y
// nunca se rellena con material que no pase su puerta (clips:
// Cola con vídeo/subtítulos/score; «sabías que»: listo +
// verificación plano por plano + vídeo, el mismo criterio del
// auto-enqueue).
//
// La valla real vive en el enqueue automático (enqueue.ts llama
// a checkDailyMix antes de crear cada job): el plan diario y el
// verificador solo la reflejan. El publish MANUAL explícito del
// usuario no pasa por aquí (es su orden directa; sigue sujeto a
// tope 6, rolling y espaciamiento).
//
// Alerta Telegram (decisión 2026-12-11, opción c): inmediata
// SOLO si un canal proyecta cerrar el día calendario bajo su
// objetivo (6, o el tope efectivo si es menor), tras el intento
// de destrabado del verificador; dedupe 6 h por canal+día vía
// worker_events. Sin TELEGRAM_BOT_TOKEN o sin chat vinculado
// degrada a evento+log, nunca rompe el ciclo. Informe diario
// 23:40 Santiago con el cierre por canal (3+3 visible).

import type { D1Database, Env } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  getSettings,
  sabiasQueToClipRow,
  getTelegramLinkByTenant,
  hasRecentWorkerEvent,
  logWorkerEvent,
  MIN_PUBLISH_SPACING_MS,
  panelPlatformLabel,
  saveSettings,
  santiagoDayKeyMs,
  santiagoWallToUtcMs,
  type ClipRow,
  type EffectiveSettings,
  type PanelPlatform,
  type SabiasQueRow,
} from "./db";
import { publishGate, seoForPlatform } from "./gate";
import { botConfigured, santiagoParts, sendTelegram, TELEGRAM_MAX_CHARS } from "./telegram";

export const DAILY_MIX_TOTAL = 6;
export const DAILY_MIX_PER_QUEUE = 3;
export const MIX_ALERT_DEDUPE_MS = 6 * 3600 * 1000;
export const MIX_DAILY_REPORT_HOUR = 23;
export const MIX_DAILY_REPORT_MINUTE_FROM = 40;
export const MIX_DAILY_REPORT_DAY_KEY = "mix_daily_report_sent_day";

export type MixQueue = "clips" | "sabias_que";
export const MIX_JOB_KIND: Record<MixQueue, string> = {
  clips: "publish",
  sabias_que: "publish_sabias_que",
};
const QUEUE_LABEL: Record<MixQueue, string> = { clips: "clips", sabias_que: "sabías que" };

export interface MixDecision {
  allowed: boolean;
  /** true = entra por fallback (la otra cola no llega a su mitad). */
  fallback: boolean;
  reason: string | null;
}

/** Decisión pura 3+3. `own`/`other` = publicados visibles hoy +
 *  programados para hoy en el canal; `otherPublishable` =
 *  material honesto de la otra cola aún sin job en este canal. */
export function mixDecision(input: {
  own: number;
  other: number;
  otherPublishable: number;
  queue: MixQueue;
}): MixDecision {
  const { own, other, otherPublishable, queue } = input;
  const otherQueue: MixQueue = queue === "clips" ? "sabias_que" : "clips";
  if (own + other >= DAILY_MIX_TOTAL) {
    return { allowed: false, fallback: false, reason: `mezcla 3+3: canal ya tiene ${own + other}/${DAILY_MIX_TOTAL} hoy` };
  }
  if (own < DAILY_MIX_PER_QUEUE) return { allowed: true, fallback: false, reason: null };
  // Sobre su mitad: solo si la otra cola no puede completar la
  // suya ni con todo su material honesto disponible.
  if (other + otherPublishable < DAILY_MIX_PER_QUEUE) {
    return { allowed: true, fallback: true, reason: null };
  }
  return {
    allowed: false,
    fallback: false,
    reason:
      `mezcla 3+3: ${QUEUE_LABEL[queue]} ya tiene ${own}/${DAILY_MIX_PER_QUEUE} hoy en este canal ` +
      `y ${QUEUE_LABEL[otherQueue]} tiene material para su mitad (${other} en el día + ${otherPublishable} publicables): ` +
      `el hueco es de ${QUEUE_LABEL[otherQueue]}`,
  };
}

export interface ChannelMixCounts {
  clips: number;
  sabias_que: number;
  clipsPosted: number;
  sabiasPosted: number;
}

/** Conteos del día calendario (Santiago) por cola en un canal:
 *  posted visibles (deleted_at IS NULL) con posted_day = día +
 *  scheduled/processing con next_run_at dentro del día (NULL =
 *  vence ya: cuenta si el día es hoy). Una sola consulta. */
export async function channelMixCounts(
  db: D1Database,
  tenant: Tenant,
  platform: PanelPlatform,
  language: string,
  dayKey: string,
  nowMs: number,
): Promise<ChannelMixCounts> {
  const dayStart = santiagoWallToUtcMs(dayKey, "00:00");
  const dayEnd = dayStart + 24 * 3600 * 1000;
  const isToday = dayKey === santiagoDayKeyMs(nowMs);
  const out: ChannelMixCounts = { clips: 0, sabias_que: 0, clipsPosted: 0, sabiasPosted: 0 };
  const posted = await db
    .prepare(
      "SELECT kind, deleted_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? " +
        "AND state = 'posted' AND posted_day = ? LIMIT 100",
    )
    .bind(tenant, platform, language, dayKey)
    .all<{ kind: string; deleted_at: number | null }>()
    .catch(() => ({ results: [] as Array<{ kind: string; deleted_at: number | null }> }));
  for (const r of posted.results ?? []) {
    if (r.deleted_at !== null && r.deleted_at !== undefined) continue; // no visible: no cuenta
    if (r.kind === "publish") { out.clips++; out.clipsPosted++; }
    if (r.kind === "publish_sabias_que") { out.sabias_que++; out.sabiasPosted++; }
  }
  const scheduled = await db
    .prepare(
      "SELECT kind, next_run_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? " +
        "AND state IN ('scheduled','processing') LIMIT 100",
    )
    .bind(tenant, platform, language)
    .all<{ kind: string; next_run_at: number | null }>()
    .catch(() => ({ results: [] as Array<{ kind: string; next_run_at: number | null }> }));
  for (const r of scheduled.results ?? []) {
    const inDay = r.next_run_at === null || r.next_run_at === undefined
      ? isToday
      : r.next_run_at >= dayStart && r.next_run_at < dayEnd;
    if (!inDay) continue;
    if (r.kind === "publish") out.clips++;
    if (r.kind === "publish_sabias_que") out.sabias_que++;
  }
  return out;
}

/** Material honesto de una cola para este canal, sin job vigente
 *  ni posted visible en él. Solo importa si llega a completar la
 *  mitad (3): lectura acotada de 300 filas prefiltradas hasta
 *  encontrar 3 publicables o agotar la cola — antes una sola
 *  página de 50 con la cabeza podrida afirmaba «sin material» (o
 *  al revés, contaba como publicable lo que el gate frena).
 *
 *  PUBLICABLE = pasa el publishGate REAL (2026-12-13): antes los
 *  clips se contaban con score+vídeo y un «rechazado» de calidad,
 *  así un clip sin subtítulos/sin veredicto v2/SEO<80/sin
 *  categoría/permiso contaba como material de su mitad y la otra
 *  cola no completaba por fallback: el día cerraba bajo 6 con
 *  «material» fantasma. Los «sabías que» tampoco miraban su score
 *  (viralidad propia 45): uno con score 10 contaba igual. Se
 *  evalúa el MATERIAL, no la cuenta (cuota/espaciamiento/
 *  credencial van aparte, como en publish-health): contadores a
 *  0 y cuenta lista, para que «hay material pero la cuenta está
 *  caída» no se confunda con «no hay material».
 *  Si el auto-publicar de esa cola está apagado, su material no
 *  va a salir solo: cuenta 0 y la otra cola completa. */

async function busyOnChannel(
  db: D1Database,
  tenant: Tenant,
  kind: string,
  idColumn: "clip_id" | "sabias_que_id",
  id: number,
  platform: PanelPlatform,
): Promise<boolean> {
  const busy = await db
    .prepare(
      `SELECT id, state, deleted_at FROM jobs WHERE tenant_id = ? AND kind = ? ` +
        `AND ${idColumn} = ? AND platform = ? AND state IN ('scheduled','processing','awaiting_captcha','posted') LIMIT 5`,
    )
    .bind(tenant, kind, id, platform)
    .all<{ id: number; state: string; deleted_at: number | null }>()
    .catch(() => ({ results: [] as Array<{ id: number; state: string; deleted_at: number | null }> }));
  return (busy.results ?? []).some(
    (j) => j.state !== "posted" || j.deleted_at === null || j.deleted_at === undefined,
  );
}

export async function queuePublishableForChannel(
  db: D1Database,
  tenant: Tenant,
  queue: MixQueue,
  platform: PanelPlatform,
  language: string,
  eff: EffectiveSettings,
): Promise<number> {
  try {
    const settings = eff as unknown as Record<string, unknown>;
    const accountLanguage = language === "en" ? "en" : "es";
    if (queue === "sabias_que") {
      if (!eff.sabias_que_auto_publish) return 0;
      let rows: SabiasQueRow[];
      try {
        // Una lectura acotada (300) prefiltrada por estado/vídeo;
        // la evaluación para en cuanto hay 3 publicables.
        const res = await db
          .prepare(
            "SELECT * FROM sabias_que " +
              "WHERE tenant_id = ? AND idioma = ? AND estado IN ('listo','en_cola') " +
              "AND video_r2_key <> '' " +
              "ORDER BY score DESC, created_at DESC, id DESC LIMIT 300",
          )
          .bind(tenant, language)
          .all<SabiasQueRow>();
        rows = res.results ?? [];
      } catch (e) {
        // Módulo sin instalar: no hay material «sabías que».
        if (e instanceof Error && /no such table: sabias_que/i.test(e.message)) return 0;
        throw e;
      }
      let n = 0;
      for (const r of rows) {
        if (n >= DAILY_MIX_PER_QUEUE) break;
        if (!(r.verificacion ?? "").trim()) continue;
        // Score propio (viralidad sabías-que, default 45): el
        // mismo freno de tryEnqueueSabiasQuePublish. Sin score
        // medido (null) no frena, como en el enqueue.
        if (r.score !== null && r.score !== undefined && r.score < eff.sabias_que_min_virality) continue;
        let platforms: string[] = [];
        try {
          const parsed = JSON.parse(r.platforms || "[]") as unknown;
          if (Array.isArray(parsed)) platforms = parsed.filter((x): x is string => typeof x === "string");
        } catch { platforms = []; }
        if (platforms.length > 0 && !platforms.includes(platform)) continue;
        const clip = sabiasQueToClipRow(r);
        const seo = seoForPlatform(clip, platform);
        const reason = publishGate(platform, {
          clip,
          seoScore: seo.score,
          seoOverride: seo.override,
          queue: "sabias_que",
          publishedToday: 0,
          publishedLast24h: 0,
          lastPublishedAtMs: null,
          streamerAllowed: true,
          settings,
          accountLanguage,
          accountReady: true,
        });
        if (reason !== null) continue;
        if (!(await busyOnChannel(db, tenant, "publish_sabias_que", "sabias_que_id", r.id, platform))) n++;
      }
      return n;
    }
    if (!eff.auto_publish_top) return 0;
    const res = await db
      .prepare(
        "SELECT * FROM clips " +
          "WHERE tenant_id = ? AND language = ? AND archived = 0 " +
          "AND status IN ('en_carpeta','aprobado','programado') AND publish_blocked = 0 " +
          "AND video_r2_key <> '' " +
          "ORDER BY score DESC, created_at DESC, id DESC LIMIT 300",
      )
      .bind(tenant, language)
      .all<ClipRow>();
    let n = 0;
    for (const clip of res.results ?? []) {
      if (n >= DAILY_MIX_PER_QUEUE) break;
      if ((clip.score ?? 0) < (eff.min_virality ?? 45)) continue;
      // Permiso del streamer: solo se consulta si el clip tiene
      // influencer (sin JOIN: la lectura queda simple y acotada).
      let streamerAllowed = clip.influencer_id == null;
      if (!streamerAllowed) {
        const inf = await db
          .prepare("SELECT permission, active FROM influencers WHERE id = ? AND tenant_id = ?")
          .bind(clip.influencer_id, tenant)
          .first<{ permission: number | null; active: number | null }>()
          .catch(() => null);
        streamerAllowed = inf?.permission === 1 && inf?.active === 1;
      }
      const seo = seoForPlatform(clip, platform);
      const reason = publishGate(platform, {
        clip,
        seoScore: seo.score,
        seoOverride: seo.override,
        queue: "clips",
        publishedToday: 0,
        publishedLast24h: 0,
        lastPublishedAtMs: null,
        streamerAllowed,
        settings,
        accountLanguage,
        accountReady: true,
      });
      if (reason !== null) continue;
      if (!(await busyOnChannel(db, tenant, "publish", "clip_id", clip.id, platform))) n++;
    }
    return n;
  } catch {
    // Sin lectura no se afirma «sin material»: se devuelve la
    // mitad completa para NO abrir el fallback por un error
    // (la mezcla se mantiene; el verificador alerta si el día
    // proyecta bajo 6).
    return DAILY_MIX_PER_QUEUE;
  }
}

/** Caché corta de conteos por canal/día dentro del isolate: el
 *  ciclo encola varios jobs seguidos y cada uno consultaba la
 *  mezcla; noteMixJobCreated mantiene el conteo al día entre
 *  lecturas (TTL corto: un job de otro isolate se ve al vencer). */
const MIX_CACHE_TTL_MS = 60 * 1000;
const mixCache = new WeakMap<
  D1Database,
  Map<string, { at: number; counts: ChannelMixCounts }>
>();

export function noteMixJobCreated(
  db: D1Database,
  tenant: Tenant,
  platform: PanelPlatform,
  language: string,
  dayKey: string,
  queue: MixQueue,
): void {
  const entry = mixCache.get(db)?.get(`${tenant}|${platform}|${language}|${dayKey}`);
  if (entry) entry.counts[queue]++;
}

/** Valla 3+3 del enqueue automático para UN canal. Registra el
 *  fallback en worker_events (dedupe 6 h del propio log: el
 *  mensaje es estable por canal+día+cola). */
export async function checkDailyMix(
  db: D1Database,
  tenant: Tenant,
  queue: MixQueue,
  platform: PanelPlatform,
  language: string,
  dayKey: string,
  nowMs: number,
  eff: EffectiveSettings,
): Promise<MixDecision & { counts: ChannelMixCounts }> {
  const key = `${tenant}|${platform}|${language}|${dayKey}`;
  let perDb = mixCache.get(db);
  if (!perDb) { perDb = new Map(); mixCache.set(db, perDb); }
  let entry = perDb.get(key);
  if (!entry || nowMs - entry.at > MIX_CACHE_TTL_MS) {
    entry = { at: nowMs, counts: await channelMixCounts(db, tenant, platform, language, dayKey, nowMs) };
    perDb.set(key, entry);
  }
  const counts = entry.counts;
  const own = counts[queue];
  const otherQueue: MixQueue = queue === "clips" ? "sabias_que" : "clips";
  const other = counts[otherQueue];
  // Solo se mira el material de la otra cola si hace falta
  // decidir el fallback (lectura D1 evitada en el caso normal).
  const otherPublishable = own >= DAILY_MIX_PER_QUEUE && own + other < DAILY_MIX_TOTAL
    ? await queuePublishableForChannel(db, tenant, otherQueue, platform, language, eff)
    : DAILY_MIX_PER_QUEUE;
  const decision = mixDecision({ own, other, otherPublishable, queue });
  if (decision.allowed && decision.fallback) {
    await logWorkerEvent(
      db,
      "mezcla_3_3",
      `Mezcla 3+3 fallback ${dayKey} ${platform} ${language}: ${QUEUE_LABEL[queue]} completa sobre su mitad ` +
        `porque ${QUEUE_LABEL[otherQueue]} no tiene material honesto para la suya ` +
        `(${other} en el día + ${otherPublishable} publicables < ${DAILY_MIX_PER_QUEUE}); objetivo ${DAILY_MIX_TOTAL}/día intacto.`,
      tenant,
      { nowMsValue: nowMs },
    ).catch(() => {});
  }
  return { ...decision, counts };
}

// ---------------------------------------------------------------------------
// Proyección de cierre del día calendario.
// ---------------------------------------------------------------------------

export interface DayProjection {
  postedToday: number;
  scheduledToday: number;
  publishable: number;
  /** Huecos extra que caben hoy tras lo programado, con piso
   *  90 min entre publicaciones del canal. */
  extraSlots: number;
  projectedClose: number;
  target: number;
}

/** Proyección pura: publicados visibles + programados de hoy +
 *  min(material publicable, huecos que caben con espaciamiento
 *  90 min antes de medianoche Santiago), con techo el objetivo. */
export function projectDayClose(input: {
  postedToday: number;
  scheduledToday: number;
  publishable: number;
  nowMs: number;
  dayEndMs: number;
  lastPostedAtMs: number | null;
  lastScheduledAtMs: number | null;
  target?: number;
}): DayProjection {
  const target = input.target ?? DAILY_MIX_TOTAL;
  let cursor = Math.max(
    input.nowMs,
    input.lastPostedAtMs !== null ? input.lastPostedAtMs + MIN_PUBLISH_SPACING_MS : 0,
    input.lastScheduledAtMs !== null ? input.lastScheduledAtMs + MIN_PUBLISH_SPACING_MS : 0,
  );
  let extraSlots = 0;
  while (cursor < input.dayEndMs && extraSlots < target) {
    extraSlots++;
    cursor += MIN_PUBLISH_SPACING_MS;
  }
  const base = input.postedToday + input.scheduledToday;
  const projectedClose = Math.min(target, base + Math.min(input.publishable, extraSlots));
  return {
    postedToday: input.postedToday,
    scheduledToday: input.scheduledToday,
    publishable: input.publishable,
    extraSlots,
    projectedClose,
    target,
  };
}

// ---------------------------------------------------------------------------
// Telegram: alerta inmediata <6 + informe diario.
// ---------------------------------------------------------------------------

export interface MixAlertChannel {
  platform: PanelPlatform;
  language: "es" | "en";
  label: string;
  projection: DayProjection;
  mix: { clips: number; sabias_que: number };
  reason: string | null;
}

export function buildMixAlertMessage(tenant: Tenant, dayKey: string, channels: MixAlertChannel[]): string {
  const lines = [`⚠️ Proyección bajo ${DAILY_MIX_TOTAL}/día (${tenant}, ${dayKey})`, ""];
  for (const c of channels) {
    lines.push(
      `${c.label}: proyecta cerrar ${c.projection.projectedClose}/${c.projection.target} ` +
        `(publicados hoy ${c.projection.postedToday} — clips ${c.mix.clips} + sabías que ${c.mix.sabias_que} en el día —, ` +
        `programados ${c.projection.scheduledToday}, publicables en cola ${c.projection.publishable}, ` +
        `huecos que caben hoy ${c.projection.extraSlots})` +
        (c.reason ? `\n  Motivo: ${c.reason}` : ""),
    );
  }
  lines.push("", "Ya se intentó destrabar dentro de las reglas (auto-enqueue + revalidación). Revisa el panel: Tracking y Cola.");
  const text = lines.join("\n");
  return text.length <= TELEGRAM_MAX_CHARS ? text : `${text.slice(0, TELEGRAM_MAX_CHARS - 1)}…`;
}

export interface MixNotifyResult {
  sent: boolean;
  via: "telegram" | "log" | "duplicate" | "none";
  reason?: string;
}

/** Envío con degradación a evento+log (mismo patrón que
 *  budget-monitor): sin token o sin chat vinculado no rompe
 *  nada y la alerta queda en worker_events. */
export async function notifyMixMessage(
  env: Env,
  tenant: Tenant,
  message: string,
  fetchFn: typeof fetch = fetch,
): Promise<MixNotifyResult> {
  const firstLine = message.split("\n")[0]?.trim() || "Alerta mezcla 3+3.";
  if (!botConfigured(env)) {
    console.log(`[mezcla-3-3] Telegram sin configurar (falta TELEGRAM_BOT_TOKEN); alerta no enviada: ${firstLine}`);
    return { sent: false, via: "log", reason: "Telegram no configurado." };
  }
  let chatId: string | null = null;
  try {
    chatId = (await getTelegramLinkByTenant(env.DB, tenant))?.chat_id ?? null;
  } catch { chatId = null; }
  if (!chatId) {
    console.log(`[mezcla-3-3] Sin chat de Telegram vinculado para ${tenant}; alerta no enviada: ${firstLine}`);
    return { sent: false, via: "log", reason: "Sin chat vinculado." };
  }
  const sent = await sendTelegram(env, chatId, message, fetchFn).catch(
    (e) => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }),
  );
  if (!sent.ok) {
    console.log(`[mezcla-3-3] Telegram falló: ${sent.error ?? `HTTP ${sent.status}`}. ${firstLine}`);
    return { sent: false, via: "log", reason: sent.error ?? `HTTP ${sent.status}` };
  }
  return { sent: true, via: "telegram" };
}

/** Alerta inmediata: solo canales que proyectan cerrar bajo su
 *  objetivo. Dedupe 6 h por canal+día: el evento
 *  `alerta_6dia` con prefijo estable es la marca (hasRecent…
 *  antes de escribir); los canales ya avisados en la ventana no
 *  se repiten, los nuevos sí salen en el mismo mensaje. */
export async function maybeAlertProjectedBelowSix(
  env: Env,
  tenant: Tenant,
  channels: MixAlertChannel[],
  nowMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<MixNotifyResult> {
  const below = channels.filter((c) => c.projection.projectedClose < c.projection.target);
  if (below.length === 0) return { sent: false, via: "none" };
  const dayKey = santiagoDayKeyMs(nowMs);
  const fresh: MixAlertChannel[] = [];
  for (const c of below) {
    const prefix = `Alerta 6/día ${dayKey} ${c.platform} ${c.language}:`;
    const recent = await hasRecentWorkerEvent(env.DB, tenant, "alerta_6dia", prefix, MIX_ALERT_DEDUPE_MS, nowMs)
      .catch(() => false);
    if (!recent) fresh.push(c);
  }
  if (fresh.length === 0) return { sent: false, via: "duplicate", reason: "Ya avisado en las últimas 6 h." };
  const message = buildMixAlertMessage(tenant, dayKey, fresh);
  // El evento va SIEMPRE (también si Telegram degrada): es la
  // marca de dedupe y la alerta visible en el panel.
  for (const c of fresh) {
    await logWorkerEvent(
      env.DB,
      "alerta_6dia",
      `Alerta 6/día ${dayKey} ${c.platform} ${c.language}: proyecta cerrar ` +
        `${c.projection.projectedClose}/${c.projection.target} (publicados ${c.projection.postedToday}, ` +
        `programados ${c.projection.scheduledToday}, publicables ${c.projection.publishable}).` +
        (c.reason ? ` Motivo: ${c.reason}` : ""),
      tenant,
      { nowMsValue: nowMs },
    ).catch(() => {});
  }
  return notifyMixMessage(env, tenant, message, fetchFn);
}

export function buildMixDailyReport(input: {
  tenant: Tenant;
  dayKey: string;
  channels: Array<MixAlertChannel & { bloqueo: string | null }>;
}): string {
  const lines = [`📊 Cierre del día ${DAILY_MIX_TOTAL}/canal — mezcla 3+3 (${input.tenant}, ${input.dayKey})`, ""];
  if (input.channels.length === 0) lines.push("Sin canales conectados.");
  for (const c of input.channels) {
    const p = c.projection;
    lines.push(
      `${c.label}: ${p.postedToday} publicados visibles hoy (clips ${c.mix.clips} + sabías que ${c.mix.sabias_que} en el día), ` +
        `${p.scheduledToday} programados, proyección de cierre ${p.projectedClose}/${p.target}` +
        (p.projectedClose < p.target ? " ⚠️" : " ✓") +
        (c.bloqueo ? `\n  Bloqueo: ${c.bloqueo}` : c.reason && p.projectedClose < p.target ? `\n  Motivo: ${c.reason}` : ""),
    );
  }
  const text = lines.join("\n");
  return text.length <= TELEGRAM_MAX_CHARS ? text : `${text.slice(0, TELEGRAM_MAX_CHARS - 1)}…`;
}

/** Informe diario 23:40–23:59 Santiago, una vez por día (marca
 *  en settings: sobrevive al reciclaje del isolate). Fuera de
 *  la ventana no lee ni escribe nada. `channels` lo compone el
 *  llamador desde el verificador (index.ts) para no duplicar
 *  consultas; si viene null, no hay informe que componer. */
export async function maybeSendMixDailyReport(
  env: Env,
  tenant: Tenant,
  nowMs: number,
  channels: Array<MixAlertChannel & { bloqueo: string | null }> | null,
  fetchFn: typeof fetch = fetch,
): Promise<MixNotifyResult | null> {
  try {
    const parts = santiagoParts(new Date(nowMs));
    if (parts.hour !== MIX_DAILY_REPORT_HOUR || parts.minute < MIX_DAILY_REPORT_MINUTE_FROM) return null;
    if (channels === null) return null;
    const settings = await getSettings(env.DB, tenant).catch(() => ({} as Record<string, unknown>));
    if (settings[MIX_DAILY_REPORT_DAY_KEY] === parts.day) {
      return { sent: false, via: "duplicate", reason: "Ya enviado hoy." };
    }
    // Marca ANTES de enviar: un fallo de Telegram degrada a log
    // y no se reintenta cada 10 min hasta medianoche.
    await saveSettings(env.DB, tenant, { ...settings, [MIX_DAILY_REPORT_DAY_KEY]: parts.day }).catch(() => {});
    const message = buildMixDailyReport({ tenant, dayKey: parts.day, channels });
    await logWorkerEvent(env.DB, "informe_6dia", message.split("\n").slice(0, 1).join(""), tenant).catch(() => {});
    return await notifyMixMessage(env, tenant, message, fetchFn);
  } catch (e) {
    console.log(`[mezcla-3-3] Informe diario falló: ${e instanceof Error ? e.message : String(e)}`);
    return { sent: false, via: "log", reason: e instanceof Error ? e.message : String(e) };
  }
}

export function mixChannelLabel(platform: PanelPlatform, language: "es" | "en"): string {
  return `${panelPlatformLabel(platform)} · ${language === "en" ? "inglés" : "español"}`;
}
