"""Pruebas C8 (auditoría 2026-11-19): el worker sube los clips al
panel al terminar un job con éxito (create_clip + upload_video,
solo encolar para aprobación, nunca publicar).

Sin credenciales del panel, el worker registra el motivo y sigue
sin fingir la subida. Un fallo de subida no pierde el clip local
ni tumba el job (queda en ready_for_review con el motivo en el log).
"""
import json
import os
import tempfile
import unittest
from unittest import mock

from jobqueue import Queue


def _manifest(out_dir):
    """Manifiesto mínimo válido con un clip y su MP4 real."""
    os.makedirs(os.path.join(out_dir, "clips"), exist_ok=True)
    mp4 = os.path.join(out_dir, "clips", "clip_01.mp4")
    with open(mp4, "wb") as f:
        f.write(b"\x00\x00\x00\x18ftypmp42fake")
    manifest = {
        "vod_id": "2929669422",
        "streamer": "rubius",
        "clips": [{
            "n": 1,
            "file": "clips/clip_01.mp4",
            "peak": 1280,
            "start": 1260,
            "duration": 40,
            "score": 51,
            "title_es": "GTA 6: El chat no lo podía creer",
            "desc_es": "El mejor momento de GTA 6 de este directo.",
            "viral": {
                "best_title": "GTA 6: El chat no lo podía creer",
                "description_first_2_lines":
                    "El mejor momento de GTA 6 de este directo.",
                "tags": ["GTA 6", "GTA VI"],
                "viral_multiple": 8.5,
            },
            "viral_score": {"total": 62},
            "seo_scores": {
                "youtube_shorts": {"score": 95},
                "tiktok": {"score": 92},
                "instagram_reels": {"score": 91},
                "facebook_reels": {"score": 93},
            },
            "moment_card": {"game": "GTA VI"},
            "layout": {"segments": ["gameplay"]},
        }],
    }
    with open(os.path.join(out_dir, "manifest.json"), "w",
              encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False)
    return manifest


