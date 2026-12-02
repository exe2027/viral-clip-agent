// Tests de la auto-migración 0047 desde dentro del Worker
// (self-migrate.ts, 2026-12-01): índices idx_jobs_rolling,
// idx_jobs_due e idx_clip_stats_tenant_recorded, idempotentes,
// y estado de solo lectura. Sin red real ni D1 real: StubD1 en
// memoria que simula sqlite_master (type='index'), CREATE INDEX
// y su registro.
import { describe, expect, test } from "bun:test";
import {
  MIGRATION_0047_DDL,
  MIGRATION_0047_INDEXES,
  ensureMigration0047,
  readMigration0047Status,
} from "../src/self-migrate";

type Row = Record<string, unknown>;

/** StubD1 mínimo para self-migrate 0047: índices en sqlite_master. */
class StubD1 {
  indexes = new Set<string>();

  prepare(sql: string) {
    const self = this;
    const stmt = {
      bind(..._args: unknown[]) {
        return {
          first: async (): Promise<Row | null> => null,
          all: async (): Promise<{ results: Row[] }> => stmtAll(sql),
          run: async (): Promise<Row> => stmtRun(sql),
        };
      },
      first: async (): Promise<Row | null> => null,
      all: async (): Promise<{ results: Row[] }> => stmtAll(sql),
      run: async (): Promise<Row> => stmtRun(sql),
    };
    function stmtAll(s: string): { results: Row[] } {
      if (s.includes("FROM sqlite_master") && s.includes("type = 'index'")) {
        return { results: [...self.indexes].map((name) => ({ name })) };
      }
      return { results: [] };
    }
    function stmtRun(s: string): Row {
      const up = s.toUpperCase();
      if (up.startsWith("CREATE INDEX")) {
        const m = /CREATE INDEX IF NOT EXISTS (\w+)/i.exec(s);
        if (m) self.indexes.add(m[1]!);
        return { success: true };
      }
      return { success: true };
    }
    return stmt as unknown as import("../src/cloudflare").D1PreparedStatement;
  }
}

describe("ensureMigration0047", () => {
  test("base sin índices: crea los 3 y el estado los refleja", async () => {
    const db = new StubD1();
    const r = await ensureMigration0047(db as never);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(true);
    expect(r.idx_jobs_rolling).toBe(true);
    expect(r.idx_jobs_due).toBe(true);
    expect(r.idx_clip_stats_tenant_recorded).toBe(true);
  });

  test("segunda llamada: idempotente, no vuelve a aplicar nada", async () => {
    const db = new StubD1();
    await ensureMigration0047(db as never);
    const r = await ensureMigration0047(db as never);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(false);
    expect(r.idx_jobs_rolling).toBe(true);
  });

  test("un índice ya existe: aplica igual y el estado queda completo", async () => {
    const db = new StubD1();
    db.indexes.add("idx_jobs_due");
    const r = await ensureMigration0047(db as never);
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(true);
    expect(r.idx_jobs_rolling).toBe(true);
    expect(r.idx_jobs_due).toBe(true);
    expect(r.idx_clip_stats_tenant_recorded).toBe(true);
  });

  test("readMigration0047Status en base vacía: todo false", async () => {
    const db = new StubD1();
    const s = await readMigration0047Status(db as never);
    expect(s.ok).toBe(true);
    expect(s.idx_jobs_rolling).toBe(false);
    expect(s.idx_jobs_due).toBe(false);
    expect(s.idx_clip_stats_tenant_recorded).toBe(false);
  });

  test("el DDL cubre los 3 índices con sus columnas", () => {
    expect(MIGRATION_0047_INDEXES).toEqual([
      "idx_jobs_rolling",
      "idx_jobs_due",
      "idx_clip_stats_tenant_recorded",
    ]);
    const joined = MIGRATION_0047_DDL.join("\n");
    expect(joined).toContain(
      "CREATE INDEX IF NOT EXISTS idx_jobs_rolling ON jobs (tenant_id, platform, language, kind, state, updated_at)",
    );
    expect(joined).toContain(
      "CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs (tenant_id, state, next_run_at)",
    );
    expect(joined).toContain(
      "CREATE INDEX IF NOT EXISTS idx_clip_stats_tenant_recorded ON clip_stats (tenant_id, recorded_at DESC, id DESC)",
    );
  });
});
