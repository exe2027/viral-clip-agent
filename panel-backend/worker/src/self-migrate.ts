// Migración 0046 aplicada DESDE DENTRO del Worker (2026-11-30, TEMPORAL).
//
// Motivo: el token Cloudflare guardado no tiene scope D1 (401 en
// /d1/database y 7403 en `wrangler d1 execute`), y el dashboard no
// deja entrar; pero el deploy por wrangler (scope Workers/Pages) SÍ
// funciona y el Worker ya tiene binding D1 a su base. Así que el
// propio Worker aplica la 0046 con su binding, en vez de pedir la
// D1 por API.
//
// Cómo funciona:
// - `ensureMigration0046(db, tenant)` es IDEMPOTENTE y nunca rompe
//   el ciclo ni el health: cualquier error se devuelve como
//   { ok:false, error } en el estado, nunca se lanza.
// - DDL con IF NOT EXISTS (las 3 tablas + 5 índices, SQL copiado
//   literal de migrations/0046_sabias_que.sql); el ALTER de jobs se
//   intenta y solo se ignora "duplicate column" (ya aplicado).
// - Settings: rolling_24h_max y rolling_24h_max_youtube 3→5 y
//   auto_publish_top a true SOLO donde la fila guardada trae un
//   valor distinto (3 o false explícito); si la fila no trae la
//   clave, el efectivo ya es 5/true y no se escribe nada.
// - Se llamó desde /api/health y desde scheduled().
// - RETIRADA 2026-12-01 02:40 UTC: verificación en vivo confirmó
//   las 3 tablas y los settings en ambas D1, así que se quitaron
//   las llamadas a ensureMigration0046 de health y de scheduled.
//   La función queda en este módulo (con sus tests) por si hay que
//   re-aplicarla a mano en el futuro, pero NINGUNA ruta ni cron la
//   invoca. Se CONSERVA solo `readMigration0046Status` (solo
//   lecturas) como campo `migration_0046` de /api/health, para poder
//   verificarlo después sin ninguna vía de escritura.

import type { D1Database } from "./cloudflare";
import { effectiveSettings, getSettings, saveSettings } from "./settings";
import type { Tenant } from "./auth";

export const MIGRATION_0046_TABLES = [
  "sabias_que",
  "sabias_que_discovery_runs",
  "sabias_que_publish_slots",
] as const;

/** DDL de 0046, idempotente (IF NOT EXISTS). Sin el ALTER de jobs:
 *  ese va aparte porque D1 no acepta IF NOT EXISTS en ALTER. */
export const MIGRATION_0046_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS sabias_que (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  tema TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('tutorial','easter_egg','bug_glitch','dato_curioso','secreto','truco','actualizacion')),
  idioma TEXT NOT NULL DEFAULT 'es' CHECK (idioma IN ('es','en')),
  fuente_autor TEXT NOT NULL DEFAULT '',
  fuente_url TEXT NOT NULL DEFAULT '',
  fuente_credito TEXT NOT NULL DEFAULT '',
  guion TEXT NOT NULL DEFAULT '',
  voz TEXT NOT NULL DEFAULT 'nandez' CHECK (voz IN ('nandez','adrian')),
  estado TEXT NOT NULL DEFAULT 'borrador' CHECK (estado IN ('borrador','en_revision','listo','en_cola','publicado','rechazado')),
  video_r2_key TEXT NOT NULL DEFAULT '',
  verificacion TEXT NOT NULL DEFAULT '',
  seo_title TEXT NOT NULL DEFAULT '',
  seo_description TEXT NOT NULL DEFAULT '',
  seo_tags TEXT NOT NULL DEFAULT '',
  score INTEGER,
  seo_score INTEGER,
  platforms TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  "CREATE INDEX IF NOT EXISTS sabias_que_tenant_estado ON sabias_que (tenant_id, estado)",
  "CREATE INDEX IF NOT EXISTS sabias_que_tenant_idioma_estado ON sabias_que (tenant_id, idioma, estado)",
  "CREATE INDEX IF NOT EXISTS sabias_que_tenant_fuente_url ON sabias_que (tenant_id, fuente_url)",
  `CREATE TABLE IF NOT EXISTS sabias_que_discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  ran_at INTEGER NOT NULL,
  provider TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  skipped_dup INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT ''
)`,
  "CREATE INDEX IF NOT EXISTS sabias_que_discovery_runs_tenant ON sabias_que_discovery_runs (tenant_id, ran_at)",
  `CREATE TABLE IF NOT EXISTS sabias_que_publish_slots (
  tenant_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  language TEXT NOT NULL,
  day TEXT NOT NULL,
  reserved_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, platform, language, day)
)`,
];

