// Tests del dedup DE MOMENTO dentro del tenant (regla 2026-11-30
// 13:19): el mismo momento (mismo streamer + mismo origen +
// ventanas solapadas ±5 s + mismo idioma) no entra dos veces en la
// Cola del mismo tenant; y el mismo "sabías que" (misma fuente +
// mismo idioma) tampoco. El dedup ENTRE tenants lo hace el cerebro
// (el Worker no ve la D1 del otro tenant).
// Sin red, sin D1 real: SQLite real en memoria (bun:sqlite).
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { D1Database } from "../src/cloudflare";
import { findSameMomentPostedJob } from "../src/jobs";
import {
  countPublishedLast24h,
  createClip,
  findSabiasQueBySource,
  findSameMomentClip,
  type NewClip,
} from "../src/db";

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

function makeDb(): { d1: D1Database; raw: Database } {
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
      "language TEXT NOT NULL DEFAULT 'es', source_key TEXT DEFAULT '', " +
      "archived INTEGER NOT NULL DEFAULT 0, " +
      "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  );
  raw.exec(
    "CREATE TABLE sabias_que (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, " +
      "tema TEXT NOT NULL, tipo TEXT NOT NULL, idioma TEXT NOT NULL, " +
      "fuente_autor TEXT NOT NULL DEFAULT '', fuente_url TEXT NOT NULL DEFAULT '', " +
      "fuente_credito TEXT NOT NULL DEFAULT '', guion TEXT NOT NULL DEFAULT '', " +
      "voz TEXT NOT NULL DEFAULT 'nandez', estado TEXT NOT NULL DEFAULT 'borrador', " +
      "video_r2_key TEXT NOT NULL DEFAULT '', verificacion TEXT NOT NULL DEFAULT '', " +
      "seo_title TEXT NOT NULL DEFAULT '', seo_description TEXT NOT NULL DEFAULT '', " +
      "seo_tags TEXT NOT NULL DEFAULT '', score INTEGER NOT NULL DEFAULT 0, " +
      "seo_score INTEGER, platforms TEXT NOT NULL DEFAULT '[]', " +
      "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  );
  raw.exec(
    "CREATE TABLE jobs (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, " +
      "clip_id INTEGER NOT NULL, platform TEXT NOT NULL, " +
      "language TEXT NOT NULL DEFAULT 'es', " +
      "kind TEXT NOT NULL DEFAULT 'publish', " +
      "state TEXT NOT NULL, posted_day TEXT, " +
      "updated_at INTEGER NOT NULL DEFAULT 0)",
  );
  const d1 = { prepare: (sql: string) => new SqliteStmt(raw, sql) } as unknown as D1Database;
  return { d1, raw };
}

function clipData(over: Partial<NewClip> = {}): NewClip {
  return {
    source_id: 123,
    influencer_id: 7,
    title: "Rubius se ríe",
    start_sec: 100,
    end_sec: 140,
    score: 80,
    reason: "test",
    subtitle_style: "tiktok",
    seo_title: "",
    seo_description: "",
    seo_tags: "",
    thumb_text: "",
    platforms: "[]",
    scheduled_for: null,
    publish_blocked: 0,
    needs_human_transcription: 0,
    subtitles_complete: 1,
    game: "GTA VI",
    language: "es",
    source_key: "",
    viral: "{}",
    ...over,
  };
}

describe("findSameMomentClip", () => {
  test("mismo momento exacto: lo encuentra", async () => {
    const { d1 } = makeDb();
    const created = await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(d1, "sebastian", clipData());
    expect(dup?.id).toBe(created.id);
  });

  test("pico desplazado 3 s (dentro de ±5 s): lo encuentra", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ start_sec: 103, end_sec: 143 }));
    expect(dup).not.toBeNull();
  });

  test("ventana que no se solapa: no es duplicado", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ start_sec: 200, end_sec: 240 }));
    expect(dup).toBeNull();
  });

  test("otro streamer: no es duplicado", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ influencer_id: 9 }));
    expect(dup).toBeNull();
  });

  test("otro idioma: no es duplicado (ES y EN son vídeos distintos)", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ language: "en" }));
    expect(dup).toBeNull();
  });

  test("otro VOD: no es duplicado", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData());
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ source_id: 999 }));
    expect(dup).toBeNull();
  });

  test("sin fuente en un lado: no dedupa (fail-open)", async () => {
    const { d1 } = makeDb();
    await createClip(d1, "sebastian", clipData({ source_id: 0 }));
    const dup = await findSameMomentClip(
      d1, "sebastian", clipData({ source_id: 123 }));
    expect(dup).toBeNull();
  });

  test("clip archivado: no bloquea", async () => {
    const { d1, raw } = makeDb();
    const created = await createClip(d1, "sebastian", clipData());
    raw.exec(`UPDATE clips SET archived = 1 WHERE id = ${created.id}`);
    const dup = await findSameMomentClip(d1, "sebastian", clipData());
    expect(dup).toBeNull();
  });
});

describe("findSabiasQueBySource", () => {
  test("misma fuente + mismo idioma: lo encuentra", async () => {
    const { d1, raw } = makeDb();
    raw.exec(
      "INSERT INTO sabias_que (tenant_id, tema, tipo, idioma, fuente_url, created_at, updated_at) " +
        "VALUES ('sebastian', 'El búnker', 'secreto', 'es', 'https://example.com/v', 1, 1)",
    );
    const dup = await findSabiasQueBySource(d1, "sebastian", "https://example.com/v", "es");
    expect(dup?.tema).toBe("El búnker");
    expect(await findSabiasQueBySource(d1, "sebastian", "https://example.com/v", "en")).toBeNull();
    expect(await findSabiasQueBySource(d1, "sebastian", "https://example.com/otro", "es")).toBeNull();
    expect(await findSabiasQueBySource(d1, "kaez", "https://example.com/v", "es")).toBeNull();
  });
});

