// Encolado de publicación (extraído de jobs.ts 2026-11-30
// noche, sin cambiar comportamiento): lo que hace el botón
// Publicar y el Worker automático — un job por plataforma,
// idempotente, con el mismo publishGate, la misma proyección
// rolling B3 y el mismo tope diario proyectado B3.6. jobs.ts
// re-exporta estas funciones para los importadores
// existentes; el ciclo (runWorkerCycle) las importa de aquí.


import type { D1Database, Env } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  accountPausedUntilMs,
  clipLanguage,
  effectiveSettings,
  getApiAccountByPlatform,
  getSabiasQue,
  getSettings,
  isRestDayEffective,
  logClipEvent,
  logWorkerEvent,
  maturityOut,
  MOMENT_TOLERANCE_S,
  parsePlatforms,
  parseViralJson,
  platformMax,
  randomPublishDelayMs,
  resolvePlatformCaption,
  refreshAccountMaturity,
  sabiasQuePlatformPackages,
  sabiasQuePlatformsForLanguage,
  sabiasQueToClipRow,
  santiagoDayKeyMs,
  setSabiasQueEstado,
  toApiPlatform,
  updateClipPublishStates,
  MIN_PUBLISH_SPACING_MS,
  PANEL_PLATFORMS,
  type ClipRow,
  type PanelPlatform,
  type PlatformPublishEntry,
  type SabiasQueRow,
} from "./db";
import { effectiveDailyPlan, publishGate, santiagoDayKey, seoForPlatform } from "./gate";
import { MAX_RETRIES_PER_DAY, retriesToday } from "./retry";
import { qualityGateUnmeasured } from "./quality-gate";
import { rollingMaxFor, sabiasQueRollingMaxFor } from "./limits";
import {
  anchorFirstJobOfDay,
  projectedDailyBlock,
  projectRollingCandidate,
  projectedRolling,
} from "./floor";
import type { JobRow } from "./jobs";
import { checkDailyMix, noteMixJobCreated } from "./daily-mix";
import { firstVisiblePosted } from "./db";

/** Instante actual (ms epoch). jobs.ts lo definía en el módulo;
 *  aquí vive local para no depender de jobs.ts (ciclo). */
const nowMs = () => Date.now();

