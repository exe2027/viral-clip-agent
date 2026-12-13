// Cola de jobs del Worker: el usuario solo toca Configuración y el
// botón Iniciar; todo lo demás (jobs, reintentos, anti-duplicado,
// prioridades) es interno y automático. Vía principal: SOLO
// Cloudflare (ver COMPUTE.md). El corte/subtítulos son manuales
// (el usuario sube el MP4 9:16); GitHub Actions es solo alternativa.
//
// Estados de un job: scheduled → processing → posted | failed,
// más draft (no se puede subir por API: falta algo, con motivo) y
// awaiting_captcha (solo TikTok por navegador, futuro).
// `posted` EXIGE evidence_url: sin URL pública no hay posted.
//
// Anti-duplicado: idempotency_key = sha256(clip|platform|cuenta|fecha)
// UNIQUE. Un job en processing o posted con la misma clave nunca se
// vuelve a subir.
// Reintentos: solo fallos transitorios (5xx, rate limit, red), máx. 3,
// con backoff (1, 5, 15, 60 min, máx. 3 reintentos/día; A4). Un fallo final (copyright, formato
// tras 1 reintento) va a failed + aviso, nunca reintento ciego.
// Atascos: un job en processing más de 30 min se marca stalled,
// se registra en Tracking (clip_events / worker_events) y se crea
// una notificación visible en el panel. Nunca silencio.

import type { D1Database, Env } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  SPAM_PAUSE_HOURS,
  PANEL_PLATFORMS,
  accountPausedUntilMs,
  clipLanguage,
  countPublishedLast24h,
  DAILY_FLOOR_PER_PLATFORM,
  effectiveSettings,
  getApiAccountByPlatform,
  getClip,
  getSabiasQue,
  getSettings,
  getTelegramLinkByTenant,
  isRestDayEffective,
  listApiAccounts,
  listClipStats,
  listPublishedClips,
  listQueueClips,
  listSabiasQue,
  parsePlatforms,
  boostBonusByClip,
  sabiasQuePlatformsForLanguage,
  sabiasQueToClipRow,
  setSabiasQueEstado,
  type SabiasQueRow,
  EVENT_DEDUPE_WINDOW_MS,
  lastIdenticalNotificationAt,
  MOMENT_TOLERANCE_S,
  logClipEvent,
  logWorkerEvent,
  maturityOut,
  platformMax,
  queueClipCompare,
  randomPublishDelayMs,
  MAX_PUBLISH_SPACING_MS,
  MIN_PUBLISH_SPACING_MS,
  recordEventCounter,
  refreshAccountMaturity,
  santiagoDayKeyMs,
  santiagoWallToUtcMs,
  saveSettings,
  stampCampaignSubmissionPosted,
  toApiPlatform,
  updateClipPublishState,
  updateClipPublishStates,
  withAccountPause,
  type ClipRow,
  type EffectiveSettings,
  type PanelPlatform,
  type PlatformPublishEntry,
} from "./db";
import { botConfigured, isRateLimitText, sendTelegram } from "./telegram";
import { dispatchPublishStep, type PublishResult } from "./publish/index";
import { appendWalEntry, flushWal, isD1QuotaError } from "./wal";
// Guardián de presupuesto D1 (A1, 2026-11-20): el ciclo crea el
// guardián una vez (contador cacheado en memoria) y lo deja
// vigente para que logWorkerEvent/logClipEvent frenen lo no
// esencial sin pasarlo por cada llamada.
import { createBudgetGuard, setCurrentBudgetGuard } from "./budget";
import { collectAnalytics } from "./publish/stats";
import { runEngagement } from "./publish/native-engagement";
import {
  backfillRetentionDeadlines,
  stampRetentionDeadline,
  sweepExpiredRetentions,
  type RetentionSweepResult,
} from "./r2-retention";
// Frenos anti-recaída A4 (2026-11-20): los umbrales viven en
// retry.ts (única fuente); aquí solo se re-exportan los nombres
// históricos para que los tests y gate.ts no cambien.
import {
  MAX_RETRIES_PER_DAY,
  MAX_TRANSIENT_RETRIES,
  RETRY_BACKOFF_MS as RETRY_BACKOFF_MS_SRC,
  RETRY_BACKOFF_MINUTES as RETRY_BACKOFF_MINUTES_SRC,
  autoEnqueueAllowed,
  checkQuotaBreaker,
  isQuotaBreakerOpen,
  noteQuotaAlertAttempt,
  quotaAlertDue,
  retriesToday,
  nextRetryDelayMs,
  santiagoDayStartMs,
  tripQuotaBreaker,
  type AutoEnqueueAttemptState,
} from "./retry";
export { MAX_RETRIES_PER_DAY, RETRY_BACKOFF_MINUTES_SRC as RETRY_BACKOFF_MINUTES, RETRY_BACKOFF_MS_SRC as RETRY_BACKOFF_MS };
export { MAX_TRANSIENT_RETRIES };
import { cycleGate, idleCycleGate, markCycleReview, type CycleGateDecision } from "./cycle-gate";
import { rollingMaxFor, sabiasQueRollingMaxFor } from "./limits";
import { heavySlotForCycle } from "./subrequest-budget";
// Gates (publishGate, seoForPlatform, santiagoDayKey): viven en
// gate.ts desde 2026-11-18 (hallazgo M1) para que el dispatch
// pueda re-chequear sin importación circular. Se re-exportan para
// que index.ts y los tests sigan importando desde aquí.
import { classifyGateBlock, effectiveDailyPlan, recheckPublishGate, releasePublishSlot, santiagoDayKey, publishGate, rateLimitGate, seoForPlatform } from "./gate";
export { classifyGateBlock, publishGate, rateLimitGate, santiagoDayKey, seoForPlatform, type GateContext } from "./gate";
// Puerta de calidad B4 (2026-11-20): los umbrales y el veredicto
// viven en quality-gate.ts (única fuente); aquí solo se aplica.
import {
  QUALITY_ALERT_MIN_SAMPLE,
  QUALITY_DISCARD_ALERT_PCT,
  qualityGateForClip,
  qualityGateUnmeasured,
} from "./quality-gate";
// Encolado (2026-11-30 noche): las primitivas de encolado viven en
// enqueue.ts; aquí se importan las que usa el ciclo y se re-exportan
// todas para los importadores existentes (index.ts, mcp.ts, tests).
import {
  linkedPlatforms,
  maybeMarkSabiasQuePublished,
  repairOrphanPublishJobs,
  tryEnqueueClipPublish,
  tryEnqueueSabiasQuePublish,
} from "./enqueue";
export {
  enqueuePublishJobs,
  enqueueSabiasQueJobs,
  findSameMomentPostedJob,
  idempotencyKey,
  linkedPlatforms,
  maybeMarkSabiasQuePublished,
  repairOrphanPublishJobs,
  sabiasQueIdempotencyKey,
  tryEnqueueClipPublish,
  tryEnqueueSabiasQuePublish,
  type EnqueuePublishResult,
  type OrphanRepairResult,
} from "./enqueue";

export type JobKind = "vod_check" | "cut" | "subtitle" | "package" | "publish" | "metrics" | "publish_sabias_que";
export type JobState = "scheduled" | "processing" | "posted" | "failed" | "draft" | "awaiting_captcha";

export interface JobRow {
  id: number;
  tenant_id: Tenant;
  kind: JobKind;
  clip_id: number | null;
  /** 0046: job de un "sabías que" (kind='publish_sabias_que'):
   *  referencia la fila sabias_que; clip_id es NULL en ese caso. */
  sabias_que_id?: number | null;
  platform: PanelPlatform | null;
  api_account_id: number | null;
  state: JobState;
  idempotency_key: string | null;
  resume_data: string | null; // JSON: publish_id, container_id, session URL, bytes subidos…
  platform_id: string | null;
  evidence_url: string | null;
  title: string;
  caption: string;
  r2_key: string | null;
  // 0019 (DOS COLAS): idioma del clip al encolar ("es" | "en").
  // Los topes se cuentan por plataforma+idioma con esta columna.
  language: string;
  posted_day: string | null; // YYYY-MM-DD America/Santiago (cupo diario)
  attempts: number;
  last_error: string | null;
  retryable: number;
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
  // 0021: quién tiene el job ('worker' | 'bridge' | null).
  claimed_by?: string | null;
  // 0022: token de la corrida que reclamó el job (16 bytes
  // aleatorios, hex). Los apply lo exigen en su UPDATE: el apply
  // de un reclamo viejo no pisa al reclamo vigente.
  run_token?: string | null;
  // 0022: día del cupo diario que tiene este job (jobs.slot_day).
  slot_day?: string | null;
  // 0029: publicación MANUAL (2026-11-19): 1 si el job nació del
  // botón "Publicar ahora" (salta tope+espaciamiento en el gate,
  // el re-chequeo y la reserva); 0 si nació del auto-enqueue.
  manual?: number | null;
}

const STALL_AFTER_MS = 30 * 60 * 1000; // 30 min en processing = atascado

/** ¿Es un error de spam o de límite de publicaciones (regla 8)?
 *  Estos NO se reintentan el mismo día: se detiene esa cuenta,
 *  se pausa 48 h y se reprograma al día siguiente. Un 429, un 5xx
 *  o un fallo de red son TEMPORALES y sí reintentan con backoff:
 *  por eso "429" solo no clasifica como spam, y tampoco un
 *  "rate limit" genérico sin mencionar publicaciones (p. ej. un
 *  límite de lectura de la API). */
export function isSpamLimitError(reason: string): boolean {
  const r = reason.toLowerCase();
  return (
    r.includes("spam") ||
    r.includes("too_many_posts") ||
    r.includes("too many posts") ||
    r.includes("demasiadas publicaciones") ||
    r.includes("límite de publicaciones") ||
    r.includes("limite de publicaciones") ||
    r.includes("spam_risk_too_many_posts") ||
    r.includes("shadowban") ||
    r.includes("cuenta restringida") ||
    r.includes("restringida por") ||
    r.includes("aviso de la plataforma") ||
    r.includes("posting limit") ||
    r.includes("publish limit") ||
    r.includes("post limit")
  );
}

/** Pausa una cuenta 48 h por spam/límite (regla 6): se guarda en
 *  settings (account_pauses, sin migración — ver db.ts), se
 *  registra en worker_events y se avisa por Telegram si hay
 *  vínculo (vía notify, que ya hace ambas cosas). El clip queda
 *  para reprogramar al día siguiente: el job va a failed
 *  NO reintentable y la Cola lo puede volver a encolar mañana
 *  (el gate lo frena mientras dure la pausa). Nunca se esquiva
 *  cambiando de cuenta, IP o método. */
export async function pauseAccountForSpam(
  db: D1Database,
  tenant: Tenant,
  accountId: number | null,
  reason: string,
  env?: Env,
  now = Date.now(),
): Promise<number | null> {
  if (!accountId) return null;
  const until = now + SPAM_PAUSE_HOURS * 3600 * 1000;
  const settings = await getSettings(db, tenant);
  await saveSettings(db, tenant, withAccountPause(settings, accountId, until, now));
  await notify(db, {
    kind: "failed",
    message: `Cuenta #${accountId} en pausa 48 h por spam/límite (${reason}). No se reintenta hoy; se reprograma mañana.`,
  }, tenant, env);
  return until;
}

const nowMs = () => Date.now();

/** Token de corrida (migración 0022, NEEDS-VALIDATION §3): 16
 *  bytes aleatorios en hex. Se genera dentro del reclamo del
 *  ciclo y se guarda en jobs.run_token; cada apply lo exige en su
 *  UPDATE, así que el apply de un reclamo ya superado (lease
 *  vencido, otro ciclo re-reclamó) no cambia la fila ni dispara
 *  efectos secundarios. */
export function newRunToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** ¿Cambió la fila el UPDATE? D1 siempre devuelve meta.changes
 *  numérico; los dobles de test que no lo modelan devuelven
 *  undefined y se tratan como éxito. Un 0 con run_token presente
 *  significa "otro reclamo ganó": el llamador NO ejecuta los
 *  efectos secundarios (published_count, clip, avisos). */
function updateChanged(res: { meta: { changes?: number } }): boolean {
  return res.meta.changes === undefined || res.meta.changes >= 1;
}

/** UPDATE de apply con valla de run_token: si el snapshot trae
 *  token, la fila solo cambia si sigue en manos de ese reclamo;
 *  sin token (puente, filas legacy) se mantiene el
 *  comportamiento antiguo sin valla. Devuelve si cambió la fila. */
async function fencedJobUpdate(
  db: D1Database,
  job: JobRow,
  setSql: string,
  setBinds: unknown[],
): Promise<boolean> {
  const token = job.run_token ?? null;
  const sql = token
    ? `UPDATE jobs SET ${setSql} WHERE id = ? AND tenant_id = ? AND run_token = ?`
    : `UPDATE jobs SET ${setSql} WHERE id = ? AND tenant_id = ?`;
  const binds = token ? [...setBinds, job.id, job.tenant_id, token] : [...setBinds, job.id, job.tenant_id];
  const res = await db.prepare(sql).bind(...binds).run();
  return updateChanged(res);
}



// ---------------------------------------------------------------------------
// Notificaciones: visibles en el panel SIEMPRE; por Telegram SOLO
// por la v2 multi-tenant (2026-11-18, migración 0023): el chat sale
// de telegram_links por tenant y el token es el secreto
// TELEGRAM_BOT_TOKEN del entorno. La v1 leía
// settings.telegram_bot_token/chat_id, claves que effectiveSettings
// excluye explícitamente ("NUNCA secretos"): ese camino estaba
// MUERTO (H1) y se borró. Sin env (llamadas de test o de código
// sin Worker) o sin vínculo, el aviso vive solo en el panel.
// Solo kinds failed/stall/captcha/credential/milestone se envían por
// Telegram; "info" (borradores) no. Dedup (2026-11-19): el MISMO
// aviso (mismo tenant, kind y mensaje) no se repite en 6 h: cada
// verificación fallida repetida (pulsar Verificar dos veces,
// re-guardar la credencial) mandaba el mismo mensaje por Telegram
// y dejaba otra fila en el panel (155 mensajes sin leer). Si el
// mensaje cambia (otra cuenta, otro motivo) sí se avisa, porque es
// información nueva. Si el envío falla, queda en worker_events y no
// se reintenta en bucle: que Telegram falle no tumba el aviso.
// ---------------------------------------------------------------------------
export interface NotifyInput {
  kind: "stall" | "captcha" | "credential" | "failed" | "milestone" | "info";
  clipId?: number | null;
  message: string;
}

/** Ventana de deduplicación de avisos (A2): la misma que la dedupe
 *  de eventos (EVENT_DEDUPE_WINDOW_MS, db.ts). Antes era una
 *  constante duplicada en este archivo con el mismo valor 6 h:
 *  un valor, un sitio (single-source config). Se conserva el nombre
 *  para no romper importadores externos. */
export const NOTIFY_DEDUP_WINDOW_MS = EVENT_DEDUPE_WINDOW_MS;

