// Tests del módulo "SABÍAS QUE" (migración 0046, 2026-11-30):
// validación, transiciones de estado, encolado por idioma (ES 4
// plataformas, EN 2), rechazo de encolar sin aprobación, puertas
// (rolling, viralidad, SEO, MP4, idempotencia), descubridor
// (clasificación, dedup, throttle) y SEPARACIÓN DE COLAS (regla
// 2026-11-30 11:43: los "sabías que" no compiten con los clips:
// sus propios contadores rolling/diarios/espaciamiento/slots,
// sus propios umbrales y su propio orden por puntaje).
// Sin red real ni D1 real: FakeD1 en memoria (evaluador SQL
// mínimo para las consultas que tocan estas rutas) + tiempo
// congelado con withFrozenDate (copia de analytics-auto.test.ts):
// 2026-11-19T16:00Z = 13:00 en Santiago.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Env } from "../src/cloudflare";
import {
  createSabiasQue,
  getSabiasQue,
  listSabiasQue,
  sabiasQuePlatformsForLanguage,
  sabiasQueToClipRow,
  setSabiasQueEstado,
  validateSabiasQueInput,
  type SabiasQueRow,
} from "../src/db";
import { publishGate, recheckPublishGate, reservePublishSlot } from "../src/gate";
import { qualityGateForClip } from "../src/quality-gate";
import {
  autoEnqueueSabiasQue,
  maybeMarkSabiasQuePublished,
  resetAutoEnqueueStateForTests,
  tryEnqueueSabiasQuePublish,
} from "../src/jobs";

// El freno A4 de sabías-que (2026-12-13) vive en memoria del
// isolate: sin reset, un test que frena el #1 aparcaba el #1 de
// los tests siguientes (mismo día congelado).
beforeEach(() => {
  resetAutoEnqueueStateForTests();
});
import {
  classifySabiasQueCandidate,
  detectLanguage,
  discoverySettingsFrom,
  parseYouTubePublicSearch,
  youtubePublicDiscoveryProvider,
  insertDiscoveryCandidate,
  maybeRunSabiasQueDiscovery,
  runSabiasQueDiscovery,
  type DiscoveryHit,
} from "../src/discover";

const FROZEN_ISO = "2026-11-19T16:00:00.000Z";
const FROZEN_MS = new Date(FROZEN_ISO).getTime();
const FROZEN_DAY = "2026-11-19";
const TENANT = "sebastian" as const;
const KAEZ = "kaez" as unknown as typeof TENANT;

type Row = Record<string, unknown>;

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

