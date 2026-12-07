#!/usr/bin/env python3
"""Regresión gate duro 2026-12-03 (los 3 reels malos).

1. Navegador/X sin cara + caption «planear robar» -> retenido.
2. Solo tráiler sin influencer -> retenido.
3. Split webcam + tráiler + caption choque/tienda/cámaras ->
   retenido aunque haya cara.
4. Cara + gameplay + caption fiel -> pasa.
5. Sin cara + gameplay verificado + caption fiel -> pasa.
6. Sin clasificación visual -> pendiente fail-closed.
7. Descripción con afirmaciones sin evidencia -> bloqueada.
8. Duración VOD variable (hype corto/largo, sin señal) != 40 fijo.
9. Cola vieja aprobada sin v2 -> candidata a revalidar;
   «sabías que» exento.
"""
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from clipagent import final_review as fr
from clipagent.metadata import check_description_claims
from clipagent.precise_cut import refine_cut
from clipagent.revalidate_pending import _needs_work


def _gemini(contenido, influencer, gameplay, caption_fiel,
            afirmaciones=None):
    criterios = {name: {"score": 8.0, "motivo": "bien"}
                 for name in fr.CRITERIA}
    return json.dumps({
        "clasificacion": {
            "contenido_principal": contenido,
            "influencer_visible": influencer,
            "gameplay_verificado": gameplay,
            "caption_fiel": caption_fiel,
            "afirmaciones_no_verificadas": afirmaciones or [],
        },
        "criterios": criterios,
        "fallos": [],
        "pasa": True,
        "resumen": "revisión de prueba",
    })


class _ReviewCase(unittest.TestCase):
    def _review(self, gemini_text, title="Título", description=""):
        tmp = tempfile.mkdtemp(prefix="hard_gate_")
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        frames = []
        for i, role in enumerate(fr.FRAME_ROLES, start=1):
            path = os.path.join(tmp, f"f{i}.jpg")
            with open(path, "wb") as fh:
                fh.write(b"\xff\xd8\xff\xe0fake")
            frames.append({"path": path, "ts_clip": float(i),
                           "role": role})
        clip = os.path.join(tmp, "clip.mp4")
        with open(clip, "wb") as fh:
            fh.write(b"fake-mp4")
        with mock.patch.object(fr, "extract_final_review_frames",
                               return_value=frames):
            return fr.review_final_clip(
                clip, title, description=description,
                transcript_text="transcripción de prueba",
                gemini_fn=lambda parts: gemini_text)


class TestTresReels(_ReviewCase):
    def test_navegador_sin_cara_retenido(self):
        r = self._review(
            _gemini("navegador", False, False, False,
                    ["planear robar en GTA 6"]),
            title="DjMaRiiO elige los fichos para robar",
            description="Organiza la selección y planea robar")
        self.assertEqual(r["decision"], "rechazado")
        self.assertIn("contenido_gameplay", r["hard_gate_fallos"])
        self.assertIn("caption_fiel", r["hard_gate_fallos"])

    def test_trailer_sin_influencer_retenido(self):
        r = self._review(
            _gemini("trailer", False, False, False,
                    ["chat reacciona con locura total"]),
            title="Rubius y los deportivos con anime")
        self.assertEqual(r["decision"], "rechazado")
        self.assertIn("contenido_gameplay", r["hard_gate_fallos"])

    def test_split_webcam_con_trailer_retenido(self):
        r = self._review(
            _gemini("trailer", True, False, False,
                    ["choca el coche", "tienda", "cámaras"]),
            title="DjMaRiiO choca el coche con la caja",
            description="¿Qué pasará con la tienda y las cámaras?")
        self.assertEqual(r["decision"], "rechazado")
        self.assertIn("contenido_gameplay", r["hard_gate_fallos"])
        self.assertIn("caption_fiel", r["hard_gate_fallos"])

    def test_cara_gameplay_caption_fiel_pasa(self):
        r = self._review(_gemini("gameplay", True, True, True))
        self.assertEqual(r["decision"], "aprobado")
        self.assertEqual(r["hard_gate_fallos"], [])
        self.assertEqual(r["gate_version"], 2)

    def test_sin_cara_gameplay_verificado_pasa(self):
        r = self._review(_gemini("gameplay", False, True, True))
        self.assertEqual(r["decision"], "aprobado")
        self.assertEqual(r["hard_gate_fallos"], [])

    def test_sin_clasificacion_fail_closed(self):
        criterios = {name: {"score": 8.0, "motivo": "bien"}
                     for name in fr.CRITERIA}
        r = self._review(json.dumps({
            "criterios": criterios, "fallos": [], "pasa": True,
            "resumen": "sin clasificación"}))
        self.assertEqual(r["decision"], "pendiente_revision")
        self.assertIn("contenido_gameplay", r["hard_gate_fallos"])
        self.assertIn("caption_fiel", r["hard_gate_fallos"])


