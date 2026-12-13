// Descubridor de temas "SABÍAS QUE" (2026-11-30, añadido del usuario):
// búsqueda CONTINUA, todo el día, de temas nuevos — glitches,
// tutoriales, easter eggs, datos curiosos, secretos, trucos,
// actualizaciones — en TikTok / Instagram / YouTube. Los hallazgos
// se clasifican (tipo + idioma) y entran como candidatos en estado
// borrador; el cerebro los convierte en producción atribuida a su
// autor (guion desde título/descripción, gate y cuota del Worker).
//
// CADENCIA: el cron del Worker despierta cada 5 min (wrangler.toml)
// y scheduled() llama a maybeRunSabiasQueDiscovery, que solo corre
// si toca por su throttle propio (cada 6 h, 2026-12-11 cuota D1, configurable
// en settings `sabias_que_discovery_interval_h`) y si el descubridor
// está activado (`sabias_que_discovery_enabled`, por defecto ON
// desde 2026-12-06: la búsqueda pública de YouTube no necesita
// clave; solo un false explícito lo apaga).
// El estado vive en settings (sin migración): enabled, interval_h,
// last_run, last_result. Cada pasada deja una fila en
// sabias_que_discovery_runs (migración 0046) para auditarla.
//
// FUENTES (estado real, 2026-11-30):
// - YouTube búsqueda pública (youtube.com/results, HTML): sin
//   clave, proveedor por defecto desde 2026-12-06. Si la página
//   pública falla o no trae resultados y existe YOUTUBE_API_KEY,
//   cae a la Data API v3 (search.list).
// - TikTok: NO hay búsqueda pública por palabra clave desde el
//   Worker. La Research API exige solicitud y aprobación de TikTok
//   (cuenta de investigador) y la API comercial no expone
//   búsqueda de videos por tema. Proveedor pendiente (stub).
// - Instagram: NO hay búsqueda de reels por palabra clave. La
//   Graph API solo lista el contenido de cuentas Business propias
//   (sin búsqueda global) y exige revisión de app para
//   instagram_basic. Proveedor pendiente (stub).
// Sin proveedor activo, la pasada no inserta nada y lo registra
// como error en discovery_runs, sin tumbar el ciclo.

import type { D1Database, Env } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  createSabiasQue,
  getSettings,
  saveSettings,
  setSabiasQueEstado,
  validateSabiasQueInput,
  type SabiasQueTipo,
} from "./db";

/** Intervalo entre pasadas del descubridor (horas). Default y
 *  mínimo 6 h (2026-12-11, cuota D1 gratis; antes default 3 h /
 *  mínimo 1 h): los candidatos entran en borrador y necesitan
 *  guion+verificación humana, así que descubrir más seguido no
 *  adelanta ningún «sabías que» publicable. El mínimo manda
 *  también sobre un interval_h guardado menor. */
export const DISCOVERY_DEFAULT_INTERVAL_H = 6;
export const DISCOVERY_MIN_INTERVAL_H = 6;
export const DISCOVERY_MAX_PER_RUN = 10;

export interface DiscoveryHit {
  /** Título del video encontrado (tema del candidato). */
  title: string;
  /** Autor/canal que lo publicó (fuente_autor). */
  author: string;
  /** URL del video (fuente_url; clave de dedup). */
  url: string;
  /** Descripción corta, si la da el proveedor. */
  description: string;
  /** Idioma detectado del video ("es" | "en"). */
  language: "es" | "en";
  provider: string;
  /** Juego de la consulta que lo encontró (2026-12-13): se
   *  estampa en la fila (verificacion `juego=...`) porque el
   *  título no siempre nombra el juego y sin estampa el
   *  generador no puede atribuirlo (o lo atribuye a GTA 6). */
  game?: string;
}