// --- FakeD1 mínimo ---------------------------------------------------------
// Evalúa SELECT/INSERT/UPDATE con WHERE por AND (con grupos OR entre
// paréntesis), =, <>, >, >=, <, <=, IN (literales), IS NULL / IS NOT
// NULL, LIKE / NOT LIKE, COUNT(*) y MIN(col), ORDER BY y LIMIT.
function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  const up = s.toUpperCase();
  const token = ` ${sep.toUpperCase()} `;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && up.slice(i, i + token.length) === token) {
      out.push(cur);
      cur = "";
      i += token.length - 1;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// Split por comas respetando paréntesis (para ORDER BY con
// COALESCE(score, -1): la coma de dentro no separa claves).
function splitCommas(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function likeToRegExp(pattern: string): RegExp {
  const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
  return new RegExp(`^${esc}$`, "s");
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

class FakeD1 {
  tables: Record<string, Row[]> = {};
  private seq: Record<string, number> = {};
  seed(table: string, row: Row): void {
    (this.tables[table] ??= []).push({ ...row });
    if (typeof row.id === "number") this.seq[table] = Math.max(this.seq[table] ?? 0, row.id);
  }
  prepare(sql: string): FakeStmt {
    return new FakeStmt(this, sql);
  }
  private evalCond(cond: string, row: Row, params: unknown[], pi: { i: number }): boolean {
    let c = cond.trim();
    if (c.startsWith("(") && c.endsWith(")")) c = c.slice(1, -1).trim();
    const orParts = splitTopLevel(c, "OR");
    if (orParts.length > 1) {
      // Evaluar TODAS las ramas: los ? se consumen en orden aunque
      // una rama ya sea true (si no, el ? de la rama no evaluada se
      // lo comería la condición siguiente).
      let result = false;
      for (const part of orParts) result = this.evalCond(part, row, params, pi) || result;
      return result;
    }
    const isNull = /^(\w+)\s+IS\s+NULL$/i.exec(c);
    if (isNull) return row[isNull[1]!] === null || row[isNull[1]!] === undefined;
    const isNotNull = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
    if (isNotNull) return row[isNotNull[1]!] !== null && row[isNotNull[1]!] !== undefined;
    const notLike = /^(\w+)\s+NOT\s+LIKE\s+\?$/i.exec(c);
    if (notLike) {
      const p = params[pi.i++] as string;
      const v = row[notLike[1]!];
      return typeof v !== "string" || !likeToRegExp(p).test(v);
    }
    const like = /^(\w+)\s+LIKE\s+\?$/i.exec(c);
    if (like) {
      const p = params[pi.i++] as string;
      const v = row[like[1]!];
      return typeof v === "string" && likeToRegExp(p).test(v);
    }
    const inList = /^(\w+)\s+IN\s*\(([^)]+)\)$/i.exec(c);
    if (inList) {
      const col = inList[1]!;
      const items = inList[2]!.split(",").map((x) => x.trim());
      const vals = items.map((x) => {
        if (x === "?") return params[pi.i++];
        const lit = /^'(.*)'$/.exec(x);
        if (lit) return lit[1];
        return Number(x);
      });
      return vals.includes(row[col]);
    }
    const cmp = /^(\w+)\s*(=|<>|>=|<=|>|<)\s*(\?|'([^']*)'|(\d+))$/i.exec(c);
    if (cmp) {
      const col = cmp[1]!;
      const op = cmp[2]!;
      let val: unknown;
      if (cmp[3] === "?") val = params[pi.i++];
      else if (cmp[4] !== undefined) val = cmp[4];
      else val = Number(cmp[5]);
      const rv = row[col];
      if (rv === null || rv === undefined) return false;
      if (op === "=") return rv === val;
      if (op === "<>") return rv !== val;
      if (typeof rv === "number" && typeof val === "number") {
        if (op === ">") return rv > val;
        if (op === ">=") return rv >= val;
        if (op === "<") return rv < val;
        if (op === "<=") return rv <= val;
      }
      return false;
    }
    throw new Error(`FakeD1: condición no soportada: ${cond}`);
  }
  runSelect(sql: string, params: unknown[]): Row[] {
    const norm = sql.replace(/\s+/g, " ").trim();
    const from = /FROM\s+(\w+)/i.exec(norm);
    if (!from) throw new Error(`FakeD1: sin FROM: ${sql}`);
    const table = from[1]!;
    let rows = [...(this.tables[table] ?? [])];
    const whereIdx = norm.toUpperCase().indexOf(" WHERE ");
    if (whereIdx >= 0) {
      let where = norm.slice(whereIdx + 7);
      const orderIdx = where.toUpperCase().indexOf(" ORDER BY ");
      if (orderIdx >= 0) where = where.slice(0, orderIdx);
      const limitIdx = where.toUpperCase().indexOf(" LIMIT ");
      if (limitIdx >= 0) where = where.slice(0, limitIdx);
      const conds = splitTopLevel(where, "AND");
      // El índice de params se reinicia POR FILA: cada fila evalúa
      // la misma lista de ? desde el principio (si no, la segunda
      // fila ya no tiene params que consumir y nunca casa).
      rows = rows.filter((r) => {
        const pi = { i: 0 };
        return conds.every((c) => this.evalCond(c, r, params, pi));
      });
    }
    const isCount = /SELECT\s+COUNT\(\*\)/i.test(norm);
    if (isCount) {
      const out: Row = { n: rows.length };
      const minM = /MIN\((\w+)\)\s+AS\s+(\w+)/i.exec(norm);
      if (minM) {
        const vals = rows.map((r) => r[minM[1]!]).filter((v): v is number => typeof v === "number");
        out[minM[2]!] = vals.length ? Math.min(...vals) : null;
        const minFirst = /MIN\((\w+)\)\s+AS\s+(\w+)/i.exec(norm);
        if (minFirst) out.n = rows.length;
      }
      const minOldest = /MIN\((\w+)\)\s+AS\s+oldest_at/i.exec(norm);
      if (minOldest && !("oldest_at" in out)) {
        const vals = rows.map((r) => r[minOldest[1]!]).filter((v): v is number => typeof v === "number");
        out.oldest_at = vals.length ? Math.min(...vals) : null;
      }
      return [out];
    }
    const orderM = /ORDER BY\s+(.+?)(?:\s+LIMIT\s+\d+)?$/i.exec(norm);
    if (orderM) {
      // Split por comas respetando paréntesis (COALESCE(score, -1)
      // lleva una coma dentro). Cada clave puede ser `col [DESC|ASC]`
      // o `COALESCE(col, N) [DESC|ASC]` (los NULL valen N).
      const keys = splitCommas(orderM[1]!).map((k) => {
        const coal = /^COALESCE\((\w+),\s*(-?\d+)\)\s*(DESC|ASC)?$/i.exec(k.trim());
        if (coal) {
          return {
            col: coal[1]!,
            fallback: Number(coal[2]),
            desc: (coal[3] ?? "ASC").toUpperCase() === "DESC",
          };
        }
        const m = /(\w+)\s*(DESC|ASC)?/i.exec(k.trim());
        return { col: m![1]!, fallback: undefined as number | undefined, desc: (m![2] ?? "ASC").toUpperCase() === "DESC" };
      });
      rows.sort((a, b) => {
        for (const k of keys) {
          const av = k.fallback !== undefined ? (a[k.col] ?? k.fallback) : a[k.col];
          const bv = k.fallback !== undefined ? (b[k.col] ?? k.fallback) : b[k.col];
          if (av === bv) continue;
          if (av === null || av === undefined) return 1;
          if (bv === null || bv === undefined) return -1;
          const cmp = av < bv ? -1 : 1;
          return k.desc ? -cmp : cmp;
        }
        return 0;
      });
    }
    const limitM = /LIMIT\s+(\d+)\s*$/i.exec(norm);
    if (limitM) rows = rows.slice(0, Number(limitM[1]));
    const selectM = /^SELECT\s+(.+?)\s+FROM/i.exec(norm);
    const cols = selectM?.[1]?.trim();
    if (cols && cols !== "*") {
      const wanted = cols.split(",").map((x) => {
        const m = /(\w+)(?:\s+AS\s+(\w+))?/i.exec(x.trim());
        return { col: m![1]!, as: m![2] ?? m![1]! };
      });
      rows = rows.map((r) => {
        const o: Row = {};
        for (const w of wanted) o[w.as] = r[w.col];
        return o;
      });
    }
    return rows;
  }
  runWrite(sql: string, params: unknown[]): { results: never[]; success: boolean; meta: { changes?: number; last_row_id?: number } } {
    const norm = sql.replace(/\s+/g, " ").trim();
    const insertM = /^INSERT INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i.exec(norm);
    if (insertM) {
      const table = insertM[1]!;
      const cols = insertM[2]!.split(",").map((c) => c.trim());
      const items = insertM[3]!.split(",").map((c) => c.trim());
      const row: Row = {};
      let pi2 = 0;
      cols.forEach((c, i) => {
        const item = items[i]!;
        if (item === "?") row[c] = params[pi2++];
        else if (item.toUpperCase() === "NULL") row[c] = null;
        else {
          const lit = /^'(.*)'$/.exec(item);
          row[c] = lit ? lit[1] : Number(item);
        }
      });
      // Upsert de settings por tenant_id.
      if (/ON CONFLICT/i.test(norm) && table === "settings") {
        const existing = (this.tables[table] ?? []).find((r) => r.tenant_id === row.tenant_id);
        if (existing) {
          Object.assign(existing, row);
          return { results: [], success: true, meta: { changes: 1, last_row_id: existing.id as number } };
        }
      }
      const id = (this.seq[table] = (this.seq[table] ?? 0) + 1);
      if (!("id" in row)) row.id = id;
      (this.tables[table] ??= []).push(row);
      return { results: [], success: true, meta: { changes: 1, last_row_id: row.id as number } };
    }
    const updateM = /^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/i.exec(norm);
    if (updateM) {
      const table = updateM[1]!;
      const setParts = updateM[2]!.split(",").map((s) => s.trim());
      const where = updateM[3]!;
      const pi = { i: 0 };
      const setVals: Array<{ col: string; val: unknown; incr?: boolean }> = [];
      for (const part of setParts) {
        const incr = /^(\w+)\s*=\s*\1\s*\+\s*1$/i.exec(part);
        if (incr) {
          setVals.push({ col: incr[1]!, val: null, incr: true });
          continue;
        }
        const m = /^(\w+)\s*=\s*\?$/i.exec(part);
        if (!m) throw new Error(`FakeD1: SET no soportado: ${part}`);
        setVals.push({ col: m[1]!, val: params[pi.i++] });
      }
      const conds = splitTopLevel(where, "AND");
      let changes = 0;
      for (const r of this.tables[table] ?? []) {
        const p2 = { i: pi.i };
        if (!conds.every((c) => this.evalCond(c, r, params, p2))) continue;
        for (const s of setVals) {
          if (s.incr) r[s.col] = (typeof r[s.col] === "number" ? r[s.col] : 0) + 1;
          else r[s.col] = s.val;
        }
        changes++;
      }
      return { results: [], success: true, meta: { changes } };
    }
    throw new Error(`FakeD1: escritura no soportada: ${sql}`);
  }
}

function mustParse(body: Record<string, unknown>) {
  const p = validateSabiasQueInput(body);
  if (typeof p === "string") throw new Error(p);
  return p;
}

function makeEnv(db: FakeD1): Env {
  return { DB: db as unknown as Env["DB"] } as Env;
}

function seedSettings(db: FakeD1, data: Record<string, unknown> = {}): void {
  db.seed("settings", { tenant_id: TENANT, data: JSON.stringify(data), updated_at: FROZEN_MS });
}

function seedAccount(db: FakeD1, over: Row = {}): void {
  db.seed("api_accounts", {
    id: 10,
    tenant_id: TENANT,
    platform: "youtube",
    language: "es",
    verify_ok: 1,
    credential_enc: "x",
    credential: "",
    maturity: "establecida",
    maturity_checked_day: FROZEN_DAY,
    first_published_at: FROZEN_MS - 30 * 24 * 3600 * 1000,
    published_count: 30,
    strikes: 0,
    ...over,
  });
}

function seedAllEsAccounts(db: FakeD1): void {
  seedAccount(db, { id: 10, platform: "youtube", language: "es" });
  seedAccount(db, { id: 11, platform: "tiktok", language: "es" });
  seedAccount(db, { id: 12, platform: "meta", language: "es" });
}

function seedAllEnAccounts(db: FakeD1): void {
  seedAccount(db, { id: 20, platform: "youtube", language: "en" });
  seedAccount(db, { id: 21, platform: "tiktok", language: "en" });
}

function sabiasQueSeed(over: Partial<SabiasQueRow> = {}): SabiasQueRow {
  return {
    id: 1,
    tenant_id: TENANT,
    tema: "El coche volador de GTA 6",
    tipo: "bug_glitch",
    idioma: "es",
    fuente_autor: "canalprueba",
    fuente_url: "https://www.youtube.com/watch?v=abc123",
    fuente_credito: "Fuente: canalprueba",
    guion: "¿Sabías que en GTA 6 el coche vuela si haces esto?",
    voz: "nandez",
    estado: "listo",
    video_r2_key: "sabias_que/sebastian/1/abc_video.mp4",
    verificacion: "0:00-0:03 el coche despega en el clip original",
    seo_title: "GTA 6: el coche volador existe",
    seo_description: "El glitch del coche volador de GTA 6, explicado.",
    seo_tags: "GTA 6, glitch",
    score: 80,
    seo_score: 90,
    platforms: JSON.stringify(["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"]),
    created_at: FROZEN_MS,
    updated_at: FROZEN_MS,
    ...over,
  };
}

// ---------------------------------------------------------------------------
describe("validación de sabías que", () => {
  test("ES válido: voz por defecto nandez; EN válido: voz adrian", () => {
    const es = validateSabiasQueInput({ tema: "T", tipo: "truco", idioma: "es" });
    expect(typeof es).not.toBe("string");
    if (typeof es !== "string") {
      expect(es.voz).toBe("nandez");
      expect(es.platforms).toBe(JSON.stringify(["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"]));
    }
    const en = validateSabiasQueInput({ tema: "T", tipo: "truco", idioma: "en" });
    expect(typeof en).not.toBe("string");
    if (typeof en !== "string") {
      expect(en.voz).toBe("adrian");
      expect(en.platforms).toBe(JSON.stringify(["youtube_shorts", "tiktok"]));
    }
  });
  test("voz que no corresponde al idioma es 400", () => {
    expect(validateSabiasQueInput({ tema: "T", tipo: "truco", idioma: "es", voz: "adrian" })).toBe(
      "voz adrian no corresponde al idioma es: usa nandez.",
    );
    expect(validateSabiasQueInput({ tema: "T", tipo: "truco", idioma: "en", voz: "nandez" })).toBe(
      "voz nandez no corresponde al idioma en: usa adrian.",
    );
  });
  test("tipo inválido, tema vacío, URL sin http y plataforma del otro idioma son 400", () => {
    expect(validateSabiasQueInput({ tema: "T", tipo: "chiste" })).toContain("tipo inválido");
    expect(validateSabiasQueInput({ tema: "  ", tipo: "truco" })).toBe("tema es obligatorio.");
    expect(validateSabiasQueInput({ tema: "T", tipo: "truco", fuente_url: "youtube.com/x" })).toBe(
      "fuente_url debe empezar por http:// o https://.",
    );
    expect(validateSabiasQueInput({ tema: "T", tipo: "truco", idioma: "en", platforms: ["instagram_reels"] })).toContain(
      "no disponible en inglés",
    );
    expect(validateSabiasQueInput({ tema: "T", tipo: "truco", score: 101 })).toBe("score debe ser un entero entre 0 y 100.");
  });
  test("plataformas por idioma: ES 4, EN 2 (sin Meta EN)", () => {
    expect(sabiasQuePlatformsForLanguage("es")).toEqual(["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"]);
    expect(sabiasQuePlatformsForLanguage("en")).toEqual(["youtube_shorts", "tiktok"]);
  });
});

describe("CRUD y transiciones de estado", () => {
  test("crear + leer + listar con filtros (estado/idioma/tipo) y aislamiento por tenant", async () => {
    const db = new FakeD1();
    const a = await createSabiasQue(db, TENANT, mustParse({ tema: "A", tipo: "truco", idioma: "es" }));
    expect(a.estado).toBe("borrador");
    expect(a.id).toBe(1);
    await createSabiasQue(db, TENANT, mustParse({ tema: "B", tipo: "easter_egg", idioma: "en" }));
    await createSabiasQue(db, KAEZ, mustParse({ tema: "C", tipo: "truco", idioma: "es" }));
    expect((await listSabiasQue(db, TENANT)).length).toBe(2);
    expect((await listSabiasQue(db, TENANT, { idioma: "en" })).length).toBe(1);
    expect((await listSabiasQue(db, TENANT, { tipo: "truco" })).length).toBe(1);
    expect((await listSabiasQue(db, TENANT, { estado: "listo" })).length).toBe(0);
    expect(await getSabiasQue(db, 1, KAEZ)).toBeNull();
  });
  test("transiciones: borrador -> en_revision -> listo -> en_cola; saltos directos frenan", async () => {
    const db = new FakeD1();
    const row = await createSabiasQue(db, TENANT, mustParse({ tema: "A", tipo: "truco", idioma: "es" }));
    await expect(setSabiasQueEstado(db, row.id, TENANT, "en_cola")).rejects.toThrow("No se puede pasar de borrador a en_cola.");
    await expect(setSabiasQueEstado(db, row.id, TENANT, "listo")).rejects.toThrow("No se puede pasar de borrador a listo.");
    expect((await setSabiasQueEstado(db, row.id, TENANT, "en_revision"))?.estado).toBe("en_revision");
    expect((await setSabiasQueEstado(db, row.id, TENANT, "listo"))?.estado).toBe("listo");
    expect((await setSabiasQueEstado(db, row.id, TENANT, "en_cola"))?.estado).toBe("en_cola");
    await expect(setSabiasQueEstado(db, row.id, TENANT, "listo")).rejects.toThrow("No se puede pasar de en_cola a listo.");
    expect((await setSabiasQueEstado(db, row.id, TENANT, "publicado"))?.estado).toBe("publicado");
  });
  test("rechazado se puede reabrir a borrador", async () => {
    const db = new FakeD1();
    const row = await createSabiasQue(db, TENANT, mustParse({ tema: "A", tipo: "truco", idioma: "es" }));
    expect((await setSabiasQueEstado(db, row.id, TENANT, "rechazado"))?.estado).toBe("rechazado");
    expect((await setSabiasQueEstado(db, row.id, TENANT, "borrador"))?.estado).toBe("borrador");
  });
});

describe("adaptador al gate (publishGate)", () => {
  test("el sabías que listo pasa B4 y el gate con contadores en cero", () => {
    const sq = sabiasQueSeed();
    const clip = sabiasQueToClipRow(sq);
    expect(qualityGateForClip(clip).reason).toBeNull();
    const gate = publishGate("tiktok", {
      clip,
      seoScore: 90,
      seoOverride: false,
      publishedToday: 0,
      lastPublishedAtMs: null,
      streamerAllowed: true,
      settings: {},
      accountDailyLimit: null,
      accountDailyPlan: null,
      warmupDailyLimit: null,
      publishedLast24h: 0,
      clipPublishedTodayOnPlatform: false,
      clipPublishedEverOnPlatform: false,
      clipLastPublishedOnPlatformDay: null,
      clipLastPublishedOtherPlatformMs: null,
      pausedUntilMs: null,
      isRestDay: false,
      nowMs: FROZEN_MS,
      accountLanguage: "es",
      accountReady: true,
      manual: true,
    });
    expect(gate).toBeNull();
  });
  test("el gate frena por SEO bajo el mínimo (seo_score 50 < 80)", () => {
    const sq = sabiasQueSeed({ seo_score: 50 });
    const clip = sabiasQueToClipRow(sq);
    const gate = publishGate("tiktok", {
      clip,
      seoScore: 50,
      seoOverride: false,
      publishedToday: 0,
      lastPublishedAtMs: null,
      streamerAllowed: true,
      settings: {},
      accountDailyLimit: null,
      accountDailyPlan: null,
      warmupDailyLimit: null,
      publishedLast24h: 0,
      clipPublishedTodayOnPlatform: false,
      clipPublishedEverOnPlatform: false,
      clipLastPublishedOnPlatformDay: null,
      clipLastPublishedOtherPlatformMs: null,
      pausedUntilMs: null,
      isRestDay: false,
      nowMs: FROZEN_MS,
      accountLanguage: "es",
      accountReady: true,
      manual: true,
    });
    expect(gate).toContain("SEO 50: bajo la puerta de 80");
  });
});

describe("encolar sabías que", () => {
  test("ES listo con MP4: 4 jobs publish_sabias_que, uno por plataforma", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const sq = sabiasQueSeed();
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sq);
      expect(r.blocked).toEqual([]);
      expect(r.jobs).toHaveLength(4);
      expect(r.jobs.map((j) => j.platform).sort()).toEqual(
        ["facebook_reels", "instagram_reels", "tiktok", "youtube_shorts"],
      );
      for (const j of r.jobs) {
        expect(j.kind).toBe("publish_sabias_que");
        expect(j.clip_id).toBeNull();
        expect(j.sabias_que_id).toBe(1);
        expect(j.language).toBe("es");
        expect(j.state).toBe("scheduled");
        expect(j.r2_key).toBe("sabias_que/sebastian/1/abc_video.mp4");
        expect(j.title).toBe("GTA 6: el coche volador existe");
      }
      const keys = new Set(r.jobs.map((j) => j.idempotency_key));
      expect(keys.size).toBe(4);
    });
  });
  test("EN listo con MP4: solo 2 jobs (YouTube + TikTok, sin Meta EN)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEnAccounts(db);
      const env = makeEnv(db);
      const sq = sabiasQueSeed({
        id: 2,
        idioma: "en",
        voz: "adrian",
        platforms: JSON.stringify(["youtube_shorts", "tiktok"]),
        video_r2_key: "sabias_que/sebastian/2/en.mp4",
      });
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sq);
      expect(r.blocked).toEqual([]);
      expect(r.jobs.map((j) => j.platform).sort()).toEqual(["tiktok", "youtube_shorts"]);
      for (const j of r.jobs) expect(j.language).toBe("en");
    });
  });
  test("sin aprobación (borrador) no se encola nada", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed({ estado: "borrador" }));
      expect(r.jobs).toHaveLength(0);
      expect(r.blocked[0] ?? "").toContain("no está listo");
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
    });
  });
  test("listo sin MP4 no se encola", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed({ video_r2_key: "" }));
      expect(r.jobs).toHaveLength(0);
      expect(r.blocked[0] ?? "").toContain("no tiene MP4 en R2");
    });
  });
  test("viralidad bajo el mínimo (score 30 < 45) frena todo", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed({ score: 30 }));
      expect(r.jobs).toHaveLength(0);
      expect(r.blocked[0] ?? "").toContain("viralidad 30 < 45");
    });
  });
  test("rolling 24 h lleno en TikTok (por otros sabías que): esa plataforma frena, las otras 3 pasan", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 6; i++) {
        db.seed("jobs", {
          id: 100 + i,
          tenant_id: TENANT,
          kind: "publish_sabias_que",
          clip_id: null,
          sabias_que_id: 900 + i,
          platform: "tiktok",
          api_account_id: 11,
          state: "posted",
          idempotency_key: `k${i}`,
          title: "x",
          caption: "x",
          r2_key: "k",
          language: "es",
          posted_day: FROZEN_DAY,
          attempts: 0,
          retryable: 1,
          next_run_at: null,
          created_at: FROZEN_MS - 2 * 3600 * 1000,
          updated_at: FROZEN_MS - 2 * 3600 * 1000,
          manual: 1,
        });
      }
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.jobs.map((j) => j.platform).sort()).toEqual(["facebook_reels", "instagram_reels", "youtube_shorts"]);
      expect(r.blocked).toHaveLength(1);
      expect(r.blocked[0] ?? "").toContain("tiktok: tope rolling 24 h alcanzado: 6/6");
    });
  });
  test("SEO bajo el mínimo (seo_score 50 < 80) frena las 4 plataformas por el gate", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed({ seo_score: 50 }));
      expect(r.jobs).toHaveLength(0);
      expect(r.blocked).toHaveLength(4);
      expect(r.blocked[0] ?? "").toContain("SEO 50: bajo la puerta de 80");
    });
  });
  test("sin cuenta Meta ES: Instagram y Facebook frenan con motivo, YouTube y TikTok pasan", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAccount(db, { id: 10, platform: "youtube", language: "es" });
      seedAccount(db, { id: 11, platform: "tiktok", language: "es" });
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.jobs.map((j) => j.platform).sort()).toEqual(["tiktok", "youtube_shorts"]);
      expect(r.blocked.some((b) => b.includes("instagram_reels") && b.includes("sin cuenta"))).toBe(true);
      expect(r.blocked.some((b) => b.includes("facebook_reels") && b.includes("sin cuenta"))).toBe(true);
    });
  });
  test("idempotencia: encolar dos veces no duplica jobs", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const sq = sabiasQueSeed();
      const r1 = await tryEnqueueSabiasQuePublish(env, TENANT, sq);
      const r2 = await tryEnqueueSabiasQuePublish(env, TENANT, sq);
      expect(r1.jobs).toHaveLength(4);
      expect(r2.jobs).toHaveLength(4);
      expect((db.tables["jobs"] ?? []).length).toBe(4);
      expect(r2.jobs.map((j) => j.id).sort()).toEqual(r1.jobs.map((j) => j.id).sort());
    });
  });
});

