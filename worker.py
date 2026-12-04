#!/usr/bin/env python3
"""
worker.py — el único worker de viral-clip-agent (bloque 1 del tribunal).

Saca jobs de la cola por score con envejecimiento (jobqueue.py, 6B.3),
uno a la vez, y ejecuta
``auto_clips.py`` (sin LLM, sin tokens) con el link del job. Cuando
termina, el clip + manifiesto quedan en ``ready_for_review``: nada se
publica desde aquí.

Reglas duras:
  * 1 solo worker: se toma un lock exclusivo (worker.lock, fcntl). Si
    ya hay otro corriendo, este sale sin tocar la cola.
  * Kill-switch: si aparece el archivo ``queue.kill``, el worker se
    pausa INMEDIATAMENTE —incluso a mitad de un job, matando el
    auto_clips en curso— y el job vuelve a ``queued`` sin gastar un
    intento. Se reanuda borrando el archivo.
  * Reintentos: máx 3 y SOLO para fallos transitorios (red/descarga).
    Un fallo permanente va a ``failed`` con el log. Tras 3 intentos
    transitorios, el job va a ``dead``.
  * Antes de correr auto_clips, en Kick resuelve los metadatos del VOD
    (título, categoría, fecha) y los guarda en el job: el semáforo los
    necesita para decidir si el juego es GTA 6 y si el VOD es posterior
    al 19 nov 2026. Si el VOD ya no existe en Kick, es fallo permanente.
  * Si ya hay un ``manifest.json`` en la carpeta de salida (una corrida
    anterior con anotaciones a mano), se respalda a ``*.bak`` antes de
    que auto_clips lo regenere.

Uso:
    python worker.py              # procesa la cola hasta vaciarla y sale
    python worker.py --once       # procesa un solo job y sale
    python worker.py --max-jobs 2 --top-n 1
"""

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.service import (kill_process_group,
                           single_instance_lock)  # noqa: E402
from jobqueue import (  # noqa: E402
    HERE, MAX_ATTEMPTS, Queue, QueueError,
    check_semaphore, classify_error, kill_switch_active,
)

AUTO_CLIPS = os.path.join(HERE, "auto_clips.py")
WORKER_LOCK = os.path.join(HERE, "worker.lock")
DEFAULT_TIMEOUT_S = 7200  # 2 h por job (un VOD de Twitch puede tardar)
POLL_S = 1.0

# El auto_clips en curso (si lo hay). El handler de SIGTERM/SIGINT lo
# mata antes de salir: sin esto, `clipagent stop` mataba al worker y
# dejaba huérfano a auto_clips (corre en su propia sesión).
_CURRENT_PROC = [None]


def _stop_handler(signum, frame):
    proc = _CURRENT_PROC[0]
    if proc is not None and proc.poll() is None:
        _log("Señal de parada: matando auto_clips en curso...")
        kill_process_group(proc)
    # Salir con el código habitual de la señal, sin traceback.
    raise SystemExit(128 + signum)


def install_stop_handlers():
    """SIGTERM/SIGINT matan al hijo en curso antes de salir (6.1)."""
    signal.signal(signal.SIGTERM, _stop_handler)
    signal.signal(signal.SIGINT, _stop_handler)