export async function notify(db: D1Database, input: NotifyInput, tenant: Tenant, env?: Env): Promise<void> {
  const now = nowMs();
  // Dedup entre llamadas: si el mismo aviso ya se guardó hace menos
  // de la ventana, no se repite (ni fila en el panel ni Telegram).
  // Falla abierto: si la consulta falla, el aviso se envía igual.
  // A2: la comprobación vive en db.ts (lastIdenticalNotificationAt,
  // misma ventana que el resto de eventos, con LIMIT 1: la consulta
  // anterior traía TODAS las filas idénticas) y el aviso suprimido
  // deja una muestra horaria en event_counters.
  const last = await lastIdenticalNotificationAt(db, tenant, input.kind, input.message);
  if (typeof last === "number" && now - last < NOTIFY_DEDUP_WINDOW_MS) {
    await recordEventCounter(db, "notifications", tenant, input.kind, input.message, last, now);
    return;
  }
  await db
    .prepare("INSERT INTO notifications (tenant_id, kind, clip_id, message, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(tenant, input.kind, input.clipId ?? null, input.message, now)
    .run();
  if (input.clipId) {
    // En Tracking, un hito es buena noticia, no un fallo: solo
    // failed/stall (y los avisos de alerta antiguos) marcan failed.
    await logClipEvent(db, input.clipId, "aviso", "sistema", input.message, input.kind !== "info" && input.kind !== "milestone", tenant);
  } else {
    await logWorkerEvent(db, "aviso", input.message, tenant);
  }
  // Telegram v2: solo avisos de alerta, con env y vínculo.
  if (input.kind === "info" || !env || !botConfigured(env)) return;
  const link = await getTelegramLinkByTenant(db, tenant).catch(() => null);
  if (!link) return; // Sin vínculo, no se envía nada a nadie.
  let text = `🎬 Clips GTA 6: ${input.message}`;
  if (input.kind === "failed" && isRateLimitText(input.message)) {
    text += "\nNo reintentes hasta que pase el enfriamiento: es un límite de frecuencia, no un fallo de tu clip.";
  }
  try {
    const sent = await sendTelegram(env, link.chat_id, text);
    if (!sent.ok) {
      await logWorkerEvent(db, "aviso", `No se pudo enviar el aviso por Telegram (${sent.error ?? `HTTP ${sent.status}`}). El aviso sigue visible en el panel.`, tenant);
    }
  } catch {
    // Que Telegram falle no tumba el aviso del panel.
    await logWorkerEvent(db, "aviso", "No se pudo enviar el aviso por Telegram. El aviso sigue visible en el panel.", tenant);
  }
}

// ---------------------------------------------------------------------------
// Alerta única de cuota D1 agotada (A4, 2026-11-20).
// Una sola alerta por día de Santiago (dedupe en memoria, ver
// retry.ts: quotaAlertDue). Bajo el 7500 la escritura del aviso en
// el panel MUERE por la propia cuota (notify INSERTa en
// notifications), así que el aviso va por dos vías, en orden:
//   1. notify() (panel + Telegram si la escritura pasa — p. ej.
//      si la cuota se liberó entre el 7500 y la alerta);
//   2. Telegram directo (solo lectura de telegram_links + fetch:
//      no escribe en D1, así que sobrevive a la cuota agotada).
// Si ninguna vía entrega, devuelve "failed" y se puede reintentar
// pasado 1 h (QUOTA_ALERT_RETRY_MIN_MS); si alguna entrega,
// devuelve "sent" y no se repite en el día. Nunca levanta: una
// alerta que falla no tumba el ciclo ni el job.
// ---------------------------------------------------------------------------
export async function alertQuotaExhausted(
  db: D1Database,
  tenant: Tenant,
  env?: Env,
  now = nowMs(),
): Promise<"sent" | "already" | "failed"> {
  const todayKey = santiagoDayKey();
  if (!quotaAlertDue(now, todayKey)) return "already";
  const message =
    "Cuota D1 agotada (error 7500): los bucles automáticos están parados hasta las 21:00 (-03). Nada se reintentó; se reanudan solos al liberarse la cuota.";
  let sent = false;
  try {
    await notify(db, { kind: "failed", message }, tenant, env);
    sent = true;
  } catch {
    // La escritura del aviso murió por la cuota: Telegram directo.
  }
  if (!sent && env && botConfigured(env)) {
    try {
      const link = await getTelegramLinkByTenant(db, tenant);
      if (link) {
        const res = await sendTelegram(env, link.chat_id, `🎬 Clips GTA 6: ${message}`);
        sent = res.ok;
      }
    } catch {
      sent = false;
    }
  }
  noteQuotaAlertAttempt(now, sent, todayKey);
  return sent ? "sent" : "failed";
}

// ---------------------------------------------------------------------------
// Alerta de descartes por calidad B4 (2026-11-20).
// Si los descartes por la puerta de calidad de HOY (día de
// Santiago) superan QUALITY_DISCARD_ALERT_PCT (30%) de los clips
// considerados, se avisa UNA vez al día: el render o el validador
// están fallando en serie y la Cola se va a secar. Definiciones
// (solo lecturas para calcularlas; la única escritura es el aviso
// mismo, y solo si toca):
// - descartados hoy: clips distintos con un evento "Publicación
//   frenada ...: calidad: ..." hoy (el motivo del gate deja esa
//   marca en clip_events; ver publishGate + quality-gate.ts).
// - considerados hoy: descartados + clips distintos con un job
//   publish creado hoy (los que pasaron la puerta y se encolaron).
// - muestra mínima QUALITY_ALERT_MIN_SAMPLE (5): con menos, el %
//   no significa nada.
// Dedupe: en memoria, un aviso por día de Santiago (mismo patrón
// que la alerta de cuota A4); notify() añade su propia dedupe de
// 6 h por mensaje idéntico. Vías como en alertQuotaExhausted:
// notify() (panel + Telegram) y, si la escritura muere (cuota),
// Telegram directo (solo lectura + fetch, no escribe en D1).
// Nunca levanta: una alerta que falla no tumba el ciclo.
// ---------------------------------------------------------------------------
let qualityAlertSentDayKey = "";

/** Solo para tests: vacía la dedupe en memoria de la alerta. */
export function resetQualityAlertStateForTests(): void {
  qualityAlertSentDayKey = "";
}

export async function maybeAlertQualityDiscards(
  db: D1Database,
  tenant: Tenant,
  env?: Env,
  now = nowMs(),
): Promise<"sent" | "already" | "not_due" | "failed"> {
  try {
    const todayKey = santiagoDayKey(new Date(now));
    if (qualityAlertSentDayKey === todayKey) return "already";
    const dayStart = santiagoDayStartMs(now);
    const blockedRows = await db
      .prepare(
        "SELECT DISTINCT clip_id FROM clip_events WHERE tenant_id = ? AND step = 'publicado' AND at >= ? AND message LIKE '%calidad:%'",
      )
      .bind(tenant, dayStart)
      .all<{ clip_id: number }>()
      .catch(() => null);
    const jobRows = await db
      .prepare(
        "SELECT DISTINCT clip_id FROM jobs WHERE tenant_id = ? AND kind = 'publish' AND created_at >= ?",
      )
      .bind(tenant, dayStart)
      .all<{ clip_id: number }>()
      .catch(() => null);
    if (!blockedRows || !jobRows) return "failed";
    const blocked = new Set<number>();
    for (const r of blockedRows.results ?? []) {
      if (typeof r.clip_id === "number") blocked.add(r.clip_id);
    }
    const considered = new Set<number>(blocked);
    for (const r of jobRows.results ?? []) {
      if (typeof r.clip_id === "number") considered.add(r.clip_id);
    }
    if (considered.size < QUALITY_ALERT_MIN_SAMPLE) return "not_due";
    const pct = (blocked.size / considered.size) * 100;
    if (pct <= QUALITY_DISCARD_ALERT_PCT) return "not_due";
    const message =
      `Calidad: ${blocked.size}/${considered.size} clips descartados hoy por la puerta de calidad ` +
      `(${Math.round(pct)}%, umbral ${QUALITY_DISCARD_ALERT_PCT}%) — revisar el render/validador antes de que se seque la Cola.`;
    // Dedupe durable (además de la de memoria): el mensaje lleva
    // los contadores, así que cambia a cada descarte y la dedupe
    // de notify() por mensaje idéntico no lo frenaría. Si hoy ya
    // se avisó por calidad (mismo prefijo), no se repite.
    const already = await db
      .prepare(
        "SELECT created_at FROM notifications WHERE tenant_id = ? AND kind = 'failed' AND message LIKE 'Calidad: % descartados hoy%' AND created_at >= ? LIMIT 1",
      )
      .bind(tenant, dayStart)
      .first<{ created_at: number }>()
      .catch(() => null);
    if (already) {
      qualityAlertSentDayKey = todayKey;
      return "already";
    }
    let sent = false;
    try {
      await notify(db, { kind: "failed", message }, tenant, env);
      sent = true;
    } catch {
      // La escritura del aviso murió (cuota): Telegram directo.
    }
    if (!sent && env && botConfigured(env)) {
      try {
        const link = await getTelegramLinkByTenant(db, tenant);
        if (link) {
          const res = await sendTelegram(env, link.chat_id, `🎬 Clips GTA 6: ${message}`);
          sent = res.ok;
        }
      } catch {
        sent = false;
      }
    }
    if (sent) qualityAlertSentDayKey = todayKey;
    return sent ? "sent" : "failed";
  } catch {
    return "failed";
  }
}




// ---------------------------------------------------------------------------
// Proyección rolling (B3), tope diario proyectado (B3.6) y ancla de
// 24 h (D2) — spec 2026-11-27: viven en floor.ts desde 2026-11-30
// noche (extracción de jobs.ts, sin cambiar comportamiento). Aquí
// solo queda el re-export de los topes (single-source en limits.ts).
// ---------------------------------------------------------------------------

/** Tope rolling 24 h vigente para una plataforma (mismo cálculo
 *  que el gate: YouTube usa su propio tope). Vive en limits.ts
 *  (single-source desde 2026-11-30 noche: gate.ts lo necesita y
 *  no puede importar de jobs.ts por el ciclo jobs→gate); aquí
 *  se re-exporta por compatibilidad con los importadores
 *  existentes. */
export { rollingMaxFor, sabiasQueRollingMaxFor };

// ---------------------------------------------------------------------------
// Auto-enqueue de "SABÍAS QUE" (0046, orden del usuario 2026-11-30
// 13:02: los "sabías que" se publican SOLOS cuando están listos y
// verificados — reemplaza la regla anterior de sí por pieza).
// Detrás del ajuste sabias_que_auto_publish (default true cuando
// el módulo se activa): apagado, no hace nada. Encendido, cada
// ciclo toma los "sabías que" en estado `listo` (ordenados por su
// propio score DESC, como la lista del panel) y encola solos los
// que tienen verificación plano por plano APROBADA, pasando
// EXACTAMENTE por tryEnqueueSabiasQuePublish — el mismo publishGate
// que el botón Encolar, con los topes PROPIOS de la cola (rolling
// 24 h 5, plan/techo diario por plataforma (5 en todas, CUOTAS
// 2026-11-30 13:18), SEO 80, viralidad 45, piso 90 min, 15 min entre
// plataformas, día libre, pausa por spam, calentamiento). Sin verificación aprobada NO se encola
// nunca (aunque esté en `listo`): esa es la guarda que sustituye
// al sí por pieza. Tampoco se tocan `borrador` ni `en_revision`:
// el descubridor sigue metiendo candidatos en `borrador` y solo el
// humano los lleva a `listo` (guion + verificación obligatorios).
// Los contadores son de la cola "sabías que": un clip publicado no
// quita ni da cupo aquí, ni viceversa (REGLA 2026-11-30 11:43). El
// escalonado 90–180 min entre publicaciones lo aplica el
// re-chequeo en ejecución (retry "min90"): los jobs nacen con
// next_run_at NULL como un manual inmediato y, si al vencer
// publicarían a menos de 90 min de la anterior en esa plataforma,
// se reprograman a última + azar(90–180). Cada auto-enqueue queda
// en worker_events (kind "sabias_que"); los frenos ya los registra
// tryEnqueueSabiasQuePublish con su motivo literal. Como el
// auto-enqueue de clips, un fallo aquí nunca tumba el ciclo.
// Se llama en runWorkerCycle DESPUÉS del auto-enqueue de clips y
// ANTES de procesar los jobs, para que lo encolado en este ciclo
// ya se ejecute en este mismo ciclo.
// ---------------------------------------------------------------------------
export interface AutoEnqueueSabiasQueResult {
  enabled: boolean;
  considered: number;
  enqueued: number;
  blocked: number;
}

/** Máx. "sabías que" encolados por ciclo (REGLA GENERAL 2026-11-30
 *  13:24, volumen máximo sin baneo): 5, el tope diario por
 *  plataforma/cuenta (CUOTAS 13:18). Antes era 3 — el mismo piso
 *  que el mínimo diario — y un solo ciclo no podía llenar una
 *  plataforma hasta su tope: con cola verificada suficiente el
 *  ciclo debe apuntar al 5, no al 3. El gate sigue frenando por
 *  plataforma (rolling 5, plan 5, espaciamiento 90–180 min), así
 *  que el tope por ciclo nunca crea más de lo que cabe en el día.
 *  OJO presupuesto de subrequests (~50/invocación, P0 27-11):
 *  5 ítems × 4 plataformas es el peor caso de este pase; si el
 *  ciclo volviera a chocar con "Too many subrequests", bajar de
 *  nuevo a 3 NO cambia el volumen diario (el ciclo siguiente, 5
 *  min después, encola el resto), solo retrasa el llenado. */
const AUTO_ENQUEUE_MAX_SABIAS_QUE_PER_CYCLE = 6;

/** Clave A4 de un «sabías que» en auto_enqueue_attempts: la tabla
 *  es (tenant, clip_id, day) sin FK; los sabías-que usan el id en
 *  NEGATIVO como centinela para compartir el mismo freno A4
 *  (memoria + D1) sin colisionar con un clip del mismo id. */
export function sabiasQueA4Key(sabiasQueId: number): number {
  return -Math.abs(sabiasQueId);
}

export async function autoEnqueueSabiasQue(env: Env, tenant: Tenant): Promise<AutoEnqueueSabiasQueResult> {
  const none: AutoEnqueueSabiasQueResult = { enabled: false, considered: 0, enqueued: 0, blocked: 0 };
  try {
    const settings = await getSettings(env.DB, tenant);
    const eff = effectiveSettings(settings);
    if (!eff.sabias_que_auto_publish) return none;
    // A4: circuito 7500 — con la cuota agotada ni se mira la lista:
    // cada intento escribiría eventos que morirían con 7500.
    if (await checkQuotaBreaker(env.DB, tenant, Date.now())) {
      return { enabled: true, considered: 0, enqueued: 0, blocked: 0 };
    }
    // `listo` + `en_cola` (2026-12-13, completar): un sabías-que
    // encolado a medias (una plataforma frenó el día que entró)
    // quedaba en_cola para siempre sin que nadie completara las
    // plataformas que le faltan — el mismo vídeo no salía en todas
    // las redes. Orden por score propio DESC, como la lista.
    let ready: SabiasQueRow[];
    try {
      const [listos, enCola] = await Promise.all([
        listSabiasQue(env.DB, tenant, { estado: "listo" }),
        listSabiasQue(env.DB, tenant, { estado: "en_cola" }),
      ]);
      ready = [...listos, ...enCola].sort(
        (a, b) => (b.score ?? -1) - (a.score ?? -1) || b.id - a.id,
      );
    } catch (e) {
      // Módulo sin instalar (migración 0046 sin aplicar): la tabla
      // no existe y la auto-publicación simplemente no está activa.
      if (e instanceof Error && /no such table: sabias_que/i.test(e.message)) return none;
      throw e;
    }
    const today = santiagoDayKey();
    let considered = 0;
    let enqueued = 0;
    let blocked = 0;
    let scanned = 0;
    for (const sq of ready) {
      if (considered >= AUTO_ENQUEUE_MAX_SABIAS_QUE_PER_CYCLE) break;
      if (scanned >= AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) break;
      scanned++;
      // Plataformas que aún necesitan trabajo (completar en_cola
      // sin duplicar scheduled/posted de otro día): need=[] no
      // consume considered ni A4.
      const lang = sq.idioma === "en" ? "en" : "es";
      const wanted = parsePlatforms(sq.platforms).filter((pl) =>
        sabiasQuePlatformsForLanguage(lang).includes(pl));
      const vigente = await env.DB
        .prepare(
          "SELECT platform, state, deleted_at FROM jobs WHERE tenant_id = ? AND kind = 'publish_sabias_que' AND sabias_que_id = ?",
        )
        .bind(tenant, sq.id)
        .all<{ platform: string; state: string; deleted_at: number | null }>()
        .catch(() => ({ results: [] as Array<{ platform: string; state: string; deleted_at: number | null }> }));
      const need = wanted.filter((pl) =>
        !(vigente.results ?? []).some((j) =>
          j.platform === pl &&
          (j.state === "scheduled" || j.state === "processing" || j.state === "awaiting_captcha" ||
            (j.state === "posted" && (j.deleted_at === null || j.deleted_at === undefined)))));
      if (need.length === 0) continue;
      // Freno A4 por sabías-que (2026-12-13): antes los 6 primeros
      // `listo` frenados por un motivo duro consumían el ciclo en
      // cada pasada y el resto de la cola nunca se intentaba.
      const a4Key = sabiasQueA4Key(sq.id);
      await seedAutoEnqueueStateFromReads(env.DB, tenant, a4Key, today, Date.now());
      const verdict = autoEnqueueAllowed(
        getAutoEnqueueState(a4Key, today) ?? { attemptsToday: 0, lastAttemptMs: null },
        Date.now(),
      );
      if (!verdict.allowed) continue;
      // GUARDA DE VERIFICACIÓN (orden 2026-11-30 13:02): solo con
      // verificación plano por plano aprobada se encola solo.
      if (!sq.verificacion || !sq.verificacion.trim()) {
        await logWorkerEvent(
          env.DB,
          "sabias_que",
          `Auto-enqueue: sabías que #${sq.id} frenado: está listo pero sin verificación plano por plano aprobada.`,
          tenant,
        ).catch(() => {});
        await recordAutoEnqueueAttempt(env.DB, tenant, a4Key, Date.now(), today);
        continue;
      }
      considered++;
      const r = await tryEnqueueSabiasQuePublish(env, tenant, sq, { actor: "worker", auto: true, platforms: need });
      blocked += r.blocked.length;
      if (r.jobs.length > 0) {
        clearAutoEnqueueState(a4Key);
        await clearAutoEnqueueAttemptPersisted(env.DB, tenant, a4Key, today);
        // El estado pasa a `en_cola` como en el botón Encolar (si
        // ya estaba en_cola, completar lo deja en_cola).
        await setSabiasQueEstado(env.DB, sq.id, tenant, "en_cola").catch(() => undefined);
        enqueued += r.jobs.length;
        await logWorkerEvent(
          env.DB,
          "sabias_que",
          `Auto-enqueue: sabías que #${sq.id} encolado en ${r.jobs.map((j) => j.platform).join(", ")} (listo + verificado).`,
          tenant,
        ).catch(() => {});
      } else if (hasHardBlock(r.blocked)) {
        await recordAutoEnqueueAttempt(env.DB, tenant, a4Key, Date.now(), today);
      }
    }
    return { enabled: true, considered, enqueued, blocked };
  } catch (e) {
    // Que el auto-enqueue falle nunca tumba el ciclo ni la cola.
    await logWorkerEvent(
      env.DB,
      "sabias_que",
      `Auto-enqueue de sabías que falló: ${e instanceof Error ? e.message : String(e)}`,
      tenant,
    ).catch(() => {});
    return { enabled: true, considered: 0, enqueued: 0, blocked: 0 };
  }
}

// ---------------------------------------------------------------------------
// Auto-enqueue de tops medidos (2026-11-19, auto-boost).
// Detrás del ajuste auto_publish_top (default ON desde 2026-11-30
// noche, decisión del usuario; se apaga en Ajustes): apagado, esto
// no hace nada. Cuando está encendido, toma la Cola
// ya ordenada con el boost por tops medidos y encola solos los
// primeros clips sin job publish vigente (máx. 3 por ciclo), pasando
// EXACTAMENTE el mismo publishGate que el botón Publicar (vía
// tryEnqueueClipPublish): plan/techo/espaciamiento por
// plataforma+idioma, SEO, preview, duración, idioma. Cada freno se
// registra con el motivo LITERAL del gate en clip_events +
// worker_events, nunca en silencio. No toca los umbrales 50/90, ni
// la viralidad/SEO, ni el orden manual.
// Se llama en runWorkerCycle DESPUÉS del chequeo isWorkerRunning:
// es el único punto donde /parar lo detiene.
// ---------------------------------------------------------------------------
export interface AutoEnqueueResult {
  enabled: boolean;
  considered: number;
  enqueued: number;
  blocked: number;
  /** Bloqueos por la puerta de calidad B4 en este ciclo. */
  qualityBlocked?: number;
}

/** Motivos de déficit del piso 3/día (SPEC piso-3-por-dia v2 §2). */
export type FloorBlockMotive = "sin clips" | "rolling" | "calentamiento" | "calidad" | "pausa" | "día libre" | "sin cuenta" | "mezcla 3+3";

/**
 * Clasifica una entrada de `blocked` ("<plataforma>: <motivo>") en
 * una de las 7 categorías de motivo del pase del piso (§2), o null
 * cuando es un bloqueo transitorio (p. ej. "menos de 90 min" o
 * "15 min entre plataformas") que no explica un déficit: el
 * trabajo se reintenta en el siguiente ciclo.
 */
export function classifyFloorBlockReason(blockedEntry: string): FloorBlockMotive | null {
  const m = blockedEntry.toLowerCase();
  if (m.includes("mezcla 3+3")) return "mezcla 3+3";
  if (m.includes("calentamiento")) return "calentamiento";
  if (m.includes("rolling")) return "rolling";
  if (m.includes("calidad")) return "calidad";
  if (m.includes("día libre")) return "día libre";
  if (m.includes("pausa") || m.includes("spam")) return "pausa";
  if (m.includes("sin cuenta") || m.includes("sin credencial") || m.includes("no hay cuenta")) return "sin cuenta";
  return null;
}

/** Motivo dominante: el más frecuente; desempate por primer visto; sin razones clasificadas → "sin clips". */
export function dominantFloorMotive(blocked: string[]): FloorBlockMotive {
  const counts = new Map<FloorBlockMotive, number>();
  const seen: FloorBlockMotive[] = [];
  for (const entry of blocked) {
    const m = classifyFloorBlockReason(entry);
    if (m === null) continue;
    if (!counts.has(m)) seen.push(m);
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  let best: FloorBlockMotive = "sin clips";
  let bestN = 0;
  for (const m of seen) {
    const n = counts.get(m) ?? 0;
    if (n > bestN) { best = m; bestN = n; }
  }
  return best;
}

/** Estado de un canal durante el pase del piso (§2). */
interface FloorChannelState {
  key: string;
  platform: PanelPlatform;
  language: "es" | "en";
  floor: number;
  postedToday: number;
  scheduledToday: number;
  lastPostedAtMs: number | null;
  pendingMaxAtMs: number | null;
  /** Clips ya intentados para este canal en este pase (no se reintentan: el gate no cambia dentro del ciclo). */
  tried: Set<number>;
  blocked: string[];
  /** REGLA 2026-12-01: el canal frenó el clip elegido solo por un
   *  motivo que se resuelve en minutos (cross15/min90/spacing):
   *  espera a ESE clip en este pase y no toma otro clip por ese
   *  hueco (el ciclo siguiente lo reintenta ahí). */
  waitingShortLived?: boolean;
}

/**
 * Canales con evento de piso ya escrito hoy (SPEC piso-3-por-dia
 * v2 §2): un evento por canal y día, no uno por ciclo (el ciclo
 * corre cada 5 min y el evento es una señal para la revisión
 * diaria, no un log por intento; además cada Worker tiene un
 * presupuesto de 3.500 eventos/día en D1).
 */
const floorEventLoggedDays = new Set<string>();
export function resetFloorEventLogForTests(): void {
  floorEventLoggedDays.clear();
}

const AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE = 6;

/** Cupo de diversidad (2026-12-02, orden del usuario): máximo 2
 *  momentos distintos por influencer, día (Chile) e idioma en el
 *  auto-enqueue. Cuenta publicados de hoy (posted_day = hoy) +
 *  programados para hoy (next_run_at dentro del día Chile), el
 *  mismo criterio de "hoy" del pase del piso. Clips sin
 *  influencer_id no se bloquean; los "sabías que" van por su
 *  propio pase (kind publish_sabias_que, clip_id NULL) y tampoco.
 *  Fail-open: si el ciclo no encoló nada y solo quedaban clips
 *  sobre el cupo, pasa el mejor de ellos (registrado en
 *  worker_events) para no dejar la cola muerta. */
const MAX_MOMENTS_PER_INFLUENCER_PER_DAY = 2;

/** Máx. clips escaneados por ciclo (60, F4, spec 2026-11-24):
 *  clips visitados, incluidos los saltados por hasVigente o por
 *  A4; acota las lecturas D1 por ciclo aunque los saltos sean
 *  gratis (no consuman `evaluated`). */
const AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE = 60;

/** Techo de clips visitados con cálculo de `need` por ciclo
 *  (2026-12-13): los need=[] no consumen el escaneo de 60, pero
 *  cada visita es 1 lectura D1; 300 acota ese coste por ciclo. */
const AUTO_ENQUEUE_MAX_VISITED_PER_CYCLE = 300;

/** Máx. clips evaluados por ciclo (10): el freno A4 deja SALTAR
 *  clips frenados sin consumir el tope de 3 intentos, así que el
 *  ciclo puede mirar más allá del top-3 atascado; el tope de 10
 *  acota las lecturas por ciclo (la Cola puede tener 150+ clips y
 *  cada evaluación es 1-2 lecturas). */
const AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE = 10;

// ---------------------------------------------------------------------------
// Freno del auto-enqueue por clip (A4, 2026-11-20).
// Freno del auto-enqueue por clip (A4, 2026-11-20; persistencia
// D1 2026-11-26, migración 0045).
// Estado en MEMORIA del Worker (rápido, sobrevive a la cuota
// agotada) + PERSISTENCIA en D1 (tabla auto_enqueue_attempts):
// cada intento fallido hace upsert (attempts + 1) y la siembra tras
// un reinicio lee el valor REAL, no 1. Antes de 0045 el contador
// vivía solo en memoria y la siembra asumía 1 desde clip_events:
// al reciclarse el isolate, los mismos clips con bloqueo duro se
// re-evaluaban eternamente sin llegar nunca a 3 y el escaneo no
// avanzaba (seba 2026-11-26: 0 jobs creados en el día).
// Un "intento fallido" es un ciclo en el que el clip no encoló
// ningún job (todas sus plataformas frenaron). Tras 3 intentos
// fallidos en el día, el clip no se vuelve a intentar hasta mañana;
// entre intentos, el backoff 1/5/15 min (ver autoEnqueueAllowed en
// retry.ts). Un intento que encola jobs limpia el contador (memoria
// + fila D1): el clip progresó.
// La escritura D1 es best-effort (try/catch, nunca levanta): si D1
// falla (p. ej. cuota 7500), el freno en memoria sigue valiendo
// ese ciclo. Coste: 1 escritura por clip frenado y ciclo (máx
// 5/ciclo).
// ---------------------------------------------------------------------------
const autoEnqueueState = new Map<number, { dayKey: string; attemptsToday: number; lastAttemptMs: number | null }>();

export function getAutoEnqueueState(clipId: number, todayKey: string): AutoEnqueueAttemptState | null {
  const st = autoEnqueueState.get(clipId);
  if (!st || st.dayKey !== todayKey) return null;
  return { attemptsToday: st.attemptsToday, lastAttemptMs: st.lastAttemptMs };
}

/** Registra un intento fallido: memoria + upsert en D1
 *  (auto_enqueue_attempts, migración 0045). UPDATE primero y, si
 *  no hay fila, INSERT (se evita ON CONFLICT: mismo patrón que
 *  db.ts). Si otro ciclo insertó la fila entre medias, el INSERT
 *  falla por la PK y se reintenta el UPDATE una vez. Nunca levanta:
 *  si D1 falla, el freno en memoria sigue vigente este ciclo. */
export async function recordAutoEnqueueAttempt(
  db: D1Database,
  tenant: Tenant,
  clipId: number,
  now: number,
  todayKey: string,
): Promise<void> {
  const prev = autoEnqueueState.get(clipId);
  const attemptsToday = prev && prev.dayKey === todayKey ? prev.attemptsToday + 1 : 1;
  autoEnqueueState.set(clipId, { dayKey: todayKey, attemptsToday, lastAttemptMs: now });
  try {
    const updated = await db
      .prepare(
        "UPDATE auto_enqueue_attempts SET attempts = attempts + 1, last_at = ? WHERE tenant_id = ? AND clip_id = ? AND day = ?",
      )
      .bind(now, tenant, clipId, todayKey)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) {
      try {
        await db
          .prepare(
            "INSERT INTO auto_enqueue_attempts (tenant_id, clip_id, day, attempts, last_at) VALUES (?, ?, ?, 1, ?)",
          )
          .bind(tenant, clipId, todayKey, now)
          .run();
      } catch {
        // Carrera: otro ciclo insertó la fila entre el UPDATE y el
        // INSERT; el intento cuenta igual.
        await db
          .prepare(
            "UPDATE auto_enqueue_attempts SET attempts = attempts + 1, last_at = ? WHERE tenant_id = ? AND clip_id = ? AND day = ?",
          )
          .bind(now, tenant, clipId, todayKey)
          .run()
          .catch(() => {});
      }
    }
  } catch {
    // Sin persistencia: el freno en memoria sigue vigente.
  }
}

export function clearAutoEnqueueState(clipId: number): void {
  autoEnqueueState.delete(clipId);
}

/** Limpieza persistida del contador (éxito: el clip progresó).
 *  Borra la fila de hoy en auto_enqueue_attempts para que una
 *  siembra posterior no resucite intentos ya limpiados. Nunca
 *  levanta (best-effort, como el registro). */
export async function clearAutoEnqueueAttemptPersisted(
  db: D1Database,
  tenant: Tenant,
  clipId: number,
  todayKey: string,
): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM auto_enqueue_attempts WHERE tenant_id = ? AND clip_id = ? AND day = ?")
      .bind(tenant, clipId, todayKey)
      .run();
  } catch {
    // Sin limpieza persistida: la memoria ya está limpia y la
    // siembra de un contador viejo es conservadora (1 intento
    // menos ese día), nunca un bloqueo nuevo.
  }
}