describe("cierre a publicado", () => {
  test("cuando todos los jobs están posted, el estado pasa a publicado", async () => {
    const db = new FakeD1();
    db.seed("sabias_que", sabiasQueSeed({ estado: "en_cola" }));
    for (const p of ["youtube_shorts", "tiktok"]) {
      db.seed("jobs", { id: p === "tiktok" ? 2 : 1, tenant_id: TENANT, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 1, platform: p, state: "posted", language: "es" });
    }
    expect(await maybeMarkSabiasQuePublished(db, 1, TENANT)).toBe(true);
    expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("publicado");
  });
  test("con un job todavía scheduled, no se marca publicado", async () => {
    const db = new FakeD1();
    db.seed("sabias_que", sabiasQueSeed({ estado: "en_cola" }));
    db.seed("jobs", { id: 1, tenant_id: TENANT, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 1, platform: "youtube_shorts", state: "posted", language: "es" });
    db.seed("jobs", { id: 2, tenant_id: TENANT, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 1, platform: "tiktok", state: "scheduled", language: "es" });
    expect(await maybeMarkSabiasQuePublished(db, 1, TENANT)).toBe(false);
    expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("en_cola");
  });
});

describe("descubridor", () => {
  test("clasificación por palabras clave: glitch, easter egg, secreto, tutorial, actualización", () => {
    expect(classifySabiasQueCandidate("GTA 6 GLITCH: coche volador", "", "dato_curioso", "es").tipo).toBe("bug_glitch");
    expect(classifySabiasQueCandidate("Easter egg escondido en GTA 6", "", "secreto", "es").tipo).toBe("easter_egg");
    expect(classifySabiasQueCandidate("El secreto que nadie te contó de GTA 6", "", "dato_curioso", "es").tipo).toBe("secreto");
    expect(classifySabiasQueCandidate("Cómo conseguir dinero infinito en GTA 6", "", "dato_curioso", "es").tipo).toBe("truco");
    expect(classifySabiasQueCandidate("GTA 6 update 1.003: todo lo nuevo del parche", "", "dato_curioso", "en").tipo).toBe("actualizacion");
    expect(classifySabiasQueCandidate("GTA 6 fun fact", "", "dato_curioso", "en").tipo).toBe("dato_curioso");
  });
  test("detección de idioma: español por palabras funcionales, si no el de la consulta", () => {
    expect(detectLanguage("El coche de GTA 6 vuela con este truco", "en")).toBe("es");
    expect(detectLanguage("GTA 6 flying car glitch", "en")).toBe("en");
  });
  test("settings del descubridor: encendido por defecto, intervalo 6 h (2026-12-11 cuota D1)", () => {
    expect(discoverySettingsFrom({})).toEqual({ enabled: true, intervalH: 6, lastRun: null, queryCursor: 0 });
    expect(discoverySettingsFrom({ sabias_que_discovery_enabled: false }).enabled).toBe(false);
    // 2026-12-11 cuota D1: mínimo 6 h manda sobre el valor guardado.
    expect(discoverySettingsFrom({ sabias_que_discovery_enabled: true, sabias_que_discovery_interval_h: 1, sabias_que_discovery_last_run: 123 })).toEqual({ enabled: true, intervalH: 6, lastRun: 123, queryCursor: 0 });
  });
  test("dedup por fuente_url: el mismo video no crea dos candidatos", async () => {
    const db = new FakeD1();
    const hit: DiscoveryHit = { title: "Glitch GTA 6", author: "canal", url: "https://www.youtube.com/watch?v=dup1", description: "", language: "es", provider: "youtube" };
    expect(await insertDiscoveryCandidate(db, TENANT, hit, "bug_glitch")).toBe("inserted");
    expect(await insertDiscoveryCandidate(db, TENANT, hit, "bug_glitch")).toBe("dup");
    expect((await listSabiasQue(db, TENANT)).length).toBe(1);
    expect((await listSabiasQue(db, TENANT))[0]?.estado).toBe("borrador");
  });
  test("pasada con proveedor stub: inserta borradores, nunca encola ni publica", async () => {
    const db = new FakeD1();
    seedSettings(db, { sabias_que_discovery_enabled: true });
    const env = makeEnv(db);
    const stubHits: DiscoveryHit[] = [
      { title: "GTA 6 glitch del coche volador", author: "canal1", url: "https://www.youtube.com/watch?v=s1", description: "", language: "es", provider: "youtube" },
      { title: "GTA 6 easter egg en Vice City", author: "canal2", url: "https://www.youtube.com/watch?v=s2", description: "", language: "es", provider: "youtube" },
    ];
    const r = await runSabiasQueDiscovery(env, TENANT, {
      providers: [{ name: "youtube", search: async () => stubHits }],
      maxPerRun: 10,
    });
    expect(r.ran).toBe(true);
    expect(r.inserted).toBe(2);
    const items = await listSabiasQue(db, TENANT);
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.estado === "borrador")).toBe(true);
    expect(items.map((i) => i.tipo).sort()).toEqual(["bug_glitch", "easter_egg"]);
    expect(db.tables["jobs"] ?? []).toHaveLength(0);
  });
  test("búsqueda pública de YouTube: parsea ytInitialData sin clave y deduplica", async () => {
    const html = '<script>var ytInitialData = {"contents":[{"videoRenderer":{"videoId":"abc123XYZ_-","title":{"runs":[{"text":"GTA 6 glitch del coche"}]}}},{"videoRenderer":{"videoId":"abc123XYZ_-","title":{"runs":[{"text":"dup"}]}}},{"videoRenderer":{"videoId":"def456XYZ_-","title":{"simpleText":"GTA 6 secret bunker"}}}]}</script>';
    const hits = parseYouTubePublicSearch(html, "es", 5);
    expect(hits.map((h) => h.url)).toEqual([
      "https://www.youtube.com/watch?v=abc123XYZ_-",
      "https://www.youtube.com/watch?v=def456XYZ_-",
    ]);
    expect(hits[0]?.provider).toBe("youtube-public");
    const provider = youtubePublicDiscoveryProvider(async () => new Response(html, { status: 200 }));
    expect((await provider.search("GTA 6 glitch", "es", 5))?.length).toBe(2);
  });
  test("búsqueda pública: formato lockupViewModel actual (título antes del contentId)", async () => {
    // Regresión 2026-12-07: contra el HTML real el parser viejo
    // devolvía 0 y el descubridor no insertaba nada.
    const html = '{"lockupViewModel":{"metadata":{"lockupMetadataViewModel":{"title":{"content":"GTA 6 glitch bolsas"},"image":{"decoratedAvatarViewModel":{"a11yLabel":"Ir al canal locardo","rendererContext":{"commandContext":{"onTap":{"innertubeCommand":{"browseEndpoint":{"canonicalBaseUrl":"/@locardoYT"}}}}}}}}}},"contentId":"4clqCBSGd6A","contentType":"LOCKUP_CONTENT_TYPE_VIDEO"}}';
    const hits = parseYouTubePublicSearch(html, "es", 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe("GTA 6 glitch bolsas");
    expect(hits[0]?.author).toBe("locardoYT");
    expect(hits[0]?.url).toBe("https://www.youtube.com/watch?v=4clqCBSGd6A");
  });
  test("maybeRun: desactivado no corre; con throttle no repite antes del intervalo", async () => {
    const db = new FakeD1();
    seedSettings(db, { sabias_que_discovery_enabled: false });
    const env = makeEnv(db);
    const off = await maybeRunSabiasQueDiscovery(env, TENANT, FROZEN_MS);
    expect(off.ran).toBe(false);
    expect(off.skippedReason).toContain("desactivado");
    const db2 = new FakeD1();
    seedSettings(db2, { sabias_que_discovery_enabled: true, sabias_que_discovery_last_run: FROZEN_MS - 60 * 60 * 1000 });
    const env2 = makeEnv(db2);
    const throttled = await maybeRunSabiasQueDiscovery(env2, TENANT, FROZEN_MS);
    expect(throttled.ran).toBe(false);
    expect(throttled.skippedReason).toContain("throttle");
  });
});

