// Proyección y piso de publicación (B3, B3.6, D2 — spec
// 2026-11-27; extraído de jobs.ts 2026-11-30 noche, sin
// cambiar comportamiento): un job no nace para rebotar en
// ejecución. El planificador proyecta lo que habrá publicado
// o programado cuando llegue su hora, y si no cabe, no se
// crea. Lo usa enqueue.ts (encolado) y lo usaba jobs.ts.


import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  countPublishedLast24h,
  firstVisiblePosted,
  MIN_PUBLISH_SPACING_MS,
  santiagoDayKeyMs,
  santiagoWallToUtcMs,
  type PanelPlatform,
} from "./db";

/** Cola de publicación (REGLA 2026-11-30 11:43): "publish" =
 *  clips normales, "publish_sabias_que" = "sabías que". Todos
 *  los conteos de cupo (rolling, diario, espaciamiento) se
 *  filtran por kind: una cola nunca ve los jobs de la otra. */
export type PublishQueueKind = "publish" | "publish_sabias_que" | "all";
const kindSql=(k:PublishQueueKind)=>k==="all"?"kind IN ('publish','publish_sabias_que')":"kind = ?";
const kindBind=(k:PublishQueueKind)=>k==="all"?[]:[k];

/** Marca de espera por rolling en jobs.last_error: la escribe
 *  applyPublishResult al reprogramar un job frenado por el tope
 *  rolling ("gate de publicación: tope rolling 24 h alcanzado:
 *  N/M en <platform> ..."). Es la prueba de que ese job YA esperó
 *  una vez por rolling (las esperas no tocan `attempts`, ver
 *  applyPublishResult, así que el contador no sirve aquí). */
const ROLLING_WAIT_LAST_ERROR_LIKE = "%tope rolling 24 h%";

/** Ventana rolling proyectada en un instante C: publicados con
 *  `updated_at` en (C-24 h, C] + programados/en curso con
 *  `next_run_at` en (C-24 h, C]. Un `next_run_at` NULL es "para
 *  ahora": cuenta (si `now` cae en la ventana) y su instante es
 *  `now`. Devuelve el conteo, su desglose, el instante más viejo
 *  de la ventana (V), para empujar a V+24 h, y cuántos programados
 *  se EXCLUYERON del conteo.
 *
 *  P0 (2026-11-27, romper el autobloqueo rolling): un job
 *  programado NO cuenta cuando ya esperó por rolling (su
 *  last_error lleva el motivo de rolling: se reprogramó a V+24 h
 *  y seguir contándolo bloquea para siempre la creación de jobs
 *  nuevos mientras el viejo espera — el caso IG 8/3 del 27-11)
 *  ni cuando está vencido tras haber rebotado (next_run_at <= now
 *  con last_error: ya tuvo su oportunidad y el ciclo lo
 *  re-ejecuta igual; contarlo además duplicaría el hueco). Un job
 *  vencido SIN last_error (fresco, aún no ejecutado) SÍ cuenta:
 *  va a publicar en el próximo ciclo (B3.5, sin regresión). El
 *  gate de ejecución sigue siendo el guardia real (solo cuenta
 *  posted), así que excluir de la PROYECCIÓN no viola ningún
 *  tope de plataforma: solo deja de negarse a crear jobs nuevos
 *  mientras los viejos esperan. */