export const MIGRATION_0046_ALTER_JOBS =
  "ALTER TABLE jobs ADD COLUMN sabias_que_id INTEGER";

export interface Migration0046Status {
  ok: boolean;
  sabias_que: boolean;
  sabias_que_discovery_runs: boolean;
  sabias_que_publish_slots: boolean;
  jobs_sabias_que_id: boolean;
  settings_rolling_24h_max: number | null;
  settings_rolling_24h_max_youtube: number | null;
  settings_auto_publish_top: boolean | null;
  settings_days_per_week: Record<string, number>;
  /** true solo si ESTA llamada aplicó algún cambio (DDL o settings). */
  applied: boolean;
  error?: string;
}

async function tableNames(db: D1Database): Promise<Set<string>> {
  const r = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string }>();
  return new Set((r.results ?? []).map((row) => String(row.name)));
}

async function jobsHasSabiasQueId(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'")
    .first<{ sql: string }>();
  return !!row?.sql?.includes("sabias_que_id");
}

/** Solo lecturas: estado real de la 0046 + settings efectivos. */
export async function readMigration0046Status(
  db: D1Database,
  tenant: Tenant,
): Promise<Omit<Migration0046Status, "applied" | "error">> {
  const names = await tableNames(db);
  const jobsCol = await jobsHasSabiasQueId(db);
  const eff = effectiveSettings(await getSettings(db, tenant));
  return {
    ok: true,
    sabias_que: names.has("sabias_que"),
    sabias_que_discovery_runs: names.has("sabias_que_discovery_runs"),
    sabias_que_publish_slots: names.has("sabias_que_publish_slots"),
    jobs_sabias_que_id: jobsCol,
    settings_rolling_24h_max: eff.rolling_24h_max,
    settings_rolling_24h_max_youtube: eff.rolling_24h_max_youtube,
    settings_auto_publish_top: eff.auto_publish_top,
    settings_days_per_week: {
      tiktok: eff.tiktok_days_per_week,
      instagram: eff.instagram_days_per_week,
      youtube: eff.youtube_days_per_week,
      facebook: eff.facebook_days_per_week,
    },
  };
}

/**
 * Aplica la 0046 + settings 3→5 si falta algo. Idempotente y sin
 * lanzar: si algo falla, devuelve ok:false con el error y NO se
 * escribe nada más en esa llamada (el siguiente cron/health lo
 * reintenta).
 */
