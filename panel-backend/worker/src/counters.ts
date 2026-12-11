// Contador "Hoy" (2026-11-30, orden del usuario): cuántos vídeos
// se subieron en las últimas 24 horas y cuántos quedan por subir,
// por plataforma + idioma y por cola (clips / "sabías que"), con el
// total del tenant. Vive en el INICIO del panel (Dashboard).
//
// FUENTE ÚNICA — la misma que el gate de publicación en ejecución
// (gate.ts, recheckPublishGate): jobs state='posted' con
// updated_at > now-24 h, filtrados por tenant + plataforma +
// idioma + kind. El contador y el gate cuentan los mismos jobs
// publicados, así que nunca dicen distinto. El contador cuenta
// SOLO publicados (no programados): la proyección del planificador
// (projectedRolling, jobs.ts) suma además los programados, pero el
// gate de ejecución solo frena por publicados, y el contador
// muestra lo ya subido.
//
// PISO Y TOPE (reglas 2026-11-30 13:18 y 13:24): piso 3 y tope 5
// por plataforma + idioma + cola (DAILY_FLOOR_PER_PLATFORM y los
// rolling_24h_max[_youtube] / sabias_que_rolling_24h_max[_youtube]
// de Ajustes, los mismos topes que el gate). El total del tenant
// es la suma por cola: seba 6 canales × 3 = 18 mínimo y 6 × 5 =
// 30 tope POR COLA (clips 18/30 y "sabías que" 18/30); el
// combinado es la suma de ambas colas. Kaez, según sus cuentas
// (solo ES: 4 canales → 12 mínimo y 20 tope por cola).
//
// TOPE EFECTIVO Y BLOQUEO (diagnóstico 2026-11-30): cada canal
// trae además `cap_efectivo` — el tope que el gate APLICA de
// verdad, min(tope de plataforma, tope de calentamiento de la
// cuenta); 0 si el canal no puede publicar hoy — y `bloqueo`, el
// motivo en el mismo literal del gate (sin cuenta, sin credencial
// verificada, día libre, calentamiento). Sin esto el contador
// decía "tope 5" en un canal que el gate frenaba en 1 (kaez,
// TikTok ES, 30-11-2026: "tope diario alcanzado: 1/1").
//
// Canales: salen de las cuentas API del tenant (api_accounts,
// igual que el plan diario: youtube → youtube_shorts, tiktok →
// tiktok, meta → instagram_reels + facebook_reels) MÁS cualquier
// canal con un job posted en las últimas 24 h (para que un canal
// con publicaciones pero sin fila de cuenta siga apareciendo).
// Sin cuentas ni publicados, la lista sale vacía: nunca se
// inventan canales.

import type { D1Database } from "./cloudflare";
import type { Tenant } from "./auth";
import {
  DAILY_FLOOR_PER_PLATFORM,
  allVisiblePosted,
  countPublishedLast24h,
  effectiveSettings,
  getSettings,
  isRestDayEffective,
  listApiAccounts,
  maturityOut,
  panelPlatformLabel,
  PANEL_PLATFORMS,
  toApiPlatform,
  type ApiAccountRow,
  type PanelPlatform,
} from "./db";
import { rollingMaxFor, sabiasQueRollingMaxFor } from "./limits";

export type CounterQueueKind = "clips" | "sabias_que";

export interface QueueCounter {
  published: number;
  floor: number;
  cap: number;
  remaining_to_floor: number;
  remaining_to_cap: number;
  /** Tope que el gate APLICA de verdad (2026-11-30, diagnóstico
   *  cadencia rota): min(tope de plataforma, tope de calentamiento
   *  de la cuenta); 0 si el canal no puede publicar hoy (sin
   *  cuenta, sin credencial verificada o día libre). El `cap` de
   *  arriba sigue siendo el tope de plataforma, para no cambiar
   *  la semántica que ya consumen los tests y el panel. */
  cap_efectivo: number;
  remaining_to_cap_efectivo: number;
}

