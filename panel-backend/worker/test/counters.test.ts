// Tests del contador "Hoy" (GET /api/counters, 2026-11-30):
// publicados en las últimas 24 h y restantes por subir, por
// plataforma + idioma y por cola (clips / "sabías que"), con el
// total del tenant. Misma fuente que el gate (jobs posted).
// Sin red ni D1 real: FakeD1 mínimo (solo las consultas que toca
// el contador + la de tokens revocados de la sesión) + sesión real
// con createSessionToken.
import { describe, expect, test } from "bun:test";
import { createSessionToken } from "../src/auth";
import type { Env } from "../src/cloudflare";
import worker from "../src/index";
import { computeDailyCounters } from "../src/counters";
import { santiagoDayKeyMs, santiagoWeekKey } from "../src/db";

const SECRET = Buffer.from("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").toString("base64"); // SOLO TEST
const NOW = Date.now();
const HOUR = 3600 * 1000;

type Row = Record<string, unknown>;

class FakeD1 {
  tables: Record<string, Row[]> = { settings: [], api_accounts: [], jobs: [] };
  seed(table: string, row: Row): void {
    (this.tables[table] ??= []).push({ ...row });
  }
  prepare(sql: string): {
    bind: (...params: unknown[]) => {
      first: <T>() => Promise<T | null>;
      all: <T>() => Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }>;
      run: () => Promise<{ success: boolean; meta: Record<string, unknown> }>;
    };
  } {
    const db = this;
    return {
      bind(...params: unknown[]) {
        return {
          async first<T>(): Promise<T | null> {
            return (db.runSelect(sql, params)[0] as T | undefined) ?? null;
          },
          async all<T>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
            return { results: db.runSelect(sql, params) as T[], success: true, meta: {} };
          },
          async run() {
            return { success: true, meta: {} };
          },
        };
      },
    };
  }
  runSelect(sql: string, params: unknown[]): Row[] {
    const up = sql.toUpperCase();
    if (up.startsWith("SELECT DATA FROM SETTINGS")) {
      return this.tables.settings.filter((r) => r.tenant_id === params[0]);
    }
    if (up.startsWith("SELECT * FROM API_ACCOUNTS")) {
      return this.tables.api_accounts.filter((r) => r.tenant_id === params[0]);
    }
    if (up.startsWith("SELECT PLATFORM, LANGUAGE FROM JOBS")) {
      return this.tables.jobs
        .filter((r) => r.tenant_id === params[0] && r.state === "posted" && Number(r.updated_at) > Number(params[1]))
        .map((r) => ({ platform: r.platform, language: r.language }));
    }
    if (up.startsWith("SELECT COUNT(*) AS N, MIN(UPDATED_AT) AS OLDEST_AT FROM JOBS")) {
      // countPublishedLast24h (db.ts, función única): publicados
      // en 24 h + el más viejo de la ventana. Params: tenant,
      // platform, language, kind, desde, hasta.
      const [tenant, platform, language, kind, from, to] = params as [string, string, string, string, number, number];
      const matching = this.tables.jobs.filter(
        (r) =>
          r.tenant_id === tenant &&
          r.platform === platform &&
          r.language === language &&
          r.kind === kind &&
          r.state === "posted" &&
          Number(r.updated_at) > from &&
          Number(r.updated_at) <= to,
      );
      const oldest_at = matching.length === 0 ? null : Math.min(...matching.map((r) => Number(r.updated_at)));
      return [{ n: matching.length, oldest_at }];
    }
    if (up.startsWith("SELECT COUNT(*) AS N FROM JOBS")) {
      // WHERE: tenant_id = ? AND platform = ? AND language = ? AND
      // kind = ? AND state = 'posted' AND updated_at > ?
      const [tenant, platform, language, kind, from] = params as [string, string, string, string, number];
      const n = this.tables.jobs.filter(
        (r) =>
          r.tenant_id === tenant &&
          r.platform === platform &&
          r.language === language &&
          r.kind === kind &&
          r.state === "posted" &&
          Number(r.updated_at) > from,
      ).length;
      return [{ n }];
    }
    return [];
  }
}