/** Solo para tests: vacía el estado en memoria del auto-enqueue. */
export function resetAutoEnqueueStateForTests(): void {
  autoEnqueueState.clear();
}

/** Siembra el estado de un clip desde auto_enqueue_attempts
 *  (migración 0045). Sin estado en memoria para hoy y con fila hoy
 *  en D1, deja { attemptsToday: valor real, lastAttemptMs }. Sin
 *  fila hoy, no deja nada (el clip se intenta sin freno). Nunca
 *  levanta: si la lectura falla, el freno en memoria empieza de
 *  cero. */
export async function seedAutoEnqueueStateFromReads(
  db: D1Database,
  tenant: Tenant,
  clipId: number,
  todayKey: string,
  _now: number,
): Promise<void> {
  const prev = autoEnqueueState.get(clipId);
  if (prev && prev.dayKey === todayKey) return;
  try {
    const row = await db
      .prepare(
        "SELECT attempts, last_at FROM auto_enqueue_attempts WHERE tenant_id = ? AND clip_id = ? AND day = ?",
      )
      .bind(tenant, clipId, todayKey)
      .first<{ attempts: number; last_at: number | null }>();
    if (row && row.attempts > 0) {
      autoEnqueueState.set(clipId, { dayKey: todayKey, attemptsToday: row.attempts, lastAttemptMs: row.last_at });
    }
  } catch {
    // Sin siembra: el freno en memoria empieza de cero.
  }
}