def _log(msg: str):
    print(f"[worker {datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def _backup_manifests(out_dir: str):
    """Respalda manifest.json/.md y titles.txt si ya existen (no se pisan)."""
    for name in ("manifest.json", "manifest.md", "titles.txt"):
        src = os.path.join(out_dir, name)
        if os.path.isfile(src):
            dst = src + ".bak"
            shutil.copy2(src, dst)
            _log(f"Respaldo: {src} -> {dst}")


def _resolve_kick_metadata(job: dict):
    """Título, categoría y fecha de un VOD de Kick (para el semáforo).

    Devuelve dict con vod_title/vod_category/vod_start_time (ISO) o
    levanta QueueError('permanent:...') / QueueError('transient:...').
    """
    try:
        from kick_downloader.core import KickError, resolve_vod
    except ImportError as e:
        raise QueueError(f"transient: no se puede importar kick_downloader ({e})")
    import re
    m = re.search(r"kick\.com/([^/]+)/videos/([0-9a-fA-F-]{36})", job["url"])
    if not m:
        raise QueueError("permanent: URL de Kick no reconocible")
    try:
        meta = resolve_vod(m.group(1).lower(), m.group(2).lower())
    except KickError as e:
        text = str(e)
        if ("No encontré el VOD" in text or "borrado o expirado" in text
                or "no es una lista" in text):
            raise QueueError(f"permanent: {text}")
        raise QueueError(f"transient: {text}")
    except Exception as e:  # red, timeout, JSON roto...
        raise QueueError(f"transient: {e}")
    start = meta.get("start_time")
    return {
        "vod_title": meta.get("title"),
        "vod_category": meta.get("category"),
        "vod_start_time": start.isoformat() if start else None,
    }


def _validate_manifest(out_dir: str):
    """Comprueba el manifiesto que dejó auto_clips.

    Devuelve (manifest_dict, problemas: list[str]). Si no hay
    manifiesto o no hay clips, es fallo permanente.
    """
    path = os.path.join(out_dir, "manifest.json")
    if not os.path.isfile(path):
        return None, ["sin manifiesto: auto_clips no dejó manifest.json"]
    try:
        with open(path, encoding="utf-8") as f:
            manifest = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        return None, [f"manifest.json ilegible: {e}"]
    clips = manifest.get("clips") or []
    problems = []
    if not clips and manifest.get("status") != "sin_momentos_virales":
        problems.append("sin clips generados (el manifiesto viene vacío)")
    for c in clips:
        rel = c.get("file", "")
        if rel and not os.path.isfile(os.path.join(out_dir, rel)):
            problems.append(f"falta el archivo del clip {c.get('n')}: {rel}")
    return manifest, problems


def _run_auto_clips(job: dict, top_n: int, timeout_s: int):
    """Ejecuta auto_clips.py para el job. Devuelve (returncode, log_path).

    Si aparece el kill-switch a mitad de la corrida, mata el proceso
    y levanta KillSwitchRaised.
    """
    out_dir = job["out_dir"]
    os.makedirs(out_dir, exist_ok=True)
    _backup_manifests(out_dir)
    cmd = [sys.executable, "-u", AUTO_CLIPS, job["url"], "--lang", job["lang"],
           "--out", out_dir, "--top-n", str(top_n),
           # 7.1: selección con LLM tras el corte (opt-in en
           # auto_clips; sin LLM o si falla, sigue con el chat).
           "--llm-select"]
    chat_path = os.path.join(out_dir, "chat.json")
    if os.path.isfile(chat_path):
        cmd += ["--chat", chat_path]  # reutiliza el chat ya descargado
        _log(f"Chat ya descargado, se reutiliza: {chat_path}")
    log_path = os.path.join(out_dir, "worker.log")
    _log(f"$ {' '.join(cmd)}")
    with open(log_path, "a", encoding="utf-8") as logf:
        logf.write(f"\n=== worker job #{job['id']} "
                   f"{datetime.now().isoformat(timespec='seconds')} ===\n")
        logf.write(f"$ {' '.join(cmd)}\n")
        logf.flush()
        proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT,
                                cwd=HERE, start_new_session=True)
        _CURRENT_PROC[0] = proc
        start = time.monotonic()
        try:
            while True:
                try:
                    rc = proc.wait(timeout=POLL_S)
                    return rc, log_path
                except subprocess.TimeoutExpired:
                    if kill_switch_active():
                        _log("Kill-switch detectado a mitad del job: "
                             "matando auto_clips...")
                        kill_process_group(proc)
                        raise KillSwitchRaised()
                    if time.monotonic() - start > timeout_s:
                        _log(f"Timeout ({timeout_s}s): matando auto_clips...")
                        kill_process_group(proc)
                        raise TimeoutError(
                            f"auto_clips superó el timeout de {timeout_s}s")
        finally:
            _CURRENT_PROC[0] = None


class KillSwitchRaised(Exception):
    """El kill-switch apareció durante el job."""


def _read_tail(path: str, chars: int = 2000) -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - chars))
            return f.read()
    except OSError:
        return ""


def _panel_score(viral_total, seo_scores, chat_multiple):
    """Score de la Cola: prioridad de YouTube (misma fórmula que el
    cortador en vivo y vod_fallback: viralidad^0,5 x SEO^0,3 x
    chat_norm^0,2). No se toca la fórmula ni los umbrales."""
    from clipagent.priority import priority as priority_fn
    seo_yt = (seo_scores or {}).get("youtube_shorts") or {}
    p = priority_fn(viral_total, seo_yt.get("score", 0), chat_multiple)
    return int(round(p["priority"]))


