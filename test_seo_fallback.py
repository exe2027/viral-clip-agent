#!/usr/bin/env python3
"""Fallback determinista honesto de paquete SEO AVC.

Sin Gemini (ausente, caído o inválido tras reintentos) el paquete
se construye desde la ficha real y solo se acepta si pasa los
mismos checks que Gemini y score_package_seo >= 80 en las
plataformas del idioma (EN: TikTok/YouTube; ES: las 4). Sin
evidencia/transcripción, o sin juego verificado visible, el SEO
no alcanza y el clip queda retenido: nunca se inventa el juego.
"""
import datetime
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent import llm
from clipagent.metadata import (check_description_claims,
                                package_clip, score_package_seo,
                                validate_title_final)

CARD_ES = {
    "streamer": "rubius", "game": "GTA 6", "game_label": "GTA 6",
    "game_source": "categoría de Twitch", "evidence": "high",
    "evidence_notes": ["cita del streamer"],
    "evidence_tokens": ["coche", "choca", "banco"],
    "transcript_text": "El coche choca contra el banco, el coche "
                       "queda junto al banco y digo: no me lo "
                       "puedo creer, esto pasa en GTA 6",
    "what": "chocar el coche", "what_key": "choca",
    "dominant_reaction": "risas", "risas": 18, "hype": 4,
    "viral_multiple": 8.0, "payoff_ts_clip": 20.0,
    "clip_duration_s": 30, "unique_users_peak_30s": 25,
    "chat_msgs_peak_10s": 30,
    "quote_chat": {"text": "el coche contra el banco", "count": 3},
    "quote_streamer": {"text": "no me lo puedo creer"},
    "chat_top": [{"text": "el coche contra el banco", "count": 3}],
    "language": "es", "vod_id": "v1",
}

CARD_EN = {
    "streamer": "burn", "game": "GTA 6", "game_label": "GTA 6",
    "game_source": "Twitch category", "evidence": "high",
    "evidence_notes": ["streamer quote"],
    "evidence_tokens": ["missed", "shot", "car"],
    "transcript_text": "I missed that shot, the car is right "
                       "there in GTA 6, I cannot believe it",
    "what": "errar un tiro", "what_key": "erra",
    "dominant_reaction": "risas", "risas": 20, "hype": 4,
    "viral_multiple": 8.0, "payoff_ts_clip": 20.0,
    "clip_duration_s": 30, "unique_users_peak_30s": 25,
    "chat_msgs_peak_10s": 30,
    "quote_chat": {"text": "he missed the shot", "count": 3},
    "quote_streamer": {"text": "I missed that shot"},
    "chat_top": [{"text": "he missed the shot", "count": 3}],
    "language": "en", "vod_id": "v1",
}


class FakeLLM(llm.LLMClient):
    def __init__(self, payload):
        self.payload = payload

    def available(self):
        return True

    def generate(self, prompt):
        if isinstance(self.payload, str):
            return self.payload
        return json.dumps(self.payload)


def _package(card, lang="es", client=None, **overrides):
    return package_clip(
        1, 100, 90.0, card.get("risas", 0), card.get("hype", 0),
        10.0, [90.0] * 10, lang=lang, moment_card=dict(card),
        game=card.get("game"), streamer=card.get("streamer"),
        vod_id="v1", visible=overrides.pop("visible", "gameplay"),
        llm_client=client if client is not None
        else llm.NullLLMClient(), **overrides)


def _scores(pkg, lang="es"):
    return {p: r["score"]
            for p, r in score_package_seo(pkg, lang=lang).items()}


