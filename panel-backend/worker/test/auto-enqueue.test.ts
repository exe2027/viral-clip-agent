// Tests de los fixes F1, F1b, F2, F2b, F3, F4 y F6 (spec
// 2026-11-24, arreglo del sistema de publicación).
// Sin red real (fetch con mock que tira, salvo el stub de YouTube
// del test F6), sin D1 real: FakeD1 en memoria (copia del de
// slot-reservation.test.ts, con MAX/MIN, `= NULL` en SET y el
// ORDER BY COALESCE de listPublishedClips) + R2 falso. Tiempo
// congelado con withFrozenDate (copia de analytics-auto.test.ts):
// 2026-11-19T16:00Z = 13:00 en Santiago (dentro de franja) y ese
// día NO es el día libre de acc-10/11/12 (miércoles).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { encryptCredential } from "../src/crypto";
import type { Env } from "../src/cloudflare";
import {
  autoEnqueueTopClips,
  getAutoEnqueueState,
  resetAutoEnqueueStateForTests,
  resetFloorEventLogForTests,
  resetQualityAlertStateForTests,
  runWorkerCycle,
  tryEnqueueClipPublish,
} from "../src/jobs";
import { autoEnqueueAllowed } from "../src/retry";
import { santiagoWallToUtcMs, santiagoWeekKey, type ClipRow } from "../src/db";

const SECRET = Buffer.from("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").toString("base64"); // SOLO TEST
const KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"); // 32 bytes, SOLO TEST
const MP4_FAKE = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 1, 2, 3, 4]);
// 2026-11-19T16:00Z = 13:00 en Santiago (franja mañana).
const FROZEN_ISO = "2026-11-19T16:00:00.000Z";
const FROZEN_MS = new Date(FROZEN_ISO).getTime();
const FROZEN_DAY = "2026-11-19";
const YESTERDAY = "2026-11-18";

type Row = Record<string, unknown>;

// --- Mock D1 en memoria (copia del de slot-reservation.test.ts) ---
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
    const rows = this.db.runSelect(this.sql, this.params);
    return (rows[0] as T | undefined) ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
    return { results: this.db.runSelect(this.sql, this.params) as T[], success: true, meta: {} };
  }
  async run(): Promise<{ results: never[]; success: boolean; meta: { changes?: number; last_row_id?: number } }> {
    return this.db.runWrite(this.sql, this.params);
  }
}

function parseWhere(where: string, params: unknown[]): (r: Row) => boolean {
  const conds = where.split(/\s+AND\s+/i).map((c) => c.trim());
  let pi = 0;
  const tests: ((r: Row) => boolean)[] = [];
  for (const c of conds) {
    const eq = /^(\w+)\s*=\s*\?$/.exec(c);
    const neq = /^(\w+)\s*<>\s*\?$/.exec(c);
    const neqLit = /^(\w+)\s*<>\s*'([^']*)'$/.exec(c);
    const eqLit = /^(\w+)\s*=\s*'([^']*)'$/.exec(c);
    const isNotNull = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
    const nextRunOr = /^\(?(\w+)\s+IS\s+NULL\s+OR\s+\1\s*<=\s*\?\)?$/i.exec(c);
    // P0 (2026-11-27, romper el autobloqueo rolling): los dos
    // grupos OR de projectedRolling — (last_error IS NULL OR
    // last_error NOT LIKE ?) excluye esperas por rolling, y
    // (next_run_at > ? OR last_error IS NULL) excluye vencidos
    // que ya rebotaron (un vencido fresco, sin last_error, sí
    // cuenta: el ciclo lo toma en el próximo minuto).
    const rollingOr = /^\(?(\w+)\s+IS\s+NULL\s+OR\s+\1\s+NOT\s+LIKE\s+\?\)?$/i.exec(c);
    const dueOr = /^\(?(\w+)\s*>\s*\?\s+OR\s+(\w+)\s+IS\s+NULL\)?$/i.exec(c);
    // Anti-deadlock cross15 (2026-12-04): (state = 'posted' OR id < ?)
    const postedOrLt = /^\(?(\w+)\s*=\s*'([^']*)'\s+OR\s+(\w+)\s*<\s*\?\)?$/i.exec(c);
    const lt = /^(\w+)\s*(<=?)\s*\?$/.exec(c);
    const gt = /^(\w+)\s*(>=?)\s*\?$/.exec(c);
    const eqNum = /^(\w+)\s*=\s*(\d+)$/.exec(c);
    const inList = /^(\w+)\s+IN\s*\(([^)]+)\)$/i.exec(c);
    if (eq) {
      const col = eq[1] as string;
      const val = params[pi++];
      tests.push((r) => r[col] === val);
    } else if (lt) {
      const col = lt[1] as string;
      const op = (lt as RegExpExecArray)[2] as string;
      const val = params[pi++];
      tests.push((r) => (op === "<=" ? (r[col] as number) <= (val as number) : (r[col] as number) < (val as number)));
    } else if (gt) {
      const col = gt[1] as string;
      const op = (gt as RegExpExecArray)[2] as string;
      const val = params[pi++];
      tests.push((r) => (op === ">=" ? (r[col] as number) >= (val as number) : (r[col] as number) > (val as number)));
    } else if (neq) {
      const col = neq[1] as string;
      const val = params[pi++];
      tests.push((r) => r[col] !== val);
    } else if (neqLit) {
      const col = neqLit[1] as string;
      const lit = neqLit[2] as string;
      tests.push((r) => r[col] !== lit);
    } else if (eqLit) {
      const col = eqLit[1] as string;
      const lit = eqLit[2] as string;
      tests.push((r) => r[col] === lit);
    } else if (isNotNull) {
      const col = isNotNull[1] as string;
      tests.push((r) => r[col] !== null && r[col] !== undefined);
    } else if (nextRunOr) {
      const col = nextRunOr[1] as string;
      const val = params[pi++];
      tests.push((r) => r[col] === null || r[col] === undefined || (r[col] as number) <= (val as number));
    } else if (rollingOr) {
      const col = rollingOr[1] as string;
      // LIKE %...%: el mock solo entiende el patrón con % en
      // ambos extremos (contiene).
      const pat = String(params[pi++]).replace(/^%|%$/g, "");
      tests.push((r) => r[col] === null || r[col] === undefined || !String(r[col]).includes(pat));
    } else if (postedOrLt) {
      const col = postedOrLt[1] as string;
      const lit = postedOrLt[2] as string;
      const col2 = postedOrLt[3] as string;
      const val = params[pi++];
      tests.push((r) => r[col] === lit || (r[col2] as number) < (val as number));
    } else if (dueOr) {
      const col = dueOr[1] as string;
      const col2 = dueOr[2] as string;
      const val = params[pi++];
      tests.push((r) => (r[col] as number) > (val as number) || r[col2] === null || r[col2] === undefined);
    } else if (eqNum) {
      const col = eqNum[1] as string;
      const num = Number(eqNum[2]);
      tests.push((r) => r[col] === num);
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
    const liveCase = /^CASE WHEN (\w+) = 'live' THEN 0 ELSE 1 END$/i.exec(part.trim());
    if (liveCase) return { col: liveCase[1] as string, desc: false, liveRank: true };
    const m = /^(\w+)(?:\s+(ASC|DESC))?$/i.exec(part.trim());
    if (!m) throw new Error(`ORDER BY no soportado en el mock: ${part}`);
    return { col: m[1] as string, desc: (m[2] ?? "ASC").toUpperCase() === "DESC", liveRank: false };
  });
  return [...rows].sort((a, b) => {
    for (const { col, desc, liveRank } of keys) {
      const av = (liveRank ? (a[col] === "live" ? 0 : 1) : a[col]) as number | string | null;
      const bv = (liveRank ? (b[col] === "live" ? 0 : 1) : b[col]) as number | string | null;
      if (av === bv) continue;
      const cmp = av == null ? -1 : bv == null ? 1 : av < bv ? -1 : 1;
      return desc ? -cmp : cmp;
    }
    return 0;
  });
}

/** Parte el SET de un UPDATE por comas sin romper paréntesis
 *  (COALESCE(col, ?) lleva una coma dentro). */