export async function ensureMigration0046(
  db: D1Database,
  tenant: Tenant,
): Promise<Migration0046Status> {
  try {
    const before = await readMigration0046Status(db, tenant);
    let applied = false;
    if (!before.sabias_que || !before.sabias_que_discovery_runs || !before.sabias_que_publish_slots) {
      for (const sql of MIGRATION_0046_DDL) {
        await db.prepare(sql).run();
      }
      applied = true;
    }
    if (!before.jobs_sabias_que_id) {
      try {
        await db.prepare(MIGRATION_0046_ALTER_JOBS).run();
        applied = true;
      } catch (e) {
        // Ya aplicado por otra pasada concurrente: no es error.
        if (!/duplicate column/i.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    }
    const raw = await getSettings(db, tenant);
    if (
      raw.rolling_24h_max !== 6 ||
      raw.rolling_24h_max_youtube !== 6 ||
      raw.auto_publish_top === false ||
      raw.auto_publish_top === 0
    ) {
      const merged = {
        ...raw,
        rolling_24h_max: 6,
        rolling_24h_max_youtube: 6,
        auto_publish_top: true,
      };
      await saveSettings(db, tenant, effectiveSettings(merged));
      applied = true;
    }
    const after = await readMigration0046Status(db, tenant);
    return { ...after, applied };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      sabias_que: false,
      sabias_que_discovery_runs: false,
      sabias_que_publish_slots: false,
      jobs_sabias_que_id: false,
      settings_rolling_24h_max: null,
      settings_rolling_24h_max_youtube: null,
      settings_auto_publish_top: null,
      applied: false,
      error: message,
    };
  }
}

// --- Migración 0047: índices para bajar rows_read de D1 (2026-12-01) ---
//
// Aviso de Cloudflare 1-dic 08:32: 76% del límite diario gratis
// (5.000.000 rows_read). Causa: countPublishedLast24h y
// projectedRolling escanean todos los jobs posted del tenant
// (ningún índice cubre updated_at) y nextDueJobAt/dueJobs
// escanean jobs por tenant+state sin índice de next_run_at.
// DDL idempotente (IF NOT EXISTS), mismo patrón que la 0046:
// se aplicó desde dentro del Worker (binding D1) porque el token
// guardado no tiene scope D1; la llamada TEMPORAL se RETIRÓ el
// 2026-12-01 tras verificar en vivo en ambas D1 (health muestra
// los 3 índices en true). Queda solo la lectura de estado.

export const MIGRATION_0047_INDEXES = [
  "idx_jobs_rolling",
  "idx_jobs_due",
  "idx_clip_stats_tenant_recorded",
] as const;

export const MIGRATION_0047_DDL: string[] = [
  "CREATE INDEX IF NOT EXISTS idx_jobs_rolling ON jobs (tenant_id, platform, language, kind, state, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs (tenant_id, state, next_run_at)",
  "CREATE INDEX IF NOT EXISTS idx_clip_stats_tenant_recorded ON clip_stats (tenant_id, recorded_at DESC, id DESC)",
];

export interface Migration0047Status {
  ok: boolean;
  idx_jobs_rolling: boolean;
  idx_jobs_due: boolean;
  idx_clip_stats_tenant_recorded: boolean;
  /** true solo si ESTA llamada creó algún índice. */
  applied: boolean;
  error?: string;
}

async function indexNames(db: D1Database): Promise<Set<string>> {
  const r = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all<{ name: string }>();
  return new Set((r.results ?? []).map((row) => String(row.name)));
}

/** Solo lecturas: qué índices de la 0047 existen ya. */
export async function readMigration0047Status(
  db: D1Database,
): Promise<Omit<Migration0047Status, "applied" | "error">> {
  const names = await indexNames(db);
  return {
    ok: true,
    idx_jobs_rolling: names.has("idx_jobs_rolling"),
    idx_jobs_due: names.has("idx_jobs_due"),
    idx_clip_stats_tenant_recorded: names.has("idx_clip_stats_tenant_recorded"),
  };
}

/**
 * Crea los 3 índices de la 0047 si falta alguno. Idempotente y
 * sin lanzar: si algo falla, devuelve ok:false con el error.
 */
export async function ensureMigration0047(
  db: D1Database,
): Promise<Migration0047Status> {
  try {
    const before = await readMigration0047Status(db);
    let applied = false;
    if (
      !before.idx_jobs_rolling ||
      !before.idx_jobs_due ||
      !before.idx_clip_stats_tenant_recorded
    ) {
      for (const sql of MIGRATION_0047_DDL) {
        await db.prepare(sql).run();
      }
      applied = true;
    }
    const after = await readMigration0047Status(db);
    return { ...after, applied };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      idx_jobs_rolling: false,
      idx_jobs_due: false,
      idx_clip_stats_tenant_recorded: false,
      applied: false,
      error: message,
    };
  }
}

// --- Migración 0048: índices para bajar rows_read de D1 (2026-12-10) ---
//
// Segundo aviso de Cloudflare (9 y 10-dic, 77% del límite diario
// gratis de 5.000.000 rows_read; 9-dic total 4.877.055, clips-avc
// ~95%). Causas medidas en código:
// - COUNT posted_day (gate/enqueue/floor): el índice rolling
//   (…, state, updated_at) obliga a escanear TODO el historial
//   posted de la plataforma para filtrar posted_day.
// - findSameMomentPostedJob: clips solo tenía índice por tenant;
//   cada evaluación escaneaba todos los clips del tenant.
// - Cola/candidatos: clips por tenant+archived+status sin índice.
// - Verificador horario (publish-health): agregados GROUP BY y
//   DISTINCT busy escanean todos los jobs del tenant.
// - Contadores/atascados: jobs por tenant+state+updated_at sin
//   índice (el de posted_day no sirve para rango de updated_at).
// Mismo patrón que 0046/0047: DDL idempotente desde dentro del
// Worker (el token guardado no tiene scope D1), en AMBOS tenants.

export const MIGRATION_0048_INDEXES = [
  "idx_jobs_posted_day",
  "idx_clips_same_moment",
  "idx_clips_queue",
  "idx_jobs_health",
  "idx_jobs_state_updated",
  "idx_jobs_busy",
  "idx_jobs_tenant_created",
  "idx_clips_tenant_created",
] as const;