class TestFallbackEs(unittest.TestCase):
    def test_gemini_ausente_ficha_es_buena_seo_80(self):
        pkg = _package(CARD_ES)
        self.assertEqual(pkg["pkg_source"], "fallback")
        self.assertIsNotNone(pkg["best_title"])
        self.assertFalse(pkg["needs_human_review"])
        self.assertIn("GTA 6", pkg["best_title"])
        self.assertTrue(validate_title_final(
            pkg["best_title"], CARD_ES, visible="gameplay",
            lang="es")["ok"])
        self.assertTrue(check_description_claims(
            pkg["description"], CARD_ES,
            title=pkg["best_title"])["ok"])
        self.assertIn("GTA 6", pkg["description"])
        self.assertIn("¿", pkg["description"])
        self.assertIn("Clip de rubius", pkg["description"])
        self.assertEqual(len(pkg["hashtags"]), 5)
        self.assertEqual(pkg["hashtags"][-1], "#Shorts")
        self.assertIn("#GTA6", pkg["hashtags"])
        self.assertIn("#Rubius", pkg["hashtags"])
        thumb_words = pkg["thumbnail_text"].replace(
            "¡", "").replace("!", "").split()
        self.assertTrue(1 <= len(thumb_words) <= 4)
        self.assertNotEqual(pkg["caption_lint"]["verdict"], "FIX")
        self.assertEqual(pkg["caption_lint"]["fails"], [])
        self.assertNotEqual(pkg["humanize"]["verdict"], "FLAGGED")
        scores = _scores(pkg, "es")
        self.assertEqual(set(scores), {"youtube_shorts", "tiktok",
                                       "instagram_reels",
                                       "facebook_reels"})
        for platform, score in scores.items():
            self.assertGreaterEqual(score, 80, f"{platform}: {score}")
        # Trazabilidad: motivo Gemini + paquete/SEO del fallback.
        self.assertIn("Gemini no disponible",
                      pkg["gemini_not_used_reason"])
        self.assertIsNone(pkg["fallback_rejected_reason"])
        self.assertIn("fallback_package", pkg)
        self.assertIn("fallback_seo", pkg)

    def test_gemini_invalido_tras_reintentos_fallback(self):
        pkg = _package(CARD_ES, client=FakeLLM("esto no es json"))
        self.assertEqual(pkg["pkg_source"], "fallback")
        self.assertIn("JSON válido", pkg["gemini_not_used_reason"])
        for score in _scores(pkg, "es").values():
            self.assertGreaterEqual(score, 80)

    def test_titulo_duplicado_en_recientes_no_se_reusa(self):
        pkg1 = _package(CARD_ES)
        self.assertEqual(pkg1["pkg_source"], "fallback")
        recent = [{"title": pkg1["best_title"], "language": "es",
                   "created_at": datetime.date.today().isoformat()}]
        pkg2 = _package(CARD_ES, recent_titles=recent)
        if pkg2["best_title"] is not None:
            self.assertNotEqual(pkg2["best_title"],
                                pkg1["best_title"])
            self.assertTrue(pkg2["dedupe_verified"])


class TestFallbackEvidenceLowConVoz(unittest.TestCase):
    def test_low_con_transcripcion_y_cita_no_muere_vacio(self):
        # Regresión 2026-12-07: Gemini 429 + evidence low (sin
        # acción repetida del léxico) dejaba título vacío/SEO
        # 26-38 aunque había transcripción y cita real.
        card=dict(CARD_ES, evidence="low", what=None, what_key=None)
        pkg=_package(card)
        self.assertEqual(pkg["pkg_source"], "fallback")
        self.assertIsNotNone(pkg["best_title"])
        for score in _scores(pkg, "es").values():
            self.assertGreaterEqual(score, 80)


class TestFallbackEn(unittest.TestCase):
    def test_ficha_en_buena_tiktok_youtube_80(self):
        pkg = _package(CARD_EN, lang="en")
        self.assertEqual(pkg["pkg_source"], "fallback")
        self.assertIsNotNone(pkg["best_title"])
        self.assertFalse(pkg["needs_human_review"])
        self.assertIn("Clip by burn", pkg["description"])
        self.assertEqual(pkg["hashtags"][-1], "#Shorts")
        self.assertNotEqual(pkg["caption_lint"]["verdict"], "FIX")
        self.assertNotEqual(pkg["humanize"]["verdict"], "FLAGGED")
        scores = _scores(pkg, "en")
        for platform in ("tiktok", "youtube_shorts"):
            self.assertGreaterEqual(scores[platform], 80,
                                    f"{platform}: {scores}")