export async function autoEnqueueTopClips(env: Env, tenant: Tenant): Promise<AutoEnqueueResult> {
  const none: AutoEnqueueResult = { enabled: false, considered: 0, enqueued: 0, blocked: 0 };
  try {
    const settings = await getSettings(env.DB, tenant);
    const eff = effectiveSettings(settings);
    if (!eff.auto_publish_top) return none;
    // A4: circuito 7500 — con la cuota agotada ni se mira la Cola:
    // cada intento escribiría eventos que morirían con 7500.
    if (await checkQuotaBreaker(env.DB, tenant, Date.now())) {
      return { enabled: true, considered: 0, enqueued: 0, blocked: 0 };
    }
    const queueRaw = await listQueueClips(env.DB, tenant);
    // Intercalado por idioma (2026-12-04): el presupuesto del
    // ciclo es compartido y la Cola ordena por score sin idioma;
    // ES consumía los 5 considered y EN quedaba 6 días en cero.
    // Round-robin ES/EN preservando el orden interno de cada uno.
    const queue: ClipRow[] = [];
    {
      const byLang = new Map<string, ClipRow[]>();
      for (const c of queueRaw) {
        const lang = c.language === "en" ? "en" : "es";
        if (!byLang.has(lang)) byLang.set(lang, []);
        byLang.get(lang)!.push(c);
      }
      const langs = [...byLang.keys()].sort();
      let pending = queueRaw.length;
      while (pending > 0) {
        for (const lang of langs) {
          const next = byLang.get(lang)!.shift();
          if (next) { queue.push(next); pending--; }
        }
      }
    }
    const today = santiagoDayKey();
    // Cupo de diversidad: momentos de hoy por influencer+idioma.
    // Dos lecturas acotadas (publicados de hoy por posted_day y
    // programados, que son pocos) + una lectura por clip distinto
    // para su influencer. Si algo falla, el cupo arranca vacío
    // (fail-open: nunca tumba el ciclo por diversidad).
    const diversityDayStartMs = santiagoWallToUtcMs(today, "00:00");
    const diversityDayEndMs = santiagoWallToUtcMs(santiagoDayKeyMs(Date.now() + 86400000), "00:00");
    const momentsToday = new Map<string, Set<number>>();
    const countedClipIds = new Set<number>();
    try {
      type DiversityJob = { clip_id: number | null; state: string; posted_day: string | null; next_run_at: number | null };
      const postedRows = await env.DB.prepare(
        "SELECT clip_id, state, posted_day, next_run_at FROM jobs WHERE tenant_id = ? AND kind = 'publish' AND state = 'posted' AND posted_day = ?",
      ).bind(tenant, today).all<DiversityJob>();
      const scheduledRows = await env.DB.prepare(
        "SELECT clip_id, state, posted_day, next_run_at FROM jobs WHERE tenant_id = ? AND kind = 'publish' AND state IN ('scheduled','processing')",
      ).bind(tenant).all<DiversityJob>();
      const todayClipIds = new Set<number>();
      for (const j of postedRows.results) {
        if (j.clip_id !== null && j.clip_id !== undefined) todayClipIds.add(j.clip_id);
      }
      for (const j of scheduledRows.results) {
        if (j.clip_id === null || j.clip_id === undefined) continue;
        if (j.next_run_at !== null && j.next_run_at >= diversityDayStartMs && j.next_run_at < diversityDayEndMs) {
          todayClipIds.add(j.clip_id);
        }
      }
      for (const clipId of todayClipIds) {
        const row = await env.DB.prepare(
          "SELECT id, influencer_id, language FROM clips WHERE tenant_id = ? AND id = ?",
        ).bind(tenant, clipId).first<{ id: number; influencer_id: number | null; language: string | null }>();
        if (!row || row.influencer_id === null || row.influencer_id === undefined) continue;
        const key = `${row.influencer_id}|${clipLanguage(row)}`;
        if (!momentsToday.has(key)) momentsToday.set(key, new Set());
        momentsToday.get(key)?.add(clipId);
        countedClipIds.add(clipId);
      }
    } catch {
      // Sin conteo: el cupo no frena este ciclo.
    }
    const overDiversityCap = (clip: ClipRow): boolean => {
      if (clip.influencer_id === null || clip.influencer_id === undefined) return false;
      // El mismo momento ya contado hoy (completar plataformas
      // que faltan) no es un momento nuevo: no se bloquea.
      if (countedClipIds.has(clip.id)) return false;
      const key = `${clip.influencer_id}|${clipLanguage(clip)}`;
      return (momentsToday.get(key)?.size ?? 0) >= MAX_MOMENTS_PER_INFLUENCER_PER_DAY;
    };
    const noteMomentEnqueued = (clip: ClipRow): void => {
      if (clip.influencer_id === null || clip.influencer_id === undefined) return;
      if (countedClipIds.has(clip.id)) return;
      const key = `${clip.influencer_id}|${clipLanguage(clip)}`;
      if (!momentsToday.has(key)) momentsToday.set(key, new Set());
      momentsToday.get(key)?.add(clip.id);
      countedClipIds.add(clip.id);
    };
    const skippedOverCap: ClipRow[] = [];
    const noteSkippedOverCap = (clip: ClipRow): void => {
      if (!skippedOverCap.some((c) => c.id === clip.id)) skippedOverCap.push(clip);
    };
    let considered = 0;
    let enqueued = 0;
    let blocked = 0;
    let qualityBlocked = 0;
    let evaluated = 0;
    let scanned = 0;
    // REGLA 2026-12-01 (mismo video en todas las redes, orden del
    // usuario 1-dic): plataformas en espera por un freno de minutos
    // (cross15 / min90 / spacing) de UN clip: en este ciclo no se
    // les da otro clip por ese hueco; el ciclo siguiente reintenta
    // el mismo clip ahí (need lo sigue incluyendo mientras no
    // tenga job). Así TikTok no toma el clip #2 mientras el #1
    // solo espera 15 min por su hermano de YouTube. Un freno duro
    // o de día (rolling, tope diario, sin credencial) NO espera:
    // ese momento no puede salir ahí hoy y la plataforma sí toma
    // otro clip. La espera es por ciclo (5 min) y por
    // plataforma+idioma; no toca cuotas, dedup ni el freno A4
    // (los motivos cortos no son duros, así que no aparcan el clip).
    const waitingShortLived = new Set<string>(); // `${platform}|${language}`
    // 0048 (2026-12-10, cuota D1): plataformas vinculadas por
    // idioma, una sola lectura por idioma y ciclo (antes: 3
    // lecturas de api_accounts por clip escaneado/evaluado).
    const linkedByLang = new Map<string, PanelPlatform[]>();
    const linkedFor = async (clip: ClipRow): Promise<PanelPlatform[]> => {
      const lang = clipLanguage(clip);
      let linked = linkedByLang.get(lang);
      if (!linked) {
        linked = await linkedPlatforms(env.DB, tenant, lang);
        linkedByLang.set(lang, linked);
      }
      return linked;
    };
    // Intenta encolar un clip (F1/F1b/F3/F4): calcula las
    // plataformas que aún necesitan trabajo, respeta el freno A4
    // y llama a tryEnqueueClipPublish con ese conjunto como
    // override. Devuelve true si encoló al menos un job.
    const attemptClip = async (
      clip: ClipRow,
      countEvaluated: boolean,
      diversityMode: "normal" | "failOpen" | "exempt" = "normal",
    ): Promise<"enqueued" | "need_empty" | "skipped"> => {
      // B4.1 (spec 2026-11-27): un clip con veredicto rechazado
      // FIRME no se evalúa: ni considered/evaluated, ni intento
      // A4, ni evento de freno. El salto va ANTES de la siembra
      // A4, del chequeo A4 y del cálculo de `need`.
      if (qualityGateForClip(clip).hard === true) return "skipped";
      // Retenido para revisión humana (publish_blocked): el gate lo
      // frena en TODAS las plataformas hasta desbloquearlo en el
      // Editor; evaluarlo consume el presupuesto del ciclo y deja
      // sin hueco a clips viables (seba 2026-12-02: los retenidos
      // top de la Cola aparcaban el auto-enqueue entero).
      if (clip.publish_blocked === 1) return "skipped";
      // Cupo de diversidad: sobre el cupo se salta sin gastar
      // presupuesto; queda anotado para el fail-open de fin de
      // ciclo si no hubo ninguna alternativa que encolara.
      const wasOverCap = overDiversityCap(clip);
      if (wasOverCap && diversityMode === "normal") {
        noteSkippedOverCap(clip);
        return "skipped";
      }
      const linked = await linkedFor(clip);
      const need = await platformsNeedingWork(env.DB, tenant, clip, linked);
      if (need.length === 0) return "need_empty";
      const clipLang = clipLanguage(clip);
      const needOpen = need.filter((p) => !waitingShortLived.has(`${p}|${clipLang}`));
      if (needOpen.length === 0) return "skipped";
      // Freno A4 por clip (memoria + siembra por lectura): un clip
      // que ya falló hoy no se reintenta cada minuto. Sin escribir
      // nada: el salto no deja evento (el motivo ya quedó en
      // Tracking en el intento que frenó).
      await seedAutoEnqueueStateFromReads(env.DB, tenant, clip.id, today, Date.now());
      const verdict = autoEnqueueAllowed(
        getAutoEnqueueState(clip.id, today) ?? { attemptsToday: 0, lastAttemptMs: null },
        Date.now(),
      );
      if (!verdict.allowed) return "skipped";
      // F4: solo los clips que llegan a tryEnqueueClipPublish
      // consumen presupuesto de evaluación (los saltos por
      // hasVigente y por A4 son gratis).
      considered++;
      if (countEvaluated) evaluated++;
      const r = await tryEnqueueClipPublish(env, tenant, clip, { actor: "worker", logToWorkerEvents: true, platforms: needOpen, linkedPlatforms: linked });
      blocked += r.blocked.length;
      // REGLA 2026-12-01: plataformas que frenaron este clip solo
      // por minutos esperan a este clip en este ciclo (ver arriba).
      for (const b of r.blocked) {
        if (b.includes(": ") && shortLivedBlock([b])) {
          waitingShortLived.add(`${b.slice(0, b.indexOf(": "))}|${clipLang}`);
        }
      }
      // Puerta de calidad B4: los bloqueos por calidad cuentan
      // aparte; si hubo al menos uno, se revisa la tasa del día
      // (solo lecturas + aviso si supera el 30%, nunca tumba el
      // ciclo: maybeAlertQualityDiscards nunca levanta).
      qualityBlocked += r.blocked.filter((b) => b.includes(": calidad:")).length;
      if (r.jobs.length > 0) {
        clearAutoEnqueueState(clip.id);
        await clearAutoEnqueueAttemptPersisted(env.DB, tenant, clip.id, today);
        enqueued += r.jobs.length;
        noteMomentEnqueued(clip);
        await logWorkerEvent(
          env.DB,
          "auto_publish",
          `Auto-enqueue: clip #${clip.id} encolado en ${r.jobs.map((j) => j.platform).join(", ")} (top de la Cola con boost).${wasOverCap && diversityMode === "failOpen" ? " Cupo de diversidad: pasó por fail-open (sin alternativa en el ciclo)." : ""}`,
          tenant,
        ).catch(() => {});
        return "enqueued";
      }
      // F3: 0 jobs = todas las plataformas frenaron: intento
      // fallido A4 SOLO si al menos un motivo es duro (los
      // transitorios — espaciamiento, 15 min, 1-por-franja, fuera
      // de franja — no aparcan el clip: se re-evalúa en el
      // siguiente ciclo).
      if (hasHardBlock(r.blocked)) await recordAutoEnqueueAttempt(env.DB, tenant, clip.id, Date.now(), today);
      return "skipped";
    };
    // Techo de visitados con lectura D1 (need) por ciclo: los
    // need=[] no consumen `scanned`, pero tampoco se recorre una
    // Cola infinita de clips completos quemando lecturas.
    let visited = 0;
    for (const clip of queue) {
      if (considered >= AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE || evaluated >= AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE || scanned >= AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) break;
      if (visited >= AUTO_ENQUEUE_MAX_VISITED_PER_CYCLE) break;
      // Saltos en memoria (calidad dura / retenido): no leen D1, no
      // consumen el presupuesto de escaneo. Sin esto, 60 clips
      // viejos sin veredicto al tope de la Cola agotan el ciclo y
      // los viables validados de más abajo nunca se evalúan
      // (seba 2026-12-02: TT/FB/EN sin jobs con cuota libre).
      if (qualityGateForClip(clip).hard === true || clip.publish_blocked === 1) continue;
      visited++;
      const outcome = await attemptClip(clip, true);
      if (outcome !== "need_empty") scanned++;
    }
    // F1b.2 (spec 2026-11-24): clips sellados como `publicado`
    // con plataformas que les faltan (seba 15, 173; kaez 4).
    // Después del bucle principal y solo si `considered` no llegó
    // al tope: se escanean los 5 más recientes con la misma
    // lógica por plataforma de F1, acotado a 2 clips sellados
    // por ciclo.
    if (considered < AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE) {
      const sealed = await listPublishedClips(env.DB, tenant, 5).catch(() => [] as ClipRow[]);
      let sealedDone = 0;
      for (const clip of sealed) {
        if (considered >= AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE || sealedDone >= 2) break;
        // Sellado = momento ya publicado: completar plataformas
        // no es un momento nuevo, exento del cupo de diversidad.
        if ((await attemptClip(clip, false, "exempt")) === "enqueued") sealedDone++;
      }
    }
    // PASE DEL PISO 3/DÍA (SPEC piso-3-por-dia v2 §2): después del
    // bucle principal y del pase de sellados, y solo con
    // presupuesto de ciclo en los TRES contadores, se cubre el
    // piso de cada canal (publicados + programados de hoy < piso
    // efectivo) encolando desde la Cola en orden. Comparte
    // presupuesto (no lo amplía) y no relaja ninguna puerta: el
    // gate decide cada job igual que en el bucle principal.
    // NOTA DE DISEÑO: la spec describe el pase por canal ("para
    // cada canal, recorre la Cola"); el contador `scanned` se
    // incrementa una vez por clip (cuando se calcula su `need`,
    // cacheado entre canales), no una por par (clip, canal): un
    // clip visitado para 3 canales es 1 clip visitado, no 3, y
    // así el pase cabe en el presupuesto compartido de 60.
    if (considered < AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE && evaluated < AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE && scanned < AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) {
      const nowMs = Date.now();
      const dayStartMs = santiagoWallToUtcMs(today, "00:00");
      const dayEndMs = santiagoWallToUtcMs(santiagoDayKeyMs(nowMs + 86400000), "00:00");
      // Canales vivos: filas api_accounts → plataformas de panel,
      // con piso efectivo y contadores de hoy. Se saltan SIN
      // evento los canales sin credencial, en pausa o en día
      // libre (el plan ya los alerta) y los de piso 0.
      const channels: FloorChannelState[] = [];
      for (const row of await listApiAccounts(env.DB, tenant)) {
        const panels: PanelPlatform[] = row.platform === "youtube"
          ? ["youtube_shorts"]
          : row.platform === "tiktok"
            ? ["tiktok"]
            : row.platform === "meta"
              ? ["instagram_reels", "facebook_reels"]
              : [];
        const lang = row.language === "en" ? "en" : "es";
        if (!(row.verify_ok === 1 && !!(row.credential_enc || row.credential))) continue;
        const pausedUntil = accountPausedUntilMs(settings, row.id);
        if (pausedUntil !== null && nowMs < pausedUntil) continue;
        if (isRestDayEffective(`acc-${row.id}`, nowMs, settings, row.id, row.platform)) continue;
        for (const panel of panels) {
          const mat = maturityOut(row, eff, nowMs, toApiPlatform(panel));
          const floor = Math.min(DAILY_FLOOR_PER_PLATFORM, mat.effective_daily_plan);
          if (floor <= 0) continue;
          channels.push({
            key: `${panel}|${lang}`,
            platform: panel,
            language: lang,
            floor,
            postedToday: 0,
            scheduledToday: 0,
            lastPostedAtMs: null,
            pendingMaxAtMs: null,
            tried: new Set<number>(),
            blocked: [],
          });
        }
      }
      // Contadores de hoy por canal en UNA lectura: publicados
      // (posted_day = hoy, con su última hora para la cota de
      // derrame) y programados (next_run_at dentro de hoy).
      const jobRows = await env.DB.prepare(
        "SELECT platform, language, state, posted_day, next_run_at, updated_at, deleted_at FROM jobs WHERE tenant_id = ? AND kind IN ('publish','publish_sabias_que') AND state IN ('posted','scheduled','processing')",
      )
        .bind(tenant)
        .all<{ platform: string; language: string; state: string; posted_day: string | null; next_run_at: number | null; updated_at: number; deleted_at?: number | null }>()
        .catch(() => ({ results: [] as Array<{ platform: string; language: string; state: string; posted_day: string | null; next_run_at: number | null; updated_at: number; deleted_at?: number | null }> }));
      for (const ch of channels) {
        for (const j of jobRows.results) {
          if (j.platform !== ch.platform || j.language !== ch.language) continue;
          if (j.state === "posted") {
            if (j.deleted_at !== null && j.deleted_at !== undefined) continue; // no visible: no cuenta
            if (j.posted_day === today) ch.postedToday++;
            if (j.updated_at > (ch.lastPostedAtMs ?? 0)) ch.lastPostedAtMs = j.updated_at;
          } else if (j.next_run_at !== null && j.next_run_at >= dayStartMs && j.next_run_at < dayEndMs) {
            ch.scheduledToday++;
          }
          if (j.state === "scheduled" && j.next_run_at !== null) {
            ch.pendingMaxAtMs = Math.max(ch.pendingMaxAtMs ?? 0, j.next_run_at);
          }
        }
      }
      // Orden: mayor déficit primero; empate YT → TT → IG → FB;
      // ES antes que EN.
      const platformRank = (p: PanelPlatform): number => (p === "youtube_shorts" ? 0 : p === "tiktok" ? 1 : p === "instagram_reels" ? 2 : 3);
      channels.sort((a, b) => {
        const da = a.floor - (a.postedToday + a.scheduledToday);
        const db = b.floor - (b.postedToday + b.scheduledToday);
        if (db !== da) return db - da;
        if (platformRank(a.platform) !== platformRank(b.platform)) return platformRank(a.platform) - platformRank(b.platform);
        return (a.language === "es" ? 0 : 1) - (b.language === "es" ? 0 : 1);
      });
      const needCache = new Map<number, PanelPlatform[]>();
      // Techo de lecturas `need` del pase (2026-12-13): los
      // need=[] no consumen escaneo, pero cada cálculo es 1
      // lectura D1; sin techo una Cola larga de completos se
      // recorría entera en cada ciclo.
      let floorNeedReads = 0;
      // Clausura gemela de attemptClip, con platforms=[canal] y
      // la cota de no-derrame. Comparte los contadores del ciclo
      // y el freno A4.
      const attemptClipForChannel = async (clip: ClipRow, ch: FloorChannelState): Promise<boolean> => {
        // B4.1 (spec 2026-11-27): como en attemptClip — un
        // rechazado firme no se evalúa (ni `tried`, ni `need`, ni
        // A4, ni evento).
        if (qualityGateForClip(clip).hard === true) return false;
        if (clip.publish_blocked === 1) return false;
        // Cupo de diversidad también en el piso: sobre el cupo se
        // salta (queda para el fail-open si nada encoló).
        if (overDiversityCap(clip)) {
          noteSkippedOverCap(clip);
          return false;
        }
        if (ch.tried.has(clip.id)) return false;
        ch.tried.add(clip.id);
        let need = needCache.get(clip.id);
        if (need === undefined) {
          if (floorNeedReads >= AUTO_ENQUEUE_MAX_VISITED_PER_CYCLE) return false;
          floorNeedReads++;
          need = await platformsNeedingWork(env.DB, tenant, clip);
          // need=[] no consume escaneo (2026-12-13, como el bucle
          // principal): un clip completo no aparcaba el pase.
          if (need.length > 0) scanned++;
          needCache.set(clip.id, need);
        }
        if (!need.includes(ch.platform)) return false;
        if (clipLanguage(clip) !== ch.language) return false;
        // SIN DERRAME (§2): si el next_run_at calculado caería
        // fuera de hoy, no se crea (el ciclo de mañana lo cubre).
        // Cota conservadora con el retardo máximo (180 min):
        // último publicado + 180, último programado + 90, ahora.
        const bound = Math.max(
          nowMs,
          ch.lastPostedAtMs !== null ? ch.lastPostedAtMs + MAX_PUBLISH_SPACING_MS : 0,
          ch.pendingMaxAtMs !== null ? ch.pendingMaxAtMs + MIN_PUBLISH_SPACING_MS : 0,
        );
        if (bound >= dayEndMs) return false;
        await seedAutoEnqueueStateFromReads(env.DB, tenant, clip.id, today, Date.now());
        const verdict = autoEnqueueAllowed(
          getAutoEnqueueState(clip.id, today) ?? { attemptsToday: 0, lastAttemptMs: null },
          Date.now(),
        );
        if (!verdict.allowed) return false;
        considered++;
        evaluated++;
        const r = await tryEnqueueClipPublish(env, tenant, clip, { actor: "worker", logToWorkerEvents: true, platforms: [ch.platform] });
        ch.blocked.push(...r.blocked);
        blocked += r.blocked.length;
        qualityBlocked += r.blocked.filter((b) => b.includes(": calidad:")).length;
        if (r.jobs.length > 0) {
          clearAutoEnqueueState(clip.id);
          await clearAutoEnqueueAttemptPersisted(env.DB, tenant, clip.id, today);
          enqueued += r.jobs.length;
          noteMomentEnqueued(clip);
          for (const j of r.jobs) {
            ch.scheduledToday++;
            if (j.next_run_at !== null && j.next_run_at !== undefined) {
              ch.pendingMaxAtMs = Math.max(ch.pendingMaxAtMs ?? 0, j.next_run_at);
            }
          }
          await logWorkerEvent(
            env.DB,
            "auto_publish",
            `Auto-enqueue (piso ${ch.floor}/día): clip #${clip.id} encolado en ${ch.platform} (${ch.language}).`,
            tenant,
          ).catch(() => {});
          return true;
        }
        if (hasHardBlock(r.blocked)) await recordAutoEnqueueAttempt(env.DB, tenant, clip.id, Date.now(), today);
        return false;
      };
      // REGLA 2026-12-01 (mismo video en todas las redes, orden del
      // usuario 1-dic): el pase del piso elige el momento UNA vez y
      // lo intenta en TODOS los canales con déficit de su idioma
      // antes de pasar al siguiente clip. Antes era al revés
      // (canal por canal, cada canal elegía su clip desde el tope
      // de la Cola): si la puerta de un canal frenaba el clip top
      // —credencial, día libre, rolling, espaciamiento— ese canal
      // tomaba el siguiente clip y cada red terminaba con vídeos
      // distintos (grids distintos en TikTok e Instagram, 1-dic).
      // El bucle es clip-mayor: por cada clip de la Cola, todos
      // sus canales con déficit; se repite mientras algún canal
      // progrese. Si un canal frena el clip elegido SOLO por un
      // motivo que se resuelve en minutos (cross15 / min90 /
      // spacing), ese canal ESPERA a ese clip en este pase (no
      // toma otro clip por ese hueco: el ciclo siguiente lo
      // reintenta ahí, bucle principal mediante); si el freno es
      // duro o de día (rolling, tope diario, sin credencial…),
      // el canal sí pasa al siguiente clip, porque ese momento
      // no puede salir ahí hoy. Las puertas no se relajan: gate,
      // rolling, tope diario, piso 90 min y 15 min entre
      // plataformas deciden igual por canal; solo cambia QUÉ clip
      // se intenta en cada canal. El presupuesto compartido
      // (considered/evaluated/scanned) y la cota de no-derrame se
      // mantienen; ch.tried impide reintentar el mismo (clip,
      // canal) en el ciclo.
      let floorProgressed = true;
      while (floorProgressed) {
        if (considered >= AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE || evaluated >= AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE || scanned >= AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) break;
        floorProgressed = false;
        for (const clip of queue) {
          if (considered >= AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE || evaluated >= AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE || scanned >= AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) break;
          const clipLang = clipLanguage(clip);
          for (const ch of channels) {
            if (ch.language !== clipLang) continue;
            if (ch.waitingShortLived) continue;
            if (ch.postedToday + ch.scheduledToday >= ch.floor) continue;
            if (considered >= AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE || evaluated >= AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE || scanned >= AUTO_ENQUEUE_MAX_SCANNED_PER_CYCLE) break;
            const blockedBefore = ch.blocked.length;
            if (await attemptClipForChannel(clip, ch)) {
              floorProgressed = true;
            } else if (shortLivedBlock(ch.blocked.slice(blockedBefore))) {
              // El clip elegido solo espera minutos en este canal:
              // no se sustituye por otro clip en este pase.
              ch.waitingShortLived = true;
            }
          }
        }
      }
      // Evento de déficit por canal que sigue corto (un evento por
      // canal y día; la deduplicación vive en floorEventLoggedDays).
      for (const ch of channels) {
        const have = ch.postedToday + ch.scheduledToday;
        if (have >= ch.floor) continue;
        const eventKey = `${tenant}|${today}|${ch.key}`;
        if (floorEventLoggedDays.has(eventKey)) continue;
        floorEventLoggedDays.add(eventKey);
        const motivo = dominantFloorMotive(ch.blocked);
        // Mezcla 3+3: el hueco es de «sabías que» (hay material
        // honesto); su pase corre después en el mismo ciclo. No
        // es un déficit de clips: sin evento de piso.
        if (motivo === "mezcla 3+3") continue;
        await logWorkerEvent(
          env.DB,
          "auto_publish",
          `Piso ${ch.floor}/día no cubierto en ${ch.platform} ${ch.language}: ${ch.postedToday}/${ch.floor} publicados hoy, motivo: ${motivo}.`,
          tenant,
        ).catch(() => {});
      }
    }
    // Fail-open de diversidad: si el ciclo no encoló nada y solo
    // quedaban clips sobre el cupo (sin alternativa que saliera),
    // pasa el mejor de ellos para no dejar la cola muerta. Dentro
    // del presupuesto del ciclo; el motivo queda en el evento.
    if (enqueued === 0 && skippedOverCap.length > 0
      && considered < AUTO_ENQUEUE_MAX_CLIPS_PER_CYCLE
      && evaluated < AUTO_ENQUEUE_MAX_EVALUATED_PER_CYCLE) {
      await attemptClip(skippedOverCap[0] as ClipRow, true, "failOpen");
    }
    if (qualityBlocked > 0) {
      await maybeAlertQualityDiscards(env.DB, tenant, env).catch(() => "failed" as const);
    }
    return { enabled: true, considered, enqueued, blocked, qualityBlocked };
  } catch (e) {
    // Que el auto-enqueue falle nunca tumba el ciclo ni la cola.
    await logWorkerEvent(
      env.DB,
      "auto_publish",
      `Auto-enqueue falló: ${e instanceof Error ? e.message : String(e)}`,
      tenant,
    ).catch(() => {});
    return { enabled: true, considered: 0, enqueued: 0, blocked: 0 };
  }
}

