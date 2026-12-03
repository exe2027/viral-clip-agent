// Portada Facebook/Zernio (2026-12-03): Facebook sube la portada
// tras publicar vía POST /{video-id}/thumbnails (multipart,
// is_preferred) best-effort; Zernio lleva video_cover_image_url +
// video_cover_timestamp_ms en tiktokSettings. Sin red: fetch falso.
import { afterEach, describe, expect, test } from "bun:test";
import { facebookStep } from "../src/publish/facebook";
import { zernioPostBody } from "../src/publish/zernio-tiktok";
import type { Env } from "../src/cloudflare";
import type { PublishContext } from "../src/publish/index";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function jsonResponse(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

function fbCtx(coverR2Key: string | null): { ctx: PublishContext; env: Env } {
  const ctx = {
    job: { resumeData: { step: "finish", videoId: "VID9" }, r2_key: "clips/sebastian/7/v.mp4", clip_id: 7, tenant_id: "sebastian", caption: "GTA 6" },
    creds: { facebook: "PAGE_TOKEN", pageId: "999" },
    r2Size: 1000,
    coverR2Key,
    payoffMs: 4200,
  } as unknown as PublishContext;
  const cover = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const env = {
    CLIPS_BUCKET: {
      get: async (key: string) =>
        key.endsWith("cover.jpg")
          ? { arrayBuffer: async () => cover.buffer.slice(0) as ArrayBuffer, httpMetadata: { contentType: "image/jpeg" }, size: cover.length }
          : null,
    },
    DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) },
  } as unknown as Env;
  return { ctx, env };
}

describe("Facebook portada tras publicar", () => {
  test("finish ok + portada: POST thumbnails multipart is_preferred y posted", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body });
      if (String(url).includes("/thumbnails")) return jsonResponse(200, { success: true });
      return jsonResponse(200, { id: "VID9" });
    }) as typeof fetch;
    const { ctx, env } = fbCtx("clips/sebastian/7/cover.jpg");
    const r = await facebookStep(ctx, env);
    expect(r.mode).toBe("posted");
    const thumb = calls.find((c) => c.url.includes("/VID9/thumbnails"));
    expect(thumb).toBeDefined();
    expect(thumb?.body instanceof FormData).toBe(true);
    const form = thumb?.body as FormData;
    expect(form.get("is_preferred")).toBe("true");
    expect(form.get("source")).toBeDefined();
  });

  test("portada rechazada por Meta no bloquea el posted", async () => {
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes("/thumbnails")) return jsonResponse(403, { error: { message: "sin permiso" } });
      return jsonResponse(200, { id: "VID9" });
    }) as typeof fetch;
    const { ctx, env } = fbCtx("clips/sebastian/7/cover.jpg");
    const r = await facebookStep(ctx, env);
    expect(r.mode).toBe("posted");
  });

  test("sin portada no se llama a thumbnails", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return jsonResponse(200, { id: "VID9" });
    }) as typeof fetch;
    const { ctx, env } = fbCtx(null);
    const r = await facebookStep(ctx, env);
    expect(r.mode).toBe("posted");
    expect(urls.some((u) => u.includes("/thumbnails"))).toBe(false);
  });
});

describe("Zernio portada en tiktokSettings", () => {
  const ctx = {
    job: { caption: "GTA 6 #clip" },
    payoffMs: 4200,
  } as unknown as PublishContext;

  test("con coverUrl: imagen + timestamp del payoff", () => {
    const body = zernioPostBody(ctx, "acc1", "https://z/v.mp4", { publishNow: true }, "https://w/cover.jpg?sig=x");
    const s = body.tiktokSettings as Record<string, unknown>;
    expect(s.video_cover_image_url).toBe("https://w/cover.jpg?sig=x");
    expect(s.video_cover_timestamp_ms).toBe(4200);
  });

  test("sin coverUrl: solo timestamp; sin payoff, 1000 ms", () => {
    const body = zernioPostBody(ctx, "acc1", "https://z/v.mp4", { dryRun: true }, null);
    const s = body.tiktokSettings as Record<string, unknown>;
    expect(s.video_cover_image_url).toBeUndefined();
    expect(s.video_cover_timestamp_ms).toBe(4200);
    const sinPayoff = zernioPostBody({ job: { caption: "x" } } as unknown as PublishContext, "acc1", "https://z/v.mp4", {});
    expect((sinPayoff.tiktokSettings as Record<string, unknown>).video_cover_timestamp_ms).toBe(1000);
  });
});