function splitSetParts(setRaw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of setRaw) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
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
    // dueJobs (jobs.ts): LEFT JOIN con clips para el segmento LIVE.
    if (/FROM jobs LEFT JOIN clips/i.test(sql)) {
      const [tenant, now, limit] = params as [string, number, number];
      const clips = this.tables["clips"] ?? [];
      const rows = [...(this.tables["jobs"] ?? [])]
        .filter((j) => j.tenant_id === tenant && (j.state === "scheduled" || j.state === "processing") && (j.next_run_at === null || j.next_run_at === undefined || (j.next_run_at as number) <= now))
        .map((j) => {
          const clip = clips.find((c) => c.id === j.clip_id && c.tenant_id === j.tenant_id);
          return { ...j, __origin: clip?.origin ?? "vod" };
        })
        .sort((a, b) => ((a.__origin === "live" ? 0 : 1) - (b.__origin === "live" ? 0 : 1)) || ((a.created_at as number) - (b.created_at as number)));
      return rows.slice(0, limit).map(({ __origin: _o, ...rest }) => rest);
    }
    // listPublishedClips (db.ts): ORDER BY COALESCE(published_at,
    // updated_at) DESC. El genérico no lo soporta: caso aparte.
    if (/FROM clips/i.test(sql) && /COALESCE\(published_at, updated_at\)/i.test(sql)) {
      const [tenant, limit] = params as [string, number];
      const rows = [...(this.tables["clips"] ?? [])]
        .filter((c) => c.tenant_id === tenant && c.archived === 0 && c.status === "publicado")
        .sort((a, b) => (((b.published_at ?? b.updated_at) as number) - ((a.published_at ?? a.updated_at) as number)));
      return rows.slice(0, limit);
    }
    const m = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER BY\s+(.+?))?(?:\s+LIMIT\s+(\d+))?\s*$/is.exec(sql);
    if (!m) throw new Error(`SELECT no soportado en el mock: ${sql}`);
    const [, colsRaw, table, where, orderBy, limitRaw] = m as [string, string, string, string | undefined, string | undefined, string | undefined];
    let rows = [...(this.tables[table as string] ?? [])];
    if (where) rows = rows.filter(parseWhere(where, params));
    rows = applyOrder(rows, orderBy);
    if (limitRaw) rows = rows.slice(0, Number(limitRaw));
    const cols = (colsRaw as string).trim();
    if (cols === "*") return rows;
    const countMatch = /^COUNT\(\*\) AS (\w+)$/i.exec(cols);
    if (countMatch) return [{ [countMatch[1] as string]: rows.length }];
    // Agregado combinado COUNT(*) + MIN/MAX (proyección B3, spec
    // 2026-11-27): un solo viaje para el conteo y el instante más
    // viejo de la ventana.
    const comboMatch = /^COUNT\(\*\) AS (\w+),\s*(MAX|MIN)\((\w+)\) AS (\w+)$/i.exec(cols);
    if (comboMatch) {
      const [, countAlias, fn, col, alias] = comboMatch as [string, string, string, string, string];
      const vals = rows.map((r) => r[col]).filter((v): v is number => typeof v === "number");
      const value = vals.length === 0 ? null : fn.toUpperCase() === "MAX" ? Math.max(...vals) : Math.min(...vals);
      return [{ [countAlias as string]: rows.length, [alias as string]: value }];
    }
    // Agregados MAX/MIN (retryAtForGateBlock, F2; siembra A4):
    // la subida más reciente / más vieja. Sin filas, null.
    const aggMatch = /^(MAX|MIN)\((\w+)\) AS (\w+)$/i.exec(cols);
    if (aggMatch) {
      const [, fn, col, alias] = aggMatch as [string, string, string, string];
      const vals = rows.map((r) => r[col]).filter((v): v is number => typeof v === "number");
      const value = vals.length === 0 ? null : fn.toUpperCase() === "MAX" ? Math.max(...vals) : Math.min(...vals);
      return [{ [alias as string]: value }];
    }
    const wanted = cols.split(",").map((c) => c.trim());
    return rows.map((r) => {
      const out: Row = {};
      for (const c of wanted) {
        const col = c.includes(".") ? (c.split(".")[1] as string) : c;
        out[c] = r[col];
      }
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
      const vals = valsRaw.split(",").map((s) => s.trim());
      const rows = (this.tables[table as string] ??= []);
      const id = rows.reduce((max, r) => Math.max(max, Number(r.id ?? 0)), 0) + 1;
      const row: Row = { id };
      let pi = 0;
      cols.forEach((c, i) => {
        const v = vals[i] as string;
        if (v === "?") {
          row[c] = params[pi++];
        } else if (/^'(.*)'$/.test(v)) {
          row[c] = (v as string).slice(1, -1);
        } else if (/^-?\d+$/.test(v)) {
          row[c] = Number(v);
        } else if (/^NULL$/i.test(v)) {
          row[c] = null;
        } else {
          throw new Error(`VALUES no soportado en el mock: ${v}`);
        }
      });
      rows.push(row);
      return { results: [], success: true, meta: { changes: 1, last_row_id: id } };
    }
    const update = /^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/is.exec(sql);
    if (update) {
      const [, table, setRaw, where] = update as [string, string, string, string];
      const appliers: Array<(r: Row) => void> = [];
      let pi = 0;
      for (const part of splitSetParts(setRaw)) {
        const p = part.trim();
        const mm = /^(\w+)\s*=\s*\?$/.exec(p);
        const lit = /^(\w+)\s*=\s*'([^']*)'$/.exec(p);
        const num = /^(\w+)\s*=\s*(-?\d+)$/.exec(p);
        const nullLit = /^(\w+)\s*=\s*NULL$/i.exec(p);
        const arith = /^(\w+)\s*=\s*\1\s*\+\s*(\d+)$/.exec(p);
        const coalesce = /^(\w+)\s*=\s*COALESCE\(\1,\s*\?\)$/i.exec(p);
        if (mm) {
          const col = mm[1] as string;
          const v = params[pi++];
          appliers.push((r) => { r[col] = v; });
        } else if (lit) {
          const col = lit[1] as string;
          const v = lit[2] as string;
          appliers.push((r) => { r[col] = v; });
        } else if (num) {
          const col = num[1] as string;
          const v = Number(num[2]);
          appliers.push((r) => { r[col] = v; });
        } else if (nullLit) {
          const col = nullLit[1] as string;
          appliers.push((r) => { r[col] = null; });
        } else if (arith) {
          const col = arith[1] as string;
          const n = Number(arith[2]);
          appliers.push((r) => { r[col] = (typeof r[col] === "number" ? (r[col] as number) : 0) + n; });
        } else if (coalesce) {
          const col = coalesce[1] as string;
          const v = params[pi++];
          appliers.push((r) => { if (r[col] === null || r[col] === undefined) r[col] = v; });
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
        appliers.forEach((a) => a(r));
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

// --- Mock R2 en memoria ---
class FakeR2 {
  store = new Map<string, Uint8Array>();
  async put(key: string, body: ReadableStream | Uint8Array, _opts?: unknown): Promise<{ key: string; size: number }> {
    const buf = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body as ReadableStream).arrayBuffer());
    this.store.set(key, buf);
    return { key, size: buf.byteLength };
  }
  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{ body: ReadableStream; httpMetadata: { contentType: string }; size: number; arrayBuffer(): Promise<ArrayBuffer> } | null> {
    const data = this.store.get(key);
    if (!data) return null;
    const slice = options?.range ? data.slice(options.range.offset, options.range.offset + (options.range.length ?? data.byteLength)) : data;
    return {
      body: new ReadableStream({ start(c) { c.enqueue(slice); c.close(); } }),
      httpMetadata: { contentType: "video/mp4" },
      size: data.byteLength,
      arrayBuffer: async () => slice.buffer.slice(0) as ArrayBuffer,
    };
  }
  async head(key: string): Promise<{ size: number } | null> {
    const data = this.store.get(key);
    return data ? { size: data.byteLength } : null;
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

function makeEnv(db: FakeD1, bucket: FakeR2): Env {
  return {
    DB: db as unknown as Env["DB"],
    TENANT: "sebastian",
    CLIPS_BUCKET: bucket as unknown as Env["CLIPS_BUCKET"],
    SESSION_SECRET: SECRET,
    CREDENTIAL_ENCRYPTION_KEY: KEY,
    BRIDGE_TOKEN: "bridge-test",
    GITHUB_TOKEN: "",
    ALLOWED_EMAIL: "",
    GITHUB_REPO: "exe2027/viral-clip-agent",
  };
}

// Fecha congelada (copia de analytics-auto.test.ts).
async function withFrozenDate<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const RealDate = globalThis.Date;
  const t = new RealDate(iso).getTime();
  const Mock = function (this: Date, ...args: unknown[]) {
    return args.length === 0 ? new RealDate(t) : new RealDate(...(args as [number]));
  } as unknown as DateConstructor;
  Mock.now = () => t;
  Mock.parse = RealDate.parse;
  Mock.UTC = RealDate.UTC;
  globalThis.Date = Mock;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

// --- Fetch con mock: sin red (tira), salvo el stub de YouTube del F6 ---
const realFetch = globalThis.fetch;
function stubFetchThrow(): void {
  globalThis.fetch = (async () => {
    throw new Error("sin red en tests");
  }) as typeof fetch;
}
/** YouTube: el refresh de token devuelve access_token; la creación
 *  de la sesión resumable da 500 (reintentable) → el dispatch
 *  termina en error retryable → markFailed → scheduled. */
function stubFetchYoutube500(): void {
  globalThis.fetch = (async (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("oauth2.googleapis.com/token")) return json({ access_token: "ya29.test" });
    if (url.includes("googleapis.com/upload/youtube")) return json({ error: { message: "boom" } }, 500);
    throw new Error(`fetch sin mock: ${url}`);
  }) as typeof fetch;
}
beforeEach(() => {
  resetAutoEnqueueStateForTests();
  resetQualityAlertStateForTests();
  resetFloorEventLogForTests();
  stubFetchThrow();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

// --- Datos de prueba ---
const ALL_PLATFORMS = ["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"];
const ALL_SEO = JSON.stringify({
  platforms: {
    youtube_shorts: { score: 95 },
    tiktok: { score: 95 },
    instagram_reels: { score: 95 },
    facebook_reels: { score: 95 },
  },
  quality_gate: { decision: "aprobado", pasa: true, fallos: [], motivo: "", gate_version: 2, contenido_principal: "gameplay", influencer_visible: true, gameplay_verificado: true, caption_verificado: true },
});

function clipRow(over: Row = {}): Row {
  return {
    id: 1,
    tenant_id: "sebastian",
    source_id: null,
    influencer_id: null,
    title: "Clip de prueba",
    start_sec: 100,
    end_sec: 148, // 48 s
    score: 80,
    status: "aprobado",
    subtitle_style: "tiktok",
    seo_title: "",
    seo_description: "",
    seo_tags: "",
    thumb_text: "",
    platforms: JSON.stringify(ALL_PLATFORMS),
    scheduled_for: null,
    published_at: null,
    file_deleted: 0,
    created_at: 1000,
    updated_at: 1000,
    captions: "{}",
    viral: ALL_SEO,
    seo_overrides: "[]",
    preview_seen: 1,
    archived: 0,
    origin: "vod",
    publish_states: "{}",
    publish_blocked: 0,
    needs_human_transcription: 0,
    subtitles_complete: 1,
    video_r2_key: "",
    game: "GTA VI",
    language: "es",
    ...over,
  };
}

/** Cuenta ESTABLECIDA con credencial real (cifrada) para el adaptador. */
async function seedAccount(db: FakeD1, platform: "tiktok" | "youtube" | "meta", id: number): Promise<void> {
  const apiPlatform = platform === "youtube" ? "youtube" : platform;
  const credential = platform === "tiktok"
    ? await encryptCredential("act.test-tiktok", KEY, "sebastian")
    : platform === "youtube"
      ? await encryptCredential(JSON.stringify({ client_id: "cid", client_secret: "csec", refresh_token: "rtok" }), KEY, "sebastian")
      : await encryptCredential("META-TOKEN-TEST", KEY, "sebastian");
  const extra = platform === "meta"
    ? await encryptCredential(JSON.stringify({ ig_user_id: "17841425387646573", page_id: "1346242648582758" }), KEY, "sebastian")
    : platform === "youtube"
      ? await encryptCredential(JSON.stringify({ client_id: "cid", client_secret: "csec", refresh_token: "rtok" }), KEY, "sebastian")
      : "";
  db.seed("api_accounts", {
    id,
    tenant_id: "sebastian",
    platform: apiPlatform,
    language: "es",
    label: `${platform} ES`,
    credential: "",
    credential_enc: credential,
    extra: "",
    extra_enc: extra,
    status: "conectada",
    note: "",
    created_at: 1,
    verified_at: 2000,
    verify_ok: 1,
    verify_message: "ok",
    first_published_at: FROZEN_MS - 40 * 86400_000,
    published_count: 20,
    strikes: 0,
    maturity: "establecida",
    maturity_checked_day: FROZEN_DAY,
  });
}

async function seedAllAccounts(db: FakeD1): Promise<void> {
  await seedAccount(db, "youtube", 11);
  await seedAccount(db, "tiktok", 10);
  await seedAccount(db, "meta", 12);
}

function seedJob(db: FakeD1, over: Row = {}): void {
  db.seed("jobs", {
    id: 1,
    tenant_id: "sebastian",
    kind: "publish",
    clip_id: 1,
    platform: "tiktok",
    api_account_id: 10,
    state: "scheduled",
    idempotency_key: "k1",
    resume_data: null,
    platform_id: null,
    evidence_url: null,
    title: "t",
    caption: "t",
    r2_key: "clips/sebastian/1/aaa_x.mp4",
    language: "es",
    posted_day: null,
    attempts: 0,
    last_error: null,
    retryable: 1,
    next_run_at: null,
    created_at: 1000,
    updated_at: 1000,
    claimed_by: null,
    run_token: null,
    slot_day: null,
    ...over,
  });
}

function seedRunning(db: FakeD1): void {
  db.seed("worker_state", { tenant_id: "sebastian", running: 1, started_at: 1, last_note: "", updated_at: 1 });
}

function seedSettings(db: FakeD1, data: Record<string, unknown>): void {
  db.seed("settings", { tenant_id: "sebastian", data: JSON.stringify(data), updated_at: 1 });
}

function jobRow(db: FakeD1, id: number): Row {
  return (db.tables["jobs"] ?? []).find((j) => j.id === id) as Row;
}

function jobsForClip(db: FakeD1, clipId: number): Row[] {
  return (db.tables["jobs"] ?? []).filter((j) => j.clip_id === clipId);
}

/** Eventos de déficit del piso 3/día escritos por el pase (§2). */
function floorEvents(db: FakeD1): Row[] {
  return (db.tables["worker_events"] ?? []).filter((e) => typeof e.message === "string" && (e.message as string).startsWith("Piso "));
}

function scheduledJobs(db: FakeD1, platform?: string): Row[] {
  return (db.tables["jobs"] ?? []).filter((j) => j.state === "scheduled" && (platform === undefined || j.platform === platform));
}

/** Job ya publicado (de otro clip) para contar topes del gate. */
function seedPostedJob(db: FakeD1, over: Row = {}): void {
  db.seed("jobs", {
    id: 900,
    tenant_id: "sebastian",
    kind: "publish",
    clip_id: 900,
    platform: "tiktok",
    api_account_id: 10,
    state: "posted",
    platform_id: "TT9",
    evidence_url: "https://example.com/tt9",
    language: "es",
    posted_day: FROZEN_DAY,
    attempts: 0,
    last_error: null,
    retryable: 1,
    next_run_at: null,
    created_at: FROZEN_MS - 3 * 3600_000,
    updated_at: FROZEN_MS - 3 * 3600_000,
    ...over,
  });
}

/** Job programado (de otro clip) para contar la ventana rolling y el tope diario. */
function seedScheduledJob(db: FakeD1, over: Row = {}): void {
  db.seed("jobs", {
    id: 950,
    tenant_id: "sebastian",
    kind: "publish",
    clip_id: 900,
    platform: "tiktok",
    api_account_id: 10,
    state: "scheduled",
    platform_id: null,
    evidence_url: null,
    language: "es",
    posted_day: null,
    attempts: 0,
    last_error: null,
    retryable: 1,
    next_run_at: null,
    created_at: FROZEN_MS,
    updated_at: FROZEN_MS,
    ...over,
  });
}

// ---------------------------------------------------------------------------
// F0 — el hueco YT 00:00 es alcanzable por el auto-enqueue
// ---------------------------------------------------------------------------
describe("F0: el hueco YT 00:00 es alcanzable por el auto-enqueue", () => {
  test("un job YT encolado a las 00:30 nace con next_run_at ≈ ahora", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    const env = makeEnv(db, new FakeR2());
    // 2026-11-19T03:30Z = 00:30 en Santiago (franja madrugada).
    const frozenMidnight = new Date("2026-11-19T03:30:00.000Z").getTime();
    const r = await withFrozenDate("2026-11-19T03:30:00.000Z", () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(1);
    const jobs = jobsForClip(db, 1);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.platform).toBe("youtube_shorts");
    expect(jobs[0]?.next_run_at).toBe(frozenMidnight);
  });
});

// ---------------------------------------------------------------------------
// F1 — hasVigente por plataforma + posted-ever en el gate
// ---------------------------------------------------------------------------
describe("F1: hasVigente por plataforma + posted-ever en el gate", () => {
  test("clip con posted hoy solo en YT → encola TT/IG/FB (3) y no re-encola YT, escalonados 15 min", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    // Posted hoy en YT a las 11:30: el freno es posted-ever (el
    // mismo clip no se repite en YT hoy), no el piso de 90 min.
    db.seed("jobs", {
      id: 90, tenant_id: "sebastian", kind: "publish", clip_id: 1, platform: "youtube_shorts",
      api_account_id: 11, state: "posted", platform_id: "YT1", evidence_url: "https://www.youtube.com/shorts/YT1",
      language: "es", posted_day: FROZEN_DAY, attempts: 0, last_error: null, retryable: 1,
      next_run_at: null, created_at: FROZEN_MS - 90 * 60_000, updated_at: FROZEN_MS - 90 * 60_000,
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(3);
    const jobs = jobsForClip(db, 1).filter((j) => j.state === "scheduled");
    expect(jobs.map((j) => j.platform).sort()).toEqual(["facebook_reels", "instagram_reels", "tiktok"]);
    // Escalonado F1.3 (SPEC quitar-franjas v2): sin última subida
    // en TT/IG/FB, la base es ahora (13:00) y el escalonado entre
    // plataformas del mismo clip es +0/+15/+30 min en orden TT, IG, FB.
    const byPlatform = new Map(jobs.map((j) => [j.platform as string, j.next_run_at as number]));
    expect(byPlatform.get("tiktok")).toBe(FROZEN_MS);
    expect(byPlatform.get("instagram_reels")).toBe(FROZEN_MS + 15 * 60_000);
    expect(byPlatform.get("facebook_reels")).toBe(FROZEN_MS + 30 * 60_000);
  });

  test("clip con posted en TikTok de otro día y sin jobs hoy → no crea job de TikTok (posted-ever), sí de las demás", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    db.seed("jobs", {
      id: 90, tenant_id: "sebastian", kind: "publish", clip_id: 1, platform: "tiktok",
      api_account_id: 10, state: "posted", platform_id: "TT1", evidence_url: "https://www.tiktok.com/@x/video/TT1",
      language: "es", posted_day: YESTERDAY, attempts: 0, last_error: null, retryable: 1,
      next_run_at: null, created_at: FROZEN_MS - 24 * 3600_000, updated_at: FROZEN_MS - 24 * 3600_000,
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBe(3);
    const jobs = jobsForClip(db, 1).filter((j) => j.state === "scheduled");
    expect(jobs.map((j) => j.platform).sort()).toEqual(["facebook_reels", "instagram_reels", "youtube_shorts"]);
  });

  test("clip con jobs scheduled en todas las plataformas → se salta (sin cambio)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    for (let i = 0; i < ALL_PLATFORMS.length; i++) {
      seedJob(db, { id: 10 + i, clip_id: 1, platform: ALL_PLATFORMS[i] as string, state: "scheduled", next_run_at: FROZEN_MS + 3600_000, idempotency_key: `k${i}` });
    }
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBe(0);
    expect(jobsForClip(db, 1)).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// F1b — clips sellados como publicado vuelven a evaluarse
// ---------------------------------------------------------------------------
describe("F1b: clips sellados como publicado vuelven a evaluarse", () => {
  test("clip publicado con solo YT y TT/IG/FB vinculadas → encola las 3 faltantes", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, status: "publicado", platforms: JSON.stringify(["youtube_shorts"]), published_at: FROZEN_MS - 24 * 3600_000, updated_at: FROZEN_MS - 24 * 3600_000 }));
    // YT ya publicado otro día (posted-ever): no se re-encola.
    db.seed("jobs", {
      id: 90, tenant_id: "sebastian", kind: "publish", clip_id: 1, platform: "youtube_shorts",
      api_account_id: 11, state: "posted", platform_id: "YT1", evidence_url: "https://www.youtube.com/shorts/YT1",
      language: "es", posted_day: YESTERDAY, attempts: 0, last_error: null, retryable: 1,
      next_run_at: null, created_at: FROZEN_MS - 24 * 3600_000, updated_at: FROZEN_MS - 24 * 3600_000,
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBe(3);
    const jobs = jobsForClip(db, 1).filter((j) => j.state === "scheduled");
    expect(jobs.map((j) => j.platform).sort()).toEqual(["facebook_reels", "instagram_reels", "tiktok"]);
  });

  test("clip publicado con las 4 plataformas → se salta", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, status: "publicado", published_at: FROZEN_MS - 24 * 3600_000, updated_at: FROZEN_MS - 24 * 3600_000 }));
    for (let i = 0; i < ALL_PLATFORMS.length; i++) {
      db.seed("jobs", {
        id: 90 + i, tenant_id: "sebastian", kind: "publish", clip_id: 1, platform: ALL_PLATFORMS[i] as string,
        api_account_id: 10, state: "posted", platform_id: `P${i}`, evidence_url: `https://example.com/${i}`,
        language: "es", posted_day: YESTERDAY, attempts: 0, last_error: null, retryable: 1,
        next_run_at: null, created_at: FROZEN_MS - 24 * 3600_000, updated_at: FROZEN_MS - 24 * 3600_000,
      });
    }
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBe(0);
    expect(jobsForClip(db, 1).filter((j) => j.state === "scheduled")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// F2 — el freno transitorio en ejecución reprograma, no manda a draft
// ---------------------------------------------------------------------------
describe("F2: el freno transitorio en ejecución reprograma, no manda a draft", () => {
  test("(a) job frenado por el piso de 90 min → scheduled con next_run_at = marca del gate (reserva) + azar 90–180, sin consumir intento (B2.1/B2.2)", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    // Subida posted en YT a las 11:30. La reserva de cupo tiene
    // marca MÁS RECIENTE (12:50): el re-chequeo frena por el piso
    // (hueco 10 min < 90 min) y el retryAt se calcula desde la
    // MARCA DEL GATE (12:50, max(subida, reserva)) — B2.1: el
    // mismo reloj del gate, no solo la subida posted.
    const lastPostedAt = FROZEN_MS - 90 * 60_000;
    db.seed("jobs", {
      id: 90, tenant_id: "sebastian", kind: "publish", clip_id: 900, platform: "youtube_shorts",
      api_account_id: 11, state: "posted", platform_id: "YT9", evidence_url: "https://www.youtube.com/shorts/YT9",
      language: "es", posted_day: FROZEN_DAY, attempts: 0, last_error: null, retryable: 1,
      next_run_at: null, created_at: lastPostedAt, updated_at: lastPostedAt,
    });
    // Reserva de cupo con marca MÁS RECIENTE (12:50): el retryAt
    // se calcula desde ella (B2.1), no desde la subida posted.
    const reservationMark = FROZEN_MS - 10 * 60_000;
    db.seed("publish_slots", {
      tenant_id: "sebastian", platform: "youtube_shorts", language: "es", day: FROZEN_DAY,
      reserved_count: 1, updated_at: reservationMark,
    });
    seedJob(db, { id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, r2_key: "clips/sebastian/1/aaa_x.mp4" });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian"));
    expect(r.ran).toBe(true);
    expect(r.processed).toBe(1);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("scheduled");
    expect(j?.retryable).toBe(1);
    // B2.2: la espera NO consume intento (antes era 1).
    expect(j?.attempts).toBe(0);
    // 12:50 + azar(90–180 min) (la marca del gate, no 11:30).
    // Rango, no valor exacto: el azar es Math.random en el ciclo.
    expect(j?.next_run_at).toBeGreaterThanOrEqual(reservationMark + 90 * 60_000);
    expect(j?.next_run_at).toBeLessThanOrEqual(reservationMark + 180 * 60_000);
    expect(String(j?.last_error ?? "")).toContain("menos de 90 min");
  });

  test("(b) job frenado por calidad → draft con retryable=0 (sin cambio)", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({
      id: 1,
      platforms: JSON.stringify(["youtube_shorts"]),
      viral: JSON.stringify({ platforms: { youtube_shorts: { score: 95 } }, quality_gate: { decision: "rechazado", pasa: false, fallos: ["sin_cara"], motivo: "sin cara visible" } }),
    }));
    seedJob(db, { id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, r2_key: "clips/sebastian/1/aaa_x.mp4" });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian"));
    expect(r.ran).toBe(true);
    expect(r.processed).toBe(1);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("draft");
    expect(j?.retryable).toBe(0);
    expect(String(j?.last_error ?? "")).toContain("calidad: sin cara visible");
  });

  test("(c) job con 3 intentos hoy frenado por el piso de 90 min → sigue scheduled (la espera no va a draft, B2.2)", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    // Subida posted en YT hace 30 min (< 90 min de piso): el
    // re-chequeo frena. B2.2: la espera NO va a draft aunque ya
    // haya 3 intentos usados hoy (la válvula a draft es solo para
    // fallos reales); se reprograma y los intentos quedan en 3.
    const lastPostedAt = FROZEN_MS - 30 * 60_000;
    db.seed("jobs", {
      id: 90, tenant_id: "sebastian", kind: "publish", clip_id: 900, platform: "youtube_shorts",
      api_account_id: 11, state: "posted", platform_id: "YT9", evidence_url: "https://www.youtube.com/shorts/YT9",
      language: "es", posted_day: FROZEN_DAY, attempts: 0, last_error: null, retryable: 1,
      next_run_at: null, created_at: lastPostedAt, updated_at: lastPostedAt,
    });
    // 3 intentos ya usados hoy (updated_at explícito: retriesToday
    // deriva de él).
    seedJob(db, { id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, r2_key: "clips/sebastian/1/aaa_x.mp4", attempts: 3, updated_at: FROZEN_MS });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian"));
    expect(r.ran).toBe(true);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("scheduled");
    expect(j?.retryable).toBe(1);
    expect(j?.attempts).toBe(3);
    expect(j?.next_run_at).toBeGreaterThan(FROZEN_MS);
    expect(String(j?.last_error ?? "")).toContain("menos de 90 min");
  });
});

// ---------------------------------------------------------------------------
// F2b — el 15 min también ve a los hermanos en processing
// ---------------------------------------------------------------------------
describe("F2b: el 15 min también ve a los hermanos en processing", () => {
  test("job YT en processing y otro debido en IG 5 min después → el de IG frena por 15 min y se reprograma a +15 min", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    await seedAccount(db, "meta", 12);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts", "instagram_reels"]) }));
    // Hermano en YT en processing desde las 13:00 (reclamado por
    // su grupo, con next_run_at en el futuro para que dueJobs no
    // lo tome en este ciclo).
    seedJob(db, {
      id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, state: "processing",
      run_token: "tok-a", next_run_at: FROZEN_MS + 300_000, updated_at: FROZEN_MS, created_at: FROZEN_MS - 60_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4", idempotency_key: "k-yt",
    });
    // Job debido en IG.
    seedJob(db, {
      id: 2, clip_id: 1, platform: "instagram_reels", api_account_id: 12, state: "scheduled",
      next_run_at: null, updated_at: FROZEN_MS - 5 * 60_000, created_at: FROZEN_MS - 5 * 60_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4", idempotency_key: "k-ig",
    });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian"));
    expect(r.ran).toBe(true);
    expect(r.processed).toBe(1);
    const j = jobRow(db, 2);
    expect(j?.state).toBe("scheduled");
    expect(j?.retryable).toBe(1);
    // 13:00 (última subida del clip en otra plataforma) + 15 min.
    expect(j?.next_run_at).toBe(FROZEN_MS + 15 * 60_000);
    expect(String(j?.last_error ?? "")).toContain("mismo clip en otra plataforma hace 0 min");
    // El hermano sigue en processing, sin tocar.
    expect(jobRow(db, 1)?.state).toBe("processing");
  });

  test("anti-deadlock: hermano en processing de MAYOR id no frena al job debido de menor id", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    await seedAccount(db, "meta", 12);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts", "instagram_reels"]) }));
    // Hermano YT en processing con id MAYOR que el job debido:
    // si también frenara, los 4 hermanos vencidos a la vez se
    // reprogramarían +15 min al mismo instante para siempre.
    seedJob(db, {
      id: 2, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, state: "processing",
      next_run_at: FROZEN_MS + 300_000, updated_at: FROZEN_MS, created_at: FROZEN_MS,
      r2_key: "clips/sebastian/1/aaa_x.mp4", idempotency_key: "k-yt2",
    });
    seedJob(db, {
      id: 1, clip_id: 1, platform: "instagram_reels", api_account_id: 12, state: "scheduled",
      next_run_at: null, updated_at: FROZEN_MS - 5 * 60_000, created_at: FROZEN_MS - 5 * 60_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4", idempotency_key: "k-ig1",
    });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian"));
    expect(r.ran).toBe(true);
    const j = jobRow(db, 1);
    expect(String(j?.last_error ?? "")).not.toContain("mismo clip en otra plataforma");
  });
});

