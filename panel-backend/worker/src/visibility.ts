// Visibilidad pública post-publicación (2026-12-11): un job
// `posted` cuyo vídeo ya no es visible en la plataforma
// (borrado, privado, retirado por moderación) NO cuenta para
// los 6/día ni para la mezcla 3+3. El verificador
// (publish-health) corre este chequeo antes de contar: lo
// invisible definitivo se marca `deleted_at` (0031, la misma
// marca de analíticas) y deja de contar en TODOS los conteos
// (countPublishedLast24h, proyección diaria, gate, mezcla);
// el destrabado del verificador re-encola un reemplazo si hay
// material publicable y huecos en el día («colchón»), y la
// alerta sale por el camino de alerta <6 + evento.
//
// Cómo se comprueba SIN credenciales (público, como lo ve
// cualquiera):
// - YouTube/TikTok: oEmbed público de la evidence_url. 200 =
//   visible; 401/403/404/410 = no visible (privado/borrado).
// - Instagram/Facebook: fetch de la evidence_url; solo cuentan
//   como invisible los marcadores inequívocos de «contenido no
//   disponible» o un 404/410 de una URL con shortcode real. Un
//   200 genérico SIN el shortcode/id del vídeo en el HTML es
//   «desconocido», no visible (2026-12-12: IG/FB sirven 200 con
//   la página genérica/login también para contenido caído, y eso
//   contaba como visible para los 6/día). Y un 404 de la URL
//   fallback numérica (instagram.com/reel/<media_id numérico>,
//   construida cuando no se pudo leer el permalink) tampoco es
//   prueba: esa URL da 404 aunque el reel viva, así que sin
//   confirmación (marcador de no disponible) es «desconocido» y
//   nunca marca deleted_at. El muro de login tampoco prueba
//   nada: «desconocido».
// - Red caída / 5xx / timeout: desconocido, no marca nada.
// Nunca se marca por una duda: solo invisible DEFINITIVO.
//
// Coste: máx. VISIBILITY_MAX_PER_RUN fetches por corrida del
// verificador (cada 2 h) y solo jobs posted HOY con >30 min
// (margen de procesado de la plataforma). La rotación usa una
// marca en settings (job_id → instante) para no re-chequear
// siempre los mismos; 1 escritura de settings por corrida.

import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  allVisiblePosted,
  getSettings,
  logWorkerEvent,
  saveSettings,
  santiagoDayKeyMs,
} from "./db";

export const VISIBILITY_MAX_PER_RUN = 8;
export const VISIBILITY_MIN_AGE_MS = 30 * 60 * 1000;
export const VISIBILITY_CHECKED_KEY = "visibility_checked_jobs";

export type VisibilityVerdict = "visible" | "invisible" | "unknown";

export interface PostedJobVisibilityRow {
  id: number;
  kind: string;
  clip_id: number | null;
  sabias_que_id: number | null;
  platform: string;
  language: string;
  evidence_url: string | null;
  updated_at: number;
}

const UNAVAILABLE_MARKERS = [
  "sorry, this page isn't available",
  "this page isn't available",
  "content isn't available",
  "this content isn't available",
  "video unavailable",
  "this video is private",
  "video is no longer available",
];

/** URL pública a consultar según plataforma (oEmbed donde
 *  existe; la evidence_url en el resto). */
export function visibilityProbeUrl(platform: string, evidenceUrl: string): string {
  if (platform === "youtube_shorts") {
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(evidenceUrl)}&format=json`;
  }
  if (platform === "tiktok") {
    return `https://www.tiktok.com/oembed?url=${encodeURIComponent(evidenceUrl)}`;
  }
  return evidenceUrl;
}

/** Shortcode/id del vídeo dentro de una evidence_url IG/FB, o
 *  null si la URL no trae ninguno reconocible. IG: /reel/<code>,
 *  /reels/<code>, /p/<code>, /tv/<code>. FB: /reel/<id>,
 *  /videos/<id>, /watch?v=<id>, /share/r/<code>. */