describe("findSameMomentPostedJob (dedup de momento en la creación de jobs)", () => {
  function postJob(raw: { exec: (sql: string) => void }, clipId: number, platform: string, state = "posted") {
    raw.exec(
      `INSERT INTO jobs (tenant_id, clip_id, platform, state, posted_day, updated_at) ` +
        `VALUES ('sebastian', ${clipId}, '${platform}', '${state}', '2026-11-30', 1000)`,
    );
  }

  test("otro clip del mismo momento ya publicado en la plataforma: lo encuentra", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    const dup = await createClip(d1, "sebastian", clipData({ title: "duplicado" }));
    postJob(raw, dup.id, "youtube_shorts");
    const found = await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts");
    expect(found?.clip.id).toBe(dup.id);
    expect(found?.job.state).toBe("posted");
  });

  test("el propio clip publicado no se bloquea a sí mismo (republicación)", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    postJob(raw, original.id, "youtube_shorts");
    expect(await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts")).toBeNull();
  });

  test("duplicado solo programado (no posted): no frena", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    const dup = await createClip(d1, "sebastian", clipData({ title: "duplicado" }));
    postJob(raw, dup.id, "youtube_shorts", "scheduled");
    expect(await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts")).toBeNull();
  });

  test("duplicado publicado en OTRA plataforma: no frena en esta", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    const dup = await createClip(d1, "sebastian", clipData({ title: "duplicado" }));
    postJob(raw, dup.id, "tiktok");
    expect(await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts")).toBeNull();
    expect((await findSameMomentPostedJob(d1, "sebastian", original, "tiktok"))?.clip.id).toBe(dup.id);
  });

  test("dos duplicados: el primero sin publicar no tapa al segundo publicado", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    await createClip(d1, "sebastian", clipData({ title: "dup sin publicar" }));
    const dup2 = await createClip(d1, "sebastian", clipData({ title: "dup publicado", start_sec: 102, end_sec: 142 }));
    postJob(raw, dup2.id, "youtube_shorts");
    const found = await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts");
    expect(found?.clip.id).toBe(dup2.id);
  });

  test("momento distinto: no es duplicado", async () => {
    const { d1, raw } = makeDb();
    const original = await createClip(d1, "sebastian", clipData());
    const other = await createClip(d1, "sebastian", clipData({ title: "otro", start_sec: 200, end_sec: 240 }));
    postJob(raw, other.id, "youtube_shorts");
    expect(await findSameMomentPostedJob(d1, "sebastian", original, "youtube_shorts")).toBeNull();
  });
});

describe("countPublishedLast24h (función única de conteo rolling)", () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 3600 * 1000;

  function seedJob(raw: { exec: (sql: string) => void }, over: Record<string, unknown>) {
    const row = {
      tenant_id: "sebastian", clip_id: 1, platform: "youtube_shorts",
      language: "es", kind: "publish", state: "posted",
      posted_day: "2026-11-30", updated_at: NOW - HOUR, ...over,
    };
    raw.exec(
      `INSERT INTO jobs (tenant_id, clip_id, platform, language, kind, state, posted_day, updated_at) ` +
        `VALUES ('${row.tenant_id}', ${row.clip_id}, '${row.platform}', '${row.language}', '${row.kind}', '${row.state}', '${row.posted_day}', ${row.updated_at})`,
    );
  }

  test("cuenta solo posted de la cola en la ventana de 24 h", async () => {
    const { d1, raw } = makeDb();
    seedJob(raw, {});
    seedJob(raw, { clip_id: 2, updated_at: NOW - 2 * HOUR });
    seedJob(raw, { clip_id: 3, updated_at: NOW - 25 * HOUR }); // fuera de ventana
    seedJob(raw, { clip_id: 4, state: "scheduled" }); // no posted
    seedJob(raw, { clip_id: 5, kind: "publish_sabias_que" }); // otra cola
    seedJob(raw, { clip_id: 6, platform: "tiktok" }); // otra plataforma
    seedJob(raw, { clip_id: 7, language: "en" }); // otro idioma
    seedJob(raw, { clip_id: 8, tenant_id: "kaez" }); // otro tenant
    const res = await countPublishedLast24h(d1, "sebastian", "youtube_shorts", "es", "publish", NOW);
    expect(res.count).toBe(2);
    expect(res.oldestAtMs).toBe(NOW - 2 * HOUR);
  });

  test("sin publicados: 0 y oldest null", async () => {
    const { d1 } = makeDb();
    const res = await countPublishedLast24h(d1, "sebastian", "youtube_shorts", "es", "publish", NOW);
    expect(res).toEqual({ count: 0, oldestAtMs: null });
  });

  test("asOfMs mueve la ventana (proyección B3: hasta el candidato)", async () => {
    const { d1, raw } = makeDb();
    seedJob(raw, { updated_at: NOW - 30 * 60 * 1000 });
    // Con asOf = NOW + 23 h, el publicado de hace 30 min sigue
    // dentro; con asOf = NOW - 2 h, queda fuera (futuro).
    const inside = await countPublishedLast24h(d1, "sebastian", "youtube_shorts", "es", "publish", NOW + 23 * HOUR);
    expect(inside.count).toBe(1);
    const outside = await countPublishedLast24h(d1, "sebastian", "youtube_shorts", "es", "publish", NOW - 2 * HOUR);
    expect(outside.count).toBe(0);
  });
});
