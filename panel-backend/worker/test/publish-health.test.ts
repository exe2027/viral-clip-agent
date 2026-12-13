// Tests del verificador de subidas (2026-12-04): por plataforma +
// idioma, publicados 24 h (misma fuente que el gate), última
// publicación, piso 3/tope 5 por cola, cola publicable y motivo
// exacto si un canal está en cero. Sin red ni D1 real: FakeD1 con
// solo las consultas que tocan counters + publish-health.
import { describe, expect, test } from "bun:test";
import { createSessionToken } from "../src/auth";
import type { Env } from "../src/cloudflare";
import worker from "../src/index";
import { computePublishHealth, gateReasonBucket, maybeRunPublishHealthCheck } from "../src/publish-health";
import { santiagoDayKeyMs, santiagoWeekKey } from "../src/db";

const SECRET = Buffer.from("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").toString("base64"); // SOLO TEST
const NOW = Date.now();
const HOUR = 3600 * 1000;

type Row = Record<string, unknown>;

class FakeD1 {
  tables: Record<string, Row[]> = {
    settings: [], api_accounts: [], jobs: [], clips: [], sabias_que: [], worker_events: [],
  };
  seed(table: string, row: Row): void {
    (this.tables[table] ??= []).push({ ...row });
  }
  prepare(sql: string) {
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
            db.runWrite(sql, params);
            return { success: true, meta: {} };
          },
        };
      },
    };
  }
  runWrite(sql: string, params: unknown[]): void {
    const up = sql.toUpperCase();
    if (up.startsWith("INSERT INTO SETTINGS")) {
      const [tenant, data] = params as [string, string];
      const existing = this.tables.settings.find((r) => r.tenant_id === tenant);
      if (existing) existing.data = data;
      else this.tables.settings.push({ tenant_id: tenant, data });
    }
    if (up.startsWith("INSERT INTO WORKER_EVENTS")) {
      const [tenant_id, at, kind, message] = params as [string, number, string, string];
      this.tables.worker_events.push({ tenant_id, at, kind, message });
    }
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
      const [tenant, platform, language, kind, from, to] = params as [string, string, string, string, number, number];
      const matching = this.tables.jobs.filter(
        (r) => r.tenant_id === tenant && r.platform === platform && r.language === language &&
          r.kind === kind && r.state === "posted" && Number(r.updated_at) > from && Number(r.updated_at) <= to,
      );
      return [{
        n: matching.length,
        oldest_at: matching.length === 0 ? null : Math.min(...matching.map((r) => Number(r.updated_at))),
      }];
    }
    if (up.startsWith("SELECT PLATFORM, LANGUAGE, KIND,")) {
      // jobAggregates: params [hasta24h, desde24h, desde24h, tenant]
      const [until, from, , tenant] = params as [number, number, number, string];
      const groups = new Map<string, Row[]>();
      for (const r of this.tables.jobs) {
        if (r.tenant_id !== tenant) continue;
        if (r.kind !== "publish" && r.kind !== "publish_sabias_que") continue;
        const key = `${r.platform}|${r.language}|${r.kind}`;
        (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
      }
      return [...groups.values()].map((rows) => {
        const posted = rows.filter((r) => r.state === "posted");
        const failed = rows.filter(
          (r) => (r.state === "failed" || r.state === "draft") && Number(r.updated_at) > from,
        );
        const withError = failed
          .filter((r) => typeof r.last_error === "string" && r.last_error !== "")
          .sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
        return {
          platform: rows[0].platform,
          language: rows[0].language,
          kind: rows[0].kind,
          last_posted_at: posted.length ? Math.max(...posted.map((r) => Number(r.updated_at))) : null,
          scheduled_jobs: rows.filter((r) =>
            ["processing", "awaiting_captcha"].includes(String(r.state)) ||
            (r.state === "scheduled" && (r.next_run_at == null || Number(r.next_run_at) <= until))).length,
          failed_jobs_24h: failed.length,
          last_error: withError[0]?.last_error ?? null,
        };
      });
    }
    if (up.startsWith("SELECT C.*, I.PERMISSION")) {
      const [tenant, language, limit, offset] = params as [string, string, number, number];
      return this.tables.clips
        .filter((r) => r.tenant_id === tenant && r.language === language && r.archived === 0 &&
          r.publish_blocked === 0 &&
          ["en_carpeta", "aprobado", "programado"].includes(String(r.status)) && r.video_r2_key !== "")
        .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
        .slice(offset ?? 0, (offset ?? 0) + (limit ?? 150))
        .map((r) => ({ influencer_permission: 1, influencer_active: 1, ...r }));
    }
    if (up.startsWith("SELECT DISTINCT CLIP_ID, PLATFORM FROM JOBS")) {
      const [tenant, language] = params as [string, string];
      return this.tables.jobs
        .filter((r) => r.tenant_id === tenant && r.kind === "publish" && r.language === language &&
          ["posted", "scheduled", "processing", "awaiting_captcha"].includes(String(r.state)) && r.clip_id != null)
        .map((r) => ({ clip_id: r.clip_id, platform: r.platform }));
    }
    if (up.startsWith("SELECT * FROM SABIAS_QUE")) {
      const [tenant, limit, offset] = params as [string, number, number];
      return this.tables.sabias_que
        .filter((r) => r.tenant_id === tenant && ["listo", "en_cola"].includes(String(r.estado)) &&
          r.video_r2_key !== "" && String(r.verificacion ?? "").trim() !== "")
        .slice(offset ?? 0, (offset ?? 0) + (limit ?? 150));
    }
    if (up.startsWith("SELECT DISTINCT SABIAS_QUE_ID, PLATFORM FROM JOBS")) {
      return this.tables.jobs
        .filter((r) => r.tenant_id === params[0] && r.kind === "publish_sabias_que" &&
          ["posted", "scheduled", "processing", "awaiting_captcha"].includes(String(r.state)) && r.sabias_que_id != null)
        .map((r) => ({ sabias_que_id: r.sabias_que_id, platform: r.platform }));
    }
    if (up.startsWith("SELECT AT FROM WORKER_EVENTS")) {
      const [tenant, kind, message] = params as [string, string, string];
      return this.tables.worker_events
        .filter((r) => r.tenant_id === tenant && r.kind === kind && r.message === message)
        .sort((a, b) => Number(b.at) - Number(a.at));
    }
    return [];
  }
}