export async function idempotencyKey(clipId: number, platform: PanelPlatform, accountId: number, dayKey: string): Promise<string> {
  const raw = `${clipId}|${platform}|${accountId}|${dayKey}`;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Idempotencia de un job "sabías que": misma UNIQUE de
 *  jobs.idempotency_key, con el prefijo sabias_que para que nunca
 *  colisione con la key de un clip (mismo id numérico, otro
 *  contenido). */
export async function sabiasQueIdempotencyKey(sabiasQueId: number, platform: PanelPlatform, accountId: number, dayKey: string): Promise<string> {
  const raw = `sabias_que|${sabiasQueId}|${platform}|${accountId}|${dayKey}`;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Encolar publicación (lo que hace el botón Publicar y el Worker
// automático): un job por plataforma, idempotente.
// ---------------------------------------------------------------------------
export async function enqueuePublishJobs(
  db: D1Database,
  clip: ClipRow,
  accountIdByPlatform: Partial<Record<PanelPlatform, number>>,
  title: string,
  caption: string,
  r2Key: string | null,
  // Manual (2026-11-19, migración 0029): el job nace marcado
  // manual=1 cuando lo encola "Publicar ahora" (desde la orden
  // 09:25, 2026-11-21, el re-chequeo y la reserva aplican tope,
  // piso 90 min y rolling TAMBIÉN a manuales); 0 si es
  // automático.
  manual = false,
  // next_run_at del job nuevo (SPEC quitar-franjas v2,
  // 2026-11-26): lo calcula tryEnqueueClipPublish — en
  // automático es la última publicación + azar(90–180 min); en
  // manual es null (corre en cuanto el ciclo lo toma); en manual
  // PROGRAMADO es el instante pedido (ajustado al piso de 90 min
  // si hace falta).
  nextRunAtMs: number | null = null,
  // Plataformas a encolar (regla 14:10 + programación): solo
  // estas, no todas las del clip. Por defecto (sin pasarla),
  // todas las del clip (compatibilidad). tryEnqueueClipPublish
  // pasa solo la plataforma que pasó el gate, para que una
  // plataforma que frena no reciba job por arrastre de otra que
  // sí pasó.
  platforms?: PanelPlatform[],
  // Republicación explícita (P0 #5, auditoría #11): si el job
  // con la key base ya está `posted`, el clip ya salió hoy en
  // esta plataforma y un nuevo enqueue es una REPUBLICACIÓN:
  // la key nueva lleva el sufijo |repubN (se prueba repub1,
  // repub2... hasta encontrar una key libre) para no chocar
  // con la UNIQUE. Sin este flag, un job `posted` se devuelve
  // tal cual (dedup: no se publica dos veces por accidente).
  republish = false,
  // Día (YYYY-MM-DD Santiago) de la key de idempotencia. Por
  // defecto, hoy. tryEnqueueClipPublish pasa el día del instante
  // de referencia (el programado, si se agenda a futuro): la key
  // pertenece al día de la PUBLICACIÓN, no al del enqueue, para
  // que dos enqueues del mismo clip para el mismo día colisionen
  // como deben (dedup) y una republicación use el sufijo |repubN
  // del día correcto.
  dayKey?: string,
  // Salida opcional de motivos bloqueados (F1.4, spec 2026-11-24):
  // si un revive se niega por tope de reintentos, el motivo se
  // añade aquí (sin el prefijo "<platform>: ", que lo pone el
  // llamador al volcarlo a `blocked`).
  blockedOut?: string[],
): Promise<JobRow[]> {
  const created: JobRow[] = [];
  const day = dayKey ?? santiagoDayKey();
  // DOS COLAS (0019): el job guarda el idioma del clip. Es lo que
  // permite contar los topes por plataforma+idioma (ver POST
  // /publish) y lo que el Worker usa para no cruzar idiomas al
  // resolver credenciales (ver publish/index.ts).
  const language = clipLanguage(clip);
  // A2: los cambios de publish_states de todas las plataformas se
  // aplican en UN solo UPDATE al final (updateClipPublishStates),
  // no uno por plataforma. El finally cubre el caso de que el bucle
  // falle a mitad: los jobs ya creados quedan con su estado.
  const publishPatches: Array<{
    platform: PanelPlatform;
    patch: Partial<PlatformPublishEntry> & { state: PlatformPublishEntry["state"] };
  }> = [];
  try {
  for (const platform of platforms ?? parsePlatforms(clip.platforms)) {
    // Caption por plataforma (2026-12-03): el job de cada red lleva
    // el title/caption de viral.platform_packages[platform] si el
    // cerebro lo mandó; si no, el fallback del llamador
    // (seo_title/seo_description) + hasta 5 hashtags de seo_tags
    // cuando el caption no trae hashtags (resolvePlatformCaption).
    const resolved = resolvePlatformCaption({
      platform,
      platformPackages: parseViralJson(clip.viral).platform_packages,
      fallbackTitle: title,
      fallbackCaption: caption,
      seoTags: clip.seo_tags,
    });
    // 2026-12-12: NUNCA crear/revivir un job sin cuenta. Antes el
    // fallback era accountId=0: nacía un job scheduled con
    // api_account_id NULL y key de cuenta 0 que el ciclo no podía
    // publicar (huérfano) y que además bloqueaba por key al job
    // bueno cuando la cuenta aparecía. Sin cuenta verificada, la
    // plataforma queda bloqueada con motivo y no nace nada.
    const accountId = accountIdByPlatform[platform];
    if (!accountId || accountId <= 0) {
      blockedOut?.push(`sin cuenta verificada en ${language}: no se crea job sin api_account_id`);
      continue;
    }
    let key = await idempotencyKey(clip.id, platform, accountId, day);
    let existing = await db
      .prepare("SELECT * FROM jobs WHERE tenant_id = ? AND idempotency_key = ? AND state IN ('scheduled','processing','posted','draft','failed')")
      .bind(clip.tenant_id, key)
      .first<JobRow>();
    // P0 #5 (|repubN): si el job con la key base ya está `posted`
    // y esto es una republicación explícita, la key base chocaría
    // con la UNIQUE. Se prueba |repub1, |repub2... hasta encontrar
    // una key libre (el job nuevo es una publicación nueva, no un
    // duplicado del que ya salió).
    if (existing && existing.state === "posted" && republish) {
      for (let n = 1; n <= 10; n++) {
        const repubKey = await idempotencyKey(clip.id, platform, accountId, `${day}|repub${n}`);
        const repubExisting = await db
          .prepare("SELECT * FROM jobs WHERE tenant_id = ? AND idempotency_key = ? AND state IN ('scheduled','processing','posted','draft','failed')")
          .bind(clip.tenant_id, repubKey)
          .first<JobRow>();
        if (!repubExisting) {
          key = repubKey;
          existing = null;
          break;
        }
      }
    }
    if (existing) {
      // Re-publicar un job en draft/failed lo re-encola en vez de
      // insertar un duplicado con el mismo idempotency_key (eso
      // reventaba POST /publish con 500 por la UNIQUE).
      if (existing.state === "draft" || existing.state === "failed") {
        // F1.4 (spec 2026-11-24): el revive NO toca `attempts`
        // (conserva el valor guardado: el UPDATE anterior lo
        // ponía a 0 y borraba el conteo de reintentos del día,
        // burlando el tope de F2.5). Y si el job ya agotó sus 3
        // reintentos hoy, no se revive: queda en draft y el
        // llamador lo cuenta como bloqueado con el motivo de tope.
        if (retriesToday(existing, day) >= MAX_RETRIES_PER_DAY) {
          blockedOut?.push(`tope de reintentos por hoy: ${retriesToday(existing, day)}/${MAX_RETRIES_PER_DAY}`);
          continue;
        }
        await db
          .prepare(
            "UPDATE jobs SET state = 'scheduled', api_account_id = ?, title = ?, caption = ?, r2_key = ?, retryable = 1, last_error = NULL, next_run_at = ?, updated_at = ?, run_token = ?, slot_day = ?, manual = ? WHERE id = ? AND tenant_id = ?",
          )
          .bind(accountId, resolved.title, resolved.caption, r2Key, nowMs(), nowMs(), null, null, manual ? 1 : 0, existing.id, clip.tenant_id)
          .run();
        const row = await db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?").bind(existing.id, clip.tenant_id).first<JobRow>();
        if (row) created.push(row);
        publishPatches.push({
          platform,
          patch: {
            state: "programado",
            scheduledFor: new Date().toISOString(),
            note: "En cola de publicación automática.",
          },
        });
        continue;
      }
      created.push(existing);
      continue;
    }
    const res = await db
      .prepare(
        "INSERT INTO jobs (tenant_id, kind, clip_id, platform, api_account_id, state, idempotency_key, title, caption, r2_key, language, attempts, retryable, next_run_at, created_at, updated_at, manual) " +
          "VALUES (?, 'publish', ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)",
      )
      .bind(clip.tenant_id, clip.id, platform, accountId, key, resolved.title, resolved.caption, r2Key, language, nextRunAtMs, nowMs(), nowMs(), manual ? 1 : 0)
      .run();
    const row = await db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?").bind(res.meta.last_row_id, clip.tenant_id).first<JobRow>();
    if (row) created.push(row);
    publishPatches.push({
      platform,
      patch: {
        state: "programado",
        scheduledFor: new Date().toISOString(),
        note: "En cola de publicación automática.",
      },
    });
  }
  } finally {
    // El estado de publicación es un espejo: si falla, los jobs ya
    // están creados y el llamador lo verá; nunca rompe el enqueue.
    if (publishPatches.length > 0) {
      await updateClipPublishStates(db, clip.id, publishPatches, clip.tenant_id).catch(() => undefined);
    }
  }
  return created;
}

// ---------------------------------------------------------------------------
// CUENTAS VINCULADAS (regla del usuario 2026-11-21 14:10: "a las
// cuentas que tenga vinculadas le subes vídeos"). Al publicar para
// un tenant, se publica en TODAS sus cuentas vinculadas (conectadas
// y verificadas) en el idioma del clip, no en un subconjunto fijo:
// las plataformas destino se resuelven desde las cuentas vinculadas
// del tenant en ese idioma (verify_ok=1 y credencial), no desde una
// lista fija. La cuenta de Meta sirve a Instagram y a Facebook.
// ---------------------------------------------------------------------------
export async function linkedPlatforms(
  db: D1Database,
  tenant: Tenant,
  language: string,
): Promise<PanelPlatform[]> {
  const out: PanelPlatform[] = [];
  const ready = async (platform: string): Promise<boolean> => {
    const acc = await getApiAccountByPlatform(db, tenant, platform, language);
    return !!acc && acc.verify_ok === 1 && !!(acc.credential_enc || acc.credential);
  };
  if (await ready("youtube")) out.push("youtube_shorts");
  if (await ready("tiktok")) out.push("tiktok");
  if (await ready("meta")) out.push("instagram_reels", "facebook_reels");
  return out;
}

// ---------------------------------------------------------------------------
// Encolar publicación con gates (lo que hace el botón Publicar).
// Es EL MISMO camino para el botón y para el auto-enqueue: la
// resolución de cuentas por plataforma+idioma, los topes, el
// espaciamiento, el SEO y el resto de publishGate se evalúan aquí,
// con los contadores frescos. Cada plataforma que frena queda en
// `blocked` con el motivo LITERAL del gate y se registra en
// clip_events (y, si lo pide el llamador, también en
// worker_events): ningún freno es silencioso.
// ---------------------------------------------------------------------------
export interface EnqueuePublishResult {
  jobs: JobRow[];
  blocked: string[];
  /** Frenos que se SALTARON por publicar a mano (2026-11-19):
   *  un motivo por plataforma ("tope diario..." /
   *  "espaciamiento..."). Vacío si no se saltó nada o si el
   *  enqueue fue automático. El front lo muestra como aviso. */
  warnings: string[];
  /** Instante programado EFECTIVO (ms epoch): el pedido, o el
   *  ajustado hacia adelante si violaba el piso de 90 min (SPEC
   *  quitar-franjas v2). null si no se programó a futuro. El
   *  endpoint lo devuelve para informar el ajuste. */
  scheduledForMs?: number | null;
}

/** Dedup DE MOMENTO en la creación de jobs (regla 2026-11-30
 *  13:19; cierre de la vía del vigilante, 2026-11-30 noche): el
 *  mismo momento (mismo streamer + mismo origen + ventanas que
 *  se solapan ±5 s + mismo idioma) no se publica dos veces en la
 *  misma plataforma aunque llegue como OTRO clip (otro id). El
 *  dedup por clip_id del gate no lo ve: dos filas distintas del
 *  mismo momento son el mismo vídeo. Solo frena si el otro clip
 *  YA se publicó en esa plataforma (un duplicado en Cola que
 *  nunca salió no bloquea al original). La republicación
 *  explícita del MISMO clip no se ve afectada (se excluye el
 *  propio id). El dedup ENTRE tenants no puede vivir aquí (cada
 *  Worker solo ve su D1): lo hace el cerebro antes de
 *  cortar/encolar y el vigilante antes de pedir una
 *  republicación (clipagent/cross_tenant.py,
 *  clipagent/publish_watchdog.py). */
export async function findSameMomentPostedJob(
  db: D1Database,
  tenant: Tenant,
  clip: ClipRow,
  platform: PanelPlatform,
): Promise<{ clip: ClipRow; job: JobRow } | null> {
  if (clip.influencer_id === null || clip.influencer_id === undefined) return null;
  // Misma ventana de solape que findSameMomentClip (db.ts), pero
  // excluyendo el propio clip (`id <> ?`, sin NOT IN: los mocks
  // de D1 de los tests no soportan NOT IN con parámetros) y
  // devolviendo TODOS los solapes: el primero puede ser un
  // duplicado sin publicar y el segundo el publicado.
  const rows = await db
    .prepare(
      "SELECT * FROM clips WHERE tenant_id = ? AND archived = 0 AND influencer_id = ? AND language = ? " +
        "AND start_sec < ? AND end_sec > ? AND id <> ?",
    )
    .bind(tenant, clip.influencer_id, clip.language,
      clip.end_sec + MOMENT_TOLERANCE_S,
      clip.start_sec - MOMENT_TOLERANCE_S, clip.id)
    .all<ClipRow>();
  const mySourceId = clip.source_id ?? 0;
  const mySourceKey = (clip.source_key ?? "").trim();
  for (const other of rows.results ?? []) {
    const rowSourceId = other.source_id ?? 0;
    const rowSourceKey = (other.source_key ?? "").trim();
    if (mySourceId && rowSourceId && mySourceId !== rowSourceId) continue;
    if (mySourceKey && rowSourceKey && mySourceKey !== rowSourceKey) continue;
    // Un lado sin fuente: sin origen no se puede afirmar que sea
    // el mismo momento, así que no se dedupa (misma regla que
    // findSameMomentClip).
    if ((!mySourceId && !mySourceKey) || (!rowSourceId && !rowSourceKey)) continue;
    const job = await db
      .prepare(
        "SELECT * FROM jobs WHERE tenant_id = ? AND clip_id = ? AND platform = ? AND state = 'posted' ORDER BY updated_at DESC LIMIT 1",
      )
      .bind(tenant, other.id, platform)
      .first<JobRow>();
    if (job) return { clip: other, job };
  }
  return null;
}

export async function tryEnqueueClipPublish(
  env: Env,
  tenant: Tenant,
  clip: ClipRow,
  opts: {
    actor?: string;
    logToWorkerEvents?: boolean;
    manual?: boolean;
    /** Plataformas destino explícitas (override): si se pasan,
     *  son las únicas que se encolan (cada una frena con motivo
     *  si no hay cuenta vinculada en ese idioma). Si no se pasan,
     *  las plataformas son la UNIÓN de las del clip y las de sus
     *  cuentas vinculadas (regla 14:10). */
    platforms?: PanelPlatform[];
    /** Instante programado (ms epoch, ISO 8601 en el endpoint):
     *  si viene y es futuro, los jobs nacen con next_run_at =
     *  ese instante (ajustado al piso de 90 min si hace falta, ver
     *  más abajo) y el gate se evalúa EN ESE INSTANTE (tope
     *  diario, calentamiento y piso 90 min para ese día, lo mejor
     *  que se pueda calcular al agendar; el re-chequeo del ciclo
     *  vuelve a aplicar todo al ejecutar). Si no viene,
     *  publicación inmediata (ahora). */
    scheduledForMs?: number | null;
    /** Republicación explícita (P0 #5, auditoría #11): publicar
     *  DE NUEVO el mismo clip en la misma plataforma el mismo
     *  día (la plataforma borró el vídeo). Solo salta la puerta
     *  "mismo clip hoy"; el resto sigue frenando igual y el job
     *  nuevo lleva la key con sufijo |repubN. */
    republish?: boolean;
    /** Generador de azar para el retardo 90–180 min (SPEC
     *  quitar-franjas v2): Math.random() por defecto; los tests
     *  pasan un RNG falso para probar determinísticamente. */
    rng?: () => number;
    /** Plataformas vinculadas ya resueltas por el llamador
     *  (0048, cuota D1: el auto-enqueue las cachea por idioma y
     *  ciclo). Si no vienen, se resuelven aquí como siempre. */
    linkedPlatforms?: PanelPlatform[];
  } = {},
): Promise<EnqueuePublishResult> {
  const db = env.DB;
  const actor = opts.actor ?? "usuario";
  if (clip.archived) {
    const reason = "clip archivado";
    await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada: ${reason}.`, true, tenant);
    if (opts.logToWorkerEvents) await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado: ${reason}.`, tenant);
    return { jobs: [], blocked: [reason], warnings: [] };
  }
  const settings = await getSettings(db, tenant);
  const eff = effectiveSettings(settings);
  // DOS COLAS (0019): la cuenta se resuelve POR PLATAFORMA +
  // IDIOMA DEL CLIP. Un clip en inglés solo puede salir por la
  // cuenta en inglés; si no hay cuenta en ese idioma (o no
  // tiene credencial verificada), la plataforma queda frenada
  // con el motivo — NUNCA se publica en el canal del otro
  // idioma y NUNCA se auto-crea una cuenta aquí.
  const clipLang = clipLanguage(clip);
  // Instante de referencia para el gate: si se programa a futuro,
  // el gate se evalúa EN EL INSTANTE PROGRAMADO (tope diario,
  // calentamiento y piso 90 min de ESE día); si no, ahora.
  const now = nowMs();
  const scheduledForMs = opts.scheduledForMs ?? null;
  let refMs = scheduledForMs !== null && scheduledForMs > now ? scheduledForMs : now;
  let refDayKey = santiagoDayKeyMs(refMs);
  // PLATAFORMAS DESTINO (regla 14:10, 2026-11-21): por defecto la
  // UNIÓN de las del clip y las de sus cuentas vinculadas en el
  // idioma del clip (una cuenta vinculada que el clip no listaba
  // también recibe el vídeo); un override explícito limita a esa
  // lista. Una plataforma sin cuenta vinculada queda frenada con
  // motivo por el gate (nunca se publica en el canal de otro
  // idioma ni se auto-crea cuenta).
  const linked = opts.linkedPlatforms ?? await linkedPlatforms(db, tenant, clipLang);
  let targetPlatforms = opts.platforms
    ? opts.platforms.filter((p): p is PanelPlatform => (PANEL_PLATFORMS as readonly string[]).includes(p))
    : [...new Set([...parsePlatforms(clip.platforms), ...linked])];
  // F1b.1 (spec 2026-11-24): un clip sellado como `publicado`
  // vuelve a evaluarse para las plataformas vinculadas que le
  // faltan respecto a su lista (linked − listed): se sigue
  // adelante SOLO con esas. Si no le falta ninguna, "clip ya
  // publicado" como hoy. SALVO republicación explícita
  // (2026-11-30 noche, cierre de la vía del vigilante): una
  // republicación ES volver a publicar el mismo clip en la
  // misma plataforma (la plataforma borró el vídeo); el gate
  // (republish=true) ya salta solo la puerta "mismo clip
  // hoy/ever" y el resto frena igual.
  if (clip.status === "publicado" && opts.republish !== true) {
    const listed = parsePlatforms(clip.platforms);
    const missing = linked.filter((p) => !listed.includes(p));
    const wanted = opts.platforms ? opts.platforms.filter((p) => missing.includes(p)) : missing;
    if (wanted.length === 0) {
      const reason = "clip ya publicado";
      await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada: ${reason}.`, true, tenant);
      if (opts.logToWorkerEvents) await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado: ${reason}.`, tenant);
      return { jobs: [], blocked: [reason], warnings: [] };
    }
    targetPlatforms = wanted;
  }
  // Escalado de topes (0017): recálculo diario (no-op si ya se
  // hizo hoy); el gate usa el estado guardado de cada cuenta.
  await refreshAccountMaturity(db, tenant, eff).catch(() => undefined);
  const accountIdByPlatform: Partial<Record<PanelPlatform, number>> = {};
  const maturityByPlatform: Partial<Record<PanelPlatform, { limit: number; plan: number; stage: string }>> = {};
  const accountLanguageByPlatform: Partial<Record<PanelPlatform, "es" | "en" | null>> = {};
  const accountReadyByPlatform: Partial<Record<PanelPlatform, boolean>> = {};
  const accountRowByPlatform: Partial<Record<PanelPlatform, { id: number }>> = {};
  for (const p of targetPlatforms) {
    const want = p === "youtube_shorts" ? "youtube" : p === "tiktok" ? "tiktok" : "meta";
    const acc = await getApiAccountByPlatform(db, tenant, want, clipLang);
    if (!acc) {
      accountLanguageByPlatform[p] = null;
      accountReadyByPlatform[p] = false;
      continue;
    }
    accountRowByPlatform[p] = acc;
    accountLanguageByPlatform[p] = acc.language === "en" ? "en" : "es";
    const ready = acc.verify_ok === 1 && !!(acc.credential_enc || acc.credential);
    accountReadyByPlatform[p] = ready;
    if (ready) {
      accountIdByPlatform[p] = acc.id;
      // SPEC piso-3-por-dia v2 §4: la madurez se resuelve con la
      // plataforma de panel (la fila Meta sirve a IG y FB).
      const m = maturityOut(acc, eff, Date.now(), toApiPlatform(p));
      maturityByPlatform[p] = { limit: m.effective_daily_limit, plan: m.effective_daily_plan, stage: m.stage };
    }
  }
  // MANUAL PROGRAMADO (SPEC quitar-franjas v2): sin franjas, se
  // acepta cualquier hora futura. Si la hora pedida viola el piso
  // de 90 min de alguna plataforma (contra su última publicación
  // o contra otro job ya agendado de la misma plataforma+idioma),
  // se mueve hacia adelante al primer instante válido para TODAS
  // las plataformas y se informa el ajuste en el resultado
  // (scheduledForMs). Sin esto, el gate frenaría esa plataforma
  // en refMs y la dejaría fuera.
  let effectiveScheduledForMs = scheduledForMs;
  if (scheduledForMs !== null && scheduledForMs > now) {
    let floor = scheduledForMs;
    for (const p of targetPlatforms) {
      const lastP = await db.prepare(
        "SELECT updated_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' ORDER BY updated_at DESC LIMIT 1",
      ).bind(tenant, p, clipLang).first<{ updated_at: number }>();
      if (lastP?.updated_at) floor = Math.max(floor, lastP.updated_at + MIN_PUBLISH_SPACING_MS);
      const pendP = await db.prepare(
        "SELECT MAX(next_run_at) AS max_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'scheduled' AND next_run_at IS NOT NULL",
      ).bind(tenant, p, clipLang).first<{ max_at: number | null }>();
      if (pendP?.max_at) floor = Math.max(floor, pendP.max_at + MIN_PUBLISH_SPACING_MS);
    }
    effectiveScheduledForMs = floor;
    refMs = effectiveScheduledForMs;
    refDayKey = santiagoDayKeyMs(refMs);
  }
  // Gates por plataforma: la que frena queda pendiente con motivo.
  // ORDEN (spec 2026-11-27, B3 + D2): primero el candidato C
  // (con ancla D2 si es el primer job del día), luego la
  // proyección rolling (B3) y el tope diario proyectado (B3.6), y
  // SOLO entonces el gate, evaluado en refMs = C' con el conteo
  // rolling proyectado. Así un job no nace para rebotar en
  // ejecución: si no cabe, no se crea.
  const jobs: JobRow[] = [];
  const blocked: string[] = [];
  const warnings: string[] = [];
  const manual = opts.manual ?? false;
  // (La puerta de calidad B4 ya no tiene aviso manual: desde el
  // refuerzo del validador, 2026-11-21, un clip sin veredicto
  // válido no se publica ni a mano, así que no hay "publicado
  // pese a no tener veredicto" que avisar. El bloqueo queda en
  // `blocked` por plataforma, con el motivo del gate.)
  for (const platform of targetPlatforms) {
    const seo = seoForPlatform(clip, platform);
    const rng = opts.rng ?? Math.random;
    // Última subida real (para el candidato y el ancla D2).
    const lastPosted = await db
      .prepare(
        "SELECT updated_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' ORDER BY updated_at DESC LIMIT 1",
      )
      .bind(tenant, platform, clipLang)
      .first<{ updated_at: number }>();
    const lastPostedAtMs = lastPosted?.updated_at ?? null;
    // --- 1. Candidato C ---
    let candidate: number;
    if (effectiveScheduledForMs !== null && effectiveScheduledForMs > now) {
      // Manual programado: el instante pedido (ya ajustado al
      // piso de 90 min arriba).
      candidate = effectiveScheduledForMs;
    } else if (manual) {
      // Manual inmediato: C = ahora (el job nace con
      // next_run_at = null y corre en cuanto el ciclo lo toma).
      candidate = now;
    } else {
      // Automático (SPEC quitar-franjas v2, opción A): última
      // publicación + azar(90–180 min) de SU plataforma+idioma
      // (nunca antes de ahora).
      candidate = lastPostedAtMs !== null ? lastPostedAtMs + randomPublishDelayMs(rng) : now;
      candidate = Math.max(candidate, now);
      // D2: ancla del primer job del día a ~00:00.
      candidate = await anchorFirstJobOfDay(db, tenant, candidate, lastPostedAtMs, now, rng, "all");
      // (1) Invariante del programador: no crear un job pendiente
      // a menos de 90 min de otro pendiente de la misma
      // plataforma+idioma.
      const pending = await db.prepare(
        "SELECT MAX(next_run_at) AS max_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'scheduled' AND next_run_at IS NOT NULL",
      ).bind(tenant, platform, clipLang).first<{ max_at: number | null }>();
      if (pending?.max_at) candidate = Math.max(candidate, pending.max_at + MIN_PUBLISH_SPACING_MS);
      // (2) Escalonado entre plataformas del mismo clip en esta
      // llamada: ≥15 min desde el último job creado aquí.
      const lastCreatedAt = jobs.length > 0 ? jobs[jobs.length - 1]!.next_run_at : null;
      if (lastCreatedAt) candidate = Math.max(candidate, lastCreatedAt + 15 * 60 * 1000);
    }
    // --- 2. Proyección rolling B3 ---
    const proj = await projectRollingCandidate(db, tenant, platform, clipLang, candidate, rollingMaxFor(platform, eff), now, "all");
    if (proj.blocked) {
      // P0 (2026-11-27): distinguir posted / proyectado /
      // excluidos en el motivo: los excluidos son programados que
      // ya esperaron por rolling o vencieron tras rebotar (ver
      // projectedRolling) y ya NO bloquean la creación.
      const excludedTxt = proj.excluded > 0 ? `; ${proj.excluded} excluidos: vencidos o reintentados por rolling` : "";
      blocked.push(`${platform}: ${proj.blocked}`);
      await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada en ${platform}: ${proj.blocked}. (proyectado: ${proj.posted} posted + ${proj.scheduled} programados${excludedTxt})`, true, tenant);
      if (opts.logToWorkerEvents) {
        await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado en ${platform}: ${proj.blocked}. (proyectado: ${proj.posted} posted + ${proj.scheduled} programados${excludedTxt})`, tenant);
      }
      continue;
    }
    candidate = proj.candidate;
    // --- 3. Tope diario proyectado B3.6 ---
    const accountDailyLimit = maturityByPlatform[platform]?.limit ?? null;
    const accountDailyPlan = maturityByPlatform[platform]?.plan ?? null;
    const maxBase = platformMax(eff, toApiPlatform(platform));
    const max = accountDailyLimit !== null ? Math.min(accountDailyLimit, maxBase) : maxBase;
    const plan = effectiveDailyPlan(platform, settings, accountDailyLimit, accountDailyPlan);
    const dailyBlock = await projectedDailyBlock(db, tenant, platform, clipLang, candidate, now, max, plan, "all");
    if (dailyBlock) {
      blocked.push(`${platform}: ${dailyBlock}`);
      await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada en ${platform}: ${dailyBlock}.`, true, tenant);
      if (opts.logToWorkerEvents) {
        await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado en ${platform}: ${dailyBlock}.`, tenant);
      }
      continue;
    }
    // --- 4. Gate, evaluado en refMs = C' ---
    // Al programar a futuro, el día es el del instante
    // programado, no hoy; la key de idempotencia pertenece al día
    // de la PUBLICACIÓN, no al del enqueue.
    refMs = candidate;
    refDayKey = santiagoDayKeyMs(candidate);
    // Topes POR plataforma+idioma (0019): solo cuentan las
    // publicaciones de ESE DÍA en este idioma (jobs.language).
    const publishedToday = await firstVisiblePosted<{ n: number }>(db,
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' AND deleted_at IS NULL AND posted_day = ?",
      [tenant, platform, clipLang, refDayKey]);
    const clipToday = await firstVisiblePosted<{ n: number }>(db,
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND clip_id = ? AND platform = ? AND state = 'posted' AND deleted_at IS NULL AND posted_day = ?",
      [tenant, clip.id, platform, refDayKey]);
    // POSTED-EVER (F1, spec 2026-11-24): el mismo clip ya salió
    // en ESTA plataforma otro día (sin filtro de día): el gate
    // solo miraba posted_day=hoy y por eso el 102 se duplicó en
    // TikTok. El `posted_day` del posted más reciente va al motivo.
    const clipEver = await firstVisiblePosted<{ posted_day: string | null }>(db,
      "SELECT posted_day FROM jobs WHERE tenant_id = ? AND clip_id = ? AND platform = ? AND state = 'posted' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1",
      [tenant, clip.id, platform]);
    // MISMO CLIP EN OTRA PLATAFORMA (F2b, spec 2026-11-24):
    // `state IN ('posted','processing')`, no solo posted: un
    // hermano en `processing` cuenta como última subida del clip
    // en otra plataforma (los grupos del ciclo se despachan en
    // paralelo y cada uno reclama antes de re-chequear).
    const clipOther = await db
      .prepare(
        "SELECT updated_at FROM jobs WHERE tenant_id = ? AND clip_id = ? AND platform <> ? AND state IN ('posted','processing') ORDER BY updated_at DESC LIMIT 1",
      )
      .bind(tenant, clip.id, platform)
      .first<{ updated_at: number }>();
    const accRow = accountRowByPlatform[platform];
    const mat = maturityByPlatform[platform];
    const gateCtx = {
      clip,
      seoScore: seo.score,
      seoOverride: seo.override,
      // REGLA 2026-11-30 11:43: cola de clips (umbrales de clips).
      queue: "clips" as const,
      publishedToday: publishedToday?.n ?? 0,
      lastPublishedAtMs: lastPostedAtMs,
      streamerAllowed: true, // el permiso se verifica en el puente con streamers.yaml
      settings,
      accountDailyLimit,
      accountDailyPlan,
      // Calentamiento (reglas 2026-11-19): si la cuenta no es
      // establecida, su tope de etapa frena TAMBIÉN a mano.
      warmupDailyLimit: mat && mat.stage !== "establecida" ? mat.plan : null,
      // Rolling PROYECTADO (B3): lo que habrá en la ventana
      // cuando llegue C', no solo lo publicado hasta ahora.
      publishedLast24h: proj.projected,
      clipPublishedTodayOnPlatform: (clipToday?.n ?? 0) > 0,
      clipPublishedEverOnPlatform: clipEver !== null,
      clipLastPublishedOnPlatformDay: clipEver?.posted_day ?? null,
      republish: opts.republish === true,
      clipLastPublishedOtherPlatformMs: clipOther?.updated_at ?? null,
      // Pausa por spam (48 h, settings account_pauses) y día
      // libre semanal (determinista por cuenta+semana). Al
      // programar a futuro, el día libre es el del instante
      // programado.
      pausedUntilMs: accRow ? accountPausedUntilMs(settings, accRow.id) : null,
      isRestDay: accRow ? isRestDayEffective(`acc-${accRow.id}`, refMs, settings, accRow.id, platform) : false,
      nowMs: refMs,
      accountLanguage: accountLanguageByPlatform[platform],
      accountReady: accountReadyByPlatform[platform],
      // Manual (2026-11-19 + orden 09:25 SIN AMONTONAR): ya NO
      // salta tope ni piso 90 min; respeta todas las reglas
      // anti-baneo igual que la automática.
      manual,
    };
    const gate = publishGate(platform, gateCtx);
    if (gate) {
      blocked.push(`${platform}: ${gate}`);
      await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada en ${platform}: ${gate}.`, true, tenant);
      if (opts.logToWorkerEvents) {
        await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado en ${platform}: ${gate}.`, tenant);
      }
      continue;
    }
    // --- 4.5. Dedup DE MOMENTO (regla 2026-11-30 13:19): otro
    // clip del mismo momento ya publicado en esta plataforma
    // frena el enqueue (el gate solo dedupa por clip_id, así
    // que dos filas del mismo momento pasarían como vídeos
    // distintos). La republicación del MISMO clip no se ve
    // afectada: findSameMomentPostedJob excluye el propio id.
    const sameMoment = await findSameMomentPostedJob(db, tenant, clip, platform);
    if (sameMoment) {
      const reason = `mismo momento ya publicado en ${platform} (clip #${sameMoment.clip.id}${sameMoment.job.posted_day ? `, ${sameMoment.job.posted_day}` : ""}): no se publica dos veces el mismo momento`;
      blocked.push(`${platform}: ${reason}`);
      await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada en ${platform}: ${reason}.`, true, tenant);
      if (opts.logToWorkerEvents) {
        await logWorkerEvent(db, "auto_publish", `Clip #${clip.id} frenado en ${platform}: ${reason}.`, tenant);
      }
      continue;
    }
    // MEZCLA 3+3 (2026-12-11, decisión B): en automático, clips
    // tiene 3 huecos/día por canal; sobre su mitad solo entra si
    // «sabías que» no tiene material honesto para la suya
    // (fallback registrado en checkDailyMix). Manual explícito
    // no pasa por la mezcla (sigue con tope 6/rolling/espaciado).
    if (!manual) {
      const mix = await checkDailyMix(db, tenant, "clips", platform, clipLang, refDayKey, now, eff);
      if (!mix.allowed && mix.reason) {
        blocked.push(`${platform}: ${mix.reason}`);
        await logClipEvent(db, clip.id, "publicado", actor, `Publicación frenada en ${platform}: ${mix.reason}.`, true, tenant);
        if (opts.logToWorkerEvents) {
          await logWorkerEvent(db, "mezcla_3_3", `Clip #${clip.id} frenado en ${platform}: ${mix.reason}.`, tenant);
        }
        continue;
      }
    }
    // P0 (2026-11-27, fallo abierto del juez): el gate pasó pero
    // la calidad NO se midió (pendiente_revision con hard_pasa
    // true). No es un aprobado: queda registrado en warnings (el
    // panel lo muestra) y en clip_events / worker_events, con el
    // motivo del juez tal cual lo guardó el cerebro.
    const unmeasuredReason = qualityGateUnmeasured(clip);
    if (unmeasuredReason !== null) {
      const warn = `calidad no medida en ${platform}: ${unmeasuredReason} — publica por fallo abierto del juez`;
      warnings.push(warn);
      await logClipEvent(db, clip.id, "publicado", actor, warn, true, tenant);
      if (opts.logToWorkerEvents) {
        await logWorkerEvent(db, "auto_publish", `Clip #${clip.id}: ${warn}`, tenant);
      }
    }
    // --- 5. Crear el job ---
    const title = clip.seo_title || clip.title;
    const caption = clip.seo_description || clip.seo_title || clip.title;
    // La key del MP4 vive en el clip desde la 0016 (la guarda el
    // PUT /video); el fallback a jobs cubre clips subidos antes
    // de ella. Sin key, el job nace sin r2_key y el Worker lo
    // deja en draft ("el clip no tiene MP4 en R2").
    const r2Key = clip.video_r2_key
      ? { r2_key: clip.video_r2_key }
      : await db
          .prepare("SELECT r2_key FROM jobs WHERE clip_id = ? AND tenant_id = ? AND r2_key IS NOT NULL LIMIT 1")
          .bind(clip.id, tenant)
          .first<{ r2_key: string }>();
    // next_run_at: el candidato proyectado C'. El manual inmediato
    // nace con null (corre en cuanto el ciclo lo toma); el manual
    // PROGRAMADO, con el instante pedido (o su empuje por B3, si
    // el tope rolling lo movió). Solo se encola ESTA plataforma
    // (la que pasó el gate): enqueuePublishJobs ya no re-encola
    // todas las del clip.
    let nextRunAt: number | null;
    if (effectiveScheduledForMs !== null && effectiveScheduledForMs > now) {
      nextRunAt = candidate;
    } else if (manual) {
      nextRunAt = null;
    } else {
      nextRunAt = candidate;
    }
    const blockedOut: string[] = [];
    const createdJobs = await enqueuePublishJobs(db, clip, accountIdByPlatform, title, caption, r2Key?.r2_key ?? null, manual, nextRunAt, [platform], opts.republish === true, refDayKey, blockedOut);
    if (createdJobs.length > 0) noteMixJobCreated(db, tenant, platform, clipLang, refDayKey, "clips");
    jobs.push(...createdJobs);
    // F1.4: un revive negado por tope de reintentos cuenta como
    // bloqueado con el motivo de tope (con el prefijo de la
    // plataforma, como los frenos del gate).
    for (const b of blockedOut) blocked.push(`${platform}: ${b}`);
  }
  // Cada plataforma que pasó el gate encoló solo su job (ya no hay
  // duplicados por re-encolar todas en cada llamada); el dedup
  // queda por seguridad.
  const seen = new Set<number>();
  const uniqueJobs = jobs.filter((j) => (seen.has(j.id) ? false : (seen.add(j.id), true)));
  return { jobs: uniqueJobs, blocked, warnings, scheduledForMs: effectiveScheduledForMs };
}

