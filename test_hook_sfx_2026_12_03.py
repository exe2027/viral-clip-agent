#!/usr/bin/env python3
"""Hook audiovisual + SFX whoosh/pop en huecos (2026-12-03).

Hook (precise_cut.refine_cut): el clip parte en la frase/reacción
fuerte que plantea el momento (payoff resultante 3-15 s), no
siempre en pico-20; sin transcripción/frase válida, silencio
cercano o pico-20. payoff_offset_s siempre en el dict.

SFX (sfx_mix.decide_sfx): whoosh/pop (ding como pop, no hay
pop.wav) solo en huecos sin voz según la transcripción y solo si
queda presupuesto tras el par del payoff; tope 2 y guardas
(gritos, hook 0-3 s, últimos 2 s) intactas. workers.apply_sfx
pasa el payoff real recibido, nunca fuerza 20.
"""
import os
import sys
import tempfile
import unittest
import wave
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.precise_cut import refine_cut  # noqa: E402
from clipagent.sfx_mix import EFFECTS, decide_sfx, sfx_path  # noqa: E402


def _w(word, start, end):
    return {"word": word, "start": start, "end": end}


def _seg(start, end, text, words=None):
    return {"start": start, "end": end, "text": text,
            "words": words or []}


def _transcript_hook():
    """Pico en 40: frase plana en 24, frase fuerte en 32."""
    return {"segments": [
        _seg(24, 28, "estamos conduciendo por la ciudad tranquilos",
             [_w("estamos", 24, 24.5), _w("conduciendo", 24.6, 25.2),
              _w("por", 25.3, 25.5), _w("la", 25.6, 25.8),
              _w("ciudad", 25.9, 26.4)]),
        _seg(32, 36, "¡Mira eso, no puede ser!",
             [_w("¡Mira", 32, 32.4), _w("eso,", 32.5, 32.9),
              _w("no", 33, 33.2), _w("puede", 33.3, 33.7),
              _w("ser!", 33.8, 34.2)]),
        _seg(39, 44, "y entonces choca el coche",
             [_w("y", 39, 39.2), _w("entonces", 39.3, 39.9),
              _w("choca", 40, 40.5), _w("el", 40.6, 40.8),
              _w("coche", 40.9, 41.4)]),
    ]}


class TestHookPreciseCut(unittest.TestCase):
    def test_hook_elige_frase_fuerte(self):
        cut = refine_cut(80, 40, transcript=_transcript_hook())
        self.assertEqual(cut["start"], 32.0)
        self.assertEqual(cut["payoff_offset_s"], 8.0)
        self.assertTrue(3.0 <= cut["payoff_offset_s"] <= 15.0)
        self.assertTrue(cut["method"].startswith("hook+"),
                        cut["method"])
        self.assertIn("hook audiovisual", cut["reason"])
        self.assertIsNotNone(cut["hook"])
        self.assertIn("Mira", cut["hook"]["text"])
        # Fin variable intacto dentro de [pico-20, pico+40], tope 60.
        self.assertGreaterEqual(cut["start"], 20.0)
        self.assertLessEqual(cut["end"], 80.0)
        self.assertLessEqual(cut["duration"], 60.0)

    def test_intensidad_manda_sobre_cercania(self):
        # Fuerte a 14 s del pico vs pregunta débil a 4 s: gana la
        # fuerte (intensidad + cercanía, la intensidad manda).
        tr = {"segments": [
            _seg(26, 29, "¡Mira eso!",
                 [_w("¡Mira", 26, 26.4), _w("eso!", 26.5, 27.0)]),
            _seg(36, 38, "¿vienes?",
                 [_w("¿vienes?", 36, 36.6)]),
            _seg(39, 44, "choca el coche ahora",
                 [_w("choca", 39, 39.5), _w("el", 39.6, 39.8),
                  _w("coche", 40, 40.5)]),
        ]}
        cut = refine_cut(80, 40, transcript=tr)
        self.assertEqual(cut["start"], 26.0)
        self.assertEqual(cut["payoff_offset_s"], 14.0)

    def test_sin_transcripcion_fallback_pico_menos_20(self):
        cut = refine_cut(80, 40, transcript=None)
        self.assertEqual(cut["start"], 20.0)
        self.assertEqual(cut["payoff_offset_s"], 20.0)
        self.assertIsNone(cut["hook"])
        self.assertIn("sin frase fuerte válida", cut["reason"])

    def test_frase_plana_no_es_hook(self):
        tr = {"segments": [
            _seg(26, 30, "seguimos por la carretera de siempre",
                 [_w("seguimos", 26, 26.5), _w("por", 26.6, 26.8),
                  _w("la", 26.9, 27.1), _w("carretera", 27.2, 27.8)]),
            _seg(39, 44, "y choca el coche",
                 [_w("y", 39, 39.2), _w("choca", 40, 40.5),
                  _w("el", 40.6, 40.8), _w("coche", 40.9, 41.4)]),
        ]}
        cut = refine_cut(80, 40, transcript=tr)
        self.assertEqual(cut["start"], 20.0)
        self.assertEqual(cut["payoff_offset_s"], 20.0)
        self.assertIsNone(cut["hook"])

    def test_silencio_cercano_sin_transcripcion(self):
        cut = refine_cut(80, 40, transcript=None,
                         silences=[(19.0, 21.5), (50.0, 52.0)])
        self.assertEqual(cut["start"], 21.5)
        self.assertEqual(cut["payoff_offset_s"], 18.5)
        self.assertIn("silencio cercano", cut["reason"])

    def test_payoff_offset_y_tope_con_hype_largo(self):
        cut = refine_cut(120, 40, transcript=_transcript_hook(),
                         hype_end_rel=140)
        self.assertEqual(cut["payoff_offset_s"],
                         round(40 - cut["start"], 2))
        self.assertLessEqual(cut["end"], 80.0)  # pico+40
        self.assertLessEqual(cut["duration"], 60.0)