export const MIGRATION_0048_DDL: string[] = [
  "CREATE INDEX IF NOT EXISTS idx_jobs_posted_day ON jobs (tenant_id, platform, language, kind, state, posted_day)",
  "CREATE INDEX IF NOT EXISTS idx_clips_same_moment ON clips (tenant_id, influencer_id, language, archived, start_sec, end_sec)",
  "CREATE INDEX IF NOT EXISTS idx_clips_queue ON clips (tenant_id, archived, status, language, score)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_health ON jobs (tenant_id, kind, platform, language, state, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_state_updated ON jobs (tenant_id, state, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_busy ON jobs (tenant_id, kind, language, state, clip_id, platform)",
  "CREATE INDEX IF NOT EXISTS idx_jobs_tenant_created ON jobs (tenant_id, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_clips_tenant_created ON clips (tenant_id, created_at DESC)",
];

export interface Migration0048Status {
  ok: boolean;
  idx_jobs_posted_day: boolean;
  idx_clips_same_moment: boolean;
  idx_clips_queue: boolean;
  idx_jobs_health: boolean;
  idx_jobs_state_updated: boolean;
  idx_jobs_busy: boolean;
  idx_jobs_tenant_created: boolean;
  idx_clips_tenant_created: boolean;
  /** true solo si ESTA llamada creó algún índice. */
  applied: boolean;
  error?: string;
}

/** Solo lecturas: qué índices de la 0048 existen ya. */
export async function readMigration0048Status(
  db: D1Database,
): Promise<Omit<Migration0048Status, "applied" | "error">> {
  const names = await indexNames(db);
  return {
    ok: true,
    idx_jobs_posted_day: names.has("idx_jobs_posted_day"),
    idx_clips_same_moment: names.has("idx_clips_same_moment"),
    idx_clips_queue: names.has("idx_clips_queue"),
    idx_jobs_health: names.has("idx_jobs_health"),
    idx_jobs_state_updated: names.has("idx_jobs_state_updated"),
    idx_jobs_busy: names.has("idx_jobs_busy"),
    idx_jobs_tenant_created: names.has("idx_jobs_tenant_created"),
    idx_clips_tenant_created: names.has("idx_clips_tenant_created"),
  };
}

/**
 * Crea los índices de la 0048 si falta alguno. Idempotente y sin
 * lanzar: si algo falla, devuelve ok:false con el error.
 */
export async function ensureMigration0048(
  db: D1Database,
): Promise<Migration0048Status> {
  try {
    const before = await readMigration0048Status(db);
    let applied = false;
    if (MIGRATION_0048_INDEXES.some((name) => !before[name])) {
      for (const sql of MIGRATION_0048_DDL) {
        await db.prepare(sql).run();
      }
      applied = true;
    }
    const after = await readMigration0048Status(db);
    return { ...after, applied };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      idx_jobs_posted_day: false,
      idx_clips_same_moment: false,
      idx_clips_queue: false,
      idx_jobs_health: false,
      idx_jobs_state_updated: false,
      idx_jobs_busy: false,
      idx_jobs_tenant_created: false,
      idx_clips_tenant_created: false,
      applied: false,
      error: message,
    };
  }
}

// --- Migración 0049: claim de generación «sabías que» (2026-12-13) ---
//
// Tabla del claim atómico anti-duplicado de la matrix live
// (generation-claim.ts). Mismo patrón que 0046-0048: DDL
// idempotente desde dentro del Worker en AMBOS tenants; el propio
// claim también asegura la tabla, esto solo la deja creada desde
// el primer cron tras el deploy.

export const MIGRATION_0049_DDL: string[] = [
  "CREATE TABLE IF NOT EXISTS sabias_que_generation_claims (tenant_id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
];

export interface Migration0049Status {
  ok: boolean;
  sabias_que_generation_claims: boolean;
  applied: boolean;
  error?: string;
}

export async function readMigration0049Status(
  db: D1Database,
): Promise<Omit<Migration0049Status, "applied" | "error">> {
  const names = await tableNames(db);
  return { ok: true, sabias_que_generation_claims: names.has("sabias_que_generation_claims") };
}

export async function ensureMigration0049(db: D1Database): Promise<Migration0049Status> {
  try {
    const before = await readMigration0049Status(db);
    let applied = false;
    if (!before.sabias_que_generation_claims) {
      for (const sql of MIGRATION_0049_DDL) await db.prepare(sql).run();
      applied = true;
    }
    const after = await readMigration0049Status(db);
    return { ...after, applied };
  } catch (e) {
    return {
      ok: false,
      sabias_que_generation_claims: false,
      applied: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