export interface DiscoveryRunResult {
  ran: boolean;
  provider: string;
  found: number;
  inserted: number;
  skippedDup: number;
  /** Candidatos inútiles marcados `rechazado` en la pasada
   *  (tráiler/concepto/rumor/reacción: nunca serán un «sabías
   *  que» verificable; quedan registrados para que el dedup no
   *  los re-inserte como borrador en cada pasada). */
  rejected?: number;
  /** Motivo por el que no corrió (desactivado, throttle, sin clave). */
  skippedReason?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Consultas por tipo (ES + EN): lo que busca cada pasada. Un tema
// puede salir en varias consultas; el dedup por fuente_url evita
// duplicados. Las consultas en inglés solo alimentan candidatos EN.
// ---------------------------------------------------------------------------
export const DISCOVERY_QUERIES: Array<{ tipo: SabiasQueTipo; idioma: "es" | "en"; query: string; game: string }> = [
  { tipo: "bug_glitch", idioma: "es", query: "GTA 6 glitch truco" , game: "GTA VI" },
  { tipo: "bug_glitch", idioma: "en", query: "GTA 6 glitch" , game: "GTA VI" },
  { tipo: "easter_egg", idioma: "es", query: "GTA 6 easter egg secreto" , game: "GTA VI" },
  { tipo: "easter_egg", idioma: "en", query: "GTA 6 easter egg" , game: "GTA VI" },
  { tipo: "dato_curioso", idioma: "es", query: "GTA 6 dato curioso" , game: "GTA VI" },
  { tipo: "dato_curioso", idioma: "en", query: "GTA 6 interesting fact" , game: "GTA VI" },
  { tipo: "secreto", idioma: "es", query: "GTA 6 secreto escondido" , game: "GTA VI" },
  { tipo: "secreto", idioma: "en", query: "GTA 6 secret hidden" , game: "GTA VI" },
  { tipo: "truco", idioma: "es", query: "GTA 6 truco secreto" , game: "GTA VI" },
  { tipo: "truco", idioma: "en", query: "GTA 6 trick tip" , game: "GTA VI" },
  { tipo: "tutorial", idioma: "es", query: "GTA 6 tutorial como hacer" , game: "GTA VI" },
  { tipo: "tutorial", idioma: "en", query: "GTA 6 tutorial how to" , game: "GTA VI" },
  { tipo: "actualizacion", idioma: "es", query: "GTA 6 actualización parche novedades" , game: "GTA VI" },
  { tipo: "actualizacion", idioma: "en", query: "GTA 6 update patch news" , game: "GTA VI" },
  { tipo: "bug_glitch", idioma: "es", query: "Fortnite Infinite glitch truco" , game: "Fortnite Infinite" },
  { tipo: "bug_glitch", idioma: "en", query: "Fortnite Infinite glitch" , game: "Fortnite Infinite" },
  { tipo: "easter_egg", idioma: "es", query: "Fortnite Infinite easter egg secreto" , game: "Fortnite Infinite" },
  { tipo: "easter_egg", idioma: "en", query: "Fortnite Infinite easter egg" , game: "Fortnite Infinite" },
  { tipo: "secreto", idioma: "es", query: "Fortnite Infinite secreto Barrier Bay" , game: "Fortnite Infinite" },
  { tipo: "secreto", idioma: "en", query: "Fortnite Infinite secret Barrier Bay" , game: "Fortnite Infinite" },
  { tipo: "truco", idioma: "es", query: "Fortnite Infinite truco primera persona" , game: "Fortnite Infinite" },
  { tipo: "truco", idioma: "en", query: "Fortnite Infinite trick first person" , game: "Fortnite Infinite" },
  { tipo: "actualizacion", idioma: "es", query: "Fortnite Infinite novedades temporada" , game: "Fortnite Infinite" },
  { tipo: "actualizacion", idioma: "en", query: "Fortnite Infinite update new season" , game: "Fortnite Infinite" },
];

// ---------------------------------------------------------------------------
// Clasificación automática (pura, sin red): tipo + idioma de un
// hallazgo a partir de su título/descripción. El tipo de la
// consulta que lo encontró manda cuando el texto no dice nada;
// las palabras clave corrigen el tipo (un "glitch" encontrado por
// la consulta de secretos es bug_glitch, no secreto). Lo que la
// clasificación NO hace (queda para revisión humana): verificar
// que el footage sea real, escribir el guion, ni comprobar plano
// por plano — eso es el trabajo de en_revision/listo.
// ---------------------------------------------------------------------------
const TYPE_KEYWORDS: Array<{ tipo: SabiasQueTipo; re: RegExp }> = [
  { tipo: "bug_glitch", re: /glitch|bug|fallo|error|exploit|inmortal|invencible|atravesar|pared/i },
  { tipo: "easter_egg", re: /easter egg|huevo de pascua|referencia|cameo|oculto|escondido|hidden/i },
  { tipo: "secreto", re: /secreto|secret|oculto|nadie (te|lo) (dijo|contó)|no sab[ií]as/i },
  { tipo: "truco", re: /truco|trick|tip|consejo|atajo|money|dinero (f[aá]cil|r[aá]pido)|infinit/i },
  { tipo: "tutorial", re: /tutorial|como (hacer|conseguir|desbloquear)|how to|gu[ií]a|paso a paso/i },
  { tipo: "actualizacion", re: /actualizaci[oó]n|parche|update|patch|novedad|nuevo contenido|dlc/i },
  { tipo: "dato_curioso", re: /dato curioso|curiosidad|fact|did you know|sab[ií]as que|interesting/i },
];

export function classifySabiasQueCandidate(
  title: string,
  description: string,
  fallbackTipo: SabiasQueTipo,
  fallbackLanguage: "es" | "en",
): { tipo: SabiasQueTipo; idioma: "es" | "en" } {
  const text = `${title} ${description}`;
  for (const { tipo, re } of TYPE_KEYWORDS) {
    if (re.test(text)) return { tipo, idioma: detectLanguage(text, fallbackLanguage) };
  }
  return { tipo: fallbackTipo, idioma: detectLanguage(text, fallbackLanguage) };
}

/** Detección de idioma ingenua pero suficiente para clasificar:
 *  palabras funcionales españolas frecuentes; sin ellas, el
 *  idioma de la consulta que lo encontró. No es un detector
 *  lingüístico: el idioma definitivo lo confirma el humano al
 *  revisar el candidato (la voz y las cuentas dependen de él). */
export function detectLanguage(text: string, fallback: "es" | "en"): "es" | "en" {
  if (/\b(el|la|los|las|un|una|de|en|que|con|para|por|como|cómo|este|esta|hay|son|del)\b/i.test(text)) return "es";
  return fallback;
}

/** Candidato inútil para el formato (2026-12-13): tráiler,
 *  concepto/fan-made, rumor/predicción o reacción. Nunca será un
 *  «sabías que» con footage real verificable plano por plano, así
 *  que nace marcado `rechazado` en vez de pudrirse en `borrador`
 *  (el generador lo saltaba en cada corrida y el dedup impedía
 *  limpiarlo). Mismo criterio que _REJECT_DRAFT del generador. */
export const USELESS_CANDIDATE_RE =
  /trailer|tr[aá]iler|concept|fan ?made|predicci|rumou?r|reaction|reacci[oó]n|gameplay reveal|official trailer/i;

export function isUselessDiscoveryCandidate(title: string, description = ""): boolean {
  return USELESS_CANDIDATE_RE.test(`${title} ${description}`);
}

/** Juego estampado en una fila sabias_que (verificacion
 *  `juego=<juego>`), o null si la fila es anterior a la estampa. */
export function stampedGame(verificacion: string | null | undefined): string | null {
  const m = /(?:^|\s)juego=([^;\n]+)/.exec(verificacion ?? "");
  return m ? m[1]!.trim() : null;
}

// ---------------------------------------------------------------------------
// Proveedores. Interfaz única para que TikTok/Instagram se puedan
// enchufar cuando tengan API accesible, sin tocar el resto.
// ---------------------------------------------------------------------------
export interface DiscoveryProvider {
  name: string;
  /** null = no configurado (sin clave o sin acceso): la pasada lo
   *  registra y sigue con el siguiente proveedor, nunca revienta. */
  search(query: string, language: "es" | "en", limit: number): Promise<DiscoveryHit[] | null>;
}

/** Decodifica un string JSON escapado del HTML de YouTube. */
function decodeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

/** Extrae resultados de la página pública de búsqueda de YouTube
 *  (sin clave). Puro y testeable: busca pares videoId + título en
 *  el ytInitialData embebido; deduplica por videoId. Si YouTube
 *  cambia el HTML, devuelve [] y el proveedor cae a la Data API
 *  si hay clave, sin tumbar la pasada. */
export function parseYouTubePublicSearch(html: string, language: "es" | "en", limit: number): DiscoveryHit[] {
  const hits: DiscoveryHit[] = [];
  const seen = new Set<string>();
  // Formato actual (2026-12-07): lockupViewModel con
  // "contentId":"<id>","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"
  // y el título en lockupMetadataViewModel.title.content. El
  // parser anterior (videoId + title.runs) devolvía 0 contra el
  // HTML real: el descubridor no insertaba nada.
  const lockupRe = /"contentId":"([\w-]{6,})","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"/g;
  let m: RegExpExecArray | null;
  while ((m = lockupRe.exec(html)) !== null && hits.length < limit) {
    const videoId = m[1];
    if (!videoId || seen.has(videoId)) continue;
    // El título/autor van ANTES del contentId en el lockup:
    // se busca el último lockupMetadata previo (emparejar hacia
    // adelante cruzaba títulos entre videos).
    const seg = html.slice(Math.max(0, m.index - 16000), m.index);
    const titles = [...seg.matchAll(/"lockupMetadataViewModel":\{"title":\{"content":"((?:[^"\\]|\\.)*)"\}/g)];
    const titleMatch = titles[titles.length - 1];
    if (!titleMatch) continue;
    const title = decodeJsonString(titleMatch[1]).trim();
    if (!title) continue;
    const authors = [...seg.matchAll(/"canonicalBaseUrl":"\/@((?:[^"\\]|\\.)*)"/g)];
    const authorMatch = authors[authors.length - 1];
    seen.add(videoId);
    hits.push({
      title,
      author: authorMatch ? decodeJsonString(authorMatch[1]) : "",
      url: `https://www.youtube.com/watch?v=${videoId}`,
      description: "",
      language,
      provider: "youtube-public",
    });
  }
  if (hits.length > 0) return hits;
  // Fallback formato viejo videoRenderer.
  const re = /"videoId":"([\w-]{6,})"[\s\S]{0,1200}?"title":(?:\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"\}|\{"simpleText":"((?:[^"\\]|\\.)*)"\})/g;
  while ((m = re.exec(html)) !== null && hits.length < limit) {
    const videoId = m[1];
    if (!videoId || seen.has(videoId)) continue;
    const title = decodeJsonString(m[2] ?? m[3] ?? "").trim();
    if (!title) continue;
    seen.add(videoId);
    hits.push({
      title,
      author: "",
      url: `https://www.youtube.com/watch?v=${videoId}`,
      description: "",
      language,
      provider: "youtube-public",
    });
  }
  return hits;
}

/** YouTube búsqueda pública: GET youtube.com/results con filtro
 *  de videos. No necesita YOUTUBE_API_KEY (2026-12-06: el
 *  descubridor estaba apagado y sin clave, cola en cero). */
export function youtubePublicDiscoveryProvider(
  fetchFn: typeof fetch = fetch,
): DiscoveryProvider {
  return {
    name: "youtube-public",
    async search(query: string, language: "es" | "en", limit: number): Promise<DiscoveryHit[] | null> {
      const url =
        "https://www.youtube.com/results?" +
        new URLSearchParams({ search_query: query, sp: "EgIQAQ%3D%3D", hl: language }).toString();
      const res = await fetchFn(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; AVC-discovery/1.0)",
          "accept-language": language === "es" ? "es-ES,es;q=0.9" : "en-US,en;q=0.9",
        },
      });
      if (!res.ok) throw new Error(`YouTube público: HTTP ${res.status}`);
      return parseYouTubePublicSearch(await res.text(), language, Math.min(limit, 10));
    },
  };
}