class TestFallbackRetencionHonesta(unittest.TestCase):
    def _assert_retained(self, pkg):
        self.assertEqual(pkg["pkg_source"], "retained")
        self.assertIsNone(pkg["best_title"])
        self.assertTrue(pkg["needs_human_review"])
        self.assertEqual(pkg["description"], "")
        self.assertEqual(pkg["hashtags"], [])
        self.assertEqual(pkg["thumbnail_text"], "")
        self.assertTrue(pkg["fallback_rejected_reason"])

    def test_sin_evidencia_retenido(self):
        card = dict(CARD_ES, evidence="low", what=None,
                    what_key=None, transcript_text="",
                    quote_streamer=None, quote_chat=None,
                    chat_top=[])
        self._assert_retained(_package(card))

    def test_sin_transcripcion_retenido(self):
        card = dict(CARD_ES, transcript_text="")
        self._assert_retained(_package(card))

    def test_game_none_no_inventa_juego(self):
        card = dict(CARD_ES, game=None, game_label="desconocido")
        pkg = _package(card)
        # Sin juego verificado el SEO no llega a 80: retención, y
        # ningún candidato nombra un juego inventado.
        self._assert_retained(pkg)
        for entry in pkg["titles"]:
            self.assertNotIn("GTA", entry["title"])

    def test_cams_only_no_nombra_juego(self):
        pkg = _package(CARD_ES, visible="cams-only")
        # Título/descripción sin juego en cams-only: el SEO no
        # alcanza 80 y queda retenido, sin inventar gameplay.
        self._assert_retained(pkg)
        for entry in pkg["titles"]:
            self.assertNotIn("GTA", entry["title"])


class TestParseoGeminiRobusto(unittest.TestCase):
    def _parse(self, payload):
        return llm.make_seo_package(FakeLLM(payload))(CARD_ES)

    def test_comillas_simples_y_comas_finales(self):
        out = self._parse(
            "{'title': 'GTA 6: el coche contra el banco', "
            "'description': 'Rubius choca el coche en GTA 6.', "
            "'hashtags': ['#GTA6', '#Rubius',], "
            "'thumbnail_text': 'COCHE BANCO',}")
        self.assertIsNotNone(out)
        self.assertEqual(out["title"],
                         "GTA 6: el coche contra el banco")
        self.assertEqual(out["hashtags"], ["#GTA6", "#Rubius"])

    def test_comas_finales_json(self):
        out = self._parse(
            '{"title": "GTA 6: el coche contra el banco", '
            '"description": "Rubius choca el coche en GTA 6.", '
            '"hashtags": ["#GTA6", "#Rubius",], '
            '"thumbnail_text": "COCHE BANCO",}')
        self.assertIsNotNone(out)
        self.assertEqual(out["thumbnail_text"], "COCHE BANCO")

    def test_campos_alternativos(self):
        out = self._parse(json.dumps({
            "titulo": "GTA 6: el coche contra el banco",
            "descripcion": ["Rubius choca el coche en GTA 6.",
                            "¿Qué crees que pasa?"],
            "tags": "#GTA6 #Rubius #Coche #Banco #Shorts",
            "miniatura": "COCHE BANCO"}))
        self.assertIsNotNone(out)
        self.assertIn("¿Qué crees que pasa?", out["description"])
        self.assertEqual(out["hashtags"][0], "#GTA6")
        self.assertEqual(out["thumbnail_text"], "COCHE BANCO")


if __name__ == "__main__":
    unittest.main(verbosity=2)