function seedNoRestDay(db: FakeD1, accountIds: number[]): void {
  const dow = new Date(`${santiagoDayKeyMs(NOW)}T12:00:00Z`).getUTCDay();
  const overrides: Record<string, { week: string; weekday: number }> = {};
  for (const id of accountIds) {
    overrides[String(id)] = { week: santiagoWeekKey(NOW), weekday: (dow + 1) % 7 };
  }
  db.seed("settings", { tenant_id: "sebastian", data: JSON.stringify({ rest_day_overrides: overrides }) });
}

function seedAccount(db: FakeD1, id: number, platform: string, language: string, extra: Row = {}): void {
  db.seed("api_accounts", {
    id, tenant_id: "sebastian", platform, language,
    credential_enc: "v1:xxx", verify_ok: 1,
    first_published_at: NOW - 90 * 24 * HOUR, published_count: 200, strikes: 0, maturity: "establecida",
    ...extra,
  });
}

let jobId = 1;
function seedJob(db: FakeD1, platform: string, language: string, kind: string, state: string, ageH: number, extra: Row = {}): void {
  db.seed("jobs", {
    id: jobId++, tenant_id: "sebastian", platform, language, kind, state,
    updated_at: NOW - ageH * HOUR, clip_id: null, sabias_que_id: null, last_error: null, ...extra,
  });
}

function seedPublishableClip(db: FakeD1, id: number, language = "es"): void {
  db.seed("clips", {
    id, tenant_id: "sebastian", language, archived: 0, status: "aprobado",
    video_r2_key: `clips/sebastian/${id}/v.mp4`, publish_blocked: 0, subtitles_complete: 1,
    preview_seen: 1, start_sec: 0, end_sec: 30, game: "GTA VI", score: 80,
    influencer_id: null, seo_overrides: "[]", origin: "vod",
    viral: JSON.stringify({
      seo_scores: { tiktok: 90, youtube_shorts: 90, instagram_reels: 90, facebook_reels: 90 },
      quality_gate: {
        decision: "aprobado", pasa: true, gate_version: 2,
        contenido_principal: "gameplay", gameplay_verificado: true,
        influencer_visible: true, caption_verificado: true,
      },
    }),
  });
}

function seedRetainedClip(db: FakeD1, id: number, language = "en"): void {
  db.seed("clips", {
    id, tenant_id: "sebastian", language, archived: 0, status: "en_carpeta",
    video_r2_key: `clips/sebastian/${id}/v.mp4`, publish_blocked: 0, subtitles_complete: 1,
    preview_seen: 0, start_sec: 0, end_sec: 40, game: "GTA VI", score: 99,
    influencer_id: null, seo_overrides: "[]", origin: "vod",
    viral: JSON.stringify({ seo_scores: { tiktok: 95, youtube_shorts: 95 } }), // sin gate v2: retenido
  });
}

