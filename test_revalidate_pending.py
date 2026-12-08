#!/usr/bin/env python3
"""Pruebas del loop de revalidación + backfill de SEO (2026-11-24,
auto-seo, SPEC-2026-11-24-auto-seo.md).

- Backfill exacto (R7): con seo_inputs guardados, el score
  reproducido es el del corte (misma función, mismas entradas).
- Backfill aproximado (R7b): sin seo_inputs, con hashtags del juego
  y visible=None; nunca por encima del exacto en gameplay.
- Revalidación (R8/R9): pendiente -> aprobado escribe el veredicto
  (sin preview_seen); pendiente -> pendiente no escribe nada.
- Rechazado (R10): nunca se toca.
- Tope + anti-atasco (R11): 10 por corrida; un intento de hace
  < 24 h se salta.
"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.revalidate_pending import (  # noqa: E402
    MAX_CLIPS_PER_RUN,
    run,
)
from clipagent.seo_score import score_all_platforms  # noqa: E402

PLATFORMS = ("youtube_shorts", "tiktok", "instagram_reels",
             "facebook_reels")


def _clip(clip_id, **over):
    base = {
        "id": clip_id,
        "title": "GTA 6: Rubius descubre los cromos",
        "seo_title": "GTA 6: Rubius descubre los cromos",
        "seo_description": "Rubius descubre los cromos. El mejor "
                           "momento del directo.",
        "seo_tags": ["GTA 6", "GTA VI", "clips GTA 6",
                     "GTA 6 gameplay", "Rockstar Games"],
        "thumb_text": "¡QUÉ BARBARIDAD!",
        "language": "es",
        "status": "en_carpeta",
        "created_at": 1795400000000 + clip_id * 1000,
        "viral": {},
    }
    base.update(over)
    return base


def _inputs():
    return {"hashtags": ["#GTA6", "#GTA6Clips", "#GTA",
                         "#RockstarGames"],
            "visible": "cams+gameplay",
            "game_verified": True,
            "keyword": "GTA 6",
            "lang": "es"}


class FakeBridge:
    """Puente falso: registra cada llamada del loop."""

    def __init__(self, clips=None, events=None):
        self.clips = list(clips or [])
        self.events = dict(events or {})
        self.patched = []
        self.downloaded = []
        self.tracked = []
        self.reported = []
        self.previews = []

    def list_clips(self):
        return list(self.clips)

    def list_clip_events(self, clip_id):
        return list(self.events.get(clip_id, []))

    def update_clip(self, clip_id, fields):
        self.patched.append((clip_id, fields))
        return {"ok": True}

    def download_video(self, clip_id, out_path):
        self.downloaded.append(clip_id)
        with open(out_path, "wb") as f:
            f.write(b"fake-mp4")
        return out_path

    def tracking_step(self, clip_id, step, message, estado="completado"):
        self.tracked.append((clip_id, step, estado))
        return {"ok": True}

    def report_event(self, kind, message):
        self.reported.append((kind, message))
        return {"ok": True}

    def preview_seen(self, clip_id):
        self.previews.append(clip_id)
        return {"ok": True}


def _review_aprobado():
    return {"decision": "aprobado", "pasa": True, "hard_pasa": True,
            "needs_rerender": False, "hard_failures": [], "motivo": "",
            "fallos": [],
            "scores": {"momento_comprensible": 8, "titulo_legible": 8,
                       "sin_barras_negras": 8, "webcam_visible": 8,
                       "contenido_gameplay": 8, "caption_fiel": 8},
            "gate_version": 2,
            "clasificacion": {"contenido_principal": "gameplay",
                              "influencer_visible": True,
                              "gameplay_verificado": True,
                              "caption_fiel": True,
                              "afirmaciones_no_verificadas": []},
            "frames_n": 0, "model": "", "transcript_words": 50,
            "observe_only": True, "face": {"pasa": True},
            "template": {"pasa": True, "checks": {
                "dimensiones": {"pasa": True},
                "titulo_banner": {"pasa": True}}},
            "gemini": {"decision": "aprobado"}}


def _gate_aprobado():
    # Aprobado CON verificación v2 (ya revalidado): solo SEO.
    return {"decision": "aprobado", "pasa": True, "criterios": {},
            "fallos": [], "fallos_duros": [], "motivo": "",
            "gate_version": 2, "contenido_principal": "gameplay",
            "influencer_visible": True, "gameplay_verificado": True,
            "caption_verificado": True}


class TestBackfillSeo(unittest.TestCase):
    def test_exacto_reproduce_el_score_del_corte(self):
        clip = _clip(1, viral={"seo_inputs": _inputs(),
                               "quality_gate": _gate_aprobado()})
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        self.assertEqual(summary["seo_rellenados"], 4)
        self.assertEqual(len(bridge.patched), 1)
        _cid, fields = bridge.patched[0]
        expected = score_all_platforms({
            "title": clip["seo_title"],
            "description": clip["seo_description"],
            "tags": clip["seo_tags"],
            "thumbnail_text": clip["thumb_text"],
            "hashtags": _inputs()["hashtags"],
            "game_verified": True,
            "visible": "cams+gameplay",
            "lang": "es",
            "keyword": "GTA 6",
        })
        self.assertEqual(fields["seo_scores"], {
            p: expected[p]["score"] for p in PLATFORMS})
        self.assertEqual(fields["viral"]["seo_source"],
                         "backfill_exacto")
        # Backfill de SEO no descarga el MP4 ni valida.
        self.assertEqual(bridge.downloaded, [])

    def test_aproximado_nunca_por_encima_del_exacto(self):
        clip = _clip(2, viral={"quality_gate": _gate_aprobado()})
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        self.assertEqual(summary["seo_rellenados"], 4)
        _cid, fields = bridge.patched[0]
        self.assertEqual(fields["viral"]["seo_source"],
                         "backfill_aproximado")
        exact = score_all_platforms({
            "title": clip["seo_title"],
            "description": clip["seo_description"],
            "tags": clip["seo_tags"],
            "thumbnail_text": clip["thumb_text"],
            "hashtags": _inputs()["hashtags"],
            "game_verified": True,
            "visible": "cams+gameplay",
            "lang": "es",
            "keyword": "GTA 6",
        })
        for platform in PLATFORMS:
            self.assertLessEqual(fields["seo_scores"][platform],
                                 exact[platform]["score"])

    def test_solo_rellena_las_que_faltan(self):
        clip = _clip(3, viral={
            "seo_inputs": _inputs(),
            "quality_gate": _gate_aprobado(),
            "seo_scores": {"youtube_shorts": 94, "tiktok": 92}})
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        self.assertEqual(summary["seo_rellenados"], 2)
        _cid, fields = bridge.patched[0]
        self.assertNotIn("youtube_shorts", fields["seo_scores"])
        self.assertNotIn("tiktok", fields["seo_scores"])
        self.assertIn("instagram_reels", fields["seo_scores"])
        self.assertIn("facebook_reels", fields["seo_scores"])


class TestRevalidate(unittest.TestCase):
    def _clip_pendiente(self, clip_id=1):
        return _clip(clip_id, viral={
            "seo_scores": {p: 90 for p in PLATFORMS},
            "quality_gate": {"decision": "pendiente_revision",
                             "pasa": False, "criterios": {},
                             "fallos": [], "fallos_duros": [],
                             "motivo": "Gemini no disponible"}})

    def test_pendiente_a_aprobado_escribe_veredicto(self):
        clip = self._clip_pendiente()
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(
                bridge, cfg={}, limit=10, workdir=tmp,
                now_ms=1795500000000,
                validate_fn=lambda *a, **k: _review_aprobado(),
                transcribe_fn=lambda *a, **k: None)
        self.assertEqual(summary["veredictos"], 1)
        self.assertEqual(len(bridge.patched), 1)
        _cid, fields = bridge.patched[0]
        gate = fields["viral"]["quality_gate"]
        self.assertEqual(gate["decision"], "aprobado")
        self.assertIs(gate["pasa"], True)
        # El gate pasa por el veredicto solo: sin preview_seen.
        self.assertEqual(bridge.previews, [])
        self.assertEqual(bridge.downloaded, [1])

    def test_pendiente_a_pendiente_escribe_retencion(self):
        clip = self._clip_pendiente()
        bridge = FakeBridge([clip])
        review = dict(_review_aprobado())
        review["decision"] = "pendiente_revision"
        review["pasa"] = False
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(
                bridge, cfg={}, limit=10, workdir=tmp,
                now_ms=1795500000000,
                validate_fn=lambda *a, **k: review,
                transcribe_fn=lambda *a, **k: None)
        # Gate v2: la retención pendiente se escribe con motivo.
        self.assertEqual(summary["veredictos"], 1)
        self.assertEqual(len(bridge.patched), 1)
        self.assertIn((1, "revalidado_gate_v2", "completado"),
                      bridge.tracked)

    def test_rechazado_no_se_toca(self):
        clip = _clip(1, viral={
            "seo_scores": {p: 90 for p in PLATFORMS},
            "quality_gate": {"decision": "rechazado", "pasa": False,
                             "criterios": {}, "fallos": ["audio"],
                             "fallos_duros": ["audio"], "motivo": "",
                             "gate_version": 2,
                             "contenido_principal": "gameplay",
                             "caption_verificado": True}})
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000,
                          validate_fn=lambda *a, **k: _review_aprobado(),
                          transcribe_fn=lambda *a, **k: None)
        self.assertEqual(summary["revisados"], 0)
        self.assertEqual(bridge.patched, [])
        self.assertEqual(bridge.downloaded, [])

    def test_tope_15_y_anti_atasco_24h(self):
        clips = []
        for i in range(1, 18):
            clips.append(_clip(i, viral={
                "quality_gate": _gate_aprobado()}))
        events = {1: [{"step": "revalidado_gate_v2",
                       "at": 1795500000000 - 3600 * 1000}]}
        bridge = FakeBridge(clips, events=events)
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=MAX_CLIPS_PER_RUN,
                          workdir=tmp, now_ms=1795500000000,
                          validate_fn=lambda *a, **k: _review_aprobado(),
                          transcribe_fn=lambda *a, **k: None)
        self.assertEqual(summary["saltados"], 1)
        self.assertEqual(summary["revisados"], 15)
        self.assertEqual(summary["seo_rellenados"], 15 * 4)
        patched_ids = [cid for cid, _f in bridge.patched]
        self.assertNotIn(1, patched_ids)
        self.assertNotIn(17, patched_ids)
        self.assertEqual(len(patched_ids), 15)


class TestSeoInputsFromPackage(unittest.TestCase):
    def test_mapeo_igual_que_score_package_seo(self):
        from clipagent.metadata import seo_inputs_from_package
        pkg = {"best_title": "GTA 6: Rubius descubre los cromos",
               "game": "GTA 6", "visible": "cams+gameplay",
               "hashtags": ["#GTA6"],
               "platforms": {"youtube_shorts": {
                   "hashtags": ["#GTA6", "#GTA6Clips"]}}}
        inputs = seo_inputs_from_package(pkg, "es")
        self.assertEqual(inputs["hashtags"], ["#GTA6", "#GTA6Clips"])
        self.assertEqual(inputs["visible"], "cams+gameplay")
        self.assertIs(inputs["game_verified"], True)
        self.assertEqual(inputs["keyword"], "GTA 6")
        self.assertEqual(inputs["lang"], "es")

    def test_sin_hashtags_usa_los_del_paquete(self):
        from clipagent.metadata import seo_inputs_from_package
        inputs = seo_inputs_from_package(
            {"game": "GTA VI", "hashtags": ["#GTA6"]}, "en")
        self.assertEqual(inputs["hashtags"], ["#GTA6"])
        self.assertIs(inputs["game_verified"], True)
        self.assertEqual(inputs["lang"], "en")


def _clip_listo(clip_id, **over):
    """Clip listo salvo SEO (F5): MP4 en R2, subtítulos completos,
    no publicado, score >= 45, con veredicto aprobado (solo le
    falta el SEO)."""
    base = {"video_r2_key": f"clips/t/{clip_id}/x.mp4",
            "subtitles_complete": 1,
            "score": 60,
            "origin": "vod",
            "viral": {"quality_gate": _gate_aprobado()}}
    base.update(over)
    return _clip(clip_id, **base)


class TestF5OrdenYTope(unittest.TestCase):
    """F5 (spec 2026-11-24, §F5 y §5-F5): listos primero, orden de
    la Cola dentro de cada grupo, tope 15, anti-atasco sin consumir
    el tope, y un solo-SEO consume un hueco como un veredicto."""

    def test_orden_listos_primero_y_cola(self):
        t0 = 1795400000000
        viejo_sin_mp4 = _clip(1, created_at=t0, video_r2_key=None,
                              subtitles_complete=0, score=80,
                              origin="vod",
                              viral={"quality_gate": _gate_aprobado()})
        nuevo_listo_live = _clip_listo(
            2, created_at=t0 + 3 * 86400 * 1000, score=60,
            origin="live")
        viejo_listo_vod = _clip_listo(
            3, created_at=t0 + 86400 * 1000, score=70, origin="vod")
        bridge = FakeBridge([viejo_sin_mp4, nuevo_listo_live,
                             viejo_listo_vod])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        # Listos primero; dentro de los listos, la Cola: LIVE antes
        # que VOD (clave §F5: LIVE, manual_rank, score desc,
        # created_at asc — la misma que queueClipCompare sin el
        # boost). El viejo sin MP4 va último aunque sea el más
        # antiguo y tenga el score más alto.
        # NOTA: §5-F5 escribe el orden [3, 2, 1] para este fixture,
        # pero eso contradice la clave §F5 (y la Cola real): un LIVE
        # va antes que un VOD con más score. Este test fija la clave
        # definida, no el ejemplo.
        self.assertEqual([d["id"] for d in summary["clips"]],
                         [2, 3, 1])

    def test_score_desc_dentro_del_mismo_origen(self):
        t0 = 1795400000000
        viejo_55 = _clip_listo(1, created_at=t0, score=55,
                               origin="vod")
        nuevo_70 = _clip_listo(2, created_at=t0 + 86400 * 1000,
                               score=70, origin="vod")
        bridge = FakeBridge([viejo_55, nuevo_70])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        # Mismo origen: manda el score, no la antigüedad.
        self.assertEqual([d["id"] for d in summary["clips"]], [2, 1])

    def test_manual_rank_null_al_final(self):
        t0 = 1795400000000
        sin_rank = _clip_listo(1, created_at=t0, origin="live")
        rank_5 = _clip_listo(2, created_at=t0 + 1000, origin="live",
                             manual_rank=5)
        rank_1 = _clip_listo(3, created_at=t0 + 2000, origin="live",
                             manual_rank=1)
        bridge = FakeBridge([sin_rank, rank_5, rank_1])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        # Mismo segmento LIVE y mismo score: rank asc, NULL último.
        self.assertEqual([d["id"] for d in summary["clips"]],
                         [3, 2, 1])

    def test_tope_15_se_respeta(self):
        self.assertEqual(MAX_CLIPS_PER_RUN, 15)
        clips = [_clip(i, viral={"quality_gate": _gate_aprobado()})
                 for i in range(1, 19)]
        bridge = FakeBridge(clips)
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=MAX_CLIPS_PER_RUN,
                          workdir=tmp, now_ms=1795500000000)
        self.assertEqual(summary["revisados"], 15)
        self.assertEqual(summary["seo_rellenados"], 15 * 4)
        patched_ids = [cid for cid, _f in bridge.patched]
        self.assertEqual(patched_ids, list(range(1, 16)))

    def test_anti_atasco_no_consume_tope(self):
        clips = [_clip(i, viral={"quality_gate": _gate_aprobado()})
                 for i in range(1, 19)]
        events = {i: [{"step": "revalidado_gate_v2",
                       "at": 1795500000000 - 3600 * 1000}]
                  for i in (1, 2, 3)}
        bridge = FakeBridge(clips, events=events)
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=MAX_CLIPS_PER_RUN,
                          workdir=tmp, now_ms=1795500000000)
        # Los 3 reintentados se saltan SIN consumir el tope: con 18
        # candidatos y tope 15 se revisan 15 (todos los restantes).
        self.assertEqual(summary["saltados"], 3)
        self.assertEqual(summary["revisados"], 15)
        self.assertEqual(summary["seo_rellenados"], 15 * 4)
        patched_ids = [cid for cid, _f in bridge.patched]
        self.assertEqual(patched_ids, list(range(4, 19)))

    def test_solo_seo_consume_hueco_como_veredicto(self):
        clips = [_clip(i, viral={"quality_gate": _gate_aprobado()})
                 for i in range(1, 12)]
        clips.append(_clip(12, viral={
            "seo_scores": {p: 90 for p in PLATFORMS},
            "quality_gate": {"decision": "pendiente_revision",
                             "pasa": False, "criterios": {},
                             "fallos": [], "fallos_duros": [],
                             "motivo": "Gemini no disponible"}}))
        bridge = FakeBridge(clips)
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(
                bridge, cfg={}, limit=MAX_CLIPS_PER_RUN, workdir=tmp,
                now_ms=1795500000000,
                validate_fn=lambda *a, **k: _review_aprobado(),
                transcribe_fn=lambda *a, **k: None)
        # 11 solo-SEO + 1 solo-veredicto: los 12 consumen hueco.
        self.assertEqual(summary["revisados"], 12)
        self.assertEqual(summary["veredictos"], 1)
        self.assertEqual(summary["seo_rellenados"], 11 * 4)
        self.assertEqual(bridge.downloaded, [12])


def _gate_juez_pendiente(**over):
    gate = {"decision": "pendiente_revision", "pasa": None,
            "juez_disponible": False, "juez_pendiente": True,
            "motivo": "juez no disponible (transitorio): "
                      "Gemini no responde: Gemini HTTP 503: "
                      "overloaded — pendiente de re-juzgar"}
    gate.update(over)
    return gate


def _review_juez_caido():
    """Review de validate_final_clip con el juez caído (503): las
    capas deterministas medidas y OK, sin clasificación."""
    review = _review_aprobado()
    review.update({
        "decision": "pendiente_revision", "pasa": False,
        "hard_pasa": True, "scores": {}, "clasificacion": None,
        "juez_disponible": False, "juez_transitorio": True,
        "juez_error": "Gemini no responde: Gemini HTTP 503: "
                      "overloaded",
        "motivo": "Gemini no responde: Gemini HTTP 503: overloaded",
        "gemini": {"decision": "pendiente_revision"}})
    return review


class TestJuezPendiente(unittest.TestCase):
    """Carril prioritario para «juez pendiente» (2026-12-08):
    se re-juzgan primero cuando Gemini vuelve, respetando el
    cooldown de 24 h, y se conserva la primera marca."""

    def test_juez_pendiente_ordena_primero(self):
        from clipagent.revalidate_pending import _candidate_key
        aprobado = _clip_listo(1, score=90, origin="vod")
        juez = _clip_listo(2, score=50, origin="vod", viral={
            "quality_gate": _gate_juez_pendiente()})
        viejo = _clip_listo(3, score=80, origin="vod", viral={
            "quality_gate": {"decision": "pendiente_revision",
                             "pasa": False,
                             "motivo": "sin Gemini"}})
        self.assertLess(_candidate_key(juez), _candidate_key(aprobado))
        self.assertLess(_candidate_key(viejo), _candidate_key(aprobado))

    def test_juez_pendiente_respeta_cooldown_24h(self):
        juez = _clip_listo(1, score=60, origin="vod", viral={
            "quality_gate": _gate_juez_pendiente()})
        events = {1: [{"step": "revalidado_gate_v2",
                       "at": 1795500000000 - 3600 * 1000}]}
        bridge = FakeBridge([juez], events=events)
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(bridge, cfg={}, limit=10, workdir=tmp,
                          now_ms=1795500000000)
        # Primero entre los elegibles, no a la fuerza: con intento
        # hace < 24 h se salta como cualquier otro candidato.
        self.assertEqual(summary["saltados"], 1)
        self.assertEqual(summary["revisados"], 0)

    def test_juez_pendiente_conserva_desde(self):
        old_desde = 1795000000000
        clip = _clip_listo(1, score=60, origin="vod", viral={
            "seo_scores": {p: 90 for p in PLATFORMS},
            "quality_gate": _gate_juez_pendiente(
                juez_pendiente_desde=old_desde)})
        bridge = FakeBridge([clip])
        with tempfile.TemporaryDirectory() as tmp:
            summary = run(
                bridge, cfg={}, limit=10, workdir=tmp,
                now_ms=1795500000000,
                validate_fn=lambda *a, **k: _review_juez_caido(),
                transcribe_fn=lambda *a, **k: None)
        self.assertEqual(summary["veredictos"], 1)
        self.assertEqual(len(bridge.patched), 1)
        gate = bridge.patched[0][1]["viral"]["quality_gate"]
        self.assertTrue(gate["juez_pendiente"])
        self.assertEqual(gate["juez_pendiente_desde"], old_desde)


if __name__ == "__main__":
    unittest.main()