/** YouTube Data API v3 — search.list (order=date, type=video,
 *  videoDuration=short: los "sabías que" son Shorts). Cuota: 100
 *  unidades por búsqueda; con 14 consultas por pasada y 8 pasadas
 *  al día (cada 3 h) son 11.200 unidades/día: POR ENCIMA de la
 *  cuota gratuita (10.000/día). Por eso el descubridor, cuando se
 *  active, debe limitar las consultas por pasada (p. ej. rotar 4
 *  consultas por pasada) o usar una clave con cuota ampliada.
 *  Ver SABIAS-QUE.md § "Qué falta para activarla". */
export function youtubeDiscoveryProvider(env: Env): DiscoveryProvider {
  return {
    name: "youtube",
    async search(query: string, language: "es" | "en", limit: number): Promise<DiscoveryHit[] | null> {
      const key = env.YOUTUBE_API_KEY;
      if (!key) return null;
      const url =
        "https://www.googleapis.com/youtube/v3/search?" +
        new URLSearchParams({
          part: "snippet",
          q: query,
          type: "video",
          videoDuration: "short",
          order: "date",
          maxResults: String(Math.min(limit, 10)),
          relevanceLanguage: language,
          key,
        }).toString();
      const res = await fetch(url);
      if (!res.ok) throw new Error(`YouTube Data API: HTTP ${res.status}`);
      const data = (await res.json()) as {
        items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string; description?: string; channelTitle?: string } }>;
      };
      const hits: DiscoveryHit[] = [];
      for (const item of data.items ?? []) {
        const videoId = item.id?.videoId;
        if (!videoId) continue;
        hits.push({
          title: (item.snippet?.title ?? "").trim() || "Sin título",
          author: (item.snippet?.channelTitle ?? "").trim(),
          url: `https://www.youtube.com/watch?v=${videoId}`,
          description: (item.snippet?.description ?? "").trim(),
          language,
          provider: "youtube",
        });
      }
      return hits;
    },
  };
}

