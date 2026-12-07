// Ajustes del panel (extraído de db.ts 2026-11-30 noche, sin
// cambiar comportamiento): defaults, mezcla+validación de los
// ajustes efectivos, validación del PUT /api/settings y el
// acceso D1 a la fila de settings. db.ts re-exporta estos
// nombres para los importadores existentes.


import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";

/** Instante actual (ms epoch). db.ts lo definía en el módulo;
 *  aquí vive local para saveSettings. */
const nowMs = () => Date.now();

export function isGtaViGame(game: unknown): boolean {
  if (typeof game !== "string") return false;
  const n = game.toLowerCase().replace(/[^a-z0-9]/g, "");
  return n === "gta6" || n === "gtavi" || n === "grandtheftautovi" || n === "grandtheftauto6";
}

export const GTA_VI_GAME = "GTA VI";
export const FORTNITE_INFINITE_GAME = "Fortnite Infinite";
export const SUPPORTED_GAMES = [GTA_VI_GAME, FORTNITE_INFINITE_GAME] as const;

/** Juego canónico soportado (2026-12-07: GTA VI + Fortnite Infinite
 * en las mismas cuentas) o null. La categoría Twitch/Kick de
 * Fortnite Infinite es "Fortnite". */
export function supportedGame(game: unknown): string | null {
  if (isGtaViGame(game)) return GTA_VI_GAME;
  if (typeof game !== "string") return null;
  const n = game.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (n === "fortnite" || n === "fortniteinfinite" || n === "fortnitebattleroyale") return FORTNITE_INFINITE_GAME;
  return null;
}
export function isSupportedGame(game: unknown): boolean { return supportedGame(game) !== null; }

