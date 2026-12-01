// Topes de publicación (single-source, 2026-11-30 noche).
//
// El ternario del tope de YouTube (`platform === "youtube_shorts"
// ? (eff.rolling_24h_max_youtube ?? eff.rolling_24h_max)
// : eff.rolling_24h_max`) estaba copiado en 4 sitios (gate.ts ×2,
// daily-plan.ts ×1, jobs.ts ×1): un cambio de tope en uno solo
// dejaba los demás mintiendo. Estas dos funciones son la única
// copia. Viven aquí y no en jobs.ts porque gate.ts las necesita y
// jobs.ts importa de gate.ts (importarlas desde jobs.ts sería un
// ciclo); counters.ts y daily-plan.ts también las importan de aquí.
//
// REGLA 2026-11-30 11:43: cada cola tiene su propio tope rolling
// (clips: rolling_24h_max[_youtube]; "sabías que":
// sabias_que_rolling_24h_max[_youtube]). CUOTAS 2026-11-30 13:18:
// 3–5 por plataforma/cuenta en 24 h (YouTube 5 por defecto).
import type { EffectiveSettings } from "./settings";
import type { ApiAccountRow, PanelPlatform } from "./db";

/** Tope rolling 24 h vigente para una plataforma (mismo cálculo
 *  que el gate: YouTube usa su propio tope). */
export function rollingMaxFor(platform: PanelPlatform, eff: EffectiveSettings): number {
  return platform === "youtube_shorts"
    ? (eff.rolling_24h_max_youtube ?? eff.rolling_24h_max)
    : eff.rolling_24h_max;
}

/** Tope rolling 24 h PROPIO de la cola "sabías que" (REGLA
 *  2026-11-30 11:43): mismos valores por defecto que clips
 *  (3 / 5 YouTube) pero llaves separadas
 *  (sabias_que_rolling_24h_max[_youtube]). */
export function sabiasQueRollingMaxFor(platform: PanelPlatform, eff: EffectiveSettings): number {
  return platform === "youtube_shorts"
    ? (eff.sabias_que_rolling_24h_max_youtube ?? eff.sabias_que_rolling_24h_max)
    : eff.sabias_que_rolling_24h_max;
}

// Madurez y topes por cuenta (extraído de db.ts 2026-11-30
// noche, sin cambiar comportamiento): plan/máx diarios por
// plataforma según la etapa de calentamiento, y el estado de
// madurez de cada cuenta. db.ts re-exporta estos nombres.

// ---------------------------------------------------------------------------
// REGLAS DE PUBLICACIÓN 2026-11-19 (reemplazan las del 2026-11-18).
// Calentamiento: una cuenta es NUEVA si tiene menos de 14 días
// desde su primera publicación O menos de 20 publicaciones.
// Etapas: semana 1 (0-6 días) y semana 2 (7-13 días):
// min(new_account_daily, plan, max) por día; semana 3 (≥14 días
// pero <20 publicaciones): ritmo normal de la tabla, sin acceso
// al máximo duro; establecida (≥14 días Y ≥20 publicaciones, sin
// strikes): plan normal y acceso al máximo duro solo si se cumple
// la regla 6 (ver daily-plan.ts: >30 días sin restricción + cola
// viral alta). Si hay sanción (strikes > 0), vuelve a NUEVA (tope
// de semana 1/2) hasta que los strikes se pongan a 0 y se vuelva
// a cumplir el criterio.
// El recálculo corre como mucho UNA vez al día por cuenta
// (maturity_checked_day, día America/Santiago); la publicación
// solo usa el estado guardado, nunca un cálculo en caliente.
// La madurez vieja (30 días + 10 publicaciones) queda
// reemplazada por esta. Las franjas horarias 2026-11-19 quedaron
// REVOCADAS por la regla del usuario 2026-11-26 (aleatorio
// 1:30–3 h, SPEC quitar-franjas v2): ya no hay franjas.
// ---------------------------------------------------------------------------
export const MATURITY_MIN_DAYS = 14;

export const MATURITY_MIN_PUBLISHED = 20;

export const WARMUP_MIN_DAYS = 14;

