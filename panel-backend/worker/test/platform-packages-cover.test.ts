// Tests mejoras 2026-12-03 (Worker): caption por plataforma
// (viral.platform_packages), hashtags de fallback desde seo_tags,
// portada (viral.cover_r2_key/payoff_ms + PUT /api/clips/:id/cover)
// y su cableado a YouTube (snippet.tags + thumbnails.set),
// Instagram (cover_url firmada) y TikTok Direct
// (video_cover_timestamp_ms = payoff_ms). Sin red: fetch falso.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSessionToken } from "../src/auth";
import type { ClipRow, SabiasQueRow } from "../src/db";
import {
  mergeViralJson,
  parseViralInput,
  parseViralJson,
  resolvePlatformCaption,
  resolvePublishExtras,
} from "../src/db";
import { enqueuePublishJobs, enqueueSabiasQueJobs } from "../src/enqueue";
import type { Env } from "../src/cloudflare";
import type { JobRow } from "../src/jobs";
import worker from "../src/index";
import { encryptCredential } from "../src/crypto";
import { dispatchPublishStep, type PublishContext } from "../src/publish/index";
import { instagramContainerParams, instagramStep } from "../src/publish/instagram";
import { tiktokPostInfo, tiktokStep } from "../src/publish/tiktok";
import { youtubeStep, youtubeUploadMetadata } from "../src/publish/youtube";