def _panel_payload(job: dict, manifest: dict, clip: dict,
                   quality_gate=None, subtitles_complete=1):
    """Payload POST /api/clips para un clip del manifiesto.

    Mismo patrón que vod_fallback.py (origin='vod'): el clip va a
    la Cola del panel para aprobación, SIN publicar. El quemado
    (subtitle_clip con título + SFX) lo hace el worker antes del
    gate, igual que vod_fallback; ``subtitles_complete`` refleja
    ese quemado (0 si falló o no hubo voz, honesto). Viajan
    thumbnail_text y viral.platform_packages (normalizado desde
    viral.platforms) para que caption/hashtags/tags/portada por
    plataforma no se pierdan antes de publicar.
    """
    viral = clip.get("viral") or {}
    viral_score = clip.get("viral_score") or {}
    seo = clip.get("seo_scores") or {}
    total = viral_score.get("total") or clip.get("score") or 0
    chat_multiple = (viral.get("viral_multiple") or 1.0)
    start = int(clip.get("start", 0))
    end = int(start + (clip.get("duration") or 0))
    # Idioma (2026-12-04): sin esto el panel asumía "es" y todo
    # clip EN de esta vía nacía como ES, sin alimentar TikTok/
    # YouTube EN. Título/descripción en el idioma del clip.
    lang = str(job.get("lang") or job.get("language")
               or clip.get("language") or "es").strip().lower()
    if lang not in ("es", "en"):
        lang = "es"
    title = (viral.get("best_title")
             or clip.get("title_en" if lang == "en" else "title_es")
             or clip.get("title_es")
             or f"GTA 6 — {job.get('streamer') or 'directo'}")
    try:
        vod_id_int = int(manifest.get("vod_id") or job.get("vod_id") or 0)
    except (TypeError, ValueError):
        vod_id_int = 0
    # Categoría visual (gate 2026-12-03): el capítulo GTA VI del
    # VOD no basta. Solo se etiqueta "GTA VI" si el gate visual
    # verificó gameplay; navegador/tráiler no se disfraza de
    # gameplay (esos clips quedan retenidos antes de subir).
    if (quality_gate or {}).get("contenido_principal") == "gameplay" \
            and (quality_gate or {}).get("gameplay_verificado"):
        game = "GTA VI"
    else:
        game = clip.get("game") or "Unknown"
    seo_txt = ", ".join(
        f"{p} {(seo.get(p) or {}).get('score')}" for p in
        ("youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"))
    thumbnail_text = viral.get("thumbnail_text")
    thumbnail_text = (thumbnail_text.strip()
                      if isinstance(thumbnail_text, str) else "")
    # platform_packages desde viral.platforms, normalizado por el
    # contrato de panel_bridge (solo caption/hashtags/tags/title/
    # thumbnail_text por plataforma). Import defensivo: sin el
    # normalizador viaja el dict tal cual, nunca se pierde.
    platform_packages = {}
    try:
        from clipagent.panel_bridge import normalize_platform_packages
        platform_packages = normalize_platform_packages(
            viral.get("platforms") or viral.get("platform_packages"))
    except Exception:  # noqa: BLE001 - payload sin normalizar
        raw = viral.get("platforms") or viral.get("platform_packages")
        platform_packages = raw if isinstance(raw, dict) else {}
    payload = {
        "title": title,
        "start_sec": start,
        "end_sec": end,
        "score": _panel_score(total, seo, chat_multiple),
        "platforms": ["youtube_shorts", "tiktok", "instagram_reels",
                      "facebook_reels"],
        "influencer_id": job.get("streamer"),
        "source_id": vod_id_int,
        "seo_title": title,
        "seo_description": (viral.get("description_first_2_lines")
                            or clip.get("desc_en" if lang == "en"
                                        else "desc_es")
                            or clip.get("desc_es") or ""),
        "language": lang,
        "seo_tags": viral.get("tags") or [],
        "subtitles_complete": 1 if subtitles_complete else 0,
        "needs_human_transcription": 0,
        "origin": "vod",
        "game": game,
        "viral": {**viral,
                  "platform_packages": platform_packages,
                  "quality_gate": quality_gate},
        "reason": (f"VOD GTA VI ({job.get('streamer')}, VOD "
                   f"{manifest.get('vod_id')}) — viralidad {total} — "
                   f"SEO {seo_txt} — "
                   + ("subtítulos completos (worker)"
                      if subtitles_complete else
                      "sin subtítulos quemados (worker)")),
    }
    # Solo si hay texto: el panel rechaza thumbnail_text null.
    if thumbnail_text:
        payload["thumbnail_text"] = thumbnail_text
    return payload


def _clip_payoff_s(clip: dict):
    """Payoff REAL dentro del clip, en segundos.

    Orden: payoff_ts_clip explícito del manifiesto (auto_clips,
    peak-start ya con el hook), peak-start del manifiesto,
    precise_cut.payoff_offset_s, moment_card.payoff_ts_clip.
    Solo vale dentro de la duración del clip; sin dato válido,
    20.0 legado (mismo fallback que vod_fallback._clip_payoff_s).
    """
    try:
        duration = float(clip.get("duration") or 0)
    except (TypeError, ValueError):
        duration = 0.0
    candidates = [clip.get("payoff_ts_clip")]
    try:
        candidates.append(float(clip["peak"]) - float(clip["start"]))
    except (KeyError, TypeError, ValueError):
        pass
    candidates.append((clip.get("precise_cut") or {}).get(
        "payoff_offset_s"))
    candidates.append((clip.get("moment_card") or {}).get(
        "payoff_ts_clip"))
    for cand in candidates:
        try:
            payoff = float(cand)
        except (TypeError, ValueError):
            continue
        if payoff >= 0 and (not duration or payoff <= duration):
            return payoff
    return 20.0