/** Plataformas que aún necesitan trabajo para un clip (F1, spec
 *  2026-11-24): la unión de las del clip y sus cuentas vinculadas,
 *  menos las que ya tienen un job `scheduled`/`processing` o un
 *  `posted` (de hoy o de otro día: posted-ever). Vacío = el clip
 *  se salta sin consumir presupuesto (ver F4). */
async function platformsNeedingWork(
  db: D1Database,
  tenant: Tenant,
  clip: ClipRow,
  linkedOverride?: PanelPlatform[],
): Promise<PanelPlatform[]> {
  const vigente = await db.prepare(
    "SELECT id, platform, state, posted_day FROM jobs WHERE tenant_id = ? AND kind = 'publish' AND clip_id = ?",
  )
    .bind(tenant, clip.id)
    .all<{ id: number; platform: string; state: string; posted_day: string | null }>()
    .catch(() => ({ results: [] as Array<{ id: number; platform: string; state: string; posted_day: string | null }> }));
  // 0048 (2026-12-10, cuota D1): linkedPlatforms son 3 lecturas de
  // api_accounts; el auto-enqueue las cachea por idioma y ciclo en
  // vez de repetirlas por cada clip escaneado (hasta 60/ciclo).
  const linked = linkedOverride ?? await linkedPlatforms(db, tenant, clipLanguage(clip));
  // Solo plataformas con cuenta lista EN EL IDIOMA del clip: la
  // lista guardada en el clip trae las 4 siempre, y un clip EN
  // pedía Instagram/Facebook en inglés (cuentas que no existen),
  // consumiendo el presupuesto del ciclo sin poder salir nunca
  // ahí (seba 2026-12-02). EN = YouTube + TikTok; ES = las 4.
  return linked.filter(
    (p) => !vigente.results.some(
      (j) => j.platform === p && (j.state === "scheduled" || j.state === "processing" || j.state === "posted"),
    ),
  );
}

