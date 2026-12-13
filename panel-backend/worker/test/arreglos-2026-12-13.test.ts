// Regresiones arreglos AVC 2026-12-13 (seba/kaez, sin bajar
// gate v2 / SEO 80 / viralidad 45). SQLite real (bun:sqlite).
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { D1Database, Env } from "../src/cloudflare";
import { BRAIN_TOKEN_TTL_MS } from "../src/brain";
import {
  claimSabiasGeneration,
  releaseSabiasGeneration,
  GENERATION_CLAIM_TTL_MS,
} from "../src/generation-claim";
import {
  DISCOVERY_QUERIES,
  insertDiscoveryCandidate,
  isUselessDiscoveryCandidate,
  runSabiasQueDiscovery,
  type DiscoveryProvider,
} from "../src/discover";
import { queuePublishableForChannel } from "../src/daily-mix";
import { computePublishHealth } from "../src/publish-health";
import {
  autoEnqueueSabiasQue,
  resetAutoEnqueueStateForTests,
} from "../src/jobs";
import {
  effectiveSettings,
  sabiasQueGame,
  sabiasQueToClipRow,
  santiagoDayKeyMs,
  type SabiasQueRow,
} from "../src/db";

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

const VALID_VIRAL = JSON.stringify({
  seo_scores: { tiktok: 90, youtube_shorts: 90, instagram_reels: 90, facebook_reels: 90 },
  quality_gate: {
    decision: "aprobado", pasa: true, gate_version: 2,
    contenido_principal: "gameplay", gameplay_verificado: true,
    influencer_visible: true, caption_verificado: true,
  },
});

function makeDb(): { d1: D1Database; raw: Database } {
  const raw = new Database(":memory:");
  raw.exec(`
    CREATE TABLE settings (tenant_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE worker_events (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL);
    CREATE TABLE event_counters (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, tenant_id TEXT, kind TEXT, message TEXT, window_start INTEGER, first_at INTEGER, last_at INTEGER, count INTEGER);
    CREATE TABLE telegram_links (chat_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, linked_at INTEGER NOT NULL, last_sent_day TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, clip_id INTEGER, sabias_que_id INTEGER,
      platform TEXT, api_account_id INTEGER, state TEXT NOT NULL, idempotency_key TEXT, title TEXT, caption TEXT, r2_key TEXT,
      language TEXT NOT NULL DEFAULT 'es', attempts INTEGER NOT NULL DEFAULT 0, retryable INTEGER NOT NULL DEFAULT 1,
      posted_day TEXT, next_run_at INTEGER, evidence_url TEXT, deleted_at INTEGER, last_error TEXT, platform_id TEXT,
      manual INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE clips (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es', archived INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'aprobado', video_r2_key TEXT NOT NULL DEFAULT 'clips/x.mp4', publish_blocked INTEGER NOT NULL DEFAULT 0,
      score INTEGER NOT NULL DEFAULT 90, influencer_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0,
      start_sec INTEGER NOT NULL DEFAULT 0, end_sec INTEGER NOT NULL DEFAULT 30, game TEXT NOT NULL DEFAULT 'GTA VI',
      preview_seen INTEGER NOT NULL DEFAULT 1, subtitles_complete INTEGER NOT NULL DEFAULT 1, seo_overrides TEXT NOT NULL DEFAULT '[]',
      title TEXT NOT NULL DEFAULT 'clip', seo_title TEXT NOT NULL DEFAULT 'GTA 6 clip', seo_description TEXT NOT NULL DEFAULT 'desc',
      seo_tags TEXT NOT NULL DEFAULT '#GTA6', platforms TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'vod',
      viral TEXT NOT NULL DEFAULT '${VALID_VIRAL.replaceAll("'", "''")}');
    CREATE TABLE influencers (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, permission INTEGER, active INTEGER);
    CREATE TABLE sabias_que (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, tema TEXT NOT NULL DEFAULT 'GTA 6 dato',
      tipo TEXT NOT NULL DEFAULT 'dato_curioso', idioma TEXT NOT NULL DEFAULT 'es', fuente_autor TEXT NOT NULL DEFAULT 'autor',
      fuente_url TEXT NOT NULL DEFAULT 'https://example.com/x', fuente_credito TEXT NOT NULL DEFAULT 'Fuente',
      guion TEXT NOT NULL DEFAULT 'guion', voz TEXT NOT NULL DEFAULT 'nandez', estado TEXT NOT NULL DEFAULT 'listo',
      video_r2_key TEXT NOT NULL DEFAULT 'sq/x.mp4', verificacion TEXT NOT NULL DEFAULT 'plano a plano ok',
      seo_title TEXT NOT NULL DEFAULT 'GTA 6 dato', seo_description TEXT NOT NULL DEFAULT 'desc',
      seo_tags TEXT NOT NULL DEFAULT '#GTA6', score INTEGER, seo_score INTEGER,
      platforms TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sabias_que_discovery_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT, ran_at INTEGER, provider TEXT, found INTEGER, inserted INTEGER, skipped_dup INTEGER, error TEXT);
    CREATE TABLE auto_enqueue_attempts (tenant_id TEXT NOT NULL, clip_id INTEGER NOT NULL, day TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_at INTEGER, PRIMARY KEY (tenant_id, clip_id, day));
    CREATE TABLE api_accounts (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, platform TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'es',
      label TEXT NOT NULL DEFAULT 'cuenta', credential TEXT NOT NULL DEFAULT '', credential_enc TEXT NOT NULL DEFAULT 'v1:x',
      extra TEXT NOT NULL DEFAULT '', extra_enc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'ok', note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0, verified_at INTEGER, verify_ok INTEGER NOT NULL DEFAULT 1, verify_message TEXT NOT NULL DEFAULT '',
      first_published_at INTEGER, published_count INTEGER NOT NULL DEFAULT 100, strikes INTEGER NOT NULL DEFAULT 0,
      maturity TEXT NOT NULL DEFAULT 'establecida', maturity_checked_day TEXT);
  `);
  const d1 = { prepare: (sql: string) => new Stmt(raw, sql) } as unknown as D1Database;
  return { d1, raw };
}