// ---------------------------------------------------------------------------
// F3 — el freno A4 solo cuenta bloqueos duros
// ---------------------------------------------------------------------------
describe("F3: el freno A4 solo cuenta bloqueos duros", () => {
  test("todas las plataformas frenadas solo por el tope rolling 24 h durante 3 ciclos → al 4.º sigue permitiendo (0 intentos A4)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    // B3 (spec 2026-11-27): el piso de 90 min ya NO frena la
    // creación en el auto-enqueue (el gate se evalúa en C', donde
    // el piso ya pasó, y el job nace programado para después del
    // piso). El freno transitorio que sí frena en creación es el
    // tope rolling 24 h: 6 publicados hoy por plataforma llenan
    // la ventana (tope 3 en TT/IG/FB, 6 en YT) y la proyección no
    // encuentra hueco hoy (no-derrame). El freno es transitorio,
    // no un bloqueo duro: no consume A4.
    // 6 publicados hoy por plataforma: 11:00, 11:15, 11:30, 12:00,
    // 12:15 y 12:30 (FROZEN_MS = 13:00). La ventana rolling está
    // llena (6/6 en YT, 6/3 en el resto) y el empuje a V+24 h cae
    // mañana (no-derrame).
    const postedAt = [FROZEN_MS - 2 * 3600_000, FROZEN_MS - 105 * 60_000, FROZEN_MS - 90 * 60_000, FROZEN_MS - 1 * 3600_000, FROZEN_MS - 45 * 60_000, FROZEN_MS - 30 * 60_000];
    for (let i = 0; i < ALL_PLATFORMS.length; i++) {
      for (let k = 0; k < 6; k++) {
        const at = postedAt[k] as number;
        db.seed("jobs", {
          id: 90 + i * 10 + k, tenant_id: "sebastian", kind: "publish", clip_id: 900 + i, platform: ALL_PLATFORMS[i] as string,
          api_account_id: 10, state: "posted", platform_id: `P${i}${k}`, evidence_url: `https://example.com/${i}${k}`,
          language: "es", posted_day: FROZEN_DAY, attempts: 0, last_error: null, retryable: 1,
          next_run_at: null, created_at: at, updated_at: at,
        });
      }
    }
    const env = makeEnv(db, new FakeR2());
    // 4 ciclos con el reloj avanzando: T, T+1 min, T+6 min, T+21 min.
    const times = [FROZEN_MS, FROZEN_MS + 60_000, FROZEN_MS + 6 * 60_000, FROZEN_MS + 21 * 60_000];
    for (const t of times) {
      const iso = new Date(t).toISOString();
      const r = await withFrozenDate(iso, () => autoEnqueueTopClips(env, "sebastian"));
      expect(r.enabled).toBe(true);
      expect(r.enqueued).toBe(0);
    }
    expect(jobsForClip(db, 1)).toHaveLength(0);
    // Invariante F3: el clip NUNCA se aparca por frenos
    // transitorios. Con persistencia D1 (0045) la siembra ya no lee
    // clip_events: sin intento duro no hay fila en
    // auto_enqueue_attempts y el contador queda en 0 en los 4
    // ciclos (antes de 0045 la siembra asumía 1 desde los eventos
    // "Publicación frenada").
    const st = getAutoEnqueueState(1, FROZEN_DAY);
    expect(st?.attemptsToday ?? 0).toBe(0);
    expect(autoEnqueueAllowed(st ?? { attemptsToday: 0, lastAttemptMs: null }, FROZEN_MS + 21 * 60_000).allowed).toBe(true);
  });

  test("mismo escenario con bloqueo por calidad (sin veredicto válido) → al 4.º ciclo está aparcado (3 intentos)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // B4.1 (spec 2026-11-27): un veredicto RECHAZADO firme ya no
    // llega aquí (se salta antes de evaluar, sin intento A4 — ver
    // B4.3). El bloqueo duro que sí aparca es el clip SIN veredicto
    // válido: el gate lo frena por calidad en cada ciclo y A4 lo
    // aparca al 3.er intento.
    db.seed("clips", clipRow({
      id: 1,
      viral: JSON.stringify({
        platforms: { youtube_shorts: { score: 95 }, tiktok: { score: 95 }, instagram_reels: { score: 95 }, facebook_reels: { score: 95 } },
        quality_gate: { decision: "pendiente_revision", pasa: false, fallos: ["sin_veredicto"], motivo: "validación pendiente" },
      }),
    }));
    const env = makeEnv(db, new FakeR2());
    const times = [FROZEN_MS, FROZEN_MS + 60_000, FROZEN_MS + 6 * 60_000, FROZEN_MS + 21 * 60_000];
    for (const t of times) {
      const iso = new Date(t).toISOString();
      const r = await withFrozenDate(iso, () => autoEnqueueTopClips(env, "sebastian"));
      expect(r.enabled).toBe(true);
      expect(r.enqueued).toBe(0);
    }
    const st = getAutoEnqueueState(1, FROZEN_DAY);
    expect(st?.attemptsToday).toBe(3);
    expect(autoEnqueueAllowed(st ?? { attemptsToday: 0, lastAttemptMs: null }, FROZEN_MS + 21 * 60_000).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// F4 — el presupuesto de evaluación no lo consumen los saltos
// ---------------------------------------------------------------------------
describe("F4: el presupuesto de evaluación no lo consumen los saltos", () => {
  test("10 clips saltados por hasVigente + 1 válido en la posición 11 → el válido se encola en el mismo ciclo", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // 10 clips saltados (score 90: van antes en la Cola) con job
    // scheduled en LAS 4 plataformas (hasVigente los cubre por
    // completo: con un job en solo una plataforma, F1 encolaría
    // las demás vinculadas); el válido (score 80) queda en la
    // posición 11.
    // B3 (spec 2026-11-27): los saltados ya NO pueden ser jobs
    // `scheduled` de hoy — 10 programados por plataforma llenan
    // la ventana rolling y el clip válido no podría crearse. Se
    // siembran como `posted` de ayer (>24 h): hasVigente los sigue
    // cubriendo por completo, pero no cuentan en la proyección.
    for (let i = 1; i <= 10; i++) {
      db.seed("clips", clipRow({ id: i, score: 90, platforms: JSON.stringify(["tiktok"]) }));
      for (let p = 0; p < ALL_PLATFORMS.length; p++) {
        seedJob(db, { id: 100 + i * 10 + p, clip_id: i, platform: ALL_PLATFORMS[p] as string, state: "posted", posted_day: YESTERDAY, next_run_at: null, created_at: FROZEN_MS - 25 * 3600_000, updated_at: FROZEN_MS - 25 * 3600_000, idempotency_key: `skip-${i}-${p}` });
      }
    }
    db.seed("clips", clipRow({ id: 11, score: 80 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(4);
    expect(jobsForClip(db, 11).filter((j) => j.state === "scheduled")).toHaveLength(4);
  });

  test("tope de escaneados 60: con 59 saltados el válido en la posición 60 se encola; con 60 saltados el de la 61 no se visita", async () => {
    for (const [skipped, shouldEnqueue] of [[59, true], [60, false]] as const) {
      const db = new FakeD1();
      await seedAllAccounts(db);
      seedRunning(db);
      seedSettings(db, { auto_publish_top: true });
      for (let i = 1; i <= skipped; i++) {
        db.seed("clips", clipRow({ id: i, score: 90, platforms: JSON.stringify(["tiktok"]) }));
        for (let p = 0; p < ALL_PLATFORMS.length; p++) {
          seedJob(db, { id: 100 + i * 10 + p, clip_id: i, platform: ALL_PLATFORMS[p] as string, state: "posted", posted_day: YESTERDAY, next_run_at: null, created_at: FROZEN_MS - 25 * 3600_000, updated_at: FROZEN_MS - 25 * 3600_000, idempotency_key: `skip-${i}-${p}` });
        }
      }
      const validId = skipped + 1;
      db.seed("clips", clipRow({ id: validId, score: 80 }));
      const env = makeEnv(db, new FakeR2());
      const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
      expect(r.enabled).toBe(true);
      expect(r.enqueued).toBe(shouldEnqueue ? 4 : 0);
      expect(jobsForClip(db, validId).filter((j) => j.state === "scheduled")).toHaveLength(shouldEnqueue ? 4 : 0);
    }
  });
});

// ---------------------------------------------------------------------------
// F6 — barrido de drafts transitorios en el ciclo
// ---------------------------------------------------------------------------
describe("F6: barrido de drafts transitorios en el ciclo", () => {
  test("draft de hoy con last_error transitorio y gate que ya pasa → tras el ciclo está scheduled", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    seedJob(db, {
      id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, state: "draft",
      last_error: "gate de publicación: espaciamiento: menos de 2 h desde la última subida en esta plataforma",
      retryable: 0, attempts: 0, updated_at: FROZEN_MS, created_at: FROZEN_MS - 3600_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4",
    });
    const bucket = new FakeR2();
    bucket.store.set("clips/sebastian/1/aaa_x.mp4", MP4_FAKE);
    const env = makeEnv(db, bucket);
    // El adaptador de YouTube da 500 reintentable: el job revivido
    // se ejecuta y vuelve a scheduled por markFailed (backoff).
    stubFetchYoutube500();
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian", { force: true }));
    expect(r.ran).toBe(true);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("scheduled");
    expect(j?.attempts).toBe(1);
  });

  test("draft con motivo duro (calidad) → sigue en draft", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    seedJob(db, {
      id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, state: "draft",
      last_error: "gate de publicación: calidad: sin veredicto válido (validación pendiente_revision)",
      retryable: 0, attempts: 0, updated_at: FROZEN_MS, created_at: FROZEN_MS - 3600_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4",
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian", { force: true }));
    expect(r.ran).toBe(true);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("draft");
    expect(j?.attempts).toBe(0);
  });

  test("draft con 3 reintentos hoy → sigue en draft", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    seedRunning(db);
    db.seed("clips", clipRow({ id: 1, platforms: JSON.stringify(["youtube_shorts"]) }));
    seedJob(db, {
      id: 1, clip_id: 1, platform: "youtube_shorts", api_account_id: 11, state: "draft",
      last_error: "gate de publicación: espaciamiento: menos de 2 h desde la última subida en esta plataforma",
      retryable: 0, attempts: 3, updated_at: FROZEN_MS, created_at: FROZEN_MS - 3600_000,
      r2_key: "clips/sebastian/1/aaa_x.mp4",
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => runWorkerCycle(env, "sebastian", { force: true }));
    expect(r.ran).toBe(true);
    const j = jobRow(db, 1);
    expect(j?.state).toBe("draft");
    expect(j?.attempts).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Piso 3/día (SPEC piso-3-por-dia v2 §2): pase del piso en
// autoEnqueueTopClips, después del bucle principal y del pase de
// sellados. NOTA: en un solo ciclo el bucle principal ya intenta
// cada (clip, canal) de la Cola, así que el pase rara vez encola
// algo que el bucle no intentó: su aporte observable en un ciclo
// es el evento de déficit (y el tope: YT para en 3). Estos tests
// verifican el comportamiento integrado (canal llega al piso,
// evento con el motivo correcto, respeto del presupuesto y salto
// de canales no vivos), no qué clausura creó cada job.
// ---------------------------------------------------------------------------
describe("Piso 3/día: pase del piso en autoEnqueueTopClips (§2)", () => {
  test("con stock 3 y puertas libres, cada canal llega al piso 3 sin evento de déficit", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80 }));
    db.seed("clips", clipRow({ id: 3, score: 70 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    for (const p of ALL_PLATFORMS) {
      expect(scheduledJobs(db, p)).toHaveLength(3);
    }
    expect(floorEvents(db)).toHaveLength(0);
  });

  test("con stock 1 encola 1 por canal y escribe el evento de déficit con motivo 'sin clips'", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(4);
    for (const p of ALL_PLATFORMS) {
      expect(scheduledJobs(db, p)).toHaveLength(1);
    }
    const events = floorEvents(db);
    expect(events).toHaveLength(4);
    for (const p of ALL_PLATFORMS) {
      const ev = events.find((e) => (e.message as string).includes(`${p} es:`));
      expect(ev).toBeDefined();
      expect(ev?.message as string).toContain("Piso 3/día no cubierto");
      expect(ev?.message as string).toContain("0/3 publicados hoy");
      expect(ev?.message as string).toContain("motivo: sin clips");
    }
  });

  test("el rolling 24 h frena el pase: no encola en ese canal y deja evento con motivo 'rolling'", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80 }));
    db.seed("clips", clipRow({ id: 3, score: 70 }));
    // 5 publicados en TikTok en las últimas 24 h, pero AYER
    // (publishedToday=0, publishedLast24h=5): el rolling frena
    // aunque el piso de hoy esté en 0. (CUOTAS 2026-11-30 13:18:
    // el rolling es 5, no 3.)
    seedPostedJob(db, { id: 901, clip_id: 901, platform_id: "TT1", posted_day: YESTERDAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, platform_id: "TT2", posted_day: YESTERDAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 903, clip_id: 903, platform_id: "TT3", posted_day: YESTERDAY, created_at: FROZEN_MS - 3 * 3600_000, updated_at: FROZEN_MS - 3 * 3600_000 });
    seedPostedJob(db, { id: 904, clip_id: 904, platform_id: "TT4", posted_day: YESTERDAY, created_at: FROZEN_MS - 4 * 3600_000, updated_at: FROZEN_MS - 4 * 3600_000 });
    seedPostedJob(db, { id: 905, clip_id: 905, platform_id: "TT5", posted_day: YESTERDAY, created_at: FROZEN_MS - 5 * 3600_000, updated_at: FROZEN_MS - 5 * 3600_000 });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok")).toHaveLength(0);
    expect(scheduledJobs(db, "youtube_shorts")).toHaveLength(3);
    expect(scheduledJobs(db, "instagram_reels")).toHaveLength(3);
    expect(scheduledJobs(db, "facebook_reels")).toHaveLength(3);
    const events = floorEvents(db);
    expect(events).toHaveLength(1);
    expect(events[0]?.message as string).toContain("Piso 3/día no cubierto en tiktok es: 0/3 publicados hoy, motivo: rolling.");
  });

  test("CUOTAS 3–5: con 2 publicados en TikTok ES en 24 h, el ciclo encola al menos 1 más (piso 3)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // 2 publicados hoy en TikTok, hace 3 y 4 h (fuera del piso de
    // 90 min, dentro del rolling 5): el piso 3 exige 1 más.
    seedPostedJob(db, { id: 901, clip_id: 901, platform_id: "TT1", posted_day: FROZEN_DAY, created_at: FROZEN_MS - 3 * 3600_000, updated_at: FROZEN_MS - 3 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, platform_id: "TT2", posted_day: FROZEN_DAY, created_at: FROZEN_MS - 4 * 3600_000, updated_at: FROZEN_MS - 4 * 3600_000 });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80, language: "en" }));
    db.seed("clips", clipRow({ id: 3, score: 70, language: "en" }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok")).toHaveLength(1);
  });

  test("CUOTAS: los 5 publicados de kaez en TikTok no gastan el cupo de sebastián", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // 5 publicados de KAEZ en TikTok en las últimas 24 h: el
    // rolling de sebastián sigue en 0 (los conteos son por tenant).
    for (let i = 0; i < 5; i++) {
      seedPostedJob(db, { id: 901 + i, tenant_id: "kaez", clip_id: 901 + i, platform_id: `TTK${i}`, posted_day: FROZEN_DAY, created_at: FROZEN_MS - (i + 1) * 3600_000, updated_at: FROZEN_MS - (i + 1) * 3600_000 });
    }
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok")).toHaveLength(1);
  });

  test("clips EN sin cuentas EN no gastan presupuesto: el ciclo llega a los ES y encola", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // 5 clips EN sin cuentas EN: need vacío (sin cuenta lista en
    // su idioma), no consumen `considered` (2026-12-02: antes
    // gastaban los 5 y el ciclo nunca llegaba a los ES viables).
    for (let i = 1; i <= 5; i++) {
      db.seed("clips", clipRow({ id: i, score: 100 - i, language: "en" }));
    }
    for (let i = 6; i <= 8; i++) {
      db.seed("clips", clipRow({ id: i, score: 60 - (i - 6), language: "es" }));
    }
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.considered).toBe(3);
    expect(r.enqueued).toBeGreaterThan(0);
    expect(scheduledJobs(db).length).toBeGreaterThan(0);
  });

  test("salta el canal en pausa: sin jobs y sin evento de piso para él (los demás sí avisan)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true, account_pauses: { "10": FROZEN_MS + 48 * 3600_000 } });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok")).toHaveLength(0);
    const events = floorEvents(db);
    expect(events.some((e) => (e.message as string).includes("tiktok es:"))).toBe(false);
    expect(events).toHaveLength(3);
  });

  test("regresión 2026-12-04: el día libre ya no salta el canal (7 días/semana)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    const weekKey = santiagoWeekKey(FROZEN_MS);
    const weekday = new Date("2026-11-19T12:00:00Z").getUTCDay(); // jueves = 4
    seedSettings(db, { auto_publish_top: true, tiktok_days_per_week: 6, rest_day_overrides: { "10": { week: weekKey, weekday } } });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok").length).toBeGreaterThan(0);
    const events = floorEvents(db);
    expect(events.some((e) => (e.message as string).includes("tiktok es:"))).toBe(true);
  });

  test("salta el canal sin credencial verificada: sin jobs y sin evento de piso para él", async () => {
    const db = new FakeD1();
    await seedAccount(db, "youtube", 11);
    await seedAccount(db, "meta", 12);
    // TikTok sin credencial verificada (verify_ok 0, sin
    // credential_enc): el pase lo salta sin evento.
    db.seed("api_accounts", {
      id: 10, tenant_id: "sebastian", platform: "tiktok", language: "es", label: "TikTok ES",
      credential: "", credential_enc: "", extra: "", extra_enc: "", status: "conectada", note: "",
      created_at: 1, verified_at: null, verify_ok: 0, verify_message: "",
      first_published_at: FROZEN_MS - 40 * 86400_000, published_count: 20, strikes: 0,
      maturity: "establecida", maturity_checked_day: FROZEN_DAY,
    });
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "tiktok")).toHaveLength(0);
    const events = floorEvents(db);
    expect(events.some((e) => (e.message as string).includes("tiktok es:"))).toBe(false);
    expect(events).toHaveLength(3);
  });

  test("YT con 2 publicados hoy encola exactamente 1 (para en el piso 3, no hasta 5)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // 2 publicados en YT hoy, hace 3 y 4 h (fuera del piso de
    // 90 min, dentro del rolling 6).
    seedPostedJob(db, { id: 901, clip_id: 901, platform: "youtube_shorts", api_account_id: 11, platform_id: "YT1", evidence_url: "https://www.youtube.com/shorts/YT1", posted_day: FROZEN_DAY, created_at: FROZEN_MS - 3 * 3600_000, updated_at: FROZEN_MS - 3 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, platform: "youtube_shorts", api_account_id: 11, platform_id: "YT2", evidence_url: "https://www.youtube.com/shorts/YT2", posted_day: FROZEN_DAY, created_at: FROZEN_MS - 4 * 3600_000, updated_at: FROZEN_MS - 4 * 3600_000 });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80, language: "en" }));
    db.seed("clips", clipRow({ id: 3, score: 70, language: "en" }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(scheduledJobs(db, "youtube_shorts")).toHaveLength(1);
    const events = floorEvents(db);
    expect(events.some((e) => (e.message as string).includes("youtube_shorts es:"))).toBe(false);
    expect(events).toHaveLength(3); // TT, IG, FB siguen cortos (stock ES agotado)
  });

  test("el next_run_at respeta el piso de 90 min (última + azar 90–180, no inmediato)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    // Última subida en TikTok hace 2 h: el job nuevo nace en
    // última + azar(90–180), nunca antes de ahora.
    const lastPostedAt = FROZEN_MS - 2 * 3600_000;
    seedPostedJob(db, { id: 901, clip_id: 901, platform_id: "TT1", evidence_url: "https://example.com/tt1", posted_day: FROZEN_DAY, created_at: lastPostedAt, updated_at: lastPostedAt });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    const tt = scheduledJobs(db, "tiktok");
    expect(tt).toHaveLength(1);
    const nextRunAt = tt[0]?.next_run_at as number;
    expect(nextRunAt).toBeGreaterThanOrEqual(FROZEN_MS);
    expect(nextRunAt).toBeGreaterThanOrEqual(lastPostedAt + 90 * 60_000);
    expect(nextRunAt).toBeLessThanOrEqual(lastPostedAt + 180 * 60_000 + 15 * 60_000);
  });
});

