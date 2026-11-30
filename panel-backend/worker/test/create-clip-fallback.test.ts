// Tests del fallback de createClip sin source_key (2026-11-30):
// la migración 0044 nunca se aplicó a la D1 de kaez (7ce9af3c), así
// que POST /api/clips fallaba con "no column named source_key" y la
// copia de la Cola no encolaba nada. createClip debe reintentar el
// INSERT sin esa columna. Sin red, sin D1 real: SQLite real en
// memoria (bun:sqlite) con el esquema de clips de las migraciones
// base (0002 + 0005 viral + 0006 game + 0009 origin + 0012 tenant +
// 0014 subtítulos + 0019 language), con y sin 0044.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { D1Database } from "../src/cloudflare";
import { createClip, type NewClip } from "../src/db";

class SqliteStmt {
  constructor(
    private db: Database,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...values: unknown[]): SqliteStmt {
    return new SqliteStmt(this.db, this.sql, values);
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.query(this.sql).get(...(this.params as []));
    return (row as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: this.db.query(this.sql).all(...(this.params as [])) as T[], success: true, meta: {} };
  }
  async run(): Promise<{ results: never[]; success: boolean; meta: { changes?: number; last_row_id?: number } }> {
    const info = this.db.query(this.sql).run(...(this.params as []));
    return { results: [], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
  }
}

function makeClipsDb(withSourceKey: boolean): { d1: D1Database; raw: Database } {
  const raw = new Database(":memory:");
  raw.exec(
    "CREATE TABLE clips (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL DEFAULT 'sebastian', " +
      "source_id INTEGER, influencer_id INTEGER, title TEXT NOT NULL, " +
      "start_sec INTEGER NOT NULL DEFAULT 0, end_sec INTEGER NOT NULL DEFAULT 0, " +
      "score INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', " +
      "status TEXT NOT NULL DEFAULT 'en_carpeta', subtitle_style TEXT NOT NULL DEFAULT 'tiktok', " +
      "seo_title TEXT NOT NULL DEFAULT '', seo_description TEXT NOT NULL DEFAULT '', " +
      "seo_tags TEXT NOT NULL DEFAULT '', thumb_text TEXT NOT NULL DEFAULT '', " +
      "platforms TEXT NOT NULL DEFAULT '[]', scheduled_for TEXT, " +
      "publish_blocked INTEGER NOT NULL DEFAULT 0, needs_human_transcription INTEGER NOT NULL DEFAULT 0, " +
      "subtitles_complete INTEGER NOT NULL DEFAULT 0, game TEXT NOT NULL DEFAULT '', " +
      "origin TEXT NOT NULL DEFAULT 'vod', viral TEXT NOT NULL DEFAULT '{}', " +
      "language TEXT NOT NULL DEFAULT 'es'" +
      (withSourceKey ? ", source_key TEXT DEFAULT ''" : "") +
      ", created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  );
  const d1 = { prepare: (sql: string) => new SqliteStmt(raw, sql) } as unknown as D1Database;
  return { d1, raw };
}

const clipData: NewClip = {
  source_id: null,
  influencer_id: null,
  title: "GTA 6: El hype incontrolable de DjMaRiiO",
  start_sec: 10,
  end_sec: 40,
  score: 80,
  reason: "hype",
  subtitle_style: "tiktok",
  seo_title: "GTA 6 hype",
  seo_description: "",
  seo_tags: "[]",
  thumb_text: "",
  platforms: "[]",
  scheduled_for: null,
  publish_blocked: 0,
  needs_human_transcription: 0,
  subtitles_complete: 1,
  game: "GTA VI",
  origin: "live",
  language: "es",
  source_key: "NrNdw_Y6_bI",
  viral: "{}",
};

describe("createClip sin columna source_key (D1 kaez, sin migración 0044)", () => {
  test("reintenta sin source_key y crea el clip", async () => {
    const { d1, raw } = makeClipsDb(false);
    const row = await createClip(d1, "kaez", clipData);
    expect(row.id).toBeGreaterThan(0);
    expect(row.title).toBe(clipData.title);
    expect(row.status).toBe("en_carpeta");
    expect(raw.query("SELECT COUNT(*) AS n FROM clips").get() as { n: number }).toEqual({ n: 1 });
  });

  test("con source_key presente, la guarda como siempre", async () => {
    const { d1 } = makeClipsDb(true);
    const row = await createClip(d1, "kaez", clipData);
    expect(row.source_key).toBe("NrNdw_Y6_bI");
  });

  test("un error distinto de 'no column named source_key' se propaga sin reintento", async () => {
    let runs = 0;
    const fake = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            runs++;
            throw new Error("D1_ERROR: database is locked");
          },
          first: async () => null,
        }),
      }),
    } as unknown as D1Database;
    await expect(createClip(fake, "kaez", clipData)).rejects.toThrow("database is locked");
    expect(runs).toBe(1);
  });
});