def _burn_clip_for_panel(q: Queue, job: dict, clip: dict,
                         clip_path: str, title: str):
    """Quemado previo al gate, mismo que vod_fallback: subtitle_clip
    con título + apply_sfx con el payoff real del manifiesto.

    Si subtitle/SFX fallan se registra en el log del job y se
    sigue con el MP4 que haya: el gate duro decide si el clip se
    retiene (fail-closed), el quemado no tumba la subida.
    Devuelve (ruta_final, info) con subtitles_complete honesto.
    """
    payoff_s = _clip_payoff_s(clip)
    info = {"payoff_s": payoff_s, "subtitles_complete": 0}
    try:
        from clipagent.config import load_config
        cfg = load_config()
    except Exception:  # noqa: BLE001 - subtitle_clip carga la suya
        cfg = {}
    final_path = clip_path
    sub = {}
    burned = os.path.splitext(clip_path)[0] + "_subs.mp4"
    try:
        from clipagent.workers import subtitle_clip
        lang = job.get("lang") if job.get("lang") in ("es", "en") \
            else None
        sub = subtitle_clip(clip_path, burn=burned, cfg=cfg,
                            lang=lang, title=title) or {}
        if os.path.isfile(burned):
            final_path = burned
            info["subtitles_complete"] = (
                0 if sub.get("no_speech") else 1)
        else:
            raise RuntimeError(
                "subtitle_clip no dejó el MP4 quemado")
    except Exception as e:  # noqa: BLE001 - el gate decide
        _log(f"Job #{job['id']}: clip #{clip.get('n')} sin quemado "
             f"de subtítulos ({e}); sigue al gate con el MP4 "
             "original.")
        q.log(job["id"], "panel_subtitle_failed",
              f"clip #{clip.get('n')}: subtitle_clip falló ({e}); "
              "se sigue al gate con el MP4 original")
        info["subtitle_error"] = str(e)
        sub = {}
    try:
        from clipagent.workers import apply_sfx
        sfx_path, sfx_info = apply_sfx(
            final_path, transcript_path=sub.get("transcript"),
            srt_path=sub.get("srt"), payoff_s=payoff_s, cfg=cfg)
        info["sfx"] = sfx_info
        if sfx_path and os.path.isfile(sfx_path):
            final_path = sfx_path
        if (sfx_info or {}).get("error"):
            raise RuntimeError(sfx_info["error"])
    except Exception as e:  # noqa: BLE001 - el gate decide
        _log(f"Job #{job['id']}: clip #{clip.get('n')} sin SFX "
             f"({e}); sigue al gate.")
        q.log(job["id"], "panel_sfx_failed",
              f"clip #{clip.get('n')}: apply_sfx falló ({e}); "
              "se sigue al gate sin SFX")
        info["sfx_error"] = str(e)
    return final_path, info


def _upload_cover_best_effort(q: Queue, job: dict, clip: dict,
                              bridge, panel_id, clip_path: str,
                              thumbnail_text: str, payoff_s: float):
    """Portada del payoff tras create/upload, best-effort.

    Contrato del otro frente: thumbnails.generate_cover(clip_path,
    thumbnail_text, payoff_s) + bridge.upload_cover(clip_id, path,
    payoff_ms), envuelto en panel_bridge.upload_cover_best_effort
    si existe. Sin contrato o con fallo se registra y se sigue:
    el clip ya está en la Cola con su MP4.
    """
    try:
        try:
            from clipagent.panel_bridge import (
                upload_cover_best_effort)
        except Exception:  # noqa: BLE001 - contrato manual abajo
            upload_cover_best_effort = None
        if upload_cover_best_effort is not None:
            ok = upload_cover_best_effort(
                bridge, panel_id, clip_path, thumbnail_text,
                payoff_s)
        else:
            from clipagent.thumbnails import generate_cover
            upload = getattr(bridge, "upload_cover", None)
            if not callable(upload):
                ok = False
            else:
                cover = generate_cover(
                    clip_path, thumbnail_text, payoff_s)
                if not cover:
                    ok = False
                else:
                    path = (cover.get("path")
                            if isinstance(cover, dict) else cover)
                    payoff_ms = (
                        cover.get("payoff_ms")
                        if isinstance(cover, dict) else None)
                    if payoff_ms is None:
                        payoff_ms = int(round(payoff_s * 1000))
                    upload(panel_id, path, payoff_ms)
                    ok = True
    except Exception as e:  # noqa: BLE001 - portada best-effort
        _log(f"Job #{job['id']}: portada del clip {panel_id} no "
             f"subida ({e}); el clip sigue en la Cola.")
        q.log(job["id"], "panel_cover_failed",
              f"clip #{clip.get('n')} -> panel id {panel_id}: "
              f"portada no subida ({e})")
        return False
    if ok:
        q.log(job["id"], "panel_cover_uploaded",
              f"clip #{clip.get('n')} -> panel id {panel_id}: "
              f"portada del payoff {payoff_s:.1f}s subida")
    else:
        q.log(job["id"], "panel_cover_failed",
              f"clip #{clip.get('n')} -> panel id {panel_id}: "
              "sin portada generable/subible (best-effort)")
    return bool(ok)


def _resolve_panel_bridge():
    """PanelBridge desde el entorno, o None sin credenciales.

    Sin PANEL_USERNAME/PANEL_PASSWORD (ni PANEL_SESSION_TOKEN),
    from_env() devuelve None: el worker sigue sin fingir la subida
    y el motivo queda registrado. Un TenantError (credenciales sin
    PANEL_TENANT válido) NO se traga aquí: lo registra quien llama.
    """
    from clipagent.panel_bridge import PanelBridge
    return PanelBridge.from_env()


def _transcript_text_for_clip(clip_path):
    """Texto de la transcripción hermana del MP4, o ''.

    Busca <stem>.transcript.json (o el .srt hermano) junto al
    clip, con y sin los sufijos _subs/_sfx del quemado. Sin ella
    el juez valora solo imagen (final_review.py lo prevé).
    """
    try:
        from clipagent.final_review import transcript_text_for_srt
    except Exception:  # noqa: BLE001 - sin transcripción no se cae
        return ""
    base = os.path.splitext(clip_path)[0]
    stems = [base]
    stem = base
    while stem.endswith(("_subs", "_sfx")):
        stem = stem.rsplit("_", 1)[0]
        stems.append(stem)
    for stem in stems:
        try:
            txt = transcript_text_for_srt(stem + ".srt")
        except Exception:  # noqa: BLE001 - probar el siguiente
            txt = ""
        if txt:
            return txt
    return ""