export function evidenceShortcode(platform: string, evidenceUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(evidenceUrl);
  } catch {
    return null;
  }
  const parts = u.pathname.split("/").filter(Boolean);
  if (platform === "instagram_reels") {
    const i = parts.findIndex((p) => p === "reel" || p === "reels" || p === "p" || p === "tv");
    return i >= 0 && parts[i + 1] ? (parts[i + 1] as string) : null;
  }
  if (platform === "facebook_reels") {
    const v = u.searchParams.get("v");
    if (v) return v;
    const i = parts.findIndex((p) => p === "reel" || p === "videos" || p === "video");
    if (i >= 0 && parts[i + 1]) return parts[i + 1] as string;
    const s = parts.findIndex((p) => p === "share");
    if (s >= 0 && parts[s + 1] === "r" && parts[s + 2]) return parts[s + 2] as string;
    return null;
  }
  return null;
}

/** ¿Es la URL fallback numérica? El publicador, si no puede leer
 *  el permalink real, construye instagram.com/reel/<media_id>/
 *  (id numérico largo, NO el shortcode alfanumérico) y lo mismo
 *  en FB con el id del vídeo. Esa URL puede dar 404 con el
 *  contenido vivo: su 404 no confirma nada. */
export function isNumericFallbackUrl(platform: string, evidenceUrl: string): boolean {
  const code = evidenceShortcode(platform, evidenceUrl);
  return code !== null && /^\d+$/.test(code);
}

/** Clasificación pura de una respuesta HTTP. `evidenceUrl` es la
 *  URL pública del job: en IG/FB decide si un 200 prueba algo
 *  (trae el shortcode) y si un 404 confirma (shortcode real) o
 *  no (fallback numérico). Sin evidenceUrl en IG/FB, un 200 es
 *  genérico = unknown. */
export function classifyVisibilityResponse(input: {
  platform: string;
  status: number;
  body: string;
  finalUrl?: string;
  evidenceUrl?: string;
}): VisibilityVerdict {
  const { platform, status, body } = input;
  const isMeta = platform === "instagram_reels" || platform === "facebook_reels";
  const lower = (body || "").toLowerCase();
  const hasUnavailableMarker = UNAVAILABLE_MARKERS.some((m) => lower.includes(m));
  if (status === 404 || status === 410) {
    // 404 de fallback numérico sin confirmación: unknown, nunca
    // deleted. Con marcador inequívoco en el cuerpo, sí confirma.
    if (isMeta && input.evidenceUrl && isNumericFallbackUrl(platform, input.evidenceUrl) && !hasUnavailableMarker) {
      return "unknown";
    }
    return "invisible";
  }
  const isOembed = platform === "youtube_shorts" || platform === "tiktok";
  if (isOembed && (status === 401 || status === 403)) return "invisible";
  if (status >= 200 && status < 300) {
    if (hasUnavailableMarker) return "invisible";
    // Muro de login: no prueba nada (IG/FB lo sirven también
    // para contenido público sin sesión).
    if ((input.finalUrl ?? "").includes("/accounts/login") || lower.includes("log in to instagram")) {
      return "unknown";
    }
    if (isMeta) {
      // 200 genérico sin el shortcode/id en el HTML: unknown.
      // Solo es visible si el cuerpo trae el código del vídeo.
      const code = input.evidenceUrl ? evidenceShortcode(platform, input.evidenceUrl) : null;
      if (!code || !(body || "").includes(code)) return "unknown";
    }
    return "visible";
  }
  return "unknown";
}

export async function probeVisibility(
  job: PostedJobVisibilityRow,
  fetchFn: typeof fetch = fetch,
): Promise<{ verdict: VisibilityVerdict; detail: string }> {
  const url = (job.evidence_url ?? "").trim();
  if (!url.startsWith("https://")) {
    return { verdict: "invisible", detail: "posted sin evidence_url https" };
  }
  try {
    const res = await fetchFn(visibilityProbeUrl(job.platform, url), {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AVC-visibility-check/1.0)" },
    });
    const body = (await res.text().catch(() => "")).slice(0, 20000);
    const verdict = classifyVisibilityResponse({
      platform: job.platform,
      status: res.status,
      body,
      finalUrl: (res as { url?: string }).url ?? "",
      evidenceUrl: url,
    });
    return { verdict, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { verdict: "unknown", detail: e instanceof Error ? e.message : String(e) };
  }
}