// ---------------------------------------------------------------------------
describe("separación de colas (regla 2026-11-30 11:43)", () => {
  // Job posted genérico (se ajustan kind/owner por llamada).
  function seedPostedJob(db: FakeD1, over: Row): void {
    db.seed("jobs", {
      id: 100,
      tenant_id: TENANT,
      kind: "publish",
      clip_id: null,
      sabias_que_id: null,
      platform: "tiktok",
      api_account_id: 11,
      state: "posted",
      idempotency_key: "sq-sep",
      title: "x",
      caption: "x",
      r2_key: "k",
      language: "es",
      posted_day: FROZEN_DAY,
      attempts: 0,
      retryable: 1,
      next_run_at: null,
      created_at: FROZEN_MS - 2 * 3600 * 1000,
      updated_at: FROZEN_MS - 2 * 3600 * 1000,
      manual: 1,
      run_token: null,
      slot_day: null,
      ...over,
    });
  }

  // Fila clips válida para el re-chequeo: GTA VI, veredicto
  // aprobado, SEO 90, preview visto.
  function clipSeed(db: FakeD1, over: Row = {}): void {
    db.seed("clips", {
      id: 5,
      tenant_id: TENANT,
      title: "Clip de prueba",
      status: "aprobado",
      language: "es",
      game: "GTA VI",
      start_sec: 0,
      end_sec: 60,
      preview_seen: 1,
      publish_blocked: 0,
      subtitles_complete: 1,
      archived: 0,
      influencer_id: null,
      viral: JSON.stringify({
        quality_gate: { decision: "aprobado", pasa: true, motivo: "test", gate_version: 2, contenido_principal: "gameplay", influencer_visible: true, gameplay_verificado: true, caption_verificado: true, },
        seo_scores: { tiktok: 90, youtube_shorts: 90 },
      }),
      seo_overrides: "[]",
      seo_title: "Clip",
      seo_description: "",
      seo_tags: "",
      platforms: JSON.stringify(["tiktok"]),
      video_r2_key: "clips/5.mp4",
      created_at: FROZEN_MS,
      updated_at: FROZEN_MS,
      ...over,
    });
  }

  test("3 clips publicados en TikTok (rolling lleno de clips) NO frenan el encolado de un sabías que", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish", clip_id: 900 + i, sabias_que_id: null,
          posted_day: "2026-11-18", updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `clip-roll-${i}`,
        });
      }
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.blocked).toEqual([]);
      expect(r.jobs).toHaveLength(4);
      expect(r.jobs.some((j) => j.platform === "tiktok")).toBe(true);
    });
  });

  test("3 clips publicados HOY en TikTok (tope diario de clips lleno) NO frenan el encolado de un sabías que", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish", clip_id: 900 + i, sabias_que_id: null,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 25 * 3600 * 1000,
          idempotency_key: `clip-day-${i}`,
        });
      }
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.blocked).toEqual([]);
      expect(r.jobs).toHaveLength(4);
    });
  });

  test("re-chequeo en ejecución: 3 clips publicados hoy en TikTok no frenan el job de un sabías que", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish", clip_id: 900 + i, sabias_que_id: null,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `clip-rec-${i}`,
        });
      }
      const env = makeEnv(db);
      // El re-chequeo lee la fila sabias_que: hay que sembrarla
      // (sabiasQueSeed solo construye el objeto).
      db.seed("sabias_que", sabiasQueSeed());
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.jobs).toHaveLength(4);
      const tiktokJob = r.jobs.find((j) => j.platform === "tiktok")!;
      const rec = await recheckPublishGate(env, tiktokJob);
      expect(rec.reason).toBeNull();
    });
  });

  test("re-chequeo en ejecución: 3 sabías que publicados hoy en TikTok no frenan el job de un clip", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      clipSeed(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 900 + i,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `sq-rec-${i}`,
        });
      }
      const env = makeEnv(db);
      const rec = await recheckPublishGate(env, {
        id: 50, kind: "publish", clip_id: 5, sabias_que_id: null,
        platform: "tiktok", api_account_id: 11, tenant_id: TENANT,
        language: "es", slot_day: null, manual: 1,
      });
      expect(rec.reason).toBeNull();
    });
  });

  test("total canal 6: 6 sabías que frenan el séptimo y también un clip", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 6; i++) seedPostedJob(db, {
        id: 100 + i, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 900 + i,
        posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
        idempotency_key: `sq-one-${i}`,
      });
      const env = makeEnv(db);
      const r = await tryEnqueueSabiasQuePublish(env, TENANT, sabiasQueSeed());
      expect(r.jobs.map((j) => j.platform).sort()).toEqual(["facebook_reels", "instagram_reels", "youtube_shorts"]);
      expect(r.blocked).toHaveLength(1);
      expect(r.blocked[0] ?? "").toContain("tiktok: tope rolling 24 h alcanzado: 6/6");
      // El total 6 también frena a un clip: no hay 6+6.
      clipSeed(db);
      const rec = await recheckPublishGate(env, {
        id: 50, kind: "publish", clip_id: 5, sabias_que_id: null,
        platform: "tiktok", api_account_id: 11, tenant_id: TENANT,
        language: "es", slot_day: null, manual: 1,
      });
      expect(rec.reason).toContain("tope rolling 24 h alcanzado: 6/6");
    });
  });

  test("la lista se ordena por el puntaje propio (score DESC, sin medir al final)", async () => {
    const db = new FakeD1();
    await createSabiasQue(db, TENANT, mustParse({ tema: "A", tipo: "truco", idioma: "es", score: 10 }));
    await createSabiasQue(db, TENANT, mustParse({ tema: "B", tipo: "truco", idioma: "es", score: 90 }));
    await createSabiasQue(db, TENANT, mustParse({ tema: "C", tipo: "truco", idioma: "es" }));
    const items = await listSabiasQue(db, TENANT);
    expect(items.map((i) => i.tema)).toEqual(["B", "A", "C"]);
    expect(items.map((i) => i.score)).toEqual([90, 10, null]);
  });

  test("slots total canal: 6 clips agotan el cupo y el séptimo sabías que frena", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const clipJob = (id: number) => ({ id, tenant_id: TENANT, platform: "tiktok" as const, language: "es", kind: "publish" as const });
      // TikTok plan 5 (CUOTAS 2026-11-30 13:18, antes 3): 5
      // reservas de clips pasan, la 6ª frena.
      expect((await reservePublishSlot(db, clipJob(1))).ok).toBe(true);
      expect((await reservePublishSlot(db, clipJob(2))).ok).toBe(true);
      expect((await reservePublishSlot(db, clipJob(3))).ok).toBe(true);
      expect((await reservePublishSlot(db, clipJob(4))).ok).toBe(true);
      expect((await reservePublishSlot(db, clipJob(5))).ok).toBe(true);
      expect((await reservePublishSlot(db, clipJob(6))).ok).toBe(true);
      const seventh = await reservePublishSlot(db, clipJob(7));
      expect(seventh.ok).toBe(false);
      if (!seventh.ok) expect(seventh.reason).toContain("tope diario alcanzado: 6/6");
      const sqReserve = await reservePublishSlot(db, { id: 10, tenant_id: TENANT, platform: "tiktok", language: "es", kind: "publish_sabias_que" });
      expect(sqReserve.ok).toBe(false);
      expect(db.tables["publish_slots"]?.[0]?.reserved_count).toBe(6);
    });
  });

  test("puerta SEO propia: sabias_que_min_seo=95 frena un sabías que con SEO 90, sin tocar a los clips", () => {
    const sq = sabiasQueSeed({ seo_score: 90 });
    const clip = sabiasQueToClipRow(sq);
    const base = {
      clip,
      seoScore: 90,
      seoOverride: false,
      publishedToday: 0,
      lastPublishedAtMs: null,
      streamerAllowed: true,
      accountDailyLimit: null,
      accountDailyPlan: null,
      warmupDailyLimit: null,
      publishedLast24h: 0,
      clipPublishedTodayOnPlatform: false,
      clipPublishedEverOnPlatform: false,
      clipLastPublishedOnPlatformDay: null,
      clipLastPublishedOtherPlatformMs: null,
      pausedUntilMs: null,
      isRestDay: false,
      nowMs: FROZEN_MS,
      accountLanguage: "es" as const,
      accountReady: true,
      manual: true,
    };
    expect(publishGate("tiktok", { ...base, queue: "sabias_que", settings: { sabias_que_min_seo: 95 } })).toContain("SEO 90: bajo la puerta de 95");
    expect(publishGate("tiktok", { ...base, queue: "clips", settings: {} })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("auto-publicación de sabías que (orden 2026-11-30 13:02)", () => {
  // Job posted genérico (se ajustan kind/owner por llamada).
  function seedPostedJob(db: FakeD1, over: Row): void {
    db.seed("jobs", {
      id: 100,
      tenant_id: TENANT,
      kind: "publish",
      clip_id: null,
      sabias_que_id: null,
      platform: "tiktok",
      api_account_id: 11,
      state: "posted",
      idempotency_key: "sq-auto",
      title: "x",
      caption: "x",
      r2_key: "k",
      language: "es",
      posted_day: FROZEN_DAY,
      attempts: 0,
      retryable: 1,
      next_run_at: null,
      created_at: FROZEN_MS - 2 * 3600 * 1000,
      updated_at: FROZEN_MS - 2 * 3600 * 1000,
      manual: 1,
      run_token: null,
      slot_day: null,
      ...over,
    });
  }

  // Fila clips válida para el re-chequeo: GTA VI, veredicto
  // aprobado, SEO 90, preview visto.
  function clipSeed(db: FakeD1, over: Row = {}): void {
    db.seed("clips", {
      id: 5,
      tenant_id: TENANT,
      title: "Clip de prueba",
      status: "aprobado",
      language: "es",
      game: "GTA VI",
      start_sec: 0,
      end_sec: 60,
      preview_seen: 1,
      publish_blocked: 0,
      subtitles_complete: 1,
      archived: 0,
      influencer_id: null,
      viral: JSON.stringify({
        quality_gate: { decision: "aprobado", pasa: true, motivo: "test", gate_version: 2, contenido_principal: "gameplay", influencer_visible: true, gameplay_verificado: true, caption_verificado: true, },
        seo_scores: { tiktok: 90, youtube_shorts: 90 },
      }),
      seo_overrides: "[]",
      seo_title: "Clip",
      seo_description: "",
      seo_tags: "",
      platforms: JSON.stringify(["tiktok"]),
      video_r2_key: "clips/5.mp4",
      created_at: FROZEN_MS,
      updated_at: FROZEN_MS,
      ...over,
    });
  }

  test("listo + verificado + MP4 se auto-encola: 4 jobs ES y estado en_cola", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      expect(r.considered).toBe(1);
      expect(r.enqueued).toBe(4);
      expect(r.blocked).toBe(0);
      const jobs = db.tables["jobs"] ?? [];
      expect(jobs).toHaveLength(4);
      expect(jobs.map((j) => j.platform).sort()).toEqual(
        ["facebook_reels", "instagram_reels", "tiktok", "youtube_shorts"],
      );
      for (const j of jobs) {
        expect(j.kind).toBe("publish_sabias_que");
        expect(j.sabias_que_id).toBe(1);
      }
      expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("en_cola");
      const events = db.tables["worker_events"] ?? [];
      expect(events.some((e) => String(e.kind) === "sabias_que" && String(e.message).includes("Auto-enqueue: sabías que #1 encolado"))).toBe(true);
    });
  });

  test("EN listo + verificado: 2 jobs (YouTube + TikTok, sin Meta EN)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEnAccounts(db);
      db.seed("sabias_que", sabiasQueSeed({
        id: 2, idioma: "en", voz: "adrian",
        platforms: JSON.stringify(["youtube_shorts", "tiktok"]),
        video_r2_key: "sabias_que/sebastian/2/en.mp4",
      }));
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(2);
      expect((db.tables["jobs"] ?? []).map((j) => j.platform).sort()).toEqual(["tiktok", "youtube_shorts"]);
      expect((await getSabiasQue(db, 2, TENANT))?.estado).toBe("en_cola");
    });
  });

  test("listo SIN verificación plano por plano NO se encola nunca", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed({ verificacion: "" }));
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
      expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("listo");
    });
  });

  test("listo con verificación en blanco (solo espacios) tampoco se encola", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed({ verificacion: "   " }));
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
    });
  });

  test("borrador y en_revision NO se encolan", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed({ id: 1, estado: "borrador" }));
      db.seed("sabias_que", sabiasQueSeed({ id: 2, estado: "en_revision", tema: "Otro tema" }));
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      expect(r.considered).toBe(0);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
      expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("borrador");
      expect((await getSabiasQue(db, 2, TENANT))?.estado).toBe("en_revision");
    });
  });

  test("listo + verificado sin MP4 no se encola y queda en listo", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed({ video_r2_key: "" }));
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
      expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("listo");
    });
  });

  test("apagado por ajuste (sabias_que_auto_publish: false) no encola nada", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db, { sabias_que_auto_publish: false });
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(false);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
      expect((await getSabiasQue(db, 1, TENANT))?.estado).toBe("listo");
    });
  });

  test("por defecto (sin ajuste guardado) la auto-publicación está ENCENDIDA", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db, {});
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      expect(r.enqueued).toBe(4);
    });
  });

  test("segundo ciclo no duplica: ya en_cola, no se vuelve a encolar", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r1 = await autoEnqueueSabiasQue(env, TENANT);
      const r2 = await autoEnqueueSabiasQue(env, TENANT);
      expect(r1.enqueued).toBe(4);
      expect(r2.considered).toBe(0);
      expect(r2.enqueued).toBe(0);
      expect((db.tables["jobs"] ?? []).length).toBe(4);
    });
  });

  test("separación de colas: 3 clips publicados hoy en TikTok no frenan el auto-enqueue", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish", clip_id: 900 + i, sabias_que_id: null,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `clip-auto-${i}`,
        });
      }
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(4);
      expect((db.tables["jobs"] ?? []).some((j) => j.platform === "tiktok" && j.kind === "publish_sabias_que")).toBe(true);
    });
  });

  test("separación inversa: 3 sabías que publicados hoy en TikTok no frenan el re-chequeo de un clip", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      clipSeed(db);
      for (let i = 0; i < 3; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 900 + i,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `sq-auto-${i}`,
        });
      }
      const env = makeEnv(db);
      const rec = await recheckPublishGate(env, {
        id: 50, kind: "publish", clip_id: 5, sabias_que_id: null,
        platform: "tiktok", api_account_id: 11, tenant_id: TENANT,
        language: "es", slot_day: null, manual: 1,
      });
      expect(rec.reason).toBeNull();
    });
  });

  test("tope diario 6/día en YouTube: con 6 sabías que publicados hoy no se auto-encola YouTube (las demás sí)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 6; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 900 + i,
          platform: "youtube_shorts", api_account_id: 10,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `sq-yt-${i}`,
        });
      }
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(3);
      // Solo los jobs NUEVOS (scheduled): los 6 sembrados como
      // posted no cuentan aquí.
      const platforms = (db.tables["jobs"] ?? []).filter((j) => j.state === "scheduled").map((j) => j.platform).sort();
      expect(platforms).toEqual(["facebook_reels", "instagram_reels", "tiktok"]);
      expect(r.blocked).toBe(1);
    });
  });

  test("tope diario 6/día en TikTok: con 6 sabías que publicados hoy no se auto-encola TikTok (las demás sí)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 0; i < 6; i++) {
        seedPostedJob(db, {
          id: 100 + i, kind: "publish_sabias_que", clip_id: null, sabias_que_id: 900 + i,
          platform: "tiktok", api_account_id: 11,
          posted_day: FROZEN_DAY, updated_at: FROZEN_MS - 2 * 3600 * 1000,
          idempotency_key: `sq-tt-${i}`,
        });
      }
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enqueued).toBe(3);
      // Solo los jobs NUEVOS (scheduled): los 3 sembrados como
      // posted no cuentan aquí.
      const platforms = (db.tables["jobs"] ?? []).filter((j) => j.state === "scheduled").map((j) => j.platform).sort();
      expect(platforms).toEqual(["facebook_reels", "instagram_reels", "youtube_shorts"]);
      expect(r.blocked).toBe(1);
    });
  });

  test("sin la tabla (migración 0046 sin aplicar): silencio, sin evento ni fallo del ciclo", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      // La tabla no existe: listSabiasQue falla como en D1 real
      // ("no such table") y el auto-enqueue se calla — el módulo
      // simplemente no está activo, y el ciclo sigue silencioso.
      const throwing = {
        prepare: (sql: string) => {
          if (/FROM sabias_que/i.test(sql)) throw new Error("no such table: sabias_que");
          return db.prepare(sql);
        },
      };
      const env = { DB: throwing } as unknown as Env;
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(false);
      expect(r.enqueued).toBe(0);
      expect(db.tables["worker_events"] ?? []).toHaveLength(0);
    });
  });

  test("el descubridor sigue sin auto-encolar: sus borradores no los toca el ciclo", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db, { sabias_que_discovery_enabled: true });
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await runSabiasQueDiscovery(env, TENANT, {
        providers: [{ name: "youtube", search: async () => [
          { title: "GTA 6 glitch del coche volador", author: "canal1", url: "https://www.youtube.com/watch?v=s1", description: "", language: "es", provider: "youtube" },
        ] }],
        maxPerRun: 10,
      });
      expect(r.inserted).toBe(1);
      const auto = await autoEnqueueSabiasQue(env, TENANT);
      expect(auto.considered).toBe(0);
      expect(auto.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
      expect((await listSabiasQue(db, TENANT))[0]?.estado).toBe("borrador");
    });
  });

  // REGLA GENERAL 2026-11-30 13:24 (volumen máximo sin baneo):
  // con cola verificada suficiente, UN ciclo encola hasta el tope
  // diario por plataforma (5, CUOTAS 13:18), no se queda en el
  // piso (3); con cola vacía no inventa nada; con 5 ya publicados
  // en una plataforma, no encola más en ella.
  test("volumen máximo: con 6 listos verificados, un ciclo llena cada plataforma hasta 6", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      for (let i = 1; i <= 6; i++) {
        db.seed("sabias_que", sabiasQueSeed({ id: i, tema: `Tema ${i}`, video_r2_key: `sabias_que/sebastian/${i}/video.mp4` }));
      }
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      expect(r.considered).toBe(6);
      expect(r.enqueued).toBe(24);
      const jobs = db.tables["jobs"] ?? [];
      expect(jobs).toHaveLength(24);
      for (const p of ["tiktok", "youtube_shorts", "instagram_reels", "facebook_reels"]) {
        expect(jobs.filter((j) => j.platform === p)).toHaveLength(6);
      }
    });
  });

  test("volumen máximo: con cola vacía no se inventa nada", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      expect(r.considered).toBe(0);
      expect(r.enqueued).toBe(0);
      expect(db.tables["jobs"] ?? []).toHaveLength(0);
    });
  });

  test("CUOTAS: los 5 publicados de kaez en TikTok no gastan el cupo de sebastián (conteos por tenant)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      // 5 publicados de KAEZ en TikTok (cola "sabías que"): el
      // rolling propio de sebastián sigue en 0.
      for (let i = 0; i < 5; i++) {
        seedPostedJob(db, {
          id: 300 + i,
          tenant_id: KAEZ,
          kind: "publish_sabias_que",
          sabias_que_id: 900 + i,
          platform: "tiktok",
          idempotency_key: `sq-kaez-${i}`,
        });
      }
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      expect(r.enabled).toBe(true);
      // TikTok ES de sebastián sí se encola (las otras 3 también).
      expect(r.enqueued).toBe(4);
      const created = (db.tables["jobs"] ?? []).filter((j) => j.state === "scheduled");
      expect(created.map((j) => j.platform).sort()).toEqual(
        ["facebook_reels", "instagram_reels", "tiktok", "youtube_shorts"],
      );
    });
  });

  test("volumen máximo: con 6 ya publicados en TikTok, no se encola más en TikTok (el resto sí)", async () => {
    await withFrozenDate(FROZEN_ISO, async () => {
      const db = new FakeD1();
      seedSettings(db);
      seedAllEsAccounts(db);
      // 5 publicados hoy en TikTok, cola "sabías que": el rolling
      // propio (5) está lleno en esa plataforma.
      for (let i = 0; i < 6; i++) {
        seedPostedJob(db, {
          id: 200 + i,
          kind: "publish_sabias_que",
          sabias_que_id: 900 + i,
          platform: "tiktok",
          idempotency_key: `sq-posted-${i}`,
        });
      }
      db.seed("sabias_que", sabiasQueSeed());
      const env = makeEnv(db);
      const r = await autoEnqueueSabiasQue(env, TENANT);
      // TikTok frenado por rolling; las otras 3 plataformas ES sí.
      // (La tabla jobs también trae los 5 publicados sembrados:
      // solo cuentan los NUEVOS, state scheduled.)
      expect(r.enqueued).toBe(3);
      const created = (db.tables["jobs"] ?? []).filter((j) => j.state === "scheduled");
      expect(created.map((j) => j.platform).sort()).toEqual(
        ["facebook_reels", "instagram_reels", "youtube_shorts"],
      );
      expect(r.blocked).toBeGreaterThan(0);
    });
  });
});