/** ¿Hay al menos un bloqueo DURO en `blocked`? (F3, spec
 *  2026-11-24): las entradas son "<platform>: <motivo>"; se quita
 *  el prefijo de la plataforma y se clasifica con la tabla única
 *  de gate.ts. Solo un bloqueo duro cuenta como intento fallido
 *  A4; los transitorios (espaciamiento, 15 min, 1-por-franja,
 *  fuera de franja) no aparcan el clip. */
function hasHardBlock(blocked: string[]): boolean {
  return blocked.some((b) => {
    const reason = b.includes(": ") ? b.slice(b.indexOf(": ") + 2) : b;
    return !classifyGateBlock(reason).transient;
  });
}

/** ¿El bloqueo se resuelve SOLO en minutos, dentro del mismo día?
 *  (REGLA 2026-12-01, mismo video en todas las redes): retry kinds
 *  cross15 / min90 / spacing — el canal espera a ese clip en este
 *  pase en vez de tomar otro. Rolling / tope diario / mañana no
 *  entran: ese momento no puede salir ahí hoy y el canal sí puede
 *  tomar otro clip. Un motivo no reconocido clasifica duro
 *  (fail-closed) y tampoco espera. */
function shortLivedBlock(blocked: string[]): boolean {
  return blocked.some((b) => {
    const reason = b.includes(": ") ? b.slice(b.indexOf(": ") + 2) : b;
    const retry = classifyGateBlock(reason).retry;
    return retry === "cross15" || retry === "min90" || retry === "spacing";
  });
}

/** Jobs listos para correr (scheduled y vencidos, o reintentos vencidos).
 * El worker vacía el segmento LIVE primero (diseño §4): el job hereda
 * el segmento de su clip (LEFT JOIN: un job sin clip, p. ej. vod_check,
 * cuenta como VOD). Dentro de cada segmento, el orden es el de la
 * Cola: manual_rank, prioridad (con boost por tops medidos, ver
 * queueClipCompare) y fecha; si no se puede calcular el boost (sin
 * tabla clip_stats en bases mínimas), queda el FIFO por created_at
 * de antes. Se piden 3x el límite y se recorta tras ordenar, para
 * que el boost pueda subir un job que el FIFO dejaría fuera. */
export async function dueJobs(db: D1Database, tenant: Tenant, limit = 5): Promise<JobRow[]> {
  const res = await db
    .prepare(
      "SELECT jobs.* FROM jobs LEFT JOIN clips ON clips.id = jobs.clip_id AND clips.tenant_id = jobs.tenant_id " +
        "WHERE jobs.tenant_id = ? AND jobs.state IN ('scheduled','processing') AND (jobs.next_run_at IS NULL OR jobs.next_run_at <= ?) " +
        "ORDER BY CASE WHEN clips.origin = 'live' THEN 0 ELSE 1 END, jobs.created_at ASC LIMIT ?",
    )
    .bind(tenant, nowMs(), limit * 3)
    .all<JobRow>();
  const rows = res.results;
  try {
    const clips = new Map<number, ClipRow>();
    for (const job of rows) {
      if (job.clip_id === null || clips.has(job.clip_id)) continue;
      const clip = await getClip(db, job.clip_id, tenant).catch(() => null);
      if (clip) clips.set(job.clip_id, clip);
    }
    const boost = boostBonusByClip(await listClipStats(db, tenant, Date.now() - 7 * 86400_000).catch(() => []));
    rows.sort((a, b) => {
      const ca = a.clip_id === null ? undefined : clips.get(a.clip_id);
      const cb = b.clip_id === null ? undefined : clips.get(b.clip_id);
      if (ca && cb) {
        const cmp = queueClipCompare(ca, cb, boost);
        if (cmp !== 0) return cmp;
      } else if (ca || cb) {
        const segA = ca?.origin === "live" ? 0 : 1;
        const segB = cb?.origin === "live" ? 0 : 1;
        if (segA !== segB) return segA - segB;
      }
      return a.created_at - b.created_at;
    });
  } catch {
    // Sin boost: queda el orden FIFO de la SQL.
  }
  return rows.slice(0, limit);
}

/** Jobs en processing más de 30 min: atascados → aviso + reintento.
 *  El reintento cuenta en el tope A4 (3/día): cada reencolado suma
 *  1 a attempts, con el backoff 1/5/15 min; agotado el tope, el job
 *  va a failed terminal (sin reintento hoy) en vez de reencolarse
 *  cada 30 min hasta mañana. */
export async function detectStalledJobs(db: D1Database, tenant: Tenant, env?: Env): Promise<JobRow[]> {
  const res = await db
    .prepare("SELECT * FROM jobs WHERE tenant_id = ? AND state = 'processing' AND updated_at <= ?")
    .bind(tenant, nowMs() - STALL_AFTER_MS)
    .all<JobRow>();
  const stalled = res.results;
  const today = santiagoDayKey();
  for (const job of stalled) {
    const doneToday = retriesToday(job, today);
    if (doneToday >= MAX_TRANSIENT_RETRIES) {
      await markFailed(
        db,
        job,
        `Job #${job.id} (${job.kind}${job.platform ? `/${job.platform}` : ""}) atascado en processing más de 30 min y con el tope de ${MAX_TRANSIENT_RETRIES} reintentos de hoy alcanzado: no se reintenta hasta mañana.`,
        false,
        env,
      ).catch(() => {});
      continue;
    }
    const msg = `Job #${job.id} (${job.kind}${job.platform ? `/${job.platform}` : ""}) atascado en processing más de 30 min: se reintenta solo.`;
    // El cupo del atascado se suelta antes de devolverlo a
    // scheduled (si no, el contador quedaría reservado todo el
    // día); al volver a scheduled se limpian token y cupo.
    await releasePublishSlot(db, job);
    const delay = nextRetryDelayMs(doneToday) ?? RETRY_BACKOFF_MS_SRC[0] ?? 60 * 1000;
    await db
      .prepare("UPDATE jobs SET state = 'scheduled', attempts = ?, next_run_at = ?, updated_at = ?, run_token = ?, slot_day = ? WHERE id = ? AND tenant_id = ?")
      .bind(doneToday + 1, nowMs() + delay, nowMs(), null, null, job.id, tenant)
      .run();
    await notify(db, { kind: "stall", clipId: job.clip_id, message: msg }, tenant, env);
  }
  return stalled;
}

/** Barrido de drafts transitorios (F6, spec 2026-11-24). Hasta 5
 *  jobs en `draft` de HOY cuyo `last_error` clasifique como
 *  transitorio se re-evalúan con el re-chequeo de ejecución; si
 *  pasa, vuelven a `scheduled` con `next_run_at=now` (escalonados
 *  15 min por clip, como en F1.3) y solo si no agotaron sus 3
 *  reintentos hoy. Si siguen frenando, no se tocan. Nunca toca
 *  motivos duros (calidad, sin cuenta, streamer desactivado,
 *  spam) ni jobs de días anteriores (esos los re-encola el
 *  auto-enqueue mañana si procede). No revive un job cuyo clip
 *  ya publicó hoy en esa plataforma: el propio re-chequeo lo
 *  frena con "ya se publicó hoy" (duro). Devuelve cuántos revivió. */
export async function sweepTransientDrafts(env: Env, tenant: Tenant, now: number): Promise<number> {
  const db = env.DB;
  const today = santiagoDayKeyMs(now);
  const dayStart = santiagoDayStartMs(now);
  const res = await db
    .prepare("SELECT * FROM jobs WHERE tenant_id = ? AND kind = 'publish' AND state = 'draft' AND updated_at >= ? ORDER BY updated_at ASC LIMIT 5")
    .bind(tenant, dayStart)
    .all<JobRow>()
    .catch(() => ({ results: [] as JobRow[] }));
  let revived = 0;
  const staggerByClip = new Map<number, number>();
  for (const job of res.results) {
    const raw = typeof job.last_error === "string" ? job.last_error : "";
    // El prefijo lo añade dispatchPublishStep (publish/index.ts):
    // se quita antes de clasificar.
    const reason = raw.startsWith("gate de publicación: ") ? raw.slice("gate de publicación: ".length) : raw;
    if (!classifyGateBlock(reason).transient) continue;
    // Tope de F2.5: si ya agotó sus 3 reintentos hoy, el barrido
    // no lo reviviría en bucle.
    if (retriesToday(job, today) >= MAX_RETRIES_PER_DAY) continue;
    const r = await recheckPublishGate(env, job).catch(() => ({ reason: "sweep: re-chequeo no disponible", lastPublishedAtMs: null }));
    if (r.reason) continue;
    const clipId = job.clip_id ?? 0;
    const idx = staggerByClip.get(clipId) ?? 0;
    staggerByClip.set(clipId, idx + 1);
    const changed = await fencedJobUpdate(
      db,
      job,
      "state = 'scheduled', next_run_at = ?, retryable = 1, last_error = ?, updated_at = ?, run_token = ?, slot_day = ?",
      [now + idx * 15 * 60 * 1000, null, now, null, null],
    ).catch(() => false);
    if (changed) revived++;
  }
  return revived;
}

// ---------------------------------------------------------------------------
// Transiciones (posted exige evidence_url: sin URL no hay posted).
// ---------------------------------------------------------------------------
export async function markPosted(db: D1Database, job: JobRow, platformId: string, evidenceUrl: string): Promise<void> {
  if (!evidenceUrl.startsWith("https://")) throw new Error("posted exige evidence_url https");
  // Valla de run_token (0022, §3): si el snapshot trae token y la
  // fila ya cambió de manos, el UPDATE cambia 0 filas y NO se
  // ejecuta ningún efecto secundario (ni published_count, ni clip,
  // ni evento). Sin token (puente, legacy) se mantiene lo antiguo.
  // postedAtMs es EL instante real de publicación: el mismo que
  // queda en jobs.updated_at y el que alimenta la ventana de 30 min
  // de Content Rewards (0041). Se calcula UNA vez y se reusa abajo.
  const postedAtMs = nowMs();
  const changed = await fencedJobUpdate(
    db,
    job,
    "state = 'posted', platform_id = ?, evidence_url = ?, posted_day = ?, updated_at = ?",
    [platformId, evidenceUrl, santiagoDayKey(), postedAtMs],
  );
  if (!changed) return;
  // 0017: una publicación real cuenta para la madurez de la cuenta
  // (first_published_at + published_count). Sin api_account_id no
  // hay cuenta a la que contársela.
  if (job.api_account_id) {
    await db
      .prepare(
        "UPDATE api_accounts SET published_count = published_count + 1, " +
          "first_published_at = COALESCE(first_published_at, ?) WHERE id = ? AND tenant_id = ?",
      )
      .bind(nowMs(), job.api_account_id, job.tenant_id)
      .run();
  }
  if (job.clip_id && job.platform) {
    await updateClipPublishState(db, job.clip_id, job.platform, {
      state: "publicado",
      publishedAt: new Date().toISOString(),
      note: "",
    }, job.tenant_id);
    await logClipEvent(db, job.clip_id, "publicado", "worker", `Publicado en ${job.platform}: ${evidenceUrl}`, false, job.tenant_id);
  }
  // Retención 24 h del MP4 en R2 (0039, orden 2026-11-21 21:28):
  // si este posted completa TODAS las plataformas del clip, se
  // fija el plazo de borrado (ahora + 24 h). Best-effort: nunca
  // tumba el posted (stampRetentionDeadline traga su propio fallo).
  if (job.clip_id) {
    await stampRetentionDeadline(db, job.clip_id, job.tenant_id).catch(() => false);
  }
  // DISPARADOR Content Rewards (0041, 2026-11-23): ESTE es el punto
  // real de publicación — no POST /api/clips/:id/publish (que solo
  // ENCOLA el job) ni el panel. Cuando el job pasa a posted con su
  // evidence_url, la fila pending de ese clip+plataforma recibe el
  // post_url y el publishedAtMs REALES y queda enviable 30 min.
  // ¿Por qué aquí y no en el panel? El panel no sabe cuándo publica
  // la plataforma: el ciclo publica después, por API, y solo el
  // Worker ve el evidence_url real. El Worker no puede empujar el
  // evento a la extensión (sin canal push): el disparo es la fila
  // en D1, que la extensión lee por GET (cola en nube). Best-effort
  // y sin tocar el posted: si la tabla 0041 no existe, no pasa nada.
  // Hueco conocido: el volcado del diario WAL (wal.ts) marca posted
  // con UPDATE directo sin pasar por aquí; lo cubre el relleno
  // backfillCampaignSubmissionsPosted en la lectura de pendientes.
  if (job.clip_id && job.platform) {
    await stampCampaignSubmissionPosted(db, job.tenant_id, job.clip_id, job.platform, evidenceUrl, postedAtMs).catch(() => 0);
  }
  // 0046: cierre del "sabías que": si este posted completa todas
  // sus plataformas, el estado pasa a publicado.
  if (job.sabias_que_id) {
    await logWorkerEvent(db, "sabias_que", `Sabías que #${job.sabias_que_id} publicado en ${job.platform}: ${evidenceUrl}`, job.tenant_id).catch(() => undefined);
    await maybeMarkSabiasQuePublished(db, job.sabias_que_id, job.tenant_id);
  }
}

/** Etiqueta legible de un job para los avisos (0046): los jobs de
 *  "sabías que" no tienen clip_id y el "#?" no dice nada. */
export function jobLabel(job: JobRow): string {
  if (job.clip_id) return `clip #${job.clip_id}`;
  if (job.sabias_que_id) return `sabías que #${job.sabias_que_id}`;
  return `job #${job.id}`;
}