/** TikTok — SIN API de búsqueda accesible desde el Worker
 *  (2026-11-30): la Research API exige solicitud y aprobación
 *  (cuenta de investigador, no self-service) y la API comercial
 *  no expone búsqueda de videos por tema. El stub existe para que
 *  el proveedor se enchufe aquí cuando haya acceso, sin tocar el
 *  resto del módulo. */
export function tiktokDiscoveryProvider(): DiscoveryProvider {
  return {
    name: "tiktok",
    async search(): Promise<DiscoveryHit[] | null> {
      return null;
    },
  };
}

/** Instagram — SIN API de búsqueda accesible desde el Worker
 *  (2026-11-30): la Graph API no tiene búsqueda global de reels
 *  por palabra clave; solo lista el contenido de cuentas Business
 *  propias (con revisión de app). Stub para enchufar el día que
 *  haya una vía (p. ej. lista de cuentas seguidas + hashtag). */
export function instagramDiscoveryProvider(): DiscoveryProvider {
  return {
    name: "instagram",
    async search(): Promise<DiscoveryHit[] | null> {
      return null;
    },
  };
}

export function discoveryProviders(env: Env): DiscoveryProvider[] {
  return [youtubePublicDiscoveryProvider(), youtubeDiscoveryProvider(env), tiktokDiscoveryProvider(), instagramDiscoveryProvider()];
}