export interface ChannelCounter {
  platform: PanelPlatform;
  language: "es" | "en";
  label: string;
  queues: Record<CounterQueueKind, QueueCounter>;
  total: QueueCounter;
  /** Por qué este canal NO puede subir hoy (null si puede): el
   *  mismo literal del gate cuando existe ("sin credencial
   *  verificada", "día libre…", "calentamiento: tope N/día"), o
   *  "sin cuenta…" si no hay fila de cuenta. El 30-11-2026 el
   *  panel mostraba 0 publicados en kaez sin decir por qué en el
   *  inicio: este campo es ese porqué. */
  bloqueo: string | null;
}

export interface CountersTotals {
  clips: QueueCounter;
  sabias_que: QueueCounter;
  combined: QueueCounter;
}

export interface DailyCounters {
  tenant: Tenant;
  window_hours: 24;
  from_ms: number;
  to_ms: number;
  channels: ChannelCounter[];
  totals: CountersTotals;
}

const WINDOW_MS = 24 * 3600 * 1000;

function counterFor(published: number, floor: number, cap: number, capEfectivo?: number): QueueCounter {
  const capEf = capEfectivo ?? cap;
  return {
    published,
    floor,
    cap,
    remaining_to_floor: Math.max(0, floor - published),
    remaining_to_cap: Math.max(0, cap - published),
    cap_efectivo: capEf,
    remaining_to_cap_efectivo: Math.max(0, capEf - published),
  };
}

function sumCounters(list: QueueCounter[]): QueueCounter {
  const published = list.reduce((n, c) => n + c.published, 0);
  const floor = list.reduce((n, c) => n + c.floor, 0);
  const cap = list.reduce((n, c) => n + c.cap, 0);
  const capEfectivo = list.reduce((n, c) => n + c.cap_efectivo, 0);
  return counterFor(published, floor, cap, capEfectivo);
}

/** Canales (plataforma + idioma) desde las cuentas API del tenant.
 *  Guarda la fila de cuenta de cada canal: el contador necesita su
 *  madurez y su verificación para el tope efectivo y el bloqueo. */
function channelsFromAccounts(
  accounts: ApiAccountRow[],
): Map<string, { platform: PanelPlatform; language: "es" | "en"; account?: ApiAccountRow }> {
  const out = new Map<string, { platform: PanelPlatform; language: "es" | "en"; account?: ApiAccountRow }>();
  for (const acc of accounts) {
    const language: "es" | "en" = acc.language === "en" ? "en" : "es";
    const panels: PanelPlatform[] =
      acc.platform === "youtube"
        ? ["youtube_shorts"]
        : acc.platform === "tiktok"
          ? ["tiktok"]
          : acc.platform === "meta"
            ? ["instagram_reels", "facebook_reels"]
            : [];
    for (const platform of panels) out.set(`${platform}|${language}`, { platform, language, account: acc });
  }
  return out;
}