const NOW = Date.now();
const eff = effectiveSettings({});

beforeEach(() => {
  resetAutoEnqueueStateForTests();
});

describe("P1-6 brain token TTL", () => {
  test("TTL 90 min (cola + matrix live no arranca con token caducado)", () => {
    expect(BRAIN_TOKEN_TTL_MS).toBe(90 * 60 * 1000);
  });
});

describe("P0-1 claim anti-duplicado matrix", () => {
  test("solo un corredor gana; release ajeno no libera; expirado deja pasar", async () => {
    const { d1 } = makeDb();
    const a = await claimSabiasGeneration(d1, "sebastian", NOW);
    expect(a.claimed).toBe(true);
    const b = await claimSabiasGeneration(d1, "sebastian", NOW + 1000);
    expect(b.claimed).toBe(false);
    expect(b.expiresAt).toBe(a.expiresAt);
    // Otro tenant no se frena por el claim de sebastian.
    const k = await claimSabiasGeneration(d1, "kaez", NOW + 1000);
    expect(k.claimed).toBe(true);
    // Release con id ajeno no libera.
    expect(await releaseSabiasGeneration(d1, "sebastian", "no-es-mio")).toBe(false);
    expect((await claimSabiasGeneration(d1, "sebastian", NOW + 2000)).claimed).toBe(false);
    // Release del dueño sí.
    expect(await releaseSabiasGeneration(d1, "sebastian", a.claimId!)).toBe(true);
    const c = await claimSabiasGeneration(d1, "sebastian", NOW + 3000);
    expect(c.claimed).toBe(true);
    // Caducado (corredor muerto): el siguiente entra.
    const d = await claimSabiasGeneration(d1, "sebastian", NOW + 3000 + GENERATION_CLAIM_TTL_MS + 1);
    expect(d.claimed).toBe(true);
  });
});