// ---------------------------------------------------------------------------
// Estado en settings (sin migración): sabias_que_discovery_enabled
// (bool, default true; solo false/0 explícito lo apaga), sabias_que_discovery_interval_h (int,
// default/mínimo 6), sabias_que_discovery_last_run (ms epoch).
// ---------------------------------------------------------------------------
export interface DiscoverySettings {
  enabled: boolean;
  intervalH: number;
  lastRun: number | null;
  /** Cursor de rotación de consultas (2026-12-13): índice de la
   *  próxima consulta en DISCOVERY_QUERIES, persistido en
   *  settings. Antes la ventana salía de la hora (floor(now/3h)*4)
   *  y con el throttle de 6 h solo se visitaban 12 de las 24
   *  consultas: las otras 12 estaban muertas para siempre. */
  queryCursor: number;
}

export function discoverySettingsFrom(raw: Record<string, unknown>): DiscoverySettings {
  const intervalRaw = raw.sabias_que_discovery_interval_h;
  const intervalH =
    typeof intervalRaw === "number" && Number.isFinite(intervalRaw)
      ? Math.max(DISCOVERY_MIN_INTERVAL_H, Math.floor(intervalRaw))
      : DISCOVERY_DEFAULT_INTERVAL_H;
  const cursorRaw = raw.sabias_que_discovery_query_cursor;
  return {
    enabled: raw.sabias_que_discovery_enabled !== false && raw.sabias_que_discovery_enabled !== 0,
    intervalH,
    lastRun: typeof raw.sabias_que_discovery_last_run === "number" ? raw.sabias_que_discovery_last_run : null,
    queryCursor:
      typeof cursorRaw === "number" && Number.isFinite(cursorRaw)
        ? ((Math.floor(cursorRaw) % DISCOVERY_QUERIES.length) + DISCOVERY_QUERIES.length) % DISCOVERY_QUERIES.length
        : 0,
  };
}

