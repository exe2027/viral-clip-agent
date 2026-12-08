"""Validación final del preview con Gemini (2026-11-18).

Reemplaza al preview humano obligatorio: antes de encolar un clip
al panel (LIVE) o a publicar (VOD), Gemini VE el MP4 final ya
renderizado — 4 fotogramas en varios tiempos — y lo valida con un
prompt de juez visual estricto.

Diferencia con ``clipagent/review.py`` (juez pre-render): aquella
revisión puntúa la viralidad de un pico ANTES de gastar render,
con fotogramas de la ventana + transcripción. Esta valida el
producto final DESPUÉS del render: layout split, webcam, título,
subtítulos quemados, barras negras y coherencia con la
transcripción. Un clip puede tener viralidad 60 y aun así salir
mal cortado; eso es lo que frena aquí.

Decisiones (``decision``):
- ``aprobado``: Gemini vio el vídeo y todos los criterios pasan.
- ``rechazado``: Gemini vio el vídeo y algún criterio duro falla.
  El clip NO se encola ni se publica; queda registrado con motivos.
- ``observado`` (2026-11-19, ORDEN DEL USUARIO: MODO OBSERVACIÓN
  POR DEFECTO hasta calibrar con 10-20 clips reales): Gemini vio
  el vídeo y algún criterio falla, pero el veredicto SOLO SE
  REGISTRA, no bloquea nada: el clip se encola y se publica como
  si hubiera pasado, con los scores y fallos guardados para la
  calibración. Para volver a bloquear hay que poner explícito
  ``FINAL_REVIEW_OBSERVE_ONLY=0`` o
  ``cfg["final_review"]["observe_only"] = False``. Sin calibración
  real no se vuelve a bloquear: el validador sin calibrar tumbó
  los 3 clips en vivo de la 01:08 (webcam 0.0 en los tres) y la
  Cola se quedó seca.
- ``pendiente_revision``: Gemini NO pudo validar (sin key, error
  de red, JSON inválido, sin fotogramas). El clip NO se aprueba
  nunca por esta vía: va a la Cola del panel para revisión humana
  y, en VOD, su job de publicar se encola en modo ``draft`` (nunca
  ``api``). No inventar una aprobación.
- ``desactivada``: la validación está apagada EXPLÍCITAMENTE
  (``FINAL_REVIEW_ENABLED=0`` / ``cfg["final_review"]["enabled"]
  = False``). Por defecto está ENCENDIDA (orden del usuario
  2026-11-18 22:57, 100% automático). No hay veredicto; el flujo
  sigue como antes.

Reglas:
- $0: mismo cliente Gemini Flash-Lite por REST que ``vision.py``
  (sin SDK nuevo), 4 fotogramas por clip, 1 llamada por clip.
- El veredicto NO se fía del ``pasa`` que diga Gemini: se
  re-calcula en código (todos los criterios >= ``MIN_SCORE`` y
  sin fallos duros). Un juez que aprueba con un criterio en 2 no
  aprueba.
- La puerta 50/90 y la fórmula de prioridad no se tocan: esto es
  una puerta visual aparte, después del render.
- Nunca lanza excepción: cualquier fallo devuelve
  ``pendiente_revision`` con el motivo.

PUERTA DURA (2026-11-19, ``validate_final_clip``): además del
juez Gemini, el vídeo final pasa por dos capas deterministas que
el modo observación NO anula nunca: la cara (cadena face-crop ->
bordes fijos -> YuNet, muestreada en todo el clip, en la zona de
cámara de LA PLANTILLA DEL CLIP) y la plantilla (una de CUATRO
recetas en píxeles, config.yaml `templates`: rdjavi v1, willyrex
v2, rubius o rubius_sin_webcam; default rubius cuando el clip no declara plantilla).
Si la cara o la plantilla fallan, el clip NO se encola ni se
publica: se re-renderiza automáticamente (máx.
``validator.max_rerenders``) y, si tras re-hacerlo sigue sin
cara, queda marcado para revisión humana con motivo visible y se
avisa al usuario; nunca se bloquea en silencio y nunca se deja
pasar con duda. La config del gate vive SOLO en config.yaml
(secciones ``validator``, ``final_review`` y ``templates``) y se
carga al inicio de cada punto de entrada; si falta un valor, el
run falla en voz alta (ConfigError) en vez de seguir con un
default inventado: ese default silencioso es lo que dejó pasar
los clips sin cara (ver ``load_validator_config`` en config.py).
"""

import base64
import json
import os
import re

from .vision import MODEL_DEFAULT

# 4 fotogramas del clip final: inicio, payoff, reacción, final.
# El payoff del cerebro cae a los 20 s de la ventana de 40 s, así
# que 0,50 ≈ payoff y 0,72 ≈ reacción posterior al momento.
FRAME_FRACTIONS = (0.05, 0.50, 0.72, 0.95)
FRAME_ROLES = ("inicio", "payoff", "reaccion", "final")
FALLBACK_TIMES = (2.0, 20.0, 29.0, 38.0)  # sin duración medible

# Puntuación mínima por criterio (0-10). Un 5 es mediocre pero
# aceptable; por debajo, el criterio frena el clip.
MIN_SCORE = 5

CRITERIA = (
    "webcam_visible",
    "titulo_legible",
    "subtitulos_ok",
    "sin_barras_negras",
    "momento_comprensible",
    "subtitulos_coherentes",
    "plantilla",
    # Gates duros 2026-12-03 (opción a del usuario): el contenido
    # principal debe ser gameplay real y título+descripción deben
    # ser fieles a fotogramas+transcripción. NO están en
    # observación: un navegador/tráiler o un caption inventado
    # retiene el clip aunque el resto de criterios subjetivos
    # siga en modo observación.
    "contenido_gameplay",
    "caption_fiel",
)

# Criterios Gemini que bloquean SIEMPRE (fuera de observación).
HARD_GEMINI_CRITERIA = frozenset(("contenido_gameplay", "caption_fiel"))

# Versión del gate visual+caption. El Worker exige >= esta versión
# para clips normales: la cola vieja sin ella queda retenida.
HARD_GATE_VERSION = 2

CONTENT_CLASSES = (
    "gameplay", "trailer", "navegador", "escritorio",
    "just_chatting", "otro",
)
# Contenido principal que NUNCA es un clip normal publicable,
# aunque haya webcam (split con tráiler abajo = retenido).
BLOCKED_CONTENT_CLASSES = frozenset(
    ("trailer", "navegador", "escritorio", "just_chatting", "otro"))

CRITERIA_ES = {
    "webcam_visible": "webcam visible",
    "titulo_legible": "título legible",
    "subtitulos_ok": "subtítulos bien puestos",
    "sin_barras_negras": "sin barras negras",
    "momento_comprensible": "momento comprensible",
    "subtitulos_coherentes": "subtítulos coherentes",
    "plantilla": "plantilla",
    "contenido_gameplay": "contenido gameplay real",
    "caption_fiel": "título/descripción fieles al vídeo",
}

# Tamaño de fotograma (1080x1920). La GEOMETRÍA de cada receta
# vive SOLO en config.yaml (`templates`): este módulo no lleva
# copias literales de bandas ni zonas (la única fuente es
# load_validator_config). W/H solo dicen cuánto mide el lienzo.
W, H = 1080, 1920

# Descripción de cada receta para el prompt de Gemini:
# (párrafo de layout, descripción del criterio `plantilla`).
RECIPE_TEXT = {
    "rdjavi": (
        "el streamer ARRIBA CENTRADO casi 1:1 (583x595 px, x=248, "
        "y=0) sobre fondo desenfocado morado/magenta con gradiente "
        "atardecer; los subtítulos KARAOKE palabra por palabra "
        "(palabra activa amarilla, resto blanco, 56 px negrita, "
        "contorno negro) AL PIE DE LA CÁMARA (banda 595-749 px), "
        "nunca sobre el gameplay; el gameplay ABAJO (749-1786 px) "
        "y una barra negra ABAJO DEL TODO (1786-1920 px).",
        "montaje, fuentes y subtítulos son los del estilo rdjavi "
        "v1: streamer centrado 583x595 arriba sobre fondo "
        "desenfocado, subtítulos karaoke al pie de la cámara "
        "(activa amarilla, resto blanco), gameplay abajo y barra "
        "negra inferior, letra gruesa estilo Arial Black; SIN "
        "subtítulos sobre el gameplay, SIN subtítulos fijos "
        "amarillos en barra inferior, SIN cámara a ancho completo.",
    ),
    "willyrex": (
        "la webcam del streamer A ANCHO COMPLETO arriba (0-702 "
        "px), una banda negra en el MEDIO con el TÍTULO en una sola "
        "línea en blanco (702-800 px), el gameplay ABAJO (800-1740 "
        "px) y una banda negra ABAJO DEL TODO con LOS SUBTÍTULOS "
        "fijos amarillos (1740-1920 px). Los subtítulos del juego "
        "viven DENTRO del gameplay: los subtítulos amarillos NUNCA "
        "van sobre el gameplay.",
        "montaje, fuentes y subtítulos son los del estilo Willyrex: "
        "webcam a ancho completo arriba, banda negra con el título "
        "en el medio, gameplay abajo, subtítulos fijos amarillos "
        "en la banda negra inferior, letra gruesa estilo Arial "
        "Black; SIN fondo borroso detrás de la cámara, SIN cámara "
        "en esquina, SIN banda de título ausente, SIN karaoke "
        "(palabra por palabra con cambio de color).",
    ),
    "rubius": (
        "la cámara del streamer A ANCHO COMPLETO arriba (0-840 "
        "px), el gameplay ABAJO (840-1920 px) con corte limpio SIN "
        "bandas negras; el TÍTULO va en un banner amarillo "
        "redondeado con borde blanco (x 103-967, y 811-1099), dos "
        "líneas centradas (línea 1 NEGRA, línea 2 ROJA, Arial Black "
        "gruesa), transitorio (solo en el momento clave); los "
        "SUBTÍTULOS van palabra por palabra, una palabra a la vez, "
        "en BLANCO con borde negro grueso, centrados, sobre la "
        "parte superior del gameplay (y 900-1020).",
        "montaje, fuentes y subtítulos son los del estilo rubius: "
        "cámara a ancho completo arriba, gameplay abajo "
        "sin bandas, título en banner amarillo con borde blanco y "
        "dos líneas (negra y roja), subtítulos blancos palabra por "
        "palabra sobre la parte superior del gameplay, letra gruesa "
        "estilo Arial Black; SIN bandas negras, SIN subtítulos "
        "amarillos fijos, SIN karaoke.",
    ),
    "rubius_sin_webcam": (
        "el GAMEPLAY A PANTALLA COMPLETA (0-1920 px), SIN cámara "
        "del streamer (no hay webcam en el clip: es correcto que "
        "no se vea ninguna); el TÍTULO va en un banner amarillo "
        "redondeado con borde blanco (x 103-967, y 811-1099), dos "
        "líneas centradas (línea 1 NEGRA, línea 2 ROJA, Arial Black "
        "gruesa), transitorio (solo en el momento clave); los "
        "SUBTÍTULOS van palabra por palabra, una palabra a la vez, "
        "en BLANCO con borde negro grueso, centrados, sobre la "
        "parte superior del gameplay (y 900-1020).",
        "montaje, fuentes y subtítulos son los del estilo rubius "
        "sin webcam: gameplay a pantalla completa sin cámara del "
        "streamer, título en banner amarillo con borde blanco y "
        "dos líneas (negra y roja), subtítulos blancos palabra por "
        "palabra sobre la parte superior del gameplay, letra gruesa "
        "estilo Arial Black; SIN cámara, SIN bandas negras, SIN "
        "subtítulos amarillos fijos, SIN karaoke.",
    ),
}

FINAL_REVIEW_PROMPT = """Eres el validador final de un canal de clips de GTA 6 y Fortnite Infinite en español. Te paso 4 fotogramas REALES del vídeo final ya renderizado, en orden: 1 = inicio, 2 = payoff (el momento), 3 = reacción, 4 = final. El layout es vertical 9:16, en este orden exacto de arriba a abajo: {receta} El título es: {title}
La descripción que se publicará es: {description}

La webcam puede ser un avatar animado o VTuber (dibujo, sin cara humana): si se ve el avatar en la zona de cámara, webcam_visible puntúa alto, no cero.

La transcripción de lo que se dice en el clip es:
{transcript}

CLASIFICACIÓN DURA DE CONTENIDO (gate 2026-12-03): clasifica el contenido PRINCIPAL que se ve en los fotogramas, no la categoría del directo ni lo que diga el título:
- "gameplay": se ve gameplay real jugable del juego (personaje/vehículo controlado, HUD/minimapa o acción de partida). Solo esto es un clip normal publicable.
- "trailer": cinemática/tráiler del juego (escenas de tráiler, diálogos de personajes del tráiler, planos cinematográficos sin control del jugador), aunque haya webcam arriba.
- "navegador": navegador web, X/Twitter, YouTube, TikTok, pestañas, marcadores o barra de tareas visibles como contenido principal.
- "escritorio": escritorio, explorador de archivos, ajustes u otra app de PC como contenido principal.
- "just_chatting": solo cara/fondo del streamer hablando, sin gameplay principal visible.
- "otro": cualquier otra cosa o no se distingue.
Si dudas entre gameplay y tráiler/navegador, elige la clase NO gameplay: ante la duda se retiene, no se publica.
"influencer_visible": true solo si se ve la cara/avatar del influencer en los fotogramas. "gameplay_verificado": true solo si el contenido principal es gameplay real según la definición de arriba. "caption_fiel": true solo si TODO lo que afirman título y descripción se ve en los fotogramas o se dice en la transcripción; si afirman una acción, objeto o lugar que no se ve ni se dice (p. ej. un choque, un robo, una tienda), es false y lista esas afirmaciones en "afirmaciones_no_verificadas".

Puntúa cada criterio de 0 a 10 (un decimal, sé exigente: un 5 es mediocre, un 8 es muy bueno, un 10 es excepcional) y explica cada nota en una frase corta:
- webcam_visible: se ve la webcam del streamer en la zona de cámara de la receta, con su cara visible (o su avatar, si es VTuber), sin que el gameplay invada esa zona ni que la zona quede negra o vacía.
- titulo_legible: el título está donde dice la receta, se lee entero sin cortarse, sin duplicarse y sin tapar la cara del streamer ni el gameplay importante.
- subtitulos_ok: los subtítulos están donde dice la receta y se leen bien, sin tapar el gameplay importante ni el minimapa ni el HUD importante, y no se salen de la pantalla.
- sin_barras_negras: no hay barras negras laterales ni arriba/abajo fuera de las bandas de la receta, ni vídeo duplicado, ni la imagen repetida en dos bandas a la vez.
- momento_comprensible: se entiende qué pasa en el clip sin conocer el contexto del directo (se ve la jugada o la reacción que promete el título).
- subtitulos_coherentes: lo que dicen los subtítulos quemados coincide con la transcripción (no inventan palabras ni frases que nadie dijo).
- plantilla: {plantilla_desc}
- contenido_gameplay: el contenido principal es gameplay real jugable (10) y no tráiler, navegador, escritorio ni just chatting (0 si es cualquiera de esos, aunque haya webcam).
- caption_fiel: título y descripción solo afirman lo que se ve en los fotogramas o se dice en la transcripción (0 si afirman algo no visible/no dicho).

En "fallos" lista SOLO los criterios con nota menor de 5 (los que frenan el clip). "pasa" es true solo si ningún criterio tiene menos de 5.

Responde SOLO con este JSON (sin texto fuera):
{{"criterios": {{"webcam_visible": {{"score": 0.0, "motivo": "..."}}, "titulo_legible": {{"score": 0.0, "motivo": "..."}}, "subtitulos_ok": {{"score": 0.0, "motivo": "..."}}, "sin_barras_negras": {{"score": 0.0, "motivo": "..."}}, "momento_comprensible": {{"score": 0.0, "motivo": "..."}}, "subtitulos_coherentes": {{"score": 0.0, "motivo": "..."}}, "plantilla": {{"score": 0.0, "motivo": "..."}}, "contenido_gameplay": {{"score": 0.0, "motivo": "..."}}, "caption_fiel": {{"score": 0.0, "motivo": "..."}}}}, "clasificacion": {{"contenido_principal": "gameplay|trailer|navegador|escritorio|just_chatting|otro", "influencer_visible": true, "gameplay_verificado": true, "caption_fiel": true, "afirmaciones_no_verificadas": []}}, "fallos": [], "pasa": true, "resumen": "una frase corta en español"}}
"""


def _extract_json(text):
    """Primer objeto JSON de la respuesta (con o sin cercas)."""
    raw = (text or "").strip()
    if not raw:
        return None
    match = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.DOTALL)
    if match:
        raw = match.group(1)
    else:
        start, end = raw.find("{"), raw.rfind("}")
        if start < 0 or end <= start:
            return None
        raw = raw[start:end + 1]
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _parse_final_review(text):
    """Valida el JSON del juez visual.

    Devuelve (scores, motivos, fallos, resumen). Lanza ValueError
    si falta algún criterio, algún score no es número o ``fallos``
    menciona un criterio inexistente. El ``pasa`` de Gemini se
    ignora: el veredicto se re-calcula en código.
    """
    data = _extract_json(text)
    if data is None:
        raise ValueError("Gemini sin JSON válido")
    criterios = data.get("criterios")
    if not isinstance(criterios, dict):
        raise ValueError("Gemini sin 'criterios'")
    scores, motivos = {}, {}
    for name in CRITERIA:
        entry = criterios.get(name)
        if not isinstance(entry, dict):
            raise ValueError(f"Gemini sin criterio {name!r}")
        try:
            value = float(entry.get("score"))
        except (TypeError, ValueError) as exc:
            raise ValueError(
                f"Gemini sin score en {name!r}") from exc
        scores[name] = max(0.0, min(10.0, value))
        motivos[name] = str(entry.get("motivo") or "").strip()
    fallos = data.get("fallos") or []
    if not isinstance(fallos, list):
        raise ValueError("Gemini con 'fallos' no lista")
    fallos = [str(f) for f in fallos]
    for f in fallos:
        if f not in CRITERIA:
            raise ValueError(f"Gemini con fallo desconocido {f!r}")
    resumen = str(data.get("resumen") or "").strip()
    return scores, motivos, fallos, resumen


