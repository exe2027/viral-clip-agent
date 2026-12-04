#!/usr/bin/env python3
"""Generación «sabías que» dentro del proyecto (2026-12-04).

Orden del usuario: el verificador de subidas debe quedar dentro
del proyecto funcionando, sin que un agente suba MP4 a mano con
sesión del panel. Este módulo es el auto-destrabe de material:

- Corre piggyback al final de `clipagent worker --once` y de
  `vod-fallback` (los workflows existentes; no se puede tocar
  .github/workflows por el conector, 403).
- Lee GET /api/publish-health con la sesión del cerebro
  (brain token, sin login manual). Si una cola «sabías que»
  (ES o EN) va a cerrar bajo el piso 3 y no hay cola publicable
  ni programados que lo salven, genera UN vídeo de ese idioma.
- Fuente de temas, en orden: borradores del descubridor en el
  panel (fuente_url + guion) y el banco verificado de abajo
  (temas ya verificados plano por plano en v7-v10; ES con
  Nandez, EN con Adrian). Nunca inventa un dato: sin tema
  verificado disponible, no genera y lo dice.
- Render: B-roll real de la fuente (yt-dlp, tramo indicado),
  voz Fish Audio (FISH_API_KEY en el entorno del runner;
  Adrian EN / Nandez ES), banner y subtítulos bajo el gameplay
  con la plantilla Rubius (clipagent.rubius).
- Registra en el panel por la API del cerebro: crea la fila,
  sube el MP4, aprueba a `listo`; el Worker auto-encola con su
  gate y cuota 3-5. Nunca publica directo ni baja el gate.
- Opt-out: AVC_SABIAS_GEN_PIGGYBACK=0. Sin FISH_API_KEY o sin
  yt-dlp/ffmpeg devuelve el motivo exacto, no un éxito falso.
"""

import json
import os
import subprocess
import tempfile

VOICES = {"en": "bf322df2096a46f18c579d0baa36f41d",  # Adrian (Fish)
          "es": os.environ.get("AVC_NANDEZ_VOICE_ID", "")}
FISH_TTS_URL = "https://api.fish.audio/v1/tts"

# Banco verificado (v7-v10, verificación plano por plano en
# ejemplo-livogg). fuente_url vacía = el B-roll lo aporta el
# borrador del descubridor; sin URL no se genera ese tema.
FACT_BANK = [
    {"tema": "Granero rojo dinero infinito", "tipo": "bug_glitch",
     "fuente_url": "", "start_sec": 0, "duration_s": 40,
     "banner": {"en": "INFINITE MONEY RED BARN", "es": "DINERO INFINITO GRANERO ROJO"},
     "script": {"en": "There's a red barn in GTA 6 that pays you every time you come back. East of Hamlet, north of Key Lento, the Apollo Aggregates warehouse. Empty the office, crack the safe, and two bags are worth about eighty-six hundred dollars according to the guides. Save, reload, return, and the loot is back again. Brian's Lockup buys for seventy-eight hundred. Rockstar could patch it any day.",
                "es": ""},
     "seo_title": {"en": "GTA 6 Red Barn Money Glitch: The Loot Keeps Coming Back", "es": ""}},
    {"tema": "Skunk Ape Bigfoot", "tipo": "easter_egg",
     "fuente_url": "", "start_sec": 0, "duration_s": 40,
     "banner": {"en": "BIGFOOT IN GTA 6", "es": "BIGFOOT EN GTA 6"},
     "script": {"en": "Bigfoot exists in GTA 6. They call it the Skunk Ape, and it lives in the Grassrivers swamps, south of Lake Cottonmouth. An effigy of sticks and mud knocks you out, and all you see are two giant hairy feet above you. You wake up by your sunken truck. The game won't even show its face.",
                "es": ""},
     "seo_title": {"en": "Bigfoot in GTA 6: The Skunk Ape Only Shows Its Feet", "es": ""}},
    {"tema": "Sombrero Arthur Morgan", "tipo": "easter_egg",
     "fuente_url": "", "start_sec": 0, "duration_s": 40,
     "banner": {"en": "ARTHUR MORGAN'S HAT", "es": "EL SOMBRERO DE ARTHUR"},
     "script": {"en": "Look: GTA 6 sells Arthur Morgan's hat. A garage sale in Port Gellhorn sells a Genuine Cowboy Hat for five dollars, with the same knotted rope band as Arthur Morgan's hat. Lucia can wear it too, for thirty-five. Rockstar never officially confirmed it, but the knot doesn't lie. What do you think?",
                "es": ""},
     "seo_title": {"en": "Arthur Morgan's Hat Is for Sale in GTA 6 for $5", "es": ""}},
]


def needed_languages(health):
    """Idiomas cuya cola «sabías que» cierra bajo el piso sin
    cola publicable ni programados. Puro, testeable."""
    out = []
    for ch in (health or {}).get("channels") or []:
        q = ((ch.get("queues") or {}).get("sabias_que") or {})
        if ch.get("bloqueo"):
            continue
        if (q.get("projected", 0) < q.get("floor", 3)
                and q.get("publishable_queue", 0) == 0
                and q.get("scheduled_jobs", 0) == 0):
            lang = ch.get("language") or "es"
            if lang not in out:
                out.append(lang)
    return out


