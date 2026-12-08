#!/usr/bin/env python3
"""Loop de revalidación + backfill de SEO (2026-11-24, auto-seo).

Cada corrida revisa la Cola del panel y deja listos los clips que
quedaron a medias: los que llegaron sin SEO (el scorer falló o son
anteriores al cambio) y los que quedaron en `pendiente_revision`
(Gemini caído al validar) o sin veredicto (el camino VOD no lo
mandaba antes de este cambio). Escribe de vuelta a D1 con PATCH;
nunca publica ni encola (eso lo hace el ciclo del Worker con
`auto_publish_top`).

Por corrida (tope 15, listos salvo SEO/veredicto primero; dentro
de cada grupo, orden de la Cola: LIVE, manual_rank, score desc,
created_at asc):
1. Candidatos: clips con `quality_gate` en (None, pendiente_revision)
   O sin `seo_scores` en alguna plataforma. Los `rechazado` NO se
   tocan. Un clip con `seo_scores` ya puesto NO se re-puntúa y un
   clip con veredicto ya puesto NO se re-valida (cada escritor solo
   escribe lo que el otro no escribió: no solapa con el trabajo
   manual en curso).
2. Anti-atasco: se salta los candidatos con un evento de tracking
   `revalidado` en las últimas 24 h (si Gemini cae varios días, los
   mismos 10 más antiguos no se reprocesarían en cada corrida).
3. SEO que falta: con `seo_inputs` guardados reproduce el score
   EXACTO del corte (`backfill_exacto`); sin ellos, aproximado con
   hashtags del juego (exactos), visible=None (coherencia 80,
   conservador), game_verified=True (`backfill_aproximado`). Sin MP4
   y sin Gemini.
4. Veredicto que falta o pendiente: descarga el MP4, transcribe a
   SRT (reutiliza `transcribe_clip_to_srt` de validate_all), corre
   `validate_final_clip` + `build_quality_gate` y hace PATCH con el
   veredicto. Se escribe SIEMPRE el veredicto v2 (también
   pendiente/rechazado): la retención y su motivo quedan visibles
   en el panel y el anti-atasco de 24 h evita reprocesar el mismo
   clip en cada corrida. NO se llama a `preview_seen`: el gate pasa
   por el veredicto solo.
5. Cada intento deja un evento `revalidado` en el tracking del clip
   y un `worker_event`; nunca levanta por un clip.

Orden de estreno (spec 2026-11-24): el workflow nace solo con
`workflow_dispatch` y su primera corrida manual es DESPUÉS de que
Fix 3 esté desplegado (si corriera antes, podría grabar `rechazado`
por el falso positivo de `subtitulos_una_palabra`).
"""

import argparse
import json
import os
import sys
import tempfile
import time

from .final_review import transcript_text_for_srt, validate_final_clip
from .metadata import game_hashtags_tags
from .panel_bridge import PanelBridge
from .quality_gate import build_quality_gate
from .seo_score import score_all_platforms
from .validate_all import transcribe_clip_to_srt

PLATFORMS = ["youtube_shorts", "tiktok", "instagram_reels",
             "facebook_reels"]
MAX_CLIPS_PER_RUN = 15
RETRY_COOLDOWN_S = 24 * 3600
# Paso nuevo para el gate v2: los eventos "revalidado" de
# antes no retrasan la limpieza de la cola vieja.
STEP_REVALIDADO = "revalidado_gate_v2"


def _viral(clip):
    raw = clip.get("viral") or {}
    return raw if isinstance(raw, dict) else {}


def _seo_scores(clip):
    scores = _viral(clip).get("seo_scores") or {}
    if not isinstance(scores, dict):
        return {}
    return {p: s for p, s in scores.items()
            if isinstance(s, (int, float))}


def _missing_seo_platforms(clip):
    scores = _seo_scores(clip)
    # EN solo publica TikTok+YouTube: exigir SEO IG/FB retenía
    # clips EN para siempre (auditoría 2026-12-04).
    platforms = (["youtube_shorts", "tiktok"]
                 if str(clip.get("language") or "es").lower() == "en"
                 else PLATFORMS)
    return [p for p in platforms if p not in scores]


def _gate_decision(clip):
    gate = _viral(clip).get("quality_gate") or {}
    return gate.get("decision") if isinstance(gate, dict) else None


