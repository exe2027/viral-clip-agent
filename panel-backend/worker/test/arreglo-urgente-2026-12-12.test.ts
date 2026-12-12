// Arreglo urgente AVC 2026-12-12:
// 1. panel-live exento del budget guard "restricted" (watchdog no);
//    dispatch suprimido por cuota/backoff/budget deja evento
//    deduplicado con motivo.
// 2. dispatchRetryAllowed: tras 3 fallos, backoff escalonado con
//    techo 2 h (no muere el resto del día).
// 3. enqueue sin api_account_id no crea job (nada de key cuenta 0).
// 4. Barrido reparador de huérfanos acotado (ambos kinds/tenants).
// 6. Visibilidad IG/FB: 200 genérico sin shortcode = unknown;
//    404 de URL fallback numérica no marca deleted.
// SQLite real (bun:sqlite), sin red: fetch falso.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { D1Database, Env } from "../src/cloudflare";
import {
  budgetGuardFromState,
  clearCurrentBudgetGuard,
  evaluateBudget,
  setCurrentBudgetGuard,
} from "../src/budget";
import type { ClipRow, SabiasQueRow } from "../src/db";
import {
  enqueuePublishJobs,
  enqueueSabiasQueJobs,
  repairOrphanPublishJobs,
} from "../src/enqueue";
import { dispatchCerebro, resetDispatchSuppressedLogState } from "../src/index";
import {
  dispatchRetryAllowed,
  dispatchRetryDelayMs,
  noteDispatchFailure,
  resetDispatchFailureState,
  resetQuotaBreakerState,
  tripQuotaBreaker,
  DISPATCH_RETRY_MAX_BACKOFF_MS,
} from "../src/retry";
import {
  checkPostedVisibility,
  classifyVisibilityResponse,
} from "../src/visibility";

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

const NOW = Date.now();

function makeDb(): { d1: D1Database; raw: Database } {
  const raw = new Database(":memory:");
  raw.exec(`CREATE TABLE settings (tenant_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE worker_events (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL);
    CREATE TABLE event_counters (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, tenant_id TEXT, kind TEXT, message TEXT, window_start INTEGER, first_at INTEGER, last_at INTEGER, count INTEGER);
    CREATE TABLE brain_tokens (token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, clip_id INTEGER, sabias_que_id INTEGER,
      platform TEXT, api_account_id INTEGER, state TEXT NOT NULL, idempotency_key TEXT UNIQUE, resume_data TEXT, platform_id TEXT,
      evidence_url TEXT, title TEXT NOT NULL DEFAULT '', caption TEXT NOT NULL DEFAULT '', r2_key TEXT,
      language TEXT NOT NULL DEFAULT 'es', posted_day TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
      retryable INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER, created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0, claimed_by TEXT, run_token TEXT, slot_day TEXT, manual INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER);
    CREATE TABLE clips (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es',
      status TEXT NOT NULL DEFAULT 'aprobado', publish_states TEXT NOT NULL DEFAULT '{}', published_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE api_accounts (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, platform TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es',
      label TEXT NOT NULL DEFAULT 'cuenta', credential TEXT NOT NULL DEFAULT '', credential_enc TEXT NOT NULL DEFAULT 'v1:x',
      extra TEXT NOT NULL DEFAULT '', extra_enc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'ok', note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, verify_ok INTEGER NOT NULL DEFAULT 1, verify_message TEXT NOT NULL DEFAULT '',
      first_published_at INTEGER, published_count INTEGER NOT NULL DEFAULT 100, strikes INTEGER NOT NULL DEFAULT 0,
      maturity TEXT NOT NULL DEFAULT 'establecida', maturity_checked_day TEXT);`);
  const d1 = { prepare: (sql: string) => new Stmt(raw, sql) } as unknown as D1Database;
  return { d1, raw };
}