def _parse_clasificacion(text):
    """Clasificación dura de contenido del juez (gate 2026-12-03).

    Devuelve dict normalizado o None si falta/es inválida: sin
    clasificación no hay verificación visual y el clip queda
    retenido (fail-closed), nunca aprobado por omisión."""
    data = _extract_json(text)
    if data is None:
        return None
    raw = data.get("clasificacion")
    if not isinstance(raw, dict):
        return None
    contenido = str(raw.get("contenido_principal") or "").strip().lower()
    if contenido not in CONTENT_CLASSES:
        return None
    for key in ("influencer_visible", "gameplay_verificado",
                "caption_fiel"):
        if not isinstance(raw.get(key), bool):
            return None
    afirmaciones = raw.get("afirmaciones_no_verificadas") or []
    if not isinstance(afirmaciones, list):
        afirmaciones = [str(afirmaciones)]
    return {
        "contenido_principal": contenido,
        "influencer_visible": raw["influencer_visible"],
        "gameplay_verificado": raw["gameplay_verificado"],
        "caption_fiel": raw["caption_fiel"],
        "afirmaciones_no_verificadas": [
            str(a) for a in afirmaciones if str(a).strip()],
    }


def hard_gate_failures(clasificacion, scores=None, min_score=None):
    """Fallos duros de contenido/caption (gate 2026-12-03).

    Devuelve lista de criterios duros que fallan. Reglas:
    - contenido principal != gameplay (tráiler/navegador/
      escritorio/just chatting/otro) retiene, haya webcam o no.
    - sin gameplay verificado retiene (sin cara y sin gameplay
      verificado es el caso navegador/tráiler sin influencer).
    - caption no fiel retiene.
    - scores duros bajo el mínimo también retienen aunque la
      clasificación diga lo contrario (el código manda)."""
    threshold = MIN_SCORE if min_score is None else float(min_score)
    scores = scores or {}
    fallos = []
    clas = clasificacion or {}
    contenido_ok = (
        clas.get("contenido_principal") == "gameplay"
        and clas.get("gameplay_verificado") is True
        and (clas.get("influencer_visible") is True
             or clas.get("gameplay_verificado") is True))
    if not contenido_ok or scores.get(
            "contenido_gameplay", threshold) < threshold:
        fallos.append("contenido_gameplay")
    if clas.get("caption_fiel") is not True or scores.get(
            "caption_fiel", threshold) < threshold:
        fallos.append("caption_fiel")
    return fallos


def _decide(scores, fallos, min_score=None):
    """Veredicto en código: todos >= MIN_SCORE y sin fallos.

    ``min_score`` sale de config.yaml (validator.min_score); sin
    él, MIN_SCORE. El veredicto nunca se fía del ``pasa`` de
    Gemini.
    """
    threshold = MIN_SCORE if min_score is None else float(min_score)
    hard = [c for c in CRITERIA if scores.get(c, 0.0) < threshold]
    fallos_reales = sorted(set(fallos) | set(hard))
    return fallos_reales


def transcript_text_for_srt(srt_path):
    """Texto plano del .transcript.json hermano de un .srt.

    Reutiliza ``streamer_hype.transcript_text``. "" si no hay
    transcripción en disco (el juez valora entonces solo imagen).
    """
    if not srt_path:
        return ""
    path = os.path.splitext(str(srt_path))[0] + ".transcript.json"
    if not os.path.isfile(path):
        return ""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return ""
    from .streamer_hype import transcript_text
    return transcript_text(data)


def extract_final_review_frames(clip_path, out_dir=None, duration=None):
    """4 fotogramas del clip final (inicio/payoff/reacción/final).

    Reutiliza ``thumbnails.get_duration`` y ``_extract_frame``
    (ffmpeg). Devuelve [{"path", "ts_clip", "role"}]. Lanza
    FileNotFoundError si no hay clip y RuntimeError si ffmpeg falla.
    """
    from .thumbnails import _extract_frame, get_duration

    clip_path = str(clip_path)
    if not os.path.isfile(clip_path):
        raise FileNotFoundError(f"clip no encontrado: {clip_path}")
    if duration is None:
        duration = get_duration(clip_path)
    if duration:
        times = [duration * f for f in FRAME_FRACTIONS]
    else:
        times = list(FALLBACK_TIMES)
    out_dir = out_dir or os.path.join(
        os.path.dirname(clip_path), "final_review")
    os.makedirs(out_dir, exist_ok=True)
    frames = []
    for i, (ts, role) in enumerate(zip(times, FRAME_ROLES), start=1):
        ts = max(0.5, ts)
        if duration:
            ts = min(ts, max(0.5, duration - 0.5))
        path = _extract_frame(
            clip_path, ts,
            os.path.join(out_dir, f"final_{i:02d}_{role}_{ts:.1f}s.jpg"))
        frames.append({"path": str(path), "ts_clip": round(ts, 1),
                       "role": role})
    return frames


def final_review_enabled(cfg=None):
    """¿Está encendida la validación final?

    Orden del usuario (2026-11-18 22:57, 100% automático):
    ENCENDIDA POR DEFECTO, en el código del repo — no depende de
    ninguna variable puesta a mano. Orden: ``cfg["final_review"]
    ["enabled"]`` si viene, si no la variable
    ``FINAL_REVIEW_ENABLED`` (1/true/yes/on la enciende;
    0/false/no/off la apaga), y si no hay ni una ni otra,
    ENCENDIDA. Para apagarla hay que hacerlo explícito.
    """
    cfg = cfg or {}
    flag = (cfg.get("final_review") or {}).get("enabled")
    if flag is not None:
        return bool(flag)
    raw = os.environ.get("FINAL_REVIEW_ENABLED", "").strip().lower()
    if raw:
        return raw not in ("0", "false", "no", "off")
    return True


def final_review_observe_only(cfg=None):
    """¿La validación final solo observa (registra, no bloquea)?

    Orden del usuario (2026-11-19): OBSERVACIÓN POR DEFECTO hasta
    calibrar el validador con 10-20 clips reales. Sin calibrar
    tumbó los 3 clips en vivo de la 01:08 (webcam 0.0 en los tres)
    y la Cola se quedó seca: un juez sin calibrar no puede frenar
    el encolado. Orden: ``cfg["final_review"]["observe_only"]``
    si viene, si no la variable ``FINAL_REVIEW_OBSERVE_ONLY``
    (1/true/yes/on = observa; 0/false/no/off = vuelve a bloquear),
    y si no hay ni una ni otra, OBSERVA. Para volver a bloquear
    hay que hacerlo explícito, con clips reales ya calibrados.
    """
    cfg = cfg or {}
    flag = (cfg.get("final_review") or {}).get("observe_only")
    if flag is not None:
        return bool(flag)
    raw = os.environ.get("FINAL_REVIEW_OBSERVE_ONLY", "").strip().lower()
    if raw:
        return raw not in ("0", "false", "no", "off")
    return True


def _es_juez_transitorio(exc):
    """True si el fallo del juez es transitorio (reintentable):
    HTTP 429/503 de Gemini, timeout o error de red. Cualquier otro
    fallo (sin key, 400/401/403, respuesta vacía o sin JSON) NO es
    transitorio: mantiene el bloqueo actual. La clasificación se
    hace sobre el mensaje de la excepción que levanta
    ``vision._call_gemini`` (``Gemini HTTP <código>: ...`` o
    ``Gemini no responde: <motivo de red>``)."""
    msg = str(exc).lower()
    if re.search(r"http\s+(429|503)\b", msg):
        return True
    return any(p in msg for p in (
        "timeout", "timed out", "connection", "unavailable",
        "overloaded", "temporarily", "reset by peer", "broken pipe",
        "network is unreachable"))


def _pending(motivo, frames_n=0, model=MODEL_DEFAULT,
             juez_error=None, juez_transitorio=False):
    """Resultado sin veredicto: a revisión humana, nunca aprobado.

    P0 (2026-11-27): ``juez_disponible`` False marca que el juez
    (Gemini) no corrió; las capas deterministas tampoco se midieron
    aquí (sin ``face``/``template``/``hard_pasa``), así que la
    puerta de calidad NO abre este veredicto: sigue bloqueando
    hasta que validate_final_clip mida cara/layout/plantilla.

    Juez caído (2026-12-08): ``juez_error`` lleva la causa concreta
    y ``juez_transitorio`` True solo cuando el fallo es transitorio
    (ver ``_es_juez_transitorio``). Con juez transitorio NO se
    inventa un defecto determinista: ``hard_gate_fallos`` queda
    vacío y ``validate_final_clip`` no fuerza ``hard_pasa`` a False;
    la puerta (``quality_gate``) lo marca «juez pendiente» para
    re-juzgarlo cuando Gemini vuelva."""
    return {
        "decision": "pendiente_revision",
        "pasa": False,
        "revision": "no_disponible",
        "scores": {},
        "motivos": {},
        "fallos": [],
        "motivo": motivo,
        "resumen": motivo,
        "frames_n": frames_n,
        "model": model,
        "transcript_words": 0,
        "juez_disponible": False,
        "juez_error": juez_error,
        "juez_transitorio": juez_transitorio,
        "gate_version": HARD_GATE_VERSION,
        "clasificacion": None,
        "hard_gate_fallos": ([] if juez_transitorio else
                             ["contenido_gameplay", "caption_fiel"]),
    }


# ---------------------------------------------------------------------------
# Puerta dura (2026-11-19): cara + plantilla sobre el VÍDEO FINAL.
#
# Causa raíz que esto corrige (clips 17/22/23 sin cara en la Cola):
# (1) maybe_review_final_clip reescribía un "rechazado" de Gemini
# como "observado" (pasa=True) por el modo observación por defecto
# (final_review_observe_only, True si no hay config ni variable);
# los tres enganches solo frenan con "rechazado", así que un fallo
# de cara fluía como aprobado. (2) El juez solo veía 4 fotogramas
# del vídeo final, y el camino VOD no validaba nada hasta el
# commit 2e307c7; el clip 23 se renderizó antes (run 44501550028,
# código 242acee, sin llamada a final_review en VOD). (3) La cara
# se detectaba en la fuente pero el render la perdía después:
# decide_layout no encontraba webcam estable (TheGrefg: 7% de
# celdas estables) y devolvía "center" (juego a pantalla completa)
# sin avisar. (4) config.yaml NO tenía sección final_review: el
# modo observación era un default silencioso, y el camino VOD ni
# cargaba la config (default "karaoke" en el quemado, clip 23).
#
# La puerta dura no la anula el modo observación: si la cara o la
# plantilla fallan, el clip NO se encola ni se publica, se
# re-renderiza automáticamente (máx. max_rerenders) y, si tras
# re-hacerlo sigue sin cara, queda marcado para revisión humana
# con motivo visible y se avisa al usuario; nunca se bloquea en
# silencio y nunca se deja pasar con duda.
# ---------------------------------------------------------------------------

# Umbrales de MEDIDA de los chequeos de píxeles (calibración del
# instrumento, no valores del usuario: los valores del gate — cara,
# muestreo, plantilla, estilo — viven en config.yaml y los carga
# load_validator_config; estos números solo dicen qué cuenta como
# "negro", "amarillo" o "texto" en un fotograma).
_GATE_MAX_FRAMES = 24       # tope de fotogramas muestreados por clip
_GATE_BLACK_LUMA = 40.0     # luma media < 40 = banda negra
_GATE_GAME_LUMA_MIN = 12.0  # gameplay con luma media menor = vacío/negro
_GATE_TEXT_PX = 50          # px de texto para dar por presente un texto
_GATE_SUB_PX = 300          # px amarillos/blancos que delatan subtítulo
_GATE_BLUR_RATIO = 0.30     # energía de bordes laterales/centro: menos
                            # = cámara centrada sobre fondo borroso
_GATE_LIVE_DIFF = 2.0       # diferencia media entre fotogramas: menos
                            # = banda congelada
_GATE_BAR_STD = 10.0       # luma std dentro de una banda real: una
                            # banda es sólida; el juego oscuro varía
_GATE_BAR_STEP = 25.0      # salto mínimo de luma de la banda al
                            # contenido adyacente (banda real)
_GATE_SUB_WORD_PX = 50     # px blancos que delatan UNA palabra corta
                            # en la zona de subtítulos (174: 1679 px;
                            # "y"/"a" a 110 px dan 1656-1935 px, "i"
                            # fina 728 px; el suelo es _GATE_TEXT_PX,
                            # el mínimo que cuenta como texto presente,
                            # para que un glifo fino degradado por el
                            # contorno negro y el JPEG no se pierda)
_YELLOW = ((200, 255), (200, 255), (0, 90))  # R, G altos, B bajo
_WHITE = ((200, 255), (200, 255), (200, 255))
_BLACK = ((0, 60), (0, 60), (0, 60))  # texto negro del banner rubius
_RED = ((180, 255), (0, 90), (0, 90))  # línea 2 roja del banner rubius

# Receta rubius: el banner es TRANSITORIO (t=0.5-3.5 s del render,
# rubius.py: enable=between(t,0.5,3.5)) y el amarillo DOMINA su
# zona. Un conteo bajo de píxeles amarillos lo pasa cualquier
# escena de juego con amarillo (caso scooter 2026-11-21: 890 px
# amarillos de la calle en la zona del banner, sin banner).
# PERO el título también puede ir como TEXTO amarillo sobre fondo
# casi negro (caso 170, 2026-11-23: 10.410-33.517 px amarillos en
# títulos reales a 90-110 px, negro 75-85% de la zona): ahí el
# amarillo no domina, pero los trazos del título sí son muchos
# más que el amarillo disperso del juego. La rama de texto exige
# por eso amarillo SUFICIENTE (>= 3.000 px, 3,4x sobre el
# scooter) Y fondo casi negro (>= 50%): el negro solo no basta
# (un juego oscuro sin título es 89% negro con 0 px amarillos)
# y el amarillo solo tampoco (la calle del scooter).
# FUENTE ÚNICA de estos valores: config.yaml (validator.*), leída
# por load_validator_config y pasada por template_gate. Las
# constantes de abajo solo son el fallback de las llamadas
# directas a los helpers (tests); valen lo mismo que config.yaml
# y hay que mantenerlas sincronizadas si cambia la calibración.
_RUBIUS_BANNER_T0 = 0.5
_RUBIUS_BANNER_T1 = 3.5
_RUBIUS_BANNER_YELLOW_FRAC = 0.30  # scooter 0.004, 52h 0.79
# Rama de texto amarillo sobre negro (170): umbrales calibrados
# V7 2026-11-23 en títulos sintéticos realistas (DejaVu Bold
# 90-110 px) y en el negativo del scooter. Mantener sincronizados
# con clipagent/render_gate.py (espejo del gate en CircleCI).
_RUBIUS_BANNER_YELLOW_TEXT_PX = 3000  # px amarillos mínimos de
    # los trazos del título (170: 10.410-33.517; scooter: 890)
_RUBIUS_BANNER_DARK_FRAC = 0.50  # fracción mínima de fondo casi
    # negro en la zona (170: 0.75-0.85)
# Subtítulos palabra por palabra: el subtítulo centrado nunca toca
# los dos bordes de su zona a la vez; una línea completa sí (caso
# scooter: 4/7 fotogramas con texto en ambos bordes; 52h: 0/5).
# Cobertura mínima de blanco en cada banda para darla por tocada.
_RUBIUS_SUBS_EDGE_W = 150
_RUBIUS_SUBS_EDGE_COV = 0.10
_RUBIUS_SUBS_OUTLINE_FRAC = 0.03  # fracción mínima de píxeles
# blancos-con-contorno-negro en cada banda para darla por tocada
# (Fix 3, 2026-11-24: scooter real 0.034-0.092 por borde,
# FP 119/179 <= 0.0148; umbral en config.yaml
# validator.rubius_subs_outline_frac, requerido)
# SFX: correlación mínima con un efecto del pack (scooter ≤0.22,
# 52h ≥0.98: boom 0.994, riser 0.979).
_SFX_MIN_NCC = 0.5


def _frame_array(path):
    """Fotograma JPG -> array numpy RGB (H, W, 3)."""
    try:
        from PIL import Image
        import numpy as np
        with Image.open(path) as im:
            return np.asarray(im.convert("RGB"))
    except ImportError:
        import cv2
        import numpy as np
        img = cv2.imread(str(path))
        if img is None:
            raise OSError(f"fotograma ilegible: {path}")
        return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def _luma(arr):
    """Luminancia de un array RGB."""
    return (0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1]
            + 0.114 * arr[:, :, 2])


def _count_color(arr, ranges):
    """Nº de píxeles dentro de los rangos (R, G, B)."""
    import numpy as np
    mask = np.ones(arr.shape[:2], dtype=bool)
    for ch, (lo, hi) in enumerate(ranges):
        mask &= (arr[:, :, ch] >= lo) & (arr[:, :, ch] <= hi)
    return int(mask.sum())


def _banner_yellow_frac(zone):
    """Fracción de píxeles amarillos en la zona del banner."""
    total = int(zone.shape[0]) * int(zone.shape[1])
    if total == 0:
        return 0.0
    return _count_color(zone, _YELLOW) / total