def _is_sabias_que(clip):
    viral = _viral(clip)
    return (clip.get("origin") == "sabias_que"
            or viral.get("job_type") == "sabias_que")


def _has_hard_gate_v2(clip):
    """True si ya tiene verificación visual+caption v2 escrita
    (pase o no: un rechazado v2 ya está retenido con motivo)."""
    gate = _viral(clip).get("quality_gate") or {}
    if not isinstance(gate, dict):
        return False
    # Espejo del gate: presente-pero-falso NO es verificado.
    # Antes un caption_verificado=false salía de _needs_work
    # para siempre y el Worker lo retenía invisible.
    return ((gate.get("gate_version") or 0) >= 2
            and gate.get("contenido_principal") == "gameplay"
            and gate.get("gameplay_verificado") is True
            and gate.get("caption_verificado") is True)


def _is_juez_pendiente(clip):
    """True si el clip espera al juez: veredicto con el marcador
    juez_pendiente, o pendiente_revision sin verificación v2
    (veredictos viejos sin marcador, como 211/219: equivalen al
    carril sin necesitar backfill; al re-juzgarse adquieren el
    marcador real)."""
    gate = _viral(clip).get("quality_gate") or {}
    if not isinstance(gate, dict):
        return False
    if gate.get("juez_pendiente") is True:
        return True
    return (gate.get("decision") == "pendiente_revision"
            and not _has_hard_gate_v2(clip))


def _needs_work(clip):
    """True si el clip necesita SEO y/o revalidación.

    Gate 2026-12-03: TODOS los clips normales no publicados sin
    verificación v2 son candidatos (aprobados/observados/preview
    de la cola vieja incluidos). Los «sabías que» van por su ruta.
    """
    if clip.get("status") == "publicado":
        return False
    if _missing_seo_platforms(clip):
        return True
    if _is_sabias_que(clip):
        return False
    gate = _viral(clip).get("quality_gate") or {}
    if (isinstance(gate, dict) and (gate.get("gate_version") or 0) >= 2
            and gate.get("decision") == "rechazado"):
        return False  # rechazado v2: cerrado con motivo
    return not _has_hard_gate_v2(clip)


