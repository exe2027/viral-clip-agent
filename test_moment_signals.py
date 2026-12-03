#!/usr/bin/env python3
"""Señales de momento + corte por frases + audio primero.

Ideas reimplementadas con código propio (2026-12-02): salto de
volumen, voz levantada 2-4 kHz, flujo óptico/cortes de escena,
snap a límites de frase y subtítulos de YouTube antes de
transcribir. Sin copiar código ajeno (AGPL vs MIT).
"""
import json
import math
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np  # noqa: E402

from clipagent.clip_window import snap_to_sentence_boundaries  # noqa: E402
from clipagent.detect import score_clip  # noqa: E402
from clipagent.moment_signals import (  # noqa: E402
    analyze_audio_samples,
    audio_excitement_from_rms,
    combine_moment_signals,
    motion_from_frames,
)
from clipagent.youtube_cut import (  # noqa: E402
    fetch_youtube_captions,
    parse_captions_json3,
    parse_captions_vtt,
    run_youtube_clips,
)

SR = 16000


def _sine(freq, amp, seconds):
    t = np.arange(int(SR * seconds)) / SR
    return (amp * np.sin(2 * math.pi * freq * t)).astype(np.float64)


class TestAudioMoment(unittest.TestCase):
    def test_grito_puntua_mas_que_audio_plano(self):
        flat = analyze_audio_samples(_sine(200, 0.1, 10), SR)
        shout = np.concatenate([
            _sine(200, 0.01, 7),      # silencio relativo
            _sine(3000, 0.6, 3),      # grito en banda de voz
        ])
        loud = analyze_audio_samples(shout, SR)
        self.assertTrue(flat["available"])
        self.assertTrue(loud["available"])
        self.assertGreater(loud["score"], flat["score"] + 2)
        self.assertGreater(
            loud["excitement"]["loudness_jump_db"], 8)
        self.assertGreaterEqual(
            loud["excitement"]["quiet_to_loud"], 1)
        self.assertGreater(
            loud["voice"]["voice_ratio_max"],
            flat["voice"]["voice_ratio_max"])

    def test_rms_sin_datos_no_inventa(self):
        out = audio_excitement_from_rms([(0, -30.0)])
        self.assertFalse(out["available"])
        self.assertIsNone(out["score"])


class TestMotionMoment(unittest.TestCase):
    def test_movimiento_y_cortes_puntuan_mas_que_estatico(self):
        static = [np.full((90, 160), 80, dtype=np.uint8)
                  for _ in range(10)]
        moving = []
        for i in range(10):
            frame = np.full((90, 160), 20, dtype=np.uint8)
            x = 5 + i * 12
            frame[20:60, x:x + 30] = 230
            moving.append(frame)
        moving[5] = np.full((90, 160), 200, dtype=np.uint8)  # corte
        still = motion_from_frames(static)
        action = motion_from_frames(moving)
        self.assertTrue(still["available"])
        self.assertTrue(action["available"])
        self.assertGreater(action["score"], still["score"] + 2)
        self.assertGreaterEqual(action["scene_cuts"], 1)

    def test_sin_cv2_no_rompe(self):
        # En este entorno puede no haber cv2: el respaldo por
        # diferencia de fotogramas debe responder igual.
        frames = [np.zeros((90, 160), dtype=np.uint8),
                  np.full((90, 160), 120, dtype=np.uint8)]
        out = motion_from_frames(frames)
        self.assertTrue(out["available"])
        self.assertIn(out["method"],
                      ("farneback", "frame_diff",
                       "optical_flow_injected"))

    def test_flow_inyectado(self):
        frames = [np.zeros((10, 10), dtype=np.uint8) for _ in range(4)]
        out = motion_from_frames(frames, flow_fn=lambda a, b: 2.0)
        self.assertEqual(out["method"], "optical_flow_injected")
        self.assertGreater(out["score"], 5)