function makeEnv(db: FakeD1): Env {
  return {
    DB: db as unknown as Env["DB"],
    TENANT: "sebastian",
    CLIPS_BUCKET: {} as Env["CLIPS_BUCKET"],
    SESSION_SECRET: SECRET,
    CREDENTIAL_ENCRYPTION_KEY: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
    BRIDGE_TOKEN: "bridge-test",
    GITHUB_TOKEN: "gh-test",
    ALLOWED_EMAIL: "",
    GITHUB_REPO: "exe2027/viral-clip-agent",
  };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

async function callCounters(
  env: Env,
  token?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request("https://worker.test/api/counters", { method: "GET", headers }),
    env,
    ctx as never,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** Cuentas API de seba: YT ES/EN, TikTok ES/EN, Meta ES (IG+FB). */
function seedSebaAccounts(db: FakeD1): void {
  let id = 1;
  for (const [platform, language] of [
    ["youtube", "es"],
    ["youtube", "en"],
    ["tiktok", "es"],
    ["tiktok", "en"],
    ["meta", "es"],
  ] as const) {
    db.seed("api_accounts", { id: id++, tenant_id: "sebastian", platform, language });
  }
}

function postJob(db: FakeD1, id: number, platform: string, language: string, kind: string, ageH: number): void {
  db.seed("jobs", {
    id,
    tenant_id: "sebastian",
    platform,
    language,
    kind,
    state: "posted",
    updated_at: NOW - ageH * HOUR,
  });
}

describe("computeDailyCounters", () => {
  test("sin cuentas ni publicados: canales vacíos y totales a cero", async () => {
    const c = await computeDailyCounters(new FakeD1() as never, "sebastian", NOW);
    expect(c.channels).toEqual([]);
    expect(c.totals.clips).toMatchObject({ published: 0, floor: 0, cap: 0, remaining_to_floor: 0, remaining_to_cap: 0 });
    expect(c.totals.combined).toMatchObject({ published: 0, floor: 0, cap: 0 });
  });

  test("seba: 6 canales, total 36 (6/canal); colas solo desglose", async () => {
    const db = new FakeD1();
    seedSebaAccounts(db);
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    expect(c.channels.map((x) => x.label)).toEqual([
      "YouTube · inglés",
      "YouTube · español",
      "TikTok · inglés",
      "TikTok · español",
      "Instagram · español",
      "Facebook · español",
    ]);
    expect(c.totals.clips).toMatchObject({ floor: 0, cap: 36 });
    expect(c.totals.sabias_que).toMatchObject({ floor: 0, cap: 36 });
    expect(c.totals.combined).toMatchObject({ floor: 36, cap: 36 });
  });

  test("total canal: 5 clips + 1 sabías que = 6/6; con 2 faltan 4 al total", async () => {
    const db = new FakeD1();
    seedSebaAccounts(db);
    // TikTok ES: 5 clips + 1 sabías que = total 6/6.
    for (let i = 1; i <= 5; i++) postJob(db, i, "tiktok", "es", "publish", 1);
    // YouTube ES clips: 2 publicados hace 2 h.
    postJob(db, 6, "youtube_shorts", "es", "publish", 2);
    postJob(db, 7, "youtube_shorts", "es", "publish", 2);
    // Uno viejo (30 h) no cuenta: fuera de la ventana de 24 h.
    postJob(db, 8, "youtube_shorts", "es", "publish", 30);
    // El sabías que SÍ suma al total del canal (regla 2026-12-09).
    postJob(db, 9, "tiktok", "es", "publish_sabias_que", 1);
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    const tt = c.channels.find((x) => x.platform === "tiktok" && x.language === "es")!;
    expect(tt.queues.clips).toMatchObject({ published: 5, floor: 0, cap: 6, remaining_to_floor: 0, remaining_to_cap: 1 });
    expect(tt.queues.sabias_que).toMatchObject({ published: 1, floor: 0, cap: 6, remaining_to_floor: 0, remaining_to_cap: 5 });
    expect(tt.total).toMatchObject({ published: 6, floor: 6, cap: 6, remaining_to_floor: 0, remaining_to_cap: 0 });
    const yt = c.channels.find((x) => x.platform === "youtube_shorts" && x.language === "es")!;
    expect(yt.queues.clips).toMatchObject({ published: 2, remaining_to_floor: 0, remaining_to_cap: 4 });
    expect(yt.total).toMatchObject({ published: 2, floor: 6, cap: 6, remaining_to_floor: 4, remaining_to_cap: 4 });
    expect(c.totals.clips.published).toBe(7);
    expect(c.totals.combined.published).toBe(8);
    expect(c.totals.combined.remaining_to_floor).toBe(36 - 8);
  });

  test("un canal con publicados pero sin cuenta API aparece igual", async () => {
    const db = new FakeD1();
    postJob(db, 1, "tiktok", "en", "publish", 1);
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    expect(c.channels.map((x) => x.label)).toEqual(["TikTok · inglés"]);
    expect(c.totals.clips).toMatchObject({ published: 1, floor: 0, cap: 6 });
    expect(c.totals.combined).toMatchObject({ published: 1, floor: 6, cap: 6 });
  });

  test("los jobs del otro tenant no cuentan", async () => {
    const db = new FakeD1();
    seedSebaAccounts(db);
    db.seed("jobs", {
      id: 1, tenant_id: "kaez", platform: "tiktok", language: "es",
      kind: "publish", state: "posted", updated_at: NOW - HOUR,
    });
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    expect(c.totals.clips.published).toBe(0);
    expect(c.totals.combined.published).toBe(0);
  });

  test("diagnóstico 2026-11-30: cuenta en calentamiento con new_account_daily=1 guardado muestra tope efectivo 6 sin bloqueo de calentamiento", async () => {
    const db = new FakeD1();
    // Fila viva con el default viejo (1): el piso de effectiveSettings
    // lo sube a 6 sin tocar la D1. El día libre se mueve a mañana con
    // override para que el test no dependa del hash de la semana.
    // (Una sola fila de settings: getSettings lee la primera.)
    const dow = new Date(`${santiagoDayKeyMs(NOW)}T12:00:00Z`).getUTCDay();
    db.seed("settings", {
      tenant_id: "sebastian",
      data: JSON.stringify({
        new_account_daily: 1,
        rest_day_overrides: { "10": { week: santiagoWeekKey(NOW), weekday: (dow + 1) % 7 } },
      }),
    });
    db.seed("api_accounts", {
      id: 10, tenant_id: "sebastian", platform: "tiktok", language: "es",
      credential_enc: "v1:xxx", verify_ok: 1,
      first_published_at: NOW - 3 * 24 * HOUR, published_count: 2, strikes: 0, maturity: "nueva",
    });
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    const tt = c.channels.find((x) => x.platform === "tiktok" && x.language === "es")!;
    // Regla fija 6/día: calentamiento ya no baja el tope.
    expect(tt.queues.clips).toMatchObject({ cap: 6, cap_efectivo: 6, remaining_to_cap_efectivo: 6 });
    expect(tt.total).toMatchObject({ floor: 6, cap: 6, cap_efectivo: 6 });
    expect(tt.bloqueo ?? "").not.toMatch(/calentamiento/);
  });

  test("diagnóstico 2026-11-30: canal sin credencial verificada muestra bloqueo y tope efectivo 0", async () => {
    const db = new FakeD1();
    db.seed("api_accounts", {
      id: 10, tenant_id: "sebastian", platform: "tiktok", language: "es",
      credential_enc: "", verify_ok: 0,
      first_published_at: NOW - 3 * 24 * HOUR, published_count: 2, strikes: 0, maturity: "nueva",
    });
    const c = await computeDailyCounters(db as never, "sebastian", NOW);
    const tt = c.channels.find((x) => x.platform === "tiktok" && x.language === "es")!;
    expect(tt.queues.clips).toMatchObject({ cap: 6, cap_efectivo: 0, remaining_to_cap_efectivo: 0 });
    expect(tt.bloqueo).toBe("sin credencial verificada: pega la credencial en Cuentas y verifícala");
  });
});

describe("GET /api/counters", () => {
  test("sin sesión responde 401", async () => {
    const env = makeEnv(new FakeD1());
    const r = await callCounters(env);
    expect(r.status).toBe(401);
  });

  test("con sesión devuelve el contador por plataforma y el total", async () => {
    const db = new FakeD1();
    seedSebaAccounts(db);
    postJob(db, 1, "tiktok", "es", "publish", 1);
    postJob(db, 2, "tiktok", "es", "publish", 2);
    const env = makeEnv(db);
    const token = await createSessionToken("seba", "sebastian", SECRET);
    const r = await callCounters(env, token);
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.tenant).toBe("sebastian");
    expect(r.json.window_hours).toBe(24);
    const channels = r.json.channels as Array<Record<string, unknown>>;
    expect(channels.length).toBe(6);
    const tt = channels.find((x) => x.platform === "tiktok" && x.language === "es") as Record<string, unknown>;
    const queues = tt.queues as Record<string, Record<string, number>>;
    expect(queues.clips).toMatchObject({ published: 2, remaining_to_floor: 0, remaining_to_cap: 4 });
    expect((tt.total as Record<string, number>)).toMatchObject({ published: 2, floor: 6, cap: 6, remaining_to_floor: 4, remaining_to_cap: 4 });
    const totals = r.json.totals as Record<string, Record<string, number>>;
    expect(totals.clips).toMatchObject({ published: 2, floor: 0, cap: 36 });
    expect(totals.combined).toMatchObject({ published: 2, floor: 36, cap: 36 });
  });
});