def _banner_title_present(zone, yellow_frac):
    """¿Hay título en la zona del banner? Dos formas válidas
    (V7, caso 170): (a) banner amarillo clásico: el amarillo
    DOMINA la zona (>= yellow_frac) con texto blanco y negro o
    rojo; (b) TEXTO amarillo sobre fondo casi negro: los trazos
    del título suman >= _RUBIUS_BANNER_YELLOW_TEXT_PX px
    amarillos y el fondo es >= _RUBIUS_BANNER_DARK_FRAC negro.
    Devuelve (pasa, detalle). Un clip sin título sigue
    fallando: juego oscuro sin amarillo (0 px) y amarillo
    disperso de la calle (scooter: 890 px) quedan por debajo
    del mínimo de trazos en ambas ramas."""
    frac = _banner_yellow_frac(zone)
    if (frac >= yellow_frac
            and _count_color(zone, _WHITE) > 100
            and (_count_color(zone, _BLACK) > 50
                 or _count_color(zone, _RED) > 50)):
        return True, f"banner amarillo ({frac:.0%} de la zona)"
    total = int(zone.shape[0]) * int(zone.shape[1])
    yellow_px = _count_color(zone, _YELLOW)
    black_frac = (_count_color(zone, _BLACK) / total
                  if total else 0.0)
    if (yellow_px >= _RUBIUS_BANNER_YELLOW_TEXT_PX
            and black_frac >= _RUBIUS_BANNER_DARK_FRAC):
        return True, (f"texto amarillo sobre negro "
                      f"({yellow_px} px amarillos, "
                      f"negro {black_frac:.0%})")
    return False, (f"amarillo {frac:.0%} ({yellow_px} px), "
                   f"negro {black_frac:.0%}")


def _subs_edge_coverages(arr, zy0, zy1, edge_w=None):
    """Cobertura blanca en los bordes izquierdo/derecho de la zona
    de subtítulos (fracción de columnas con texto).

    El subtítulo rubius es UNA palabra centrada: nunca toca los dos
    bordes a la vez. Una línea completa sí (caso scooter 2026-11-21).
    ``edge_w`` sale de config.yaml (validator.rubius_subs_edge_w)
    vía template_gate; sin él, la constante calibrada.

    LEGADO (Fix 3, 2026-11-24): la puerta ya no usa este medidor
    para ``subtitulos_una_palabra`` — el blanco sin contorno es
    juego, no texto (ver ``_subs_edge_outlined_coverages``). Se
    conserva porque el espejo ``render_gate`` lo usaba y hay
    calibraciones antiguas que lo citan; no volver a usarlo como
    detector de texto.
    """
    zone = arr[zy0:zy1]
    white = ((zone[:, :, 0] >= 200) & (zone[:, :, 1] >= 200)
             & (zone[:, :, 2] >= 200))
    colcount = white.sum(axis=0)
    has = colcount >= 5
    w = int(arr.shape[1])
    edge = min(edge_w if edge_w is not None else _RUBIUS_SUBS_EDGE_W,
               w // 2)
    if edge <= 0:
        return 0.0, 0.0
    return float(has[:edge].mean()), float(has[-edge:].mean())


def _subs_edge_outlined_coverages(arr, zy0, zy1, edge_w=None):
    """Cobertura de TEXTO (blanco con contorno negro) en los
    bordes izquierdo/derecho de la zona de subtítulos, por borde
    (fracción de píxeles de la franja, denominador
    ``edge_w`` x alto de la zona).

    Blanco = 3 canales >= 200; negro = 3 canales < 60 (convención
    por canal, como ``_BLACK``). El negro se dilata 5x5 SOBRE el
    recorte zy0:zy1 (el negro fuera del recorte no cuenta). Un
    píxel cuenta si es blanco Y tiene negro dilatado cerca: texto
    blanco con contorno negro. El juego claro (cielo, mapa, suelo)
    es blanco sin negro pegado y no cuenta (Fix 3, casos 119/179
    del run 45310466231: blanco en bordes 0.10-0.92, con contorno
    <= 0.0148). Solo numpy, sin rama cv2: los jobs vivos sin
    ``vision`` no tienen cv2.
    """
    import numpy as np
    zone = arr[zy0:zy1]
    white = ((zone[:, :, 0] >= 200) & (zone[:, :, 1] >= 200)
             & (zone[:, :, 2] >= 200))
    black = ((zone[:, :, 0] < 60) & (zone[:, :, 1] < 60)
             & (zone[:, :, 2] < 60))
    padded = np.pad(black, 2, mode="constant", constant_values=False)
    dil = np.zeros_like(black)
    for dy in range(5):
        for dx in range(5):
            dil |= padded[dy:dy + black.shape[0],
                          dx:dx + black.shape[1]]
    out = white & dil
    w = int(arr.shape[1])
    edge = min(edge_w if edge_w is not None else _RUBIUS_SUBS_EDGE_W,
               w // 2)
    if edge <= 0:
        return 0.0, 0.0
    denom = float((zy1 - zy0) * edge)
    return (float(out[:, :edge].sum()) / denom,
            float(out[:, -edge:].sum()) / denom)


def _ncc_best(x, y, sr):
    """Mejor correlación cruzada normalizada de la plantilla y en x.

    Devuelve (mejor_corr, lag_s). FFT con numpy, sin scipy:
    corr[j] = irfft(X * rfft(y[::-1]))[j + M - 1]. Una NCC es
    ≤ 1.0 por construcción (autocomprobado con un asset contra
    sí mismo: 1.000).
    """
    import numpy as np
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    m = len(y)
    if m == 0 or len(x) < m:
        return 0.0, 0.0
    n = len(x) + m
    nfft = 1 << int(np.ceil(np.log2(n)))
    X = np.fft.rfft(x, nfft)
    Y = np.fft.rfft(y[::-1], nfft)
    full = np.fft.irfft(X * Y, nfft)
    corr = full[m - 1:m - 1 + (len(x) - m + 1)]
    x2 = np.concatenate([[0.0], np.cumsum(x ** 2)])
    win = x2[m:] - x2[:-m]
    y_e = float(np.sum(y ** 2))
    denom = np.sqrt(np.maximum(win * y_e, 1e-12))
    ncc = corr / denom
    i = int(np.argmax(ncc))
    return float(ncc[i]), i / sr


_SFX_TEMPLATE_CACHE = {}


def _sfx_template(effect, sr=16000):
    """Ventana audible de un efecto del pack, decodificada (16 kHz).

    Cacheada por proceso: el gate la usa una vez por clip.
    """
    from .audio import decode_audio
    from .sfx_mix import EFFECTS, sfx_path

    if effect in _SFX_TEMPLATE_CACHE:
        return _SFX_TEMPLATE_CACHE[effect]
    info = EFFECTS[effect]
    tpl, _ = decode_audio(sfx_path(effect))
    a = int(round(info["loud_offset"] * sr))
    b = int(round((info["loud_offset"] + info["loud_duration"]) * sr))
    out = (tpl[a:b], sr)
    _SFX_TEMPLATE_CACHE[effect] = out
    return out


def detect_sfx_in_clip(clip_path, min_ncc=None):
    """¿Se oye algún SFX del pack en el audio del clip?

    Correlación cruzada normalizada de cada efecto del pack (su
    ventana audible) contra el audio del clip: el SFX mezclado es
    el propio archivo con ganancia, así que la correlación en su
    segundo es ~1 (52h: boom 0.994, riser 0.979); sin SFX, el
    mejor asset queda ≤ 0.22 (scooter). ``min_ncc`` sale de
    config.yaml (validator.sfx_min_ncc) vía template_gate; sin él,
    la constante calibrada. Nunca levanta: sin audio o sin
    decodificar, no encontrado con el motivo.
    """
    import subprocess

    threshold = (_SFX_MIN_NCC if min_ncc is None else float(min_ncc))
    try:
        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a",
             "-show_entries", "stream=codec_type",
             "-of", "csv=p=0", str(clip_path)],
            capture_output=True, text=True, timeout=30)
        has_audio = "audio" in (probe.stdout or "")
    except Exception:  # noqa: BLE001 - sin ffprobe no hay audio
        has_audio = False
    if not has_audio:
        return {"found": False, "effect": None, "corr": 0.0,
                "lag_s": None,
                "motivo": "sin pista de audio: SFX no verificable"}
    try:
        from .audio import decode_audio
        audio, sr = decode_audio(str(clip_path))
    except Exception as exc:  # noqa: BLE001 - el audio no tumba
        return {"found": False, "effect": None, "corr": 0.0,
                "lag_s": None,
                "motivo": f"audio no decodificable: {exc}"}
    if len(audio) == 0:
        return {"found": False, "effect": None, "corr": 0.0,
                "lag_s": None, "motivo": "audio vacío"}
    try:
        from .sfx_mix import EFFECTS
    except Exception as exc:  # noqa: BLE001
        return {"found": False, "effect": None, "corr": 0.0,
                "lag_s": None,
                "motivo": f"pack SFX no disponible: {exc}"}
    best = {"effect": None, "corr": 0.0, "lag_s": None}
    for effect in EFFECTS:
        try:
            template, _sr = _sfx_template(effect, sr)
        except Exception:  # noqa: BLE001 - un asset roto no tumba
            continue
        if len(template) == 0 or len(audio) < len(template):
            continue
        corr, lag = _ncc_best(audio, template, sr)
        if corr > best["corr"]:
            best = {"effect": effect, "corr": corr, "lag_s": lag}
    found = best["corr"] >= threshold
    best["found"] = found
    best["motivo"] = "" if found else (
        "sin SFX del pack en el audio "
        f"(mejor NCC {best['corr']:.2f}"
        + (f" con {best['effect']}" if best.get("effect") else "")
        + f", mínimo {threshold:.2f})")
    return best


def _srt_active_times(srt_path):
    """(inicio, fin) en segundos de cada entrada de un .srt, o [].

    Si no hay SRT o no se puede leer, []: el chequeo de presencia
    de subtítulos queda débil (se registra) y nunca se inventa.
    """
    if not srt_path or not os.path.isfile(str(srt_path)):
        return []
    try:
        with open(srt_path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return []

    def _to_s(ts):
        parts = ts.strip().replace(",", ".").split(":")
        try:
            if len(parts) == 3:
                h, m, s = parts
                return int(h) * 3600 + int(m) * 60 + float(s)
            if len(parts) == 2:
                m, s = parts
                return int(m) * 60 + float(s)
        except ValueError:
            return None
        return None

    spans = []
    for line in text.splitlines():
        if "-->" not in line:
            continue
        a, b = line.split("-->", 1)
        start, end = _to_s(a), _to_s(b)
        if start is not None and end is not None and end > start:
            spans.append((start, end))
    return spans


def _is_active(ts, spans, margin=0.5):
    """True si el instante cae dentro de algún tramo de subtítulo."""
    return any(s - margin <= ts <= e + margin for s, e in spans)


def extract_gate_frames(clip_path, out_dir, every_s, max_frames=None):
    """Fotogramas muestreados en TODO el clip (no 4, no pre-render).

    Un fotograma cada ``every_s`` segundos (de config.yaml), con
    tope ``max_frames``. Devuelve [{"path", "ts"}]. Lanza
    FileNotFoundError si no hay clip y RuntimeError si ffmpeg falla.
    """
    from .thumbnails import _extract_frame, get_duration

    clip_path = str(clip_path)
    if not os.path.isfile(clip_path):
        raise FileNotFoundError(f"clip no encontrado: {clip_path}")
    duration = get_duration(clip_path) or 0.0
    if duration <= 0:
        raise RuntimeError(f"sin duración medible: {clip_path}")
    times = []
    t = 1.0
    while t < duration - 0.5:
        times.append(round(t, 2))
        t += float(every_s)
    if not times:
        times = [max(0.5, duration / 2.0)]
    if max_frames is not None:
        times = times[:int(max_frames)]
    os.makedirs(out_dir, exist_ok=True)
    frames = []
    for i, ts in enumerate(times, start=1):
        path = _extract_frame(
            clip_path, ts,
            os.path.join(out_dir, f"gate_{i:02d}_{ts:.1f}s.jpg"))
        frames.append({"path": str(path), "ts": float(ts)})
    return frames


def _haar_faces_on_band(band_arr, min_face_w):
    """Caras Haar en la banda de webcam (array RGB 1080x702).

    Devuelve [(x, y, w, h)] en px de la banda, o None si Haar no
    está disponible en este entorno (cv2 sin CascadeClassifier).
    Es el eslabón "face-crop" de la cadena.
    """
    try:
        from .render import _haar_classifier
    except ImportError:
        return None
    clf = _haar_classifier()
    if clf is False or clf is None:
        return None
    try:
        import cv2
        gray = cv2.cvtColor(band_arr, cv2.COLOR_RGB2GRAY)
    except ImportError:
        return None
    try:
        faces = clf.detectMultiScale(
            gray, scaleFactor=1.1, minNeighbors=4,
            minSize=(int(min_face_w), int(min_face_w)))
    except Exception:  # noqa: BLE001 - Haar nunca tumba el gate
        return None
    return [(int(x), int(y), int(w), int(h)) for x, y, w, h in faces]


def _band_video(clip_path, out_path, recipe):
    """Vídeo solo con la zona de cámara de la receta.

    Crop a la caja ``cam`` de la plantilla (p. ej. 1080x702:0:0 en
    willyrex, 583x595:248:0 en rdjavi): es lo que ve YuNet.
    """
    import subprocess
    cam = recipe["cam"]
    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(clip_path),
           "-vf", (f"crop={cam['w']}:{cam['h']}:{cam['x']}:"
                   f"{cam['y']}"),
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
           "-an", str(out_path)]
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    return out_path