export async function markFailed(db: D1Database, job: JobRow, reason: string, retryable: boolean, env?: Env): Promise<void> {
  const now = nowMs();
  const today = santiagoDayKey();
  // A4 — error 7500 (cuota D1 agotada): parar de inmediato. El job
  // va a failed terminal SIN reintento (un reintento escribiría de
  // nuevo contra una cuota agotada), se dispara el circuito para
  // que los demás bucles paren y se intenta UNA sola alerta. El
  // UPDATE mismo puede fallar por la cuota: se traga, el freno ya
  // está en memoria y el job se re-encola mañana por la Cola.
  if (isD1QuotaError(reason)) {
    tripQuotaBreaker(now);
    await alertQuotaExhausted(db, job.tenant_id, env, now).catch(() => {});
    try {
      await fencedJobUpdate(
        db,
        job,
        "state = 'failed', attempts = ?, last_error = ?, retryable = 0, updated_at = ?, run_token = ?, slot_day = ?",
        [retriesToday(job, today) + 1, `${reason} (cuota D1 agotada: sin reintento hasta mañana)`, now, null, null],
      );
    } catch {
      // La propia escritura murió por la cuota.
    }
    return;
  }
  // A4 — backoff 1/5/15/60 + tope 3 reintentos por job y día
  // (Santiago). `attempts` se cuenta por día (derivado de la fila:
  // ver retriesToday): el primer fallo de un día nuevo vuelve a
  // contar desde 1, así que el contador se resetea solo al cambiar
  // de día. Agotado el tope, el job queda parado hasta mañana:
  // failed terminal y la Cola lo puede volver a encolar mañana.
  const doneToday = retriesToday(job, today);
  const attempts = doneToday + 1;
  if (retryable && doneToday < MAX_TRANSIENT_RETRIES) {
    const delay = nextRetryDelayMs(doneToday) ?? RETRY_BACKOFF_MS_SRC[0] ?? 60 * 1000;
    // Vuelve a scheduled: se limpian token y cupo (0022).
    const changed = await fencedJobUpdate(
      db,
      job,
      "state = 'scheduled', attempts = ?, last_error = ?, retryable = 1, next_run_at = ?, updated_at = ?, run_token = ?, slot_day = ?",
      [attempts, reason, now + delay, now, null, null],
    );
    if (!changed) return;
    if (job.clip_id) {
      await logClipEvent(db, job.clip_id, "publicado", "worker", `Fallo transitorio en ${job.platform ?? job.kind} (${attempts}/${MAX_TRANSIENT_RETRIES} hoy): ${reason}. Reintento automático en ${Math.round(delay / 60000)} min.`, true, job.tenant_id);
    }
    return;
  }
  // Fallo terminal: tope del día agotado o fallo no reintentable.
  // Se limpian token y cupo (0022).
  const changed = await fencedJobUpdate(
    db,
    job,
    "state = 'failed', attempts = ?, last_error = ?, retryable = 0, updated_at = ?, run_token = ?, slot_day = ?",
    [attempts, doneToday >= MAX_TRANSIENT_RETRIES ? `${reason} (tope de ${MAX_TRANSIENT_RETRIES} reintentos de hoy alcanzado: parado hasta mañana)` : reason, now, null, null],
  );
  if (!changed) return;
  if (job.clip_id && job.platform) {
    await updateClipPublishState(db, job.clip_id, job.platform, { state: "fallido", note: reason }, job.tenant_id);
  }
  await notify(db, {
    kind: "failed",
    clipId: job.clip_id,
    message: `Falló la subida en ${job.platform ?? job.kind} (${jobLabel(job)}): ${reason}. Revisar en Tracking.`,
  }, job.tenant_id, env);
}

export async function markDraft(db: D1Database, job: JobRow, reason: string, env?: Env): Promise<void> {
  // Draft terminal: se limpian token y cupo (0022).
  const changed = await fencedJobUpdate(
    db,
    job,
    "state = 'draft', last_error = ?, retryable = 0, updated_at = ?, run_token = ?, slot_day = ?",
    [reason, nowMs(), null, null],
  );
  if (!changed) return;
  if (job.clip_id && job.platform) {
    await updateClipPublishState(db, job.clip_id, job.platform, { state: "pendiente", note: reason }, job.tenant_id);
  }
  await notify(db, {
    kind: "info",
    clipId: job.clip_id,
    message: `Borrador en ${job.platform ?? job.kind} (${jobLabel(job)}): ${reason}`,
  }, job.tenant_id, env);
}

// ---------------------------------------------------------------------------
// El ciclo automático del Worker: lo llama el cron cada 5 min, SOLO si
// el Worker está iniciado (worker_state.running = 1). Avanza la cola
// sin que el usuario pulse nada: detecta atascados, toma jobs
// vencidos y ejecuta un paso de publicación por job.
// ---------------------------------------------------------------------------
export async function isWorkerRunning(db: D1Database, tenant: Tenant): Promise<boolean> {
  const row = await db.prepare("SELECT running FROM worker_state WHERE tenant_id = ?").bind(tenant).first<{ running: number }>();
  return row?.running === 1;
}

export async function setWorkerRunning(db: D1Database, tenant: Tenant, running: boolean, note: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO worker_state (tenant_id, running, started_at, last_note, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(tenant_id) DO UPDATE SET running = excluded.running, started_at = excluded.started_at, last_note = excluded.last_note, updated_at = excluded.updated_at",
    )
    .bind(tenant, running ? 1 : 0, running ? nowMs() : null, note, nowMs())
    .run();
  await logWorkerEvent(db, running ? "inicio" : "parada", note, tenant);
}

/** Reclamo ATÓMICO de un job (hallazgo M4, 2026-11-18): la
 *  transición scheduled → processing es una sola UPDATE
 *  condicional. Devuelve true solo si este claimant ganó la
 *  carrera (D1 meta.changes == 1); si otro claimant (puente o
 *  cron) ya lo tomó, devuelve false y el llamador NO lo ejecuta. */
