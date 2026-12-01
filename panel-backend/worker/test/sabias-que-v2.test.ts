// Tests del Worker — formato ¿Sabías que...?
// (SPEC-sabias-que-v2-2026-12-01, §7): endpoint
// POST /api/worker/run-sabias-que, dispatch "sabias-que" con
// client_payload sabias_*, y POST /api/clips con job_type
// "sabias_que" (juego GTA V permitido SOLO ahí, duración 30-45 s,
// puerta SEO por MEDIA, publish_blocked=1 siempre). Sin red, sin
// D1 real: mock en memoria de D1Database (mismo harness que
// youtube-cut-worker.test.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSessionToken } from "../src/auth";
import { clearBudgetCounterCache, clearCurrentBudgetGuard } from "../src/budget";
import type { Env } from "../src/cloudflare";
import worker, { isYoutubeUrl, parseClipInput } from "../src/index";
import { resetDispatchFailureState, resetQuotaBreakerState } from "../src/retry";

const SECRET = Buffer.from("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").toString("base64"); // SOLO TEST
const KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

type Row = Record<string, unknown>;

// --- Mock D1 en memoria ---
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseWhere(where: string, params: unknown[]): (r: Row) => boolean {
  const conds = splitTop(where.replace(/\s+AND\s+/gi, "\u0001")).flatMap((c) => c.split("\u0001")).map((c) => c.trim()).filter(Boolean);
  let pi = 0;
  const tests: Array<(r: Row) => boolean> = [];
  for (const c of conds) {
    const eq = /^(\w+)\s*=\s*\?$/.exec(c);
    const neq = /^(\w+)\s*<>\s*\?$/.exec(c);
    const lt = /^(\w+)\s*<\s*\?$/.exec(c);
    const gt = /^(\w+)\s*>\s*\?$/.exec(c);
    const eqLit = /^(\w+)\s*=\s*'([^']*)'$/.exec(c);
    const neqLit = /^(\w+)\s*<>\s*'([^']*)'$/.exec(c);
    const eqNum = /^(\w+)\s*=\s*(-?\d+)$/.exec(c);
    const isNull = /^(\w+)\s+IS\s+NULL$/i.exec(c);
    const isNotNull = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
    const like = /^(\w+)\s+LIKE\s+\?$/.exec(c);
    const inList = /^(\w+)\s+IN\s*\(([^)]+)\)$/i.exec(c);
    if (eq) {
      const col = eq[1] as string;
      const val = params[pi++];
      tests.push((r) => r[col] === val);
    } else if (neq) {
      const col = neq[1] as string;
      const val = params[pi++];
      tests.push((r) => r[col] !== val);
    } else if (lt) {
      const col = lt[1] as string;
      const val = params[pi++];
      tests.push((r) => (r[col] as number) < (val as number));
    } else if (gt) {
      const col = gt[1] as string;
      const val = params[pi++];
      tests.push((r) => (r[col] as number) > (val as number));
    } else if (eqLit) {
      const col = eqLit[1] as string;
      tests.push((r) => r[col] === eqLit[2]);
    } else if (neqLit) {
      const col = neqLit[1] as string;
      tests.push((r) => r[col] !== neqLit[2]);
    } else if (eqNum) {
      const col = eqNum[1] as string;
      tests.push((r) => r[col] === Number(eqNum[2]));
    } else if (isNull) {
      const col = isNull[1] as string;
      tests.push((r) => r[col] === null || r[col] === undefined);
    } else if (isNotNull) {
      const col = isNotNull[1] as string;
      tests.push((r) => r[col] !== null && r[col] !== undefined);
    } else if (like) {
      const col = like[1] as string;
      const pat = String(params[pi++]).replace(/%/g, "");
      tests.push((r) => String(r[col] ?? "").includes(pat));
    } else if (inList) {
      const col = inList[1] as string;
      const vals = (inList[2] as string).split(",").map((s) => s.trim().replace(/^'(.*)'$/, "$1"));
      tests.push((r) => vals.includes(String(r[col])));
    } else {
      throw new Error(`WHERE no soportado en el mock: ${c}`);
    }
  }
  return (r) => tests.every((t) => t(r));
}