describe("computePublishHealth", () => {
  test("canal sano: publicados, última vez, piso/tope y cola publicable", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    for (let i = 0; i < 3; i++) seedJob(db, "tiktok", "es", "publish", "posted", 1);
    seedJob(db, "tiktok", "es", "publish_sabias_que", "posted", 2);
    seedPublishableClip(db, 10);
    db.seed("sabias_que", {
      id: 5, tenant_id: "sebastian", idioma: "es", estado: "listo",
      video_r2_key: "sabias_que/sebastian/5/v.mp4", verificacion: "plano a plano ok",
      platforms: JSON.stringify(["tiktok"]), seo_score: 90,
    });
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels.find((c) => c.platform === "tiktok")!;
    expect(tt.queues.clips).toMatchObject({
      published: 3, floor: 0, cap: 6, remaining_to_floor: 0, remaining_to_cap: 3, publishable_queue: 1,
    });
    expect(tt.queues.sabias_que).toMatchObject({ published: 1, floor: 0, publishable_queue: 1 });
    expect(tt.total).toMatchObject({ published: 4, floor: 6, cap: 6, remaining_to_floor: 2, projected: 4, publishable_queue: 2 });
    expect(tt.last_published_ago_ms).toBe(HOUR);
    expect(tt.status).toBe("ok");
    expect(h.alerts).toEqual([]);
  });

  test("canal en cero sin material que pase el gate: motivo exacto y alerta", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "en");
    seedJob(db, "tiktok", "en", "publish", "posted", 72); // hace 3 días
    seedRetainedClip(db, 20, "en"); // en cola pero retenido por gate v2
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels.find((c) => c.platform === "tiktok" && c.language === "en")!;
    expect(tt.queues.clips.published).toBe(0);
    expect(tt.queues.clips.publishable_queue).toBe(0);
    expect(tt.total.zero_reason).toContain("sin material que pase el gate");
    expect(tt.last_published_ago_ms).toBe(72 * HOUR);
    expect(tt.status).toBe("alerta");
    expect(h.alerts.join("\n")).toContain("va a cerrar bajo el mínimo 6");
    expect(h.alerts.join("\n")).toContain("sin publicar desde hace 3 d");
  });

  test("credencial caída: bloqueado con el literal del gate", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "youtube", "en", { credential_enc: "", verify_ok: 0 });
    seedPublishableClip(db, 30, "en");
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const yt = h.channels.find((c) => c.platform === "youtube_shorts")!;
    expect(yt.status).toBe("bloqueado");
    expect(yt.bloqueo).toContain("sin credencial verificada");
    // Hay material: el problema es la credencial, no la cola.
    expect(yt.queues.clips.publishable_queue).toBe(1);
    expect(h.alerts.join("\n")).toContain("bloqueado");
  });

  test("cuota llena total 3+3=6: no es alerta", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    for (let i = 0; i < 3; i++) seedJob(db, "tiktok", "es", "publish", "posted", 1);
    for (let i = 0; i < 3; i++) seedJob(db, "tiktok", "es", "publish_sabias_que", "posted", 1);
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels[0];
    expect(tt.status).toBe("cuota_llena");
    expect(tt.total.remaining_to_cap).toBe(0);
    expect(tt.total.zero_reason).toBeNull();
    expect(h.alerts).toEqual([]);
  });

  test("jobs fallando: el motivo trae el último error", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    seedJob(db, "tiktok", "es", "publish", "posted", 30);
    seedJob(db, "tiktok", "es", "publish", "failed", 2, { last_error: "Zernio 500" });
    seedJob(db, "tiktok", "es", "publish", "draft", 1, { last_error: "gate: calidad" });
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels[0];
    expect(tt.queues.clips.failed_jobs_24h).toBe(2);
    expect(tt.total.zero_reason).toContain("fallando");
    expect(tt.queues.clips.last_error).toBe("gate: calidad");
    expect(tt.status).toBe("alerta");
  });

  test("programados cubren el piso: proyección sin alerta", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    seedJob(db, "tiktok", "es", "publish", "posted", 1);
    seedJob(db, "tiktok", "es", "publish", "posted", 3);
    seedJob(db, "tiktok", "es", "publish", "scheduled", 0);
    seedJob(db, "tiktok", "es", "publish_sabias_que", "posted", 1);
    seedJob(db, "tiktok", "es", "publish_sabias_que", "posted", 3);
    seedJob(db, "tiktok", "es", "publish_sabias_que", "scheduled", 0);
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels[0];
    expect(tt.total.projected).toBe(6);
    expect(tt.status).toBe("ok");
    expect(h.alerts).toEqual([]);
  });

  test("regresión 2026-12-04: 7 días/semana, el día libre ya no frena", async () => {
    const db = new FakeD1();
    const dow = new Date(`${santiagoDayKeyMs(NOW)}T12:00:00Z`).getUTCDay();
    db.seed("settings", {
      tenant_id: "sebastian",
      data: JSON.stringify({ tiktok_days_per_week: 6, rest_day_overrides: { "1": { week: santiagoWeekKey(NOW), weekday: dow } } }),
    });
    seedAccount(db, 1, "tiktok", "es");
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    const tt = h.channels[0];
    expect(tt.bloqueo ?? "").not.toContain("día libre");
    expect(tt.status).toBe("alerta"); // sin material: alerta, no día libre
    expect(h.alerts.length).toBeGreaterThan(0);
  });

  test("Meta expande a Instagram+Facebook y el otro tenant no cuenta", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "meta", "es");
    db.seed("jobs", {
      id: 999, tenant_id: "kaez", platform: "instagram_reels", language: "es",
      kind: "publish", state: "posted", updated_at: NOW - HOUR, clip_id: null, sabias_que_id: null,
    });
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    expect(h.channels.map((c) => c.platform).sort()).toEqual(["facebook_reels", "instagram_reels"]);
    expect(h.summary.published_24h).toBe(0);
  });
});