// ---------------------------------------------------------------------------
// "SABÍAS QUE": encolar publicación (0046, 2026-11-30). Espejo de
// tryEnqueueClipPublish con el MISMO publishGate, la MISMA
// proyección rolling B3 y el MISMO tope diario proyectado B3.6, pero
// sobre la fila sabias_que (adaptada a ClipRow por
// sabiasQueToClipRow en db.ts): la puerta de calidad B4 la pasa la
// verificación plano por plano + aprobación manual; el SEO es el
// seo_score medido (null = sin medir, no frena); la viralidad es
// el score del sabías que (null = sin medir, no frena) contra el
// mismo min_virality de Ajustes. Lo llama el botón Encolar (manual)
// y el ciclo automático (autoEnqueueSabiasQue, detrás del ajuste
// sabias_que_auto_publish, default true desde la orden 2026-11-30
// 13:02): en ambos casos SOLO desde `listo`, y el camino automático
// exige además verificación plano por plano aprobada (ver
// autoEnqueueSabiasQue). El descubridor NUNCA lo llama: solo mete
// candidatos en `borrador`.
// Los jobs nacen kind='publish_sabias_que', clip_id NULL,
// sabias_que_id = la fila, next_run_at NULL (el ciclo los toma en
// cuanto vencen, como un manual inmediato de clip).
// ---------------------------------------------------------------------------
export async function enqueueSabiasQueJobs(
  db: D1Database,
  sq: SabiasQueRow,
  accountIdByPlatform: Partial<Record<PanelPlatform, number>>,
  title: string,
  caption: string,
  r2Key: string | null,
  platforms: PanelPlatform[],
  dayKey?: string,
  blockedOut?: string[],
  nextRunAtMs: number | null = null,
): Promise<JobRow[]> {
  const created: JobRow[] = [];
  const day = dayKey ?? santiagoDayKey();
  const language = sq.idioma === "en" ? "en" : "es";
  for (const platform of platforms) {
    // Caption por plataforma, igual que en clips (2026-12-03): si
    // el sabías que trae platform_packages manda el paquete de la
    // red; si no, fallback seo_* + hashtags de seo_tags.
    const resolved = resolvePlatformCaption({
      platform,
      platformPackages: sabiasQuePlatformPackages(sq),
      fallbackTitle: title,
      fallbackCaption: caption,
      seoTags: sq.seo_tags,
    });
    // 2026-12-12: espejo de enqueuePublishJobs — sin cuenta
    // verificada no nace job (nada de key con cuenta 0 ni
    // api_account_id NULL); la plataforma queda bloqueada.
    const accountId = accountIdByPlatform[platform];
    if (!accountId || accountId <= 0) {
      blockedOut?.push(`sin cuenta verificada en ${language}: no se crea job sin api_account_id`);
      continue;
    }
    let key = await sabiasQueIdempotencyKey(sq.id, platform, accountId, day);
    let existing = await db
      .prepare("SELECT * FROM jobs WHERE tenant_id = ? AND idempotency_key = ? AND state IN ('scheduled','processing','posted','draft','failed')")
      .bind(sq.tenant_id, key)
      .first<JobRow>();
    if (existing) {
      // Re-encolar un draft/failed lo revive en vez de duplicar
      // (misma regla que los clips; conserva `attempts` y el tope
      // de 3 reintentos/día).
      if (existing.state === "draft" || existing.state === "failed") {
        if (retriesToday(existing, day) >= MAX_RETRIES_PER_DAY) {
          blockedOut?.push(`tope de reintentos por hoy: ${retriesToday(existing, day)}/${MAX_RETRIES_PER_DAY}`);
          continue;
        }
        await db
          .prepare(
            "UPDATE jobs SET state = 'scheduled', api_account_id = ?, title = ?, caption = ?, r2_key = ?, retryable = 1, last_error = NULL, next_run_at = ?, updated_at = ?, run_token = ?, slot_day = ?, manual = ? WHERE id = ? AND tenant_id = ?",
          )
          .bind(accountId, resolved.title, resolved.caption, r2Key, nextRunAtMs, nowMs(), null, null, nextRunAtMs === null ? 1 : 0, existing.id, sq.tenant_id)
          .run();
        const row = await db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?").bind(existing.id, sq.tenant_id).first<JobRow>();
        if (row) created.push(row);
        continue;
      }
      created.push(existing);
      continue;
    }
    const res = await db
      .prepare(
        "INSERT INTO jobs (tenant_id, kind, clip_id, sabias_que_id, platform, api_account_id, state, idempotency_key, title, caption, r2_key, language, attempts, retryable, next_run_at, created_at, updated_at, manual) " +
          "VALUES (?, 'publish_sabias_que', NULL, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)",
      )
      .bind(sq.tenant_id, sq.id, platform, accountId, key, resolved.title, resolved.caption, r2Key, language, nextRunAtMs, nowMs(), nowMs(), nextRunAtMs === null ? 1 : 0)
      .run();
    const row = await db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?").bind(res.meta.last_row_id, sq.tenant_id).first<JobRow>();
    if (row) created.push(row);
  }
  return created;
}