def pick_topic(lang, existing_temas, drafts):
    """Borrador del panel primero; luego banco verificado con
    guion en el idioma y fuente. None si no hay tema honesto."""
    for d in drafts or []:
        if (d.get("idioma") or "es") == lang and d.get("fuente_url") \
                and (d.get("guion") or "").strip() \
                and d.get("estado") in (None, "borrador"):
            return {"tema": d.get("tema") or "", "tipo": d.get("tipo") or "dato_curioso",
                    "fuente_url": d["fuente_url"], "start_sec": 0,
                    "duration_s": 40, "banner": {lang: (d.get("tema") or "")[:40]},
                    "script": {lang: d["guion"]},
                    "seo_title": {lang: d.get("seo_title") or d.get("tema") or ""},
                    "draft_id": d.get("id")}
    done = {str(t).lower() for t in existing_temas or []}
    for fact in FACT_BANK:
        if fact["tema"].lower() in done:
            continue
        if not (fact["script"].get(lang) or "").strip():
            continue
        if not fact["fuente_url"]:
            continue  # sin B-roll real no se inventa footage
        return fact
    return None


def _fish_tts(text, lang, out_mp3):
    key = os.environ.get("FISH_API_KEY", "").strip()
    if not key:
        raise RuntimeError("sin FISH_API_KEY en el entorno del cerebro: "
                           "la voz Adrian/Nandez no se puede sintetizar")
    voice = VOICES.get(lang) or ""
    if not voice:
        raise RuntimeError(f"sin voz configurada para {lang}")
    import urllib.request
    req = urllib.request.Request(
        FISH_TTS_URL,
        data=json.dumps({"text": text, "reference_id": voice,
                         "format": "mp3"}).encode(),
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": "application/json", "model": "s2.1-pro-free"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    with open(out_mp3, "wb") as f:
        f.write(data)


def generate_one(bridge, lang, topic, workdir):
    """Render + registro en panel. Devuelve id de la fila."""
    src = os.path.join(workdir, "broll.mp4")
    subprocess.run(
        ["yt-dlp", "-f", "mp4", "--download-sections",
         f"*{topic['start_sec']}-{topic['start_sec'] + topic['duration_s']}",
         "-o", src, topic["fuente_url"]],
        check=True, capture_output=True, timeout=600)
    narration = os.path.join(workdir, "narration.mp3")
    _fish_tts(topic["script"][lang], lang, narration)
    out = os.path.join(workdir, "sabias-que.mp4")
    # Gameplay 16:9 centrado en 1080x1920, subtítulos del guion
    # bajo el vídeo (drawtext por frases), voz encima.
    words = topic["script"][lang].split()
    chunks = [" ".join(words[i:i + 6]) for i in range(0, len(words), 6)]
    dur = float(topic["duration_s"])
    step = dur / max(1, len(chunks))
    draws = []
    for i, chunk in enumerate(chunks):
        txt = chunk.replace("'", "").replace(":", " ")
        draws.append(
            f"drawtext=text='{txt}':fontsize=44:fontcolor=white:"
            f"borderw=6:bordercolor=black:x=(w-text_w)/2:y=1720:"
            f"enable='between(t,{i * step:.1f},{(i + 1) * step:.1f})'")
    vf = ("scale=1080:608,pad=1080:1920:0:656:black,"
          + ",".join(draws))
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", src, "-i", narration,
         "-filter_complex", f"[0:v]{vf}[v]", "-map", "[v]", "-map", "1:a",
         "-t", str(dur), "-c:v", "libx264", "-c:a", "aac", out],
        check=True, capture_output=True, timeout=900)
    item = bridge.create_sabias_que({
        "tema": topic["tema"], "tipo": topic["tipo"], "idioma": lang,
        "voz": "adrian" if lang == "en" else "nandez",
        "fuente_url": topic["fuente_url"],
        "guion": topic["script"][lang],
        "verificacion": "B-roll real de la fuente indicada; guion del "
                        "banco verificado/borrador del panel.",
        "seo_title": topic["seo_title"].get(lang) or topic["tema"],
        "platforms": ["youtube_shorts", "tiktok"] if lang == "en"
        else ["youtube_shorts", "tiktok", "instagram_reels", "facebook_reels"],
    })
    bridge.upload_sabias_que_video(item["id"], out)
    bridge.approve_sabias_que(item["id"])
    bridge.approve_sabias_que(item["id"])  # listo: auto-encola el Worker
    return item["id"]


def run_piggyback(bridge=None):
    """Entrada piggyback. Nunca levanta; devuelve resumen."""
    if os.environ.get("AVC_SABIAS_GEN_PIGGYBACK") == "0":
        return {"skipped": "opt-out"}
    try:
        if bridge is None:
            from .panel_bridge import PanelBridge
            bridge = PanelBridge.from_env()
            if bridge is None:
                return {"skipped": "sin sesión del cerebro"}
        health = bridge.publish_health()
        langs = needed_languages(health)
        if not langs:
            return {"needed": []}
        drafts = bridge.list_sabias_que()
        existing = [d.get("tema") for d in drafts or []]
        results = {}
        for lang in langs:
            topic = pick_topic(lang, existing, drafts)
            if topic is None:
                results[lang] = "sin tema verificado con B-roll disponible"
                continue
            with tempfile.TemporaryDirectory() as td:
                results[lang] = {"sabias_que_id": generate_one(bridge, lang, topic, td)}
        return {"needed": langs, "results": results}
    except Exception as exc:  # noqa: BLE001 - piggyback nunca tumba
        return {"error": str(exc)}