export const WARMUP_MIN_PUBLISHED = 20;

export type AccountMaturity = "nueva" | "establecida";

/** Etapa de calentamiento (2026-11-19). */
export type WarmupStage = "semana1" | "semana2" | "semana3" | "establecida";

export interface MaturityInput {
  first_published_at: number | null;
  published_count: number;
  strikes: number;
}

export interface MaturityInfo extends MaturityInput {
  status: AccountMaturity;
  stage: WarmupStage;
  days_since_first_published: number | null;
  /** Días que faltan para salir de semana 1/2 (0 si ya pasó). */
  warmup_remaining_days: number;
  /** Publicaciones que faltan para las 20 (0 si ya las tiene). */
  warmup_remaining_pubs: number;
  effective_daily_limit: number;
  effective_daily_plan: number;
  effective_daily_max: number;
}

/** Plan (ritmo normal) y techo (máximo duro) por plataforma,
 *  desde los settings efectivos (por plataforma; resto_* legacy
 *  ya está resuelto dentro de effectiveSettings). */
export function platformPlan(eff: EffectiveSettings, platform: string): number {
  switch (platform) {
    case "youtube": return eff.youtube_plan;
    case "tiktok": return eff.tiktok_plan;
    case "instagram": return eff.instagram_plan;
    case "facebook": return eff.facebook_plan;
    default: return eff.resto_plan;
  }
}

export function platformMax(eff: EffectiveSettings, platform: string): number {
  switch (platform) {
    case "youtube": return eff.youtube_max;
    case "tiktok": return eff.tiktok_max;
    case "instagram": return eff.instagram_max;
    case "facebook": return eff.facebook_max;
    default: return eff.resto_max;
  }
}

/** Espaciamiento mínimo (horas) entre dos subidas de la misma
 *  cuenta: 4 h en YouTube, 3 h en el resto. */
export function spacingHoursFor(eff: EffectiveSettings, platform: string): number {
  return platform === "youtube" ? eff.youtube_spacing_hours : eff.spacing_hours;
}

/** Días activos por semana de una plataforma (TikTok 5, resto 4). */
export function daysPerWeekFor(eff: EffectiveSettings, platform: string): number {
  switch (platform) {
    case "tiktok": return eff.tiktok_days_per_week;
    case "instagram": return eff.instagram_days_per_week;
    case "youtube": return eff.youtube_days_per_week;
    case "facebook": return eff.facebook_days_per_week;
    default: return 4;
  }
}

/** Tope de hashtags por plataforma (Instagram 5, resto 5). */
export function hashtagMaxFor(eff: EffectiveSettings, platform: string): number {
  return platform === "instagram" ? eff.hashtag_max_instagram : eff.hashtag_max;
}

/** Recorta una lista de hashtags al tope de la plataforma
 *  (regla 5: máx 5 en Instagram, 3-5 en el resto). */
export function capHashtags(tags: string[], platform: string, eff: EffectiveSettings): string[] {
  const clean = tags.map((t) => t.trim()).filter(Boolean);
  return [...new Set(clean)].slice(0, hashtagMaxFor(eff, platform));
}

/** Etapa de calentamiento a partir de días/publicaciones/strikes.
 *  Sin primera publicación (days null) es semana 1. Con strikes
 *  > 0 la cuenta vuelve al tope de semana 1/2 (etapa semana 1/2 según
 *  antigüedad, nunca semana 3 ni establecida) hasta que los
 *  strikes se pongan a 0: subir de nivel exige no tener avisos
 *  ni restricciones (regla 3). */
export function warmupStage(days: number | null, publishedCount: number, strikes: number): WarmupStage {
  if (strikes > 0) return days !== null && days >= 7 ? "semana2" : "semana1";
  if (days === null || days < 7) return "semana1";
  if (days < 14) return "semana2";
  if (publishedCount >= WARMUP_MIN_PUBLISHED) return "establecida";
  return "semana3";
}

