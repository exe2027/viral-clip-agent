#!/usr/bin/env python3
"""Copia la Cola de kaez del Worker viejo a la copia Vikingos.

Contexto (2026-11-30): el panel de kaez lee la copia Vikingos
(https://avc-kaez.vikingosfoodspa.workers.dev, D1 7ce9af3c, la
VIEJA, vacía: 0 clips), mientras los 84 clips de la Cola están
en la D1 nueva e3c4b231 del Worker viejo
(https://avc-kaez.clipsultravirales768.workers.dev). Orden del
usuario: NO re-apuntar workers.json al Worker viejo, SOLO subir
los 84 clips a la cola. Tampoco se migra la D1 entera ni se
tocan cuentas/credenciales cifradas.

Vía: la API del panel en ambos Workers, con el MISMO login de
kaez (funciona en los dos). Lectura: GET /api/clips (+
/api/influencers) en el viejo. Escritura: POST /api/influencers
(solo los que falten en destino) + POST /api/clips + PUT
/api/clips/:id/video (el MP4, cuando el clip de origen lo
tiene) en la copia Vikingos. Los clips ya publicados NO se
copian a la Cola (re-publicarían): solo se cuentan.

Credenciales SOLO por entorno (nunca en el repo ni en logs):
  PANEL_USERNAME / PANEL_PASSWORD (login kaez; el mismo en
    ambos Workers)
  PANEL_TENANT=kaez (obligatorio)
  SRC_BASE_URL (default: Worker viejo)
  DST_BASE_URL (default: copia Vikingos)
  OUT (ruta del informe JSON; default
    runs/copy-kaez-queue-<AAAAMMDD-HHMM>.json)

Fidelidad por clip: título, start/end, score entero, idioma,
game GTA VI, platforms, seo_title/description/tags, thumb_text,
subtitle_style, source_id, origin, subtitles_complete,
needs_human_transcription y el objeto `viral` entero (seo_scores,
viral_score, priority, quality_gate, hold_reason, seo_inputs...).
`source_key` NO se manda (2026-11-30): la D1 destino es la vieja
y no tiene esa columna (migración 0044 sin aplicar) — el Worker
la inserta como "" por su cuenta (db.ts createClip), así que
quitarla del payload NO basta por sí sola para el 500: hace
falta el fallback en el Worker o aplicar la 0044 en esa D1.
Dos concesiones documentadas, no atajos de puertas:
  - Si el SEO máximo medido es < 80, se manda seo_override=true
    SOLO para que el clip entre en la Cola como ya estaba en el
    origen; el gate de publicación (SEO >= 80) sigue frenándolo
    al publicar, igual que en el origen.
  - La columna `captions` no tiene escritura por API (ni POST ni
    PATCH la aceptan) y ningún gate la lee: queda vacía en la
    copia. El activo real (MP4 con subtítulos quemados) sí se
    copia, y subtitles_complete viaja con el clip.
  - El id numérico cambia (el destino asigna uno nuevo); el
    informe guarda el mapa viejo -> nuevo. Dedupe por
    (título, start_sec, end_sec, idioma): re-correr el script no
    duplica nada.

Salida: exit 0 si todo lo copiable quedó copiado (o ya estaba);
exit 1 si algún clip o MP4 falló (el motivo queda en el informe,
sin secretos). No publica nada.
"""
import json
import os
import sys
import tempfile
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from clipagent.panel_bridge import PanelBridge  # noqa: E402

SRC_DEFAULT = "https://avc-kaez.clipsultravirales768.workers.dev"
DST_DEFAULT = "https://avc-kaez.vikingosfoodspa.workers.dev"
MIN_VIRALITY = 45
MIN_SEO = 80

# Plataformas que POST /api/influencers acepta (Worker): cualquier
# otra (p. ej. facebook) da 400 y tumba la corrida. Esas filas se
# SALTAN y se registran como skipped, no como failed: el clip que
# las referencia igual se copia si su influencer ya existe en
# destino por otra plataforma, y si no, falla por su lado con su
# propio motivo (ver informe 2026-11-30: Rubius/facebook).
VALID_INFLUENCER_PLATFORMS = {"twitch", "youtube", "kick"}


def valid_influencer_platform(platform):
    return (platform or "").strip().lower() in VALID_INFLUENCER_PLATFORMS