export async function projectedRolling(
  db: D1Database,
  tenant: Tenant,
  platform: PanelPlatform,
  language: string,
  candidate: number,
  now: number,
  kind: PublishQueueKind,
): Promise<{ count: number; posted: number; scheduled: number; oldest: number | null; excluded: number }> {
  const from = candidate - 24 * 3600 * 1000;
  const posted = await countPublishedLast24h(
    db, tenant, platform, language, kind, candidate,
  ).catch(() => null);
  const sched = await db.prepare(
    "SELECT COUNT(*) AS n, MIN(next_run_at) AS oldest_at FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at > ? AND next_run_at <= ? AND (last_error IS NULL OR last_error NOT LIKE ?) AND (next_run_at > ? OR last_error IS NULL)",
  )
    .bind(tenant, platform, language, ...kindBind(kind), from, candidate, ROLLING_WAIT_LAST_ERROR_LIKE, now)
    .first<{ n: number; oldest_at: number | null }>()
    .catch(() => null);
  const nullSched = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at IS NULL AND (last_error IS NULL OR last_error NOT LIKE ?)",
  )
    .bind(tenant, platform, language, ...kindBind(kind), ROLLING_WAIT_LAST_ERROR_LIKE)
    .first<{ n: number }>()
    .catch(() => null);
  // Excluidos (para el motivo del panel: posted vs proyectado vs
  // excluidos): el total de programados en la ventana sin los
  // filtros de arriba, menos los que sí cuentan. Una lectura más
  // por consulta; las lecturas no cuentan en la cuota D1.
  const totalSched = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at > ? AND next_run_at <= ?",
  )
    .bind(tenant, platform, language, ...kindBind(kind), from, candidate)
    .first<{ n: number }>()
    .catch(() => null);
  const totalNullSched = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at IS NULL",
  )
    .bind(tenant, platform, language, ...kindBind(kind))
    .first<{ n: number }>()
    .catch(() => null);
  // Un NULL es "para ahora": solo cuenta si `now` cae en la
  // ventana (el job publicará en el próximo ciclo, ~now).
  const nullCounts = (nullSched?.n ?? 0) > 0 && candidate - now < 24 * 3600 * 1000;
  const nullTotalCounts = (totalNullSched?.n ?? 0) > 0 && candidate - now < 24 * 3600 * 1000;
  const postedN = posted?.count ?? 0;
  const schedN = (sched?.n ?? 0) + (nullCounts ? (nullSched?.n ?? 0) : 0);
  const totalSchedN = (totalSched?.n ?? 0) + (nullTotalCounts ? (totalNullSched?.n ?? 0) : 0);
  const excluded = Math.max(0, totalSchedN - schedN);
  const instants = [posted?.oldestAtMs ?? null, sched?.oldest_at ?? null, nullCounts ? now : null]
    .filter((v): v is number => v !== null);
  return { count: postedN + schedN, posted: postedN, scheduled: schedN, oldest: instants.length > 0 ? Math.min(...instants) : null, excluded };
}

/** Proyección B3 (spec 2026-11-27): empuja el candidato a V+24 h
 *  (V = instante más viejo de la ventana proyectada) mientras la
 *  ventana siga llena, máx 3 empujes. Un candidato empujado fuera
 *  del día actual de Santiago no se crea (no-derrame): el
 *  candidato INICIAL sí puede caer pasada la medianoche. Si no
 *  cabe, devuelve el motivo de bloqueo con el literal exacto del
 *  gate (el conteo es el de la evaluación que frenó la
 *  colocación: pre-empuje en el no-derrame, P(C') tras 3
 *  empujes). Si cabe, `projected` es P(C') para el gate. */
export async function projectRollingCandidate(
  db: D1Database,
  tenant: Tenant,
  platform: PanelPlatform,
  language: string,
  candidate: number,
  rollingMax: number,
  now: number,
  kind: PublishQueueKind,
): Promise<{ candidate: number; blocked: string | null; projected: number; posted: number; scheduled: number; excluded: number }> {
  const todayKey = santiagoDayKeyMs(now);
  let c = candidate;
  for (let push = 0; push < 3; push++) {
    const w = await projectedRolling(db, tenant, platform, language, c, now, kind);
    if (w.count < rollingMax) return { candidate: c, blocked: null, projected: w.count, posted: w.posted, scheduled: w.scheduled, excluded: w.excluded };
    // Ventana llena: empujar a V+24 h. Sin V el conteo no puede
    // bajar solo con el tiempo: no se crea.
    if (w.oldest === null) {
      return { candidate: c, blocked: `tope rolling 24 h alcanzado: ${w.count}/${rollingMax} en ${platform} (últimas 24 h)`, projected: w.count, posted: w.posted, scheduled: w.scheduled, excluded: w.excluded };
    }
    const next = w.oldest + 24 * 3600 * 1000;
    if (santiagoDayKeyMs(next) !== todayKey) {
      // No-derrame: el empuje sacó el candidato del día actual;
      // el conteo que frena es el de ANTES del empuje.
      return { candidate: c, blocked: `tope rolling 24 h alcanzado: ${w.count}/${rollingMax} en ${platform} (últimas 24 h)`, projected: w.count, posted: w.posted, scheduled: w.scheduled, excluded: w.excluded };
    }
    c = next;
  }
  // Tras 3 empujes, una última evaluación en C'.
  const w = await projectedRolling(db, tenant, platform, language, c, now, kind);
  if (w.count < rollingMax) return { candidate: c, blocked: null, projected: w.count, posted: w.posted, scheduled: w.scheduled, excluded: w.excluded };
  return { candidate: c, blocked: `tope rolling 24 h alcanzado: ${w.count}/${rollingMax} en ${platform} (últimas 24 h)`, projected: w.count, posted: w.posted, scheduled: w.scheduled, excluded: w.excluded };
}