def _review_clip_for_panel(clip_path, title, description="",
                           plantilla=None, cfg=None):
    """Gate duro completo (2026-12-03): validate_final_clip con
    clasificación visual de contenido y caption fiel. Devuelve la
    revisión + quality_gate v2. Nunca lanza: sin veredicto el
    clip queda retenido (fail-closed), no se sube."""
    try:
        from clipagent.final_review import validate_final_clip
        from clipagent.quality_gate import build_quality_gate
        review = validate_final_clip(
            clip_path, title, description=description,
            plantilla=plantilla,
            transcript_text=_transcript_text_for_clip(clip_path),
            cfg=cfg or {})
        review = dict(review)
        review["quality_gate"] = build_quality_gate(review, cfg or {})
        return review
    except Exception as e:  # noqa: BLE001 - sin veredicto no pasa
        return {"decision": "pendiente_revision",
                "motivo": f"gate visual no disponible: {e}",
                "hard_gate_fallos": ["contenido_gameplay",
                                      "caption_fiel"]}


def _upload_clips_to_panel(q: Queue, job: dict, manifest: dict,
                           bridge=None):
    """Sube los clips del job a la Cola del panel (C8).

    create_clip + upload_video por clip, mismo patrón que
    live_cutter.py:887. Solo encola para aprobación: nunca llama
    a publish_clip. Devuelve (subidos, fallidos).

    Sin credenciales del panel, registra el motivo en el log del
    job y devuelve (0, 0) sin fingir la subida. Un fallo de subida
    (red, login, tenant) nunca pierde el clip local ni tumba el
    job: queda registrado por clip y el job sigue en
    ready_for_review. Si el job ya se subió antes (reencolado
    manual), no se duplica: se registra y se salta.
    """
    job_id = job["id"]
    clips = manifest.get("clips") or []
    if not clips:
        return 0, 0
    if q.count_log(job_id, "panel_enqueued") > 0:
        _log(f"Job #{job_id}: ya subido al panel antes "
             "(panel_enqueued en el log); no se duplica.")
        q.log(job_id, "panel_ya_encolado",
              "el job ya se subió al panel en una corrida anterior; "
              "no se vuelve a subir para no duplicar clips")
        return 0, 0
    if bridge is None:
        try:
            bridge = _resolve_panel_bridge()
        except Exception as e:  # noqa: BLE001 - config del panel
            # (p. ej. TenantError: credenciales sin PANEL_TENANT
            # válido). No tumba el job: los clips quedan en local.
            _log(f"Job #{job_id}: panel no disponible ({e}); los "
                 "clips quedan solo en local.")
            q.log(job_id, "panel_config_error",
                  f"no se pudo resolver el puente al panel: {e}")
            return 0, 0
    if bridge is None:
        _log(f"Job #{job_id}: sin credenciales del panel "
             "(PANEL_USERNAME/PANEL_PASSWORD): los clips quedan "
             "solo en local, no se finge la subida.")
        q.log(job_id, "panel_sin_credenciales",
              "sin PANEL_USERNAME/PANEL_PASSWORD (ni "
              "PANEL_SESSION_TOKEN) en el entorno: los clips quedan "
              "solo en local; no se finge la subida al panel")
        return 0, 0
    uploaded, failed = 0, 0
    for clip in clips:
        clip_path = os.path.join(job["out_dir"], clip.get("file", ""))
        if not os.path.isfile(clip_path):
            _log(f"Job #{job_id}: sin MP4 para el clip "
                 f"#{clip.get('n')}, no se sube.")
            q.log(job_id, "panel_upload_failed",
                  f"clip #{clip.get('n')}: falta el MP4 {clip_path}")
            failed += 1
            continue
        try:
            # Gate duro ANTES de subir (2026-12-03): solo pasa
            # aprobado/observado con contenido gameplay y caption
            # verificados. Pendiente/rechazado/desactivado queda
            # retenido en local (fail-closed), nunca en la cola.
            _viral = clip.get("viral") or {}
            _title = (_viral.get("best_title")
                      or clip.get("title_es") or "")
            _desc = (_viral.get("description")
                     or _viral.get("description_first_2_lines")
                     or clip.get("desc_es") or "")
            _plantilla = ((clip.get("template_decision") or {})
                          .get("plantilla")
                          or (clip.get("layout") or {}).get("plantilla")
                          or clip.get("plantilla"))
            # Quemado ANTES del gate, mismo que vod_fallback:
            # subtitle_clip con título + SFX con payoff real. Si
            # falla, queda registrado y el gate decide sobre el
            # MP4 que haya (fail-closed).
            final_path, burn_info = _burn_clip_for_panel(
                q, job, clip, clip_path, _title)
            final_review = _review_clip_for_panel(
                final_path, _title, description=_desc,
                plantilla=_plantilla)
            if (final_review.get("decision")
                    not in ("aprobado", "observado")
                    or final_review.get("hard_gate_fallos")):
                _log(f"Job #{job_id}: clip #{clip.get('n')} "
                     f"retenido por el gate duro "
                     f"({final_review.get('decision')}: "
                     f"{final_review.get('motivo') or ''}); "
                     f"no se sube, queda en local.")
                q.log(job_id, "panel_revision_rechazada",
                      f"clip #{clip.get('n')}: gate duro "
                      f"{final_review.get('decision')}: "
                      f"{final_review.get('motivo') or ''}; "
                      f"retenido en local, no publicable")
                failed += 1
                continue
            payload = _panel_payload(
                job, manifest, clip,
                quality_gate=final_review.get("quality_gate"),
                subtitles_complete=burn_info.get(
                    "subtitles_complete", 0))
            created = bridge.create_clip(payload)
            panel_id = created.get("id")
            if not panel_id:
                raise ValueError(
                    f"POST /api/clips sin id: {str(created)[:200]}")
            bridge.upload_video(panel_id, final_path)
            if final_review.get("decision") == "aprobado":
                try:
                    bridge.preview_seen(panel_id)
                except Exception:  # noqa: BLE001 - no tumba
                    pass
            # Portada del payoff tras create/upload, best-effort:
            # nunca tumba el encolado ya hecho.
            _thumb = _viral.get("thumbnail_text")
            _upload_cover_best_effort(
                q, job, clip, bridge, panel_id, final_path,
                _thumb.strip() if isinstance(_thumb, str) else "",
                burn_info.get("payoff_s", _clip_payoff_s(clip)))
        except Exception as e:  # noqa: BLE001 - el panel no tumba
            # el job ni pierde el clip local (sigue en out_dir y
            # en el manifiesto).
            _log(f"Job #{job_id}: no se pudo subir el clip "
                 f"#{clip.get('n')} al panel ({e}); el clip queda "
                 "en local.")
            q.log(job_id, "panel_upload_failed",
                  f"clip #{clip.get('n')}: panel: no se pudo encolar "
                  f"({e})")
            failed += 1
            continue
        uploaded += 1
        _log(f"Job #{job_id}: clip #{clip.get('n')} en la Cola del "
             f"panel (id {panel_id}).")
        q.log(job_id, "panel_enqueued",
              f"clip #{clip.get('n')} -> panel id {panel_id} "
              f"({clip.get('file')})")
    return uploaded, failed