/** Contador de hoy para un tenant. `nowMs` inyectable para tests. */
export async function computeDailyCounters(
  db: D1Database,
  tenant: Tenant,
  nowMs: number = Date.now(),
): Promise<DailyCounters> {
  const from = nowMs - WINDOW_MS;
  const settings = await getSettings(db, tenant);
  const eff = effectiveSettings(settings);
  const channels = channelsFromAccounts(await listApiAccounts(db, tenant));

  // Canales con publicados en la ventana aunque no tengan fila de
  // cuenta: misma fuente que el gate, sin filtro de kind (el
  // desglose por cola se cuenta después, por kind).
  const postedChannels = await allVisiblePosted<{ platform: string; language: string }>(db,
    "SELECT platform, language FROM jobs WHERE tenant_id = ? AND state = 'posted' AND deleted_at IS NULL AND updated_at > ?",
    [tenant, from],
  ).catch(() => ({ results: [] as Array<{ platform: string; language: string }> }));
  for (const row of postedChannels.results ?? []) {
    if (!(PANEL_PLATFORMS as string[]).includes(String(row.platform))) continue;
    const language: "es" | "en" = row.language === "en" ? "en" : "es";
    if (!channels.has(`${row.platform}|${language}`)) {
      channels.set(`${row.platform}|${language}`, { platform: row.platform as PanelPlatform, language });
    }
  }

  const ordered = [...channels.values()].sort(
    (a, b) =>
      PANEL_PLATFORMS.indexOf(a.platform) - PANEL_PLATFORMS.indexOf(b.platform) ||
      a.language.localeCompare(b.language),
  );

  const channelCounters: ChannelCounter[] = [];
  for (const ch of ordered) {
    // TOPE EFECTIVO Y BLOQUEO (2026-11-30, diagnóstico cadencia
    // rota): el tope que el gate aplica no es el de plataforma,
    // es min(tope de plataforma, tope de calentamiento de la
    // cuenta); y sin cuenta verificada o en día libre el canal no
    // puede subir hoy aunque el contador de plataforma diga 5.
    const acc = ch.account;
    const verified = !!acc && acc.verify_ok === 1 && !!(acc.credential_enc || acc.credential);
    const mat = acc ? maturityOut(acc, eff, nowMs, toApiPlatform(ch.platform)) : null;
    const restDay = acc ? isRestDayEffective(`acc-${acc.id}`, nowMs, settings, acc.id, ch.platform) : false;
    // Tope efectivo: 0 si el canal no puede publicar hoy; si no,
    // min(tope de plataforma, tope de calentamiento de la cuenta).
    const hardBlocked = !acc || !verified || restDay;
    let bloqueo: string | null = null;
    if (!acc) {
      bloqueo = `sin cuenta ${panelPlatformLabel(ch.platform)} en ${ch.language === "en" ? "inglés" : "español"}: crea la cuenta en Cuentas`;
    } else if (!verified) {
      bloqueo = "sin credencial verificada: pega la credencial en Cuentas y verifícala";
    } else if (restDay) {
      bloqueo = `día libre de la cuenta en ${panelPlatformLabel(ch.platform)}: hoy no publica (1 día libre por semana, rotativo)`;
    }
    const queues = {} as Record<CounterQueueKind, QueueCounter>;
    for (const [kind, jobKind] of [
      ["clips", "publish"],
      ["sabias_que", "publish_sabias_que"],
    ] as const) {
      // MISMA consulta que el gate de ejecución (gate.ts): la
      // función única countPublishedLast24h (db.ts) — jobs posted
      // en las últimas 24 h por tenant + plataforma + idioma +
      // kind. Sin límite superior de updated_at, igual que el
      // gate (un updated_at futuro no existe en la práctica).
      const { count: published } = await countPublishedLast24h(
        db, tenant, ch.platform, ch.language, jobKind, nowMs,
      ).catch(() => ({ count: 0, oldestAtMs: null }));
      const cap =
        kind === "sabias_que"
          ? sabiasQueRollingMaxFor(ch.platform, eff)
          : rollingMaxFor(ch.platform, eff);
      const capEfectivo = hardBlocked ? 0 : mat ? Math.min(cap, mat.effective_daily_limit) : cap;
      queues[kind] = counterFor(published, 0, cap, capEfectivo); // desglose; piso/tope son del TOTAL canal
    }
    if (!bloqueo && mat && mat.effective_daily_limit < queues.clips.cap) {
      bloqueo = `calentamiento: tope ${mat.effective_daily_limit}/día en ${panelPlatformLabel(ch.platform)} (cuenta nueva)`;
    }
    channelCounters.push({
      platform: ch.platform,
      language: ch.language,
      label: `${panelPlatformLabel(ch.platform)} · ${ch.language === "en" ? "inglés" : "español"}`,
      queues,
      total: counterFor(queues.clips.published + queues.sabias_que.published, DAILY_FLOOR_PER_PLATFORM, DAILY_FLOOR_PER_PLATFORM, hardBlocked ? 0 : mat ? Math.min(DAILY_FLOOR_PER_PLATFORM, mat.effective_daily_limit) : DAILY_FLOOR_PER_PLATFORM),
      bloqueo,
    });
  }

  const totals: CountersTotals = {
    clips: sumCounters(channelCounters.map((c) => c.queues.clips)),
    sabias_que: sumCounters(channelCounters.map((c) => c.queues.sabias_que)),
    combined: sumCounters(channelCounters.map((c) => c.total)),
  };
  return { tenant, window_hours: 24, from_ms: from, to_ms: nowMs, channels: channelCounters, totals };
}
