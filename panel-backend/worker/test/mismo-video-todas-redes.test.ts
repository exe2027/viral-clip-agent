// REGLA 2026-12-01 (mismo video en todas las redes, orden del
// usuario 1-dic): un momento sale UNA vez y ese MISMO vídeo se
// sube a TikTok, YouTube, Instagram y Facebook del tenant (sin
// compartir entre seba y kaez). No es un vídeo distinto por red,
// ni un sorteo por red. Constructor puro (buildDailyPlan): sin D1,
// sin red.
import { describe, expect, test } from "bun:test";
import { effectiveSettings, santiagoWallToUtcMs } from "../src/db";
import { buildDailyPlan, type DailyPlanAccountInput, type DailyPlanClipInput } from "../src/daily-plan";

const now = santiagoWallToUtcMs("2026-11-23", "13:00");

function acc(over: Partial<DailyPlanAccountInput> = {}): DailyPlanAccountInput {
  return {
    id: 10, platform: "tiktok", apiPlatform: "tiktok", language: "es", label: "TikTok ES",
    stage: "establecida", plan: 3, max: 5, daysSinceFirst: 40, strikes: 0,
    publishedToday: 0, publishedLast24h: 0, hasCredential: true,
    pausedUntilMs: null, restDay: false, restWeekday: 0, canEscalate: false,
    lastPublishedAtMs: null, ...over,
  };
}

function clipInput(id: number, score: number, over: Partial<DailyPlanClipInput> = {}): DailyPlanClipInput {
  return {
    id, title: `Clip ${id}`, description: `Desc ${id}`,
    hashtags: ["a", "b", "c"], score, language: "es",
    platforms: ["tiktok", "instagram_reels", "facebook_reels", "youtube_shorts"],
    streamer: null, campaign: false, ...over,
  };
}

function hhmmToMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

describe("buildDailyPlan — REGLA 2026-12-01: mismo video en todas las redes", () => {
  test("stock 3, 4 cuentas ES: cada cuenta planifica LOS MISMOS 3 clips, en el mismo orden", () => {
    const eff = effectiveSettings({});
    const accounts = [
      acc({ id: 11, platform: "youtube_shorts", apiPlatform: "youtube", label: "YouTube ES" }),
      acc({ id: 10, platform: "tiktok", apiPlatform: "tiktok", label: "TikTok ES" }),
      // IG y FB comparten la fila api_accounts de Meta (id 12):
      // son dos plataformas distintas y el mismo clip va a las dos.
      acc({ id: 12, platform: "instagram_reels", apiPlatform: "instagram", label: "Instagram ES" }),
      acc({ id: 12, platform: "facebook_reels", apiPlatform: "facebook", label: "Facebook ES" }),
    ];
    const plan = buildDailyPlan({
      fecha: "2026-11-23",
      accounts,
      queue: [clipInput(1, 95), clipInput(2, 90), clipInput(3, 85)],
      eff,
      nowMs: now,
    });
    expect(plan.publicaciones).toHaveLength(12);
    for (const plataforma of ["youtube", "tiktok", "instagram", "facebook"]) {
      expect(plan.publicaciones.filter((p) => p.plataforma === plataforma).map((p) => p.clip_id)).toEqual([1, 2, 3]);
    }
    expect(plan.en_cola).toEqual([]);
  });

  test("el mismo clip sale escalonado ≥15 min entre plataformas, no a la misma hora", () => {
    const eff = effectiveSettings({});
    const accounts = [
      acc({ id: 11, platform: "youtube_shorts", apiPlatform: "youtube", label: "YouTube ES" }),
      acc({ id: 10, platform: "tiktok", apiPlatform: "tiktok", label: "TikTok ES" }),
      acc({ id: 12, platform: "instagram_reels", apiPlatform: "instagram", label: "Instagram ES" }),
      acc({ id: 12, platform: "facebook_reels", apiPlatform: "facebook", label: "Facebook ES" }),
    ];
    const plan = buildDailyPlan({
      fecha: "2026-11-23",
      accounts,
      queue: [clipInput(1, 95)],
      eff,
      nowMs: now,
    });
    expect(plan.publicaciones).toHaveLength(4);
    expect(plan.publicaciones.map((p) => p.clip_id)).toEqual([1, 1, 1, 1]);
    const times = plan.publicaciones.map((p) => hhmmToMin(p.hora_local)).sort((a, b) => a - b);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(15);
    }
    expect(plan.en_cola).toEqual([]);
  });

  test("el idioma sigue separando: el clip ES va a todas las cuentas ES y el EN a todas las EN", () => {
    const eff = effectiveSettings({});
    const accounts = [
      acc({ id: 10, platform: "tiktok", apiPlatform: "tiktok", language: "es", label: "TikTok ES" }),
      acc({ id: 10, platform: "youtube_shorts", apiPlatform: "youtube", language: "es", label: "YouTube ES" }),
      acc({ id: 20, platform: "tiktok", apiPlatform: "tiktok", language: "en", label: "TikTok EN" }),
      acc({ id: 21, platform: "youtube_shorts", apiPlatform: "youtube", language: "en", label: "YouTube EN" }),
    ];
    const plan = buildDailyPlan({
      fecha: "2026-11-23",
      accounts,
      queue: [
        clipInput(1, 95, { language: "es" }),
        clipInput(2, 90, { language: "en" }),
      ],
      eff,
      nowMs: now,
    });
    expect(plan.publicaciones.filter((p) => p.cuenta.includes("ES")).map((p) => p.clip_id)).toEqual([1, 1]);
    expect(plan.publicaciones.filter((p) => p.cuenta.includes("EN")).map((p) => p.clip_id)).toEqual([2, 2]);
    expect(plan.en_cola).toEqual([]);
  });
});