// ---------------------------------------------------------------------------
// CONFIGURACIÓN del panel (pestaña Ajustes, 2026-11-18): todo lo que el
// usuario cambia solo, sin código, se guarda en la tabla settings (D1,
// por tenant) y el Worker lo APLICA. Antes los campos de Ajustes se
// guardaban pero el Worker usaba valores fijos; desde aquí los valores
// efectivos salen de aquí, con estos defaults (las reglas del usuario).
// ---------------------------------------------------------------------------
export const DEFAULT_PANEL_SETTINGS = {
  // Layout de los clips: "rdjavi" (GTA 6 / Vice City, webcam centrada
  // arriba, fondo desenfocado morado/magenta, gameplay abajo, neón
  // rosa-violeta-naranja) o "plain" (split vertical simple: juego
  // arriba, cámara abajo). Alias legacy aceptado: "split" = "plain".
  layout: "rdjavi",
  // Subtítulos: "ref" (simple RDJavi: una línea blanca con contorno
  // negro, sin karaoke, sin fondo) es el default desde 2026-11-18.
  // Alias legacy aceptado: "simple" = "ref". "karaoke" es el otro
  // estilo de Ajustes; "tiktok"/"highlight" siguen valiendo.
  subtitle_style: "ref",
  subtitles_enabled: true,
  // Preview en el Editor (2026-11-18, v3.1): por defecto NO se
  // exige ver el preview para publicar (false). Si el usuario
  // activa "Exigir ver el preview antes de publicar" en Ajustes,
  // el gate vuelve a frenar con "falta ver el preview en el
  // Editor". El preview sigue disponible como casilla en el
  // Editor, pero sin bloquear.
  require_preview: false,
  // Auto-publicación de tops medidos (2026-11-19): por defecto
  // ENCENDIDA (true) por decisión del usuario 2026-11-30 noche.
  // El ciclo del Worker encola solos los primeros clips de la
  // Cola (ordenada con el boost por tops medidos) que no tengan
  // job publish vigente, pasando EXACTAMENTE el mismo publishGate
  // que el botón Publicar (topes, espaciamiento, SEO,
  // preview...). Se apaga en Ajustes (auto_publish_top: false):
  // apagada, el Worker nunca publica por su cuenta: solo ejecuta
  // los jobs que el usuario encoló.
  auto_publish_top: true,
  // Auto-publicación de "SABÍAS QUE" (0046, 2026-11-30; orden del
  // usuario 2026-11-30 13:02: los "sabías que" se publican SOLOS
  // cuando están listos y verificados). Por defecto ENCENDIDA
  // (true) cuando el módulo se activa: el ciclo del Worker encola
  // solos los "sabías que" en estado `listo` con verificación
  // plano por plano aprobada, pasando exactamente el mismo gate
  // que el botón Encolar (topes propios de la cola, espaciamiento,
  // SEO, viralidad...). Se apaga en Ajustes
  // (sabias_que_auto_publish: false) o por API. Sin verificación
  // aprobada NO se encola nunca, aunque el ajuste esté encendido.
  sabias_que_auto_publish: true,
  // Descubridor "SABÍAS QUE" (0046): búsqueda continua de temas
  // (cada 3 h por defecto). Por defecto ENCENDIDO desde
  // 2026-12-06 (búsqueda pública de YouTube, sin clave; antes
  // apagado y sin YOUTUBE_API_KEY la cola quedó en cero). NUNCA
  // auto-encola ni auto-publica: solo mete candidatos en
  // borrador. last_run es la marca del throttle (la escribe el
  // cron, no el usuario).
  sabias_que_discovery_enabled: true,
  sabias_que_discovery_interval_h: 3,
  sabias_que_discovery_last_run: null as number | null,
  // Duración de los clips: sin mínimo ni rango prohibido (regla
  // 40-60 / 25-35 eliminada por el usuario el 2026-11-21, para
  // siempre, en todo el canal). Solo queda el tope de 60 s.
  min_duration_s: 1,
  max_duration_s: 60,
  // Umbrales duros: viralidad y SEO mínimos para publicar.
  // Fuente única 45/80 (orden del usuario 2026-11-19): los
  // mismos que config.yaml scoring del cerebro y que la fila
  // viva de settings (min_virality 45, min_seo 80). Estos
  // defaults solo valen si no hay fila de settings.
  min_virality: 45,
  min_seo: 80,
  // Cola "SABÍAS QUE" (0046, REGLA 2026-11-30 11:43): los "sabías
  // que" NO compiten con los clips: tienen sus PROPIOS umbrales
  // (viralidad/SEO) y topes rolling, con los mismos valores por
  // defecto (45/80, 5/5) pero llaves separadas: subir el mínimo
  // de clips no toca a los "sabías que" ni viceversa. Los topes
  // diarios por plataforma (youtube_plan, tiktok_plan, ...) son
  // valores de plataforma/cuenta y se comparten como NÚMERO, pero
  // los conteos son independientes por kind (ver jobs.ts/gate.ts).
  // CUOTAS 2026-11-30 13:18 (orden del usuario, reemplaza el
  // rolling 3 y el tope combinado 6/día): cada plataforma/cuenta
  // sube ENTRE 3 Y 5 vídeos diarios en 24 h; el piso sigue en 3
  // (DAILY_FLOOR_PER_PLATFORM) y el techo rolling es 5 en TODAS
  // las plataformas, YouTube incluido (antes 6, decisión
  // 2026-11-23, reemplazada por esta orden).
  sabias_que_min_virality: 45,
  sabias_que_min_seo: 80,
  sabias_que_rolling_24h_max: 5,
  sabias_que_rolling_24h_max_youtube: 5,
  // Topes diarios por plataforma (techo; el plan nunca supera el
  // techo). CUOTAS 2026-11-30 13:18 (orden del usuario): 3–5 por
  // plataforma/cuenta en 24 h. TikTok/Instagram/Facebook 3→5,
  // YouTube 6→5 (la decisión 2026-11-23 de YouTube a 6 queda
  // reemplazada: el rango 3–5 es parejo en todas las plataformas).
  // Los topes viven POR PLATAFORMA (tiktok_plan/tiktok_max, ...);
  // resto_plan/resto_max son LEGACY y solo alimentan a las 3
  // (TikTok/Instagram/Facebook) cuando no hay valor por plataforma
  // (ver effectiveSettings). Los alias daily_limit_* se derivan
  // del máx por plataforma (y viceversa si solo viene el legacy).
  youtube_plan: 5,
  youtube_max: 5,
  // Orden usuario 2026-11-21 20:52: mínimo 3 vídeos POR PLATAFORMA
  // al día (kaez y sebastián, en las 3 franjas). tiktok_plan 2→3.
  tiktok_plan: 5,
  tiktok_max: 5,
  instagram_plan: 5,
  instagram_max: 5,
  facebook_plan: 5,
  facebook_max: 5,
  resto_plan: 3,
  resto_max: 5,
  daily_limit_youtube_shorts: 5,
  daily_limit_tiktok: 5,
  daily_limit_instagram: 5,
  daily_limit_facebook: 5,
  // Cuentas nuevas (calentamiento 2026-11-19): 3 publicaciones/día
  // en TikTok/Instagram/Facebook hasta ser "establecida" (ver
  // computeMaturity: >=14 días Y >=20 publicaciones, sin strikes).
  // Orden usuario 2026-11-21 20:52: mínimo 3 POR PLATAFORMA al día
  // (new_account_daily 1→3). YouTube usa new_account_daily_youtube.
  // Orden usuario 2026-11-21 21:09: YouTube a 6 (plan/máx 6 y
  // new_account_daily_youtube 1→6); CUOTAS 2026-11-30 13:18: 6→5.
  new_account_daily: 3,
  new_account_daily_youtube: 5,
  // TikTok vía Zernio: tope diario de publicaciones y borradores
  // pendientes que Zernio admite antes de frenar con draft.
  tiktok_zernio_daily: 15,
  tiktok_zernio_pending_drafts: 5,
  // Engagement SOLO por Zernio (2026-11-23, v5.3.0): apagado por
  // defecto. Sin follow (Zernio no lo expone para IG/FB/YT/TikTok),
  // sin TikTok hacia afuera (Like post devuelve 400) y sin
  // descubrir posts de terceros. Topes POR plataforma+idioma+día.
  engagement_enabled: false,
  engagement_reply_daily_max: 10,
  engagement_like_daily_max: 10,
  engagement_outward_like_daily_max: 5,
  engagement_outward_comment_daily_max: 1,
  // Espaciamiento mínimo entre dos subidas en la misma cuenta:
  // 3 h en general, 2 h en YouTube (decisión del usuario
  // 2026-11-23: antes 4 h, pero con 4 h solo cabían 4 huecos al
  // día y YouTube era 6/día; con 2 h caben los 5 de la cuota
  // 2026-11-30 13:18). Mínimo absoluto: nunca 2 vídeos al mismo
  // minuto (5 min).
  // INERTES desde 2026-11-26 (SPEC quitar-franjas v2): la regla
  // vigente es aleatorio 90–180 min (MIN/MAX_PUBLISH_SPACING_*),
  // no estos valores. Se conservan en settings por compatibilidad
  // (la D1 y el panel los guardan); el gate ya no los lee.
  spacing_hours: 3,
  youtube_spacing_hours: 2,
  min_spacing_minutes: 5,
  // Mismo clip en distintas plataformas: mínimo 15 min entre una
  // y otra (ideal 12-24 h; el plan diario lo separa en franjas).
  cross_platform_spacing_minutes: 15,
  // Nunca más de 5 publicaciones por cuenta en 24 h móviles
  // (ventana rolling, no día calendario). Techo duro: lo aplica
  // el gate incluso a la publicación manual. CUOTAS 2026-11-30
  // 13:18 (orden del usuario): 3–5 por plataforma/cuenta en 24 h;
  // YouTube ya no tiene techo propio (antes 6, decisión
  // 2026-11-23, reemplazada).
  rolling_24h_max: 5,
  rolling_24h_max_youtube: 5,
  // Días activos por semana (regla vigente 2026-11-30/12-04:
  // 3–5/día por plataforma, todos los días = 7; con 7 no hay
  // día libre, ver isRestDayEffective).
  tiktok_days_per_week: 7,
  instagram_days_per_week: 7,
  youtube_days_per_week: 7,
  facebook_days_per_week: 7,
  // Hashtags: máx 5 en Instagram, 3-5 en el resto (techo 5).
  hashtag_max_instagram: 5,
  hashtag_max: 5,
  // Hype por ráfaga: medir el hype por velocidad del chat
  // (mensajes por 10 s/minuto y su pico contra el baseline), no
  // solo por el total de comentarios. Lo consume el cerebro al
  // detectar picos; el Worker solo lo guarda y lo expone.
  hype_burst: true,
  // Categoría: este panel es SOLO GTA VI (decisión 2026-11-18).
  game: GTA_VI_GAME,
  // Miniatura por defecto: "gta6" (neón GTA 6), "gameplay" o "webcam".
  thumbnail_style: "gta6",
  // Prioridad de campaña en el plan diario (2026-11-23, orden del
  // usuario 18:37): % de los slots de CADA cuenta que los clips de
  // streamers con campaña activa >= $1/1k NETO ocupan PRIMERO, antes
  // que el resto de la Cola. 60% propuesto: con 3 slots/día, 2 van
  // primero a campaña y 1 queda siempre para el resto (no se deja a
  // cero a los demás, para no matar el crecimiento). Los clips de
  // campaña que no caben en la reserva compiten después en orden
  // normal de Cola. 0 = sin prioridad; 100 = campaña primero en
  // todos los slots. Vive en settings (POR TENANT, se cambia en
  // Ajustes sin tocar código) y NUNCA cambia topes, espaciamiento
  // ni los umbrales 45/80: solo el ORDEN dentro de la capacidad.
  campaign_priority_share_pct: 60,
  // Marca de agua (2026-11-18): logo semitransparente quemado en el
  // render. Apagada por defecto; se enciende en Ajustes eligiendo un
  // logo subido. Defaults de la prueba del p7775: centrada, ~320 px
  // de diámetro, 20% de opacidad. watermark_logo_id es el id de la
  // fila en watermark_logos (por tenant): NUNCA se copia con la
  // configuración base (ver BASE_SETTINGS_KEYS), porque apunta a
  // logos de otro tenant.
  watermark_enabled: false,
  watermark_logo_id: null,
  watermark_opacity: 20,
  watermark_size_px: 320,
  watermark_position: "center",
} as const;