// ---------------------------------------------------------------------------
// B3.5 (spec 2026-11-27): el planificador proyecta la ventana rolling
// al crear (posted + programados), empuja a V+24 h (máx 3) y no
// derrama fuera del día.
// ---------------------------------------------------------------------------
describe("B3.5: el planificador proyecta la ventana rolling al crear", () => {
  test("ventana llena por programados: el candidato se empuja fuera de hoy → no se crea (no-derrame)", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // 2 posted hoy (11:00, 12:00) + 1 scheduled (12:30): ventana llena (tope 3).
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    seedScheduledJob(db, { id: 903, clip_id: 903, next_run_at: FROZEN_MS - 30 * 60_000, created_at: FROZEN_MS - 30 * 60_000, updated_at: FROZEN_MS - 30 * 60_000 });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(0);
    expect(r.blocked).toEqual(["tiktok: tope rolling 24 h alcanzado: 3/3 en tiktok (últimas 24 h)"]);
  });

  test("ventana llena por programados: el candidato se empuja a V+24 h dentro de hoy", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // 2 posted ayer (14:00, 15:00) + 1 scheduled ayer (16:00): ventana llena a las 13:00.
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: YESTERDAY, created_at: FROZEN_MS - 23 * 3600_000, updated_at: FROZEN_MS - 23 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: YESTERDAY, created_at: FROZEN_MS - 22 * 3600_000, updated_at: FROZEN_MS - 22 * 3600_000 });
    seedScheduledJob(db, { id: 903, clip_id: 903, next_run_at: FROZEN_MS - 21 * 3600_000, created_at: FROZEN_MS - 21 * 3600_000, updated_at: FROZEN_MS - 21 * 3600_000 });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
    // V = posted más viejo (ayer 14:00) → V+24 h = hoy 14:00.
    expect(r.jobs[0]?.next_run_at).toBe(FROZEN_MS + 60 * 60_000);
  });

  test("3 empujes sin liberar dentro de hoy → no se crea", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    // 8 programados en el pasado, cada 3 h: cada empuje libera solo
    // el más viejo y la ventana sigue llena (P=10 → 9 → 8 → 7).
    const hoursAgo = [23, 20, 17, 14, 11, 8, 5, 2];
    hoursAgo.forEach((h, i) => {
      seedScheduledJob(db, { id: 910 + i, clip_id: 910 + i, next_run_at: FROZEN_MS - h * 3600_000, created_at: FROZEN_MS - h * 3600_000, updated_at: FROZEN_MS - h * 3600_000 });
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(0);
    // P final (a las 20:00, tras 3 empujes): 2 posted + 5 programados = 7.
    expect(r.blocked).toEqual(["tiktok: tope rolling 24 h alcanzado: 7/3 en tiktok (últimas 24 h)"]);
  });

  test("sin regresión: con ventana libre, el candidato es idéntico a hoy", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
    expect(r.jobs[0]?.next_run_at).toBe(FROZEN_MS);
  });

  test("P0: un scheduled que ya esperó por rolling NO cuenta y el job se crea", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // 2 posted hoy (11:00, 12:00) + 1 scheduled (12:30) con
    // last_error de espera por rolling (reprogramado a V+24 h).
    // Sin la exclusión la ventana da 3/3 y nada se crea (el
    // autobloqueo IG 8/3 del 27-11); con ella, 2/3 y se crea.
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    seedScheduledJob(db, { id: 903, clip_id: 903, next_run_at: FROZEN_MS - 30 * 60_000, created_at: FROZEN_MS - 30 * 60_000, updated_at: FROZEN_MS - 30 * 60_000, last_error: "gate de publicación: tope rolling 24 h alcanzado: 3/3 en tiktok (últimas 24 h)" });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
  });

  test("P0: un scheduled vencido que ya rebotó por otro motivo NO cuenta", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // Igual que el anterior, pero la espera fue por espaciamiento
    // (no por rolling): también se excluye — ya tuvo su
    // oportunidad y el ciclo lo re-ejecuta igual; contarlo
    // duplicaría el hueco.
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    seedScheduledJob(db, { id: 903, clip_id: 903, next_run_at: FROZEN_MS - 30 * 60_000, created_at: FROZEN_MS - 30 * 60_000, updated_at: FROZEN_MS - 30 * 60_000, last_error: "gate de publicación: menos de 90 min desde la última publicación en tiktok" });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
  });

  test("P0: el motivo de bloqueo distingue posted / proyectado / excluidos", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 3 }); // B3.5 prueba la proyección, no la cuota: rolling fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // 3 posted hoy (ventana llena de verdad) + 1 scheduled con
    // espera por rolling: el bloqueo sigue siendo 3/3, pero el
    // evento del clip dice cuántos se excluyeron.
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 3 * 3600_000, updated_at: FROZEN_MS - 3 * 3600_000 });
    seedPostedJob(db, { id: 902, clip_id: 902, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 2 * 3600_000, updated_at: FROZEN_MS - 2 * 3600_000 });
    seedPostedJob(db, { id: 903, clip_id: 903, posted_day: FROZEN_DAY, created_at: FROZEN_MS - 1 * 3600_000, updated_at: FROZEN_MS - 1 * 3600_000 });
    seedScheduledJob(db, { id: 904, clip_id: 904, next_run_at: FROZEN_MS - 30 * 60_000, created_at: FROZEN_MS - 30 * 60_000, updated_at: FROZEN_MS - 30 * 60_000, last_error: "gate de publicación: tope rolling 24 h alcanzado: 3/3 en tiktok (últimas 24 h)" });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(0);
    expect(r.blocked).toEqual(["tiktok: tope rolling 24 h alcanzado: 3/3 en tiktok (últimas 24 h)"]);
    const events = (db.tables["clip_events"] ?? []).map((e) => String(e.message ?? ""));
    expect(events.some((m) => m.includes("(proyectado: 3 posted + 0 programados; 1 excluidos: vencidos o reintentados por rolling)"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B3.6 (spec 2026-11-27): el tope diario también se proyecta
// (posted de hoy + programados hasta el candidato).
// ---------------------------------------------------------------------------
describe("B3.6: el tope diario proyectado frena la creación", () => {
  test("plan proyectado: 2 programados cubren el plan 2 → no se crea", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { tiktok_plan: 2, tiktok_max: 3 }); // B3.6 prueba la proyección del plan: techo fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    seedScheduledJob(db, { id: 903, clip_id: 903, next_run_at: FROZEN_MS + 1 * 3600_000, created_at: FROZEN_MS, updated_at: FROZEN_MS });
    seedScheduledJob(db, { id: 904, clip_id: 904, next_run_at: FROZEN_MS + 2 * 3600_000, created_at: FROZEN_MS, updated_at: FROZEN_MS });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(0);
    expect(r.blocked).toEqual(["tiktok: plan del día cubierto: 2/2 en tiktok (techo 3)"]);
  });

  test("techo proyectado: 3 programados llegan al techo 3 con rolling 6 → no se crea", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 6, tiktok_plan: 3, tiktok_max: 3 }); // B3.6 prueba la proyección del techo: techo fijado en 3
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    [1, 2, 3].forEach((h, i) => {
      seedScheduledJob(db, { id: 903 + i, clip_id: 903 + i, next_run_at: FROZEN_MS + h * 3600_000, created_at: FROZEN_MS, updated_at: FROZEN_MS });
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(0);
    expect(r.blocked).toEqual(["tiktok: tope diario alcanzado: 3/3 en tiktok"]);
  });

  test("diagnóstico 2026-11-30: 2 programados que YA rebotaron por rolling no consumen el tope diario", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, { rolling_24h_max: 6, tiktok_plan: 2, tiktok_max: 2 });
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // Dos jobs programados que ya rebotaron por el tope rolling:
    // tuvieron su oportunidad y el ciclo los re-ejecuta igual;
    // sin este fix la proyección diaria los cuenta (2/2) y ningún
    // clip nuevo se puede encolar en todo el día.
    [1, 2].forEach((h, i) => {
      seedScheduledJob(db, { id: 903 + i, clip_id: 903 + i, next_run_at: FROZEN_MS + h * 3600_000, created_at: FROZEN_MS, updated_at: FROZEN_MS, last_error: "gate de publicación: tope rolling 24 h alcanzado: 3/3 en tiktok (últimas 24 h)" });
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 0 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// B4.3 (spec 2026-11-27): un clip con veredicto rechazado no se
// evalúa en el auto-enqueue (no consume considered/evaluated, no
// deja intento A4 ni evento de freno); sin veredicto, igual que hoy.
// ---------------------------------------------------------------------------
describe("B4.3: el rechazado no se evalúa en el auto-enqueue", () => {
  test("clip con veredicto rechazado: no consume considered, no deja intento A4 ni evento de freno", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({
      id: 1,
      viral: JSON.stringify({
        platforms: { youtube_shorts: { score: 95 }, tiktok: { score: 95 }, instagram_reels: { score: 95 }, facebook_reels: { score: 95 } },
        quality_gate: { decision: "rechazado", pasa: false, fallos: ["sin_cara"], motivo: "sin cara visible" },
      }),
    }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.considered).toBe(0);
    expect(r.enqueued).toBe(0);
    expect(r.blocked).toBe(0);
    expect(getAutoEnqueueState(1, FROZEN_DAY)).toBeNull();
    expect((db.tables["clip_events"] ?? [])).toHaveLength(0);
  });

  test("clip sin veredicto sigue igual que hoy: se encola", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.considered).toBe(1);
    expect(r.enqueued).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// D2 (orden del usuario 2026-11-27 06:43, ventana 24 h): el primer
// job del día siguiente se ancla a ~00:00, no deriva a las 03:07.
// ---------------------------------------------------------------------------
describe("D2: el primer job del día se ancla a ~00:00", () => {
  test("última subida 22:00 + retardo máximo → el job nace a las 00:30 de mañana, no a la 01:00", async () => {
    const db = new FakeD1();
    await seedAccount(db, "tiktok", 10);
    seedRunning(db);
    seedSettings(db, {});
    const clip = clipRow({ id: 1, platforms: JSON.stringify(["tiktok"]) });
    db.seed("clips", clip);
    // Última subida hoy 22:00 (Santiago). Ahora son las 23:00.
    const lastPostedAt = Date.parse("2026-11-19T01:00:00.000Z"); // 2026-11-18 22:00 -03
    seedPostedJob(db, { id: 901, clip_id: 901, posted_day: "2026-11-18", created_at: lastPostedAt, updated_at: lastPostedAt });
    const env = makeEnv(db, new FakeR2());
    // rng=1: retardo máximo (180 min) → sin el ancla el candidato caería a la 01:00 de mañana.
    const r = await withFrozenDate("2026-11-19T02:00:00.000Z", () => tryEnqueueClipPublish(env, "sebastian", clip as unknown as ClipRow, { actor: "worker", rng: () => 1 }));
    expect(r.jobs).toHaveLength(1);
    expect(r.blocked).toEqual([]);
    // Ancla: 00:00 de mañana + jitter (rng=1 → 30 min) = 00:30.
    expect(r.jobs[0]?.next_run_at).toBe(Date.parse("2026-11-19T03:30:00.000Z"));
    // El ancla respeta el piso de 90 min desde la última subida (22:00 → 23:30).
    expect(r.jobs[0]?.next_run_at as number).toBeGreaterThanOrEqual(lastPostedAt + 90 * 60_000);
  });
});


// ---------------------------------------------------------------------------
// REGLA 2026-12-01 (mismo video en todas las redes, orden del
// usuario 1-dic): un momento sale UNA vez y ese MISMO vídeo se
// sube a TikTok, YouTube, Instagram y Facebook del tenant (sin
// compartir entre seba y kaez). No es un vídeo distinto por red,
// ni un sorteo por red.
// ---------------------------------------------------------------------------
describe("REGLA 2026-12-01: mismo video en todas las redes", () => {
  test("stock 2 clips ES: cada plataforma encola LOS MISMOS 2 momentos (no 2 distintos por red)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(8);
    for (const p of ALL_PLATFORMS) {
      expect(scheduledJobs(db, p).map((j) => j.clip_id).sort()).toEqual([1, 2]);
    }
  });

  test("el canal que frena el clip top solo por minutos (cross15) NO toma otro clip en ese ciclo: espera a ese clip", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, score: 90 }));
    db.seed("clips", clipRow({ id: 2, score: 80 }));
    // Hermano del clip 1 en YouTube en `processing` AHORA: el
    // intento de TikTok, IG y FB para el clip 1 frena por cross15
    // (0 min < 15 min), y los tres canales deben esperar al clip
    // 1 en este ciclo en vez de tomar el clip 2 (la espera es por
    // plataforma: el freno es el mismo hermano en processing).
    db.seed("jobs", {
      id: 900, tenant_id: "sebastian", kind: "publish", clip_id: 1,
      platform: "youtube_shorts", api_account_id: 11, state: "processing",
      platform_id: null, evidence_url: null, language: "es", posted_day: null,
      attempts: 0, last_error: null, retryable: 1, next_run_at: null,
      created_at: FROZEN_MS, updated_at: FROZEN_MS,
    });
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enabled).toBe(true);
    expect(r.enqueued).toBe(1);
    // TikTok, IG y FB: nada en este ciclo (esperan al clip 1, no
    // toman el 2). En el ciclo siguiente, pasados los 15 min, el
    // clip 1 sale ahí.
    expect(scheduledJobs(db, "tiktok")).toHaveLength(0);
    expect(scheduledJobs(db, "instagram_reels")).toHaveLength(0);
    expect(scheduledJobs(db, "facebook_reels")).toHaveLength(0);
    // YouTube: solo el clip 2 (el 1 ya está en processing).
    expect(scheduledJobs(db, "youtube_shorts").map((j) => j.clip_id)).toEqual([2]);
  });
});

