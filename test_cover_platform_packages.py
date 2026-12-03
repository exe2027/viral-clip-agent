#!/usr/bin/env python3
"""Portada del payoff + platform_packages (2026-12-03).

La auditoría encontró piezas generadas que se perdían antes de
publicar: la portada nunca se subía y los hashtags/tags por
plataforma no llegaban al caption publicado. Este frente:

- thumbnails.generate_cover: frame del payoff real + texto de
  miniatura si valida; texto inválido -> portada sin texto;
  fallo -> None (best-effort, sin Gemini).
- panel_bridge.upload_cover: PUT /api/clips/:id/cover?payoff_ms=
  con image/jpeg (contrato con el Worker).
- vod_fallback.burn_and_enqueue y live_cutter._enqueue_panel:
  viral.platform_packages (caption/hashtags/tags/title/
  thumbnail_text por plataforma) en el payload, portada subida
  tras create_clip+upload_video sin tumbar el encolado, y SFX
  con el payoff real (peak-start) en vez de 20.0 fijo.

Sin red ni ffmpeg real: todo mockeado.
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.panel_bridge import (  # noqa: E402
    PanelBridge,
    normalize_platform_packages,
    upload_cover_best_effort,
)
from clipagent.thumbnails import generate_cover  # noqa: E402
from clipagent.vod_fallback import _clip_payoff_s, burn_and_enqueue  # noqa: E402

PLATFORMS_PKG = {
    "youtube_shorts": {
        "platform": "YouTube Shorts", "title": "GTA 6: cromos",
        "caption": "GTA 6: cromos\n\nDesc\n\n#GTA6 #Shorts",
        "hashtags": ["#GTA6", "#Shorts"], "tags": ["gta 6", "rubius"],
        "thumbnail": "vertical", "thumbnail_text": "CARTAS LEGENDARIAS",
        "subtitles": "quemados", "publish_mode": "api"},
    "tiktok": {
        "platform": "TikTok", "title": None,
        "caption": "GTA 6: cromos #GTA6", "hashtags": ["#GTA6"],
        "tags": [], "thumbnail_text": None},
    "instagram_reels": {
        "platform": "Instagram", "title": None,
        "caption": "Desc\n\n#GTA6", "hashtags": ["#GTA6"],
        "tags": [], "thumbnail_text": "CARTAS LEGENDARIAS"},
    "facebook_reels": {
        "platform": "Facebook", "title": "GTA 6: cromos",
        "caption": "GTA 6: cromos\n\nDesc\n\n#GTA6",
        "hashtags": ["#GTA6"], "tags": [], "thumbnail_text": None},
    "otra_plataforma": {"caption": "no viaja"},
}

EXPECTED_PACKAGES = {
    "youtube_shorts": {
        "caption": "GTA 6: cromos\n\nDesc\n\n#GTA6 #Shorts",
        "title": "GTA 6: cromos",
        "thumbnail_text": "CARTAS LEGENDARIAS",
        "hashtags": ["#GTA6", "#Shorts"], "tags": ["gta 6", "rubius"]},
    "tiktok": {"caption": "GTA 6: cromos #GTA6",
               "hashtags": ["#GTA6"]},
    "instagram_reels": {"caption": "Desc\n\n#GTA6",
                        "thumbnail_text": "CARTAS LEGENDARIAS",
                        "hashtags": ["#GTA6"]},
    "facebook_reels": {"caption": "GTA 6: cromos\n\nDesc\n\n#GTA6",
                       "title": "GTA 6: cromos",
                       "hashtags": ["#GTA6"]},
}


class TestGenerateCover(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clip = os.path.join(self.tmp.name, "clip.mp4")
        with open(self.clip, "wb") as f:
            f.write(b"fake-mp4")
        self.out = os.path.join(self.tmp.name, "cover.jpg")

    def _mock_frames(self, source_ts=27.5):
        def fake_extract(clip_path, payoff_ts_clip=None, out_dir=None):
            os.makedirs(out_dir, exist_ok=True)
            path = os.path.join(out_dir, "thumb_02_payoff.jpg")
            with open(path, "wb") as f:
                f.write(b"frame")
            return [{"path": path, "ts_clip": source_ts,
                     "role": "payoff", "has_text": False}]

        def fake_cover(frames, out_path=None):
            with open(out_path, "wb") as f:
                f.write(b"base-cover")
            return {"path": str(out_path),
                    "source_ts_clip": source_ts,
                    "source_role": "payoff", "note": ""}

        extract = mock.patch(
            "clipagent.thumbnails.extract_thumbnail_frames",
            side_effect=fake_extract)
        cover = mock.patch("clipagent.thumbnails.instagram_cover",
                           side_effect=fake_cover)
        self.addCleanup(extract.stop)
        self.addCleanup(cover.stop)
        return extract.start(), cover.start()

    def test_portada_con_texto_del_payoff(self):
        extract, _cover = self._mock_frames()

        def fake_text(frame_path, text, out_path=None):
            with open(out_path, "wb") as f:
                f.write(b"cover-con-texto")
            return {"path": str(out_path), "text": text}

        with mock.patch("clipagent.thumbnails.thumbnail_with_text",
                        side_effect=fake_text) as with_text:
            got = generate_cover(self.clip, "CARTAS LEGENDARIAS",
                                 27.5, out_path=self.out)
        self.assertEqual(got, {"path": self.out, "payoff_ms": 27500,
                               "source_ts_clip": 27.5})
        # El frame sale del payoff real, no de un % del clip.
        self.assertEqual(extract.call_args.kwargs["payoff_ts_clip"],
                         27.5)
        self.assertEqual(with_text.call_args.args[1],
                         "CARTAS LEGENDARIAS")
        with open(self.out, "rb") as f:
            self.assertEqual(f.read(), b"cover-con-texto")

    def test_texto_invalido_portada_sin_texto(self):
        self._mock_frames()
        with mock.patch(
                "clipagent.thumbnails.thumbnail_with_text",
                side_effect=ValueError("texto no válido")):
            got = generate_cover(self.clip, "¡QUÉ LOCURA!", 27.5,
                                 out_path=self.out)
        self.assertIsNotNone(got)
        self.assertEqual(got["payoff_ms"], 27500)
        with open(self.out, "rb") as f:
            self.assertEqual(f.read(), b"base-cover")

    def test_sin_texto_no_quema_nada(self):
        self._mock_frames()
        with mock.patch(
                "clipagent.thumbnails.thumbnail_with_text") as m:
            got = generate_cover(self.clip, "", 27.5,
                                 out_path=self.out)
        m.assert_not_called()
        self.assertEqual(got["path"], self.out)

    def test_fallo_de_ffmpeg_devuelve_none(self):
        with mock.patch(
                "clipagent.thumbnails.extract_thumbnail_frames",
                side_effect=RuntimeError("ffmpeg no pudo")):
            self.assertIsNone(generate_cover(
                self.clip, "CARTAS LEGENDARIAS", 27.5,
                out_path=self.out))


class TestUploadCover(unittest.TestCase):
    def _bridge(self):
        bridge = PanelBridge(base_url="http://127.0.0.1:9",
                             tenant="sebastian", token="sesion-test")
        bridge._request = mock.Mock(return_value={"ok": True})
        return bridge

    def test_put_cover_con_payoff_ms_y_jpeg(self):
        bridge = self._bridge()
        with tempfile.NamedTemporaryFile(suffix=".jpg") as f:
            f.write(b"\xff\xd8jpeg")
            f.flush()
            res = bridge.upload_cover(101, f.name, payoff_ms=27500)
        self.assertEqual(res, {"ok": True})
        args, kwargs = bridge._request.call_args
        self.assertEqual(args, ("PUT", "/api/clips/101/cover"
                                       "?payoff_ms=27500"))
        self.assertEqual(kwargs["raw"], b"\xff\xd8jpeg")
        self.assertEqual(kwargs["content_type"], "image/jpeg")

    def test_sin_payoff_ms_sin_query(self):
        bridge = self._bridge()
        with tempfile.NamedTemporaryFile(suffix=".jpg") as f:
            f.write(b"\xff\xd8jpeg")
            f.flush()
            bridge.upload_cover(7, f.name)
        args, _kwargs = bridge._request.call_args
        self.assertEqual(args, ("PUT", "/api/clips/7/cover"))

    def test_best_effort_sin_upload_cover_no_genera(self):
        class BridgeViejo:
            pass

        with mock.patch("clipagent.thumbnails.generate_cover") as gen:
            self.assertFalse(upload_cover_best_effort(
                BridgeViejo(), 1, "clip.mp4", "TEXTO", 20.0))
        gen.assert_not_called()

    def test_best_effort_fallo_no_levanta(self):
        class Bridge:
            def upload_cover(self, *a, **k):
                raise RuntimeError("panel caído")

        with mock.patch(
                "clipagent.thumbnails.generate_cover",
                return_value={"path": "cover.jpg",
                              "payoff_ms": 20000,
                              "source_ts_clip": 20.0}):
            self.assertFalse(upload_cover_best_effort(
                Bridge(), 1, "clip.mp4", "TEXTO", 20.0))


class TestNormalizePlatformPackages(unittest.TestCase):
    def test_solo_campos_que_viajan(self):
        self.assertEqual(normalize_platform_packages(PLATFORMS_PKG),
                         EXPECTED_PACKAGES)

    def test_idempotente_y_vacio(self):
        self.assertEqual(
            normalize_platform_packages(EXPECTED_PACKAGES),
            EXPECTED_PACKAGES)
        self.assertEqual(normalize_platform_packages(None), {})
        self.assertEqual(normalize_platform_packages({}), {})
        self.assertEqual(normalize_platform_packages(
            {"tiktok": {"caption": "  ", "hashtags": []}}), {})


class TestClipPayoffS(unittest.TestCase):
    def test_peak_menos_start(self):
        self.assertEqual(_clip_payoff_s(
            {"peak": 3227.5, "start": 3200, "duration": 48}), 27.5)

    def test_moment_card_si_no_hay_peak(self):
        self.assertEqual(_clip_payoff_s(
            {"duration": 48,
             "moment_card": {"payoff_ts_clip": 13.0}}), 13.0)

    def test_fuera_de_duracion_cae_a_20(self):
        self.assertEqual(_clip_payoff_s(
            {"peak": 3300, "start": 3200, "duration": 48}), 20.0)
        self.assertEqual(_clip_payoff_s({}), 20.0)


def _seo(score):
    return {p: {"score": score, "status": "ok"}
            for p in ("youtube_shorts", "tiktok",
                      "instagram_reels", "facebook_reels")}


class _VodBridge:
    def __init__(self, cover_fails=False):
        self.created = []
        self.uploaded = []
        self.covers = []
        self.cover_fails = cover_fails

    def create_clip(self, payload):
        self.created.append(payload)
        return {"id": 101}

    def upload_video(self, clip_id, video_path):
        self.uploaded.append((clip_id, video_path))
        return {"ok": True}

    def upload_cover(self, clip_id, cover_path, payoff_ms=None):
        if self.cover_fails:
            raise RuntimeError("panel caído")
        self.covers.append((clip_id, cover_path, payoff_ms))
        return {"ok": True}

    def update_clip(self, clip_id, fields):
        return {"ok": True}

    def preview_seen(self, clip_id):
        return {"ok": True}


class TestVodPayloadCover(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        os.makedirs(os.path.join(self.tmp.name, "clips"))
        self.video = os.path.join(self.tmp.name, "clips",
                                  "clip_01.mp4")
        with open(self.video, "wb") as f:
            f.write(b"fake-mp4")

    def _run(self, bridge):
        clip = {
            "n": 1, "file": "clips/clip_01.mp4", "peak": 3227.5,
            "start": 3200, "duration": 48,
            "viral": {"best_title": "GTA 6: cromos",
                      "game": "GTA VI", "description": "Desc",
                      "tags": ["gta 6"],
                      "thumbnail_text": "CARTAS LEGENDARIAS",
                      "platforms": PLATFORMS_PKG},
            "viral_score": {"total": 53.8, "chat_multiple": 1.9},
            "seo_scores": _seo(94),
            "moment_card": {"game": "GTA VI"},
        }
        verdict = {"decision": "aprobado", "pasa": True,
                   "needs_rerender": False, "hard_gate_fallos": [],
                   "contenido_principal": "gameplay",
                   "gameplay_verificado": True}
        with mock.patch(
                "clipagent.workers.subtitle_clip",
                return_value={"no_speech": False,
                              "srt": self.video + ".srt",
                              "transcript": None}), \
                mock.patch("clipagent.workers.apply_sfx",
                           return_value=(self.video, {})) as sfx, \
                mock.patch(
                    "clipagent.final_review.validate_final_clip",
                    return_value=verdict), \
                mock.patch(
                    "clipagent.thumbnails.generate_cover",
                    return_value={"path": "cover.jpg",
                                  "payoff_ms": 27500,
                                  "source_ts_clip": 27.5}) as gen:
            panel_id, why = burn_and_enqueue(
                bridge, "rubius", "2932415021", self.tmp.name, clip)
        return panel_id, why, sfx, gen

    def test_payload_platform_packages_portada_y_sfx_real(self):
        bridge = _VodBridge()
        panel_id, why, sfx, gen = self._run(bridge)
        self.assertEqual(panel_id, 101, why)
        payload = bridge.created[0]
        self.assertEqual(payload["thumbnail_text"],
                         "CARTAS LEGENDARIAS")
        self.assertEqual(payload["viral"]["platform_packages"],
                         EXPECTED_PACKAGES)
        # SFX en el payoff real (peak-start), no en 20 fijo.
        self.assertEqual(sfx.call_args.kwargs["payoff_s"], 27.5)
        # Portada generada del payoff y subida tras el vídeo.
        self.assertEqual(gen.call_args.args[1],
                         "CARTAS LEGENDARIAS")
        self.assertEqual(gen.call_args.args[2], 27.5)
        self.assertEqual(bridge.covers, [(101, "cover.jpg", 27500)])
        self.assertEqual(len(bridge.uploaded), 1)

    def test_portada_que_falla_no_tumba_el_encolado(self):
        bridge = _VodBridge(cover_fails=True)
        panel_id, why, _sfx, _gen = self._run(bridge)
        self.assertEqual(panel_id, 101, why)
        self.assertEqual(len(bridge.created), 1)


class TestLivePayloadCover(unittest.TestCase):
    def _session_record(self, tmp, bridge, pkg_extra=None,
                        record_extra=None):
        from clipagent.live_cutter import LiveCutterSession
        pkg_path = os.path.join(tmp, "pkg.json")
        pkg = {"priority": {"youtube_shorts": {"priority": 45}},
               "description": "Desc", "tags": ["gta 6"]}
        pkg.update(pkg_extra or {})
        with open(pkg_path, "w", encoding="utf-8") as f:
            json.dump(pkg, f)
        record = {
            "clip_id": "live:rubius:x:p167", "clip": __file__,
            "title": "GTA 6: cromos", "start_sec": 100,
            "end_sec": 140, "peak_ts": 167.0,
            "category": "Grand Theft Auto VI",
            "category_source": "helix", "viral_total": 55.0,
            "viral_auto": 55.0, "review": {},
            "streamer_hype": {"count": 0, "distinct": 0,
                              "phrases": []},
            "subtitles_complete": True, "publish_blocked": False,
            "seo": {}, "package_path": pkg_path,
            "hype_score": 8.0, "thumbnail_text": "CARTAS LEGENDARIAS",
            "payoff_s": 20.0,
        }
        record.update(record_extra or {})
        session = LiveCutterSession(
            "rubius", platform="twitch", stream_id="2026-12-03",
            out_dir=os.path.join(tmp, "clips"), base_dir=tmp,
            bridge=bridge, dry_run=False, vod_id="123")
        return session, record

    class _Bridge:
        def __init__(self, cover_fails=False):
            self.payloads = []
            self.covers = []
            self.cover_fails = cover_fails

        def create_clip(self, payload):
            self.payloads.append(payload)
            return {"id": 99}

        def upload_video(self, clip_id, path):
            return {"ok": True}

        def upload_cover(self, clip_id, cover_path, payoff_ms=None):
            if self.cover_fails:
                raise RuntimeError("panel caído")
            self.covers.append((clip_id, cover_path, payoff_ms))
            return {"ok": True}

        def tracking_step(self, *a, **k):
            return {"ok": True}

    def test_pkg_platforms_y_portada(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = self._Bridge()
            session, record = self._session_record(
                tmp, bridge, pkg_extra={"platforms": PLATFORMS_PKG})
            with mock.patch(
                    "clipagent.thumbnails.generate_cover",
                    return_value={"path": "cover.jpg",
                                  "payoff_ms": 20000,
                                  "source_ts_clip": 20.0}) as gen:
                panel_id = session._enqueue_panel(record)
            self.assertEqual(panel_id, 99)
            payload = bridge.payloads[0]
            self.assertEqual(payload["thumbnail_text"],
                             "CARTAS LEGENDARIAS")
            self.assertEqual(payload["viral"]["platform_packages"],
                             EXPECTED_PACKAGES)
            self.assertEqual(gen.call_args.args[2], 20.0)
            self.assertEqual(bridge.covers,
                             [(99, "cover.jpg", 20000)])

    def test_record_platform_packages_y_fallo_de_portada(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = self._Bridge(cover_fails=True)
            session, record = self._session_record(
                tmp, bridge,
                record_extra={"platform_packages": EXPECTED_PACKAGES})
            with mock.patch(
                    "clipagent.thumbnails.generate_cover",
                    return_value={"path": "cover.jpg",
                                  "payoff_ms": 20000,
                                  "source_ts_clip": 20.0}):
                panel_id = session._enqueue_panel(record)
            self.assertEqual(panel_id, 99)
            self.assertEqual(
                bridge.payloads[0]["viral"]["platform_packages"],
                EXPECTED_PACKAGES)


if __name__ == "__main__":
    unittest.main()