function applyOrder(rows: Row[], orderBy: string | undefined): Row[] {
  if (!orderBy) return rows;
  const keys = orderBy.split(",").map((part) => {
    const m = /^(\w+)(?:\s+(ASC|DESC))?$/i.exec(part.trim());
    if (!m) throw new Error(`ORDER BY no soportado en el mock: ${part}`);
    return { col: m[1] as string, desc: (m[2] ?? "ASC").toUpperCase() === "DESC" };
  });
  return [...rows].sort((a, b) => {
    for (const { col, desc } of keys) {
      const av = a[col] as number | string | null;
      const bv = b[col] as number | string | null;
      if (av === bv) continue;
      const cmp = av == null ? -1 : bv == null ? 1 : av < bv ? -1 : 1;
      return desc ? -cmp : cmp;
    }
    return 0;
  });
}

class FakeStmt {
  constructor(
    private db: FakeD1,
    private sql: string,
    private params: unknown[] = [],
  ) {}
  bind(...values: unknown[]): FakeStmt {
    return new FakeStmt(this.db, this.sql, values);
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (this.db.runSelect(this.sql, this.params)[0] as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: this.db.runSelect(this.sql, this.params) as T[], success: true, meta: {} };
  }
  async run(): Promise<{ results: never[]; success: boolean; meta: { changes?: number; last_row_id?: number } }> {
    return this.db.runWrite(this.sql, this.params);
  }
}

class FakeD1 {
  tables: Record<string, Row[]> = {};
  seed(table: string, row: Row): void {
    (this.tables[table] ??= []).push({ ...row });
  }
  prepare(sql: string): FakeStmt {
    return new FakeStmt(this, sql);
  }
  async batch(): Promise<never[]> {
    return [];
  }
  async exec(): Promise<{ results: never[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: [], success: true, meta: {} };
  }
  runSelect(sql: string, params: unknown[]): Row[] {
    const m = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER BY\s+(.+?))?(?:\s+LIMIT\s+(\d+))?\s*$/is.exec(sql);
    if (!m) throw new Error(`SELECT no soportado en el mock: ${sql}`);
    const [, colsRaw, table, where, orderBy, limitRaw] = m as [string, string, string, string | undefined, string | undefined, string | undefined];
    let rows = [...(this.tables[table as string] ?? [])];
    if (where) rows = rows.filter(parseWhere(where, params));
    rows = applyOrder(rows, orderBy);
    if (limitRaw) rows = rows.slice(0, Number(limitRaw));
    const cols = (colsRaw as string).trim();
    if (/^COUNT\(\*\)\s+AS\s+n$/i.test(cols)) return [{ n: rows.length }];
    if (cols === "*") return rows;
    const wanted = cols.split(",").map((c) => c.trim());
    return rows.map((r) => {
      const out: Row = {};
      for (const c of wanted) out[c] = r[c];
      return out;
    });
  }
  runWrite(sql: string, params: unknown[]): { results: never[]; success: boolean; meta: { changes?: number; last_row_id?: number } } {
    if (/^INSERT INTO settings/i.test(sql)) {
      const rows = (this.tables.settings ??= []);
      const [tenant, data, updatedAt] = params as [string, string, number];
      const existing = rows.find((r) => r.tenant_id === tenant);
      if (existing) {
        existing.data = data;
        existing.updated_at = updatedAt;
        return { results: [], success: true, meta: { changes: 1 } };
      }
      const id = rows.reduce((max, r) => Math.max(max, Number(r.id ?? 0)), 0) + 1;
      rows.push({ id, tenant_id: tenant, data, updated_at: updatedAt });
      return { results: [], success: true, meta: { changes: 1, last_row_id: id } };
    }
    const insert = /^INSERT INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)\s*$/is.exec(sql);
    if (insert) {
      const [, table, colsRaw, valsRaw] = insert as [string, string, string, string];
      const cols = colsRaw.split(",").map((c) => c.trim());
      const vals = splitTop(valsRaw);
      const rows = (this.tables[table as string] ??= []);
      const id = rows.reduce((max, r) => Math.max(max, Number(r.id ?? 0)), 0) + 1;
      const row: Row = { id };
      let pi = 0;
      vals.forEach((v, i) => {
        if (v === "?") row[cols[i] as string] = params[pi++];
        else if (/^NULL$/i.test(v)) row[cols[i] as string] = null;
        else if (/^'([^']*)'$/.test(v)) row[cols[i] as string] = /^'([^']*)'$/.exec(v)?.[1];
        else if (/^-?\d+$/.test(v)) row[cols[i] as string] = Number(v);
        else throw new Error(`INSERT valor no soportado en el mock: ${v}`);
      });
      if (table === "clips") {
        const defaults: Record<string, unknown> = {
          archived: 0, preview_seen: 0, file_deleted: 0, published_at: null,
          viral: "{}", seo_overrides: "[]", publish_states: "{}", origin: "vod",
          source_key: "",
        };
        for (const [k, v] of Object.entries(defaults)) if (row[k] === undefined) row[k] = v;
      }
      rows.push(row);
      return { results: [], success: true, meta: { changes: 1, last_row_id: id } };
    }
    const update = /^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/is.exec(sql);
    if (update) {
      const [, table, setRaw, where] = update as [string, string, string];
      const setCols: string[] = [];
      const setVals: unknown[] = [];
      let pi = 0;
      for (const part of splitTop(setRaw)) {
        const ph = /^(\w+)\s*=\s*\?$/.exec(part);
        const lit = /^(\w+)\s*=\s*'([^']*)'$/.exec(part);
        const num = /^(\w+)\s*=\s*(-?\d+)$/.exec(part);
        const nul = /^(\w+)\s*=\s*NULL$/i.exec(part);
        if (ph) {
          setCols.push(ph[1] as string);
          setVals.push(params[pi++]);
        } else if (lit) {
          setCols.push(lit[1] as string);
          setVals.push(lit[2]);
        } else if (num) {
          setCols.push(num[1] as string);
          setVals.push(Number(num[2]));
        } else if (nul) {
          setCols.push(nul[1] as string);
          setVals.push(null);
        } else {
          throw new Error(`SET no soportado en el mock: ${part}`);
        }
      }
      const whereParams = params.slice(pi);
      const rows = this.tables[table as string] ?? [];
      const match = parseWhere(where, whereParams);
      let changes = 0;
      for (const r of rows) {
        if (!match(r)) continue;
        setCols.forEach((c, i) => {
          r[c] = setVals[i];
        });
        changes++;
      }
      return { results: [], success: true, meta: { changes } };
    }
    const del = /^DELETE FROM\s+(\w+)\s+WHERE\s+(.+)$/is.exec(sql);
    if (del) {
      const [, table, where] = del as [string, string];
      const rows = this.tables[table as string] ?? [];
      const match = parseWhere(where, params);
      const kept = rows.filter((r) => !match(r));
      const changes = rows.length - kept.length;
      this.tables[table as string] = kept;
      return { results: [], success: true, meta: { changes } };
    }
    throw new Error(`Escritura no soportada en el mock: ${sql}`);
  }
}