def _make_wav(path, levels_dbfs, sr=16000):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        for db in levels_dbfs:
            amp = 10 ** (db / 20.0)
            t = np.arange(sr) / sr
            seg = (amp * np.sin(2 * np.pi * 440 * t)
                   * 32767).astype(np.int16)
            w.writeframes(seg.tobytes())


def _voice_tr(spans):
    return {"segments": [
        {"start": a, "end": b, "text": "x",
         "words": [{"word": "x", "start": a, "end": b}]}
        for a, b in spans]}


class TestSfxWhooshPop(unittest.TestCase):
    def test_whoosh_y_pop_en_huecos_sin_voz(self):
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "flat.wav")
            _make_wav(wav, [-18.0] * 48)
            events = decide_sfx(
                wav, payoff_s=20.0,
                transcript=_voice_tr([(4, 10), (16, 22), (30, 36)]))
            self.assertEqual([e["effect"] for e in events],
                             ["whoosh", "pop"])
            self.assertLessEqual(len(events), 2)
            whoosh, pop = events
            # Whoosh: golpe audible 15,5-16,0, justo antes de que
            # retome la voz en 16; sin palabras en la ventana.
            self.assertEqual(whoosh["start"], 14.0)
            self.assertIn("hueco sin voz", whoosh["reason"])
            # Pop (ding) tras la frase que acaba en 22.
            self.assertEqual(pop["start"], 22.0)
            self.assertIn("ding", pop["reason"])
            if not os.path.isfile(os.path.join(
                    os.path.dirname(sfx_path("whoosh")), "pop.wav")):
                self.assertEqual(EFFECTS["pop"]["file"], "ding.wav")
            self.assertTrue(os.path.isfile(sfx_path("pop")))

    def test_sin_transcripcion_no_suma(self):
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "flat.wav")
            _make_wav(wav, [-18.0] * 48)
            self.assertEqual(decide_sfx(wav, payoff_s=20.0), [])
            self.assertEqual(
                decide_sfx(wav, payoff_s=20.0,
                           transcript={"segments": []}), [])

    def test_sobre_voz_no_suma(self):
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "flat.wav")
            _make_wav(wav, [-18.0] * 48)
            events = decide_sfx(wav, payoff_s=20.0,
                                transcript=_voice_tr([(0, 48)]))
            self.assertEqual(events, [])

    def test_hook_y_cola_no_suma(self):
        # Huecos solo en el hook (0-6, voz desde 6) y en la cola
        # (voz hasta 46,5 de 48): guardas 0-3 s y últimos 2 s.
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "flat.wav")
            _make_wav(wav, [-18.0] * 48)
            events = decide_sfx(wav, payoff_s=20.0,
                                transcript=_voice_tr([(6, 46.5)]))
            self.assertEqual(events, [])

    def test_grito_bloquea_el_whoosh(self):
        # Grito del streamer en s=15 (salto sobre la mediana,
        # dentro del segmento 14-46,5): el whoosh cuyo golpe audible
        # sería 15,0-15,5 no se pone; el pop en el hueco sí.
        levels = [-30.0] * 48
        levels[15] = -8.0
        tr = {"segments": [
            {"start": 4, "end": 10, "text": "x",
             "words": [{"word": "x", "start": 4, "end": 10}]},
            {"start": 14, "end": 46.5, "text": "x",
             "words": [{"word": "x", "start": 15.5, "end": 46.5}]},
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "grito.wav")
            _make_wav(wav, levels)
            events = decide_sfx(wav, payoff_s=30.0, transcript=tr)
            self.assertNotIn("whoosh",
                             [e["effect"] for e in events])
            self.assertIn("pop", [e["effect"] for e in events])

    def test_par_payoff_manda_y_tope_2(self):
        # Boom+riser ocupan el presupuesto: whoosh/pop fuera
        # aunque haya huecos sin voz.
        levels = [-15.0] * 20 + [-40.0] + [-15.0] * 27
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "dip.wav")
            _make_wav(wav, levels)
            events = decide_sfx(
                wav, payoff_s=20.0,
                transcript=_voice_tr([(4, 10), (16, 19), (24, 30)]))
            self.assertEqual([e["effect"] for e in events],
                             ["vine_boom", "riser"])

    def test_presupuesto_1_solo_whoosh(self):
        with tempfile.TemporaryDirectory() as tmp:
            wav = os.path.join(tmp, "flat.wav")
            _make_wav(wav, [-18.0] * 48)
            events = decide_sfx(
                wav, payoff_s=20.0, max_sfx=1,
                transcript=_voice_tr([(4, 10), (16, 22), (30, 36)]))
            self.assertEqual([e["effect"] for e in events],
                             ["whoosh"])