export type EffectiveSettings = typeof DEFAULT_PANEL_SETTINGS;

function clampInt(v: unknown, def: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return def;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** Mezcla los ajustes guardados con los defaults y los valida: lo que
 *  el usuario no tocó (o puso mal) vuelve al default. Las claves que
 *  este helper no conoce (telegram_*, publish_window_*, ...) se
 *  conservan tal cual. Aliases: layout "split" = "plain",
 *  subtitle_style "simple" = "ref"; los topes legacy daily_limit_*
 *  se derivan de youtube_max/resto_max (y viceversa). */
export function effectiveSettings(raw: Record<string, unknown>): EffectiveSettings {
  const min_d = clampInt(raw.min_duration_s, 1, 1, 300);
  let max_d = clampInt(raw.max_duration_s, 60, 1, 300);
  if (max_d <= min_d) max_d = min_d + 1;
  // Topes POR PLATAFORMA (reglas 2026-11-19). Precedencia por
  // plataforma: valor por plataforma (tiktok_max, ...) > legacy
  // resto_max/resto_plan (solo TikTok/Instagram/Facebook) >
  // legacy daily_limit_* > default. Así los Ajustes viejos que
  // solo traen resto_* siguen alimentando a las 3, y un valor
  // por plataforma nunca se pisa por el legacy común.
  const cap = (v: unknown, d: number) => clampInt(v, d, 0, 10);
  const maxFor = (p: "youtube" | "tiktok" | "instagram" | "facebook", defMax: number, legacyKey: string): number => {
    const per = raw[`${p}_max`];
    if (per !== undefined) return clampInt(per, defMax, 0, 10);
    if (p !== "youtube" && raw.resto_max !== undefined) return clampInt(raw.resto_max, defMax, 0, 10);
    return clampInt(raw[legacyKey], defMax, 0, 10);
  };
  const planFor = (p: "youtube" | "tiktok" | "instagram" | "facebook", defPlan: number, max: number): number => {
    const per = raw[`${p}_plan`];
    const base = per !== undefined ? clampInt(per, defPlan, 0, 10)
      : p !== "youtube" && raw.resto_plan !== undefined ? clampInt(raw.resto_plan, defPlan, 0, 10)
      : defPlan;
    // El plan nunca supera su techo.
    return Math.min(base, max);
  };
  const ytMax = maxFor("youtube", 5, "daily_limit_youtube_shorts");
  const ttMax = maxFor("tiktok", 5, "daily_limit_tiktok");
  const igMax = maxFor("instagram", 5, "daily_limit_instagram");
  const fbMax = maxFor("facebook", 5, "daily_limit_facebook");
  const ytPlan = planFor("youtube", 5, ytMax);
  // Orden usuario 2026-11-21 20:52: mínimo 3 vídeos POR PLATAFORMA
  // al día. Default tiktok_plan 2→3 (igual que DEFAULT_PANEL_SETTINGS).
  const ttPlan = planFor("tiktok", 5, ttMax);
  // Orden usuario 2026-11-21 21:09: IG/FB a 3 y YouTube a 6
  // (defaults antiguos 1/2→3/3 y 1/2→6/6, igual que
  // DEFAULT_PANEL_SETTINGS de entonces).
  // CUOTAS 2026-11-30 13:18: 3–5 en todas las plataformas.
  const igPlan = planFor("instagram", 5, igMax);
  const fbPlan = planFor("facebook", 5, fbMax);
  // resto_* legacy: lo guardado (o el default) para mostrarlo en
  // Ajustes como "valor común"; no manda si hay valor por plataforma.
  const restPlan = Math.min(clampInt(raw.resto_plan, 3, 0, 10), clampInt(raw.resto_max, 5, 0, 10));
  const restMax = clampInt(raw.resto_max, 5, 0, 10);
  const layoutRaw = String(raw.layout ?? "rdjavi").trim().toLowerCase();
  const layout = layoutRaw === "plain" || layoutRaw === "split" ? "plain" : "rdjavi";
  const styleRaw = String(raw.subtitle_style ?? "ref").trim().toLowerCase();
  const subtitle_style = styleRaw === "simple" || styleRaw === "ref" ? "ref"
    : ["tiktok", "highlight", "karaoke"].includes(styleRaw) ? styleRaw : "ref";
  // El plan nunca supera su techo: si el usuario baja el techo a 1,
  // el plan es 1 (lo aplica también publishGate). planFor ya aplica
  // ese mínimo por plataforma.
  return {
    ...raw,
    layout,
    subtitle_style,
    subtitles_enabled: raw.subtitles_enabled === false ? false : true,
    require_preview: raw.require_preview === true,
    // Auto-publicación de tops (decisión del usuario 2026-11-30
    // noche): por defecto ENCENDIDA (true). Si la fila guardada
    // no trae la clave (filas anteriores al cambio), se enciende
    // sola. Solo un false explícito (o 0) la apaga. Mismo patrón
    // que sabias_que_auto_publish justo debajo.
    auto_publish_top: raw.auto_publish_top === false || raw.auto_publish_top === 0 ? false : true,
    // Auto-publicación "SABÍAS QUE" (0046, orden 2026-11-30 13:02):
    // por defecto ENCENDIDA (true) cuando el módulo se activa: si
    // la fila guardada no trae la clave (filas anteriores al
    // módulo), se enciende sola. Solo un false explícito (o 0) la
    // apaga. Sin esta clave en el objeto efectivo, un PUT
    // /api/settings la borraría.
    sabias_que_auto_publish: raw.sabias_que_auto_publish === false || raw.sabias_que_auto_publish === 0 ? false : true,
    // Descubridor "SABÍAS QUE" (0046): interruptor, intervalo y
    // marca de última pasada. Sin estas tres claves en el objeto
    // efectivo, un PUT /api/settings las borraría (effectiveSettings
    // es la forma que se guarda) y el descubridor no se podría
    // activar desde Ajustes.
    sabias_que_discovery_enabled: raw.sabias_que_discovery_enabled === false || raw.sabias_que_discovery_enabled === 0 ? false : true,
    sabias_que_discovery_interval_h: clampInt(raw.sabias_que_discovery_interval_h, 3, 1, 24),
    sabias_que_discovery_last_run: typeof raw.sabias_que_discovery_last_run === "number" ? raw.sabias_que_discovery_last_run : null,
    min_duration_s: min_d,
    max_duration_s: max_d,
    min_virality: clampInt(raw.min_virality, 45, 0, 100),
    min_seo: clampInt(raw.min_seo, 80, 0, 100),
    // Cola "SABÍAS QUE" (REGLA 2026-11-30 11:43): umbrales y
    // topes propios; sin estas claves en el objeto efectivo, un
    // PUT /api/settings las borraría.
    sabias_que_min_virality: clampInt(raw.sabias_que_min_virality, 45, 0, 100),
    sabias_que_min_seo: clampInt(raw.sabias_que_min_seo, 80, 0, 100),
    sabias_que_rolling_24h_max: clampInt(raw.sabias_que_rolling_24h_max, 5, 1, 24),
    sabias_que_rolling_24h_max_youtube: clampInt(raw.sabias_que_rolling_24h_max_youtube, 5, 1, 24),
    youtube_plan: ytPlan,
    youtube_max: ytMax,
    tiktok_plan: ttPlan,
    tiktok_max: ttMax,
    instagram_plan: igPlan,
    instagram_max: igMax,
    facebook_plan: fbPlan,
    facebook_max: fbMax,
    resto_plan: restPlan,
    resto_max: restMax,
    daily_limit_youtube_shorts: ytMax,
    daily_limit_tiktok: ttMax,
    daily_limit_instagram: igMax,
    daily_limit_facebook: fbMax,
    // Orden usuario 2026-11-21 20:52: mínimo 3 vídeos POR PLATAFORMA
    // al día. Default new_account_daily 1→3 (igual que
    // DEFAULT_PANEL_SETTINGS). YouTube usa new_account_daily_youtube
    // (orden 2026-11-21 21:09: default 1→6; CUOTAS 2026-11-30 13:18: 6→5).
    // PISO 3 (diagnóstico 2026-11-30, cadencia rota en kaez): las
    // filas de settings VIVAS guardan el default VIEJO (1) de cuando
    // se creó la fila, y effectiveSettings lo respetaba: una cuenta
    // en calentamiento quedaba con tope 1/día por plataforma y UN
    // solo job programado consumía el día entero ("tope diario
    // alcanzado: 1/1 en tiktok", kaez 30-11-2026 12:00). El piso del
    // usuario es 3–5/día por plataforma, así que un 1 guardado nunca
    // es una decisión vigente: se sube a 3 sin tocar la D1.
    new_account_daily: clampInt(raw.new_account_daily, 3, 3, 10),
    new_account_daily_youtube: clampInt(raw.new_account_daily_youtube, 5, 0, 10),
    tiktok_zernio_daily: clampInt(raw.tiktok_zernio_daily, 15, 0, 100),
    tiktok_zernio_pending_drafts: clampInt(raw.tiktok_zernio_pending_drafts, 5, 0, 100),
    // Engagement solo-Zernio (2026-11-23, v5.3.0): kill-switch OFF
    // por defecto; los topes son techo por plataforma+idioma+día.
    // Engagement (2026-11-23, fix bug de tipo): la D1 guardó
    // engagement_enabled como número 1 (seed v5.3.0 vía SQL) y el
    // === true lo leía apagado para siempre, en silencio. Se acepta
    // 1 además de true; el PUT /api/settings sigue exigiendo
    // booleano, así que el toggle del panel no cambia.
    engagement_enabled: raw.engagement_enabled === true || raw.engagement_enabled === 1,
    engagement_reply_daily_max: clampInt(raw.engagement_reply_daily_max, 10, 0, 15),
    engagement_like_daily_max: clampInt(raw.engagement_like_daily_max, 10, 0, 20),
    engagement_outward_like_daily_max: clampInt(raw.engagement_outward_like_daily_max, 5, 0, 10),
    engagement_outward_comment_daily_max: clampInt(raw.engagement_outward_comment_daily_max, 1, 0, 2),
    spacing_hours: clampInt(raw.spacing_hours, 3, 0, 24),
    youtube_spacing_hours: clampInt(raw.youtube_spacing_hours, 2, 0, 24),
    min_spacing_minutes: clampInt(raw.min_spacing_minutes, 5, 0, 60),
    cross_platform_spacing_minutes: clampInt(raw.cross_platform_spacing_minutes, 15, 0, 1440),
    rolling_24h_max: clampInt(raw.rolling_24h_max, 5, 0, 10),
    rolling_24h_max_youtube: clampInt(raw.rolling_24h_max_youtube, 5, 0, 10),
    tiktok_days_per_week: 7, // fijo: regla 3–5/día todos los días (2026-12-04); valores viejos guardados (5/4) ya no frenan
    instagram_days_per_week: 7, // fijo: regla 3–5/día todos los días (2026-12-04); valores viejos guardados (5/4) ya no frenan
    youtube_days_per_week: 7, // fijo: regla 3–5/día todos los días (2026-12-04); valores viejos guardados (5/4) ya no frenan
    facebook_days_per_week: 7, // fijo: regla 3–5/día todos los días (2026-12-04); valores viejos guardados (5/4) ya no frenan
    hashtag_max_instagram: clampInt(raw.hashtag_max_instagram, 5, 0, 30),
    hashtag_max: clampInt(raw.hashtag_max, 5, 0, 30),
    hype_burst: raw.hype_burst === false ? false : true,
    // La categoría es fija: cualquier otro valor vuelve a GTA VI.
    game: isGtaViGame(raw.game) || raw.game === undefined ? GTA_VI_GAME : GTA_VI_GAME,
    thumbnail_style: ["gta6", "gameplay", "webcam"].includes(String(raw.thumbnail_style)) ? String(raw.thumbnail_style) : "gta6",
    // Marca de agua: lo mal puesto vuelve al default en silencio
    // (el PUT lo rechaza con 400; esto es para lo que ya está
    // guardado). El logo activo debe ser un id entero positivo o
    // null; cualquier otra cosa es "sin logo".
    watermark_enabled: raw.watermark_enabled === true,
    watermark_logo_id: (typeof raw.watermark_logo_id === "number" && Number.isInteger(raw.watermark_logo_id) && raw.watermark_logo_id > 0)
      ? raw.watermark_logo_id : null,
    watermark_opacity: clampInt(raw.watermark_opacity, 20, 0, 100),
    watermark_size_px: clampInt(raw.watermark_size_px, 320, 50, 1000),
    campaign_priority_share_pct: clampInt(raw.campaign_priority_share_pct, 60, 0, 100),
    watermark_position: ["center", "top-left", "top-right", "bottom-left", "bottom-right"].includes(String(raw.watermark_position))
      ? String(raw.watermark_position) : "center",
  } as EffectiveSettings;
}

/** Valida un PUT /api/settings ANTES de guardar: devuelve el mensaje
 *  de error o null si vale. effectiveSettings corrige en silencio lo
 *  mal puesto, pero el PUT debe rechazar lo inválido con 400 para
 *  que el usuario se entere (min<max, 0-100, topes>=0). */
export function validateSettingsInput(body: Record<string, unknown>): string | null {
  const intIn = (v: unknown): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) return null;
    return v;
  };
  const minD = body.min_duration_s !== undefined ? intIn(body.min_duration_s) : null;
  const maxD = body.max_duration_s !== undefined ? intIn(body.max_duration_s) : null;
  if (body.min_duration_s !== undefined && (minD === null || minD < 1 || minD > 300)) return "min_duration_s debe ser un entero entre 1 y 300.";
  if (body.max_duration_s !== undefined && (maxD === null || maxD < 1 || maxD > 300)) return "max_duration_s debe ser un entero entre 1 y 300.";
  if (minD !== null && maxD !== null && maxD <= minD) return "max_duration_s debe ser mayor que min_duration_s.";
  for (const k of ["min_virality", "min_seo"] as const) {
    if (body[k] !== undefined) {
      const v = intIn(body[k]);
      if (v === null || v < 0 || v > 100) return `${k} debe ser un entero entre 0 y 100.`;
    }
  }
  for (const k of ["youtube_plan", "youtube_max", "tiktok_plan", "tiktok_max",
    "instagram_plan", "instagram_max", "facebook_plan", "facebook_max",
    "resto_plan", "resto_max", "new_account_daily",
    "new_account_daily_youtube",
    "tiktok_zernio_daily", "tiktok_zernio_pending_drafts",
    "engagement_reply_daily_max", "engagement_like_daily_max",
    "engagement_outward_like_daily_max", "engagement_outward_comment_daily_max",
    "rolling_24h_max", "rolling_24h_max_youtube", "hashtag_max_instagram", "hashtag_max",
    "daily_limit_youtube_shorts", "daily_limit_tiktok", "daily_limit_instagram", "daily_limit_facebook"] as const) {
    if (body[k] !== undefined) {
      const v = intIn(body[k]);
      if (v === null || v < 0 || v > 100) return `${k} debe ser un entero mayor o igual a 0.`;
    }
  }
  for (const k of ["tiktok_days_per_week", "instagram_days_per_week", "youtube_days_per_week", "facebook_days_per_week"] as const) {
    if (body[k] !== undefined) {
      const v = intIn(body[k]);
      if (v === null || v < 0 || v > 7) return `${k} debe ser un entero entre 0 y 7.`;
    }
  }
  if (body.spacing_hours !== undefined) {
    const v = intIn(body.spacing_hours);
    if (v === null || v < 0 || v > 24) return "spacing_hours debe ser un entero entre 0 y 24.";
  }
  if (body.campaign_priority_share_pct !== undefined) {
    const v = intIn(body.campaign_priority_share_pct);
    if (v === null || v < 0 || v > 100) return "campaign_priority_share_pct debe ser un entero entre 0 y 100.";
  }
  if (body.youtube_spacing_hours !== undefined) {
    const v = intIn(body.youtube_spacing_hours);
    if (v === null || v < 0 || v > 24) return "youtube_spacing_hours debe ser un entero entre 0 y 24.";
  }
  if (body.min_spacing_minutes !== undefined) {
    const v = intIn(body.min_spacing_minutes);
    if (v === null || v < 0 || v > 60) return "min_spacing_minutes debe ser un entero entre 0 y 60.";
  }
  if (body.cross_platform_spacing_minutes !== undefined) {
    const v = intIn(body.cross_platform_spacing_minutes);
    if (v === null || v < 0 || v > 1440) return "cross_platform_spacing_minutes debe ser un entero entre 0 y 1440.";
  }
  if (body.layout !== undefined) {
    const l = String(body.layout).trim().toLowerCase();
    if (l !== "rdjavi" && l !== "plain" && l !== "split") return "layout debe ser rdjavi o plain.";
  }
  if (body.subtitle_style !== undefined) {
    const s = String(body.subtitle_style).trim().toLowerCase();
    if (!["ref", "simple", "karaoke", "tiktok", "highlight"].includes(s)) return "subtitle_style debe ser ref o karaoke.";
  }
  if (body.hype_burst !== undefined && typeof body.hype_burst !== "boolean") return "hype_burst debe ser true o false.";
  // Preview opcional (2026-11-18, v3.1): solo true/false.
  if (body.require_preview !== undefined && typeof body.require_preview !== "boolean") return "require_preview debe ser true o false.";
  // Auto-publicación de tops (2026-11-19): solo true/false.
  if (body.auto_publish_top !== undefined && typeof body.auto_publish_top !== "boolean") return "auto_publish_top debe ser true o false.";
  // Auto-publicación "SABÍAS QUE" (0046, orden 2026-11-30 13:02):
  // solo true/false.
  if (body.sabias_que_auto_publish !== undefined && typeof body.sabias_que_auto_publish !== "boolean") return "sabias_que_auto_publish debe ser true o false.";
  // Descubridor "SABÍAS QUE" (0046): solo true/false y 1–24 h.
  if (body.sabias_que_discovery_enabled !== undefined && typeof body.sabias_que_discovery_enabled !== "boolean") return "sabias_que_discovery_enabled debe ser true o false.";
  if (body.sabias_que_discovery_interval_h !== undefined) {
    const v = intIn(body.sabias_que_discovery_interval_h);
    if (v === null || v < 1 || v > 24) return "sabias_que_discovery_interval_h debe ser un entero entre 1 y 24.";
  }
  // Cola "SABÍAS QUE" (REGLA 2026-11-30 11:43): umbrales y topes
  // propios, con los mismos rangos que los de clips.
  for (const [k, min, max] of [
    ["sabias_que_min_virality", 0, 100],
    ["sabias_que_min_seo", 0, 100],
    ["sabias_que_rolling_24h_max", 1, 24],
    ["sabias_que_rolling_24h_max_youtube", 1, 24],
  ] as const) {
    if (body[k] !== undefined) {
      const v = intIn(body[k]);
      if (v === null || v < min || v > max) return `${k} debe ser un entero entre ${min} y ${max}.`;
    }
  }
  // Engagement solo-Zernio (2026-11-23, v5.3.0): solo true/false y
  // topes enteros dentro de su rango.
  if (body.engagement_enabled !== undefined && typeof body.engagement_enabled !== "boolean") return "engagement_enabled debe ser true o false.";
  for (const [k, max] of [["engagement_reply_daily_max", 15], ["engagement_like_daily_max", 20], ["engagement_outward_like_daily_max", 10], ["engagement_outward_comment_daily_max", 2]] as const) {
    if (body[k] !== undefined) {
      const v = intIn(body[k]);
      if (v === null || v < 0 || v > max) return `${k} debe ser un entero entre 0 y ${max}.`;
    }
  }
  // Marca de agua (2026-11-18).
  if (body.watermark_enabled !== undefined && typeof body.watermark_enabled !== "boolean") return "watermark_enabled debe ser true o false.";
  if (body.watermark_logo_id !== undefined && body.watermark_logo_id !== null) {
    const v = intIn(body.watermark_logo_id);
    if (v === null || v <= 0) return "watermark_logo_id debe ser un id de logo válido o null.";
  }
  if (body.watermark_opacity !== undefined) {
    const v = intIn(body.watermark_opacity);
    if (v === null || v < 0 || v > 100) return "watermark_opacity debe ser un entero entre 0 y 100.";
  }
  if (body.watermark_size_px !== undefined) {
    const v = intIn(body.watermark_size_px);
    if (v === null || v < 50 || v > 1000) return "watermark_size_px debe ser un entero entre 50 y 1000.";
  }
  if (body.watermark_position !== undefined
    && !["center", "top-left", "top-right", "bottom-left", "bottom-right"].includes(String(body.watermark_position))) {
    return "watermark_position debe ser center, top-left, top-right, bottom-left o bottom-right.";
  }
  return null;
}