def process_job(q: Queue, job: dict, top_n: int = 5,
                timeout_s: int = DEFAULT_TIMEOUT_S, bridge=None):
    """Procesa un job: queued -> processing -> ready_for_review/failed/dead.

    Devuelve el estado final del job. ``bridge``: PanelBridge ya
    resuelto (tests) o None para resolverlo del entorno (C8: al
    terminar con éxito, los clips se suben a la Cola del panel).
    """
    job_id = job["id"]
    started = time.monotonic()
    q.set_state(job_id, "processing")
    q.log(job_id, "processing_started",
          f"worker pid={os.getpid()} top_n={top_n}")
    _log(f"Job #{job_id}: {job['vod_id']} ({job['platform']}, "
         f"lang={job['lang']}) -> processing")

    try:
        # 1. Metadatos del VOD (Kick): el semáforo los necesita.
        if job["platform"] == "kick":
            try:
                meta = _resolve_kick_metadata(job)
            except QueueError as e:
                msg = str(e)
                kind = ("transient" if msg.startswith("transient:")
                        else "permanent")
                return _fail(q, job, msg.split(":", 1)[1].strip(), kind,
                             started)
            q.set_state(job_id, "processing", **meta)
            _log(f"  VOD: {meta.get('vod_title', '')[:60]!r} | "
                 f"categoría={meta.get('vod_category')} | "
                 f"fecha={meta.get('vod_start_time')}")

        # 2. Correr auto_clips (sin LLM, sin tokens).
        try:
            rc, log_path = _run_auto_clips(job, top_n, timeout_s)
        except KillSwitchRaised:
            q.set_state(job_id, "queued")
            q.log(job_id, "paused_by_kill_switch",
                  "auto_clips interrumpido; el job vuelve a queued sin "
                  "gastar intento")
            _log(f"Job #{job_id}: pausado por kill-switch, vuelve a queued")
            raise
        except TimeoutError as e:
            return _fail_timeout(q, job, str(e), started)

        if rc != 0:
            tail = _read_tail(log_path)
            kind = classify_error(tail)
            return _fail(q, job,
                         f"auto_clips salió con código {rc}: "
                         f"{tail.strip()[-500:]}", kind, started)

        # 3. Validar lo que dejó auto_clips.
        manifest, problems = _validate_manifest(job["out_dir"])
        if problems:
            return _fail(q, job, "; ".join(problems), "permanent", started)

        # 3b. Sin momentos virales: auto_clips terminó bien (código 0)
        # pero ningún pico pasó el filtro previo. No es un fallo ni
        # gasta reintentos: el job sale de la cola de revisión como
        # rechazado, con el motivo explícito en el log y en `error`
        # (los descartados quedan en manifest.json). No va a
        # ready_for_review porque no hay nada que revisar.
        if manifest.get("status") == "sin_momentos_virales":
            n_desc = len(manifest.get("descartados") or [])
            msg = ("sin momentos virales: ningún pico pasó el filtro "
                   f"previo ({n_desc} descartado(s); ver 'descartados' "
                   "en manifest.json)")
            q.set_state(job_id, "rejected", error=msg, error_kind="no_viral")
            q.log(job_id, "no_viral_moments", msg)
            _log(f"Job #{job_id}: sin momentos virales — {msg}")
            return "rejected"

        manifest_path = os.path.join(job["out_dir"], "manifest.json")
        fresh = q.get_job(job_id)
        reds = check_semaphore(fresh | {"manifest_path": manifest_path},
                               manifest=manifest)
        q.set_state(job_id, "ready_for_review",
                    manifest_path=manifest_path, red_flags=reds,
                    error=None, error_kind=None)
        elapsed = time.monotonic() - started
        q.log(job_id, "ready_for_review",
              f"{len(manifest['clips'])} clip(s) en {elapsed:.0f}s; "
              f"rojos del semáforo: {len(reds)}")
        _log(f"Job #{job_id}: ready_for_review — "
             f"{len(manifest['clips'])} clip(s), {len(reds)} rojo(s), "
             f"{elapsed:.0f}s")
        for r in reds:
            _log(f"  rojo: {r}")
        # 4. PUBLICADOR ÚNICO (P0 #8, #64, 2026-11-21): los clips
        # ya NO se encolan en la cola local de publicación
        # (_enqueue_clips_for_publish, retirada): esa cola la
        # ejecutaba el publish loop --live por adapters directos
        # y duplicaba con el Worker. La única salida es la Cola
        # del panel (paso 5): el ciclo del Worker auto-encola los
        # clips aprobados y publica por sus adapters.
        # 5. A la Cola del panel (C8, auditoría 2026-11-19): solo
        # encolar para aprobación, NUNCA publicar. Un fallo aquí
        # no cambia el estado del job: los clips quedan en local
        # y el motivo queda en el log del job.
        try:
            n_up, n_fail = _upload_clips_to_panel(
                q, job, manifest, bridge=bridge)
            if n_up:
                _log(f"Job #{job_id}: {n_up} clip(s) subido(s) a la "
                     "Cola del panel")
            if n_fail:
                _log(f"Job #{job_id}: {n_fail} clip(s) NO subidos al "
                     "panel (ver log del job); quedan en local.")
        except Exception as e:  # noqa: BLE001 - el panel no tumba
            # un job que ya terminó bien.
            _log(f"Job #{job_id}: subida al panel falló ({e}); los "
                 "clips quedan en local.")
            q.log(job_id, "panel_upload_failed",
                  f"subida al panel falló: {e}")
        return "ready_for_review"
    except KillSwitchRaised:
        raise
    except Exception as e:  # no dejar el job colgado en processing
        return _fail(q, job, f"error inesperado del worker: {e}",
                     "permanent", started)