# Solo estos handles pueden crearse activos con permiso (regla
# del Worker, POST /api/influencers). El resto se crea
# desactivado: basta para que POST /api/clips resuelva el handle.
ACTIVATABLE = {
    "rubius", "illojuan", "auronplay", "ibai", "thegrefg", "xokas",
    "djmariio", "knekro", "rdjavi", "westcol", "dasgasd3m",
    "arthurtv", "dylanpage", "bendadaonnn",
}


def norm_handle(handle):
    return (handle or "").strip().lstrip("@").lower()


def dedupe_key(clip):
    """Clave del momento (regla 2026-11-30 13:19): streamer +
    origen + ventana + idioma. Antes era por título, y dos
    títulos distintos del mismo momento se colaban. Si el clip
    no trae streamer, se cae al título (compat con colas viejas).
    """
    from .cross_tenant import clip_dict_to_key, moment_source
    handle = (clip or {}).get("streamer") or ""
    if handle:
        return clip_dict_to_key(clip)
    return (
        (clip.get("title") or "").strip().lower(),
        moment_source(clip.get("source_id"), clip.get("source_key")),
        int(clip.get("start_sec") or 0),
        int(clip.get("end_sec") or 0),
        (clip.get("language") or "es").strip().lower() or "es",
    )


def parse_platforms(clip):
    raw = clip.get("platforms")
    if isinstance(raw, list):
        return [str(p).strip() for p in raw if str(p).strip()]
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return []
        if isinstance(parsed, list):
            return [str(p).strip() for p in parsed if str(p).strip()]
    return []