// ---------------------------------------------------------------------------
// Cupo de diversidad (2026-12-02): máx. 2 momentos por influencer/día/idioma
// ---------------------------------------------------------------------------
describe("Cupo de diversidad por influencer (2026-12-02)", () => {
  function seedTwoPostedToday(db: FakeD1, influencerId: number): void {
    for (const clipId of [90, 91]) {
      db.seed("clips", clipRow({ id: clipId, influencer_id: influencerId, archived: 1 }));
      seedPostedJob(db, { id: 900 + clipId, clip_id: clipId });
    }
  }

  test("con 2 momentos hoy, el tercero del mismo influencer se salta y entra la alternativa (y el sin influencer)", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    seedTwoPostedToday(db, 7);
    db.seed("clips", clipRow({ id: 1, influencer_id: 7, score: 90 }));
    db.seed("clips", clipRow({ id: 2, influencer_id: 8, score: 80 }));
    db.seed("clips", clipRow({ id: 3, influencer_id: null, score: 70 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBeGreaterThan(0);
    expect(jobsForClip(db, 1).filter((j) => j.state === "scheduled")).toHaveLength(0);
    expect(jobsForClip(db, 2).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
    expect(jobsForClip(db, 3).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
  });

  test("fail-open: sin alternativa, el mejor sobre el cupo pasa y queda registrado", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    seedTwoPostedToday(db, 7);
    db.seed("clips", clipRow({ id: 1, influencer_id: 7, score: 90 }));
    const env = makeEnv(db, new FakeR2());
    const r = await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(r.enqueued).toBeGreaterThan(0);
    expect(jobsForClip(db, 1).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
    const events = (db.tables["worker_events"] ?? []).filter(
      (e) => typeof e.message === "string" && (e.message as string).includes("fail-open"),
    );
    expect(events.length).toBeGreaterThan(0);
  });

  test("dentro del ciclo: el tercer momento del mismo influencer se salta", async () => {
    const db = new FakeD1();
    await seedAllAccounts(db);
    seedRunning(db);
    seedSettings(db, { auto_publish_top: true });
    db.seed("clips", clipRow({ id: 1, influencer_id: 7, score: 90 }));
    db.seed("clips", clipRow({ id: 2, influencer_id: 7, score: 85 }));
    db.seed("clips", clipRow({ id: 3, influencer_id: 7, score: 80 }));
    db.seed("clips", clipRow({ id: 4, influencer_id: 8, score: 70 }));
    const env = makeEnv(db, new FakeR2());
    await withFrozenDate(FROZEN_ISO, () => autoEnqueueTopClips(env, "sebastian"));
    expect(jobsForClip(db, 1).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
    expect(jobsForClip(db, 2).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
    expect(jobsForClip(db, 3).filter((j) => j.state === "scheduled")).toHaveLength(0);
    expect(jobsForClip(db, 4).filter((j) => j.state === "scheduled").length).toBeGreaterThan(0);
  });
});