class TestApplySfxPayoffReal(unittest.TestCase):
    def test_apply_sfx_pasa_payoff_recibido_no_20(self):
        from clipagent.workers import apply_sfx
        with tempfile.TemporaryDirectory() as tmp:
            video = os.path.join(tmp, "clip.mp4")
            with open(video, "wb") as f:
                f.write(b"fake")
            with mock.patch("clipagent.sfx_mix.decide_sfx",
                            return_value=[]) as decide, \
                    mock.patch("clipagent.sfx_mix.mix_sfx",
                               return_value=(video, {"events": []})):
                _out, info = apply_sfx(video, payoff_s=7.5, cfg={})
            self.assertEqual(decide.call_args.kwargs["payoff_s"],
                             7.5)
            self.assertEqual(info["payoff_s"], 7.5)

    def test_extra_whoosh_no_duplica_relleno(self):
        from clipagent.workers import apply_sfx
        decided = [
            {"effect": "whoosh", "start": 14.0, "duration": 2.0,
             "reason": "hueco"},
            {"effect": "pop", "start": 22.0, "duration": 1.0,
             "reason": "hueco"}]
        extra = [{"effect": "whoosh", "start": 5.0,
                  "duration": 2.0, "reason": "punch-in"}]
        with tempfile.TemporaryDirectory() as tmp:
            video = os.path.join(tmp, "clip.mp4")
            with open(video, "wb") as f:
                f.write(b"fake")
            with mock.patch("clipagent.sfx_mix.decide_sfx",
                            return_value=list(decided)), \
                    mock.patch("clipagent.sfx_mix.mix_sfx",
                               return_value=(video, {"events": []})
                               ) as mix:
                apply_sfx(video, payoff_s=7.5, cfg={},
                          extra_events=extra)
            mixed = mix.call_args.args[1]
            self.assertEqual([e["effect"] for e in mixed],
                             ["pop", "whoosh"])
            self.assertEqual(mixed[1]["start"], 5.0)


if __name__ == "__main__":
    unittest.main()