def face_gate(clip_path, vcfg, recipe, frames=None, out_dir=None,
              facecrop_fn=None, edge_fn=None, yunet_fn=None, avatar=False):
    """Cara visible en el VÍDEO FINAL, a lo largo de todo el clip.

    Cadena de detección en ESTE orden (fallbacks): face-crop
    (Haar sobre la zona de cámara de LA PLANTILLA DEL CLIP),
    bordes fijos (rectángulo de cámara con bordes que no se
    mueven) y YuNet (cara estable + rectángulo). El primer eslabón
    que encuentra cara en >= ``face_min_share`` de las muestras
    hace pasar la puerta. Si un eslabón encuentra cara pero por
    debajo del mínimo, es DUDA: no pasa, pero NO cierra la
    cadena (se guarda y se sigue con el siguiente eslabón: YuNet
    puede verla donde Haar no — caso 117, Haar 5/20 y YuNet
    12/12). Si un eslabón no encuentra ninguna cara, se sigue
    con el siguiente fallback (un detector que no ve la cara no
    es duda, es "no la encontró"). Si ningún eslabón encuentra
    cara, no pasa; si alguno dejó duda, se devuelve la duda con
    más muestras (no un fallo limpio). Si ningún detector está
    disponible en el entorno, no pasa (se registra como fallo de
    entorno, no como aprobado).

    ``recipe`` es la receta de la plantilla (config.yaml
    `templates`): la cara se busca en su zona de cámara, no en
    una banda fija (en rdjavi la cámara es centrada 583x595, no
    ancho completo).
    como fallo de entorno, no como aprobado).

    ``facecrop_fn`` / ``edge_fn`` / ``yunet_fn``: inyectables en
    tests (por defecto, los detectores reales). Devuelven el dict
    de la puerta: pasa, método, muestras con cara, totales, anchos
    de cara y detalle por eslabón.

    ``avatar`` (I-23, spec §5.2): True cuando la decisión §4.3
    encontró un candidato avatar sin cara humana en este segmento.
    Haar no ve avatares, así que la puerta se salta entera y
    devuelve el centinela pasa=True/method="avatar" SIN leer
    ``recipe["cam"]`` para la cara (sin él, un avatar re-renderizado
    seguiría fallando la puerta dura "cara" aunque el layout fuese
    correcto: clip 244, share 0,05). El ``motivo`` es "" (M-18: la
    explicación vive en ``detail``, no en ``motivo``) y ``share``
    es None (los consumidores deben usar ``(share or 0)``).
    """
    if avatar:
        return {"pasa": True, "method": "avatar", "motivo": "",
                "share": None, "frames": 0, "frames_with_face": 0,
                "frames_total": len(frames) if frames else 0,
                "face_widths": [], "links": {}, "duda": False,
                "detail": ("avatar reactivo por decisión §4.3: "
                           "Haar no aplica")}
    min_share = float(vcfg["face_min_share"])
    min_frames = int(vcfg["face_min_frames"])
    cam = recipe["cam"]
    cam_w = int(cam["w"])
    cam_y1 = int(cam["y"]) + int(cam["h"])
    game_y0 = int(recipe["game"]["y0"])
    min_face_w = float(vcfg["face_min_width_frac"]) * cam_w
    out_dir = out_dir or os.path.join(
        os.path.dirname(str(clip_path)), "final_gate")
    os.makedirs(out_dir, exist_ok=True)
    links = {}
    # Duda guardada (no devuelta): un eslabón que ve cara pero por
    # debajo del mínimo no cierra la cadena; si ningún eslabón
    # pasa, se devuelve la duda con más muestras al final.
    duda_result = None
    try:
        frames = frames or extract_gate_frames(
            clip_path, out_dir,
            every_s=float(vcfg["face_sample_every_s"]),
            max_frames=_GATE_MAX_FRAMES)
    except (FileNotFoundError, RuntimeError, OSError) as exc:
        return {"pasa": False, "method": None, "share": 0.0,
                "frames_with_face": 0, "frames_total": 0,
                "face_widths": [], "links": {},
                "motivo": f"sin fotogramas para la puerta de cara: {exc}",
                "duda": False}
    total = len(frames)
    band_arrays = []
    for fr in frames:
        try:
            arr = _frame_array(fr["path"])
        except (OSError, ValueError):
            continue
        band_arrays.append((fr["ts"], arr[
            int(cam["y"]):int(cam["y"]) + int(cam["h"]),
            int(cam["x"]):int(cam["x"]) + int(cam["w"]), :]))
    if len(band_arrays) < max(1, min(min_frames, total)):
        return {"pasa": False, "method": None, "share": 0.0,
                "frames_with_face": 0, "frames_total": total,
                "face_widths": [], "links": links,
                "motivo": ("muy pocos fotogramas legibles para la "
                           "puerta de cara"),
                "duda": False}
    n = len(band_arrays)

    # Eslabón 1: face-crop (Haar en cada fotograma de la banda).
    if facecrop_fn is not None:
        crop = facecrop_fn(band_arrays, min_face_w)
    else:
        crop = None
        per_frame = []
        for _ts, band in band_arrays:
            faces = _haar_faces_on_band(band, min_face_w)
            if faces is None:
                per_frame = None
                break
            per_frame.append(faces)
        if per_frame is not None:
            crop = {"available": True,
                    "frames_with_face": sum(
                        1 for f in per_frame if f),
                    "frames_total": n,
                    "face_widths": [w for f in per_frame
                                    for (_x, _y, w, _h) in f],
                    "detail": "Haar en la banda de webcam"}
        else:
            crop = {"available": False,
                    "detail": "Haar no disponible en este entorno"}
    links["facecrop"] = crop
    if crop.get("available"):
        share = crop["frames_with_face"] / max(1, crop["frames_total"])
        if share >= min_share:
            return {"pasa": True, "method": "facecrop", "share": share,
                    "frames_with_face": crop["frames_with_face"],
                    "frames_total": crop["frames_total"],
                    "face_widths": crop.get("face_widths") or [],
                    "links": links, "motivo": "",
                    "duda": False}
        if crop["frames_with_face"] > 0:
            # Duda: se guarda y se sigue la cadena (YuNet puede
            # ver la cara donde Haar no: caso 117).
            duda_result = {"pasa": False, "method": "facecrop",
                           "share": share,
                           "frames_with_face": crop["frames_with_face"],
                           "frames_total": crop["frames_total"],
                           "face_widths": crop.get("face_widths") or [],
                           "links": links,
                           "motivo": (f"cara en solo "
                                      f"{crop['frames_with_face']}/"
                                      f"{crop['frames_total']} muestras "
                                      f"({share:.0%}, mínimo "
                                      f"{min_share:.0%}): duda, no pasa"),
                           "duda": True}
        # 0 caras: no es duda, es "no la encontró": se sigue con
        # bordes y YuNet (fallbacks en ese orden).

    # Eslabón 2: bordes fijos (rectángulo de cámara en el vídeo
    # final + cara dentro de ese rectángulo). En un render correcto
    # (banda a ancho completo) no hay rectángulo interior: el
    # eslabón no dispara y se sigue a YuNet, no es un fallo.
    if edge_fn is not None:
        edge = edge_fn(clip_path, band_arrays, min_face_w)
    else:
        edge = None
        try:
            from .edge_facecam import detect as _edge_detect
            found = _edge_detect(clip_path)
        except Exception:  # noqa: BLE001 - el rescate nunca tumba
            found = None
        if not found:
            edge = {"available": True, "fired": False,
                    "detail": "sin rectángulo fijo (banda a ancho "
                              "completo, lo esperado)"}
        else:
            bx, by = int(found["x"]), int(found["y"])
            bw, bh = int(found["w"]), int(found["h"])
            in_band = by < cam_y1 and by + bh <= game_y0
            inside = 0
            for _ts, band in band_arrays:
                sub = band[max(0, by):by + bh, max(0, bx):bx + bw]
                if sub.size == 0:
                    continue
                faces = _haar_faces_on_band(
                    sub, min_face_w * 0.5)
                if faces:
                    inside += 1
            edge = {"available": True, "fired": bool(in_band),
                    "box": [bx, by, bw, bh],
                    "frames_with_face": inside, "frames_total": n,
                    "detail": ("rectángulo fijo "
                               f"{[bx, by, bw, bh]} "
                               f"con cara dentro en {inside}/{n} "
                               "muestras" if in_band else
                               "rectángulo fijo fuera de la banda "
                               "de webcam (layout no-Willyrex)")}
    links["edge"] = edge
    if edge.get("available") and edge.get("fired"):
        share = edge["frames_with_face"] / max(1, edge["frames_total"])
        if share >= min_share:
            return {"pasa": True, "method": "edge", "share": share,
                    "frames_with_face": edge["frames_with_face"],
                    "frames_total": edge["frames_total"],
                    "face_widths": [],
                    "links": links, "motivo": "",
                    "duda": False}
        if edge["frames_with_face"] > 0:
            # Duda: se guarda y se sigue a YuNet (misma regla que
            # en el eslabón face-crop).
            if duda_result is None or (
                    edge["frames_with_face"]
                    > duda_result["frames_with_face"]):
                duda_result = {"pasa": False, "method": "edge",
                               "share": share,
                               "frames_with_face":
                                   edge["frames_with_face"],
                               "frames_total": edge["frames_total"],
                               "face_widths": [],
                               "links": links,
                               "motivo": (f"rectángulo fijo con cara en "
                                          f"solo {edge['frames_with_face']}/"
                                          f"{edge['frames_total']} muestras: "
                                          "duda, no pasa"),
                               "duda": True}
        # 0 caras dentro del rectángulo: no es duda, se sigue a YuNet.

    # Eslabón 3: YuNet (cara estable en el vídeo de la banda).
    if yunet_fn is not None:
        yunet = yunet_fn(clip_path, band_arrays)
    else:
        yunet = None
        try:
            band_video = _band_video(
                clip_path, os.path.join(out_dir, "band.mp4"), recipe)
            from .yunet_facecam import find_cam
            res = find_cam(band_video)
        except Exception as exc:  # noqa: BLE001 - YuNet nunca tumba
            res = {"mode": "none", "confidence": 0.0,
                   "reason": f"YuNet no disponible: {exc}"}
        mode = (res or {}).get("mode")
        if mode in ("cam", "face"):
            face = (res or {}).get("face") or []
            widths = []
            if len(face) == 4:
                widths = [float(face[2]) * cam_w]
            yunet = {"available": True, "fired": True,
                     "frames_with_face": n, "frames_total": n,
                     "face_widths": widths,
                     "detail": (f"YuNet modo {mode}, confianza "
                                f"{(res or {}).get('confidence')}: "
                                f"{(res or {}).get('reason') or ''}")}
        else:
            yunet = {"available": True, "fired": False,
                     "detail": (f"YuNet modo {mode}: "
                                f"{(res or {}).get('reason') or ''}")}
    links["yunet"] = yunet
    if yunet.get("available") and yunet.get("fired"):
        return {"pasa": True, "method": "yunet", "share": 1.0,
                "frames_with_face": yunet.get("frames_with_face") or n,
                "frames_total": yunet.get("frames_total") or n,
                "face_widths": yunet.get("face_widths") or [],
                "links": links, "motivo": "",
                "duda": False}
    # Ningún eslabón pasó. Si alguno dejó duda, se devuelve la
    # duda (con los links completos), no un fallo limpio.
    if duda_result is not None:
        duda_result["links"] = links
        return duda_result
    tried = [k for k, v in links.items() if v.get("available")]
    if not tried:
        motivo = ("sin detector de cara disponible en este entorno "
                  "(ni Haar, ni bordes, ni YuNet): no se puede "
                  "verificar la cara, no pasa")
    else:
        motivo = ("sin cara verificada en el vídeo final "
                  f"(eslabones probados: {', '.join(tried)})")
    return {"pasa": False, "method": None, "share": 0.0,
            "frames_with_face": 0, "frames_total": total,
            "face_widths": [], "links": links, "motivo": motivo,
            "duda": False}


def _check_sfx(check, clip_path, vcfg, sfx_events):
    """SFX del pack en el audio. 2026-11-24: la puerta verifica lo
    que SE DECIDIÓ poner, no lo que nunca se decidió. decide_sfx
    devuelve [] por diseño en clips hablados sin dip de silencio
    ni grito ni fail (sin boom, sin riser, sin fail); exigir SFX
    entonces rechaza clips buenos (run 45299157326: 4/5 cortes con
    sfx []). Si no se decidió nada (sfx_events == []), el chequeo
    pasa. Si se decidió SFX y no aparece en el audio, sigue
    fallando: el mezclador roto sigue detectándose (apply_sfx traga
    errores y devuelve el vídeo sin tocar, y su early-return
    `reused` devuelve events: [] sin mezclar). Sin sfx_events
    (None: llamador sin la info), se exige presencia como antes.
    El SFX se mezcla con apply_sfx con independencia de la
    plantilla: se llama desde las ramas word_white y sin_webcam.
    """
    if sfx_events is not None and len(sfx_events) == 0:
        check("sfx_presente", True,
               "sin SFX decididos (decide_sfx vacío)", "")
    else:
        sfx = detect_sfx_in_clip(
            clip_path, min_ncc=float(vcfg["sfx_min_ncc"]))
        if sfx["found"]:
            check("sfx_presente", True,
                   f"{sfx['effect']} (NCC {sfx['corr']:.2f} en "
                   f"t={sfx['lag_s']:.1f}s)", "")
        else:
            check("sfx_presente", False,
                   f"mejor NCC {sfx['corr']:.2f}",
                   sfx.get("motivo") or "sin SFX del pack en el audio")


def template_gate(clip_path, vcfg, recipe, frames=None, srt_path=None,
                  face_result=None, out_dir=None, sfx_events=None,
                  template_name=None):
    """La receta en el VÍDEO FINAL: montaje + fuentes + subtítulos.

    Comprueba en píxeles, sobre los mismos fotogramas muestreados
    en todo el clip, la receta de LA PLANTILLA DEL CLIP
    (config.yaml `templates`, `recipe`): rdjavi v1 (karaoke al pie
    de la cámara), willyrex v2 (fijos amarillos en banda inferior),
    rubius (blancos palabra por palabra sobre el gameplay) o
    rubius_sin_webcam (gameplay a pantalla completa, sin cámara).
    La regla "subtítulos sobre el gameplay" es POR PLANTILLA: en
    rubius VAN sobre el gameplay y eso es correcto; en rdjavi y
    willyrex siguen prohibidos.

    ``template_name`` (§6.5): la plantilla resuelta por
    ``validate_final_clip``. La rama rubius_sin_webcam despacha POR
    NOMBRE antes del despacho por ``subs_style`` (su subs_style es
    word_white, el mismo que rubius — mentiría sobre los subtítulos
    usar un valor distinto para distinguirlas). Sin él, el despacho
    actual por subs_style.

    ``sfx_events`` es la lista de eventos SFX que apply_sfx
    decidió mezclar (None = el llamador no la conoce: se exige
    presencia como antes; [] = no se decidió nada: el chequeo
    pasa, ver sfx_presente abajo).

    Sin SRT, la presencia de subtítulos no se puede verificar y
    queda registrada como débil (nunca se inventa): el resto de
    chequeos sigue. Devuelve {pasa, checks, fallos, motivo}.
    """
    out_dir = out_dir or os.path.join(
        os.path.dirname(str(clip_path)), "final_gate")
    checks = {}

    def _check(name, ok, medicion, motivo=""):
        checks[name] = {"pasa": bool(ok), "medicion": medicion,
                        "motivo": motivo if not ok else ""}
        return bool(ok)

    try:
        frames = frames or extract_gate_frames(
            clip_path, out_dir,
            every_s=float(vcfg["face_sample_every_s"]),
            max_frames=_GATE_MAX_FRAMES)
    except (FileNotFoundError, RuntimeError, OSError) as exc:
        return {"pasa": False, "checks": checks,
                "fallos": ["sin_fotogramas"],
                "motivo": f"sin fotogramas para la plantilla: {exc}"}
    spans = _srt_active_times(srt_path)
    arrays = []
    for fr in frames:
        try:
            arrays.append((fr["ts"], _frame_array(fr["path"])))
        except (OSError, ValueError):
            continue
    if not arrays:
        return {"pasa": False, "checks": checks,
                "fallos": ["sin_fotogramas"],
                "motivo": "ningún fotograma legible para la plantilla"}
    # 1. Dimensiones 1080x1920 (común a las cuatro).
    h0, w0 = arrays[0][1].shape[:2]
    _check("dimensiones", (w0, h0) == (W, H),
           f"{w0}x{h0}", "el clip no es 1080x1920")
    # Rama POR NOMBRE DE PLANTILLA (§6.5), antes del despacho por
    # subs_style: rubius_sin_webcam comparte subs_style word_white
    # con rubius pero no tiene `cam` (su _template_word_white
    # levantaría KeyError) ni cámara que verificar.
    if template_name == "rubius_sin_webcam":
        _template_fullscreen_game(
            _check, arrays, spans, recipe, face_result, vcfg=vcfg)
        _check_sfx(_check, clip_path, vcfg, sfx_events)
        style = None
    else:
        style = (recipe or {}).get("subs_style")
    if style == "fixed_yellow":
        _template_fixed_yellow(
            _check, arrays, spans, recipe, face_result)
    elif style == "karaoke":
        _template_karaoke(_check, arrays, spans, recipe, face_result)
    elif style == "word_white":
        _template_word_white(
            _check, arrays, spans, recipe, face_result, vcfg=vcfg)
        _check_sfx(_check, clip_path, vcfg, sfx_events)
    elif style is None and template_name == "rubius_sin_webcam":
        pass  # rama por nombre ya ejecutada arriba
    else:
        return {"pasa": False, "checks": checks,
                "fallos": ["subs_style"],
                "motivo": ("plantilla: subs_style desconocido "
                           f"{style!r}")}
    # Fuente del estilo disponible en el entorno (la letra Arial
    # Black es la de las cuatro recetas; sin ella libass cae a otra
    # fuente y el clip no sigue la receta aunque el montaje lo sea).
    font_ok, font_detail = _arial_black_available()
    if font_ok is None:
        _check("fuente_ariblk", True,
               f"no verificable: {font_detail}", "")
    else:
        _check("fuente_ariblk", bool(font_ok), font_detail,
               "fuente Arial Black no disponible en este entorno")
    fallos = [k for k, v in checks.items() if not v["pasa"]]
    motivo = ""
    if fallos:
        motivo = "plantilla: " + ", ".join(
            f"{k} ({checks[k]['motivo'] or checks[k]['medicion']})"
            for k in fallos)
    return {"pasa": not fallos, "checks": checks, "fallos": fallos,
            "motivo": motivo}


def _template_share(arrays, pred):
    if not arrays:
        return 0.0
    return sum(1 for _ts, a in arrays if pred(a)) / len(arrays)