def _fail_timeout(q: Queue, job: dict, error: str, started: float):
    """Fallo por timeout: MÁXIMO 1 reintento por timeout.

    Un timeout no es un fallo transitorio cualquiera: si el mismo job
    ya tuvo un timeout antes (contado en su job_log), el segundo va
    directo a 'dead' en vez de reencolarse para siempre.
    """
    job_id = job["id"]
    attempts = job["attempts"] + 1
    elapsed = time.monotonic() - started
    timeouts = q.count_log(job_id, "timeout") + 1
    if timeouts > 1:
        q.set_state(job_id, "dead", attempts=attempts,
                    error=error, error_kind="timeout")
        q.log(job_id, "timeout",
              f"2º timeout en {elapsed:.0f}s: {error[:300]}")
        q.log(job_id, "dead",
              "timeout repetido (máx. 1 reintento por timeout)")
        _log(f"Job #{job_id}: dead (2º timeout, {attempts} intento(s)) — "
             f"{error[:200]}")
        return "dead"
    q.set_state(job_id, "queued", attempts=attempts,
                error=error, error_kind="timeout")
    q.log(job_id, "timeout",
          f"timeout en {elapsed:.0f}s (reintento 1/1 por timeout): "
          f"{error[:300]}")
    _log(f"Job #{job_id}: timeout, vuelve a queued "
         f"(reintento 1/1 por timeout, {attempts} intento(s)) — "
         f"{error[:200]}")
    return "queued"


def _fail(q: Queue, job: dict, error: str, kind: str, started: float):
    """Registra un fallo: reintento (transitorio, <3) o failed/dead."""
    job_id = job["id"]
    attempts = job["attempts"] + 1
    elapsed = time.monotonic() - started
    if kind == "transient" and attempts < MAX_ATTEMPTS:
        q.set_state(job_id, "queued", attempts=attempts,
                    error=error, error_kind=kind)
        q.log(job_id, "retry_queued",
              f"fallo transitorio ({attempts}/{MAX_ATTEMPTS}): {error[:300]}")
        _log(f"Job #{job_id}: fallo transitorio, vuelve a queued "
             f"({attempts}/{MAX_ATTEMPTS}) — {error[:200]}")
        return "queued"
    state = "dead" if kind == "transient" else "failed"
    q.set_state(job_id, state, attempts=attempts,
                error=error, error_kind=kind)
    q.log(job_id, state,
          f"{kind} tras {attempts} intento(s) en {elapsed:.0f}s: "
          f"{error[:300]}")
    _log(f"Job #{job_id}: {state} ({kind}, {attempts} intento(s)) — "
         f"{error[:200]}")
    return state


