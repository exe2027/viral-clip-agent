// Decisiones usuario 2026-12-11: B) mezcla 3+3 fijo por
// canal/día con fallback registrado, c) alerta Telegram solo si
// un canal proyecta cerrar <6 (dedupe 6 h) + informe diario,
// visibilidad pública post-publicación (posted no visible no
// cuenta). SQLite real (bun:sqlite), sin red: fetch falso.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { D1Database, Env } from "../src/cloudflare";
import {
  channelMixCounts,
  checkDailyMix,
  maybeAlertProjectedBelowSix,
  maybeSendMixDailyReport,
  mixDecision,
  projectDayClose,
  type MixAlertChannel,
} from "../src/daily-mix";
import {
  checkPostedVisibility,
  classifyVisibilityResponse,
} from "../src/visibility";
import { countPublishedLast24h, effectiveSettings, santiagoDayKeyMs, santiagoWallToUtcMs } from "../src/db";
import { computePublishHealth, mixAlertChannels } from "../src/publish-health";

class Stmt {
  constructor(private db: Database, private sql: string, private params: unknown[] = []) {}
  bind(...v: unknown[]): Stmt { return new Stmt(this.db, this.sql, v); }
  async first<T>(): Promise<T | null> {
    return (this.db.query(this.sql).get(...(this.params as [])) as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: this.db.query(this.sql).all(...(this.params as [])) as T[], success: true, meta: {} };
  }
  async run(): Promise<{ results: never[]; success: boolean; meta: { changes: number; last_row_id: number } }> {
    const info = this.db.query(this.sql).run(...(this.params as []));
    return { results: [], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
  }
}

function makeDb(): { d1: D1Database; raw: Database } {
  const raw = new Database(":memory:");
  raw.exec(`CREATE TABLE settings (tenant_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE worker_events (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL);
    CREATE TABLE event_counters (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, tenant_id TEXT, kind TEXT, message TEXT, window_start INTEGER, first_at INTEGER, last_at INTEGER, count INTEGER);
    CREATE TABLE telegram_links (chat_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, linked_at INTEGER NOT NULL, last_sent_day TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, clip_id INTEGER, sabias_que_id INTEGER,
      platform TEXT, language TEXT NOT NULL DEFAULT 'es', state TEXT NOT NULL, posted_day TEXT, next_run_at INTEGER,
      evidence_url TEXT, deleted_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE clips (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es', archived INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'aprobado', video_r2_key TEXT NOT NULL DEFAULT 'clips/x.mp4', publish_blocked INTEGER NOT NULL DEFAULT 0,
      score INTEGER NOT NULL DEFAULT 90, influencer_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0,
      start_sec INTEGER NOT NULL DEFAULT 0, end_sec INTEGER NOT NULL DEFAULT 30, game TEXT NOT NULL DEFAULT 'GTA VI',
      preview_seen INTEGER NOT NULL DEFAULT 1, subtitles_complete INTEGER NOT NULL DEFAULT 1, seo_overrides TEXT NOT NULL DEFAULT '[]',
      viral TEXT NOT NULL DEFAULT '{"seo_scores":{"tiktok":90,"youtube_shorts":90,"instagram_reels":90,"facebook_reels":90},"quality_gate":{"decision":"aprobado","pasa":true,"gate_version":2,"contenido_principal":"gameplay","gameplay_verificado":true,"influencer_visible":true,"caption_verificado":true}}');
    CREATE TABLE influencers (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, permission INTEGER, active INTEGER);
    CREATE TABLE sabias_que (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, idioma TEXT NOT NULL DEFAULT 'es', estado TEXT NOT NULL DEFAULT 'listo',
      video_r2_key TEXT NOT NULL DEFAULT 'sq/x.mp4', verificacion TEXT NOT NULL DEFAULT 'plano a plano ok', platforms TEXT NOT NULL DEFAULT '[]',
      seo_score INTEGER, score INTEGER NOT NULL DEFAULT 90, tema TEXT NOT NULL DEFAULT 'GTA 6 dato', seo_title TEXT NOT NULL DEFAULT 'GTA 6 dato',
      seo_description TEXT NOT NULL DEFAULT 'desc', seo_tags TEXT NOT NULL DEFAULT '#GTA6', tipo TEXT NOT NULL DEFAULT 'dato_curioso',
      fuente_autor TEXT NOT NULL DEFAULT 'autor', fuente_url TEXT NOT NULL DEFAULT 'https://example.com/x', fuente_credito TEXT NOT NULL DEFAULT 'Fuente',
      guion TEXT NOT NULL DEFAULT 'guion', voz TEXT NOT NULL DEFAULT 'nandez', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE api_accounts (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, platform TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es',
      label TEXT NOT NULL DEFAULT 'cuenta', credential TEXT NOT NULL DEFAULT '', credential_enc TEXT NOT NULL DEFAULT 'v1:x',
      extra TEXT NOT NULL DEFAULT '', extra_enc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'ok', note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, verify_ok INTEGER NOT NULL DEFAULT 1, verify_message TEXT NOT NULL DEFAULT '',
      first_published_at INTEGER, published_count INTEGER NOT NULL DEFAULT 100, strikes INTEGER NOT NULL DEFAULT 0,
      maturity TEXT NOT NULL DEFAULT 'establecida', maturity_checked_day TEXT);`);
  const d1 = { prepare: (sql: string) => new Stmt(raw, sql) } as unknown as D1Database;
  return { d1, raw };
}

const NOW = santiagoWallToUtcMs("2026-12-11", "10:00");
const DAY = "2026-12-11";
const eff = effectiveSettings({});

function seedJob(raw: Database, kind: string, state: string, extra: Record<string, unknown> = {}): number {
  const cols = { tenant_id: "sebastian", kind, platform: "tiktok", language: "es", state, posted_day: state === "posted" ? DAY : null, next_run_at: null, evidence_url: "https://www.tiktok.com/@x/video/1", deleted_at: null, updated_at: NOW - 3600_000, ...extra };
  const keys = Object.keys(cols);
  const info = raw.query(`INSERT INTO jobs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(cols) as []));
  return Number(info.lastInsertRowid);
}

describe("mezcla 3+3 pura", () => {
  test("bajo su mitad entra; sobre su mitad con material ajeno frena; sin material ajeno fallback", () => {
    expect(mixDecision({ own: 2, other: 0, otherPublishable: 3, queue: "clips" }).allowed).toBe(true);
    const blocked = mixDecision({ own: 3, other: 1, otherPublishable: 2, queue: "clips" });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("mezcla 3+3");
    const fb = mixDecision({ own: 3, other: 1, otherPublishable: 1, queue: "clips" });
    expect(fb).toEqual({ allowed: true, fallback: true, reason: null });
    expect(mixDecision({ own: 4, other: 2, otherPublishable: 0, queue: "sabias_que" }).allowed).toBe(false);
  });
  test("proyección de cierre respeta huecos 90 min y material", () => {
    const dayEnd = santiagoWallToUtcMs(DAY, "00:00") + 24 * 3600_000;
    const p = projectDayClose({ postedToday: 2, scheduledToday: 1, publishable: 10, nowMs: NOW, dayEndMs: dayEnd, lastPostedAtMs: NOW - 3600_000, lastScheduledAtMs: NOW + 3600_000 });
    expect(p.projectedClose).toBe(6);
    const late = projectDayClose({ postedToday: 2, scheduledToday: 0, publishable: 10, nowMs: santiagoWallToUtcMs(DAY, "22:00"), dayEndMs: dayEnd, lastPostedAtMs: null, lastScheduledAtMs: null });
    expect(late.extraSlots).toBe(2);
    expect(late.projectedClose).toBe(4);
    const noMaterial = projectDayClose({ postedToday: 2, scheduledToday: 1, publishable: 0, nowMs: NOW, dayEndMs: dayEnd, lastPostedAtMs: null, lastScheduledAtMs: null });
    expect(noMaterial.projectedClose).toBe(3);
  });
});

describe("mezcla 3+3 en D1", () => {
  test("3 clips en el día + sabías que con material: el 4º clip frena", async () => {
    const { d1, raw } = makeDb();
    for (let i = 0; i < 3; i++) seedJob(raw, "publish", "scheduled", { next_run_at: NOW + i * 3600_000 });
    for (let i = 1; i <= 3; i++) raw.query("INSERT INTO sabias_que (id, tenant_id) VALUES (?, 'sebastian')").run(i);
    const r = await checkDailyMix(d1, "sebastian", "clips", "tiktok", "es", DAY, NOW, eff);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("sabías que");
  });
  test("sin material sabías que: fallback permitido y registrado", async () => {
    const { d1, raw } = makeDb();
    for (let i = 0; i < 3; i++) seedJob(raw, "publish", "posted");
    const r = await checkDailyMix(d1, "sebastian", "clips", "tiktok", "es", DAY, NOW, eff);
    expect(r.allowed).toBe(true);
    expect(r.fallback).toBe(true);
    const ev = raw.query("SELECT kind, message FROM worker_events").all() as Array<{ kind: string; message: string }>;
    expect(ev.some((e) => e.kind === "mezcla_3_3" && e.message.includes("fallback"))).toBe(true);
  });
  test("simétrico: 3 sabías que + clips con material frena el 4º sabías que", async () => {
    const { d1, raw } = makeDb();
    for (let i = 0; i < 3; i++) seedJob(raw, "publish_sabias_que", "posted");
    for (let i = 1; i <= 3; i++) raw.query("INSERT INTO clips (id, tenant_id) VALUES (?, 'sebastian')").run(i);
    const r = await checkDailyMix(d1, "sebastian", "sabias_que", "tiktok", "es", DAY, NOW, eff);
    expect(r.allowed).toBe(false);
  });
  test("posted no visible (deleted_at) no cuenta en mezcla ni rolling", async () => {
    const { d1, raw } = makeDb();
    seedJob(raw, "publish", "posted");
    seedJob(raw, "publish", "posted", { deleted_at: NOW });
    seedJob(raw, "publish_sabias_que", "posted");
    const counts = await channelMixCounts(d1, "sebastian", "tiktok", "es", DAY, NOW);
    expect(counts.clips).toBe(1);
    expect(counts.sabias_que).toBe(1);
    const rolling = await countPublishedLast24h(d1, "sebastian", "tiktok", "es", "all", NOW);
    expect(rolling.count).toBe(2);
  });
});

describe("visibilidad pública", () => {
  test("clasificación: oEmbed 404 invisible, login IG desconocido, 200 visible", () => {
    expect(classifyVisibilityResponse({ platform: "youtube_shorts", status: 404, body: "" })).toBe("invisible");
    expect(classifyVisibilityResponse({ platform: "tiktok", status: 403, body: "" })).toBe("invisible");
    expect(classifyVisibilityResponse({ platform: "instagram_reels", status: 200, body: "log in", finalUrl: "https://www.instagram.com/accounts/login/" })).toBe("unknown");
    expect(classifyVisibilityResponse({ platform: "instagram_reels", status: 200, body: "Sorry, this page isn't available." })).toBe("invisible");
    expect(classifyVisibilityResponse({ platform: "youtube_shorts", status: 200, body: "{}" })).toBe("visible");
    expect(classifyVisibilityResponse({ platform: "tiktok", status: 500, body: "" })).toBe("unknown");
  });
  test("marca deleted_at solo invisible definitivo y deja evento", async () => {
    const { d1, raw } = makeDb();
    const dead = seedJob(raw, "publish", "posted", { clip_id: 7, evidence_url: "https://www.tiktok.com/@x/video/dead" });
    const alive = seedJob(raw, "publish", "posted", { clip_id: 8, evidence_url: "https://www.tiktok.com/@x/video/alive" });
    const fetchFn = (async (url: string) =>
      new Response("{}", { status: String(url).includes("dead") ? 404 : 200 })) as typeof fetch;
    const r = await checkPostedVisibility(d1, "sebastian", NOW, fetchFn);
    expect(r.invisible.map((i) => i.jobId)).toEqual([dead]);
    const rows = raw.query("SELECT id, deleted_at FROM jobs ORDER BY id").all() as Array<{ id: number; deleted_at: number | null }>;
    expect(rows.find((x) => x.id === dead)?.deleted_at).toBe(NOW);
    expect(rows.find((x) => x.id === alive)?.deleted_at).toBeNull();
    const ev = raw.query("SELECT message FROM worker_events WHERE kind = 'visibilidad'").all() as Array<{ message: string }>;
    expect(ev[0]?.message).toContain("deja de contar");
  });
});

function alertChannel(projected: number): MixAlertChannel {
  return {
    platform: "tiktok", language: "es", label: "TikTok · español",
    projection: { postedToday: projected, scheduledToday: 0, publishable: 0, extraSlots: 5, projectedClose: projected, target: 6 },
    mix: { clips: 1, sabias_que: 1 }, reason: "sin material",
  };
}

describe("alerta Telegram <6 + informe diario", () => {
  test("proyecta 6: no alerta; proyecta 4: envía una vez y dedupe 6 h", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO telegram_links (chat_id, tenant_id, linked_at) VALUES ('123', 'sebastian', 0)").run();
    const env = { DB: d1, TELEGRAM_BOT_TOKEN: "test-token" } as unknown as Env;
    let sends = 0;
    const fetchFn = (async () => { sends++; return new Response("{}", { status: 200 }); }) as typeof fetch;
    expect((await maybeAlertProjectedBelowSix(env, "sebastian", [alertChannel(6)], NOW, fetchFn)).via).toBe("none");
    expect(sends).toBe(0);
    const r1 = await maybeAlertProjectedBelowSix(env, "sebastian", [alertChannel(4)], NOW, fetchFn);
    expect(r1.via).toBe("telegram");
    const r2 = await maybeAlertProjectedBelowSix(env, "sebastian", [alertChannel(4)], NOW + 3600_000, fetchFn);
    expect(r2.via).toBe("duplicate");
    expect(sends).toBe(1);
    // Pasadas 6 h vuelve a avisar si sigue bajo 6.
    const r3 = await maybeAlertProjectedBelowSix(env, "sebastian", [alertChannel(4)], NOW + 6 * 3600_000 + 1000, fetchFn);
    expect(r3.via).toBe("telegram");
    expect(sends).toBe(2);
  });
  test("sin token degrada a log+evento sin romper", async () => {
    const { d1, raw } = makeDb();
    const env = { DB: d1 } as unknown as Env;
    const r = await maybeAlertProjectedBelowSix(env, "sebastian", [alertChannel(2)], NOW);
    expect(r.via).toBe("log");
    const ev = raw.query("SELECT COUNT(*) AS n FROM worker_events WHERE kind = 'alerta_6dia'").get() as { n: number };
    expect(ev.n).toBe(1);
  });
  test("informe diario solo 23:40 y una vez por día", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO telegram_links (chat_id, tenant_id, linked_at) VALUES ('123', 'sebastian', 0)").run();
    const env = { DB: d1, TELEGRAM_BOT_TOKEN: "test-token" } as unknown as Env;
    let sends = 0;
    const fetchFn = (async () => { sends++; return new Response("{}", { status: 200 }); }) as typeof fetch;
    const channels = [{ ...alertChannel(6), bloqueo: null }];
    expect(await maybeSendMixDailyReport(env, "sebastian", NOW, channels, fetchFn)).toBeNull();
    const at2340 = santiagoWallToUtcMs(DAY, "23:40");
    expect((await maybeSendMixDailyReport(env, "sebastian", at2340, channels, fetchFn))?.via).toBe("telegram");
    expect((await maybeSendMixDailyReport(env, "sebastian", at2340 + 600_000, channels, fetchFn))?.via).toBe("duplicate");
    expect(sends).toBe(1);
  });
});

describe("verificador: proyección de día", () => {
  test("computePublishHealth trae day.mix y proyección; invisible no cuenta", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO api_accounts (id, tenant_id, platform, language, first_published_at) VALUES (1, 'sebastian', 'tiktok', 'es', ?)").run(NOW - 40 * 86400_000);
    seedJob(raw, "publish", "posted");
    seedJob(raw, "publish", "posted", { deleted_at: NOW });
    seedJob(raw, "publish_sabias_que", "posted");
    seedJob(raw, "publish", "scheduled", { next_run_at: NOW + 3600_000 });
    const health = await computePublishHealth(d1, "sebastian", NOW);
    expect(health.day_data_ok).toBe(true);
    const ch = health.channels.find((c) => c.platform === "tiktok");
    expect(ch?.day.mix).toEqual({ clips: 1, sabias_que: 1 });
    expect(ch?.day.posted_today).toBe(2);
    expect(ch?.day.scheduled_today).toBe(1);
    expect(ch?.day.projection.target).toBe(6);
    // Sin material publicable: proyecta 3 < 6 y entra en alerta.
    expect(ch?.day.projection.projectedClose).toBe(3);
    expect(mixAlertChannels(health).map((c) => c.platform)).toContain("tiktok");
    expect(santiagoDayKeyMs(NOW)).toBe(DAY);
  });
});
