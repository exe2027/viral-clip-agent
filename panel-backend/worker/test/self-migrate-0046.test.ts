// Tests de la auto-migración 0046 desde dentro del Worker
// (self-migrate.ts, 2026-11-30): DDL idempotente, ALTER de jobs con
// "duplicate column" tolerado, settings 3→5 y auto_publish_top a
// true, y estado de solo lectura. Sin red real ni D1 real: StubD1
// en memoria que simula sqlite_master, CREATE/ALTER e INSERT de
// settings.
import { describe, expect, test } from "bun:test";
import {
  MIGRATION_0046_ALTER_JOBS,
  MIGRATION_0046_DDL,
  ensureMigration0046,
  readMigration0046Status,
} from "../src/self-migrate";

const TENANT = "sebastian" as const;

type Row = Record<string, unknown>;

/** StubD1 mínimo para self-migrate: sqlite_master, DDL, settings. */
class StubD1 {
  tables = new Set<string>(["settings", "jobs", "worker_state"]);
  jobsSql =
    "CREATE TABLE jobs (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL)";
  settings: Record<string, unknown> | null = null;

  prepare(sql: string) {
    const self = this;
    const stmt = {
      bind(...args: unknown[]) {
        return {
          first: async (): Promise<Row | null> => stmtFirst(sql, args),
          all: async (): Promise<{ results: Row[] }> => stmtAll(sql, args),
          run: async (): Promise<Row> => stmtRun(sql, args),
        };
      },
      first: async (): Promise<Row | null> => stmtFirst(sql, []),
      all: async (): Promise<{ results: Row[] }> => stmtAll(sql, []),
      run: async (): Promise<Row> => stmtRun(sql, []),
    };
    function stmtFirst(s: string, args: unknown[]): Row | null {
      if (s.includes("FROM sqlite_master") && s.includes("name = 'jobs'")) {
        return { sql: self.jobsSql };
      }
      if (s.includes("FROM settings")) {
        return self.settings ? { data: JSON.stringify(self.settings) } : null;
      }
      return null;
    }
    function stmtAll(s: string, _args: unknown[]): { results: Row[] } {
      if (s.includes("FROM sqlite_master")) {
        return { results: [...self.tables].map((name) => ({ name })) };
      }
      return { results: [] };
    }
    function stmtRun(s: string, args: unknown[]): Row {
      const up = s.toUpperCase();
      if (up.startsWith("CREATE TABLE")) {
        const m = /CREATE TABLE IF NOT EXISTS (\w+)/i.exec(s);
        if (m) self.tables.add(m[1]!);
        return { success: true };
      }
      if (up.startsWith("CREATE INDEX")) return { success: true };
      if (up.startsWith("ALTER TABLE")) {
        if (self.jobsSql.includes("sabias_que_id")) {
          throw new Error("duplicate column name: sabias_que_id");
        }
        self.jobsSql = self.jobsSql.replace(/\)\s*$/, ", sabias_que_id INTEGER)");
        return { success: true };
      }
      if (up.startsWith("INSERT INTO SETTINGS")) {
        self.settings = JSON.parse(String(args[1]));
        return { success: true };
      }
      return { success: true };
    }
    return stmt as unknown as import("../src/cloudflare").D1PreparedStatement;
  }
}

function freshDb(): StubD1 {
  const db = new StubD1();
  db.settings = {
    rolling_24h_max: 3,
    rolling_24h_max_youtube: 3,
    auto_publish_top: false,
    youtube_plan: 5,
  };
  return db;
}

describe("ensureMigration0046", () => {
  test("base sin 0046: crea las 3 tablas, la columna y sube settings a rolling 6", async () => {
    const db = freshDb();
    const r = await ensureMigration0046(db as never, TENANT);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(true);
    expect(r.sabias_que).toBe(true);
    expect(r.sabias_que_discovery_runs).toBe(true);
    expect(r.sabias_que_publish_slots).toBe(true);
    expect(r.jobs_sabias_que_id).toBe(true);
    expect(r.settings_rolling_24h_max).toBe(6);
    expect(r.settings_rolling_24h_max_youtube).toBe(6);
    expect(r.settings_auto_publish_top).toBe(true);
    // Lo guardado queda explícito en 6/true, no solo en efectivo.
    expect(db.settings?.rolling_24h_max).toBe(6);
    expect(db.settings?.auto_publish_top).toBe(true);
    // Las claves que no tocamos se conservan.
    expect(db.settings?.youtube_plan).toBe(6);
  });

  test("segunda llamada: idempotente, no vuelve a aplicar nada", async () => {
    const db = freshDb();
    await ensureMigration0046(db as never, TENANT);
    const r = await ensureMigration0046(db as never, TENANT);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(false);
    expect(r.sabias_que).toBe(true);
    expect(r.jobs_sabias_que_id).toBe(true);
  });

  test("tablas presentes pero columna jobs ausente: solo aplica el ALTER", async () => {
    const db = freshDb();
    db.tables.add("sabias_que");
    db.tables.add("sabias_que_discovery_runs");
    db.tables.add("sabias_que_publish_slots");
    const r = await ensureMigration0046(db as never, TENANT);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(true);
    expect(r.jobs_sabias_que_id).toBe(true);
  });

  test("settings ya en 6/true y tablas presentes: no escribe nada", async () => {
    const db = freshDb();
    db.tables.add("sabias_que");
    db.tables.add("sabias_que_discovery_runs");
    db.tables.add("sabias_que_publish_slots");
    db.jobsSql = db.jobsSql.replace(/\)\s*$/, ", sabias_que_id INTEGER)");
    db.settings = { rolling_24h_max: 6, rolling_24h_max_youtube: 6, auto_publish_top: true };
    const before = JSON.stringify(db.settings);
    const r = await ensureMigration0046(db as never, TENANT);
    expect(r.applied).toBe(false);
    expect(JSON.stringify(db.settings)).toBe(before);
  });

  test("readMigration0046Status refleja el efectivo antes de migrar", async () => {
    const db = freshDb();
    const s = await readMigration0046Status(db as never, TENANT);
    expect(s.sabias_que).toBe(false);
    expect(s.jobs_sabias_que_id).toBe(false);
    expect(s.settings_rolling_24h_max).toBe(6);
    expect(s.settings_auto_publish_top).toBe(false);
  });

  test("el DDL cubre las 3 tablas de 0046 y el ALTER de jobs", () => {
    const joined = MIGRATION_0046_DDL.join("\n");
    expect(joined).toContain("CREATE TABLE IF NOT EXISTS sabias_que (");
    expect(joined).toContain("CREATE TABLE IF NOT EXISTS sabias_que_discovery_runs (");
    expect(joined).toContain("CREATE TABLE IF NOT EXISTS sabias_que_publish_slots (");
    expect(joined).toContain("PRIMARY KEY (tenant_id, platform, language, day)");
    expect(MIGRATION_0046_ALTER_JOBS).toBe("ALTER TABLE jobs ADD COLUMN sabias_que_id INTEGER");
  });
});