// ---------------------------------------------------------------------------
// parseViralInput: platform_packages / cover / payoff
// ---------------------------------------------------------------------------
describe("parseViralInput platform_packages + cover", () => {
  test("preserva paquetes validados: caps, dedup hashtags máx 5, tags máx 15", () => {
    const parsed = parseViralInput({
      viral: {
        platform_packages: {
          tiktok: {
            title: "T".repeat(250),
            caption: "Caption TikTok",
            hashtags: ["#GTA6", "gta6", "Clips", "Gaming", "Viral", "Extra", "Sobra"],
            tags: Array.from({ length: 20 }, (_, i) => `tag${i}`),
            thumbnail_text: "MINI",
            desconocido: "no se guarda",
          },
          youtube_shorts: { caption: "Caption YT", hashtags: [], tags: ["GTA 6", "gta 6"] },
        },
        cover_r2_key: "clips/sebastian/7/cover.jpg",
        payoff_ms: 4200.6,
      },
    });
    expect(typeof parsed).not.toBe("string");
    if (typeof parsed === "string") throw new Error(parsed);
    const tt = parsed.platform_packages?.tiktok;
    expect(tt?.title?.length).toBe(200);
    expect(tt?.caption).toBe("Caption TikTok");
    expect(tt?.hashtags).toEqual(["GTA6", "Clips", "Gaming", "Viral", "Extra"]);
    expect(tt?.tags).toHaveLength(15);
    expect(tt?.thumbnail_text).toBe("MINI");
    expect(tt as unknown as Record<string, unknown>).not.toHaveProperty("desconocido");
    expect(parsed.platform_packages?.youtube_shorts?.tags).toEqual(["GTA 6"]);
    expect(parsed.cover_r2_key).toBe("clips/sebastian/7/cover.jpg");
    expect(parsed.payoff_ms).toBe(4201);
  });

  test("plataforma desconocida, tipos inválidos y cover/payoff malos son error", () => {
    expect(parseViralInput({ viral: { platform_packages: { twitch: { caption: "x" } } } })).toContain("Plataforma inválida");
    expect(parseViralInput({ viral: { platform_packages: { tiktok: { caption: 3 } } } })).toContain("caption debe ser texto");
    expect(parseViralInput({ viral: { platform_packages: { tiktok: { caption: "x", hashtags: "gta" } } } })).toContain("hashtags debe ser una lista");
    expect(parseViralInput({ viral: { cover_r2_key: "otro/tenant/cover.jpg" } })).toContain("cover_r2_key debe ser");
    expect(parseViralInput({ viral: { payoff_ms: -5 } })).toContain("payoff_ms debe ser");
  });

  test("merge: paquetes por plataforma, cover/payoff sin pisar el resto, null borra", () => {
    const base = JSON.stringify({
      quality_gate: { decision: "aprobado", pasa: true },
      platform_packages: {
        tiktok: { caption: "TT", hashtags: [], tags: [] },
        youtube_shorts: { caption: "YT", hashtags: [], tags: [] },
      },
      cover_r2_key: "clips/sebastian/7/cover.jpg",
      payoff_ms: 1000,
    });
    const merged = parseViralJson(mergeViralJson(base, {
      platform_packages: { tiktok: { caption: "TT nuevo", hashtags: ["GTA6"], tags: [] } },
      payoff_ms: 2500,
    }));
    expect(merged.quality_gate?.decision).toBe("aprobado");
    expect(merged.platform_packages?.tiktok?.caption).toBe("TT nuevo");
    expect(merged.platform_packages?.youtube_shorts?.caption).toBe("YT");
    expect(merged.cover_r2_key).toBe("clips/sebastian/7/cover.jpg");
    expect(merged.payoff_ms).toBe(2500);
    const cleared = parseViralJson(mergeViralJson(base, { cover_r2_key: null, payoff_ms: null }));
    expect(cleared.cover_r2_key).toBeUndefined();
    expect(cleared.payoff_ms).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Resolución caption por plataforma / fallback hashtags
// ---------------------------------------------------------------------------
describe("resolvePlatformCaption", () => {
  test("manda el paquete de la plataforma y añade sus hashtags al caption", () => {
    const r = resolvePlatformCaption({
      platform: "tiktok",
      platformPackages: { tiktok: { title: "Título TT", caption: "Caption TT", hashtags: ["GTA6", "Clips"], tags: ["gta"] } },
      fallbackTitle: "SEO título",
      fallbackCaption: "SEO descripción",
      seoTags: "otro, tema",
    });
    expect(r.title).toBe("Título TT");
    expect(r.caption).toBe("Caption TT\n#GTA6 #Clips");
    expect(r.tags).toEqual(["gta"]);
  });

  test("fallback seo_* + hasta 5 hashtags de seo_tags si el caption no trae", () => {
    const r = resolvePlatformCaption({
      platform: "instagram_reels",
      fallbackTitle: "SEO título",
      fallbackCaption: "SEO descripción",
      seoTags: "#GTA6 #GTA6Clips #GTA #Gaming #Viral #Extra",
    });
    expect(r.title).toBe("SEO título");
    expect(r.caption).toBe("SEO descripción\n#GTA6 #GTA6Clips #GTA #Gaming #Viral");
    expect(r.tags).toEqual(["GTA6", "GTA6Clips", "GTA", "Gaming", "Viral", "Extra"]);
  });

  test("caption que ya trae hashtags no recibe derivados; paquete sin caption cae al fallback con sus hashtags", () => {
    const con = resolvePlatformCaption({
      platform: "facebook_reels",
      fallbackTitle: "T",
      fallbackCaption: "Ya lleva #GTA6",
      seoTags: "clips, gaming",
    });
    expect(con.caption).toBe("Ya lleva #GTA6");
    const sinCaption = resolvePlatformCaption({
      platform: "youtube_shorts",
      platformPackages: { youtube_shorts: { caption: "", hashtags: ["GTA6"], tags: [] } },
      fallbackTitle: "T",
      fallbackCaption: "Descripción SEO",
      seoTags: "clips",
    });
    expect(sinCaption.caption).toBe("Descripción SEO\n#GTA6");
  });

  test("resolvePublishExtras: tags del paquete o seo_tags, portada solo del propio clip", () => {
    const viral = {
      platform_packages: { youtube_shorts: { caption: "x", hashtags: [], tags: ["GTA 6", "glitch"] } },
      cover_r2_key: "clips/sebastian/7/cover.jpg",
      payoff_ms: 3333,
    };
    expect(resolvePublishExtras({ platform: "youtube_shorts", viral, seoTags: "a, b", tenant: "sebastian", clipId: 7 }))
      .toEqual({ tags: ["GTA 6", "glitch"], coverR2Key: "clips/sebastian/7/cover.jpg", payoffMs: 3333 });
    // Portada de otro clip/tenant: nunca se firma ni se lee.
    expect(resolvePublishExtras({ platform: "tiktok", viral, seoTags: "a, b", tenant: "sebastian", clipId: 8 }).coverR2Key).toBeNull();
    expect(resolvePublishExtras({ platform: "tiktok", viral, seoTags: "a, b", tenant: "kaez", clipId: 7 }).coverR2Key).toBeNull();
    expect(resolvePublishExtras({ platform: "tiktok", viral, seoTags: "a, b", tenant: "sebastian", clipId: 7 }).tags).toEqual(["a", "b"]);
  });
});

// ---------------------------------------------------------------------------
// enqueue: jobs por plataforma con su caption
// ---------------------------------------------------------------------------
interface CapturedInsert { sql: string; params: unknown[] }

function fakeEnqueueDb(clip: ClipRow | null) {
  const inserts: CapturedInsert[] = [];
  let nextId = 1;
  const rows = new Map<number, Record<string, unknown>>();
  const db = {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => ({
        first: async () => {
          if (sql.includes("FROM clips")) return clip;
          if (sql.includes("FROM jobs WHERE id = ?")) return rows.get(params[0] as number) ?? null;
          return null; // sin job previo con esa idempotency_key
        },
        all: async () => ({ results: [] }),
        run: async () => {
          if (sql.startsWith("INSERT INTO jobs")) {
            inserts.push({ sql, params });
            const id = nextId++;
            rows.set(id, { id, platform: params[2], title: params[5], caption: params[6] });
            return { success: true, meta: { last_row_id: id } };
          }
          return { success: true, meta: {} };
        },
      }),
    }),
  };
  return { db: db as unknown as Env["DB"], inserts };
}

function clipFixture(over: Partial<ClipRow> = {}): ClipRow {
  return {
    id: 7, tenant_id: "sebastian", title: "Título base", seo_title: "SEO título",
    seo_description: "SEO descripción", seo_tags: "GTA6, clips, gaming",
    platforms: '["tiktok","youtube_shorts"]', language: "es", viral: "{}",
    publish_states: "{}", created_at: 1000, video_r2_key: "clips/sebastian/7/x.mp4",
    ...over,
  } as ClipRow;
}

describe("enqueue caption por plataforma", () => {
  test("cada job lleva title/caption de su paquete; sin paquete, fallback + hashtags seo_tags", async () => {
    const clip = clipFixture({
      viral: JSON.stringify({
        platform_packages: {
          tiktok: { title: "Título TT", caption: "Caption TT", hashtags: ["GTA6", "Viral"], tags: [] },
        },
      }),
    });
    const { db, inserts } = fakeEnqueueDb(clip);
    const jobs = await enqueuePublishJobs(
      db, clip, { tiktok: 1, youtube_shorts: 2 },
      clip.seo_title, clip.seo_description, clip.video_r2_key,
      false, null, ["tiktok", "youtube_shorts"],
    );
    expect(jobs).toHaveLength(2);
    expect(inserts).toHaveLength(2);
    // params INSERT clips: tenant, clip, platform, cuenta, key, title, caption, ...
    expect(inserts[0]?.params[2]).toBe("tiktok");
    expect(inserts[0]?.params[5]).toBe("Título TT");
    expect(inserts[0]?.params[6]).toBe("Caption TT\n#GTA6 #Viral");
    expect(inserts[1]?.params[2]).toBe("youtube_shorts");
    expect(inserts[1]?.params[5]).toBe("SEO título");
    expect(inserts[1]?.params[6]).toBe("SEO descripción\n#GTA6 #clips #gaming");
  });

  test("sabías que igual: paquete si lo trae, fallback seo_tags si no", async () => {
    const sq = {
      id: 3, tenant_id: "sebastian", idioma: "es", seo_title: "SQ título",
      seo_description: "SQ descripción", seo_tags: "GTA 6, glitch",
      platform_packages: {
        tiktok: { caption: "SQ TikTok", hashtags: ["SabiasQue"], tags: [] },
      },
    } as unknown as SabiasQueRow;
    const { db, inserts } = fakeEnqueueDb(null);
    await enqueueSabiasQueJobs(db, sq, { tiktok: 1, youtube_shorts: 2 }, sq.seo_title, sq.seo_description, "sabias_que/sebastian/3/x.mp4", ["tiktok", "youtube_shorts"]);
    expect(inserts[0]?.params[5]).toBe("SQ título");
    expect(inserts[0]?.params[6]).toBe("SQ TikTok\n#SabiasQue");
    expect(inserts[1]?.params[6]).toBe("SQ descripción\n#GTA6 #glitch");
  });
});

// ---------------------------------------------------------------------------
// Fetch falso para adaptadores
// ---------------------------------------------------------------------------
interface SeenRequest { url: string; method: string; body: string; headers: Record<string, string> }
let seen: SeenRequest[] = [];
let queue: Array<{ status: number; body: unknown; headers?: Record<string, string> }> = [];
const realFetch = globalThis.fetch;

function stubFetch(responses: Array<{ status: number; body: unknown; headers?: Record<string, string> }>) {
  seen = [];
  queue = [...responses];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    const h = init?.headers;
    if (h && typeof h === "object" && !(h instanceof Headers)) Object.assign(headers, h as Record<string, string>);
    let body = "";
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof Uint8Array) body = `<${init.body.length} bytes>`;
    seen.push({ url, method: init?.method ?? "GET", body, headers });
    const next = queue.shift() ?? { status: 500, body: { error: "sin respuesta en la cola del test" } };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { "Content-Type": "application/json", ...(next.headers ?? {}) },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

function jobFixture(over: Partial<JobRow> = {}): JobRow {
  return {
    id: 42, tenant_id: "sebastian", kind: "publish", clip_id: 7, platform: "youtube_shorts",
    api_account_id: 1, state: "processing", idempotency_key: null, resume_data: null,
    platform_id: null, evidence_url: null, title: "Título", caption: "Caption #GTA6",
    r2_key: "clips/sebastian/7/x.mp4", language: "es", posted_day: null, attempts: 0,
    last_error: null, retryable: 1, next_run_at: null, created_at: 0, updated_at: 0,
    ...over,
  } as JobRow;
}

const SECRET_B64 = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"); // SOLO TEST

// ---------------------------------------------------------------------------
// YouTube: tags reales + thumbnails.set
// ---------------------------------------------------------------------------
describe("YouTube tags + portada", () => {
  test("youtubeUploadMetadata lleva tags reales (dedup, máx 15), no []", () => {
    const meta = youtubeUploadMetadata({
      title: "T".repeat(150),
      caption: "Caption",
      tags: ["GTA 6", "gta 6", "#glitch", ...Array.from({ length: 20 }, (_, i) => `t${i}`)],
    });
    expect(meta.snippet.title).toHaveLength(100);
    expect(meta.snippet.tags[0]).toBe("GTA 6");
    expect(meta.snippet.tags).toContain("glitch");
    expect(meta.snippet.tags).toHaveLength(15);
    expect(youtubeUploadMetadata({ title: "T", caption: "C" }).snippet.tags).toEqual([]);
  });

  test("sesión resumable manda snippet.tags del contexto", async () => {
    stubFetch([
      { status: 200, body: { access_token: "tok" } },
      { status: 200, body: {}, headers: { location: "https://upload.test/session" } },
    ]);
    const ctx: PublishContext = {
      job: { ...jobFixture(), resumeData: null },
      creds: { youtube: { accessToken: "", refreshToken: "r", clientId: "c", clientSecret: "s" } },
      r2Size: 100,
      tags: ["GTA 6", "glitch"],
    };
    const r = await youtubeStep(ctx, {} as Env);
    expect(r.mode).toBe("processing");
    const metadata = JSON.parse(seen[1]?.body ?? "{}") as { snippet: { tags: string[] } };
    expect(metadata.snippet.tags).toEqual(["GTA 6", "glitch"]);
  });

  test("tras subir, thumbnails.set con la portada; su fallo no tumba el posted", async () => {
    stubFetch([
      { status: 200, body: { access_token: "tok" } },
      { status: 200, body: { id: "vid123" } },
      { status: 403, body: { error: { message: "sin scope" } } },
    ]);
    const mp4 = new Uint8Array([1, 2, 3, 4]);
    const cover = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const env = {
      CLIPS_BUCKET: {
        get: async (key: string) => key.endsWith("cover.jpg")
          ? { arrayBuffer: async () => cover.buffer.slice(0) as ArrayBuffer, httpMetadata: { contentType: "image/jpeg" }, size: cover.length }
          : {
              body: new ReadableStream({ start(c) { c.enqueue(mp4); c.close(); } }),
              arrayBuffer: async () => mp4.buffer.slice(0) as ArrayBuffer,
              size: mp4.length,
            },
      },
    } as unknown as Env;
    const ctx: PublishContext = {
      job: { ...jobFixture(), resumeData: { step: "upload", sessionUrl: "https://upload.test/session", bytesUploaded: 0, totalBytes: 4 } },
      creds: { youtube: { accessToken: "", refreshToken: "r", clientId: "c", clientSecret: "s" } },
      r2Size: 4,
      tags: ["GTA 6"],
      coverR2Key: "clips/sebastian/7/cover.jpg",
    };
    const r = await youtubeStep(ctx, env);
    expect(r.mode).toBe("posted");
    if (r.mode === "posted") expect(r.platformId).toBe("vid123");
    expect(seen.some((s) => s.url.includes("/thumbnails/set?videoId=vid123"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Instagram cover_url / TikTok timestamp
// ---------------------------------------------------------------------------
describe("Instagram cover_url y TikTok payoff", () => {
  test("instagramContainerParams solo lleva cover_url si hay portada", () => {
    const con = instagramContainerParams({ videoUrl: "https://v", caption: "C", coverUrl: "https://cover", token: "t" });
    expect(con.get("cover_url")).toBe("https://cover");
    const sin = instagramContainerParams({ videoUrl: "https://v", caption: "C", coverUrl: null, token: "t" });
    expect(sin.has("cover_url")).toBe(false);
  });

  test("instagramStep firma cover_url desde la key de portada", async () => {
    stubFetch([{ status: 200, body: { id: "container1" } }]);
    const env = { SESSION_SECRET: SECRET_B64, WORKER_PUBLIC_URL: "https://worker.test" } as unknown as Env;
    const ctx: PublishContext = {
      job: { ...jobFixture({ platform: "instagram_reels" }), resumeData: null },
      creds: { instagram: "token", igUserId: "111" },
      r2Size: 100,
      coverR2Key: "clips/sebastian/7/cover.jpg",
    };
    const r = await instagramStep(ctx, env);
    expect(r.mode).toBe("processing");
    const url = new URL(seen[0]?.url ?? "");
    const coverUrl = url.searchParams.get("cover_url") ?? "";
    expect(coverUrl).toContain("https://worker.test/api/public-video?key=");
    expect(decodeURIComponent(coverUrl)).toContain("clips/sebastian/7/cover.jpg");
  });

  test("tiktokPostInfo usa payoffMs y cae a 1000 sin payoff", () => {
    expect(tiktokPostInfo({ caption: "C", privacyLevel: "SELF_ONLY", payoffMs: 12345 }).video_cover_timestamp_ms).toBe(12345);
    expect(tiktokPostInfo({ caption: "C", privacyLevel: "SELF_ONLY", payoffMs: null }).video_cover_timestamp_ms).toBe(1000);
    expect(tiktokPostInfo({ caption: "C", privacyLevel: "SELF_ONLY" }).video_cover_timestamp_ms).toBe(1000);
  });

  test("tiktokStep init manda video_cover_timestamp_ms = payoffMs", async () => {
    stubFetch([{ status: 200, body: { data: { publish_id: "pid1" }, error: { code: "ok" } } }]);
    const ctx: PublishContext = {
      job: { ...jobFixture({ platform: "tiktok" }), resumeData: { step: "init", privacyLevel: "SELF_ONLY" } },
      creds: { tiktok: "tok" },
      r2Size: 100,
      payoffMs: 9876,
    };
    const r = await tiktokStep(ctx, {} as Env);
    expect(r.mode).toBe("processing");
    const body = JSON.parse(seen[0]?.body ?? "{}") as { post_info: { video_cover_timestamp_ms: number } };
    expect(body.post_info.video_cover_timestamp_ms).toBe(9876);
  });
});

// ---------------------------------------------------------------------------
// Dispatch: resuelve payoff/tags/portada desde el clip
// ---------------------------------------------------------------------------
describe("dispatchPublishStep extras desde el clip", () => {
  const FROZEN_NOW_MS = Date.UTC(2026, 10, 21, 15, 30, 0); // sábado, no día libre acc-3
  let realNow: () => number;
  beforeEach(() => {
    realNow = Date.now;
    Date.now = () => FROZEN_NOW_MS;
  });
  afterEach(() => {
    Date.now = realNow;
  });

  test("payoff_ms del viral llega al init de TikTok Direct", async () => {
    const credentialEnc = await encryptCredential("tok-directo", SECRET_B64, "sebastian");
    const account = {
      id: 3, tenant_id: "sebastian", platform: "tiktok", language: "es", label: "TikTok ES",
      credential: "", credential_enc: credentialEnc, extra: "", extra_enc: "",
      status: "conectada", note: "", created_at: 0, verified_at: null, verify_ok: 1, verify_message: "",
      first_published_at: null, published_count: 0, strikes: 0, maturity: "nueva", maturity_checked_day: null,
    };
    const clip = {
      ...clipFixture({
        platforms: '["tiktok"]',
        viral: JSON.stringify({
          platforms: { tiktok: { score: 95 } },
          quality_gate: { decision: "aprobado", pasa: true, fallos: [], motivo: "", gate_version: 2, contenido_principal: "gameplay", influencer_visible: true, gameplay_verificado: true, caption_verificado: true },
          platform_packages: { tiktok: { caption: "Caption TT", hashtags: ["GTA6"], tags: ["gta"] } },
          cover_r2_key: "clips/sebastian/7/cover.jpg",
          payoff_ms: 7777,
        }),
      }),
      source_id: null, influencer_id: null, start_sec: 0, end_sec: 48, score: 80,
      status: "aprobado", subtitle_style: "tiktok", thumb_text: "", scheduled_for: null,
      published_at: null, file_deleted: 0, updated_at: 1000, captions: "{}",
      seo_overrides: "[]", preview_seen: 1, archived: 0, origin: "vod", publish_states: "{}",
      publish_blocked: 0, needs_human_transcription: 0, subtitles_complete: 1, game: "GTA VI",
    };
    const db = {
      prepare: (sql: string) => ({
        bind: () => ({
          all: async () => ({ results: sql.includes("FROM api_accounts") ? [account] : [] }),
          first: async () => {
            if (sql.includes("FROM clips")) return clip;
            if (sql.includes("COUNT(*)")) return { n: 0 };
            if (sql.includes("FROM settings")) return null;
            if (sql.includes("FROM jobs")) return null;
            return account;
          },
          run: async () => ({ success: true, meta: {} }),
        }),
      }),
    };
    const env = {
      DB: db,
      CLIPS_BUCKET: {
        head: async () => ({ size: 100 }),
        get: async () => null,
        put: async () => ({ size: 0 }),
      },
      CREDENTIAL_ENCRYPTION_KEY: SECRET_B64,
      SESSION_SECRET: SECRET_B64,
    } as unknown as Env;
    const job = jobFixture({ platform: "tiktok", api_account_id: 3, caption: "Caption TT\n#GTA6" });
    stubFetch([{ status: 200, body: { data: { privacy_level_options: ["SELF_ONLY"] }, error: { code: "ok" } } }]);
    const r1 = await dispatchPublishStep(env, job);
    expect(r1.mode).toBe("processing");
    if (r1.mode !== "processing") throw new Error("esperaba processing");
    stubFetch([{ status: 200, body: { data: { publish_id: "pid9" }, error: { code: "ok" } } }]);
    const r2 = await dispatchPublishStep(env, { ...job, resume_data: JSON.stringify(r1.resumeData) });
    expect(r2.mode).toBe("processing");
    const body = JSON.parse(seen[0]?.body ?? "{}") as { post_info: { video_cover_timestamp_ms: number } };
    expect(body.post_info.video_cover_timestamp_ms).toBe(7777);
  });
});

// ---------------------------------------------------------------------------
// PUT /api/clips/:id/cover
// ---------------------------------------------------------------------------
class SqliteStmt {
  constructor(private db: Database, private sql: string, private params: unknown[] = []) {}
  bind(...values: unknown[]): SqliteStmt { return new SqliteStmt(this.db, this.sql, values); }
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

describe("PUT /api/clips/:id/cover", () => {
  function makeCoverEnv() {
    const raw = new Database(":memory:");
    raw.exec("CREATE TABLE clips (id INTEGER PRIMARY KEY, tenant_id TEXT, viral TEXT, updated_at INTEGER)");
    raw.exec("CREATE TABLE revoked_tokens (token_hash TEXT)");
    raw.exec(
      "INSERT INTO clips (id, tenant_id, viral, updated_at) VALUES (7, 'sebastian', ?, 0)",
      JSON.stringify({ quality_gate: { decision: "aprobado", pasa: true }, platform_packages: { tiktok: { caption: "TT", hashtags: [], tags: [] } } }),
    );
    const puts: Array<{ key: string; contentType?: string; size: number }> = [];
    const env = {
      DB: { prepare: (sql: string) => new SqliteStmt(raw, sql) },
      CLIPS_BUCKET: {
        put: async (key: string, body: ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }) => {
          puts.push({ key, contentType: opts?.httpMetadata?.contentType, size: body.byteLength });
          return { key, size: body.byteLength };
        },
        get: async () => null,
        head: async () => null,
      },
      TENANT: "sebastian",
      SESSION_SECRET: SECRET_B64,
      CREDENTIAL_ENCRYPTION_KEY: SECRET_B64,
    } as unknown as Env;
    return { env, raw, puts };
  }
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);

  test("guarda cover.jpg en R2 y actualiza viral sin pisar el resto", async () => {
    const { env, raw, puts } = makeCoverEnv();
    const token = await createSessionToken("seba", "sebastian", SECRET_B64);
    const res = await worker.fetch(
      new Request("https://worker.test/api/clips/7/cover?payoff_ms=4200", {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" },
        body: JPEG,
      }),
      env,
      ctx as never,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.cover_r2_key).toBe("clips/sebastian/7/cover.jpg");
    expect(json.payoff_ms).toBe(4200);
    expect(puts).toEqual([{ key: "clips/sebastian/7/cover.jpg", contentType: "image/jpeg", size: JPEG.length }]);
    const row = raw.query("SELECT viral FROM clips WHERE id = 7").get() as { viral: string };
    const viral = parseViralJson(row.viral);
    expect(viral.cover_r2_key).toBe("clips/sebastian/7/cover.jpg");
    expect(viral.payoff_ms).toBe(4200);
    expect(viral.quality_gate?.decision).toBe("aprobado");
    expect(viral.platform_packages?.tiktok?.caption).toBe("TT");
  });

  test("sin sesión 401, tipo inválido 400 y payoff malo 400", async () => {
    const { env } = makeCoverEnv();
    const noAuth = await worker.fetch(
      new Request("https://worker.test/api/clips/7/cover", { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: JPEG }),
      env, ctx as never,
    );
    expect(noAuth.status).toBe(401);
    const token = await createSessionToken("seba", "sebastian", SECRET_B64);
    const badType = await worker.fetch(
      new Request("https://worker.test/api/clips/7/cover", {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
        body: JPEG,
      }),
      env, ctx as never,
    );
    expect(badType.status).toBe(400);
    const badPayoff = await worker.fetch(
      new Request("https://worker.test/api/clips/7/cover?payoff_ms=-1", {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "image/jpeg" },
        body: JPEG,
      }),
      env, ctx as never,
    );
    expect(badPayoff.status).toBe(400);
  });
});