class TestScoreBlend(unittest.TestCase):
    def test_momento_sube_audio_acotado_sin_tocar_chat(self):
        detail = {"msgs": 100, "risas": 20, "hype": 20, "users": 90}
        audio = {"std_db": 10.0, "steady_frac": 0.2, "words": 60}
        base = score_clip(detail, 5.0, audio=audio)
        moment = combine_moment_signals(
            {"available": True, "score": 10.0, "reason": "grito"},
            {"available": True, "score": 10.0, "reason": "acción"})
        boosted = score_clip(detail, 5.0, audio=audio,
                             moment_signals=moment)
        self.assertGreater(boosted["total"], base["total"])
        self.assertEqual(boosted["components"]["chat"],
                         base["components"]["chat"])
        self.assertLessEqual(
            boosted["components"]["audio"]["value"],
            base["components"]["audio"]["value"] + 2.0)

    def test_sin_momento_resultado_identico(self):
        detail = {"msgs": 100, "risas": 20, "hype": 20, "users": 90}
        audio = {"std_db": 10.0, "steady_frac": 0.2, "words": 60}
        self.assertEqual(
            score_clip(detail, 5.0, audio=audio)["total"],
            score_clip(detail, 5.0, audio=audio,
                       moment_signals={"available": False,
                                       "score": None,
                                       "reason": "sin cv2"})["total"])


TRANSCRIPT = {"segments": [
    {"start": 17.0, "end": 21.0, "text": "antes de esto.",
     "words": [{"word": "antes", "start": 17.0, "end": 17.5},
               {"word": "esto.", "start": 20.0, "end": 21.0}]},
    {"start": 22.0, "end": 58.0, "text": "qué locura es esta",
     "words": [{"word": "qué", "start": 22.0, "end": 22.5},
               {"word": "esta", "start": 57.0, "end": 58.0}]},
]}


class TestSentenceSnap(unittest.TestCase):
    def test_snap_dentro_de_tolerancia(self):
        out = snap_to_sentence_boundaries(
            21.5, 56.0, 40.0, transcript=TRANSCRIPT)
        self.assertTrue(out["snapped_start"])
        self.assertEqual(out["start"], 22.0)
        self.assertTrue(out["snapped_end"])
        self.assertEqual(out["end"], 58.0)

    def test_sin_limite_cercano_no_mueve(self):
        out = snap_to_sentence_boundaries(
            30.0, 45.0, 40.0, transcript=TRANSCRIPT)
        self.assertFalse(out["snapped_start"])
        self.assertFalse(out["snapped_end"])
        self.assertEqual((out["start"], out["end"]), (30.0, 45.0))

    def test_ventana_y_tope_60_mandan(self):
        out = snap_to_sentence_boundaries(
            0.0, 120.0, 40.0, transcript=TRANSCRIPT)
        self.assertGreaterEqual(out["start"], 20.0)   # pico-20
        self.assertLessEqual(out["end"], 80.0)        # pico+40
        self.assertLessEqual(out["duration"], 60.0)

    def test_sin_transcripcion_no_inventa(self):
        out = snap_to_sentence_boundaries(20.0, 60.0, 40.0)
        self.assertEqual((out["start"], out["end"]), (20.0, 60.0))
        self.assertFalse(out["snapped_start"])