describe("P0-3 discoverer rotación/estampa/dedup/rechazados", () => {
  test("6 pasadas cubren las 24 consultas (antes 12 muertas) y el cursor vuelve a 0", async () => {
    const { d1, raw } = makeDb();
    const seen: string[] = [];
    const provider: DiscoveryProvider = {
      name: "fake",
      search: async (query: string) => { seen.push(query); return []; },
    };
    const env = { DB: d1 } as unknown as Env;
    for (let i = 0; i < 6; i++) {
      await runSabiasQueDiscovery(env, "sebastian", { providers: [provider] });
    }
    expect(seen.length).toBe(24);
    expect(new Set(seen).size).toBe(24);
    expect(new Set(seen)).toEqual(new Set(DISCOVERY_QUERIES.map((q) => q.query)));
    const row = raw.query("SELECT data FROM settings WHERE tenant_id='sebastian'").get() as { data: string };
    expect(JSON.parse(row.data).sabias_que_discovery_query_cursor).toBe(0);
  });

  test("dedup fuente+idioma: misma fuente ES y EN entran; repetir idioma es dup", async () => {
    const { d1, raw } = makeDb();
    const hit = {
      title: "El truco del coche volador", author: "canal", url: "https://www.youtube.com/watch?v=zz1",
      description: "gameplay real", provider: "youtube",
    };
    expect(await insertDiscoveryCandidate(d1, "sebastian", { ...hit, language: "es", game: "GTA VI" }, "truco")).toBe("inserted");
    expect(await insertDiscoveryCandidate(d1, "sebastian", { ...hit, language: "en", game: "GTA VI" }, "truco")).toBe("inserted");
    expect(await insertDiscoveryCandidate(d1, "sebastian", { ...hit, language: "es", game: "GTA VI" }, "truco")).toBe("dup");
    const rows = raw.query("SELECT idioma, verificacion FROM sabias_que ORDER BY idioma").all() as Array<{ idioma: string; verificacion: string }>;
    expect(rows.map((r) => r.idioma)).toEqual(["en", "es"]);
    // Juego estampado en verificacion.
    expect(rows[0]!.verificacion).toContain("juego=GTA VI;");
  });

  test("candidato inútil (tráiler) queda rechazado y no se reinserta como borrador", async () => {
    const { d1, raw } = makeDb();
    expect(isUselessDiscoveryCandidate("GTA 6 Official Trailer 2 reaction")).toBe(true);
    expect(isUselessDiscoveryCandidate("Fortnite truco del mapa nuevo gameplay")).toBe(false);
    const hit = {
      title: "GTA 6 official trailer reaction", author: "canal", url: "https://www.youtube.com/watch?v=zz2",
      description: "", language: "en" as const, provider: "youtube", game: "GTA VI",
    };
    expect(await insertDiscoveryCandidate(d1, "sebastian", hit, "dato_curioso")).toBe("rejected");
    const row = raw.query("SELECT estado FROM sabias_que").get() as { estado: string };
    expect(row.estado).toBe("rechazado");
    expect(await insertDiscoveryCandidate(d1, "sebastian", hit, "dato_curioso")).toBe("dup");
  });

  test("todas las consultas llevan juego (GTA VI / Fortnite Infinite)", () => {
    expect(DISCOVERY_QUERIES.length).toBe(24);
    for (const q of DISCOVERY_QUERIES) {
      expect(["GTA VI", "Fortnite Infinite"]).toContain(q.game);
    }
    expect(DISCOVERY_QUERIES.some((q) => q.game === "Fortnite Infinite")).toBe(true);
  });
});