def build_create_payload(clip, streamer_handle):
    """Payload POST /api/clips para recrear `clip` en otro panel.

    Levanta ValueError con el motivo si el clip no puede entrar
    (el llamador lo registra y sigue con el siguiente).
    """
    title = (clip.get("title") or "").strip()
    if not title:
        raise ValueError("sin título")
    platforms = parse_platforms(clip)
    if not platforms:
        raise ValueError("sin platforms")
    try:
        start_sec = int(clip["start_sec"])
        end_sec = int(clip["end_sec"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("start/end_sec inválidos")
    if end_sec <= start_sec:
        raise ValueError("end_sec <= start_sec")
    if end_sec - start_sec > 60:
        raise ValueError(f"duración {end_sec - start_sec}s > 60s")
    score = clip.get("score")
    if not isinstance(score, int) or score < 0:
        raise ValueError(f"score inválido: {score!r}")
    viral = clip.get("viral") or {}
    if not isinstance(viral, dict):
        viral = {}
    seo_scores = viral.get("seo_scores") or {}
    max_seo = None
    if isinstance(seo_scores, dict) and seo_scores:
        nums = [v for v in seo_scores.values()
                if isinstance(v, (int, float))]
        if nums:
            max_seo = max(nums)
    rescue = viral.get("rescue") or {}
    payload = {
        "title": title,
        "start_sec": start_sec,
        "end_sec": end_sec,
        "score": score,
        "language": (clip.get("language") or "es") or "es",
        "game": "GTA VI",
        "platforms": platforms,
        "seo_title": clip.get("seo_title") or "",
        "seo_description": clip.get("seo_description") or "",
        "seo_tags": clip.get("seo_tags") or "",
        "thumb_text": clip.get("thumb_text") or "",
        "subtitle_style": clip.get("subtitle_style") or "simple",
        # source_key NO se manda: la D1 destino (vieja) no tiene
        # esa columna (migración 0044 sin aplicar). El Worker la
        # inserta como "" por su cuenta; ver docstring del módulo.
        "origin": clip.get("origin") or "vod",
        "subtitles_complete": 1 if clip.get("subtitles_complete") else 0,
        "needs_human_transcription": 1 if clip.get(
            "needs_human_transcription") else 0,
        "viral": viral,
    }
    if clip.get("source_id") is not None:
        payload["source_id"] = clip["source_id"]
    if streamer_handle:
        payload["influencer_id"] = streamer_handle
    # Rescate por gritos: solo válido en la banda 40-44 con 2+
    # segundos de gritos y SEO >= 80; fuera de ahí el Worker lo
    # rechaza con 400, así que no se manda el flag.
    if (isinstance(rescue, dict)
            and MIN_VIRALITY - 5 <= score < MIN_VIRALITY
            and isinstance(rescue.get("shouts"), int)
            and rescue["shouts"] >= 2
            and max_seo is not None and max_seo >= MIN_SEO):
        payload["rescue"] = True
        payload["rescue_shouts"] = rescue["shouts"]
    elif score < MIN_VIRALITY:
        raise ValueError(
            f"score {score} < mínimo {MIN_VIRALITY} sin rescate válido")
    # SEO: si el máximo medido es < 80, el clip no entraría por
    # la puerta de creación; se fuerza SOLO la entrada en Cola
    # (ya estaba en la Cola de origen). Publicar sigue exigiendo
    # SEO >= 80 en el gate.
    if max_seo is not None and max_seo < MIN_SEO:
        payload["seo_override"] = True
    return payload


def missing_influencers(src_infs, dst_infs):
    """Influencers de origen que no existen en destino.

    Clave (handle normalizado, plataforma). Devuelve los dicts de
    origen tal cual (con handle, platform, url, language...).
    """
    dst_keys = {(norm_handle(i.get("handle") or i.get("name")),
                 (i.get("platform") or "").strip().lower())
                for i in dst_infs}
    out = []
    for inf in src_infs:
        key = (norm_handle(inf.get("handle") or inf.get("name")),
               (inf.get("platform") or "").strip().lower())
        if key not in dst_keys:
            out.append(inf)
    return out


def build_influencer_payload(inf):
    handle = (inf.get("handle") or inf.get("name") or "").strip()
    platform = (inf.get("platform") or "").strip().lower()
    url = (inf.get("url") or inf.get("profile_url") or "").strip()
    if not url.startswith("http"):
        # POST /api/influencers exige URL de perfil válida.
        url = f"https://www.twitch.tv/{norm_handle(handle)}"
    return {
        "handle": handle,
        "platform": platform,
        "url": url,
        "language": (inf.get("language") or "es") or "es",
        "permission": bool(inf.get("permission")),
        "active": bool(inf.get("active"))
        and norm_handle(handle) in ACTIVATABLE,
        "notes": (inf.get("notes") or "")[:2000],
        "game": "GTA VI",
    }


def copy_queue(src, dst, tmpdir):
    """Copia la Cola de src a dst. Devuelve el informe (dict)."""
    report = {
        "src": src.base_url,
        "dst": dst.base_url,
        "tenant": "kaez",
        "at": datetime.now(timezone.utc).isoformat(),
        "influencers": {"src": 0, "dst_before": 0, "created": 0,
                        "failed": [], "skipped": []},
        "queue": {"src": 0, "dst_before": 0, "created": 0,
                  "already_there": 0, "failed": []},
        "videos": {"with_mp4_src": 0, "copied": 0, "failed": [],
                   "without_mp4_src": 0},
        "published_src_not_copied": 0,
        "mapping": [],
    }
    src_infs = src.list_influencers()
    dst_infs = dst.list_influencers()
    report["influencers"]["src"] = len(src_infs)
    report["influencers"]["dst_before"] = len(dst_infs)
    handle_by_id = {}
    for inf in src_infs:
        if isinstance(inf.get("id"), int):
            handle_by_id[inf["id"]] = inf.get("handle") or inf.get("name")
    for inf in missing_influencers(src_infs, dst_infs):
        platform = (inf.get("platform") or "").strip().lower()
        if not valid_influencer_platform(platform):
            # Plataforma que el Worker no acepta (p. ej. facebook):
            # se salta, no se cuenta como fallo ni tumba la corrida.
            report["influencers"]["skipped"].append({
                "handle": inf.get("handle") or inf.get("name"),
                "platform": inf.get("platform"),
                "reason": "plataforma no aceptada por POST "
                          "/api/influencers (solo twitch/youtube/kick)",
            })
            continue
        try:
            created = dst.create_influencer(build_influencer_payload(inf))
            report["influencers"]["created"] += 1
            handle_by_id[inf.get("id")] = created.get("handle")
        except Exception as exc:  # noqa: BLE001 - se registra y se sigue
            report["influencers"]["failed"].append({
                "handle": inf.get("handle") or inf.get("name"),
                "platform": inf.get("platform"),
                "error": str(exc)[:300],
            })
    src_clips = src.list_clips()
    dst_clips = dst.list_clips()
    report["queue"]["src"] = len(src_clips)
    report["queue"]["dst_before"] = len(dst_clips)
    try:
        report["published_src_not_copied"] = len(src.list_published(500))
    except Exception:  # noqa: BLE001 - solo informativo
        report["published_src_not_copied"] = -1
    dst_keys = {dedupe_key(c) for c in dst_clips}
    for clip in src_clips:
        old_id = clip.get("id")
        key = dedupe_key(clip)
        if key in dst_keys:
            report["queue"]["already_there"] += 1
            continue
        streamer = handle_by_id.get(clip.get("influencer_id"))
        if not streamer:
            streamer = clip.get("streamer")
        try:
            payload = build_create_payload(clip, streamer)
        except ValueError as exc:
            report["queue"]["failed"].append({
                "old_id": old_id, "title": (clip.get("title") or "")[:80],
                "error": str(exc)[:300],
            })
            continue
        try:
            created = dst.create_clip(payload)
        except Exception as exc:  # noqa: BLE001 - se registra y se sigue
            report["queue"]["failed"].append({
                "old_id": old_id, "title": (clip.get("title") or "")[:80],
                "error": str(exc)[:300],
            })
            continue
        new_id = created.get("id")
        report["queue"]["created"] += 1
        dst_keys.add(key)
        report["mapping"].append({"old_id": old_id, "new_id": new_id,
                                  "title": (clip.get("title") or "")[:80]})
        if clip.get("video_r2_key"):
            report["videos"]["with_mp4_src"] += 1
            tmp_path = os.path.join(tmpdir, f"clip-{old_id}.mp4")
            try:
                src.download_video(old_id, tmp_path)
                dst.upload_video(new_id, tmp_path)
                report["videos"]["copied"] += 1
            except Exception as exc:  # noqa: BLE001 - fila copiada, MP4 no
                report["videos"]["failed"].append({
                    "old_id": old_id, "new_id": new_id,
                    "title": (clip.get("title") or "")[:80],
                    "error": str(exc)[:300],
                })
            finally:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        else:
            report["videos"]["without_mp4_src"] += 1
    return report


def main():
    username = os.environ.get("PANEL_USERNAME", "")
    password = os.environ.get("PANEL_PASSWORD", "")
    tenant = os.environ.get("PANEL_TENANT", "")
    if not username or not password:
        print("ERROR: faltan PANEL_USERNAME/PANEL_PASSWORD", file=sys.stderr)
        return 2
    if tenant != "kaez":
        print("ERROR: PANEL_TENANT debe ser kaez", file=sys.stderr)
        return 2
    src_url = os.environ.get("SRC_BASE_URL") or SRC_DEFAULT
    dst_url = os.environ.get("DST_BASE_URL") or DST_DEFAULT
    if src_url.rstrip("/") == dst_url.rstrip("/"):
        print("ERROR: SRC y DST son el mismo Worker", file=sys.stderr)
        return 2
    src = PanelBridge(base_url=src_url, username=username,
                      password=password, tenant="kaez")
    dst = PanelBridge(base_url=dst_url, username=username,
                      password=password, tenant="kaez")
    out = os.environ.get("OUT") or os.path.join(
        "runs", "copy-kaez-queue-"
        + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M") + ".json")
    with tempfile.TemporaryDirectory(prefix="kaez-copy-") as tmpdir:
        report = copy_queue(src, dst, tmpdir)
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    q = report["queue"]
    v = report["videos"]
    print(f"[copy-kaez] origen {q['src']} en Cola, destino tenía "
          f"{q['dst_before']}; creados {q['created']}, ya estaban "
          f"{q['already_there']}, fallidos {len(q['failed'])}")
    print(f"[copy-kaez] influencers creados "
          f"{report['influencers']['created']}, fallidos "
          f"{len(report['influencers']['failed'])}, saltados "
          f"(plataforma no aceptada) "
          f"{len(report['influencers']['skipped'])}")
    print(f"[copy-kaez] MP4: con vídeo en origen {v['with_mp4_src']}, "
          f"copiados {v['copied']}, fallidos {len(v['failed'])}, "
          f"sin MP4 en origen {v['without_mp4_src']}")
    print(f"[copy-kaez] publicados en origen (NO copiados a Cola): "
          f"{report['published_src_not_copied']}")
    print(f"[copy-kaez] informe: {out}")
    failed = (len(q["failed"]) + len(v["failed"])
              + len(report["influencers"]["failed"]))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