function makeEnv(db: FakeD1, over: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as Env["DB"],
    TENANT: "sebastian",
    CLIPS_BUCKET: { head: async () => ({}) } as unknown as Env["CLIPS_BUCKET"],
    SESSION_SECRET: SECRET,
    CREDENTIAL_ENCRYPTION_KEY: KEY,
    BRIDGE_TOKEN: "bridge-test",
    GITHUB_TOKEN: "",
    ALLOWED_EMAIL: "",
    GITHUB_REPO: "exe2027/viral-clip-agent",
    ...over,
  };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

async function tokenFor(username: string, tenant: "sebastian" | "kaez"): Promise<string> {
  return createSessionToken(username, tenant, SECRET);
}

async function call(
  env: Env,
  method: string,
  path: string,
  opts: { token?: string; body?: Record<string, unknown> } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://worker.test${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
    env,
    ctx as never,
  );
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  resetDispatchFailureState();
  resetQuotaBreakerState();
  clearBudgetCounterCache();
  clearCurrentBudgetGuard();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  resetDispatchFailureState();
  resetQuotaBreakerState();
  clearBudgetCounterCache();
  clearCurrentBudgetGuard();
});

// ---------------------------------------------------------------------------
// parseClipInput con job_type "sabias_que"
// ---------------------------------------------------------------------------
const SCRIPT_ES =
  "¿Sabías que ese video viral que dicen que es GTA 6 en realidad es GTA 5? " +
  "Es la base militar Fort Zancudo. El jugador se infiltra con equipo táctico, " +
  "se sube al techo, apunta con francotirador entre los cazas y baja a los hangares. " +
  "Lo venden como sigilo impecable, pero termina a tiros con todo el ejército encima. " +
  "Como Metal Gear, pero en Los Santos. ¿Tú lo habrías hecho en sigilo o a lo Rambo?";

function sabiasClipBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Esto no es GTA 6, es GTA V",
    start_sec: 10, end_sec: 50, score: 93, game: "GTA V",
    platforms: ["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"],
    language: "es", subtitles_complete: 0, source_id: 0,
    viral: {
      job_type: "sabias_que",
      fact_claim: "Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo",
      fact_game: "GTA V",
      script_es: SCRIPT_ES,
      subtitles_source: "script",
      plantilla: "rubius_sin_webcam",
      seo_scores: { youtube_shorts: 90, tiktok: 94, instagram_reels: 94, facebook_reels: 94 },
    },
    ...over,
  };
}

describe("parseClipInput con job_type sabias_que (spec §7)", () => {
  test("sabias GTA V válido: game GTA V, publish_blocked=1, score=media SEO", () => {
    const parsed = parseClipInput(sabiasClipBody(), {});
    expect(typeof parsed).not.toBe("string");
    if (typeof parsed === "string") return;
    expect(parsed.game).toBe("GTA V");
    expect(parsed.publish_blocked).toBe(1);
    expect(parsed.score).toBe(93);
    expect(parsed.subtitles_complete).toBe(0);
    expect(parsed.language).toBe("es");
  });

  test("sabias GTA 6 válido: game GTA 6", () => {
    const parsed = parseClipInput(sabiasClipBody({
      game: "GTA 6",
      viral: {
        job_type: "sabias_que",
        fact_claim: "En GTA 6 un perro se queda junto a su dueño muerto",
        fact_game: "GTA 6",
        script_es: SCRIPT_ES,
        subtitles_source: "script",
        plantilla: "rubius_sin_webcam",
        seo_scores: { youtube_shorts: 90, tiktok: 94, instagram_reels: 94, facebook_reels: 94 },
      },
    }), {});
    expect(typeof parsed).not.toBe("string");
    if (typeof parsed === "string") return;
    expect(parsed.game).toBe("GTA 6");
  });

  test("clip NORMAL con game GTA V sigue rechazado (la puerta GTA VI no se abre)", () => {
    const parsed = parseClipInput({
      title: "GTA 5 en Fort Zancudo",
      start_sec: 10, end_sec: 50, score: 56, game: "GTA V",
      platforms: ["youtube_shorts"], language: "es", subtitles_complete: 1,
    }, {});
    expect(typeof parsed).toBe("string");
    expect(String(parsed)).toContain("solo GTA VI");
  });

  test("sabias con fact_game no canónico (GTA 5) → 400", () => {
    const parsed = parseClipInput(sabiasClipBody({
      viral: {
        job_type: "sabias_que",
        fact_claim: "x",
        fact_game: "GTA 5",
        script_es: SCRIPT_ES,
        subtitles_source: "script",
        plantilla: "rubius_sin_webcam",
        seo_scores: { youtube_shorts: 90, tiktok: 94, instagram_reels: 94, facebook_reels: 94 },
      },
    }), {});
    expect(typeof parsed).toBe("string");
    expect(String(parsed)).toContain("GTA V");
  });

  test("sabias duración 25 s → 400 (banda 30-45)", () => {
    const parsed = parseClipInput(sabiasClipBody({ end_sec: 35 }), {});
    expect(typeof parsed).toBe("string");
    expect(String(parsed)).toContain("30 y 45");
  });

  test("sabias duración 50 s → 400 (banda 30-45)", () => {
    const parsed = parseClipInput(sabiasClipBody({ end_sec: 60 }), {});
    expect(typeof parsed).toBe("string");
    expect(String(parsed)).toContain("30 y 45");
  });

  test("sabias con SEO medio 75 (máximo 80) → 400: la puerta es la MEDIA", () => {
    const parsed = parseClipInput(sabiasClipBody({
      score: 75,
      viral: {
        job_type: "sabias_que",
        fact_claim: "Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo",
        fact_game: "GTA V",
        script_es: SCRIPT_ES,
        subtitles_source: "script",
        plantilla: "rubius_sin_webcam",
        seo_scores: { youtube_shorts: 70, tiktok: 80, instagram_reels: 75, facebook_reels: 75 },
      },
    }), {});
    expect(typeof parsed).toBe("string");
    expect(String(parsed)).toContain("SEO medio 75");
  });

  test("sabias con SEO medio 85 → entra (la media manda, no el máximo)", () => {
    const parsed = parseClipInput(sabiasClipBody({
      score: 85,
      viral: {
        job_type: "sabias_que",
        fact_claim: "Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo",
        fact_game: "GTA V",
        script_es: SCRIPT_ES,
        subtitles_source: "script",
        plantilla: "rubius_sin_webcam",
        seo_scores: { youtube_shorts: 80, tiktok: 85, instagram_reels: 85, facebook_reels: 90 },
      },
    }), {});
    expect(typeof parsed).not.toBe("string");
  });
});