describe("P1-7 juego real sabías-que (Fortnite no se etiqueta GTA)", () => {
  const base = {
    tema: "El truco de la isla", seo_title: "Truco isla", seo_tags: "#fortnite",
    verificacion: "juego=Fortnite Infinite; plano a plano ok",
  };
  test("estampa manda; sin estampa detecta Fortnite; histórico GTA", () => {
    expect(sabiasQueGame(base)).toBe("Fortnite Infinite");
    expect(sabiasQueGame({ ...base, verificacion: "plano a plano" })).toBe("Fortnite Infinite");
    expect(sabiasQueGame({ tema: "Dato", seo_title: "Dato", seo_tags: "", verificacion: "" })).toBe("GTA VI");
  });
  test("adapter a clip lleva el juego real", () => {
    const sq = {
      id: 1, tenant_id: "sebastian", tema: base.tema, tipo: "truco", idioma: "es",
      fuente_autor: "a", fuente_url: "https://example.com", fuente_credito: "F",
      guion: "g", voz: "nandez", estado: "listo", video_r2_key: "sq/1.mp4",
      verificacion: base.verificacion, seo_title: base.seo_title, seo_description: "d",
      seo_tags: base.seo_tags, score: 80, seo_score: 90, platforms: "[]",
      created_at: 0, updated_at: 0,
    } as unknown as SabiasQueRow;
    expect(sabiasQueToClipRow(sq).game).toBe("Fortnite Infinite");
  });
});

describe("P0-4 daily-mix publicable con gate real + score sabías-que", () => {
  test("clip score alto pero sin veredicto v2 / SEO<80 / retenido NO cuenta; válido sí", async () => {
    const { d1, raw } = makeDb();
    // Sin veredicto de calidad (viral solo SEO).
    raw.query("INSERT INTO clips (id, tenant_id, viral) VALUES (1, 'sebastian', ?)")
      .run(JSON.stringify({ seo_scores: { tiktok: 95 } }));
    // SEO bajo el piso 80.
    raw.query("INSERT INTO clips (id, tenant_id, viral) VALUES (2, 'sebastian', ?)")
      .run(JSON.stringify({
        seo_scores: { tiktok: 50 },
        quality_gate: { decision: "aprobado", pasa: true, gate_version: 2, contenido_principal: "gameplay", gameplay_verificado: true, influencer_visible: true, caption_verificado: true },
      }));
    // Retenido publish_blocked.
    raw.query("INSERT INTO clips (id, tenant_id, publish_blocked) VALUES (3, 'sebastian', 1)").run();
    expect(await queuePublishableForChannel(d1, "sebastian", "clips", "tiktok", "es", eff)).toBe(0);
    // Válido completo.
    raw.query("INSERT INTO clips (id, tenant_id) VALUES (4, 'sebastian')").run();
    expect(await queuePublishableForChannel(d1, "sebastian", "clips", "tiktok", "es", eff)).toBe(1);
  });

  test("sabías-que score <45 no cuenta; score >=45 con gate sí; en_cola faltante cuenta", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO sabias_que (tenant_id, score, seo_score, platforms) VALUES ('sebastian', 10, 95, '[\"tiktok\"]')").run();
    expect(await queuePublishableForChannel(d1, "sebastian", "sabias_que", "tiktok", "es", eff)).toBe(0);
    raw.query("INSERT INTO sabias_que (tenant_id, score, seo_score, platforms, estado) VALUES ('sebastian', 80, 90, '[\"tiktok\"]', 'en_cola')").run();
    expect(await queuePublishableForChannel(d1, "sebastian", "sabias_que", "tiktok", "es", eff)).toBe(1);
  });
});

describe("P0-5 publish-health prefiltrado/paginación", () => {
  test("160 retenidos en cabeza no tapan al viable de debajo", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO api_accounts (id, tenant_id, platform, language, first_published_at) VALUES (1, 'sebastian', 'tiktok', 'es', ?)")
      .run(NOW - 40 * 86400_000);
    for (let i = 1; i <= 160; i++) {
      raw.query("INSERT INTO clips (id, tenant_id, publish_blocked, score) VALUES (?, 'sebastian', 1, 99)").run(i);
    }
    raw.query("INSERT INTO clips (id, tenant_id, score) VALUES (999, 'sebastian', 80)").run();
    const health = await computePublishHealth(d1, "sebastian", NOW);
    const ch = health.channels.find((c) => c.platform === "tiktok" && c.language === "es");
    expect(ch?.queues.clips.publishable_queue).toBeGreaterThanOrEqual(1);
  });

  test("sabías-que en_cola con plataforma faltante cuenta como publicable", async () => {
    const { d1, raw } = makeDb();
    raw.query("INSERT INTO api_accounts (id, tenant_id, platform, language, first_published_at) VALUES (1, 'sebastian', 'tiktok', 'es', ?)")
      .run(NOW - 40 * 86400_000);
    raw.query("INSERT INTO sabias_que (tenant_id, estado, score, seo_score, platforms) VALUES ('sebastian', 'en_cola', 80, 90, '[\"tiktok\"]')").run();
    const health = await computePublishHealth(d1, "sebastian", NOW);
    const ch = health.channels.find((c) => c.platform === "tiktok" && c.language === "es");
    expect(ch?.queues.sabias_que.publishable_queue).toBe(1);
  });
});