export async function tryEnqueueSabiasQuePublish(
  env: Env,
  tenant: Tenant,
  sq: SabiasQueRow,
  opts: { actor?: string; platforms?: PanelPlatform[]; auto?: boolean } = {},
): Promise<EnqueuePublishResult> {
  const db = env.DB;
  const actor = opts.actor ?? "usuario";
  const log = async (msg: string) => {
    await logWorkerEvent(db, "sabias_que", msg, tenant).catch(() => undefined);
  };
  // `listo` entra; `en_cola` completa las plataformas que le
  // faltan (2026-12-13: el auto-enqueue lo reintenta con solo las
  // plataformas sin job vigente; el botón Encolar sigue exigiendo
  // listo en index.ts). Otro estado nunca encola.
  if (sq.estado !== "listo" && sq.estado !== "en_cola") {
    const reason = `el sabías que no está listo (estado ${sq.estado}): apruébalo antes de encolar.`;
    await log(`Sabías que #${sq.id} frenado: ${reason}.`);
    return { jobs: [], blocked: [reason], warnings: [] };
  }
  const settings = await getSettings(db, tenant);
  const eff = effectiveSettings(settings);
  // Viralidad: mínimo PROPIO de la cola "sabías que"
  // (sabias_que_min_virality, default 45 como el de clips, pero
  // llave separada — REGLA 2026-11-30 11:43). Sin score medido
  // (null) no frena: el "sabías que" no tiene medidor de chat
  // como un clip en vivo; el humano ya lo aprobó.
  if (sq.score !== null && sq.score !== undefined && sq.score < eff.sabias_que_min_virality) {
    const reason = `viralidad ${sq.score} < ${eff.sabias_que_min_virality} (mínimo propio de Sabías que en Ajustes)`;
    await log(`Sabías que #${sq.id} frenado: ${reason}.`);
    return { jobs: [], blocked: [reason], warnings: [] };
  }
  if (!sq.video_r2_key) {
    const reason = "el sabías que no tiene MP4 en R2: súbelo desde el Editor antes de publicar.";
    await log(`Sabías que #${sq.id} frenado: ${reason}.`);
    return { jobs: [], blocked: [reason], warnings: [] };
  }
  const clip = sabiasQueToClipRow(sq);
  const clipLang = sq.idioma === "en" ? "en" : "es";
  const wanted = opts.platforms
    ? opts.platforms.filter((p): p is PanelPlatform => (PANEL_PLATFORMS as readonly string[]).includes(p))
    : parsePlatforms(sq.platforms);
  const allowed = sabiasQuePlatformsForLanguage(clipLang);
  const targetPlatforms = [...new Set(wanted.filter((p) => allowed.includes(p)))];
  if (targetPlatforms.length === 0) {
    const reason = `sin plataformas válidas en ${clipLang === "en" ? "inglés" : "español"}.`;
    await log(`Sabías que #${sq.id} frenado: ${reason}.`);
    return { jobs: [], blocked: [reason], warnings: [] };
  }
  await refreshAccountMaturity(db, tenant, eff).catch(() => undefined);
  const accountIdByPlatform: Partial<Record<PanelPlatform, number>> = {};
  const maturityByPlatform: Partial<Record<PanelPlatform, { limit: number; plan: number; stage: string }>> = {};
  const accountLanguageByPlatform: Partial<Record<PanelPlatform, "es" | "en" | null>> = {};
  const accountReadyByPlatform: Partial<Record<PanelPlatform, boolean>> = {};
  const accountRowByPlatform: Partial<Record<PanelPlatform, { id: number }>> = {};
  for (const p of targetPlatforms) {
    const want = p === "youtube_shorts" ? "youtube" : p === "tiktok" ? "tiktok" : "meta";
    const acc = await getApiAccountByPlatform(db, tenant, want, clipLang);
    if (!acc) {
      accountLanguageByPlatform[p] = null;
      accountReadyByPlatform[p] = false;
      continue;
    }
    accountRowByPlatform[p] = acc;
    accountLanguageByPlatform[p] = acc.language === "en" ? "en" : "es";
    const ready = acc.verify_ok === 1 && !!(acc.credential_enc || acc.credential);
    accountReadyByPlatform[p] = ready;
    if (ready) {
      accountIdByPlatform[p] = acc.id;
      const m = maturityOut(acc, eff, Date.now(), toApiPlatform(p));
      maturityByPlatform[p] = { limit: m.effective_daily_limit, plan: m.effective_daily_plan, stage: m.stage };
    }
  }
  const jobs: JobRow[] = [];
  const blocked: string[] = [];
  const warnings: string[] = [];
  const now = nowMs();
  const refDayKey = santiagoDayKeyMs(now);
  for (const platform of targetPlatforms) {
    const seo = seoForPlatform(clip, platform);
    const lastPosted = await db
      .prepare("SELECT updated_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' ORDER BY updated_at DESC LIMIT 1")
      .bind(tenant, platform, clipLang)
      .first<{ updated_at: number }>();
    const lastPostedAtMs = lastPosted?.updated_at ?? null;
    // 2026-12-09: total canal 6 (clips+sabías que), espaciado
    // combinado 90-120. Automático se programa a futuro; manual ahora.
    let candidate = now;
    if (opts.auto) {
      candidate = lastPostedAtMs !== null ? Math.max(now, lastPostedAtMs + randomPublishDelayMs()) : now;
      candidate = await anchorFirstJobOfDay(db, tenant, candidate, lastPostedAtMs, now, Math.random, "all");
      const pending = await db.prepare("SELECT MAX(next_run_at) AS max_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'scheduled' AND next_run_at IS NOT NULL").bind(tenant, platform, clipLang).first<{ max_at: number | null }>();
      if (pending?.max_at) candidate = Math.max(candidate, pending.max_at + MIN_PUBLISH_SPACING_MS);
      const lastCreatedAt = jobs.length > 0 ? jobs[jobs.length - 1]!.next_run_at : null;
      if (lastCreatedAt) candidate = Math.max(candidate, lastCreatedAt + 15 * 60 * 1000);
    }
    // --- Proyección rolling B3 (misma que clips) ---
    const proj = await projectRollingCandidate(db, tenant, platform, clipLang, candidate, sabiasQueRollingMaxFor(platform, eff), now, "all");
    if (proj.blocked) {
      blocked.push(`${platform}: ${proj.blocked}`);
      await log(`Sabías que #${sq.id} frenado en ${platform}: ${proj.blocked}. (proyectado: ${proj.posted} posted + ${proj.scheduled} programados)`);
      continue;
    }
    candidate = proj.candidate;
    const candDayKey = santiagoDayKeyMs(candidate);
    // --- Tope diario proyectado B3.6 ---
    const accountDailyLimit = maturityByPlatform[platform]?.limit ?? null;
    const accountDailyPlan = maturityByPlatform[platform]?.plan ?? null;
    const maxBase = platformMax(eff, toApiPlatform(platform));
    const max = accountDailyLimit !== null ? Math.min(accountDailyLimit, maxBase) : maxBase;
    const plan = effectiveDailyPlan(platform, settings, accountDailyLimit, accountDailyPlan);
    const dailyBlock = await projectedDailyBlock(db, tenant, platform, clipLang, candidate, now, max, plan, "all");
    if (dailyBlock) {
      blocked.push(`${platform}: ${dailyBlock}`);
      await log(`Sabías que #${sq.id} frenado en ${platform}: ${dailyBlock}.`);
      continue;
    }
    // --- Gate, evaluado en C' ---
    const publishedToday = await firstVisiblePosted<{ n: number }>(db,
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' AND deleted_at IS NULL AND posted_day = ?",
      [tenant, platform, clipLang, candDayKey]);
    const sqToday = await firstVisiblePosted<{ n: number }>(db,
      "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND sabias_que_id = ? AND platform = ? AND state = 'posted' AND deleted_at IS NULL AND posted_day = ?",
      [tenant, sq.id, platform, candDayKey]);
    const sqEver = await firstVisiblePosted<{ posted_day: string | null }>(db,
      "SELECT posted_day FROM jobs WHERE tenant_id = ? AND sabias_que_id = ? AND platform = ? AND state = 'posted' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1",
      [tenant, sq.id, platform]);
    const sqOther = await db
      .prepare("SELECT updated_at FROM jobs WHERE tenant_id = ? AND sabias_que_id = ? AND platform <> ? AND state IN ('posted','processing') ORDER BY updated_at DESC LIMIT 1")
      .bind(tenant, sq.id, platform)
      .first<{ updated_at: number }>();
    const accRow = accountRowByPlatform[platform];
    const mat = maturityByPlatform[platform];
    const gate = publishGate(platform, {
      clip,
      seoScore: seo.score,
      seoOverride: seo.override,
      // REGLA 2026-11-30 11:43: cola "sabías que" (umbrales
      // propios: sabias_que_min_seo / sabias_que_rolling_*).
      queue: "sabias_que" as const,
      publishedToday: publishedToday?.n ?? 0,
      lastPublishedAtMs: lastPostedAtMs,
      streamerAllowed: true,
      settings,
      accountDailyLimit,
      accountDailyPlan,
      warmupDailyLimit: mat && mat.stage !== "establecida" ? mat.plan : null,
      publishedLast24h: proj.projected,
      clipPublishedTodayOnPlatform: (sqToday?.n ?? 0) > 0,
      clipPublishedEverOnPlatform: sqEver !== null,
      clipLastPublishedOnPlatformDay: sqEver?.posted_day ?? null,
      clipLastPublishedOtherPlatformMs: sqOther?.updated_at ?? null,
      pausedUntilMs: accRow ? accountPausedUntilMs(settings, accRow.id) : null,
      isRestDay: accRow ? isRestDayEffective(`acc-${accRow.id}`, candidate, settings, accRow.id, platform) : false,
      nowMs: candidate,
      accountLanguage: accountLanguageByPlatform[platform],
      accountReady: accountReadyByPlatform[platform],
      // auto=true (el ciclo): el día libre SÍ frena, como en el
      // auto-enqueue de clips; manual (botón Encolar) no.
      manual: !opts.auto,
    });
    if (gate) {
      blocked.push(`${platform}: ${gate}`);
      await log(`Sabías que #${sq.id} frenado en ${platform}: ${gate}.`);
      continue;
    }
    // MEZCLA 3+3 (2026-12-11): espejo del de clips en automático.
    if (opts.auto) {
      const mix = await checkDailyMix(db, tenant, "sabias_que", platform, clipLang, candDayKey, now, eff);
      if (!mix.allowed && mix.reason) {
        blocked.push(`${platform}: ${mix.reason}`);
        await log(`Sabías que #${sq.id} frenado en ${platform}: ${mix.reason}.`);
        continue;
      }
    }
    const title = sq.seo_title || sq.tema;
    const caption = sq.seo_description || sq.seo_title || sq.tema;
    const blockedOut: string[] = [];
    const createdSqJobs = await enqueueSabiasQueJobs(db, sq, accountIdByPlatform, title, caption, sq.video_r2_key, [platform], candDayKey, blockedOut, opts.auto ? candidate : null);
    if (createdSqJobs.length > 0) noteMixJobCreated(db, tenant, platform, clipLang, candDayKey, "sabias_que");
    jobs.push(...createdSqJobs);
    for (const b of blockedOut) blocked.push(`${platform}: ${b}`);
  }
  const seen = new Set<number>();
  const uniqueJobs = jobs.filter((j) => (seen.has(j.id) ? false : (seen.add(j.id), true)));
  return { jobs: uniqueJobs, blocked, warnings };
}