export async function claimJob(db: D1Database, id: number, tenant: Tenant): Promise<boolean> {
  const res = await db
    .prepare("UPDATE jobs SET state = 'processing', updated_at = ? WHERE id = ? AND tenant_id = ? AND state = 'scheduled'")
    .bind(nowMs(), id, tenant)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

/** Reclamo del ciclo para un job 'scheduled' (marca quién lo
 *  tiene: el ciclo). El puente sigue usando claimJob.
 *  El reclamo pone next_run_at 300 s en el futuro (lease): mientras
 *  el paso corre, otro ciclo (cron + run-once a la vez) ve el job
 *  como no vencido y no lo toma. Sin lease, dos ciclos podían
 *  ejecutar el mismo chunk a la vez y Facebook 412aba el segundo.
 *  300 s (no 150 s): un chunk de 20 MB a Facebook puede tardar
 *  más de 150 s entre leer R2 y el POST a rupload; con 150 s el
 *  lease vencía a mitad de paso, otro ciclo re-reclamaba el job
 *  y re-subía el mismo chunk, lo que desincronizaba la sesión
 *  (412 → sesión nueva) en bucle y terminó con Facebook limitando
 *  la Página por spam (clip 7, job 4, 2026-11-18). */
export async function claimJobForCycle(db: D1Database, id: number, tenant: Tenant): Promise<boolean> {
  const res = await db
    .prepare("UPDATE jobs SET state = 'processing', claimed_by = 'worker', run_token = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND state = 'scheduled'")
    .bind(newRunToken(), nowMs() + 300_000, nowMs(), id, tenant)
    .run();
  return (res.meta.changes ?? 0) === 1;
}

/** Reanudar un job 'processing' que el ciclo ya tiene: solo si
 *  lo reclamó el ciclo (claimed_by = 'worker') y ya venció su
 *  next_run_at. Un job en manos del puente (claimed_by =
 *  'bridge' o NULL sin next_run_at) NUNCA se reanuda aquí, así
 *  que no hay doble ejecución. Atómico: changes == 1 gana. */
export async function resumeJobForCycle(db: D1Database, id: number, tenant: Tenant): Promise<boolean> {
  const res = await db
    .prepare("UPDATE jobs SET state = 'processing', run_token = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND state = 'processing' AND claimed_by = 'worker' AND next_run_at <= ?")
    .bind(newRunToken(), nowMs() + 300_000, nowMs(), id, tenant, nowMs())
    .run();
  return (res.meta.changes ?? 0) === 1;
}

// B1 — Despacho con diario: la intención ya la escribió
// dispatchPublishStep antes de subir; aquí solo se añade el
// RESULTADO final (posted / already_published / error) al diario.
// Los pasos intermedios (processing, draft) no dejan resultado:
// la subida sigue en curso o no empezó, y el volcado solo
// reconcilia resultados finales. Nunca lanza: si R2 falla, el
// registro en D1 por el camino normal sigue valiendo.
export async function dispatchPublishStepWithWal(env: Env, job: JobRow): Promise<PublishResult> {
  const result = await dispatchPublishStep(env, job);
  if (result.mode === "posted") {
    await appendWalEntry(env, job.tenant_id, {
      type: "result",
      clip_id: job.clip_id,
      platform: job.platform,
      account_id: job.api_account_id ?? null,
      job_id: job.id,
      idempotency_key: job.idempotency_key,
      day: santiagoDayKey(),
      outcome: result.alreadyPublished ? "already_published" : "posted",
      platform_id: result.platformId,
      url: result.evidenceUrl,
    });
  } else if (result.mode === "error") {
    await appendWalEntry(env, job.tenant_id, {
      type: "result",
      clip_id: job.clip_id,
      platform: job.platform,
      account_id: job.api_account_id ?? null,
      job_id: job.id,
      idempotency_key: job.idempotency_key,
      day: santiagoDayKey(),
      outcome: "error",
      error: result.reason,
    });
  }
  return result;
}

export async function runWorkerCycle(
  env: Env,
  tenant: Tenant,
  opts?: { force?: boolean },
): Promise<{ ran: boolean; processed: number; stalled: number; autoEnqueued: number; gate: CycleGateDecision; retention?: RetentionSweepResult | null }> {
  const db = env.DB;
  if (!(await isWorkerRunning(db, tenant))) return { ran: false, processed: 0, stalled: 0, autoEnqueued: 0, gate: idleCycleGate() };
  // A3 (2026-11-20) — "cuando toca", no cada minuto: el cron sigue
  // cada minuto, pero el ciclo solo trabaja si la puerta dice que
  // hay algo que hacer (un job que vence en el próximo minuto, la
  // revisión periódica de 12 min, o diario pendiente de volcar).
  // La salida temprana es SILENCIOSA: ni siquiera un evento "nada
  // que hacer" (eso era lo que gastaba la cuota). La puerta trae
  // además si algún dispatch está pendiente (live/watchdog/daily):
  // el scheduled handler los dispara aunque el publicador no
  // corriera. force=true es solo para el avance manual
  // (/api/worker/run-once): un humano pidiendo un ciclo lo tiene.
  const gate = await cycleGate(env, tenant, nowMs());
  if (!gate.run && !opts?.force) {
    return { ran: false, processed: 0, stalled: 0, autoEnqueued: 0, gate };
  }
  // El ciclo completo corre: es una revisión (reevalúa la Cola
  // entera), así que se marca la hora — UNA escritura en
  // worker_state, la que hace que la próxima revisión toque dentro
  // de 12 min y no en el minuto siguiente. A4: es solo
  // contabilidad; si la escritura muere por la cuota (7500), el
  // ciclo SIGUE (publicar por el diario B1 no depende de ella) y
  // la próxima revisión simplemente vuelve a tocar.
  await markCycleReview(db, tenant, nowMs()).catch(() => undefined);
  // B1 — VOLCADO DEL DIARIO (R2 → D1, un solo lote por día): si
  // la cuota volvió, los jobs subidos mientras D1 estaba caída se
  // marcan posted/failed aquí. Ante un 7500 el volcado se retira
  // sin reintentar hasta el siguiente ciclo (freno de A4). Nunca
  // tumba el ciclo: cualquier fallo queda para el ciclo siguiente.
  await flushWal(env, tenant).catch(() => undefined);
  // Guardián de presupuesto (A1, 2026-11-20): se crea una vez
  // por ciclo (el contador se cachea 5 min en memoria) y queda
  // vigente para todo el ciclo: los logs lo consultan solos y
  // aquí se frenan el auto-enqueue masivo, el recálculo de
  // madurez y la recogida de analíticas cuando no toca escribir
  // nada no esencial. Lo esencial (reclamar jobs y marcarlos)
  // nunca se frena: eso lo garantiza shouldWrite("essential").
  // El guardián nunca levanta: sin contador, es fail-open. El
  // volcado del diario (arriba) va ANTES: marcar posted es
  // esencial y no se frena.
  const guard = await createBudgetGuard(env, db, tenant, Date.now());
  setCurrentBudgetGuard(guard);
  // Barrido reparador de huérfanos (2026-12-12): ANTES del
  // auto-enqueue, para que el job reparado ya cuente como hermano
  // vivo y no se encole un duplicado del mismo contenido. Acotado
  // (10/ciclo, ambos kinds; cada tenant en su Worker y run-once
  // corre los dos). Es reparación de la vía de publicación, no
  // creación masiva: corre también en restricted, pero NO con el
  // circuito 7500 abierto (sus UPDATE morirían con la cuota).
  if (!isQuotaBreakerOpen(Date.now())) {
    await repairOrphanPublishJobs(db, tenant, nowMs()).catch(() => undefined);
  }
  // Auto-enqueue de tops medidos (2026-11-19): DESPUÉS del chequeo
  // isWorkerRunning — es el único punto donde /parar lo detiene —
  // y ANTES de procesar los jobs, para que lo encolado en este
  // ciclo ya se ejecute en este mismo ciclo. Detrás del ajuste
  // auto_publish_top (default ON desde 2026-11-30 noche): apagado, no hace nada. Con el
  // freno de presupuesto activo, no se crea ningún job masivo:
  // el ciclo solo termina lo que ya estaba encolado.
  const auto = guard.shouldWrite("bulk-job")
    ? await autoEnqueueTopClips(env, tenant).catch(() => ({ enabled: false, considered: 0, enqueued: 0, blocked: 0 }))
    : { enabled: false, considered: 0, enqueued: 0, blocked: 0 };
  // Auto-enqueue de "SABÍAS QUE" (0046, orden 2026-11-30 13:02):
  // DESPUÉS del de clips y ANTES de procesar los jobs, con el
  // mismo freno de presupuesto: solo los `listo` con verificación
  // plano por plano aprobada, con sus topes propios. Detrás de
  // sabias_que_auto_publish (default true); apagado, no hace nada.
  const sqAuto = guard.shouldWrite("bulk-job")
    ? await autoEnqueueSabiasQue(env, tenant).catch(() => ({ enabled: false, considered: 0, enqueued: 0, blocked: 0 }))
    : { enabled: false, considered: 0, enqueued: 0, blocked: 0 };
  // Escalado de topes (0017): el recálculo de madurez corre como
  // mucho UNA vez al día por cuenta (maturity_checked_day); el resto
  // de días es un no-op barato. Sin sesión: solo D1 + settings.
  // Es una escritura de settings (no esencial): con el freno
  // activo se salta; el gate usa el estado guardado.
  if (guard.shouldWrite("other")) {
    try {
      await refreshAccountMaturity(db, tenant, effectiveSettings(await getSettings(db, tenant)));
    } catch {
      // Que el recálculo falle no para la cola: el gate usa el estado
      // guardado y el error queda en el ciclo siguiente.
    }
  }
  // A4: si la detección de atascados muere por la cuota (7500),
  // se dispara el circuito y se sigue con la publicación: un
  // UPDATE de atascado no puede tumbar el ciclo (B1 publica por
  // el diario aunque D1 no escriba). Otro fallo sí sube.
  let stalled: JobRow[] = [];
  try {
    stalled = await detectStalledJobs(db, tenant, env);
  } catch (e) {
    if (isD1QuotaError(e)) {
      tripQuotaBreaker(Date.now());
      await alertQuotaExhausted(db, tenant, env).catch(() => {});
    } else {
      throw e;
    }
  }
  // F6 (spec 2026-11-24): barrido de drafts transitorios. En cada
  // ciclo (no en cada tick del cron), hasta 5 jobs en `draft` de
  // HOY cuyo `last_error` clasifique como transitorio se
  // re-evalúan con el re-chequeo de ejecución; si pasa, vuelven a
  // `scheduled` con `next_run_at=now` (escalonados 15 min por
  // clip, como en F1.3) y solo si no agotaron sus 3 reintentos
  // hoy. Si siguen frenando, no se tocan. Nunca toca motivos
  // duros (calidad, sin cuenta, streamer desactivado, spam) ni
  // jobs de días anteriores (esos los re-encola el auto-enqueue
  // mañana si procede). Cura los drafts creados antes del
  // despliegue de F2 y cualquier draft transitorio futuro.
  await sweepTransientDrafts(env, tenant, nowMs()).catch(() => undefined);
  const jobs = await dueJobs(db, tenant, 5);
  let processed = 0;
  // Paralelismo POR GRUPO (0022, NEEDS-VALIDATION §4): grupos
  // distintos (plataforma+idioma) corren en paralelo — las 4
  // plataformas suben a la vez — pero dentro de un grupo los jobs
  // van EN SERIE, para que el segundo vea el publicado/reserva
  // del primero y el gate no se burle. Los jobs sin plataforma
  // (vod_check/cut/...) se agrupan por kind.
  const groups = new Map<string, JobRow[]>();
  for (const job of jobs) {
    const key = job.platform ? `${job.platform}|${job.language}` : `kind:${job.kind}`;
    const list = groups.get(key) ?? [];
    list.push(job);
    groups.set(key, list);
  }
  await Promise.all([...groups.values()].map(async (groupJobs) => {
    for (const job of groupJobs) {
      // Reclamo atómico (M4): scheduled lo toma el ciclo; un job
      // 'processing' solo se reanuda si ya era del ciclo y venció.
      // Si el puente u otro ciclo ya lo tomó, se salta sin
      // ejecutarlo dos veces.
      const claimed = (await claimJobForCycle(db, job.id, tenant)) || (await resumeJobForCycle(db, job.id, tenant));
      if (!claimed) continue;
      // Re-leer tras reclamar: el dispatch/apply llevan el
      // run_token fresco (y el slot_day si ya tiene cupo).
      const fresh = await db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?").bind(job.id, tenant).first<JobRow>();
      const snap: JobRow = { ...(fresh ?? job), state: "processing" };
      try {
        const result: PublishResult = await dispatchPublishStepWithWal(env, snap);
        await applyPublishResult(env, db, snap, result);
        processed++;
      } catch (e) {
        // B1 — CUOTA D1 AGOTADA (7500): el diario ya tiene la
        // intención y, si hubo subida, el resultado; el volcado
        // reconcilia el job cuando D1 vuelve. No se marca failed
        // (eso también escribiría en D1 y fallaría) ni se suelta
        // nada que el volcado no pueda reponer: el job queda en
        // processing y detectStalledJobs lo re-encola; si ya se
        // subió, el volcado lo marca posted y no se duplica.
        // A4: además se dispara el circuito (para los bucles no
        // esenciales del resto del ciclo) y se intenta UNA alerta.
        if (isD1QuotaError(e)) {
          tripQuotaBreaker(Date.now());
          await alertQuotaExhausted(db, tenant, env).catch(() => {});
          continue;
        }
        // El dispatch lanzó: soltar el cupo antes de marcar el
        // fallo, para no dejarlo reservado todo el día.
        await releasePublishSlot(db, snap);
        await markFailed(db, snap, `error interno del Worker: ${e instanceof Error ? e.message : String(e)}`, true, env);
      }
    }
  }));
  // Retención 24 h del MP4 en R2 (0039, orden 2026-11-21 21:28):
  // (a) fija el plazo a los clips completos que aún no lo tienen
  // — cubre el volcado del diario WAL y las reconciliaciones
  // manuales, que marcan posted con UPDATE directo y no pasan por
  // markPosted —; (b) borra de R2 los MP4 con el plazo vencido y
  // sin re-publicación pendiente (un repub pendiente = takedown
  // esperando re-subida → se conserva). Mantenimiento no esencial:
  // con el freno de presupuesto activo (o el circuito 7500
  // abierto) se salta entero — el plazo solo se alarga, nunca se
  // borra antes de tiempo — y nunca tumba el ciclo.
  let retention: RetentionSweepResult | null = null;
  if (guard.shouldWrite("other") && !isQuotaBreakerOpen(Date.now())) {
    try {
      await backfillRetentionDeadlines(db, tenant);
      retention = await sweepExpiredRetentions(env, tenant);
    } catch {
      // La limpieza nunca tumba el ciclo.
    }
  }
  // Medición automática de analíticas (2026-11-19): al final del
  // ciclo, con throttle propio (1 vez cada 6 h por tenant, 1
  // medición cada 24 h por clip+plataforma). Nunca tumba el ciclo:
  // cualquier fallo queda en worker_events / analytics_status.
  // Es escritura no esencial (métricas): con el freno de
  // presupuesto activo se salta el ciclo entero. A4: con el
  // circuito 7500 abierto, también se salta (sus escrituras
  // morirían con 7500 y no aportan a publicar).
  //
  // P0 (2026-11-27, presupuesto de subrequests): en cada ciclo
  // corre SOLO UNA de las dos tareas pesadas post-ciclo
  // (analíticas 6 h o engagement 1 h), alternando por hora UTC
  // par/impar (heavySlotForCycle). Las dos juntas + el ciclo
  // publicador + los dispatches chocaban con el límite Free de
  // subrequests ("Too many subrequests", 27-11 09:01). La diferida
  // corre en el ciclo siguiente (retraso < 1 h); cada una conserva
  // su propio throttle, así que el ritmo real no cambia.
  const heavySlot = heavySlotForCycle(Date.now());
  if (heavySlot === "analytics" && guard.shouldWrite("analytics") && !isQuotaBreakerOpen(Date.now())) {
    try {
      await collectAnalytics(env, tenant);
    } catch {
      // collectAnalytics ya registra su propio fallo; aquí solo se
      // garantiza que no suba.
    }
  }
  // Engagement v2 (2026-11-23, v5.4.0): vía nativa YT/IG/FB +
  // Zernio solo TikTok, al final del ciclo, con throttle propio
  // (1 vez/hora, dentro del runner). Apagado por defecto
  // (engagement_enabled=false). Nunca tumba el ciclo: cualquier
  // fallo queda en worker_events / engagement_log. Escritura no
  // esencial: con el freno de presupuesto activo o el circuito
  // 7500 abierto se salta entero.
  if (heavySlot === "engagement" && guard.shouldWrite("analytics") && !isQuotaBreakerOpen(Date.now())) {
    try {
      await runEngagement(env, tenant);
    } catch {
      // runEngagement ya registra su propio fallo.
    }
  }
  return { ran: true, processed, stalled: stalled.length, autoEnqueued: auto.enqueued + sqAuto.enqueued, gate, retention };
}

/** B2.5 (spec 2026-11-27): un job que lleva >24 h esperando deja
 *  UN evento `espera larga` por job y día. Best-effort: la lectura
 *  previa evita repetirlo ese día aunque cambie el motivo (el
 *  dedupe del log es por mensaje exacto, así que no bastaría); si
 *  la lectura o la escritura fallan, el ciclo sigue igual. */
async function logLongWaitOnce(db: D1Database, job: JobRow, reason: string, env: Env): Promise<void> {
  const dayStart = santiagoDayStartMs(Date.now());
  const prior = await db.prepare(
    "SELECT id FROM worker_events WHERE tenant_id = ? AND kind = 'auto_publish' AND message LIKE ? AND at >= ? LIMIT 1",
  )
    .bind(job.tenant_id, `espera larga: job #${job.id} %`, dayStart)
    .first<{ id: number }>()
    .catch(() => null);
  if (prior) return;
  await logWorkerEvent(db, "auto_publish", `espera larga: job #${job.id} lleva >24 h esperando por ${reason}`, job.tenant_id);
}

export async function applyPublishResult(env: Env, db: D1Database, job: JobRow, r: PublishResult): Promise<void> {
  switch (r.mode) {
    case "posted":
      // El cupo se suelta ANTES de marcar posted: el publicado ya
      // cuenta en el gate y la liberación exige el run_token
      // vigente, que markPosted no toca.
      await releasePublishSlot(db, job);
      await markPosted(db, job, r.platformId as string, r.evidenceUrl as string);
      break;
    case "processing":
      // Paso multi-step en vuelo: NO se suelta el cupo ni se
      // limpia el token — el siguiente dispatch reusa el mismo
      // cupo y la misma corrida. Valla de run_token: si otro
      // ciclo re-reclamó, este apply no pisa su resume_data.
      await fencedJobUpdate(
        db,
        job,
        "state = 'processing', resume_data = ?, next_run_at = ?, updated_at = ?",
        [r.resumeData ? JSON.stringify(r.resumeData) : job.resume_data, nowMs() + 10_000, nowMs()],
      );
      break;
    case "draft":
      await releasePublishSlot(db, job);
      await markDraft(db, job, r.reason ?? "sin motivo", env);
      break;
    case "retry": {
      // Freno TRANSITORIO en ejecución (F2, spec 2026-11-24): el
      // job no va a draft, se reprograma a `retryAtMs`. El cupo se
      // suelta ANTES de la transición (como el caso "draft") y se
      // limpian run_token/slot_day (como markDraft). Las ESPERAS
      // (B2.2, spec 2026-11-27) NO consumen intentos — el job solo
      // espera a que pase el tiempo (min90, spacing, cross15,
      // rolling, tomorrow) — así un piso no quema los 3 reintentos
      // en 15 min: `attempts` se escribe con `retriesToday(job,
      // todayKey)` (sin +1). Solo los FALLOS reales (`backoff`,
      // `null`) consumen: +1. La válvula a draft solo se abre para
      // fallos reales: si ya se agotaron los 3 reintentos de hoy
      // POR FALLOS, va a markDraft con el mensaje nuevo; una espera
      // con los 3 fallos ya gastados se reprograma igual (el tiempo
      // la resuelve, no un reintento). `attempts` arrastra el conteo
      // de ayer y solo `retriesToday` resetea por día.
      await releasePublishSlot(db, job);
      const todayKey = santiagoDayKey();
      const { retry: blockKind } = classifyGateBlock(r.reason ?? "");
      const isWait = blockKind !== null && blockKind !== "backoff";
      if (!isWait && retriesToday(job, todayKey) >= MAX_RETRIES_PER_DAY) {
        await markDraft(db, job, `gate de publicación: ${r.reason} (tope de reintentos por hoy agotado por fallos previos: ${MAX_RETRIES_PER_DAY}/día)`, env);
        break;
      }
      const changed = await fencedJobUpdate(
        db,
        job,
        "state = 'scheduled', next_run_at = ?, retryable = 1, last_error = ?, attempts = ?, updated_at = ?, run_token = ?, slot_day = ?",
        [r.retryAtMs, `gate de publicación: ${r.reason}`, isWait ? retriesToday(job, todayKey) : retriesToday(job, todayKey) + 1, nowMs(), null, null],
      );
      if (!changed) break;
      // B2.5: espera larga — el job lleva >24 h esperando (creado
      // hace más de un día y aún sin publicar): un evento, una vez
      // por job y día, para que el usuario lo vea en Tracking.
      if (isWait && job.created_at && nowMs() - job.created_at > 24 * 3600 * 1000) {
        await logLongWaitOnce(db, job, r.reason ?? "", env).catch(() => {});
      }
      // Sin notify: un reintento transitorio es rutinario (como
      // markFailed); el motivo queda en last_error y el job en
      // scheduled con su próximo intento.
      break;
    }
    case "awaiting_captcha": {
      await releasePublishSlot(db, job);
      const changed = await fencedJobUpdate(
        db,
        job,
        "state = 'awaiting_captcha', last_error = ?, updated_at = ?",
        [r.reason ?? "captcha", nowMs()],
      );
      if (!changed) break;
      await notify(db, { kind: "captcha", clipId: job.clip_id, message: `TikTok pide captcha (${jobLabel(job)}): ${r.reason ?? ""} Resuélvelo en el navegador y el job se retoma solo.` }, job.tenant_id, env);
      break;
    }
    case "error":
      // A4 — 7500 (cuota D1 agotada): markFailed lo deja en failed
      // terminal sin reintento, dispara el circuito e intenta UNA
      // alerta; no se suelta el cupo antes (esa escritura también
      // moriría con 7500 y el volcado B1 lo reconcilia). El resto
      // del caso no cambia.
      if (isD1QuotaError(r.reason ?? "")) {
        await markFailed(db, job, r.reason ?? "error sin motivo", false, env).catch(() => {});
        break;
      }
      await releasePublishSlot(db, job);
      // SPAM/LÍMITE (regla 8): detener esa cuenta, pausarla 48 h
      // y reprogramar al día siguiente. NO se reintenta el mismo
      // día (retryable=false aunque el adaptador dijera otra
      // cosa): markFailed lo deja en failed terminal y la Cola
      // lo puede volver a encolar mañana, cuando la pausa ya no
      // frene el gate. Un error temporal (red, 429, 5xx) sigue el
      // backoff 1/5/15/60 con máx 3 reintentos/día (ver markFailed).
      if (isSpamLimitError(r.reason ?? "")) {
        await pauseAccountForSpam(db, job.tenant_id, job.api_account_id ?? null, r.reason ?? "spam/límite", env);
        await markFailed(db, job, `${r.reason ?? "error sin motivo"} (spam/límite: cuenta en pausa 48 h; se reprograma mañana, sin reintento hoy)`, false, env);
      } else {
        await markFailed(db, job, r.reason ?? "error sin motivo", r.retryable ?? false, env);
      }
      break;
  }
}