/** Estado que le toca a una cuenta con estos datos, sin tocar D1.
 *  El tope vigente sale de los settings efectivos (plan/máx POR
 *  PLATAFORMA) y de la etapa de calentamiento: semana 1/2 =
 *  min(new_account_daily, plan, max); semana 3 = plan normal sin
 *  acceso al máx; establecida = plan y máx normales. Con strikes
 *  > 0 nunca es establecida. */
export function computeMaturity(
  input: MaturityInput,
  platform: string,
  eff: EffectiveSettings,
  nowMs = Date.now(),
): MaturityInfo {
  const days = input.first_published_at
    ? Math.floor((nowMs - input.first_published_at) / 86_400_000)
    : null;
  const stage = warmupStage(days, input.published_count, input.strikes);
  const established = stage === "establecida";
  const plan = platformPlan(eff, platform);
  const max = platformMax(eff, platform);
  // Tope de cuenta en CALENTAMIENTO (2026-11-19): semana 1 y 2,
  // min(new_account_daily, plan, max) en TODAS las plataformas;
  // semana 3, el plan normal (pero sin acceso al máximo duro: el
  // límite ES el plan).
  const newDaily = platform === "youtube" ? eff.new_account_daily_youtube : eff.new_account_daily;
  const warmupPlan = stage === "semana1" || stage === "semana2"
    ? Math.min(newDaily, plan, max)
    : plan;
  const limit = established ? max : warmupPlan;
  return {
    ...input,
    status: established ? "establecida" : "nueva",
    stage,
    days_since_first_published: days,
    warmup_remaining_days: days === null ? WARMUP_MIN_DAYS : Math.max(0, WARMUP_MIN_DAYS - days),
    warmup_remaining_pubs: Math.max(0, WARMUP_MIN_PUBLISHED - input.published_count),
    effective_daily_limit: limit,
    effective_daily_plan: warmupPlan,
    effective_daily_max: max,
  };
}

/** Info de madurez de una cuenta (para GET /api/accounts y Ajustes):
 *  estado GUARDADO (el que aplica el gate) + datos para mostrar.
 *  La ETAPA (semana1/2/3/establecida) se calcula con los datos
 *  actuales: es informativa y siempre coherente con los topes
 *  del estado guardado (si el cálculo difiere, se verá al
 *  recálculo diario, no antes). */
export function maturityOut(row: ApiAccountRow, eff: EffectiveSettings, nowMs = Date.now(), platformOverride?: string): MaturityInfo & { stored_status: AccountMaturity } {
  // SPEC piso-3-por-dia v2 §4: la fila de Meta ('meta') sirve a
  // Instagram y a Facebook; su plan/máx se resuelven con la
  // plataforma de panel que se evalúa (platformOverride), no con
  // 'meta' (platformPlan no conoce 'meta' y cae en resto_plan=2).
  // Sin override, igual que antes. Solo afecta a plan/max: la
  // etapa no cambia y newDaily tampoco (meta→instagram/facebook
  // usan el mismo new_account_daily).
  const effPlatform = platformOverride ?? row.platform;
  const info = computeMaturity(
    { first_published_at: row.first_published_at, published_count: row.published_count ?? 0, strikes: row.strikes ?? 0 },
    effPlatform, eff, nowMs,
  );
  const stored = row.maturity === "establecida" ? "establecida" : "nueva";
  // El tope vigente es el del estado GUARDADO (el que aplica el
  // gate hasta el próximo recálculo diario): establecida guardada
  // = plan y máx; nueva guardada = tope de calentamiento según su
  // etapa (semana 1/2: min(new_account_daily, plan, max); semana
  // 3: plan sin máx).
  const plan = platformPlan(eff, effPlatform);
  const max = platformMax(eff, effPlatform);
  const newDaily = row.platform === "youtube" ? eff.new_account_daily_youtube : eff.new_account_daily;
  const warmupPlan = info.stage === "semana1" || info.stage === "semana2"
    ? Math.min(newDaily, plan, max)
    : plan;
  const limit = stored === "establecida" ? max : warmupPlan;
  return { ...info, status: stored, stored_status: stored, effective_daily_limit: limit, effective_daily_plan: stored === "establecida" ? plan : warmupPlan, effective_daily_max: max };
}