def _numeric(value):
    """El número o None (los booleanos no son score/rank)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def _is_ready(clip):
    """True si el clip está listo salvo SEO/veredicto (F5): tiene
    MP4 en R2 (`video_r2_key` no vacío), subtítulos completos, no
    está publicado, `score >= 45` y necesita SEO o veredicto según
    `_needs_work`."""
    if not clip.get("video_r2_key"):
        return False
    if clip.get("subtitles_complete") != 1:
        return False
    if clip.get("status") == "publicado":
        return False
    score = _numeric(clip.get("score"))
    if score is None or score < 45:
        return False
    return _needs_work(clip)


def _candidate_key(clip):
    """Orden F5: listos primero; dentro de cada grupo, el orden de
    la Cola en la aproximación disponible en Python (listQueueClips,
    db.ts:1675, SIN el boost de clip_stats que el endpoint no
    expone): LIVE primero, luego `manual_rank` (NULL al final),
    luego `score` descendente, luego `created_at` ascendente."""
    ready = 0 if _is_ready(clip) else 1
    # Juez pendiente primero (2026-12-08): un clip que espera al
    # juez se re-juzga antes que el resto — cuando Gemini vuelve,
    # estos son los que pueden salir hoy. Después, los publicables
    # (2026-12-04): un aprobado/observado sin v2 puede salir hoy
    # tras revalidar; un rechazado viejo solo confirma su retención.
    # Sin esto, los rechazados con score alto consumían la tanda y
    # ningún canal recibía material.
    decision = _gate_decision(clip)
    if _is_juez_pendiente(clip):
        decision_key = 0
    elif decision in ("aprobado", "observado"):
        decision_key = 1
    else:
        decision_key = 2
    live = 0 if clip.get("origin") == "live" else 1
    rank = _numeric(clip.get("manual_rank"))
    rank_key = (0, rank) if rank is not None else (1, 0)
    score = _numeric(clip.get("score"))
    score_key = -score if score is not None else float("inf")
    created = _numeric(clip.get("created_at"))
    clip_id = _numeric(clip.get("id"))
    return (ready, decision_key, live, rank_key, score_key,
            created if created is not None else 0,
            clip_id if clip_id is not None else 0)


def _recently_attempted(bridge, clip_id, now_ms):
    """True si el clip tiene un `revalidado` en las últimas 24 h."""
    try:
        events = bridge.list_clip_events(clip_id) or []
    except Exception:  # noqa: BLE001 - sin lectura no se salta
        return False
    cutoff = now_ms - RETRY_COOLDOWN_S * 1000
    for event in events:
        event = event or {}
        if event.get("step") != STEP_REVALIDADO:
            continue
        at = event.get("at")
        if isinstance(at, (int, float)) and at > cutoff:
            return True
    return False


def _seo_inputs_exact(clip):
    """Entradas exactas del corte, si el clip las guarda."""
    inputs = _viral(clip).get("seo_inputs")
    if not isinstance(inputs, dict):
        return None
    if not isinstance(inputs.get("hashtags"), list):
        return None
    return inputs


def _seo_inputs_approx(clip):
    """Entradas aproximadas (clip anterior al cambio): hashtags del
    juego (exactos), visible desconocido (coherencia 80,
    conservador), juego verificado (los clips del cerebro pasaron
    el chequeo de juego GTA VI)."""
    game = clip.get("game") or "GTA 6"
    hashtags, _tags = game_hashtags_tags(game)
    return {
        "hashtags": list(hashtags),
        "visible": None,
        "game_verified": True,
        "keyword": game,
        "lang": clip.get("language") or "es",
    }


def _tags_of(clip):
    tags = clip.get("seo_tags") or []
    if isinstance(tags, str):
        return [t.strip() for t in tags.split(",") if t.strip()]
    return list(tags) if isinstance(tags, list) else []


def _backfill_seo(bridge, clip, dry_run=False):
    """Puntúa el SEO que falta y lo escribe. Devuelve
    (n_plataformas_escritas, fuente). Sin MP4 y sin Gemini."""
    missing = _missing_seo_platforms(clip)
    if not missing:
        return 0, None
    exact = _seo_inputs_exact(clip)
    if exact is not None:
        inputs = exact
        source = "backfill_exacto"
    else:
        inputs = _seo_inputs_approx(clip)
        source = "backfill_aproximado"
    scores = score_all_platforms({
        "title": clip.get("seo_title") or clip.get("title"),
        "description": clip.get("seo_description") or "",
        "tags": _tags_of(clip),
        "thumbnail_text": clip.get("thumb_text") or "",
        "hashtags": inputs.get("hashtags") or [],
        "game_verified": inputs.get("game_verified"),
        "visible": inputs.get("visible"),
        "lang": inputs.get("lang") or clip.get("language") or "es",
        "keyword": inputs.get("keyword") or "GTA 6",
    })
    patch = {}
    for platform in missing:
        entry = (scores or {}).get(platform) or {}
        value = entry.get("score") if isinstance(entry, dict) else None
        if isinstance(value, (int, float)):
            patch[platform] = value
    if not patch:
        return 0, source
    if not dry_run:
        bridge.update_clip(clip["id"], {
            "seo_scores": patch,
            "viral": {"seo_source": source},
        })
    return len(patch), source


def _revalidate_one(bridge, clip, cfg, workdir, validate_fn=None,
                    transcribe_fn=None, dry_run=False):
    """Valida UN clip sin veredicto o pendiente. Devuelve
    (decision_nueva, motivo). Nunca levanta por un clip: un fallo
    de descarga o del validador devuelve ("error", motivo)."""
    validate_fn = validate_fn or validate_final_clip
    transcribe_fn = transcribe_fn or transcribe_clip_to_srt
    dest = os.path.join(workdir, f"clip_{clip['id']}.mp4")
    try:
        path = bridge.download_video(clip["id"], dest)
    except Exception as exc:  # noqa: BLE001 - sin MP4 no se valida
        return "error", f"sin MP4 ({exc})"
    srt_path = None
    try:
        srt_path = transcribe_fn(
            path, workdir, clip["id"], clip.get("language") or "es")
    except Exception:  # noqa: BLE001 - sin SRT se valida igual
        srt_path = None
    transcript_text = transcript_text_for_srt(srt_path)
    if not transcript_text and srt_path:
        # transcribe_clip_to_srt no escribe .transcript.json:
        # el texto sale del propio SRT (sin marcas de tiempo).
        try:
            lines = []
            for line in open(srt_path, encoding="utf-8"):
                line = line.strip()
                if not line or line.isdigit() or "-->" in line:
                    continue
                lines.append(line)
            transcript_text = " ".join(lines)
        except OSError:
            transcript_text = ""
    viral = _viral(clip)
    try:
        result = validate_fn(
            path, clip.get("seo_title") or clip.get("title") or "",
            transcript_text=transcript_text,
            description=clip.get("seo_description") or "",
            plantilla=clip.get("plantilla") or viral.get("plantilla"),
            avatar=bool(viral.get("avatar")),
            cfg=cfg, srt_path=srt_path)
    except Exception as exc:  # noqa: BLE001 - el validador promete
        # no lanzar; si lo hace, es error, no un pasa.
        return "error", f"el validador lanzó: {exc}"
    gate = build_quality_gate(
        result, thumbnail_text=clip.get("thumb_text"),
        no_speech=False)
    # Juez pendiente (2026-12-08): se conserva la primera marca
    # (juez_pendiente_desde) del veredicto anterior para que el
    # reloj del fallo abierto opcional no se reinicie en cada
    # corrida.
    _old_gate = _viral(clip).get("quality_gate") or {}
    if (isinstance(_old_gate, dict) and gate.get("juez_pendiente")
            and _old_gate.get("juez_pendiente_desde")):
        gate["juez_pendiente_desde"] = _old_gate["juez_pendiente_desde"]
    decision = gate.get("decision") or "pendiente_revision"
    # Se escribe SIEMPRE el veredicto v2 (también pendiente/
    # rechazado): la retención y su motivo quedan visibles en el
    # panel y publishGate lo exige. El anti-atasco de 24 h evita
    # reprocesar el mismo clip en cada corrida.
    if not dry_run:
        bridge.update_clip(clip["id"], {"viral": {"quality_gate": gate}})
    return decision, gate.get("motivo") or ""


def run(bridge, cfg=None, limit=MAX_CLIPS_PER_RUN, workdir=None,
        now_ms=None, validate_fn=None, transcribe_fn=None,
        dry_run=False):
    """Una corrida del loop. Devuelve el resumen (dict). Nunca
    levanta por un clip; un fallo de infraestructura (sin Cola)
    sí levanta."""
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    workdir = workdir or tempfile.mkdtemp(prefix="revalidate-")
    clips = bridge.list_clips() or []
    candidates = [c for c in clips if _needs_work(c)]
    candidates.sort(key=_candidate_key)
    # Estratificado por idioma (2026-12-04): sin esto, la cola ES
    # (más grande y con score) consumía todas las tandas y los EN
    # nunca obtenían veredicto v2. Round-robin ES/EN/otros
    # preservando el orden interno de cada idioma.
    by_lang = {}
    for c in candidates:
        by_lang.setdefault(str(c.get("language") or "es").lower(),
                           []).append(c)
    if len(by_lang) > 1:
        ordered = []
        langs = sorted(by_lang, key=lambda lang: (lang not in ("es", "en"), lang))
        while any(by_lang.values()):
            for lang in langs:
                if by_lang[lang]:
                    ordered.append(by_lang[lang].pop(0))
        candidates = ordered
    summary = {"revisados": 0, "seo_rellenados": 0, "veredictos": 0,
               "saltados": 0, "errores": [], "clips": []}
    for clip in candidates:
        if summary["revisados"] >= limit:
            break
        clip_id = clip.get("id")
        if _recently_attempted(bridge, clip_id, now_ms):
            summary["saltados"] += 1
            continue
        detail = {"id": clip_id, "title": clip.get("title") or ""}
        try:
            n_seo, source = _backfill_seo(bridge, clip, dry_run=dry_run)
            detail["seo"] = {"plataformas": n_seo, "fuente": source}
            summary["seo_rellenados"] += n_seo
        except Exception as exc:  # noqa: BLE001 - un clip no tumba
            detail["seo"] = {"error": str(exc)}
            summary["errores"].append(
                f"clip {clip_id}: SEO falló ({exc})")
        if not _is_sabias_que(clip) and not _has_hard_gate_v2(clip):
            decision, motivo = _revalidate_one(
                bridge, clip, cfg, workdir,
                validate_fn=validate_fn, transcribe_fn=transcribe_fn,
                dry_run=dry_run)
            detail["veredicto"] = decision
            detail["motivo"] = motivo
            if decision in ("aprobado", "observado", "rechazado",
                            "pendiente_revision"):
                summary["veredictos"] += 1
            elif decision == "error":
                summary["errores"].append(
                    f"clip {clip_id}: validación falló ({motivo})")
        summary["revisados"] += 1
        summary["clips"].append(detail)
        if not dry_run and detail.get("veredicto") != "error":
            try:
                bridge.tracking_step(
                    clip_id, STEP_REVALIDADO,
                    f"revalidación automática: SEO {detail.get('seo')} "
                    f"veredicto {detail.get('veredicto')}",
                    estado=("fallido" if summary["errores"] and
                            detail.get("veredicto") == "error"
                            else "completado"))
            except Exception:  # noqa: BLE001 - el tracking no tumba
                pass
            try:
                bridge.report_event(
                    "revalidado",
                    f"clip {clip_id} «{clip.get('title') or ''}»: "
                    f"SEO {detail.get('seo')} "
                    f"veredicto {detail.get('veredicto')}")
            except Exception:  # noqa: BLE001 - el evento no tumba
                pass
    return summary


PIGGYBACK_LIMIT = 5


def run_piggyback(limit=PIGGYBACK_LIMIT):
    """Revalidación enganchada a una corrida del cerebro que YA
    corre (2026-12-03): el workflow cerebro-revalidate.yml local
    no se puede subir por el conector (403, permiso workflows),
    así que la revalidación no puede depender de actualizarlo.
    El cerebro diario (panel-daily/panel-start, workflow ya en
    GitHub) ejecuta `clipagent worker --once`; al terminar, esta
    pasada acotada revalida hasta `limit` clips sin gate v2 con
    la misma sesión del panel de la corrida. El dispatch
    panel-revalidate del Worker (cada 6 h) sigue como vía extra
    con la versión del workflow que ya está en GitHub, que corre
    este mismo código desde main. Nunca levanta: sin panel o con
    AVC_REVALIDATE_PIGGYBACK=0 devuelve None y el cerebro sigue.
    Fail-closed por clip: sin verificación v2 el clip queda
    retenido por publishGate, nunca se publica por esta vía."""
    if os.environ.get("AVC_REVALIDATE_PIGGYBACK") == "0":
        return None
    try:
        bridge = PanelBridge.from_env()
        if bridge is None:
            return None
        from .config import load_config
        cfg = load_config()
        with tempfile.TemporaryDirectory(
                prefix="revalidate-piggyback-") as workdir:
            return run(bridge, cfg=cfg, limit=limit, workdir=workdir)
    except Exception as exc:  # noqa: BLE001 - nunca tumba el cerebro
        return {"error": str(exc)}


def main(argv=None):
    """CLI: python -m clipagent.revalidate_pending [--limit N]
    [--dry-run]. La sesión del panel sale de `panel_credentials`
    (bootstrap del workflow), nunca de secretos en el repo."""
    parser = argparse.ArgumentParser(
        description="Revalida clips pendientes y rellena el SEO "
                    "que falta en la Cola del panel.")
    parser.add_argument("--limit", type=int, default=MAX_CLIPS_PER_RUN,
                        help="Máximo de clips por corrida")
    parser.add_argument("--dry-run", action="store_true",
                        help="Lista candidatos sin escribir nada")
    args = parser.parse_args(argv)
    bridge = PanelBridge.from_env()
    if bridge is None:
        print("ERROR: sin panel (PANEL_TENANT/PANEL_BASE_URL): "
              "dispara desde el panel con Iniciar.", file=sys.stderr)
        return 2
    try:
        from .config import load_config
        cfg = load_config()
    except Exception as exc:
        print(f"ERROR: sin config.yaml válido: {exc}", file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix="revalidate-") as workdir:
        summary = run(bridge, cfg=cfg, limit=args.limit,
                      workdir=workdir, dry_run=args.dry_run)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