/** Piso mínimo de publicaciones por día y canal (plataforma+idioma):
 *  orden del usuario 2026-11-26 20:23 ("Mínimo 3 por día!").
 *  Constante de código, NO un ajuste del panel (SPEC
 *  piso-3-por-dia v2 §1). El piso efectivo por canal es
 *  min(DAILY_FLOOR_PER_PLATFORM, effective_daily_plan): nunca
 *  supera el tope de la etapa de calentamiento. */
export const DAILY_FLOOR_PER_PLATFORM = 3;

export async function getSettings(db: D1Database, tenant: Tenant): Promise<Record<string, unknown>> {
  const row = await db.prepare("SELECT data FROM settings WHERE tenant_id = ?").bind(tenant).first<{ data: string }>();
  if (!row) return {};
  try {
    return JSON.parse(row.data) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function saveSettings(db: D1Database, tenant: Tenant, data: Record<string, unknown>): Promise<void> {
  // A2: sin cambio no hay escritura. El upsert ON CONFLICT escribe
  // aunque data sea idéntica (updated_at siempre cambia): se compara
  // primero con lo guardado (una lectura, gratis en cuota).
  const current = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
  if (JSON.stringify(current) === JSON.stringify(data)) return;
  await db
    .prepare(
      "INSERT INTO settings (tenant_id, data, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(tenant_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
    )
    .bind(tenant, JSON.stringify(data), nowMs())
    .run();
}
