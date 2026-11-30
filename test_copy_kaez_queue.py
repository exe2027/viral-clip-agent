#!/usr/bin/env python3
"""Tests de clipagent/copy_kaez_queue.py (copia Cola kaez).

Regresión 2026-11-30: el panel de kaez lee la copia Vikingos
(D1 vieja, vacía) mientras los 84 clips están en la D1 nueva
del Worker viejo. La copia recrea cada clip por POST /api/clips
en destino; estos tests fijan el payload que se manda, en
especial los dos casos que el Worker rechazaría con 400 si se
mandan tal cual: SEO máximo < 80 (necesita seo_override solo
para entrar en Cola) y rescate por gritos (solo válido en la
banda 40-44 con 2+ gritos y SEO >= 80).
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from clipagent.copy_kaez_queue import (  # noqa: E402
    build_create_payload, build_influencer_payload, copy_queue,
    dedupe_key, missing_influencers, parse_platforms,
    valid_influencer_platform,
)


def base_clip(**over):
    clip = {
        "id": 51,
        "title": "GTA 6: El hype incontrolable de DjMaRiiO",
        "start_sec": 120,
        "end_sec": 165,
        "score": 59,
        "language": "es",
        "game": "GTA VI",
        "platforms": json.dumps(["youtube_shorts", "tiktok",
                                 "instagram_reels", "facebook_reels"]),
        "seo_title": "DjMaRiiO hype GTA 6",
        "seo_description": "desc",
        "seo_tags": "gta6, djmariio",
        "thumb_text": "HYPE",
        "subtitle_style": "simple",
        "source_key": "",
        "source_id": 123,
        "influencer_id": 7,
        "origin": "live",
        "subtitles_complete": 1,
        "needs_human_transcription": 0,
        "video_r2_key": "clips/kaez/51/clip.mp4",
        "viral": {
            "score_kind": "ia",
            "viral_score": 59.0,
            "priority": 87.3,
            "seo_scores": {"youtube_shorts": 92, "tiktok": 94,
                           "instagram_reels": 94, "facebook_reels": 94},
            "quality_gate": {"decision": "aprobado", "pasa": True,
                             "fallos": [], "motivo": ""},
        },
    }
    clip.update(over)
    return clip


def test_payload_basico():
    p = build_create_payload(base_clip(), "djmariio")
    assert p["title"].startswith("GTA 6: El hype")
    assert p["score"] == 59
    assert p["language"] == "es"
    assert p["game"] == "GTA VI"
    assert p["influencer_id"] == "djmariio"
    assert p["viral"]["seo_scores"]["youtube_shorts"] == 92
    assert "seo_override" not in p
    assert "rescue" not in p
    # Regresión 2026-11-30 (run #3, 96/96 fallidos): la D1 destino
    # es la vieja y no tiene la columna source_key (migración 0044
    # sin aplicar) — el payload NO la manda.
    assert "source_key" not in p


def test_payload_seo_bajo_fuerza_solo_entrada():
    clip = base_clip()
    clip["viral"] = dict(clip["viral"])
    clip["viral"]["seo_scores"] = {"youtube_shorts": 72, "tiktok": 70,
                                   "instagram_reels": 69,
                                   "facebook_reels": 71}
    p = build_create_payload(clip, "illojuan")
    assert p["seo_override"] is True
    # El gate de publicación sigue intacto: el override solo deja
    # entrar en Cola; no se toca ningún umbral de publicación.


def test_payload_rescate_valido():
    clip = base_clip(score=43)
    clip["viral"] = dict(clip["viral"])
    clip["viral"]["viral_score"] = 43.0
    clip["viral"]["rescue"] = {"viral_revisado": 43.0, "shouts": 3}
    p = build_create_payload(clip, "rubius")
    assert p["rescue"] is True
    assert p["rescue_shouts"] == 3


def test_payload_score_bajo_sin_rescate_rechazado():
    clip = base_clip(score=30)
    try:
        build_create_payload(clip, "rubius")
    except ValueError as exc:
        assert "30" in str(exc)
    else:
        raise AssertionError("score 30 sin rescate debe fallar")


def test_payload_rescate_fuera_de_banda_no_se_manda():
    # Score >= 45 con marca de rescate: mandar rescue=true daría
    # 400 en el Worker ("Rescate no válido"), así que no se manda.
    clip = base_clip(score=59)
    clip["viral"] = dict(clip["viral"])
    clip["viral"]["rescue"] = {"viral_revisado": 59.0, "shouts": 3}
    p = build_create_payload(clip, "rubius")
    assert "rescue" not in p


def test_payload_sin_titulo_o_sin_plataformas():
    for over in ({"title": "  "}, {"platforms": "[]"}):
        try:
            build_create_payload(base_clip(**over), "rubius")
        except ValueError:
            pass
        else:
            raise AssertionError(f"debió fallar con {over}")


def test_dedupe_key_ignora_mayusculas_y_espacios():
    a = base_clip()
    b = base_clip(title="  gta 6: el hype incontrolable de djmariio  ")
    assert dedupe_key(a) == dedupe_key(b)
    assert dedupe_key(a) != dedupe_key(base_clip(start_sec=121))


def test_parse_platforms_acepta_json_y_lista():
    assert parse_platforms(base_clip()) == [
        "youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"]
    assert parse_platforms({"platforms": ["tiktok"]}) == ["tiktok"]
    assert parse_platforms({"platforms": "no-json"}) == []


def test_missing_influencers_por_handle_y_plataforma():
    src = [
        {"id": 1, "handle": "Rubius", "platform": "twitch"},
        {"id": 2, "handle": "rubius", "platform": "youtube"},
        {"id": 3, "handle": "IlloJuan", "platform": "twitch"},
    ]
    dst = [{"id": 9, "handle": "rubius", "platform": "twitch"}]
    missing = missing_influencers(src, dst)
    assert [m["id"] for m in missing] == [2, 3]


def test_build_influencer_payload_activo_solo_permitidos():
    inf = {"handle": "Rubius", "platform": "twitch",
           "url": "https://www.twitch.tv/rubius", "language": "es",
           "permission": True, "active": True, "notes": ""}
    assert build_influencer_payload(inf)["active"] is True
    inf2 = dict(inf, handle="noni", url="https://www.twitch.tv/noni")
    assert build_influencer_payload(inf2)["active"] is False
    inf3 = dict(inf, handle="xokas", url="")
    assert build_influencer_payload(inf3)["url"].startswith("https://")


def test_valid_influencer_platform_solo_twitch_youtube_kick():
    assert valid_influencer_platform("twitch")
    assert valid_influencer_platform("YouTube")
    assert valid_influencer_platform("kick")
    assert not valid_influencer_platform("facebook")
    assert not valid_influencer_platform("instagram")
    assert not valid_influencer_platform("")


class _FakeBridge:
    """Bridge mínimo para copy_queue: sin red, sin login."""

    def __init__(self, base_url, influencers, clips):
        self.base_url = base_url
        self._influencers = list(influencers)
        self._clips = list(clips)
        self.created_influencers = []
        self.created_clips = []

    def list_influencers(self):
        return list(self._influencers)

    def list_clips(self):
        return list(self._clips)

    def list_published(self, limit=500):
        return []

    def create_influencer(self, payload):
        created = dict(payload, id=100 + len(self.created_influencers))
        self.created_influencers.append(created)
        self._influencers.append(created)
        return created

    def create_clip(self, payload):
        created = dict(payload, id=200 + len(self.created_clips))
        self.created_clips.append(created)
        self._clips.append(created)
        return created


def test_copy_queue_salta_influencer_facebook_sin_fallar(tmp_path):
    # Regresión 2026-11-30 (run #3): Rubius/facebook daba 400 y
    # contaba como failed. Ahora va a skipped y la corrida sigue.
    src = _FakeBridge("src", [
        {"id": 1, "handle": "rubius", "platform": "facebook",
         "url": "https://www.facebook.com/rubius", "language": "es",
         "permission": True, "active": True, "notes": ""},
        {"id": 2, "handle": "djmariio", "platform": "twitch",
         "url": "https://www.twitch.tv/djmariio", "language": "es",
         "permission": True, "active": True, "notes": ""},
    ], [base_clip()])
    dst = _FakeBridge("dst", [], [])
    report = copy_queue(src, dst, str(tmp_path))
    assert report["influencers"]["skipped"] == [{
        "handle": "rubius", "platform": "facebook",
        "reason": "plataforma no aceptada por POST /api/influencers "
                  "(solo twitch/youtube/kick)",
    }]
    assert report["influencers"]["failed"] == []
    assert report["influencers"]["created"] == 1
    assert report["queue"]["created"] == 1
    # El clip creado no lleva source_key (D1 destino sin columna).
    assert "source_key" not in dst.created_clips[0]