/** Cierre del "sabías que" al publicar (0046): cuando el ÚLTIMO
 *  job pendiente de un sabías que pasa a posted (y no queda ningún
 *  job en scheduled/processing/failed/draft/awaiting_captcha), el
 *  estado pasa a publicado. Si una plataforma falló, queda en_cola
 *  hasta que el usuario la re-encole: un "sabías que" a medias no
 *  se marca publicado. Best-effort: nunca tumba el posted. */
export async function maybeMarkSabiasQuePublished(db: D1Database, sabiasQueId: number, tenant: Tenant): Promise<boolean> {
  try {
    const pending = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND sabias_que_id = ? AND kind = 'publish_sabias_que' AND state IN ('scheduled','processing','failed','draft','awaiting_captcha')")
      .bind(tenant, sabiasQueId)
      .first<{ n: number }>();
    if ((pending?.n ?? 0) > 0) return false;
    const posted = await db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND sabias_que_id = ? AND kind = 'publish_sabias_que' AND state = 'posted'")
      .bind(tenant, sabiasQueId)
      .first<{ n: number }>();
    if ((posted?.n ?? 0) === 0) return false;
    const sq = await getSabiasQue(db, sabiasQueId, tenant);
    if (!sq || sq.estado === "publicado") return false;
    if (sq.estado !== "en_cola") return false;
    await setSabiasQueEstado(db, sabiasQueId, tenant, "publicado");
    await logWorkerEvent(db, "sabias_que", `Sabías que #${sabiasQueId} publicado en todas sus plataformas.`, tenant).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Barrido reparador de jobs huérfanos (2026-12-12). Un job
// publish/publish_sabias_que en draft/scheduled cuya cuenta es
// NULL, ya no existe, o es de otra familia de plataforma u otro
// idioma nunca puede publicar: el ciclo lo intentaba, rebotaba
// «sin cuenta» y el hueco del día se perdía en silencio (los
// huérfanos nacían del fallback cuenta 0 del enqueue, ya cerrado
// arriba, y de cuentas borradas/revinculadas). Este barrido corre
// en cada ciclo del Worker (cada tenant en su Worker; run-once
// corre ambos) y re-resuelve la cuenta por tenant+familia+idioma:
//
//   - Cuenta lista (verificada + credencial): el job se repara
//     (api_account_id nuevo, key de idempotencia recalculada con
//     la cuenta real y el día de publicación) y se reprograma
//     escalonado 15 min por plataforma+idioma dentro del ciclo.
//   - Hermano vivo (scheduled/processing/posted) del mismo
//     contenido+plataforma, o job ya existente con la key real:
//     el huérfano es un duplicado y se descarta (failed terminal,
//     retryable=0, motivo en last_error). Nunca dos vivos.
//   - Sin cuenta verificada: queda en draft con last_error
//     PRECISO (qué falta: vincular o verificar) y SIN bucle: si
//     el motivo ya es ese, no se reescribe nada; cuando la cuenta
//     aparezca, el siguiente barrido lo repara solo.
//
// Acotado: máximo ORPHAN_REPAIR_MAX_PER_CYCLE jobs por ciclo y
// tenant, los más viejos primero. No toca processing/posted/
// failed ni attempts (no es un fallo del contenido). Nunca lanza.
// ---------------------------------------------------------------------------

/** Tope de huérfanos procesados por ciclo y tenant. */
export const ORPHAN_REPAIR_MAX_PER_CYCLE = 10;
/** Escalonado entre reparados de la misma plataforma+idioma. */
export const ORPHAN_REPAIR_STAGGER_MS = 15 * 60 * 1000;

/** Familia de cuenta API de una plataforma de panel (la fila Meta
 *  sirve a Instagram y Facebook; misma resolución que el enqueue). */
export function accountFamilyForPlatform(platform: string): string {
  if (platform === "youtube_shorts") return "youtube";
  if (platform === "tiktok") return "tiktok";
  return "meta";
}

export interface OrphanRepairResult {
  scanned: number;
  repaired: number;
  discarded: number;
  blocked: number;
}

export async function repairOrphanPublishJobs(
  db: D1Database,
  tenant: Tenant,
  now: number,
): Promise<OrphanRepairResult> {
  const result: OrphanRepairResult = { scanned: 0, repaired: 0, discarded: 0, blocked: 0 };
  let orphans: JobRow[] = [];
  try {
    const res = await db
      .prepare(
        "SELECT jobs.* FROM jobs LEFT JOIN api_accounts " +
          "ON api_accounts.id = jobs.api_account_id AND api_accounts.tenant_id = jobs.tenant_id " +
          "WHERE jobs.tenant_id = ? AND jobs.kind IN ('publish','publish_sabias_que') " +
          "AND jobs.state IN ('draft','scheduled') " +
          "AND jobs.platform IN ('youtube_shorts','tiktok','instagram_reels','facebook_reels') " +
          "AND (jobs.api_account_id IS NULL OR api_accounts.id IS NULL " +
          "OR api_accounts.platform <> CASE jobs.platform " +
          "WHEN 'youtube_shorts' THEN 'youtube' WHEN 'tiktok' THEN 'tiktok' ELSE 'meta' END " +
          "OR api_accounts.language <> jobs.language) " +
          "ORDER BY jobs.updated_at ASC, jobs.id ASC LIMIT ?",
      )
      .bind(tenant, ORPHAN_REPAIR_MAX_PER_CYCLE)
      .all<JobRow>();
    orphans = res.results ?? [];
  } catch (e) {
    await logWorkerEvent(db, "reparacion_huerfanos",
      `Barrido reparador de huérfanos no pudo leer la cola de ${tenant}: ${e instanceof Error ? e.message : String(e)}.`,
      tenant).catch(() => undefined);
    return result;
  }
  result.scanned = orphans.length;
  const staggerByChannel = new Map<string, number>();
  for (const job of orphans) {
    try {
      const platform = job.platform as PanelPlatform;
      const language = job.language === "en" ? "en" : "es";
      const family = accountFamilyForPlatform(platform);
      const contentId = job.kind === "publish_sabias_que" ? (job.sabias_que_id ?? null) : job.clip_id;
      const contentCol = job.kind === "publish_sabias_que" ? "sabias_que_id" : "clip_id";
      const label = job.kind === "publish_sabias_que" ? `sabías que #${contentId}` : `clip #${contentId}`;

      const discard = async (reason: string): Promise<void> => {
        const changed = await db
          .prepare(
            "UPDATE jobs SET state = 'failed', retryable = 0, next_run_at = NULL, last_error = ?, " +
              "run_token = NULL, slot_day = NULL, updated_at = ? " +
              "WHERE id = ? AND tenant_id = ? AND state IN ('draft','scheduled')",
          )
          .bind(reason, now, job.id, tenant)
          .run();
        if ((changed.meta.changes ?? 0) > 0) {
          result.discarded++;
          await logWorkerEvent(db, "reparacion_huerfanos",
            `Job huérfano #${job.id} (${label}, ${platform} ${language}) descartado: ${reason}`,
            tenant).catch(() => undefined);
        }
      };

      if (!contentId) {
        // Sin contenido (clip_id y sabias_que_id nulos para su kind,
        // jobs 333/340 del 12-dic): no hay nada que reparar ni que
        // publicar; saltarlo lo dejaba huérfano para siempre y el
        // watchdog lo reportaba cada vez. Descarte terminal con motivo.
        await discard(
          `job sin contenido (${job.kind} con clip_id=${job.clip_id ?? "NULL"} y ` +
            `sabias_que_id=${job.sabias_que_id ?? "NULL"} en ${platform}): no hay vídeo que publicar.`,
        );
        continue;
      }
      // Hermano vivo del mismo contenido+plataforma: el huérfano
      // sobra (publicarlo duplicaría el vídeo en esa red).
      const sibling = await db
        .prepare(
          `SELECT id, state FROM jobs WHERE tenant_id = ? AND kind = ? AND ${contentCol} = ? ` +
            "AND platform = ? AND id <> ? AND state IN ('scheduled','processing','posted') " +
            "ORDER BY id ASC LIMIT 1",
        )
        .bind(tenant, job.kind, contentId, platform, job.id)
        .first<{ id: number; state: string }>();
      if (sibling) {
        await discard(
          `hermano vivo job #${sibling.id} (${sibling.state}) del mismo contenido en ${platform}; ` +
            `el huérfano (api_account_id=${job.api_account_id ?? "NULL"}) no se publica dos veces.`,
        );
        continue;
      }

      const acc = await getApiAccountByPlatform(db, tenant, family, language);
      const ready = !!acc && acc.verify_ok === 1 && !!(acc.credential_enc || acc.credential);
      if (!acc || !ready) {
        // Sin cuenta verificada: draft + motivo preciso, sin
        // reescribir si ya dice exactamente eso (sin bucle de
        // escrituras cada ciclo; el barrido lo repara solo en
        // cuanto la cuenta esté lista).
        const reason = !acc
          ? `sin cuenta ${family} en ${language} para ${tenant}: job huérfano en ${platform} ` +
            `(api_account_id=${job.api_account_id ?? "NULL"}) no reparable hasta vincular una cuenta verificada`
          : `cuenta ${family} en ${language} sin verificar o sin credencial ` +
            `(verify_ok=${acc.verify_ok ?? "NULL"}, credencial=${acc.credential_enc || acc.credential ? "sí" : "no"}): ` +
            `job huérfano en ${platform} (api_account_id=${job.api_account_id ?? "NULL"}) no reparable hasta verificarla`;
        result.blocked++;
        if (job.state !== "draft" || job.last_error !== reason) {
          await db
            .prepare(
              "UPDATE jobs SET state = 'draft', retryable = 0, next_run_at = NULL, last_error = ?, " +
                "run_token = NULL, slot_day = NULL, updated_at = ? " +
                "WHERE id = ? AND tenant_id = ? AND state IN ('draft','scheduled')",
            )
            .bind(reason, now, job.id, tenant)
            .run();
        }
        continue;
      }

      // Cuenta lista: reprograma escalonado y recalcula la key con
      // la cuenta real (la vieja era de cuenta 0/otra cuenta: si
      // se conservara, un enqueue futuro con la cuenta buena
      // crearía un duplicado con otra key).
      const channel = `${platform}|${language}`;
      const idx = staggerByChannel.get(channel) ?? 0;
      const base = job.next_run_at && job.next_run_at > now ? job.next_run_at : now;
      const nextRunAt = base + idx * ORPHAN_REPAIR_STAGGER_MS;
      const dayKey = santiagoDayKeyMs(nextRunAt);
      const key = job.kind === "publish_sabias_que"
        ? await sabiasQueIdempotencyKey(contentId, platform, acc.id, dayKey)
        : await idempotencyKey(contentId, platform, acc.id, dayKey);
      const keyOwner = await db
        .prepare("SELECT id, state FROM jobs WHERE tenant_id = ? AND idempotency_key = ? AND id <> ? LIMIT 1")
        .bind(tenant, key, job.id)
        .first<{ id: number; state: string }>();
      if (keyOwner) {
        await discard(
          `ya existe el job #${keyOwner.id} (${keyOwner.state}) con la key real de ${platform} ` +
            `cuenta #${acc.id} día ${dayKey}; el huérfano es un duplicado.`,
        );
        continue;
      }
      const changed = await db
        .prepare(
          "UPDATE jobs SET state = 'scheduled', api_account_id = ?, idempotency_key = ?, retryable = 1, " +
            "last_error = NULL, next_run_at = ?, run_token = NULL, slot_day = NULL, updated_at = ? " +
            "WHERE id = ? AND tenant_id = ? AND state IN ('draft','scheduled')",
        )
        .bind(acc.id, key, nextRunAt, now, job.id, tenant)
        .run();
      if ((changed.meta.changes ?? 0) > 0) {
        staggerByChannel.set(channel, idx + 1);
        result.repaired++;
        await logWorkerEvent(db, "reparacion_huerfanos",
          `Job huérfano #${job.id} (${label}, ${platform} ${language}) reparado: cuenta ${family} #${acc.id} ` +
            `re-resuelta por tenant+familia+idioma y reprogramado escalonado.`,
          tenant).catch(() => undefined);
      }
    } catch {
      // Un huérfano que falla no tumba el barrido ni el ciclo: el
      // siguiente ciclo lo reintenta (sigue draft/scheduled).
      result.blocked++;
    }
  }
  return result;
}