function seedJob(raw: Database, extra: Record<string, unknown> = {}): number {
  const cols = {
    tenant_id: "sebastian", kind: "publish", clip_id: 1, sabias_que_id: null,
    platform: "instagram_reels", api_account_id: null, state: "draft",
    language: "es", next_run_at: null, created_at: NOW - 7200_000,
    updated_at: NOW - 3600_000, ...extra,
  };
  const keys = Object.keys(cols);
  const info = raw.query(`INSERT INTO jobs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(cols) as []));
  return Number(info.lastInsertRowid);
}

function seedAccount(raw: Database, extra: Record<string, unknown> = {}): number {
  const cols = {
    tenant_id: "sebastian", platform: "meta", language: "es",
    credential_enc: "v1:x", verify_ok: 1, ...extra,
  };
  const keys = Object.keys(cols);
  const info = raw.query(`INSERT INTO api_accounts (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
    .run(...(Object.values(cols) as []));
  return Number(info.lastInsertRowid);
}

function jobRow(raw: Database, id: number): Record<string, unknown> {
  return raw.query("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown>;
}

function events(raw: Database): Array<{ kind: string; message: string }> {
  return raw.query("SELECT kind, message FROM worker_events ORDER BY id").all() as Array<{ kind: string; message: string }>;
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  resetDispatchFailureState();
  resetQuotaBreakerState();
  resetDispatchSuppressedLogState();
  clearCurrentBudgetGuard();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  clearCurrentBudgetGuard();
  resetQuotaBreakerState();
  resetDispatchFailureState();
});

// ---------------------------------------------------------------------------
// 2. Backoff de dispatch con techo 2 h
// ---------------------------------------------------------------------------
describe("dispatchRetryAllowed 2026-12-12", () => {
  test("tras 3 fallos espera 15 min (no el resto del día); techo 2 h", () => {
    const t0 = Date.parse("2026-12-12T12:00:00Z");
    noteDispatchFailure("panel-live", t0);
    noteDispatchFailure("panel-live", t0);
    noteDispatchFailure("panel-live", t0);
    expect(dispatchRetryAllowed("panel-live", t0 + 14 * 60_000)).toBe(false);
    expect(dispatchRetryAllowed("panel-live", t0 + 16 * 60_000)).toBe(true);
    // 4.º fallo: 60 min; 5.º en adelante: techo de 2 h.
    expect(dispatchRetryDelayMs(4)).toBe(60 * 60_000);
    expect(dispatchRetryDelayMs(5)).toBe(DISPATCH_RETRY_MAX_BACKOFF_MS);
    expect(dispatchRetryDelayMs(50)).toBe(DISPATCH_RETRY_MAX_BACKOFF_MS);
    noteDispatchFailure("panel-live", t0 + 16 * 60_000);
    noteDispatchFailure("panel-live", t0 + 16 * 60_000);
    const last = t0 + 16 * 60_000;
    expect(dispatchRetryAllowed("panel-live", last + 119 * 60_000)).toBe(false);
    expect(dispatchRetryAllowed("panel-live", last + 121 * 60_000)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 1. dispatchCerebro: exención restricted + evento de suprimido
// ---------------------------------------------------------------------------
describe("dispatchCerebro budget/cuota/backoff", () => {
  function envFor(d1: D1Database): Env {
    return { DB: d1, TENANT: "sebastian", GITHUB_TOKEN: "token-test", GITHUB_REPO: "exe2027/viral-clip-agent" } as unknown as Env;
  }
  function mockFetchOk(): { calls: () => number } {
    let n = 0;
    globalThis.fetch = (async () => { n++; return new Response(null, { status: 204 }); }) as typeof fetch;
    return { calls: () => n };
  }
  const restricted = () => budgetGuardFromState(evaluateBudget(null, 36_000, "analytics", Date.now()));
  const essentialOnly = () => budgetGuardFromState(evaluateBudget(null, 46_000, "analytics", Date.now()));

  test("restricted: panel-live dispara, panel-watchdog se frena con evento deduplicado", async () => {
    const { d1, raw } = makeDb();
    const f = mockFetchOk();
    setCurrentBudgetGuard(restricted());
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(true);
    expect(f.calls()).toBe(1);
    expect(await dispatchCerebro(envFor(d1), "panel-watchdog", "sebastian")).toBe(false);
    expect(await dispatchCerebro(envFor(d1), "panel-watchdog", "sebastian")).toBe(false);
    expect(f.calls()).toBe(1);
    const suppressed = events(raw).filter((e) => e.message.includes("suprimido"));
    expect(suppressed.length).toBe(1);
    expect(suppressed[0]?.message).toContain("panel-watchdog");
    expect(suppressed[0]?.message).toContain("restricted");
  });

  test("essential-only: panel-live dispara igual (exención total), watchdog se frena", async () => {
    const { d1, raw } = makeDb();
    const f = mockFetchOk();
    setCurrentBudgetGuard(essentialOnly());
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(true);
    expect(f.calls()).toBe(1);
    expect(await dispatchCerebro(envFor(d1), "panel-watchdog", "sebastian")).toBe(false);
    expect(f.calls()).toBe(1);
    const suppressed = events(raw).filter((e) => e.message.includes("suprimido"));
    expect(suppressed.length).toBe(1);
    expect(suppressed[0]?.message).toContain("panel-watchdog");
  });

  test("cuota 7500: suprimido con evento deduplicado", async () => {
    const { d1, raw } = makeDb();
    const f = mockFetchOk();
    tripQuotaBreaker(Date.now());
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(false);
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(false);
    expect(f.calls()).toBe(0);
    const suppressed = events(raw).filter((e) => e.message.includes("suprimido"));
    expect(suppressed.length).toBe(1);
    expect(suppressed[0]?.message).toContain("7500");
  });

  test("backoff de reintentos: suprimido con evento deduplicado", async () => {
    const { d1, raw } = makeDb();
    const f = mockFetchOk();
    noteDispatchFailure("panel-live", Date.now());
    noteDispatchFailure("panel-live", Date.now());
    noteDispatchFailure("panel-live", Date.now());
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(false);
    expect(await dispatchCerebro(envFor(d1), "panel-live", "sebastian")).toBe(false);
    expect(f.calls()).toBe(0);
    const suppressed = events(raw).filter((e) => e.message.includes("suprimido"));
    expect(suppressed.length).toBe(1);
    expect(suppressed[0]?.message).toContain("backoff");
  });
});

// ---------------------------------------------------------------------------
// 3. Enqueue sin cuenta
// ---------------------------------------------------------------------------
describe("enqueue sin api_account_id", () => {
  const clip = {
    id: 1, tenant_id: "sebastian", language: "es", platforms: '["tiktok"]',
    viral: "{}", seo_tags: "", publish_states: "{}", status: "aprobado",
  } as unknown as ClipRow;
  const sq = {
    id: 7, tenant_id: "sebastian", idioma: "es", seo_title: "t",
    seo_description: "d", seo_tags: "", platforms: '["tiktok"]',
  } as unknown as SabiasQueRow;

  test("clips: sin cuenta no nace job ni key cuenta 0; con cuenta sí", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO clips (id, tenant_id) VALUES (1, 'sebastian')").run();
    const blocked: string[] = [];
    const none = await enqueuePublishJobs(d1, clip, {}, "t", "c", "clips/x.mp4", false, null, ["tiktok"], false, undefined, blocked);
    expect(none).toEqual([]);
    expect(blocked.join(" ")).toContain("sin cuenta verificada");
    expect((raw.query("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
    const created = await enqueuePublishJobs(d1, clip, { tiktok: 12 }, "t", "c", "clips/x.mp4", false, null, ["tiktok"]);
    expect(created.length).toBe(1);
    expect(created[0]?.api_account_id).toBe(12);
  });

  test("sabías que: sin cuenta no nace job; con cuenta sí", async () => {
    const { d1, raw } = makeDb();
    const blocked: string[] = [];
    const none = await enqueueSabiasQueJobs(d1, sq, {}, "t", "c", "sq/x.mp4", ["tiktok"], undefined, blocked);
    expect(none).toEqual([]);
    expect(blocked.join(" ")).toContain("sin cuenta verificada");
    expect((raw.query("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(0);
    const created = await enqueueSabiasQueJobs(d1, sq, { tiktok: 12 }, "t", "c", "sq/x.mp4", ["tiktok"]);
    expect(created.length).toBe(1);
    expect(created[0]?.api_account_id).toBe(12);
    expect(created[0]?.sabias_que_id).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// 4. Barrido reparador de huérfanos
// ---------------------------------------------------------------------------
describe("repairOrphanPublishJobs", () => {
  test("repara nulo/inexistente/otra-familia-idioma, escalona y descarta duplicado", async () => {
    const { d1, raw } = makeDb();
    const metaEs = seedAccount(raw, { id: 10, platform: "meta", language: "es" });
    const ytEn = seedAccount(raw, { id: 11, platform: "youtube", language: "en" });
    const a = seedJob(raw, { clip_id: 1, platform: "instagram_reels", api_account_id: null });
    const b = seedJob(raw, { clip_id: 3, platform: "instagram_reels", api_account_id: 999, state: "scheduled" });
    const c = seedJob(raw, {
      kind: "publish_sabias_que", clip_id: null, sabias_que_id: 7,
      platform: "youtube_shorts", language: "en", api_account_id: metaEs,
    });
    const dup = seedJob(raw, { clip_id: 6, platform: "facebook_reels", api_account_id: null });
    seedJob(raw, { clip_id: 6, platform: "facebook_reels", api_account_id: metaEs, state: "scheduled", next_run_at: NOW + 3600_000 });
    const r = await repairOrphanPublishJobs(d1, "sebastian", NOW);
    expect(r.repaired).toBe(3);
    expect(r.discarded).toBe(1);
    expect(jobRow(raw, a).api_account_id).toBe(metaEs);
    expect(jobRow(raw, a).state).toBe("scheduled");
    expect(jobRow(raw, a).next_run_at).toBe(NOW);
    // Segundo reparado del mismo canal: escalonado 15 min.
    expect(jobRow(raw, b).api_account_id).toBe(metaEs);
    expect(jobRow(raw, b).next_run_at).toBe(NOW + 15 * 60_000);
    expect(jobRow(raw, c).api_account_id).toBe(ytEn);
    expect(jobRow(raw, c).state).toBe("scheduled");
    expect(jobRow(raw, dup).state).toBe("failed");
    expect(String(jobRow(raw, dup).last_error)).toContain("hermano vivo");
    // Key recalculada con la cuenta real (no la de cuenta 0).
    expect(jobRow(raw, a).idempotency_key).toBeTruthy();
    expect(jobRow(raw, a).idempotency_key).not.toBe(jobRow(raw, b).idempotency_key);
  });

  test("sin cuenta verificada: draft con motivo preciso y sin bucle de escrituras", async () => {
    const { d1, raw } = makeDb();
    seedAccount(raw, { id: 12, platform: "tiktok", language: "es", verify_ok: 0 });
    const unverified = seedJob(raw, { clip_id: 4, platform: "tiktok", api_account_id: null, state: "scheduled" });
    const noAccount = seedJob(raw, { clip_id: 5, platform: "youtube_shorts", api_account_id: null, state: "scheduled" });
    const r1 = await repairOrphanPublishJobs(d1, "sebastian", NOW);
    expect(r1.blocked).toBe(2);
    expect(jobRow(raw, unverified).state).toBe("draft");
    expect(String(jobRow(raw, unverified).last_error)).toContain("sin verificar o sin credencial");
    expect(jobRow(raw, noAccount).state).toBe("draft");
    expect(String(jobRow(raw, noAccount).last_error)).toContain("sin cuenta youtube en es");
    const updatedAt = jobRow(raw, unverified).updated_at;
    // Segundo barrido: mismo motivo -> no reescribe (sin bucle).
    await repairOrphanPublishJobs(d1, "sebastian", NOW + 3600_000);
    expect(jobRow(raw, unverified).updated_at).toBe(updatedAt);
    // Cuando la cuenta se verifica, el barrido lo repara solo.
    raw.query("UPDATE api_accounts SET verify_ok = 1 WHERE id = 12").run();
    const r3 = await repairOrphanPublishJobs(d1, "sebastian", NOW + 7200_000);
    expect(r3.repaired).toBe(1);
    expect(jobRow(raw, unverified).state).toBe("scheduled");
    expect(jobRow(raw, unverified).api_account_id).toBe(12);
  });

  test("sin contenido (clip y sabías que nulos): descarte terminal, no huérfano eterno", async () => {
    const { d1, raw } = makeDb();
    seedAccount(raw, { id: 10, platform: "youtube", language: "es" });
    const orphan = seedJob(raw, { clip_id: null, sabias_que_id: null, platform: "youtube_shorts", api_account_id: null, state: "scheduled" });
    const r = await repairOrphanPublishJobs(d1, "sebastian", NOW);
    expect(r.discarded).toBe(1);
    expect(jobRow(raw, orphan).state).toBe("failed");
    expect(String(jobRow(raw, orphan).last_error)).toContain("sin contenido");
  });

  test("ambos tenants: la cuenta de sebastian no repara a kaez; acotado a 10", async () => {
    const { d1, raw } = makeDb();
    seedAccount(raw, { id: 10, tenant_id: "sebastian", platform: "meta", language: "es" });
    const kaezJob = seedJob(raw, { tenant_id: "kaez", clip_id: 1, platform: "instagram_reels", api_account_id: null });
    const r = await repairOrphanPublishJobs(d1, "kaez", NOW);
    expect(r.repaired).toBe(0);
    expect(r.blocked).toBe(1);
    expect(String(jobRow(raw, kaezJob).last_error)).toContain("para kaez");
    // Acotado: 12 huérfanos reparables, un ciclo procesa 10.
    for (let i = 0; i < 12; i++) seedJob(raw, { clip_id: 100 + i, platform: "instagram_reels", api_account_id: null });
    const r2 = await repairOrphanPublishJobs(d1, "sebastian", NOW);
    expect(r2.scanned).toBe(10);
    expect(r2.repaired).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// 6. Visibilidad IG/FB
// ---------------------------------------------------------------------------
describe("visibilidad IG/FB 2026-12-12", () => {
  test("200 genérico sin shortcode = unknown; con shortcode = visible", () => {
    const ig = "https://www.instagram.com/reel/ABC123xyz/";
    expect(classifyVisibilityResponse({ platform: "instagram_reels", status: 200, body: "<html>Instagram</html>", evidenceUrl: ig })).toBe("unknown");
    expect(classifyVisibilityResponse({ platform: "instagram_reels", status: 200, body: "<html>ABC123xyz</html>", evidenceUrl: ig })).toBe("visible");
    expect(classifyVisibilityResponse({ platform: "instagram_reels", status: 200, body: "<html>Instagram</html>" })).toBe("unknown");
    const fb = "https://www.facebook.com/reel/555111/";
    expect(classifyVisibilityResponse({ platform: "facebook_reels", status: 200, body: "<html>Facebook</html>", evidenceUrl: fb })).toBe("unknown");
    expect(classifyVisibilityResponse({ platform: "facebook_reels", status: 200, body: "<html>555111</html>", evidenceUrl: fb })).toBe("visible");
  });

  test("404 fallback numérico sin confirmación = unknown; shortcode real = invisible", () => {
    expect(classifyVisibilityResponse({
      platform: "instagram_reels", status: 404, body: "",
      evidenceUrl: "https://www.instagram.com/reel/12345678901234567/",
    })).toBe("unknown");
    expect(classifyVisibilityResponse({
      platform: "instagram_reels", status: 404, body: "Sorry, this page isn't available.",
      evidenceUrl: "https://www.instagram.com/reel/12345678901234567/",
    })).toBe("invisible");
    expect(classifyVisibilityResponse({
      platform: "instagram_reels", status: 404, body: "",
      evidenceUrl: "https://www.instagram.com/reel/ABC123xyz/",
    })).toBe("invisible");
    expect(classifyVisibilityResponse({
      platform: "facebook_reels", status: 404, body: "",
      evidenceUrl: "https://www.facebook.com/reel/555111/",
    })).toBe("unknown");
  });

  test("checkPostedVisibility no marca deleted el fallback numérico", async () => {
    const { d1, raw } = makeDb();
    const { santiagoDayKeyMs } = await import("../src/db");
    const day = santiagoDayKeyMs(NOW);
    const numeric = seedJob(raw, {
      clip_id: 1, platform: "instagram_reels", state: "posted", posted_day: day,
      evidence_url: "https://www.instagram.com/reel/12345678901234567/",
      updated_at: NOW - 3600_000,
    });
    const dead = seedJob(raw, {
      clip_id: 2, platform: "instagram_reels", state: "posted", posted_day: day,
      evidence_url: "https://www.instagram.com/reel/DEADcode1/",
      updated_at: NOW - 3600_000,
    });
    const fetchFn = (async () => new Response("", { status: 404 })) as typeof fetch;
    const r = await checkPostedVisibility(d1, "sebastian", NOW, fetchFn);
    expect(r.invisible.map((i) => i.jobId)).toEqual([dead]);
    expect(jobRow(raw, numeric).deleted_at).toBeNull();
    expect(jobRow(raw, dead).deleted_at).toBe(NOW);
  });
});