// ---------------------------------------------------------------------------
// POST /api/worker/run-sabias-que
// ---------------------------------------------------------------------------
function sabiasJobBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fact_claim: "Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo",
    fact_game: "GTA V",
    fact_evidence_url: "https://www.youtube.com/watch?v=NrNdw_Y6_bI",
    inspiration_url: "https://www.instagram.com/reel/DgWlGk6Asyd/",
    script_es: SCRIPT_ES,
    start_sec: 10,
    duration_s: 40,
    language: "es",
    ...over,
  };
}

describe("POST /api/worker/run-sabias-que (spec §7)", () => {
  test("sin sesión → 401", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      body: sabiasJobBody(),
    });
    expect(r.status).toBe(401);
  });

  test("evidencia Instagram → 400 (el B-roll solo viene de YouTube)", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody({ fact_evidence_url: "https://www.instagram.com/reel/DgWlGk6Asyd/" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toContain("YouTube");
  });

  test("fact_game no canónico → 400", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody({ fact_game: "gta5" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toContain("GTA V");
  });

  test("duration_s 50 → 400", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody({ duration_s: 50 }),
    });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toContain("30 y 45");
  });

  test("guion de 10 palabras → 400", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody({ script_es: "¿Sabías que esto es GTA?" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toContain("60 y 90");
  });

  test("tenant en el cuerpo → 400 (viene de la sesión, nunca del body)", async () => {
    const env = makeEnv(new FakeD1());
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody({ tenant: "kaez" }),
    });
    expect(r.status).toBe(400);
    expect(String(r.json.error)).toContain("sesión");
  });

  test("dispatch fallido (sin GITHUB_TOKEN) → ok:false con motivo", async () => {
    const env = makeEnv(new FakeD1(), { GITHUB_TOKEN: "" });
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody(),
    });
    expect(r.json.ok).toBe(false);
    expect(String(r.json.error ?? "")).toContain("No se pudo disparar");
  });

  test("dispatch OK: client_payload lleva sabias_* y tenant de la sesión", async () => {
    const db = new FakeD1();
    const env = makeEnv(db, { GITHUB_TOKEN: "test-token" });
    const seen: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      const url = typeof input === "string" ? input : (input as { url: string }).url;
      if (url.includes("api.github.com")) {
        seen.push(JSON.parse(String((init as { body?: string }).body ?? "{}")) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({}), { status: 201, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const r = await call(env, "POST", "/api/worker/run-sabias-que", {
      token: await tokenFor("seba", "sebastian"),
      body: sabiasJobBody(),
    });
    expect(r.json.ok).toBe(true);
    expect(r.json.fact_claim).toBe("Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo");
    expect(seen.length).toBe(1);
    expect(seen[0]?.event_type).toBe("sabias-que");
    const payload = (seen[0]?.client_payload ?? null) as Record<string, unknown> | null;
    expect(payload?.tenant).toBe("sebastian");
    expect(typeof payload?.brain_token).toBe("string");
    expect(payload?.sabias_fact_claim).toBe("Ese clip viral que circula como GTA 6 es en realidad GTA 5 en Fort Zancudo");
    expect(payload?.sabias_fact_game).toBe("GTA V");
    expect(payload?.sabias_fact_evidence_url).toBe("https://www.youtube.com/watch?v=NrNdw_Y6_bI");
    expect(payload?.sabias_inspiration_url).toBe("https://www.instagram.com/reel/DgWlGk6Asyd/");
    expect(payload?.sabias_script_es).toBe(SCRIPT_ES);
    expect(payload?.sabias_start_sec).toBe(10);
    expect(payload?.sabias_duration_s).toBe(40);
    expect(payload?.sabias_language).toBe("es");
    expect(payload?.youtube_url).toBeUndefined();
    expect(payload?.facebook_url).toBeUndefined();
  });

  test("isYoutubeUrl no acepta Instagram como evidencia", () => {
    expect(isYoutubeUrl("https://www.instagram.com/reel/DgWlGk6Asyd/")).toBe(false);
    expect(isYoutubeUrl("https://www.youtube.com/watch?v=NrNdw_Y6_bI")).toBe(true);
  });
});