export interface VisibilityRunResult {
  checked: number;
  invisible: Array<{ jobId: number; platform: string; language: string; kind: string; detail: string }>;
  unknown: number;
}

/** Una pasada: posted de HOY visibles (deleted_at IS NULL),
 *  >30 min, hasta VISIBILITY_MAX_PER_RUN empezando por los no
 *  chequeados aún hoy. Lo invisible definitivo se marca
 *  deleted_at y se registra; el reemplazo lo encola el
 *  destrabado del verificador si hay colchón (material +
 *  huecos), porque al dejar de contar, la proyección del canal
 *  baja y el auto-enqueue vuelve a tener hueco. Nunca lanza. */
export async function checkPostedVisibility(
  db: D1Database,
  tenant: Tenant,
  nowMs: number,
  fetchFn: typeof fetch = fetch,
): Promise<VisibilityRunResult> {
  const result: VisibilityRunResult = { checked: 0, invisible: [], unknown: 0 };
  try {
    const dayKey = santiagoDayKeyMs(nowMs);
    const rows = await allVisiblePosted<PostedJobVisibilityRow>(
      db,
      "SELECT id, kind, clip_id, sabias_que_id, platform, language, evidence_url, updated_at FROM jobs " +
        "WHERE tenant_id = ? AND kind IN ('publish','publish_sabias_que') AND state = 'posted' " +
        "AND deleted_at IS NULL AND posted_day = ? AND updated_at <= ? ORDER BY updated_at ASC LIMIT 60",
      [tenant, dayKey, nowMs - VISIBILITY_MIN_AGE_MS],
    ).catch(() => ({ results: [] as PostedJobVisibilityRow[] }));
    const candidates = rows.results ?? [];
    if (candidates.length === 0) return result;

    const settings = await getSettings(db, tenant).catch(() => ({} as Record<string, unknown>));
    const checkedRaw = settings[VISIBILITY_CHECKED_KEY];
    const checked: Record<string, number> =
      checkedRaw && typeof checkedRaw === "object" && !Array.isArray(checkedRaw)
        ? { ...(checkedRaw as Record<string, number>) }
        : {};
    // Rotación: primero los nunca chequeados; si todos lo
    // fueron, los chequeados hace más tiempo (un vídeo puede
    // caer horas después de publicar).
    const ordered = [...candidates].sort(
      (a, b) => (checked[String(a.id)] ?? 0) - (checked[String(b.id)] ?? 0),
    );
    const batch = ordered.slice(0, VISIBILITY_MAX_PER_RUN);
    for (const job of batch) {
      const { verdict, detail } = await probeVisibility(job, fetchFn);
      result.checked++;
      checked[String(job.id)] = nowMs;
      if (verdict === "unknown") result.unknown++;
      if (verdict === "invisible") {
        const marked = await db
          .prepare(
            "UPDATE jobs SET deleted_at = ? WHERE id = ? AND tenant_id = ? AND state = 'posted' AND deleted_at IS NULL",
          )
          .bind(nowMs, job.id, tenant)
          .run()
          .catch(() => null);
        if ((marked?.meta?.changes ?? 0) > 0) {
          result.invisible.push({
            jobId: job.id, platform: job.platform, language: job.language, kind: job.kind, detail,
          });
          const label = job.clip_id ? `clip #${job.clip_id}` : job.sabias_que_id ? `sabías que #${job.sabias_que_id}` : `job #${job.id}`;
          await logWorkerEvent(
            db,
            "visibilidad",
            `Visibilidad: ${label} en ${job.platform} ${job.language} ya no es visible públicamente (${detail}); ` +
              `deja de contar para los 6/día y la mezcla 3+3. Se re-encola reemplazo si hay material y hueco hoy.`,
            tenant,
            { nowMsValue: nowMs },
          ).catch(() => {});
        }
      }
    }
    // Marca de rotación podada a los jobs de hoy (1 escritura).
    const todayIds = new Set(candidates.map((j) => String(j.id)));
    const pruned: Record<string, number> = {};
    for (const [id, at] of Object.entries(checked)) {
      if (todayIds.has(id)) pruned[id] = at;
    }
    await saveSettings(db, tenant, { ...settings, [VISIBILITY_CHECKED_KEY]: pruned }).catch(() => {});
    return result;
  } catch {
    return result;
  }
}