class TestCaptionClaims(unittest.TestCase):
    def _card(self, transcript, chat=""):
        return {"game": "GTA 6", "game_label": "GTA 6",
                "streamer": "djmariio",
                "transcript_text": transcript,
                "chat_top": [{"text": chat}] if chat else [],
                "what": ""}

    def test_robar_sin_evidencia_bloquea(self):
        card = self._card(
            "la selección es difícil, no invitéis tiktokers "
            "para España")
        r = check_description_claims(
            "DjMaRiiO organiza la selección mientras planea "
            "robar en GTA 6", card)
        self.assertFalse(r["ok"])
        self.assertIn("robar", r["claims"])

    def test_choque_tienda_camaras_sin_evidencia_bloquea(self):
        card = self._card("cámaras apagadas, no, las")
        r = check_description_claims(
            "DjMaRiiO choca el coche en GTA 6. ¿Qué pasará con "
            "la tienda y las cámaras?", card)
        self.assertFalse(r["ok"])

    def test_descripcion_fiel_pasa(self):
        card = self._card(
            "la selección es difícil, no invitéis tiktokers "
            "para España en GTA 6")
        r = check_description_claims(
            "DjMaRiiO habla de la selección difícil para España "
            "en GTA 6", card)
        self.assertTrue(r["ok"], r["reasons"])


class TestDuracionVariable(unittest.TestCase):
    def test_hype_corto(self):
        cut = refine_cut(80, 20, transcript=None, hype_end_rel=28)
        self.assertAlmostEqual(cut["duration"], 28, delta=3.1)
        self.assertNotEqual(cut["duration"], 40.0)

    def test_hype_largo_tope_60(self):
        cut = refine_cut(80, 20, transcript=None, hype_end_rel=75)
        self.assertLessEqual(cut["duration"], 60.0)
        self.assertGreater(cut["duration"], 40.0)

    def test_sin_senal_no_es_40_fijo(self):
        cut = refine_cut(80, 20, transcript=None)
        self.assertNotEqual(cut["duration"], 40.0)
        self.assertIn("tope", cut["reason"])


class TestColaVieja(unittest.TestCase):
    def _clip(self, **over):
        base = {"id": 1, "status": "en_carpeta", "origin": "vod",
                "viral": {"seo_scores": {
                    "youtube_shorts": 90, "tiktok": 90,
                    "instagram_reels": 90, "facebook_reels": 90},
                    "quality_gate": {"decision": "aprobado",
                                     "pasa": True}}}
        base.update(over)
        return base

    def test_aprobado_viejo_sin_v2_candidato(self):
        self.assertTrue(_needs_work(self._clip()))

    def test_preview_viejo_candidato(self):
        clip = self._clip(preview_seen=1)
        clip["viral"] = {"seo_scores": clip["viral"]["seo_scores"]}
        self.assertTrue(_needs_work(clip))

    def test_v2_verificado_no_candidato(self):
        clip = self._clip()
        clip["viral"]["quality_gate"].update({
            "gate_version": 2, "contenido_principal": "gameplay",
            "gameplay_verificado": True,
            "caption_verificado": True})
        self.assertFalse(_needs_work(clip))

    def test_sabias_que_exento(self):
        self.assertFalse(_needs_work(
            self._clip(origin="sabias_que")))


if __name__ == "__main__":
    unittest.main()