/** Tope diario proyectado B3.6 (spec 2026-11-27): publicados de
 *  hoy (posted_day = día del candidato) + programados/en curso
 *  con next_run_at en (now, C']. Si llega al techo o al plan, no
 *  se crea el job, con el literal exacto del gate (techo antes
 *  que plan, como el gate). */
export async function projectedDailyBlock(
  db: D1Database,
  tenant: Tenant,
  platform: PanelPlatform,
  language: string,
  candidate: number,
  now: number,
  max: number,
  plan: number,
  kind: PublishQueueKind,
): Promise<string | null> {
  const dayKey = santiagoDayKeyMs(candidate);
  const posted = await firstVisiblePosted<{ n: number }>(db,
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state = 'posted' AND deleted_at IS NULL AND posted_day = ?",
    [tenant, platform, language, ...kindBind(kind), dayKey],
  ).catch(() => null);
  const sched = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND platform = ? AND language = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at > ? AND next_run_at <= ? AND (last_error IS NULL OR last_error NOT LIKE ?)",
  )
    .bind(tenant, platform, language, ...kindBind(kind), now, candidate, ROLLING_WAIT_LAST_ERROR_LIKE)
    .first<{ n: number }>()
    .catch(() => null);
  // (Diagnóstico 2026-11-30, cadencia rota): un job programado que
  // YA rebotó por el tope rolling (last_error "tope rolling 24 h…")
  // no cuenta en la proyección diaria — mismo criterio B3.5 que
  // projectedRolling aplica a la ventana rolling. Ese job ya tuvo
  // su oportunidad y el ciclo lo re-ejecuta igual; contarlo además
  // bloquearía la creación de jobs nuevos todo el día por un hueco
  // que nunca se va a publicar. El guardia real sigue siendo el
  // gate de ejecución + la reserva de cupo, no esta proyección.
  const projected = (posted?.n ?? 0) + (sched?.n ?? 0);
  if (projected >= max) return `tope diario alcanzado: ${projected}/${max} en ${platform}`;
  if (projected >= plan) return `plan del día cubierto: ${projected}/${plan} en ${platform} (techo ${max})`;
  return null;
}

/** Ancla D2 (orden del usuario 2026-11-27 06:43, ventana 24 h):
 *  el primer job del día del tenant se ancla a ~00:00 (inicio del
 *  día + azar 0–30 min), no deriva con el retardo 90–180 min desde
 *  la última subida de ayer. Solo rama automática (no manual ni
 *  programado). Si el día del candidato ya tiene algún job
 *  (publicado o programado, cualquier plataforma), no hay ancla.
 *  El ancla respeta el piso de 90 min desde la última subida y
 *  nunca cae en el pasado. */
export async function anchorFirstJobOfDay(
  db: D1Database,
  tenant: Tenant,
  candidate: number,
  lastPostedAtMs: number | null,
  now: number,
  rng: () => number,
  kind: PublishQueueKind = "publish",
): Promise<number> {
  const dayKey = santiagoDayKeyMs(candidate);
  const dayStart = santiagoWallToUtcMs(dayKey, "00:00");
  const dayEnd = dayStart + 24 * 3600 * 1000;
  const postedToday = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND " + kindSql(kind) + " AND state = 'posted' AND posted_day = ?",
  )
    .bind(tenant, ...kindBind(kind), dayKey)
    .first<{ n: number }>()
    .catch(() => null);
  if ((postedToday?.n ?? 0) > 0) return candidate;
  const schedToday = await db.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE tenant_id = ? AND " + kindSql(kind) + " AND state IN ('scheduled','processing') AND next_run_at >= ? AND next_run_at < ?",
  )
    .bind(tenant, ...kindBind(kind), dayStart, dayEnd)
    .first<{ n: number }>()
    .catch(() => null);
  if ((schedToday?.n ?? 0) > 0) return candidate;
  const jitter = Math.floor(rng() * 30) * 60 * 1000;
  let anchored = dayStart + jitter;
  if (lastPostedAtMs !== null) anchored = Math.max(anchored, lastPostedAtMs + MIN_PUBLISH_SPACING_MS);
  anchored = Math.max(anchored, now);
  return anchored;
}
