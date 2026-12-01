#!/usr/bin/env python3
"""Solapamiento ENTRE tenants: ¿qué momentos están hoy en las
dos colas (seba y kaez)?

Regla del usuario 2026-11-30 13:19: ningún vídeo (clip ni
"sabías que") puede publicarse en las dos cuentas. Este script
lista la Cola + publicados de los dos tenants vía panel/Worker
API (nunca por D1 directo, que da 403) y compara por la clave de
momento (clipagent/cross_tenant.py).

Uso (con las credenciales de los dos tenants en el entorno):
  PANEL_BASE_URL=https://avc.vikingosfoodspa.workers.dev \\
  PANEL_TENANT=sebastian PANEL_USERNAME=seba PANEL_PASSWORD=... \\
  PANEL_OTHER_BASE_URL=https://avc-kaez.vikingosfoodspa.workers.dev \\
  PANEL_OTHER_TENANT=kaez PANEL_OTHER_USERNAME=kaez \\
  PANEL_OTHER_PASSWORD=... \\
  python3 -m clipagent.check_cross_tenant_overlap [--json]

Sin credenciales no se puede: el script sale con código 2 y el
motivo (las APIs devuelven 401 sin sesión). La clave nunca se
escribe en ningún archivo ni en la salida.

Salida: nº de momentos solapados (clip) y de fuentes solapadas
("sabías que"), con id y título en cada tenant. Esos solapados
NO deben publicarse en los dos: el primero que lo publicó se
queda, el otro se archiva/borra en el panel.
"""
import argparse
import json
import os
import sys

from .cross_tenant import (
    clip_dict_to_key,
    find_sabias_que_duplicate,
    moments_overlap,
    norm_source_url,
)


def _bridge_from_env(prefix):
    from .panel_bridge import PanelBridge
    base = os.environ.get(prefix + "BASE_URL", "").strip()
    tenant = os.environ.get(prefix + "TENANT", "").strip()
    username = os.environ.get(prefix + "USERNAME", "").strip()
    password = os.environ.get(prefix + "PASSWORD", "")
    brain_token = os.environ.get(prefix + "BRAIN_TOKEN", "").strip()
    if not base or not tenant:
        return None, f"sin {prefix}BASE_URL / {prefix}TENANT"
    if not username and not brain_token:
        return None, f"sin credenciales del tenant ({prefix}USERNAME/PASSWORD o {prefix}BRAIN_TOKEN)"
    return PanelBridge(base_url=base, username=username or None,
                       password=password or None,
                       brain_token=brain_token or None,
                       tenant=tenant), ""


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true",
                        help="salida en JSON")
    args = parser.parse_args(argv)
    own, motivo = _bridge_from_env("PANEL_")
    if own is None:
        print(f"no se puede verificar: {motivo}", file=sys.stderr)
        return 2
    other, motivo = _bridge_from_env("PANEL_OTHER_")
    if other is None:
        print(f"no se puede verificar: {motivo}", file=sys.stderr)
        return 2
    try:
        own_clips = list(own.list_clips() or [])
        own_clips += list(own.list_published(limit=500) or [])
        other_clips = list(other.list_clips() or [])
        other_clips += list(other.list_published(limit=500) or [])
        own_sq = list(own.list_sabias_que() or [])
        other_sq = list(other.list_sabias_que() or [])
    except Exception as exc:  # noqa: BLE001 - motivo claro, sin traceback
        print(f"no se pudo leer una de las colas: {exc}", file=sys.stderr)
        return 2
    overlaps = []
    for clip in own_clips:
        try:
            key = clip_dict_to_key(clip)
        except (TypeError, ValueError):
            continue
        for other_clip in other_clips:
            try:
                other_key = clip_dict_to_key(other_clip)
            except (TypeError, ValueError):
                continue
            if moments_overlap(key, other_key):
                overlaps.append({
                    "tipo": "clip",
                    "streamer": clip.get("streamer"),
                    "ventana": [clip.get("start_sec"),
                                clip.get("end_sec")],
                    "idioma": clip.get("language"),
                    "propio": {"id": clip.get("id"),
                               "titulo": clip.get("title")},
                    "otro": {"id": other_clip.get("id"),
                             "titulo": other_clip.get("title")},
                })
                break
    sq_overlaps = []
    for item in own_sq:
        dup = find_sabias_que_duplicate(
            item.get("fuente_url") or "", item.get("idioma") or "es",
            other_sq)
        if dup is not None:
            sq_overlaps.append({
                "tipo": "sabias_que",
                "fuente_url": norm_source_url(item.get("fuente_url")),
                "idioma": item.get("idioma"),
                "propio": {"id": item.get("id"),
                           "tema": item.get("tema")},
                "otro": {"id": dup.get("id"), "tema": dup.get("tema")},
            })
    report = {
        "clips_propio": len(own_clips),
        "clips_otro": len(other_clips),
        "sabias_que_propio": len(own_sq),
        "sabias_que_otro": len(other_sq),
        "solapados_clips": overlaps,
        "solapados_sabias_que": sq_overlaps,
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Cola+publicados propio: {len(own_clips)} clips, "
              f"{len(own_sq)} sabías que")
        print(f"Cola+publicados otro: {len(other_clips)} clips, "
              f"{len(other_sq)} sabías que")
        print(f"Momentos solapados (clips): {len(overlaps)}")
        for o in overlaps:
            print(f"  - {o['streamer']} {o['ventana']} {o['idioma']}: "
                  f"propio #{o['propio']['id']} "
                  f"«{(o['propio']['titulo'] or '')[:60]}» vs otro "
                  f"#{o['otro']['id']} "
                  f"«{(o['otro']['titulo'] or '')[:60]}»")
        print(f"Fuentes solapadas (sabías que): {len(sq_overlaps)}")
        for o in sq_overlaps:
            print(f"  - {o['fuente_url']} ({o['idioma']}): propio "
                  f"#{o['propio']['id']} vs otro #{o['otro']['id']}")
        if overlaps or sq_overlaps:
            print("ACCIÓN: esos solapados NO deben publicarse en "
                  "los dos; el primero que lo publicó se queda y "
                  "el otro se archiva en el panel.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