class TestCaptionsFirst(unittest.TestCase):
    def test_parse_json3_y_vtt(self):
        json3 = json.dumps({"events": [
            {"tStartMs": 1000, "dDurationMs": 2000,
             "segs": [{"utf8": "qué "}, {"utf8": "locura"}]},
            {"tStartMs": 4000, "dDurationMs": 1000,
             "segs": [{"utf8": "\n"}]},
        ]})
        parsed = parse_captions_json3(json3)
        self.assertEqual(len(parsed["segments"]), 1)
        self.assertEqual(parsed["segments"][0]["text"], "qué locura")
        vtt = ("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n"
               "qué locura\n")
        parsed_vtt = parse_captions_vtt(vtt)
        self.assertEqual(parsed_vtt["segments"][0]["start"], 1.0)

    def test_fetch_solo_subtitulos_sin_video(self):
        seen = {}

        def runner(cmd):
            seen["cmd"] = cmd
            template = cmd[cmd.index("-o") + 1]
            path = template.replace("%(ext)s", "es.json3")
            with open(path, "w", encoding="utf-8") as f:
                f.write(json.dumps({"events": [
                    {"tStartMs": 0, "dDurationMs": 2000,
                     "segs": [{"utf8": "hola"}]}]}))

            class Proc:
                returncode = 0
                stdout = ""
                stderr = ""
            return Proc()

        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp, mock.patch(
                "clipagent.youtube_cut._ytdlp_cmd",
                return_value=["yt-dlp"]):
            out = fetch_youtube_captions(
                "https://www.youtube.com/watch?v=abc", tmp,
                lang="es", runner=runner)
        self.assertIsNotNone(out)
        self.assertIn("--skip-download", seen["cmd"])
        self.assertIn("--write-auto-subs", seen["cmd"])
        self.assertNotIn("bestaudio", " ".join(seen["cmd"]))

    def test_run_usa_subtitulos_y_solo_baja_el_segmento(self):
        calls = {"transcribe": [], "segments": []}

        def meta(url):
            return {"id": "vid123", "duration": 50,
                    "title": "GTA VI locura", "channel": "rubius",
                    "description": "", "heatmap": [], "views": 0,
                    "likes": 0, "categories": ["Gaming"],
                    "category": "Gaming", "has_captions": True,
                    "caption_langs": ["es"]}

        def captions(url, out_dir, lang="es", runner=None):
            return {"segments": [
                {"start": 0, "end": 50,
                 "text": "jaja qué locura wow increíble",
                 "words": []}]}

        def audio(url, out_wav, runner=None, **kw):
            with open(out_wav, "wb") as f:
                f.write(b"fake-wav")
            return out_wav

        def transcribe(path):
            calls["transcribe"].append(path)
            return {"segments": [
                {"start": 0, "end": 10, "text": "qué locura",
                 "words": [{"word": "qué", "start": 0, "end": 1}]}]}

        def rms(path):
            return [(s, -15.0 if s < 5 else -30.0)
                    for s in range(30)]

        def segment(url, start, end, out):
            calls["segments"].append((start, end))
            with open(out, "wb") as f:
                f.write(b"fake-mp4")
            return out

        def render(seg, clip, dur, cfg, layout_mode="auto"):
            with open(clip, "wb") as f:
                f.write(b"fake-mp4")
            return {"mode": "rubius", "segments": []}

        def titles(**kw):
            return {
                "viral": {"best_title": "Rubius en GTA 6: qué locura",
                          "viral_multiple": 3.0},
                "title_es": "Rubius en GTA 6: qué locura",
                "title_en": "Rubius in GTA 6: insane",
                "desc_es": "", "desc_en": "",
                "seo_scores": {},
                "moment_card": {"game": "GTA VI", "title": "locura"},
            }

        with tempfile.TemporaryDirectory() as tmp:
            manifest = run_youtube_clips(
                "https://www.youtube.com/watch?v=vid123", tmp,
                top_n=1, lang="es", single_url=True,
                metadata_fn=meta, captions_fn=captions,
                audio_fn=audio, transcribe_fn=transcribe,
                rms_fn=rms, segment_fn=segment, render_fn=render,
                validate_fn=lambda *a, **k: {"decision": "aprobado"},
                layout_fn=lambda *a, **k: {
                    "vod_id": "vid123", "facecam_box": None,
                    "method": None, "hits": 0, "samples": 0},
                titles_fn=titles)
        self.assertTrue(manifest["captions_first"])
        self.assertEqual(len(manifest["clips"]), 1)
        # Whisper solo para el segmento elegido, no para puntuar.
        self.assertEqual(len(calls["transcribe"]), 1)
        self.assertIn("seg_01", calls["transcribe"][0])
        # Solo se descarga la sección elegida, nunca el vídeo entero.
        self.assertEqual(calls["segments"], [(0, 50)])


if __name__ == "__main__":
    unittest.main()