class TestWorkerPanelUpload(unittest.TestCase):
    """C8: worker --once sube el clip al panel al terminar el job."""

    def setUp(self):
        import worker as worker_mod
        review = {"decision": "aprobado", "hard_gate_fallos": [],
                  "quality_gate": {
                      "decision": "aprobado", "pasa": True,
                      "gate_version": 2,
                      "contenido_principal": "gameplay",
                      "gameplay_verificado": True,
                      "caption_verificado": True}}
        patcher = mock.patch.object(
            worker_mod, "_review_clip_for_panel",
            return_value=review)
        patcher.start()
        self.addCleanup(patcher.stop)
        # Quemado previo al gate (subtitle_clip + apply_sfx) y
        # portada, mockeados como en vod_fallback: el MP4 del
        # manifiesto es falso y no se quema de verdad.
        def fake_subtitle(video, burn=None, cfg=None, lang=None,
                          title=None):
            with open(burn, "wb") as f:
                f.write(b"fake-burned")
            return {"no_speech": False,
                    "srt": os.path.splitext(video)[0] + ".srt",
                    "transcript": None, "burned": burn}

        def fake_sfx(video, transcript_path=None, srt_path=None,
                     payoff_s=20.0, cfg=None):
            return video, {"events": [], "payoff_s": payoff_s}

        for target, side in (
                ("clipagent.workers.subtitle_clip", fake_subtitle),
                ("clipagent.workers.apply_sfx", fake_sfx)):
            p = mock.patch(target, side_effect=side)
            setattr(self, target.rsplit(".", 1)[1] + "_mock",
                    p.start())
            self.addCleanup(p.stop)
        p = mock.patch(
            "clipagent.thumbnails.generate_cover",
            return_value={"path": "cover.jpg", "payoff_ms": 20000,
                          "source_ts_clip": 20.0})
        self.generate_cover_mock = p.start()
        self.addCleanup(p.stop)

    def _job_en_cola(self, q, tmp):
        # URL de Twitch (no de Kick): con Kick el worker resolvería
        # los metadatos por red antes de correr auto_clips.
        job_id = q.add("2929669422", lang="es", streamer="rubius",
                       force=True, allowlist=set())
        out_dir = os.path.join(tmp, "runs")
        _manifest(out_dir)
        q.set_state(job_id, "queued", out_dir=out_dir)
        return q.get_job(job_id)

    def _run_ok(self, worker_mod, q, job, **kwargs):
        # Gate duro v2 aprobado (gameplay+caption verificados):
        # sin él el clip queda retenido y no se sube.
        review = {"decision": "aprobado", "hard_gate_fallos": [],
                  "quality_gate": {
                      "decision": "aprobado", "pasa": True,
                      "gate_version": 2,
                      "contenido_principal": "gameplay",
                      "gameplay_verificado": True,
                      "caption_verificado": True}}
        with mock.patch.object(
                worker_mod, "_run_auto_clips",
                return_value=(0, os.path.join(job["out_dir"],
                                              "worker.log"))), \
                mock.patch.object(
                    worker_mod, "_review_clip_for_panel",
                    return_value=review):
            return worker_mod.process_job(q, job, top_n=5, **kwargs)

    def test_subida_al_terminar_job(self):
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 123}
                bridge.upload_video.return_value = {}
                state = self._run_ok(worker_mod, q, job, bridge=bridge)
                self.assertEqual(state, "ready_for_review")
                self.assertEqual(q.get_job(job["id"])["state"],
                                 "ready_for_review")
                # create_clip + upload_video, una vez por clip.
                self.assertEqual(bridge.create_clip.call_count, 1)
                payload = bridge.create_clip.call_args[0][0]
                self.assertEqual(payload["origin"], "vod")
                self.assertEqual(payload["title"],
                                 "GTA 6: El chat no lo podía creer")
                self.assertEqual(payload["start_sec"], 1260)
                self.assertEqual(payload["end_sec"], 1300)
                self.assertEqual(payload["platforms"], [
                    "youtube_shorts", "tiktok", "instagram_reels",
                    "facebook_reels"])
                self.assertEqual(payload["influencer_id"], "rubius")
                self.assertEqual(payload["source_id"], 2929669422)
                self.assertEqual(payload["game"], "GTA VI")
                self.assertEqual(payload["subtitles_complete"], 1)
                self.assertEqual(bridge.upload_video.call_count, 1)
                clip_id, clip_path = \
                    bridge.upload_video.call_args[0]
                self.assertEqual(clip_id, 123)
                # Se sube el MP4 quemado (subtitle_clip + SFX),
                # como en vod_fallback, no el crudo de auto_clips.
                self.assertEqual(
                    clip_path,
                    os.path.join(job["out_dir"], "clips",
                                 "clip_01_subs.mp4"))
                # Solo encolar: nunca publicar.
                self.assertFalse(bridge.publish_clip.called)
                self.assertEqual(q.count_log(job["id"],
                                             "panel_enqueued"), 1)
            finally:
                q.close()

    def test_sin_encolado_local_publicador_unico(self):
        # P0 #8 (#64): el worker ya NO encola los clips en la cola
        # local de publicación (la ejecutaba el publish loop --live
        # por adapters directos y duplicaba con el Worker). La
        # única salida es la Cola del panel; el ciclo del Worker
        # auto-encola y publica.
        import worker as worker_mod
        from clipagent.publish import PublishQueue
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 123}
                bridge.upload_video.return_value = {}
                pq_path = os.path.join(tmp, "pq.json")
                with mock.patch("clipagent.publish.QUEUE_STATE_FILE",
                                pq_path):
                    state = self._run_ok(worker_mod, q, job,
                                         bridge=bridge)
                self.assertEqual(state, "ready_for_review")
                # El clip sí subió al panel...
                self.assertEqual(bridge.create_clip.call_count, 1)
                # ...pero la cola local de publicación quedó vacía.
                self.assertEqual(
                    PublishQueue(pq_path).data["items"], [])
            finally:
                q.close()

    def test_sin_credenciales_no_finge_subida(self):
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                with mock.patch.object(
                        worker_mod, "_resolve_panel_bridge",
                        return_value=None):
                    state = self._run_ok(worker_mod, q, job)
                self.assertEqual(state, "ready_for_review")
                self.assertEqual(q.count_log(
                    job["id"], "panel_sin_credenciales"), 1)
                self.assertEqual(q.count_log(job["id"],
                                             "panel_enqueued"), 0)
            finally:
                q.close()

    def test_tenant_invalido_no_tumba_job(self):
        import worker as worker_mod
        # Sin depender de clipagent.tenant (otro frente, aún sin
        # commitear): el worker atrapa Exception genérica al
        # resolver el puente, así que cualquier error de config
        # (p. ej. TenantError) sigue el mismo camino.
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                with mock.patch.object(
                        worker_mod, "_resolve_panel_bridge",
                        side_effect=RuntimeError(
                            "sin tenant (TenantError)")):
                    state = self._run_ok(worker_mod, q, job)
                self.assertEqual(state, "ready_for_review")
                self.assertEqual(q.count_log(job["id"],
                                             "panel_config_error"), 1)
            finally:
                q.close()

    def test_fallo_subida_no_pierde_clip_local(self):
        import worker as worker_mod
        from clipagent.panel_bridge import PanelError
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                bridge = mock.MagicMock()
                bridge.create_clip.side_effect = PanelError(
                    "POST /api/clips -> HTTP 401")
                state = self._run_ok(worker_mod, q, job, bridge=bridge)
                self.assertEqual(state, "ready_for_review")
                self.assertEqual(q.get_job(job["id"])["state"],
                                 "ready_for_review")
                self.assertEqual(q.count_log(
                    job["id"], "panel_upload_failed"), 1)
                # El clip local sigue en su sitio.
                self.assertTrue(os.path.isfile(os.path.join(
                    job["out_dir"], "clips", "clip_01.mp4")))
                bridge.upload_video.assert_not_called()
            finally:
                q.close()

    def test_no_duplica_si_ya_subido(self):
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                manifest = _manifest(job["out_dir"])
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 7}
                up, fail = worker_mod._upload_clips_to_panel(
                    q, job, manifest, bridge=bridge)
                self.assertEqual((up, fail), (1, 0))
                # Segundo intento (job reencolado a mano): no se
                # vuelve a subir nada.
                up, fail = worker_mod._upload_clips_to_panel(
                    q, job, manifest, bridge=bridge)
                self.assertEqual((up, fail), (0, 0))
                self.assertEqual(bridge.create_clip.call_count, 1)
                self.assertEqual(q.count_log(job["id"],
                                             "panel_ya_encolado"), 1)
            finally:
                q.close()

    def test_payload_game_unknown_no_se_propaga(self):
        # Gate 2026-12-03: sin gameplay verificado NO se fuerza
        # "GTA VI"; con gate v2 gameplay sí.
        import worker as worker_mod
        job = {"streamer": "rubius", "vod_id": "2924180678",
               "out_dir": "/tmp/no-existe"}
        manifest = {"vod_id": "2924180678", "clips": []}
        clip = {"n": 2, "file": "clips/clip_02.mp4", "start": 100,
                "duration": 40, "score": 51,
                "viral": {"game": "Unknown", "best_title": "t"},
                "moment_card": {"game": "Unknown"}}
        payload = worker_mod._panel_payload(job, manifest, clip)
        self.assertNotEqual(payload["game"], "GTA VI")
        payload = worker_mod._panel_payload(
            job, manifest, clip,
            quality_gate={"contenido_principal": "gameplay",
                          "gameplay_verificado": True})
        self.assertEqual(payload["game"], "GTA VI")

    def test_payload_thumbnail_text_y_platform_packages(self):
        import worker as worker_mod
        job = {"streamer": "rubius", "vod_id": "2929669422",
               "out_dir": "/tmp/no-existe"}
        manifest = {"vod_id": "2929669422", "clips": []}
        clip = {"n": 1, "file": "clips/clip_01.mp4", "start": 100,
                "duration": 48, "score": 51,
                "viral": {
                    "best_title": "GTA 6: cromos",
                    "thumbnail_text": "CARTAS LEGENDARIAS",
                    "platforms": {
                        "youtube_shorts": {
                            "platform": "YouTube Shorts",
                            "title": "GTA 6: cromos",
                            "caption": "GTA 6: cromos\n\n#GTA6 #Shorts",
                            "hashtags": ["#GTA6", "#Shorts"],
                            "tags": ["gta 6"],
                            "thumbnail": "vertical",
                            "thumbnail_text": "CARTAS LEGENDARIAS"},
                        "tiktok": {
                            "caption": "GTA 6: cromos #GTA6",
                            "hashtags": ["#GTA6"], "tags": [],
                            "thumbnail_text": None}}}}
        payload = worker_mod._panel_payload(job, manifest, clip)
        self.assertEqual(payload["thumbnail_text"],
                         "CARTAS LEGENDARIAS")
        self.assertEqual(payload["viral"]["platform_packages"], {
            "youtube_shorts": {
                "caption": "GTA 6: cromos\n\n#GTA6 #Shorts",
                "title": "GTA 6: cromos",
                "thumbnail_text": "CARTAS LEGENDARIAS",
                "hashtags": ["#GTA6", "#Shorts"],
                "tags": ["gta 6"]},
            "tiktok": {"caption": "GTA 6: cromos #GTA6",
                       "hashtags": ["#GTA6"]}})

    def _manifest_payoff_real(self, job):
        manifest = _manifest(job["out_dir"])
        clip = manifest["clips"][0]
        clip["peak"] = 1287.5
        clip["start"] = 1260
        clip["duration"] = 48
        clip["payoff_ts_clip"] = 27.5
        clip["viral"]["thumbnail_text"] = "CARTAS LEGENDARIAS"
        clip["viral"]["platforms"] = {
            "tiktok": {"caption": "GTA 6 #GTA6",
                       "hashtags": ["#GTA6"]}}
        return manifest

    def test_quemado_payoff_real_y_portada(self):
        # Ruta auto_clips: subtitle_clip con título + apply_sfx
        # con payoff real (peak-start=27,5, no 20) antes del gate,
        # payload con thumbnail_text/platform_packages y portada
        # best-effort tras create/upload.
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                manifest = self._manifest_payoff_real(job)
                self.generate_cover_mock.return_value = {
                    "path": "cover.jpg", "payoff_ms": 27500,
                    "source_ts_clip": 27.5}
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 123}
                up, fail = worker_mod._upload_clips_to_panel(
                    q, job, manifest, bridge=bridge)
                self.assertEqual((up, fail), (1, 0))
                self.assertEqual(
                    self.subtitle_clip_mock.call_args.kwargs["title"],
                    "GTA 6: El chat no lo podía creer")
                self.assertEqual(
                    self.apply_sfx_mock.call_args.kwargs["payoff_s"],
                    27.5)
                payload = bridge.create_clip.call_args[0][0]
                self.assertEqual(payload["thumbnail_text"],
                                 "CARTAS LEGENDARIAS")
                self.assertEqual(
                    payload["viral"]["platform_packages"],
                    {"tiktok": {"caption": "GTA 6 #GTA6",
                                "hashtags": ["#GTA6"]}})
                burned = os.path.join(job["out_dir"], "clips",
                                      "clip_01_subs.mp4")
                bridge.upload_video.assert_called_once_with(
                    123, burned)
                gen_args = self.generate_cover_mock.call_args.args
                self.assertEqual(gen_args[0], burned)
                self.assertEqual(gen_args[1], "CARTAS LEGENDARIAS")
                self.assertEqual(gen_args[2], 27.5)
                bridge.upload_cover.assert_called_once_with(
                    123, "cover.jpg", payoff_ms=27500)
                self.assertEqual(q.count_log(
                    job["id"], "panel_cover_uploaded"), 1)
            finally:
                q.close()

    def test_subtitle_falla_registra_y_gate_decide(self):
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                manifest = self._manifest_payoff_real(job)
                self.subtitle_clip_mock.side_effect = RuntimeError(
                    "sin faster-whisper")
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 123}
                up, fail = worker_mod._upload_clips_to_panel(
                    q, job, manifest, bridge=bridge)
                # El gate (aprobado en setUp) decide: sube el MP4
                # original, subtitles_complete honesto a 0 y el
                # fallo queda registrado. SFX se intenta igual.
                self.assertEqual((up, fail), (1, 0))
                self.assertTrue(self.apply_sfx_mock.called)
                payload = bridge.create_clip.call_args[0][0]
                self.assertEqual(payload["subtitles_complete"], 0)
                bridge.upload_video.assert_called_once_with(
                    123, os.path.join(job["out_dir"], "clips",
                                      "clip_01.mp4"))
                self.assertEqual(q.count_log(
                    job["id"], "panel_subtitle_failed"), 1)
            finally:
                q.close()

    def test_sfx_y_portada_fallan_no_tumban(self):
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                manifest = self._manifest_payoff_real(job)
                self.apply_sfx_mock.side_effect = RuntimeError(
                    "ffmpeg caído")
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 123}
                bridge.upload_cover.side_effect = RuntimeError(
                    "panel caído")
                up, fail = worker_mod._upload_clips_to_panel(
                    q, job, manifest, bridge=bridge)
                self.assertEqual((up, fail), (1, 0))
                bridge.upload_video.assert_called_once_with(
                    123, os.path.join(job["out_dir"], "clips",
                                      "clip_01_subs.mp4"))
                self.assertEqual(q.count_log(
                    job["id"], "panel_sfx_failed"), 1)
                self.assertEqual(q.count_log(
                    job["id"], "panel_cover_failed"), 1)
                self.assertEqual(q.count_log(
                    job["id"], "panel_enqueued"), 1)
            finally:
                q.close()

    def test_retry_sube_job_varado_en_ready_for_review(self):
        # Job que terminó bien pero cuya subida falló: queda en
        # ready_for_review con panel_upload_failed y sin
        # panel_enqueued. retry_panel_uploads lo sube en la
        # siguiente corrida sin reprocesar el VOD.
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                _manifest(job["out_dir"])
                manifest_path = os.path.join(job["out_dir"],
                                             "manifest.json")
                q.set_state(job["id"], "ready_for_review",
                            manifest_path=manifest_path)
                q.log(job["id"], "panel_upload_failed",
                      "clip #1: POST /api/clips -> HTTP 400")
                bridge = mock.MagicMock()
                bridge.create_clip.return_value = {"id": 99}
                bridge.upload_video.return_value = {}
                up, fail = worker_mod.retry_panel_uploads(
                    q, bridge=bridge)
                self.assertEqual((up, fail), (1, 0))
                self.assertEqual(bridge.create_clip.call_count, 1)
                self.assertEqual(
                    bridge.create_clip.call_args[0][0]["game"],
                    "GTA VI")
                self.assertEqual(q.count_log(job["id"],
                                             "panel_enqueued"), 1)
                # Segundo reintento: ya subido, no duplica.
                up, fail = worker_mod.retry_panel_uploads(
                    q, bridge=bridge)
                self.assertEqual((up, fail), (0, 0))
                self.assertEqual(bridge.create_clip.call_count, 1)
            finally:
                q.close()

    def test_retry_reencola_job_varado_sin_manifiesto(self):
        # El manifiesto y los MP4 mueren con el runner anterior (no
        # viajan en el artefacto): un job en ready_for_review cuya
        # subida falló no se puede reintentar tal cual; se reencola
        # para recortarlo de nuevo, una sola vez.
        import worker as worker_mod
        with tempfile.TemporaryDirectory() as tmp:
            q = Queue(os.path.join(tmp, "t.db"))
            try:
                job = self._job_en_cola(q, tmp)
                q.set_state(job["id"], "ready_for_review",
                            manifest_path=os.path.join(
                                tmp, "no-existe", "manifest.json"))
                q.log(job["id"], "panel_upload_failed",
                      "clip #1: POST /api/clips -> HTTP 400")
                bridge = mock.MagicMock()
                up, fail = worker_mod.retry_panel_uploads(
                    q, bridge=bridge)
                self.assertEqual((up, fail), (0, 0))
                self.assertEqual(q.get_job(job["id"])["state"],
                                 "queued")
                self.assertEqual(q.count_log(
                    job["id"], "requeue_sin_manifiesto"), 1)
                bridge.create_clip.assert_not_called()
                # Segunda pasada: ya está en queued, no se toca.
                up, fail = worker_mod.retry_panel_uploads(
                    q, bridge=bridge)
                self.assertEqual(q.count_log(
                    job["id"], "requeue_sin_manifiesto"), 1)
            finally:
                q.close()

    def test_payload_sin_viral_ni_seo_no_rompe(self):
        import worker as worker_mod
        job = {"streamer": "rubius", "vod_id": "2929669422",
               "out_dir": "/tmp/no-existe"}
        manifest = {"vod_id": "2929669422", "clips": []}
        clip = {"n": 1, "file": "clips/clip_01.mp4", "start": 100,
                "duration": 45, "score": 40}
        payload = worker_mod._panel_payload(job, manifest, clip)
        # Sin gate v2 no se fuerza GTA VI (2026-12-03).
        self.assertEqual(payload["game"], "Unknown")
        self.assertEqual(payload["origin"], "vod")
        self.assertEqual(payload["start_sec"], 100)
        self.assertEqual(payload["end_sec"], 145)
        self.assertIsInstance(payload["score"], int)


if __name__ == "__main__":
    unittest.main()