async function logDiscoveryRun(
  db: D1Database,
  tenant: Tenant,
  provider: string,
  found: number,
  inserted: number,
  skippedDup: number,
  error: string,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO sabias_que_discovery_runs (tenant_id, ran_at, provider, found, inserted, skipped_dup, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(tenant, Date.now(), provider, found, inserted, skippedDup, error)
    .run()
    .catch(() => undefined);
}

/** Inserta UN hallazgo como candidato borrador (con dedup por
 *  fuente_url + idioma + tenant: la misma fuente en el otro
 *  idioma es OTRA cola y sí vale, 2026-12-13; antes el dedup solo
 *  por fuente mataba la versión EN de una fuente ya vista en ES).
 *  Devuelve "inserted" | "dup" | "rejected". La fuente (autor +
 *  URL) es obligatoria: sin URL no hay candidato (el crédito de
 *  fuente es parte del formato). El juego de la consulta se
 *  estampa en verificacion (`juego=...`): el título no siempre lo
 *  nombra y el generador lo necesita para no atribuirlo a GTA 6.
 *  Un candidato inútil (tráiler/concepto/rumor/reacción) se
 *  inserta y se marca `rechazado` en el acto: queda registrado
 *  para el dedup y no se pudre en borrador. */
export async function insertDiscoveryCandidate(
  db: D1Database,
  tenant: Tenant,
  hit: DiscoveryHit,
  tipo: SabiasQueTipo,
): Promise<"inserted" | "dup" | "rejected"> {
  if (!hit.url) return "dup";
  const existing = await db
    .prepare("SELECT id FROM sabias_que WHERE tenant_id = ? AND fuente_url = ? AND idioma = ? LIMIT 1")
    .bind(tenant, hit.url, hit.language)
    .first<{ id: number }>()
    .catch(() => null);
  if (existing) return "dup";
  const game = (hit.game ?? "").trim();
  const parsed = validateSabiasQueInput({
    tema: hit.title.slice(0, 200),
    tipo,
    idioma: hit.language,
    fuente_autor: hit.author,
    fuente_url: hit.url,
    fuente_credito: hit.author ? `Fuente: ${hit.author} — ${hit.url}` : hit.url,
    guion: "",
    // 2026-12-07: la descripción viaja en verificacion para que
    // el cerebro convierta el borrador en producción atribuida
    // (antes se perdía y el borrador nunca se usaba).
    // 2026-12-13: + estampa de juego de la consulta.
    verificacion: `${game ? `juego=${game}; ` : ""}${(hit.description || "").slice(0, 500)}`.slice(0, 500),
  });
  if (typeof parsed === "string") return "dup";
  const row = await createSabiasQue(db, tenant, parsed);
  if (isUselessDiscoveryCandidate(hit.title, hit.description)) {
    await setSabiasQueEstado(db, row.id, tenant, "rechazado").catch(() => undefined);
    return "rejected";
  }
  return "inserted";
}

/** Una pasada completa del descubridor (sin throttle: la decide el
 *  llamador). Rota las consultas por proveedor, clasifica cada
 *  hallazgo y lo inserta como borrador. Nunca lanza: cada fallo
 *  queda en el resultado y en discovery_runs. */
export async function runSabiasQueDiscovery(
  env: Env,
  tenant: Tenant,
  opts: { providers?: DiscoveryProvider[]; maxPerRun?: number } = {},
): Promise<DiscoveryRunResult> {
  const db = env.DB;
  const maxPerRun = opts.maxPerRun ?? DISCOVERY_MAX_PER_RUN;
  const providers = opts.providers ?? discoveryProviders(env);
  let found = 0;
  let inserted = 0;
  let skippedDup = 0;
  let rejected = 0;
  const errors: string[] = [];
  const usedProviders: string[] = [];
  // Rotación: 4 consultas por pasada (antes las 14 por proveedor:
  // cuota Data API y 14 páginas públicas por pasada). La ventana
  // sale del CURSOR PERSISTIDO en settings (2026-12-13), no de la
  // hora: con ventana por hora (floor(now/3h)*4) y throttle de
  // 6 h, el inicio solo tomaba 0/8/16 y 12 de las 24 consultas
  // nunca corrían. El cursor avanza 4 por pasada y cubre las 24
  // en 6 pasadas sea cual sea la cadencia real.
  const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
  const start = discoverySettingsFrom(settings).queryCursor;
  const queries = Array.from({ length: 4 }, (_, i) => DISCOVERY_QUERIES[(start + i) % DISCOVERY_QUERIES.length]!);
  await saveSettings(db, tenant, {
    ...settings,
    sabias_que_discovery_query_cursor: (start + queries.length) % DISCOVERY_QUERIES.length,
  }).catch(() => undefined);
  for (const provider of providers) {
    for (const q of queries) {
      if (inserted >= maxPerRun) break;
      let hits: DiscoveryHit[] | null;
      try {
        hits = await provider.search(q.query, q.idioma, 5);
      } catch (e) {
        errors.push(`${provider.name}: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (hits === null) continue; // proveedor no configurado
      usedProviders.push(provider.name);
      found += hits.length;
      for (const hit of hits) {
        if (inserted >= maxPerRun) break;
        const { tipo, idioma } = classifySabiasQueCandidate(hit.title, hit.description, q.tipo, q.idioma);
        const res = await insertDiscoveryCandidate(db, tenant, { ...hit, language: idioma, game: hit.game ?? q.game }, tipo).catch(() => "dup" as const);
        if (res === "inserted") inserted++;
        else if (res === "rejected") rejected++;
        else skippedDup++;
      }
    }
    if (inserted >= maxPerRun) break;
  }
  const providerLabel = usedProviders.length > 0 ? [...new Set(usedProviders)].join(",") : "ninguno";
  const error = errors.join(" · ");
  await logDiscoveryRun(db, tenant, providerLabel, found, inserted, skippedDup, error);
  if (usedProviders.length === 0) {
    return { ran: true, provider: providerLabel, found, inserted, skippedDup, rejected, error: error || "sin proveedor disponible (búsqueda pública de YouTube sin resultados; TikTok/Instagram sin API de búsqueda)" };
  }
  return { ran: true, provider: providerLabel, found, inserted, skippedDup, rejected, error: error || undefined };
}

/** Pasada con throttle (la que llama el cron): solo corre si el
 *  descubridor está activado en settings y si pasó el intervalo
 *  desde la última pasada. Actualiza last_run solo cuando corre
 *  (una pasada que no corre no rearma el throttle). Nunca lanza:
 *  un fallo queda en worker_events y el ciclo sigue. */
export async function maybeRunSabiasQueDiscovery(
  env: Env,
  tenant: Tenant,
  nowMsValue: number = Date.now(),
): Promise<DiscoveryRunResult> {
  const settings = await getSettings(env.DB, tenant).catch(() => ({} as Record<string, unknown>));
  const cfg = discoverySettingsFrom(settings);
  if (!cfg.enabled) {
    return { ran: false, provider: "ninguno", found: 0, inserted: 0, skippedDup: 0, skippedReason: "descubridor desactivado (settings sabias_que_discovery_enabled=false)" };
  }
  if (cfg.lastRun !== null && nowMsValue - cfg.lastRun < cfg.intervalH * 3600 * 1000) {
    return { ran: false, provider: "ninguno", found: 0, inserted: 0, skippedDup: 0, skippedReason: `throttle: última pasada hace ${Math.round((nowMsValue - cfg.lastRun) / 60000)} min (intervalo ${cfg.intervalH} h)` };
  }
  const result = await runSabiasQueDiscovery(env, tenant);
  // Releer settings: la pasada avanzó el cursor de consultas
  // (2026-12-13) y guardar el objeto viejo lo revertiría,
  // dejando la rotación clavada en las mismas 4 consultas.
  const fresh = await getSettings(env.DB, tenant).catch(() => settings);
  const next = { ...fresh, sabias_que_discovery_last_run: nowMsValue };
  await saveSettings(env.DB, tenant, next).catch(() => undefined);
  return result;
}
