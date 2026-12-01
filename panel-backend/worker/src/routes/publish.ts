// POST /api/clips/:id/publish (extraído de index.ts 2026-11-30
// noche, sin cambiar comportamiento): el botón Publicar con
// sus puertas/gates — republicación explícita, plataformas,
// instante programado, MP4 visible y scheduled_for efectivo.
import type { Env } from "../cloudflare";
import type { Tenant } from "../auth";
import { getClip, PANEL_PLATFORMS, type PanelPlatform } from "../db";
import { tryEnqueueClipPublish } from "../jobs";
import { err, json, readJson } from "./http";

/** Publica (encola) un clip: devuelve la Response del endpoint.
 *  `actor` es session.sub (quien pulsa Publicar). */
export async function handlePublishClip(env: Env, tenant: Tenant, req: Request, clipId: number, actor: string): Promise<Response> {
  // --- Publicar ahora / Programar (encola; el Worker o el puente lo sube) ---
  // El encolado con gates vive en tryEnqueueClipPublish (jobs.ts):
  // ES EL MISMO camino que usa el auto-enqueue de tops medidos,
  // para que el botón y el automático nunca discrepen. Desde la
  // orden 09:25 (2026-11-21, SIN AMONTONAR) "Publicar ahora" ya
  // NO salta ningún freno anti-baneo: respeta franja, tope
  // diario, espaciamiento, cross-platform 15 min, 1-por-franja,
  // calentamiento y rolling igual que la automática. Desde el
  // refuerzo del validador (2026-11-21) TAMPOCO salta el
  // veredicto de calidad: un clip sin validar no se publica por
  // ningún camino (hay que validarlo o ver el preview). Solo
  // sigue saltando el día libre (planificación, no freno de
  // seguridad). Los avisos vuelven en `warnings` para que el
  // front los muestre.
  //
  // PROGRAMACIÓN (regla 2026-11-21 14:17: "la programación vive
  // en el panel, no en mis crons"): el body acepta `scheduled_for`
  // (ISO 8601) y `platforms` (opcional). Con `scheduled_for`
  // futuro, los jobs nacen con next_run_at = ese instante (o el
  // ajustado al piso de 90 min, ver tryEnqueueClipPublish) y el
  // gate se evalúa EN ESE INSTANTE; el ciclo los toma cuando
  // llegue la hora y el re-chequeo vuelve a aplicar todo al
  // ejecutar. Sin `platforms`, las plataformas son la unión
  // de las del clip y las de sus cuentas vinculadas (regla
  // 14:10); con `platforms`, solo esas. El `scheduled_for` del
  // clip se guarda como registro visible de lo programado; la
  // fuente de verdad de la ejecución es el next_run_at del job.
  // REPUBLICACIÓN (P0 #5): el body acepta `republish: true`
  // para publicar DE NUEVO el mismo clip en la misma plataforma
  // el mismo día (la plataforma borró el vídeo): solo salta la
  // puerta "mismo clip hoy" y el job nuevo lleva key |repubN.
    const clip = await getClip(env.DB, clipId, tenant);
    if (!clip) return err("Clip no encontrado.", 404);
    if (clip.archived) return err("Clip archivado: no se publica.", 400);
    // El body se lee UNA sola vez (arriba del bloqueo por
    // `publicado`): la republicación explícita lo necesita para
    // decidir si el bloqueo aplica.
    const pubBody = await readJson(req);
    // Republicación explícita (P0 #5, auditoría #11): publicar
    // DE NUEVO el mismo clip en la misma plataforma el mismo
    // día (la plataforma borró el vídeo, como el 168 en FB).
    // Solo salta la puerta "mismo clip hoy"; el resto sigue
    // frenando igual y el job nuevo lleva la key con sufijo
    // |repubN. Sin este flag, un clip ya publicado hoy en esa
    // plataforma se devuelve tal cual (dedup). Un clip sellado
    // `publicado` ES el caso de la republicación (el vigilante
    // la pide por aquí desde 2026-11-30, nunca por INSERT
    // directo en D1); sin el flag, el bloqueo sigue.
    const republish = pubBody.republish === true;
    if (clip.status === "publicado" && !republish) return err("Este clip ya está publicado.", 400);
    // Plataformas explícitas (opcional): solo esas.
    let platforms: PanelPlatform[] | undefined;
    if (pubBody.platforms !== undefined && pubBody.platforms !== null) {
      if (!Array.isArray(pubBody.platforms)) return err("platforms debe ser una lista (youtube_shorts, tiktok, instagram_reels, facebook_reels).", 400);
      const list = (pubBody.platforms as unknown[]).map((p) => String(p).trim());
      for (const p of list) {
        if (!(PANEL_PLATFORMS as readonly string[]).includes(p)) return err(`Plataforma inválida en platforms: ${p}. Usa youtube_shorts, tiktok, instagram_reels o facebook_reels.`, 400);
      }
      platforms = list as PanelPlatform[];
    }
    // Instante programado (opcional): ISO 8601 y futuro. Sin
    // franjas desde 2026-11-26 (SPEC quitar-franjas v2): se
    // acepta cualquier hora futura; si viola el piso de 90 min
    // de alguna plataforma, tryEnqueueClipPublish la mueve
    // hacia adelante y el resultado trae el instante efectivo.
    // Sin él, publicación inmediata.
    let scheduledForMs: number | null = null;
    let scheduledForIso: string | null = null;
    if (pubBody.scheduled_for !== undefined && pubBody.scheduled_for !== null && pubBody.scheduled_for !== "") {
      if (typeof pubBody.scheduled_for !== "string") return err("scheduled_for debe ser una fecha ISO 8601.", 400);
      const ms = Date.parse(pubBody.scheduled_for.trim());
      if (!Number.isFinite(ms)) return err("scheduled_for debe ser una fecha válida (ISO 8601).", 400);
      if (ms <= Date.now()) return err("scheduled_for debe ser una fecha futura.", 400);
      scheduledForMs = ms;
      scheduledForIso = new Date(ms).toISOString();
    }
    // force_now (orden del usuario 2026-11-22 01:07, "sube
    // vídeos ahora"): antes saltaba SOLO la puerta de franja.
    // Sin franjas desde 2026-11-26 ya no tiene efecto y se
    // ignora (se sigue aceptando en el body por compatibilidad
    // con el panel); "Publicar ahora" encola con next_run_at
    // null y el ciclo lo toma de inmediato, con el resto de
    // puertas anti-baneo (tope, calentamiento, piso 90 min,
    // rolling, calidad, SEO) frenando igual.
    const { jobs, blocked, warnings, scheduledForMs: effectiveScheduledForMs } = await tryEnqueueClipPublish(env, tenant, clip, { actor: actor, manual: true, platforms, scheduledForMs, republish, logToWorkerEvents: true });
    // P0 (2026-11-27, MP4 visible): el MP4 solo se detectaba
    // en ejecución (el job nacía sin r2_key y quedaba en draft
    // sin que el botón dijera nada: el caso del #93). Aquí se
    // comprueba el MP4 efectivo (el del clip o el de un job
    // previo, mismo fallback que tryEnqueueClipPublish): sin
    // MP4, el 400 dice que falta, y si se crearon jobs, el
    // aviso va en warnings para que el panel lo muestre.
    const mp4Key = clip.video_r2_key || (await env.DB.prepare(
      "SELECT r2_key FROM jobs WHERE clip_id = ? AND tenant_id = ? AND r2_key IS NOT NULL LIMIT 1",
    ).bind(clipId, tenant).first<{ r2_key: string }>())?.r2_key || null;
    const mp4Note = " Sin MP4 todavía: sube el MP4 desde el Editor antes de publicar.";
    if (jobs.length === 0) {
      return err(`Ninguna plataforma pudo encolarse: ${blocked.join(" · ")}${mp4Key ? "" : mp4Note}`, 400);
    }
    if (!mp4Key) {
      warnings.push("Sin MP4 todavía: el job quedará en draft hasta que subas el MP4 desde el Editor.");
    }
    // El scheduled_for del clip es el registro visible de lo
    // programado (la ejecución la manda el next_run_at del job).
    // Se guarda el instante EFECTIVO (el pedido, o el ajustado
    // al piso de 90 min) y se informa si hubo ajuste.
    const effectiveScheduledForIso = effectiveScheduledForMs !== null && effectiveScheduledForMs !== undefined
      ? new Date(effectiveScheduledForMs).toISOString()
      : scheduledForIso;
    if (effectiveScheduledForIso !== null) {
      await env.DB.prepare("UPDATE clips SET scheduled_for = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .bind(effectiveScheduledForIso, Date.now(), clipId, tenant)
        .run();
    }
    return json({ ok: true, jobs: jobs.map((j) => ({ id: j.id, platform: j.platform, state: j.state, next_run_at: j.next_run_at })), blocked, warnings, manual: true, scheduled_for: effectiveScheduledForIso, scheduled_for_adjusted: scheduledForIso !== null && effectiveScheduledForIso !== scheduledForIso, republish });
}