def _template_fixed_yellow(check, arrays, spans, recipe, face_result):
    """Receta willyrex (v2): dos bandas negras, título en el medio,
    subtítulos fijos amarillos abajo, nada sobre el gameplay."""
    import numpy as np

    cam = recipe["cam"]
    cam_y1 = int(cam["y"]) + int(cam["h"])
    ty0, ty1 = (int(recipe["title_band"]["y0"]),
                int(recipe["title_band"]["y1"]))
    gy0, gy1 = (int(recipe["game"]["y0"]),
                int(recipe["game"]["y1"]))
    sy0, sy1 = (int(recipe["subs_band"]["y0"]),
                int(recipe["subs_band"]["y1"]))
    active = [(ts, a) for ts, a in arrays
              if not spans or _is_active(ts, spans)]
    # Banda del medio negra con título blanco.
    title_black = _template_share(
        arrays,
        lambda a: _luma(a[ty0:ty1]).mean() < _GATE_BLACK_LUMA)
    title_text = _template_share(
        arrays,
        lambda a: _count_color(a[ty0:ty1], _WHITE) > _GATE_TEXT_PX)
    check("banda_titulo", title_black >= 0.8 and title_text >= 0.5,
          f"negra {title_black:.0%}, texto blanco {title_text:.0%}",
          "sin banda negra del medio con título blanco")
    # Gameplay presente (no vacío/negro).
    game_ok = _template_share(
        arrays,
        lambda a: _luma(a[gy0:gy1]).mean() > _GATE_GAME_LUMA_MIN
        and _luma(a[gy0:gy1]).std() > 5.0)
    check("gameplay", game_ok >= 0.8, f"presente {game_ok:.0%}",
          "gameplay vacío o negro")
    # Banda inferior negra.
    subs_black = _template_share(
        arrays,
        lambda a: _luma(a[sy0:sy1]).mean() < _GATE_BLACK_LUMA)
    check("banda_subtitulos", subs_black >= 0.8,
          f"negra {subs_black:.0%}", "sin banda negra inferior")
    # Subtítulos amarillos en la banda inferior (solo con SRT).
    if spans and active:
        yellow_share = sum(
            1 for _ts, a in active
            if _count_color(a[sy0:sy1], _YELLOW)
            > _GATE_SUB_PX) / len(active)
        check("subtitulos_amarillos", yellow_share >= 0.5,
              f"amarillos en {yellow_share:.0%} de los instantes "
              "con subtítulo",
              "sin subtítulos amarillos en la banda inferior")
    else:
        check("subtitulos_amarillos", True,
              "sin SRT: presencia no verificada (débil)",
              "")
    # Nada de subtítulos sobre el gameplay (franja inferior,
    # centro: ahí caería un subtítulo quemado con MarginV viejo).
    over_game = 0
    for _ts, a in active or arrays:
        strip = a[gy1 - 140:gy1, 200:880]
        if _count_color(strip, _YELLOW) > _GATE_SUB_PX:
            over_game += 1
    check("subs_sin_solapar", over_game == 0,
          f"{over_game} fotogramas con amarillo sobre el gameplay",
          "subtítulos sobre el gameplay (tapan los del juego)")
    # Nada de karaoke: texto blanco en la banda inferior.
    karaoke = 0
    for _ts, a in active or arrays:
        if _count_color(a[sy0:sy1], _WHITE) > _GATE_SUB_PX:
            karaoke += 1
    check("sin_karaoke", karaoke == 0,
          f"{karaoke} fotogramas con texto blanco en la banda "
          "inferior",
          "subtítulos karaoke (palabras en blanco)")
    # Cámara a ancho completo: si el eslabón de bordes encontró
    # un rectángulo dentro de la banda, no es a ancho completo.
    _check_full_width(check, face_result)
    # Sin fondo borroso: energía de bordes en las franjas
    # laterales de la banda vs centro (cámara centrada sobre fondo
    # desenfocado = laterales mucho más borrosos que el centro).
    ratios = []
    for _ts, a in arrays:
        band = _luma(a[:cam_y1])
        gy, gx = np.gradient(band)
        energy = np.abs(gx) + np.abs(gy)
        edge_e = float(np.concatenate(
            [energy[:, :120].ravel(),
             energy[:, -120:].ravel()]).mean())
        center_e = float(energy[:, 360:720].mean())
        if center_e > 0:
            ratios.append(edge_e / center_e)
    if ratios:
        ratios.sort()
        median_ratio = ratios[len(ratios) // 2]
        check("sin_fondo_borroso", median_ratio >= _GATE_BLUR_RATIO,
              f"ratio bordes/centro {median_ratio:.2f}",
              "fondo borroso detrás de la cámara")
    else:
        check("sin_fondo_borroso", True, "sin medida", "")
    _check_cam_live(check, arrays, cam)


def _template_karaoke(check, arrays, spans, recipe, face_result):
    """Receta rdjavi (v1): streamer centrado 583x595 sobre fondo
    desenfocado, karaoke al pie de la cámara, gameplay abajo y
    barra negra inferior vacía."""
    import numpy as np

    cam = recipe["cam"]
    cx0, cy0 = int(cam["x"]), int(cam["y"])
    cx1, cy1 = cx0 + int(cam["w"]), cy0 + int(cam["h"])
    ky0, ky1 = (int(recipe["karaoke_band"]["y0"]),
                int(recipe["karaoke_band"]["y1"]))
    gy0, gy1 = (int(recipe["game"]["y0"]),
                int(recipe["game"]["y1"]))
    sy0, sy1 = (int(recipe["subs_band"]["y0"]),
                int(recipe["subs_band"]["y1"]))
    active = [(ts, a) for ts, a in arrays
              if not spans or _is_active(ts, spans)]
    # Cámara centrada con textura + laterales desenfocados (el
    # fondo morado/magenta es liso: su energía de bordes es mucho
    # menor que la de la cámara).
    ratios = []
    cam_std_ok = 0
    for _ts, a in arrays:
        band = _luma(a[cy0:cy1])
        gy, gx = np.gradient(band)
        energy = np.abs(gx) + np.abs(gy)
        lat = float(np.concatenate(
            [energy[:, :cx0].ravel(),
             energy[:, cx1:].ravel()]).mean()) if cx0 > 0 else 0.0
        cen = float(energy[:, cx0:cx1].mean())
        if cen > 0:
            ratios.append(lat / cen)
        if float(_luma(a[cy0:cy1, cx0:cx1]).std()) > 5.0:
            cam_std_ok += 1
    if ratios:
        ratios.sort()
        median_ratio = ratios[len(ratios) // 2]
    else:
        median_ratio = 0.0
    cam_share = cam_std_ok / len(arrays) if arrays else 0.0
    check("camara_centrada",
          median_ratio < 0.5 and cam_share >= 0.8,
          f"ratio laterales/cámara {median_ratio:.2f}, cámara con "
          f"textura {cam_share:.0%}",
          "cámara no centrada con fondo desenfocado")
    # Karaoke al pie de la cámara: palabra activa amarilla + resto
    # blanco en la banda 595-749 (solo con SRT).
    if spans and active:
        yellow_share = sum(
            1 for _ts, a in active
            if _count_color(a[ky0:ky1], _YELLOW)
            > _GATE_SUB_PX) / len(active)
        white_share = sum(
            1 for _ts, a in active
            if _count_color(a[ky0:ky1], _WHITE)
            > _GATE_SUB_PX) / len(active)
        check("banda_karaoke",
              yellow_share >= 0.5 and white_share >= 0.3,
              f"amarillo {yellow_share:.0%}, blanco "
              f"{white_share:.0%} en instantes con subtítulo",
              "sin karaoke (amarillo + blanco) al pie de la cámara")
    else:
        check("banda_karaoke", True,
              "sin SRT: presencia no verificada (débil)", "")
    # Gameplay presente (no vacío/negro).
    game_ok = _template_share(
        arrays,
        lambda a: _luma(a[gy0:gy1]).mean() > _GATE_GAME_LUMA_MIN
        and _luma(a[gy0:gy1]).std() > 5.0)
    check("gameplay", game_ok >= 0.8, f"presente {game_ok:.0%}",
          "gameplay vacío o negro")
    # Barra negra inferior vacía.
    subs_black = _template_share(
        arrays,
        lambda a: _luma(a[sy0:sy1]).mean() < _GATE_BLACK_LUMA)
    check("barra_negra", subs_black >= 0.8,
          f"negra {subs_black:.0%}", "sin barra negra inferior")
    # Nada de subtítulos sobre el gameplay (franja justo bajo la
    # banda karaoke: ahí caería un karaoke mal quemado).
    over_game = 0
    for _ts, a in active or arrays:
        strip = a[ky1 + 10:ky1 + 150, 200:880]
        if _count_color(strip, _YELLOW) > _GATE_SUB_PX:
            over_game += 1
    check("subs_sin_solapar", over_game == 0,
          f"{over_game} fotogramas con amarillo sobre el gameplay",
          "subtítulos sobre el gameplay (tapan los del juego)")
    # Nada de texto en la barra inferior (en v1 no van subtítulos
    # ahí: ni amarillos fijos ni karaoke).
    in_bar = 0
    for _ts, a in active or arrays:
        if (_count_color(a[sy0:sy1], _WHITE) > _GATE_SUB_PX
                or _count_color(a[sy0:sy1], _YELLOW)
                > _GATE_SUB_PX):
            in_bar += 1
    check("sin_subs_en_barra", in_bar == 0,
          f"{in_bar} fotogramas con texto en la barra inferior",
          "subtítulos en la barra inferior (van al pie de cámara)")
    _check_cam_live(check, arrays, cam)


def _check_banner(check, arrays, recipe, vcfg=None):
    """Título en banner amarillo TRANSITORIO (t=0.5-3.5 s de la
    receta): tiene que aparecer en esa ventana, con el amarillo
    DOMINANDO su zona, O como texto amarillo sobre fondo casi
    negro (caso 170: _banner_title_present, rama b). Un conteo
    bajo de píxeles amarillos lo pasa cualquier escena de juego
    con amarillo (caso scooter 2026-11-21: 890 px amarillos de
    la calle en la zona del banner, sin banner).

    Compartido por rubius y rubius_sin_webcam (misma geometría
    de banner, §6.1): misma medida, mismos umbrales. ``vcfg``
    opcional: sin él, las constantes calibradas del módulo.
    """
    banner = recipe["title_banner"]
    bx0, bx1 = int(banner["x0"]), int(banner["x1"])
    by0, by1 = int(banner["y0"]), int(banner["y1"])
    t0 = float(vcfg["rubius_banner_t0"]) if vcfg else _RUBIUS_BANNER_T0
    t1 = float(vcfg["rubius_banner_t1"]) if vcfg else _RUBIUS_BANNER_T1
    yellow_frac = (float(vcfg["rubius_banner_yellow_frac"]) if vcfg
                   else _RUBIUS_BANNER_YELLOW_FRAC)
    window = [(ts, a) for ts, a in arrays
              if t0 <= ts <= t1]
    pool = window if window else arrays
    banner_frames = 0
    best_frac = 0.0
    best_detail = ""
    for _ts, a in pool:
        zone = a[by0:by1, bx0:bx1]
        frac = _banner_yellow_frac(zone)
        best_frac = max(best_frac, frac)
        ok, detail = _banner_title_present(zone, yellow_frac)
        if ok:
            banner_frames += 1
            best_detail = detail
    check("titulo_banner", banner_frames >= 1,
          f"banner en {banner_frames}/{len(pool)} fotogramas de "
          f"la ventana (amarillo máx. {best_frac:.0%}"
          + (f", {best_detail}" if best_detail else "") + ")",
          f"sin banner amarillo de título en t={t0}-{t1} s")


def _check_subs_word_white(check, arrays, spans, recipe, vcfg=None):
    """Subtítulos blancos palabra por palabra sobre el gameplay
    (zona central de la franja 900-1020; solo con SRT) + una
    palabra a la vez (el subtítulo centrado nunca toca los dos
    bordes de su zona a la vez; una línea completa sí).

    Compartido por rubius y rubius_sin_webcam (§6.1): misma
    medida, mismos umbrales. Los instantes activos son los de
    fuera de la ventana del banner (make_word_ass suprime las
    palabras que caen ahí: contar esos instantes como activos era
    el falso negativo del 174) y con pertenencia estricta al cue
    (sin margen: un instante 0.5 s antes de la palabra no tiene
    palabra en pantalla).
    """
    zy0, zy1 = (int(recipe["subs_zone"]["y0"]),
                int(recipe["subs_zone"]["y1"]))
    t0 = float(vcfg["rubius_banner_t0"]) if vcfg else _RUBIUS_BANNER_T0
    t1 = float(vcfg["rubius_banner_t1"]) if vcfg else _RUBIUS_BANNER_T1
    edge_w = int(vcfg["rubius_subs_edge_w"]) if vcfg else None
    outline_frac = (float(vcfg["rubius_subs_outline_frac"]) if vcfg
                    else _RUBIUS_SUBS_OUTLINE_FRAC)
    active = [(ts, a) for ts, a in arrays
              if not spans or (_is_active(ts, spans, margin=0)
                              and not (t0 <= ts <= t1))]
    # El umbral es el de UNA palabra corta (_GATE_SUB_WORD_PX): con
    # habla escasa y palabras cortas, 300 px pedía más blanco
    # del que cabe en una palabra (caso 174: palabra real de
    # 1679 px, pero el instante con una sola palabra corta no
    # llegaba a 300). V7: el suelo es el de texto presente (50
    # px) para que tampoco se pierda un glifo fino de 1-2 letras
    # degradado por contorno y JPEG.
    if spans and active:
        white_share = sum(
            1 for _ts, a in active
            if _count_color(a[zy0:zy1, 350:730], _WHITE)
            > _GATE_SUB_WORD_PX) / len(active)
        check("subtitulos_blancos", white_share >= 0.5,
              f"blancos en {white_share:.0%} de los instantes con "
              "subtítulo",
              "sin subtítulos blancos sobre el gameplay")
    else:
        check("subtitulos_blancos", True,
              "sin SRT: presencia no verificada (débil)", "")
    # 2026-11-24 (Fix 3): el defecto era de ATRIBUCIÓN, no de
    # conteo — el juego claro (cielo, mapa, suelo) cubre los
    # bordes con blanco aunque el subtítulo sea una sola palabra
    # centrada (119/179 del run 45310466231: 2 fotogramas cada
    # uno). El check ya no mide blanco, mide TEXTO: blanco con
    # contorno negro pegado (``_subs_edge_outlined_coverages``,
    # por borde, umbral ``rubius_subs_outline_frac``). El scooter
    # real da 0.034-0.092 por borde; los FP 119/179, <= 0.0148.
    # Se conserva la regla de conteo Fix 2 (falla solo si hay
    # >=2 fotogramas Y >10% de los activos: la línea completa
    # real es sistemática) y NO hay vía de severidad: un solo
    # fotograma, por alto que sea su outlined, nunca falla
    # (decisión conservadora, spec §8.4).
    if spans and active:
        both = 0
        both_ts = []
        worst_l = 0.0
        worst_r = 0.0
        for _ts, a in active:
            left, right = _subs_edge_outlined_coverages(
                a, zy0, zy1, edge_w=edge_w)
            worst_l = max(worst_l, left)
            worst_r = max(worst_r, right)
            if left > outline_frac and right > outline_frac:
                both += 1
                both_ts.append(_ts)
        share = both / len(active) if active else 0.0
        check("subtitulos_una_palabra",
              not (both >= 2 and share > 0.10),
              f"{both} fotogramas con texto con contorno en ambos "
              f"bordes ({share:.0%} de {len(active)} activos; "
              f"con contorno máx L={worst_l:.3f} R={worst_r:.3f}, "
              f"umbral {outline_frac:.2f})"
              + (f" en t={both_ts}" if both_ts else ""),
              "subtítulos de línea completa (no palabra por palabra)")
    else:
        check("subtitulos_una_palabra", True,
              "sin SRT: presencia no verificada (débil)", "")


def _template_word_white(check, arrays, spans, recipe, face_result,
                         vcfg=None):
    """Receta rubius: cámara a ancho completo, gameplay
    sin bandas, título en banner amarillo transitorio, subtítulos
    blancos palabra por palabra SOBRE el gameplay (arriba).

    Los umbrales (ventana y fracción del banner, ancho y
    cobertura de los bordes de subtítulos) salen de config.yaml
    (validator.*) vía ``vcfg``; sin él, las constantes calibradas.
    """
    cam = recipe["cam"]
    gy0, gy1 = (int(recipe["game"]["y0"]),
                int(recipe["game"]["y1"]))
    # Cámara a ancho completo (sin rectángulo interior).
    _check_full_width(check, face_result)
    # Gameplay presente (no vacío/negro).
    game_ok = _template_share(
        arrays,
        lambda a: _luma(a[gy0:gy1]).mean() > _GATE_GAME_LUMA_MIN
        and _luma(a[gy0:gy1]).std() > 5.0)
    check("gameplay", game_ok >= 0.8, f"presente {game_ok:.0%}",
          "gameplay vacío o negro")
    # Sin bandas negras: ni arriba del gameplay ni abajo del todo
    # (el corte es limpio; una banda delata otra plantilla). Una
    # barra con subtítulos encima sigue siendo barra: se mide la
    # fracción de píxeles casi negros, no la media. Pero una
    # escena OSCURA del juego no es una banda: una banda real es
    # casi negra Y uniforme Y con un salto nítido al contenido
    # adyacente (el juego oscuro no tiene salto: lo de al lado
    # está igual de oscuro; un fundido a negro, tampoco).
    def _is_bar(a, y0, y1, ay0, ay1):
        zone = _luma(a[y0:y1])
        if float((zone < _GATE_BLACK_LUMA).mean()) <= 0.9:
            return False
        if float(zone.std()) > _GATE_BAR_STD:
            return False
        step = float(_luma(a[ay0:ay1]).mean()) - float(zone.mean())
        return step >= _GATE_BAR_STEP

    # La ventana adyacente está 100 px fuera de la franja (no
    # pegada a ella): una banda real puede medir hasta ~180 px y
    # si la ventana cae dentro de la banda el salto da 0 y la
    # banda no se detecta (test_rubius_con_bandas_falla).
    top_ok = _template_share(
        arrays, lambda a: not _is_bar(a, gy0, gy0 + 100,
                                      gy0 + 200, gy0 + 220))
    bottom_ok = _template_share(
        arrays, lambda a: not _is_bar(a, gy1 - 120, gy1,
                                      gy1 - 220, gy1 - 200))
    check("sin_bandas", top_ok >= 0.8 and bottom_ok >= 0.8,
          f"arriba {top_ok:.0%}, abajo {bottom_ok:.0%} sin banda "
          "negra",
          "hay banda negra (no es el corte limpio rubius)")
    # Título en banner amarillo transitorio + subtítulos blancos
    # palabra por palabra (helpers compartidos con sin_webcam).
    _check_banner(check, arrays, recipe, vcfg=vcfg)
    _check_subs_word_white(check, arrays, spans, recipe, vcfg=vcfg)
    _check_cam_live(check, arrays, cam)


def _template_fullscreen_game(check, arrays, spans, recipe, face_result,
                              vcfg=None):
    """Receta rubius_sin_webcam (§6.3): gameplay a pantalla completa,
    sin cámara. Misma firma que ``_template_word_white``.

    NO reutiliza ``_template_word_white`` tal cual: esa función lee
    ``recipe["cam"]`` (la receta nueva no tiene ``cam``) y termina
    con ``_check_full_width`` y ``_check_cam_live``, que no existen
    sin cámara. La rama nueva NO ejecuta ninguno de los dos.

    Checks: ``gameplay_puro`` (duro, la prueba positiva de layout
    que condiciona la exención de cara), banner (mismo que rubius)
    y subtítulos blancos palabra por palabra (mismos que rubius).
    El SFX se verifica aparte, en ``template_gate`` (``_check_sfx``),
    igual que en la rama word_white.
    """
    # gameplay_puro (duro): celdas SIFT distintas de destino entre
    # la mitad superior (y 0-840) y la inferior (y 840-1920) del
    # render a pantalla completa, máximo sobre ≤
    # layout_sift_max_frames (8) fotogramas repartidos con la misma
    # regla que §5.1. Un rubius duplicado mal etiquetado como
    # sin_webcam falla aquí: arriba y abajo son la misma imagen →
    # celdas altas → rechazado, no publicado. Umbral 8 por analogía
    # con layout_gate, SIN calibrar todavía sobre un render
    # sin_webcam real (§6.3: no se entrega como probado sin medirlo).
    # Usa _sift_dup directamente (NO _sift_dup_inliers: entre
    # mitades de un render a pantalla completa los inliers solos
    # también pueden colapsar por texturas repetidas del mismo
    # juego). Sin SIFT disponible: FALLO ruidoso, nunca pase por
    # defecto. NO llama a layout_gate ni a _layout_check_arrays
    # (este último lee recipe["cam"] → KeyError sin cámara).
    max_frames = (int(vcfg["layout_sift_max_frames"]) if vcfg else 8)
    threshold = (int(vcfg["layout_dup_sift_cells"]) if vcfg else 8)
    if len(arrays) > max_frames:
        idx = sorted({round(i * (len(arrays) - 1) / (max_frames - 1))
                      for i in range(max_frames)})
        sampled = [arrays[i] for i in idx]
    else:
        sampled = arrays
    sift_none = False
    max_cells = 0
    max_inliers = 0
    try:
        import cv2
    except ImportError:
        cv2 = None
    if cv2 is None or not hasattr(cv2, "SIFT_create"):
        sift_none = True
    else:
        for _ts, arr in sampled:
            top = arr[0:840, :]
            bottom = arr[840:1920, :]
            try:
                top_gray = cv2.cvtColor(top, cv2.COLOR_RGB2GRAY)
                bottom_gray = cv2.cvtColor(bottom, cv2.COLOR_RGB2GRAY)
            except Exception:  # noqa: BLE001 - sin gris no hay SIFT
                sift_none = True
                break
            inl, cells = _sift_dup(top_gray, bottom_gray)
            if inl is None:
                sift_none = True
                break
            max_inliers = max(max_inliers, int(inl))
            max_cells = max(max_cells, int(cells))
    if sift_none:
        check("gameplay_puro", False,
              "SIFT no se pudo calcular en este entorno",
              "gameplay_puro: SIFT no disponible o no calculable: "
              "no se puede verificar que las mitades sean distintas")
    else:
        check("gameplay_puro", max_cells < threshold,
              f"máx. {max_cells} celdas SIFT distintas entre "
              f"mitades en {len(sampled)} fotogramas "
              f"({max_inliers} inliers; umbral {threshold} celdas)",
              f"duplicado: las dos mitades del render son la misma "
              f"imagen (SIFT {max_inliers} inliers en {max_cells} "
              f"celdas distintas, umbral {threshold} celdas)")
    _check_banner(check, arrays, recipe, vcfg=vcfg)
    _check_subs_word_white(check, arrays, spans, recipe, vcfg=vcfg)


def _check_full_width(check, face_result):
    """Cámara a ancho completo: si el eslabón de bordes encontró
    un rectángulo dentro de la banda, no es a ancho completo."""
    edge_link = (face_result or {}).get("links", {}).get("edge") or {}
    edge_box = edge_link.get("box")
    if edge_box:
        full_width = edge_box[2] >= 0.9 * W
        check("camara_ancho_completo", bool(full_width),
              f"rectángulo fijo {edge_box}",
              "cámara en esquina o centrada, no a ancho completo")
    else:
        check("camara_ancho_completo", True,
              "sin rectángulo interior (banda a ancho completo)", "")


def _check_cam_live(check, arrays, cam):
    """Zona de cámara viva (no congelada)."""
    import numpy as np

    cam_y0 = int(cam["y"])
    cam_y1 = cam_y0 + int(cam["h"])
    cam_x0 = int(cam["x"])
    cam_x1 = cam_x0 + int(cam["w"])
    if len(arrays) > 1:
        diffs = []
        for (_t1, a1), (_t2, a2) in zip(arrays, arrays[1:]):
            diffs.append(float(np.abs(
                _luma(a1[cam_y0:cam_y1, cam_x0:cam_x1])
                - _luma(a2[cam_y0:cam_y1, cam_x0:cam_x1])).mean()))
        live_share = sum(1 for d in diffs if d > _GATE_LIVE_DIFF) \
            / len(diffs)
        check("banda_viva", live_share >= 0.5,
              f"viva en {live_share:.0%} de los pares",
              "zona de cámara congelada")
    else:
        check("banda_viva", True, "un solo fotograma", "")


def _arial_black_available():
    """(True/False/None, detalle) para la fuente Arial Black.

    None = no se puede comprobar en este entorno (sin fc-list ni
    ruta conocida): no falla, se registra. False = comprobado que
    falta: el render no pudo usar la fuente del estilo.
    """
    import shutil
    import subprocess
    candidates = [
        os.path.expanduser("~/.fonts/arial-black.ttf"),
        "/usr/share/fonts/truetype/arial-black.ttf",
    ]
    if any(os.path.isfile(p) for p in candidates):
        return True, "arial-black.ttf presente"
    fc_list = shutil.which("fc-list")
    if not fc_list:
        return None, "sin fc-list ni ruta conocida"
    try:
        out = subprocess.run(
            [fc_list, ":family"], capture_output=True, text=True,
            timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None, "fc-list no responde"
    if "Arial Black" in (out.stdout or ""):
        return True, "Arial Black en fc-list"
    return False, "Arial Black ausente (fc-list)"


def find_facecam_box_in_source(segment_path, duration, cfg=None):
    """Caja de webcam en px del vídeo FUENTE, o None.

    Cadena en orden face-crop -> bordes fijos -> YuNet, con el
    código que ya existe (detect_vod_facecam + detectores
    directos). Es lo que usa el re-render automático para forzar
    la cara que el primer render perdió. Nunca levanta.
    """
    if not segment_path or not os.path.isfile(str(segment_path)):
        return None
    try:
        from .render import _probe_size, detect_vod_facecam
        res = detect_vod_facecam(
            str(segment_path), float(duration or 0), cfg=cfg)
        box = (res or {}).get("facecam_box")
        if box:
            sw, sh = _probe_size(str(segment_path))
            if sw and sh:
                return {
                    "box": [int(round(box[0] * sw / 160)),
                            int(round(box[1] * sh / 90)),
                            int(round(box[2] * sw / 160)),
                            int(round(box[3] * sh / 90))],
                    "method": (res or {}).get("method"),
                }
    except Exception:  # noqa: BLE001 - el rescate nunca tumba
        pass
    try:
        from .yunet_facecam import yunet_facecam_box
        box = yunet_facecam_box(str(segment_path), 0,
                                float(duration or 0))
        if box:
            return {"box": [int(v) for v in box], "method": "yunet"}
    except Exception:  # noqa: BLE001
        pass
    try:
        from .edge_facecam import detect as _edge_detect
        found = _edge_detect(str(segment_path))
        if found and found.get("conf") == "high":
            return {"box": [int(found["x"]), int(found["y"]),
                            int(found["w"]), int(found["h"])],
                    "method": "edge"}
    except Exception:  # noqa: BLE001
        pass
    return None


def review_final_clip(clip_path, title, transcript_text="",
                      out_dir=None, gemini_fn=None, model=None,
                      min_score=None, template_name="rubius",
                      description=""):
    """Valida el MP4 final con Gemini. Nunca lanza excepción.

    ``gemini_fn``: callable(parts) -> texto, inyectable en tests;
    por defecto ``vision._call_gemini``. ``min_score``: nota mínima
    por criterio (de config.yaml; sin él, MIN_SCORE).
    ``template_name``: la plantilla del clip (su receta va en el
    prompt; default rubius, como el default del gate). Devuelve el
    dict de la revisión (ver docstring del módulo).
    """
    model = model or MODEL_DEFAULT
    transcript_text = (transcript_text or "").strip()
    if not clip_path or not os.path.isfile(str(clip_path)):
        return _pending(f"clip no encontrado: {clip_path}", model=model)
    from .vision import _call_gemini, get_api_key
    # Sin cliente inyectado (producción), sin key no hay juez.
    # Con cliente inyectado (tests), el mock decide.
    if gemini_fn is None and not get_api_key():
        return _pending("sin GEMINI_API_KEY", model=model)
    try:
        frames = extract_final_review_frames(clip_path, out_dir=out_dir)
    except (FileNotFoundError, RuntimeError, OSError) as exc:
        return _pending(f"sin fotogramas para la validación: {exc}",
                        model=model)
    receta, plantilla_desc = RECIPE_TEXT.get(
        str(template_name or "rubius").lower(),
        RECIPE_TEXT["rubius"])
    prompt = FINAL_REVIEW_PROMPT.format(
        title=title or "(sin título)",
        description=(description or "").strip()[:1000]
        or "(sin descripción)",
        transcript=transcript_text[:2000] if transcript_text
        else "(sin transcripción en disco)",
        receta=receta, plantilla_desc=plantilla_desc)
    parts = [{"text": prompt}]
    try:
        for frame in frames:
            with open(frame["path"], "rb") as f:
                parts.append({"inlineData": {
                    "mime_type": "image/jpeg",
                    "data": base64.b64encode(f.read()).decode(),
                }})
    except OSError as exc:
        return _pending(f"fotograma no legible: {exc}",
                        frames_n=len(frames), model=model)
    call = gemini_fn or _call_gemini
    try:
        text = call(parts, model=model) if gemini_fn is None else call(parts)
    except Exception as exc:  # noqa: BLE001 - cualquier fallo de
        # Gemini (red, HTTP, key) deja el clip pendiente, no aprobado.
        # Juez caído (2026-12-08): el error y su carácter transitorio
        # viajan en el dict para que la puerta lo marque «juez
        # pendiente» en vez de inventar un defecto determinista.
        _msg = f"Gemini no responde: {exc}"
        return _pending(_msg, frames_n=len(frames), model=model,
                        juez_error=_msg,
                        juez_transitorio=_es_juez_transitorio(exc))
    try:
        scores, motivos, fallos, resumen = _parse_final_review(text)
    except ValueError as exc:
        return _pending(f"respuesta de Gemini sin JSON válido: {exc}",
                        frames_n=len(frames), model=model)
    clasificacion = _parse_clasificacion(text)
    if clasificacion is None:
        # Gate duro 2026-12-03: sin clasificación de contenido no
        # hay verificación visual; fail-closed (retenido), nunca
        # aprobado por omisión como pasaba con navegador/tráiler.
        return _pending(
            "gate visual inconcluso: Gemini sin clasificación de "
            "contenido válida (contenido/caption sin verificar)",
            frames_n=len(frames), model=model)
    hard_fallos = hard_gate_failures(
        clasificacion, scores, min_score=min_score)
    fallos_reales = sorted(set(
        _decide(scores, fallos, min_score=min_score)) | set(hard_fallos))
    pasa = not fallos_reales
    motivo = ""
    if not pasa:
        motivo = "validación final: " + ", ".join(
            f"{CRITERIA_ES[c]} ({scores[c]:.1f})"
            for c in fallos_reales)
        if hard_fallos:
            detalle = (
                f"contenido principal: "
                f"{clasificacion['contenido_principal']}, "
                f"influencer visible: "
                f"{clasificacion['influencer_visible']}, "
                f"gameplay verificado: "
                f"{clasificacion['gameplay_verificado']}, "
                f"caption fiel: {clasificacion['caption_fiel']}")
            afirmaciones = clasificacion.get(
                "afirmaciones_no_verificadas") or []
            if afirmaciones:
                detalle += ("; afirmaciones no verificadas: "
                            + "; ".join(afirmaciones))
            motivo += f" — gate duro ({detalle})"
    return {
        "decision": "aprobado" if pasa else "rechazado",
        "pasa": pasa,
        "revision": "gemini",
        "scores": scores,
        "motivos": motivos,
        "fallos": fallos_reales,
        "motivo": motivo,
        "resumen": resumen,
        "frames_n": len(frames),
        "model": model,
        "transcript_words": len(transcript_text.split()),
        "gate_version": HARD_GATE_VERSION,
        "clasificacion": clasificacion,
        "hard_gate_fallos": hard_fallos,
        "contenido_principal": clasificacion["contenido_principal"],
        "influencer_visible": clasificacion["influencer_visible"],
        "gameplay_verificado": clasificacion["gameplay_verificado"],
        "caption_verificado": clasificacion["caption_fiel"],
    }


def maybe_review_final_clip(clip_path, title, transcript_text="",
                            out_dir=None, cfg=None, gemini_fn=None,
                            model=None, template_name="rubius",
                            description=""):
    """Enganche de los flujos: si está apagada, no valida nada.

    Devuelve ``decision == "desactivada"`` (sin veredicto) cuando
    la validación está apagada; si no, lo mismo que
    ``review_final_clip``, con una salvedad (2026-11-19, modo
    observación por defecto): un ``rechazado`` se reescribe como
    ``observado`` (``pasa`` True, scores y fallos intactos) para
    que el clip se encole igual y el fallo quede registrado para
    la calibración. Los tres enganches (live_cutter, workers,
    vod_fallback) solo frenan con ``rechazado``, así que
    ``observado`` fluye como un aprobado, con el motivo guardado.
    """
    if not final_review_enabled(cfg):
        return {
            "decision": "desactivada",
            "pasa": None,
            "revision": "desactivada",
            "scores": {},
            "motivos": {},
            "fallos": [],
            "motivo": "validación final desactivada "
                      "(FINAL_REVIEW_ENABLED=0)",
            "resumen": "validación final desactivada",
            "frames_n": 0,
            "model": model or MODEL_DEFAULT,
            "transcript_words": len((transcript_text or "").split()),
            "observe_only": final_review_observe_only(cfg),
            "gate_version": HARD_GATE_VERSION,
            "clasificacion": None,
            "hard_gate_fallos": ["contenido_gameplay", "caption_fiel"],
        }
    result = review_final_clip(
        clip_path, title, transcript_text=transcript_text,
        out_dir=out_dir, gemini_fn=gemini_fn, model=model,
        template_name=template_name, description=description)
    observe = final_review_observe_only(cfg)
    result = dict(result)
    result["observe_only"] = observe
    # Gate duro 2026-12-03: contenido/caption NO están en
    # observación. Un rechazado con hard_gate_fallos se queda
    # rechazado aunque observe_only siga activo para lo subjetivo.
    if (observe and result.get("decision") == "rechazado"
            and not result.get("hard_gate_fallos")):
        fallos = result.get("fallos") or []
        scores = result.get("scores") or {}
        detalle = result.get("motivo") or ", ".join(
            f"{CRITERIA_ES[c]} ({scores.get(c, 0.0):.1f})"
            for c in fallos)
        result["decision"] = "observado"
        result["pasa"] = True
        result["motivo"] = (
            "observación (no bloquea el encolado): " + detalle
            if detalle else "observación (no bloquea el encolado)")
    return result


def _sift_dup(cam_gray, game_gray):
    """(inliers RANSAC, celdas distintas de destino) entre la zona
    de cámara y la de juego (SIFT).

    SIFT (2000 puntos) + Lowe 0,75 + homografía RANSAC: si el juego
    aparece también en la zona de cámara (duplicación), los mismos
    puntos se encuentran en ambas zonas con una homografía
    consistente. Devuelve el nº de inliers Y el nº de celdas
    distintas de destino (rejilla de 20 px en la zona de juego):
    las celdas importan porque los inliers solos engañan cuando
    muchos matches colapsan en 1-2 puntos (170: 15 inliers en
    solo 4 celdas, por el texto del encabezado de Twitch contra
    la barandilla del juego). Una duplicación real reparte los
    inliers por toda la escena (252: 62 inliers en 22 celdas;
    199: 602 en 284). Devuelve (None, None) si SIFT no está
    disponible en este entorno (cv2 sin SIFT) o no se pudo
    calcular; (0, 0) si no hay descriptores.
    """
    try:
        import cv2
    except ImportError:
        return None, None
    if not hasattr(cv2, "SIFT_create"):
        return None, None
    try:
        # 2000 puntos (no 800): con 800 el 252 (cinemática del juego
        # a otra escala arriba y abajo) daba solo 4-7 inliers y se
        # escapaba; con 2000 da 33-71 y los limpios siguen <= 4.
        sift = cv2.SIFT_create(nfeatures=2000)
        k1, d1 = sift.detectAndCompute(cam_gray, None)
        k2, d2 = sift.detectAndCompute(game_gray, None)
    except Exception:  # noqa: BLE001 - SIFT nunca tumba el gate
        return None, None
    if d1 is None or d2 is None or len(d1) < 4 or len(d2) < 4:
        return 0, 0
    try:
        bf = cv2.BFMatcher()
        pairs = bf.knnMatch(d1, d2, k=2)
    except Exception:  # noqa: BLE001
        return 0, 0
    good = [m for m, n in pairs if m.distance < 0.75 * n.distance]

    def _celdas(matches):
        return len({(int(k2[m.trainIdx].pt[0] // 20),
                     int(k2[m.trainIdx].pt[1] // 20))
                    for m in matches})

    if len(good) < 8:
        return len(good), _celdas(good)
    try:
        import numpy as np
        src = np.float32([k1[m.queryIdx].pt for m in good]
                         ).reshape(-1, 1, 2)
        dst = np.float32([k2[m.trainIdx].pt for m in good]
                         ).reshape(-1, 1, 2)
        _h, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
    except Exception:  # noqa: BLE001
        return len(good), _celdas(good)
    if mask is None:
        return 0, 0
    inl = [good[i] for i in range(len(good)) if mask[i]]
    return len(inl), _celdas(inl)


def _sift_dup_inliers(cam_gray, game_gray):
    """Nº de inliers RANSAC entre cámara y juego (compatibilidad:
    los tests sintéticos lo usan directamente)."""
    inl, _celdas = _sift_dup(cam_gray, game_gray)
    return inl


def layout_gate(clip_path, vcfg, recipe, frames=None, out_dir=None,
                template_name="rubius", avatar=False):
    """Puerta de LAYOUT sobre el vídeo final (2026-11-26, bug duplicación).

    La zona de cámara del render final debe ser MAYORITARIAMENTE
    cámara, no gameplay. Dos comprobaciones deterministas sobre los
    fotogramas del gate (los mismos que la puerta de cara):

    (i) DUPLICACIÓN (SIFT): el juego no puede aparecer también en
    la zona de cámara. Inliers RANSAC entre cámara y juego por
    fotograma, contados en CELDAS distintas de destino (rejilla
    de 20 px): los inliers solos engañan cuando muchos matches
    colapsan en 1-2 puntos (170: 15 inliers en 4 celdas). Falla si
    el máximo de celdas supera ``layout_dup_sift_cells``.
    (ii) CARA EN LA CÁMARA (Haar, misma cadena que face-crop):
    la cara mayor de cada fotograma debe existir en >=
    ``face_min_share`` de las muestras. Una cara desplazada con
    cara de primer plano (área >=
    ``layout_face_area_closeup_min``) frena sola: es una caja
    demasiado ancha (186: cara 0.19 a cx 0.43). Una cara
    desplazada o diminuta solo frena si hay juego en la zona de
    cámara corroborado por SIFT (>=
    ``layout_face_sift_cells_min`` celdas): una webcam ancha
    legítima (170, AuronPlay lejos de la cámara: cara pequeña
    cx 0.43) NO frena sin esa corroboración, pero una caja
    demasiado ancha sí (189: cx 0.41 con 7-9 celdas; 197: cx
    0.42 con 5).

    Solo aplica a rubius (cámara a ancho completo arriba + juego
    abajo); en otras plantillas devuelve pasa=True ("no aplica").

    ``avatar`` (§5.2): con True se saltan las reglas de cara
    (ii)/(iii)/(iv) — Haar no ve avatares — pero la regla (i) SIFT
    sigue aplicando (ver ``_layout_check_arrays``).

    Calibración (rejilla del gate, spec §1.2/§5.3: conjunto completo,
    n=20 fotogramas por clip, máx. de celdas SIFT sobre ≤8 fotogramas
    repartidos; umbrales: celdas 8, share 0,25, cx [0,45, 0,65],
    área 0,15 — primer plano 0,12 —, corroboración 5 celdas).
    Limpios que PASAN (5): 186 (6 celdas, share 0,85, cx 0,475,
    área 0,167 — márgenes finos: 6 vs 8; 0,475 vs 0,45; 0,167 vs
    0,15), 190 (2 celdas, 0,55, 0,619, 0,234), 246 (5, 1,00, 0,514,
    0,184), 248 (5, 1,00, 0,503, 0,167 — pasa gracias a las celdas:
    9 inliers en solo 5 celdas) y 170 (4 celdas, 1,00, 0,421, 0,080:
    webcam ancha legítima, la (iv) no dispara con 4 < 5 celdas).
    Duplicados/contaminados que FALLAN (11): 183 (35 celdas),
    184 (51), 189 (20), 191 (231), 197 (6 celdas, por (iv): cara
    anómala área 0,106 < 0,15 + corroboración 6 ≥ 5), 199 (318),
    214 (96; la cara del juego está centrada y pasa, lo caza (i)),
    244 (10; avatar sobre mapa), 12 (42; avatar, caja demasiado
    ancha), 247 (151) y 252 (70; cinemática a otra escala). Las 3
    capturas del usuario fallan por (i) (331/57/22 celdas).
    Separación completa a nivel clip: limpios máx. 6 celdas (186),
    duplicados mín. 10 (244); umbral 8 → margen 2 a cada lado.
    OJO: a fotograma único t7 el 186 FALLA por (ii) (Haar no ve cara
    en ese único fotograma, share 0/1) — son conjuntos distintos,
    no una contradicción: el test de regresión usa t7 y el gate en
    producción el conjunto completo (§5.3). SIFT con 2000 puntos:
    con 800 el 252 daba 4-7 y se escapaba.

    Devuelve el dict de la puerta: pasa, motivo, duda,
    sift_max_inliers, sift_max_cells, face_share, face_cx_mediana,
    face_area_mediana, frames_total, frames_con_cara. Nunca lanza:
    sin fotogramas, sin cv2 o sin SIFT/Haar, NO pasa (falla en voz
    alta, nunca con un valor inventado).
    """
    if str(template_name or "rubius").lower() != "rubius":
        return {"pasa": True, "motivo": (
            f"layout: no aplica a {template_name} "
            "(solo rubius tiene cámara a ancho completo)"),
            "duda": False, "sift_max_inliers": None,
            "sift_max_cells": None,
            "face_share": None, "face_cx_mediana": None,
            "face_area_mediana": None, "frames_total": 0,
            "frames_con_cara": 0}
    out_dir = out_dir or os.path.join(
        os.path.dirname(str(clip_path)), "final_gate")
    os.makedirs(out_dir, exist_ok=True)
    try:
        frames = frames or extract_gate_frames(
            clip_path, out_dir,
            every_s=float(vcfg["face_sample_every_s"]),
            max_frames=_GATE_MAX_FRAMES)
    except (FileNotFoundError, RuntimeError, OSError) as exc:
        return {"pasa": False, "motivo": (
            f"layout: sin fotogramas para la puerta: {exc}"),
            "duda": False, "sift_max_inliers": None,
            "sift_max_cells": None,
            "face_share": None, "face_cx_mediana": None,
            "face_area_mediana": None, "frames_total": 0,
            "frames_con_cara": 0}
    arrays = []
    for fr in frames:
        try:
            arrays.append((fr["ts"], _frame_array(fr["path"])))
        except (OSError, ValueError):
            continue
    if not arrays:
        return {"pasa": False, "motivo": (
            "layout: ningún fotograma legible para la puerta"),
            "duda": False, "sift_max_inliers": None,
            "sift_max_cells": None,
            "face_share": None, "face_cx_mediana": None,
            "face_area_mediana": None, "frames_total": len(frames),
            "frames_con_cara": 0}
    return _layout_check_arrays(arrays, vcfg, recipe,
                                  template_name=template_name,
                                  avatar=avatar)


def _layout_check_arrays(arrays, vcfg, recipe, template_name="rubius",
                         avatar=False):
    """Núcleo de layout_gate sobre fotogramas ya cargados.

    ``arrays``: [(ts, array RGB 1080x1920), ...]. Es lo que prueban
    los tests de regresión directamente sobre los fotogramas de los
    clips (sin re-extraer del vídeo). Devuelve el mismo dict que
    layout_gate.

    ``avatar`` (§5.2): con True se saltan las reglas de cara
    (ii)/(iii)/(iv) — no se mide cara Haar en absoluto — pero la
    regla (i) SIFT sigue aplicando: un avatar re-renderizado con
    la caja ajustada pasa solo si el juego ya no aparece en la
    zona de cámara (12: 42 celdas y 244: 10 celdas fallan (i) con
    avatar=True; el re-render con la caja del candidato es el que
    debe pasar).
    """
    cam = recipe["cam"]
    game = recipe["game"]
    cam_x0, cam_y0 = int(cam["x"]), int(cam["y"])
    cam_w, cam_h = int(cam["w"]), int(cam["h"])
    game_y0, game_y1 = int(game["y0"]), int(game["y1"])
    min_face_w = float(vcfg["face_min_width_frac"]) * cam_w
    try:
        import cv2
    except ImportError:
        return {"pasa": False, "motivo": (
            "layout: sin OpenCV en este entorno: no se puede "
            "verificar que la cámara no sea gameplay"),
            "duda": False, "sift_max_inliers": None,
            "sift_max_cells": None,
            "face_share": None, "face_cx_mediana": None,
            "face_area_mediana": None, "frames_total": len(arrays),
            "frames_con_cara": 0}
    if not hasattr(cv2, "SIFT_create"):
        return {"pasa": False, "motivo": (
            "layout: SIFT no disponible en este entorno: no se "
            "puede verificar la duplicación"),
            "duda": False, "sift_max_inliers": None,
            "sift_max_cells": None,
            "face_share": None, "face_cx_mediana": None,
            "face_area_mediana": None, "frames_total": len(arrays),
            "frames_con_cara": 0}
    # SIFT: hasta N fotogramas repartidos por el clip (el máximo
    # manda: un clip duplicado en parte del tiempo también es
    # duplicado).
    max_frames = int(vcfg["layout_sift_max_frames"])
    if len(arrays) > max_frames:
        idx = sorted({round(i * (len(arrays) - 1)
                            / (max_frames - 1))
                      for i in range(max_frames)})
        sift_arrays = [arrays[i] for i in idx]
    else:
        sift_arrays = arrays
    sift_max = 0
    sift_cells_max = 0
    sift_none = False
    for _ts, arr in sift_arrays:
        cam_zone = arr[cam_y0:cam_y0 + cam_h, cam_x0:cam_x0 + cam_w]
        game_zone = arr[game_y0:game_y1, :]
        try:
            cam_gray = cv2.cvtColor(cam_zone, cv2.COLOR_RGB2GRAY)
            game_gray = cv2.cvtColor(game_zone, cv2.COLOR_RGB2GRAY)
        except Exception:  # noqa: BLE001 - sin gris no hay SIFT
            sift_none = True
            break
        inl, cells = _sift_dup(cam_gray, game_gray)
        if inl is None:
            sift_none = True
            break
        sift_max = max(sift_max, int(inl))
        sift_cells_max = max(sift_cells_max, int(cells))
    # Cara: Haar en la zona de cámara, cara mayor por fotograma.
    # Con avatar=True no se mide cara en absoluto (§5.2: las
    # reglas (ii)/(iii)/(iv) no aplican; solo (i) SIFT, ya medida
    # arriba). Sin medida, face_* quedan en None.
    cxs, areas = [], []
    frames_con_cara = 0
    haar_none = False
    if not avatar:
        for _ts, arr in arrays:
            cam_zone = arr[cam_y0:cam_y0 + cam_h, cam_x0:cam_x0 + cam_w]
            faces = _haar_faces_on_band(cam_zone, min_face_w)
            if faces is None:
                haar_none = True
                break
            if not faces:
                continue
            frames_con_cara += 1
            x, _y, w, h = max(faces, key=lambda b: b[2] * b[3])
            cxs.append((x + w / 2) / cam_w)
            areas.append((w * h) / (cam_w * cam_h))
    total = len(arrays)
    share = frames_con_cara / total if total else 0.0
    import statistics
    cx_med = statistics.median(cxs) if cxs else None
    area_med = statistics.median(areas) if areas else None
    base = {"duda": False, "sift_max_inliers": (
        None if sift_none else sift_max),
        "sift_max_cells": (None if sift_none else sift_cells_max),
        "face_share": (None if avatar else share),
        "face_cx_mediana": (None if avatar else cx_med),
        "face_area_mediana": (None if avatar else area_med),
        "frames_total": total,
        "frames_con_cara": frames_con_cara}
    if sift_none:
        return {**base, "pasa": False, "motivo": (
            "layout: SIFT no se pudo calcular en este entorno: "
            "no se puede verificar la duplicación")}
    if haar_none:
        return {**base, "pasa": False, "motivo": (
            "layout: Haar no disponible en este entorno: no se "
            "puede verificar la cara en la zona de cámara")}
    # (i) Duplicación: celdas distintas de destino, no inliers
    # solos (los inliers colapsan en 1-2 puntos con texturas
    # repetidas: 170 da 15 inliers en 4 celdas).
    if sift_cells_max >= int(vcfg["layout_dup_sift_cells"]):
        return {**base, "pasa": False, "motivo": (
            f"layout duplicado: el juego aparece también en la "
            f"zona de cámara (SIFT {sift_max} inliers en "
            f"{sift_cells_max} celdas distintas, umbral "
            f"{int(vcfg['layout_dup_sift_cells'])} celdas)")}
    # Avatar (§5.2): las reglas de cara (ii)/(iii)/(iv) no aplican;
    # superada (i), el layout pasa sin medir cara.
    if avatar:
        return {**base, "pasa": True, "motivo": (
            f"layout: avatar reactivo (§4.3): reglas de cara no "
            f"aplican; SIFT {sift_max} inliers en {sift_cells_max} "
            f"celdas (< {int(vcfg['layout_dup_sift_cells'])})")}
    # (ii) Sin cara estable: la zona es gameplay, no webcam
    # (186 sin cara; 244, el cacahuete no es una cara).
    if share < float(vcfg["face_min_share"]):
        return {**base, "pasa": False, "motivo": (
            f"layout: sin cara estable en la zona de cámara "
            f"({frames_con_cara}/{total} muestras); la zona es "
            f"gameplay, no webcam")}
    # (iii) Cara desplazada con cara de primer plano: la caja es
    # demasiado ancha (el primer plano llena la zona; la cara
    # queda a un lado y el juego al otro). No exige corroboración
    # SIFT: el 186 multi-fotograma tiene solo 3 celdas pero cara
    # de área 0.19 a cx 0.43. Una webcam ancha legítima (170:
    # cara pequeña 0.08 a cx 0.42) NO dispara esta regla.
    cx_min = float(vcfg["layout_face_cx_min"])
    cx_max = float(vcfg["layout_face_cx_max"])
    area_min = float(vcfg["layout_face_area_min"])
    closeup_min = float(vcfg["layout_face_area_closeup_min"])
    if (cx_med is not None and not (cx_min <= cx_med <= cx_max)
            and area_med is not None and area_med >= closeup_min):
        return {**base, "pasa": False, "motivo": (
            f"cámara contaminada: la cara de primer plano está "
            f"desplazada en la zona de cámara (centro-x mediano "
            f"{round(cx_med, 2)}, debe estar en [{cx_min}, "
            f"{cx_max}], área mediana {round(area_med, 3)}); la "
            f"caja es demasiado ancha e incluye gameplay")}
    # (iv) Cara desplazada o diminuta: solo frena con juego
    # corroborado en la zona de cámara (una webcam ancha
    # legítima, 170: cara pequeña cx 0.43 con 4 celdas, NO frena).
    cara_anomala = (cx_med is None or not (cx_min <= cx_med <= cx_max)
                    or area_med is None or area_med < area_min)
    if cara_anomala and sift_cells_max >= int(
            vcfg["layout_face_sift_cells_min"]):
        return {**base, "pasa": False, "motivo": (
            f"cámara contaminada: la cara está desplazada o es "
            f"demasiado pequeña en la zona de cámara (centro-x "
            f"mediano "
            f"{cx_med if cx_med is None else round(cx_med, 2)}, "
            f"área mediana "
            f"{area_med if area_med is None else round(area_med, 3)}) "
            f"y hay juego en la zona (SIFT {sift_cells_max} "
            f"celdas); la caja es demasiado ancha e incluye "
            f"gameplay")}
    return {**base, "pasa": True, "motivo": (
        f"layout: cámara mayoritariamente cámara "
        f"(SIFT {sift_max} inliers en {sift_cells_max} celdas, "
        f"cara cx {cx_med:.2f}, área "
        f"{area_med:.3f} en {frames_con_cara}/{total} muestras)")}


def _acepta_kw(fn, nombre):
    """True si fn acepta el kwarg `nombre` (o **kwargs).

    Mismo patrón que ``_acepta_kw`` en youtube_cut/facebook_cut:
    las puertas inyectables (tests, otros caminos) pueden tener
    la firma vieja sin el kwarg; en ese caso el llamador no lo
    pasa (compatibilidad), en vez de romper con TypeError.
    """
    try:
        import inspect
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return (nombre in params
            or any(p.kind == inspect.Parameter.VAR_KEYWORD
                   for p in params.values()))


def validate_final_clip(clip_path, title, transcript_text="",
                        srt_path=None, out_dir=None, cfg=None,
                        gemini_fn=None, model=None, plantilla=None,
                        facecrop_fn=None, edge_fn=None, yunet_fn=None,
                        layout_fn=None,
                        sfx_events=None, avatar=False, description=""):
    """Validador final DEFINITIVO (2026-11-19): puerta dura de cara
    + plantilla sobre el VÍDEO FINAL RENDERIZADO.

    ``avatar`` (§4.3.2, spec inglés correcto v7.1): True cuando la
    decisión §4.3 encontró un candidato avatar sin cara humana en
    este segmento. Viaja a ``face_gate`` y a ``layout_fn`` /
    ``layout_gate`` — pero SOLO si el callee lo acepta
    (``_acepta_kw``): las puertas reales ya tienen el parámetro
    (§5.2, I-23: con avatar=True ``face_gate`` devuelve el centinela
    pasa=True/method="avatar" sin medir cara, y ``layout_gate`` salta
    las reglas de cara (ii)/(iii)/(iv) pero mantiene la (i) SIFT).
    Sin él, un clip avatar se valida como humano (Haar no ve
    avatares) y ``face_gate`` lo tumbaría: por eso §10.4 exige el
    re-render medido con el flag, no afirmar su pase.

    ``plantilla == "rubius_sin_webcam"`` (§6.3): cara y layout van
    por centinelas pasa=True (sin webcam por plantilla, no aplica)
    y la puerta de layout es ``gameplay_puro`` dentro de
    ``template_gate``; ``webcam_visible`` de Gemini se retira sin
    condiciones antes de la rama de override.

    ``sfx_events``: eventos SFX decididos por apply_sfx en este
    clip (None = desconocido, se exige presencia como antes;
    [] = no se decidió nada, sfx_presente pasa; ver
    template_gate). Sin él, la puerta dura sigue exigiendo SFX
    en el audio aunque decide_sfx no haya puesto ninguno.

    Tres capas independientes, TODAS sobre el vídeo final, y TODAS
    tienen que pasar:
    (i) cara determinista a lo largo de todo el clip (cadena
    face-crop -> bordes fijos -> YuNet, en ese orden, en la zona
    de cámara de LA PLANTILLA DEL CLIP);
    (ii) LAYOUT determinista (2026-11-26, bug duplicación): la zona
    de cámara debe ser mayoritariamente cámara, no gameplay (SIFT
    cámara-vs-juego + geometría de la cara en la zona de cámara);
    (iii) plantilla determinista (una de CUATRO recetas en píxeles:
    rdjavi v1, willyrex v2, rubius o rubius_sin_webcam; `plantilla`
    es la declarada por el clip y sin ella se usa el default de
    config.yaml, rubius);
    (iv) revisión visual Gemini (con el prompt de la receta).

    La puerta de cara y de plantilla es DURA y no la anula el modo
    observación: si fallan, ``pasa`` es False y ``needs_rerender``
    es True, se re-haga o no el clip después. Si Gemini rechaza
    SOLO criterios subjetivos (momento, coherencia, legibilidad)
    y el modo observación está activo, ese rechazo se registra
    como "observado" y no frena (el juez sin calibrar tumbó 3
    clips buenos en la 01:08). Si Gemini rechaza la CARA o la
    PLANTILLA pero la medida determinista dice que están bien, la
    medida manda y la discrepancia queda registrada. Con
    ``gemini_hard=True`` en config, cualquier rechazo de Gemini
    también dispara re-render.

    La config del gate se carga AQUÍ, al inicio, desde config.yaml
    (load_validator_config): si falta la sección o una clave, el
    run falla en voz alta con ConfigError, nunca sigue con un
    valor inventado. Si la validación está apagada explícitamente
    (final_review.enabled=False), no hay veredicto (desactivada).

    Devuelve el dict de la revisión con, además: ``plantilla``
    (la receta validada), ``hard_pasa`` (cara, layout y plantilla),
    ``needs_rerender``, ``rerender_reason``, ``hard_failures`` y
    las cuatro capas (``face``, ``layout``, ``template``,
    ``gemini``). Nunca lanza: sin clip o sin fotogramas, la puerta
    dura falla (no pasa) y el motivo lo dice; sin Gemini, el
    veredicto queda pendiente_revision.
    """
    from .config import load_validator_config, resolve_template

    # La config se exige ANTES de mirar nada: un gate sin sus
    # umbrales no valida, falla en voz alta y para el run.
    vcfg = load_validator_config(cfg)
    if not vcfg["enabled"]:
        # Apagada: no hay veredicto ni receta que resolver (la
        # vcfg desactivada no trae geometría); el nombre es el
        # declarado o el default de config.
        template_name = (
            (str(plantilla).strip().lower() if plantilla else None)
            or vcfg.get("default_template") or "rubius")
        return {
            "decision": "desactivada",
            "pasa": None,
            "plantilla": template_name,
            "hard_pasa": None,
            "needs_rerender": False,
            "rerender_reason": "",
            "hard_failures": [],
            "revision": "desactivada",
            "scores": {},
            "motivos": {},
            "fallos": [],
            "motivo": "validación final desactivada "
                      "(final_review.enabled=False)",
            "resumen": "validación final desactivada",
            "frames_n": 0,
            "model": model or MODEL_DEFAULT,
            "transcript_words": len((transcript_text or "").split()),
            "observe_only": bool(vcfg["observe_only"]),
            "face": None, "layout": None, "template": None, "gemini": None,
            "gate_version": HARD_GATE_VERSION, "clasificacion": None,
            "hard_gate_fallos": ["contenido_gameplay", "caption_fiel"],
        }
    template_name, recipe = resolve_template(vcfg, plantilla)
    out_dir = out_dir or os.path.join(
        os.path.dirname(str(clip_path)), "final_gate")
    if not clip_path or not os.path.isfile(str(clip_path)):
        return {
            "decision": "rechazado",
            "pasa": False,
            "plantilla": template_name,
            "hard_pasa": False,
            "needs_rerender": True,
            "rerender_reason": f"clip no encontrado: {clip_path}",
            "hard_failures": ["sin_clip"],
            "revision": "no_disponible",
            "scores": {},
            "motivos": {},
            "fallos": ["sin_clip"],
            "motivo": f"clip no encontrado: {clip_path}",
            "resumen": f"clip no encontrado: {clip_path}",
            "frames_n": 0,
            "model": model or MODEL_DEFAULT,
            "transcript_words": len((transcript_text or "").split()),
            "observe_only": bool(vcfg["observe_only"]),
            "face": None, "layout": None, "template": None, "gemini": None,
            "gate_version": HARD_GATE_VERSION, "clasificacion": None,
            "hard_gate_fallos": ["contenido_gameplay", "caption_fiel"],
        }
    try:
        frames = extract_gate_frames(
            clip_path, out_dir,
            every_s=float(vcfg["face_sample_every_s"]),
            max_frames=_GATE_MAX_FRAMES)
    except (FileNotFoundError, RuntimeError, OSError) as exc:
        return {
            "decision": "rechazado",
            "pasa": False,
            "plantilla": template_name,
            "hard_pasa": False,
            "needs_rerender": True,
            "rerender_reason": ("sin fotogramas para la puerta "
                                f"dura: {exc}"),
            "hard_failures": ["sin_fotogramas"],
            "revision": "no_disponible",
            "scores": {},
            "motivos": {},
            "fallos": ["sin_fotogramas"],
            "motivo": f"sin fotogramas para la puerta dura: {exc}",
            "resumen": f"sin fotogramas para la puerta dura: {exc}",
            "frames_n": 0,
            "model": model or MODEL_DEFAULT,
            "transcript_words": len((transcript_text or "").split()),
            "observe_only": bool(vcfg["observe_only"]),
            "face": None, "layout": None, "template": None, "gemini": None,
            "gate_version": HARD_GATE_VERSION, "clasificacion": None,
            "hard_gate_fallos": ["contenido_gameplay", "caption_fiel"],
        }
    # §6.3: sin_webcam por plantilla — no hay cara que medir: el
    # centinela pasa=True (NUNCA None: `if not face.get("pasa")`
    # rechazaría el sin_webcam siempre) con motivo "" (M-18) y
    # share None (el formato de la rama de override usa
    # `(face.get("share") or 0)`).
    if template_name == "rubius_sin_webcam":
        face = {"pasa": True, "method": "sin_webcam", "motivo": "",
                "share": None, "frames": 0,
                "frames_total": len(frames), "face_widths": [],
                "detail": ("sin_webcam: sin webcam por plantilla, "
                           "no aplica")}
    else:
        face = face_gate(clip_path, vcfg, recipe, frames=frames,
                         out_dir=out_dir, facecrop_fn=facecrop_fn,
                         edge_fn=edge_fn, yunet_fn=yunet_fn,
                         **({"avatar": avatar}
                            if _acepta_kw(face_gate, "avatar") else {}))
    # Puerta de layout (2026-11-26): la cara puede estar visible
    # y la plantilla bien montada con la cámara duplicada; esta
    # capa caza el render con gameplay en la zona de cámara.
    # ``layout_fn``: inyectable en tests (mismo patrón que los
    # detectores de cara y Gemini). Para sin_webcam NO se llama
    # layout_gate (devuelve "no aplica" para otras plantillas):
    # la prueba de layout es gameplay_puro, dentro de
    # _template_fullscreen_game, y aquí va el centinela.
    if template_name == "rubius_sin_webcam":
        layout = {"pasa": True, "motivo": "", "duda": False,
                  "sift_max_inliers": None, "sift_max_cells": None,
                  "face_share": None, "face_cx_mediana": None,
                  "face_area_mediana": None,
                  "frames_total": len(frames), "frames_con_cara": 0,
                  "detail": ("sin_webcam: layout verificado por "
                             "gameplay_puro en la plantilla")}
    elif layout_fn is not None:
        layout = layout_fn(clip_path, vcfg, recipe, frames=frames,
                           out_dir=out_dir,
                           template_name=template_name,
                           **({"avatar": avatar}
                              if _acepta_kw(layout_fn, "avatar")
                              else {}))
    else:
        layout = layout_gate(clip_path, vcfg, recipe, frames=frames,
                             out_dir=out_dir,
                             template_name=template_name,
                             **({"avatar": avatar}
                                if _acepta_kw(layout_gate, "avatar")
                                else {}))
    template = template_gate(clip_path, vcfg, recipe, frames=frames,
                             srt_path=srt_path, face_result=face,
                             out_dir=out_dir, sfx_events=sfx_events,
                             template_name=template_name)
    # Gemini ANTES de la puerta dura: su lectura del título es la
    # única que distingue un título amarillo sobre negro (170, bueno
    # a mano) de un clip sin título — en píxeles son iguales (5
    # métricas probadas, ninguna separa). Si la plantilla falla
    # SOLO por titulo_banner y el juez lee el título, no es fallo
    # duro: se registra en `overridden` y la puerta sigue.
    gemini = review_final_clip(
        clip_path, title, transcript_text=transcript_text,
        out_dir=out_dir, gemini_fn=gemini_fn, model=model,
        min_score=float(vcfg["min_score"]),
        template_name=template_name, description=description)
    overridden = []
    hard_failures = []
    if not face.get("pasa"):
        hard_failures.append("cara")
    if not layout.get("pasa"):
        hard_failures.append("layout")
    if not template.get("pasa"):
        template_fallos = template.get("fallos") or []
        titulo_legible = (gemini.get("scores") or {}).get(
            "titulo_legible", 0.0)
        if (template_fallos == ["titulo_banner"]
                and titulo_legible >= float(vcfg["min_score"])):
            overridden.append(
                "titulo_banner: píxeles sin banner pero el juez "
                f"lee el título ({titulo_legible:.1f})")
        else:
            hard_failures.append("plantilla")
    hard_pasa = not hard_failures
    gemini_fallos = list(gemini.get("fallos") or [])
    # Gemini webcam_visible, ORDEN EXPLÍCITO (§6.3, I-23):
    # (1) para sin_webcam se RETIRA webcam_visible de gemini_fallos
    # sin condiciones ANTES de la rama de override (con entrada en
    # overridden): el juez diciendo "no hay cámara" en un sin_webcam
    # tiene razón, no es un error a anular.
    if (template_name == "rubius_sin_webcam"
            and "webcam_visible" in gemini_fallos):
        gemini_fallos.remove("webcam_visible")
        overridden.append(
            "webcam_visible: sin webcam por plantilla "
            "(correcto: no hay cámara)")
    if gemini.get("decision") == "rechazado":
        # La medida determinista manda sobre el juez en cara y
        # plantilla: si Gemini dice que no hay cara pero la cadena
        # la verificó en todo el clip, es el juez quien se equivoca
        # (la 01:08: webcam 0.0 en 3 clips buenos). La discrepancia
        # queda registrada, nunca en silencio.
        # (2) la rama de override NO se ejecuta cuando el método de
        # cara es sin_webcam (esa rama formatea `share` y el
        # centinela lleva share: None); (3) el blindaje
        # `(face.get("share") or 0)` es la última defensa.
        if ("webcam_visible" in gemini_fallos and face.get("pasa")
                and face.get("method") != "sin_webcam"):
            gemini_fallos.remove("webcam_visible")
            overridden.append(
                f"webcam_visible: Gemini "
                f"{gemini['scores'].get('webcam_visible'):.1f} pero "
                f"cara verificada ({face.get('method')}, "
                f"{(face.get('share') or 0):.0%} de muestras)")
        if ("plantilla" in gemini_fallos
                and template.get("pasa")
                and (template.get("checks") or {}).get(
                    "fuente_ariblk", {}).get("pasa")):
            gemini_fallos.remove("plantilla")
            overridden.append(
                "plantilla: Gemini "
                f"{gemini['scores'].get('plantilla'):.1f} "
                "pero montaje y fuente verificados en píxeles")
    # Gate duro 2026-12-03: contenido/caption bloquean siempre,
    # fuera de observación, y forman parte de hard_pasa (sin
    # clasificación verificada no hay fallo abierto del juez).
    # Juez caído transitorio (2026-12-08): NO se inyectan como
    # defecto determinista ni se fuerza hard_pasa a False — el
    # veredicto queda pendiente de re-juzgar (ver quality_gate).
    hard_gate_fallos = list(gemini.get("hard_gate_fallos") or [])
    if gemini.get("decision") == "pendiente_revision":
        # Sin juez no hay clasificación: inconcluso = retenido.
        if gemini.get("juez_transitorio"):
            hard_gate_fallos = []
        else:
            hard_gate_fallos = ["contenido_gameplay", "caption_fiel"]
    for fallo in hard_gate_fallos:
        nombre = ("contenido" if fallo == "contenido_gameplay"
                  else "caption")
        if nombre not in hard_failures:
            hard_failures.append(nombre)
    if hard_gate_fallos:
        hard_pasa = False
    if gemini.get("decision") == "rechazado" and not gemini_fallos:
        gemini_decision = "observado"
    elif gemini.get("decision") == "rechazado":
        if hard_gate_fallos:
            gemini_decision = "rechazado"
        elif vcfg["observe_only"] and not vcfg["gemini_hard"]:
            gemini_decision = "observado"
        else:
            gemini_decision = "rechazado"
    else:
        gemini_decision = gemini.get("decision")
    deterministic_failures = [
        f for f in hard_failures
        if f in ("cara", "layout", "plantilla")]
    # 2026-12-07: Gemini 429 + detector de cara sin eslabón fiable
    # (Haar/YuNet no disponibles en el entorno; solo edge con caja
    # fija) NO es un rechazo medido: es inconcluso. Queda
    # pendiente_revision retenido para revalidar, no rechazado/
    # descartado. Gate v2 no se baja: contenido/caption siguen
    # sin verificar y el Worker no publica pendientes.
    _face_links = (face.get("links") or {}) if isinstance(face, dict) else {}
    _face_unreliable = (
        deterministic_failures == ["cara"]
        and not (_face_links.get("facecrop") or {}).get("available")
        and not (_face_links.get("yunet") or {}).get("available"))
    if (gemini_decision == "pendiente_revision" and _face_unreliable):
        deterministic_failures = []
    if not hard_pasa and (deterministic_failures
                          or gemini_decision != "pendiente_revision"):
        decision = "rechazado"
        pasa = False
        # Re-renderizar no arregla un tráiler/navegador ni un
        # caption inventado: solo cara/layout/plantilla disparan
        # re-render. Contenido/caption = retenido con motivo.
        needs_rerender = bool(deterministic_failures)
        rerender_reason = "; ".join(
            m for m in (face.get("motivo") or "",
                        layout.get("motivo") or "",
                        template.get("motivo") or "") if m)
        if hard_gate_fallos and gemini.get("motivo"):
            rerender_reason = "; ".join(
                m for m in (rerender_reason, gemini["motivo"]) if m)
        if not rerender_reason:
            rerender_reason = "puerta dura: " + ", ".join(hard_failures)
    elif gemini_decision == "rechazado":
        decision = "rechazado"
        pasa = False
        needs_rerender = True
        rerender_reason = ("Gemini: " + ", ".join(
            f"{CRITERIA_ES[c]} ({gemini['scores'].get(c, 0.0):.1f})"
            for c in gemini_fallos))
    elif gemini_decision == "pendiente_revision":
        decision = "pendiente_revision"
        pasa = False
        needs_rerender = False
        rerender_reason = ""
    else:
        decision = gemini_decision
        pasa = True
        needs_rerender = False
        rerender_reason = ""
    motivo = ""
    if decision == "rechazado":
        motivo = rerender_reason
    elif decision == "observado":
        detalle = ", ".join(
            f"{CRITERIA_ES[c]} ({gemini['scores'].get(c, 0.0):.1f})"
            for c in gemini_fallos) or gemini.get("motivo") or ""
        motivo = "observación (no bloquea el encolado): " + detalle
    elif decision == "pendiente_revision":
        motivo = gemini.get("motivo") or ""
    scores = dict(gemini.get("scores") or {})
    if overridden:
        scores["_determinista_manda"] = "; ".join(overridden)
    return {
        "decision": decision,
        "pasa": pasa,
        "plantilla": template_name,
        "hard_pasa": hard_pasa,
        "needs_rerender": needs_rerender,
        "rerender_reason": rerender_reason,
        "hard_failures": hard_failures,
        "revision": gemini.get("revision"),
        "scores": scores,
        "motivos": dict(gemini.get("motivos") or {}),
        "fallos": gemini_fallos,
        "motivo": motivo,
        "resumen": gemini.get("resumen") or motivo,
        "frames_n": len(frames),
        "model": gemini.get("model") or MODEL_DEFAULT,
        "transcript_words": len((transcript_text or "").split()),
        "observe_only": bool(vcfg["observe_only"]),
        "overridden": overridden,
        "gate_version": HARD_GATE_VERSION,
        "clasificacion": gemini.get("clasificacion"),
        "hard_gate_fallos": hard_gate_fallos,
        "contenido_principal": gemini.get("contenido_principal"),
        "influencer_visible": gemini.get("influencer_visible"),
        "gameplay_verificado": gemini.get("gameplay_verificado"),
        "caption_verificado": gemini.get("caption_verificado"),
        # Juez caído (2026-12-08): la señal viaja a la puerta
        # (quality_gate) para marcar «juez pendiente». Sin juez en
        # el dict (veredicto real), disponible por defecto.
        "juez_disponible": gemini.get("juez_disponible", True),
        "juez_transitorio": gemini.get("juez_transitorio", False),
        "juez_error": gemini.get("juez_error"),
        "face": face,
        "layout": layout,
        "template": template,
        "gemini": gemini,
    }