describe("maybeRunPublishHealthCheck", () => {
  test("corre, intenta destrabar, registra alerta y respeta el throttle horario", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "en");
    let unblockCalls = 0;
    const r1 = await maybeRunPublishHealthCheck(db as never, "sebastian", NOW, async () => { unblockCalls++; });
    expect(r1.ran).toBe(true);
    expect(r1.unblockAttempted).toBe(true);
    expect(unblockCalls).toBe(1);
    const events = db.tables.worker_events.filter((e) => e.kind === "verificador_subidas");
    expect(events.length).toBeGreaterThan(0);
    expect(String(events[0].message)).toContain("TikTok · inglés");
    const r2 = await maybeRunPublishHealthCheck(db as never, "sebastian", NOW + 5 * 60 * 1000, async () => { unblockCalls++; });
    expect(r2.ran).toBe(false);
    expect(unblockCalls).toBe(1);
  });
});

describe("GET /api/publish-health", () => {
  function makeEnv(db: FakeD1): Env {
    return {
      DB: db as unknown as Env["DB"],
      TENANT: "sebastian",
      CLIPS_BUCKET: {} as Env["CLIPS_BUCKET"],
      SESSION_SECRET: SECRET,
      CREDENTIAL_ENCRYPTION_KEY: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
      BRIDGE_TOKEN: "test-bridge",
      GITHUB_TOKEN: "test-github",
      ALLOWED_EMAIL: "",
      GITHUB_REPO: "exe2027/viral-clip-agent",
    } as Env;
  }
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

  test("sin sesión 401; con sesión 200 y tenant de la sesión, no del query", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    const env = makeEnv(db);
    const noAuth = await worker.fetch(
      new Request("https://worker.test/api/publish-health"), env, ctx as never,
    );
    expect(noAuth.status).toBe(401);
    const token = await createSessionToken("seba", "sebastian", SECRET);
    const res = await worker.fetch(
      new Request("https://worker.test/api/publish-health?tenant=kaez", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env, ctx as never,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.tenant).toBe("sebastian");
    expect(Array.isArray(json.channels)).toBe(true);
    expect(Array.isArray(json.alerts)).toBe(true);
  });
});

describe("Fase 1 colchón + embudo", () => {
  test("buffer por idioma×formato y funnel de rechazos medido", async () => {
    const db = new FakeD1();
    seedNoRestDay(db, [1]);
    seedAccount(db, 1, "tiktok", "es");
    seedPublishableClip(db, 10);
    seedRetainedClip(db, 20, "es");
    const h = await computePublishHealth(db as never, "sebastian", NOW);
    expect(h.buffer["es:clips"]).toEqual({ target: 6, inventory: 1, deficit: 5 });
    expect(h.buffer["es:sabias_que"].deficit).toBe(6);
    expect(h.funnel.es.candidatos).toBe(2);
    expect(h.funnel.es.publicables).toBe(1);
    expect(Object.values(h.funnel.es.rechazos).reduce((a, b) => a + b, 0)).toBe(1);
  });
  test("gateReasonBucket categoriza motivos", () => {
    expect(gateReasonBucket("SEO 30: bajo la puerta")).toBe("seo");
    expect(gateReasonBucket("sin subtítulos completos")).toBe("subtitulos");
    expect(gateReasonBucket("categoría: solo GTA VI")).toBe("categoria");
  });
});