describe("P0-5 auto-enqueue sabías-que A4 + completar en_cola", () => {
  function seedAccounts(raw: Database): void {
    raw.query("INSERT INTO settings (tenant_id, data) VALUES ('sebastian', '{}')").run();
    for (const [id, platform] of [[10, "youtube"], [11, "tiktok"], [12, "meta"]] as const) {
      raw.query(
        "INSERT INTO api_accounts (id, tenant_id, platform, language, credential_enc, verify_ok, first_published_at, maturity_checked_day) VALUES (?, 'sebastian', ?, 'es', 'v1:x', 1, ?, ?)",
      ).run(id, platform, NOW - 90 * 86400_000, santiagoDayKeyMs(NOW));
    }
  }
  const PLATFORMS = JSON.stringify(["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"]);

  test("en_cola a medias completa plataformas faltantes sin duplicar scheduled", async () => {
    const { d1, raw } = makeDb();
    seedAccounts(raw);
    raw.query("INSERT INTO sabias_que (id, tenant_id, estado, score, seo_score, platforms) VALUES (7, 'sebastian', 'en_cola', 80, 90, ?)")
      .run(PLATFORMS);
    raw.query("INSERT INTO jobs (tenant_id, kind, sabias_que_id, platform, state, language, next_run_at, created_at, updated_at) VALUES ('sebastian', 'publish_sabias_que', 7, 'tiktok', 'scheduled', 'es', ?, ?, ?)")
      .run(NOW + 3600_000, NOW, NOW);
    const env = { DB: d1 } as unknown as Env;
    const r = await autoEnqueueSabiasQue(env, "sebastian");
    expect(r.enqueued).toBe(3);
    const jobs = raw.query("SELECT platform FROM jobs WHERE sabias_que_id=7 AND state='scheduled' ORDER BY platform").all() as Array<{ platform: string }>;
    expect(jobs.map((j) => j.platform)).toEqual(["facebook_reels", "instagram_reels", "tiktok", "youtube_shorts"]);
  });

  test("primeros frenados duros (A4) no bloquean al viable de detrás", async () => {
    const { d1, raw } = makeDb();
    seedAccounts(raw);
    // 6 listos sin verificación (freno duro) con score alto…
    for (let i = 1; i <= 6; i++) {
      raw.query("INSERT INTO sabias_que (id, tenant_id, estado, score, seo_score, platforms, verificacion) VALUES (?, 'sebastian', 'listo', 95, 90, ?, '')")
        .run(i, PLATFORMS);
    }
    // …y un viable detrás.
    raw.query("INSERT INTO sabias_que (id, tenant_id, estado, score, seo_score, platforms) VALUES (99, 'sebastian', 'listo', 80, 90, ?)")
      .run(PLATFORMS);
    const env = { DB: d1 } as unknown as Env;
    const r1 = await autoEnqueueSabiasQue(env, "sebastian");
    expect(r1.enqueued).toBe(4);
    const jobs = raw.query("SELECT COUNT(*) AS n FROM jobs WHERE sabias_que_id=99 AND state='scheduled'").get() as { n: number };
    expect(jobs.n).toBe(4);
    // Segundo ciclo: los sin verificación están aparcados por A4
    // (no vuelven a consumir) y el viable ya está completo.
    const r2 = await autoEnqueueSabiasQue(env, "sebastian");
    expect(r2.enqueued).toBe(0);
    expect(r2.considered).toBe(0);
  });
});