def retry_panel_uploads(q: Queue, bridge=None):
    """Reintenta la subida al panel de jobs en ready_for_review.

    Cubre el caso del run 44474668621: el job terminó bien pero la
    subida falló (HTTP 400 por game="Unknown") y, como el worker
    solo procesa jobs queued, esos clips quedaban en local para
    siempre. Los jobs ya subidos se saltan (log panel_enqueued);
    los fallidos se reintentan una vez por corrida. Devuelve
    (subidos, fallidos). Nunca tumba el worker.
    """
    try:
        jobs = q.list_jobs("ready_for_review")
    except Exception as e:  # noqa: BLE001 - lista de jobs
        _log(f"Reintento panel: no se pudo listar jobs ({e}).")
        return 0, 0
    if bridge is None:
        try:
            bridge = _resolve_panel_bridge()
        except Exception as e:  # noqa: BLE001 - config del panel
            _log(f"Reintento panel: puente no disponible ({e}).")
            return 0, 0
    if bridge is None:
        return 0, 0
    up = fail = 0
    for job in jobs:
        manifest_path = job.get("manifest_path")
        if not manifest_path or not os.path.isfile(manifest_path):
            # El manifiesto (y los MP4) murieron con el runner
            # anterior: no viajan en el artefacto de estado. Un job
            # varado en ready_for_review por una subida fallida se
            # reencola para recortarlo de nuevo, una sola vez (si
            # vuelve a fallar, queda varado con el motivo en el log
            # y no se reprocesa en bucle).
            job_id = job["id"]
            if (q.count_log(job_id, "panel_upload_failed") > 0
                    and q.count_log(job_id,
                                    "requeue_sin_manifiesto") == 0):
                q.set_state(job_id, "queued",
                            error=None, error_kind=None)
                q.log(job_id, "requeue_sin_manifiesto",
                      "manifiesto no disponible en este runner "
                      "(murió con el runner anterior); el job vuelve "
                      "a queued para recortarlo de nuevo")
                _log(f"Job #{job_id}: varado sin manifiesto, vuelve "
                     "a queued para recortarlo de nuevo.")
            continue
        try:
            with open(manifest_path, encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError) as e:
            _log(f"Reintento panel: manifiesto ilegible del job "
                 f"#{job['id']} ({e}).")
            continue
        n_up, n_fail = _upload_clips_to_panel(
            q, job, manifest, bridge=bridge)
        up += n_up
        fail += n_fail
    if up or fail:
        _log(f"Reintento panel: {up} clip(s) subido(s), "
             f"{fail} fallido(s).")
    return up, fail


def run_worker(db_path: str, once: bool = False, max_jobs: int | None = None,
               top_n: int = 5, timeout_s: int = DEFAULT_TIMEOUT_S) -> int:
    """Bucle principal. Devuelve 0 si terminó sin error, 1 si se pausó."""
    if kill_switch_active():
        _log("Kill-switch ACTIVO (queue.kill existe): el worker no arranca. "
             "Bórralo para reanudar.")
        return 1
    q = Queue(db_path)
    try:
        stale = q.requeue_stale_processing()
        if stale:
            _log(f"Recuperados {stale} job(s) en processing de un worker "
                 "muerto: vuelven a queued.")
        try:
            retry_panel_uploads(q)
        except Exception as e:  # noqa: BLE001 - reintento opcional
            _log(f"Reintento de subida al panel falló ({e}); se sigue.")
        done = 0
        while True:
            if kill_switch_active():
                _log("Kill-switch detectado: pausa. Bórralo para reanudar.")
                return 1
            job = q.next_queued()
            if job is None:
                _log("Cola vacía: nada que procesar.")
                return 0
            try:
                process_job(q, job, top_n=top_n, timeout_s=timeout_s)
            except KillSwitchRaised:
                return 1
            done += 1
            if once or (max_jobs is not None and done >= max_jobs):
                return 0
    finally:
        q.close()


def main(argv=None) -> int:
    p = argparse.ArgumentParser(
        description="Worker único de la cola: procesa jobs con auto_clips.py.")
    p.add_argument("--db", default=os.path.join(HERE, "queue.db"))
    p.add_argument("--once", action="store_true",
                   help="Procesa un solo job y sale")
    p.add_argument("--max-jobs", type=int, default=None)
    p.add_argument("--top-n", type=int, default=5,
                   help="Clips por VOD (se pasa a auto_clips.py)")
    p.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT_S,
                   help="Segundos máx. por job (default 7200)")
    args = p.parse_args(argv)
    install_stop_handlers()

    try:
        with single_instance_lock(WORKER_LOCK):
            _log(f"Worker arrancado (pid={os.getpid()}, db={args.db})")
            return run_worker(args.db, once=args.once,
                              max_jobs=args.max_jobs, top_n=args.top_n,
                              timeout_s=args.timeout)
    except RuntimeError:
        _log("Ya hay un worker corriendo (worker.lock bloqueado). "
             "Solo puede haber 1.")
        return 2


if __name__ == "__main__":
    # DEPRECADO (Fase 5.2): usa el CLI único. Se mantiene
    # como wrapper para no romper cron/scripts viejos.
    import sys as _sys
    print("aviso: worker.py está deprecado; usa `clipagent worker`",
          file=_sys.stderr)
    raise SystemExit(main())
