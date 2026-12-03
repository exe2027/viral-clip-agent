#!/usr/bin/env python3
"""
precise_cut.py — recorte preciso por frase/silencio (bloque 6).

El corte fijo actual (pico -20 s / +40 s) corta frases por la mitad.
Este módulo afina inicio y fin SOLO dentro del segmento ya descargado
(nunca baja más vídeo: el segmento de 60 s es todo lo que hay):

  * Inicio (hook audiovisual, 2026-12-03): el inicio de la
    frase/reacción fuerte que plantea el momento, buscada en la
    transcripción entre pico-20 s y pico-3 s y puntuada por
    marcadores de intensidad y cercanía al pico, con el payoff
    resultante entre 3 y 15 s. Sin frase fuerte válida: silencio
    cercano al inicio fijo o pico-20 s, como antes.
  * Fin: hasta el fin de la frase/risa que contiene el pico +1-2 s,
    avanzando hasta el siguiente hueco/silencio.
  * Tope: 60 s. Si la frase afinada superara 60 s, se recorta el fin.

Fuentes de verdad, en este orden:
  1. Timestamps por palabra de faster-whisper: subtitles.py ya los
     genera (transcript JSON con segments[].words[].start/end). Si se
     pasa --transcript se reutiliza; si no, se transcribe el segmento
     con el modelo tiny (local, mismo que subtitles.py).
  2. Silencio detectado con ffmpeg (filtro silencedetect): marca los
     huecos sin voz para no cortar dentro de una palabra.
  3. Si no hay transcripción fiable (< 3 palabras, o la transcripción
     falla): cae al corte fijo actual, pico -20 s / +40 s, recortado
     al segmento.

El corte en sí lo hace layout.py (regla del proyecto: stack/pip/
center por tramos) si está disponible, o clips_chat_v2.cut_vertical_clip
(recorte centrado) si no. El inicio/fin afinado se guarda en el
manifiesto como precise_cut {start, end, method}.

Uso:
  .venv/bin/python precise_cut.py runs/kick-coker-01a1dffd/segments/seg_01_t03h14m50s.mp4 \\
      --peak 11710 --segment-start 11690 --transcript runs/kick-coker-01a1dffd/clips/clip_01_transcript.json
  .venv/bin/python precise_cut.py seg.mp4 --peak 11710 --segment-start 11690 --out clip_preciso.mp4
  .venv/bin/python precise_cut.py seg.mp4 --peak 11710 --segment-start 11690 --no-transcribe --json

Requisitos: FFmpeg en el PATH; faster-whisper solo si hay que
transcribir (sin --transcript y sin --no-transcribe). Todo local y
gratis ($0, decisión del usuario 2026-11-16): modelos faster-whisper
tiny/base descargados de HuggingFace sin token, VAD local, sin Whisper
API de OpenAI, sin Gemini ni ninguna API paga, sin tarjeta ni cuenta
de facturación.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import unicodedata


DEFAULT_MAX_DURATION = 60
DEFAULT_MIN_DURATION = 1    # sin mínimo: regla 40-60 / 25-35 eliminada
# por el usuario el 2026-11-21 (para siempre, en todo el canal).
# El objetivo sigue siendo 40 s y el tope duro 60 s.
DEFAULT_TARGET_DURATION = 40
FORBIDDEN_DURATION_RANGE = ()  # sin rango prohibido (eliminado 2026-11-21)
DEFAULT_PRE_ROLL = 2.5      # inicio 2-3 s antes del disparador
DEFAULT_POST_ROLL = 1.5     # fin 1-2 s después del fin de frase/risa
DEFAULT_FIXED_PRE = 20      # caída: corte fijo actual (pico -20 s)
DEFAULT_FIXED_DUR = 40      # caída: corte fijo actual (+40 s)


def enforce_min_duration(start, end, segment_duration,
                         min_duration=DEFAULT_MIN_DURATION,
                         max_duration=DEFAULT_MAX_DURATION):
    """Alarga (nunca recorta) un corte hasta la duración mínima.

    Si el corte afinado por frase queda corto, se alarga el fin hasta
    min_duration; si el segmento se acaba, se retrocede el inicio.
    Un corte de 25-35 s (rango prohibido, regla de oro) también se
    alarga hasta 40 s. Si el segmento entero es más corto que el
    mínimo, se devuelve lo que hay y el motivo lo dice: ese clip no
    debe publicarse (lo retiene policy.py).
    Devuelve (start, end, nota_o_None).
    """
    duration = end - start
    extended = False
    if duration < min_duration:
        end = min(segment_duration, start + min_duration)
        if end - start < min_duration:
            start = max(0.0, end - min_duration)
        extended = True
    # Tope duro: un corte fijo de 40 s con --max-duration 40 también se
    # recorta hasta el tope (la config garantiza min <= max, ver
    # validate.py, así que el tope nunca baja del mínimo).
    if end - start > max_duration:
        end = start + max_duration
    if end - start < min_duration:
        return start, end, (f"segmento de {segment_duration:.1f} s: no "
                            f"llega al mínimo de {min_duration} s")
    if extended:
        return start, end, (f"alargado a {min_duration} s (mínimo, regla "
                            f"del usuario 2026-11-18)")
    return start, end, None
PHRASE_GAP = 0.5            # hueco entre palabras que separa frases
SILENCE_NOISE_DB = -40      # umbral de silencio para silencedetect
SILENCE_MIN_DUR = 0.3       # silencio mínimo que cuenta como hueco


def detect_silences(video_path, start=0.0, end=None,
                    noise_db=SILENCE_NOISE_DB, min_duration=SILENCE_MIN_DUR):
    """Silencios con ffmpeg silencedetect. Devuelve [(inicio, fin), ...]
    en segundos relativos al archivo (start=0 es el inicio del archivo).

    ffmpeg escribe silence_start/silence_end en stderr.
    """
    cmd = ["ffmpeg", "-v", "info", "-i", video_path]
    if start:
        cmd = ["ffmpeg", "-v", "info", "-ss", str(start), "-i", video_path]
    if end is not None:
        cmd += ["-t", str(max(0.0, end - start))]
    cmd += ["-af", f"silencedetect=noise={noise_db}dB:d={min_duration}",
            "-f", "null", "-"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    silences = []
    cur_start = None
    for line in r.stderr.splitlines():
        m = re.search(r"silence_start: ([\d.]+)", line)
        if m:
            cur_start = float(m.group(1)) + start
        m = re.search(r"silence_end: ([\d.]+)", line)
        if m and cur_start is not None:
            silences.append((cur_start, float(m.group(1)) + start))
            cur_start = None
    return silences


def _words_from_transcript(transcript):
    words = []
    for seg in (transcript or {}).get("segments", []):
        for w in seg.get("words", []):
            if w.get("start") is not None and w.get("end") is not None:
                words.append({"word": w["word"], "start": float(w["start"]),
                              "end": float(w["end"])})
    return sorted(words, key=lambda w: w["start"])


def _phrase_start(words, anchor_idx):
    """Retrocede desde words[anchor_idx] hasta el inicio de su frase:
    mientras el hueco con la palabra anterior sea < PHRASE_GAP, es la
    misma frase."""
    i = anchor_idx
    while i > 0 and words[i]["start"] - words[i - 1]["end"] < PHRASE_GAP:
        i -= 1
    return words[i]["start"]


def _phrase_end(words, anchor_idx):
    """Avanza desde words[anchor_idx] hasta el fin de su frase."""
    i = anchor_idx
    while (i + 1 < len(words)
           and words[i + 1]["start"] - words[i]["end"] < PHRASE_GAP):
        i += 1
    return words[i]["end"]


# Hook audiovisual (2026-12-03): el clip ya no parte siempre en
# pico-20 s. Parte en la frase/reacción fuerte que plantea el
# momento (primeros 1-3 s con gancho) y el payoff queda a 3-15 s
# del inicio, no a 20 s de contexto muerto. Sin Gemini: solo la
# transcripción ya disponible (segmentos/palabras de Whisper).
HOOK_MIN_PAYOFF_S = 3.0     # payoff a >= 3 s del inicio (contexto)
HOOK_MAX_PAYOFF_S = 15.0    # payoff a <= 15 s (hook, no contexto)
HOOK_MIN_INTENSITY = 2.0    # sin marcadores no hay frase "fuerte"
_HOOK_REACTION_WORDS = {
    "mira", "mirad", "ojo", "cuidado", "espera", "esperad",
    "vamos", "dios", "madre", "increible", "brutal", "locura",
    "loco", "loca", "wow", "ay", "eh", "oh", "corre", "para",
    "quieto", "atencion", "escucha", "fijate", "what", "wait",
    "look", "watch", "stop", "insane", "crazy", "bro", "omg",
    "wtf", "nooo", "venga", "ostia", "joder", "mierda",
}
_HOOK_REACTION_PHRASES = (
    "no puede ser", "oh my god", "que locura", "madre mia",
    "no me lo creo", "que ha pasado", "what the",
)


def _hook_intensity(text):
    """(puntos, marcadores) de intensidad de una frase candidata.

    ¡/! y risas pesan más; ¿/?, mayúsculas y palabras de reacción
    confirman. Es una heurística sobre el texto ya transcrito:
    nunca inventa texto ni llama a ningún LLM.
    """
    text = str(text or "")
    score = 0.0
    markers = []
    exclam = text.count("!") + text.count("¡")
    if exclam:
        score += min(6.0, 3.0 * exclam)
        markers.append("exclamación")
    quest = text.count("?") + text.count("¿")
    if quest:
        score += min(4.0, 2.0 * quest)
        markers.append("pregunta")
    if re.search(r"(?i)\b(?:ja|je|ji|ha){2,}\w*|\blol\b|\bxd+\b"
                 r"|😂|🤣", text):
        score += 3.0
        markers.append("risas")
    caps = re.findall(r"\b[A-ZÁÉÍÓÚÑ]{3,}\b", text)
    if caps:
        score += min(4.0, 2.0 * len(caps))
        markers.append("mayúsculas")
    norm = unicodedata.normalize("NFKD", text.lower())
    norm = "".join(c for c in norm if not unicodedata.combining(c))
    words = re.findall(r"[a-zñ]+", norm)
    reactions = [w for w in words if w in _HOOK_REACTION_WORDS]
    phrases = [p for p in _HOOK_REACTION_PHRASES if p in norm]
    if reactions or phrases:
        score += min(4.0, 2.0 * (len(set(reactions))
                                 + len(phrases)))
        markers.append("reacción")
    if re.search(r"(\w)\1{2,}", text):
        score += 1.0
        markers.append("alargamiento")
    if "..." in text or "…" in text:
        score += 1.0
        markers.append("suspense")
    return score, markers


def _hook_candidates(transcript, peak_rel, fixed_pre):
    """Inicios de segmento/frase en [pico-fixed_pre, pico-3] cuyo
    payoff resultante queda entre 3 y 15 s, con su texto.

    El texto de cada frase se recorta en el pico: los marcadores
    del propio payoff no cuentan como hook (el hook es lo que
    plantea el momento ANTES del pico).
    """
    lo = max(0.0, peak_rel - float(fixed_pre))
    hi = peak_rel - HOOK_MIN_PAYOFF_S
    by_start = {}

    def add(start, text):
        try:
            start = float(start)
        except (TypeError, ValueError):
            return
        text = str(text or "").strip()
        if not text or not (lo <= start <= hi):
            return
        offset = peak_rel - start
        if not (HOOK_MIN_PAYOFF_S <= offset <= HOOK_MAX_PAYOFF_S):
            return
        key = round(start, 3)
        prev = by_start.get(key)
        if prev is None or len(text) > len(prev["text"]):
            by_start[key] = {"start": start, "text": text,
                             "payoff_offset_s": round(offset, 2)}

    for seg in (transcript or {}).get("segments", []) or []:
        if not isinstance(seg, dict):
            continue
        words = []
        for w in seg.get("words", []) or []:
            try:
                words.append({
                    "word": str(w.get("word") or ""),
                    "start": float(w["start"]),
                    "end": float(w["end"])})
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
        words.sort(key=lambda w: w["start"])
        if words:
            add(seg.get("start"),
                " ".join(w["word"] for w in words
                         if w["start"] <= peak_rel))
        else:
            add(seg.get("start"), seg.get("text"))
        # Inicios de frase dentro del segmento: hueco >= PHRASE_GAP
        # o palabra anterior con puntuación de frase.
        starts = [i for i, w in enumerate(words)
                  if i == 0
                  or w["start"] - words[i - 1]["end"] >= PHRASE_GAP
                  or re.search(r"[.!?…][\"'»)]*$",
                               words[i - 1]["word"].strip())]
        for pos, idx in enumerate(starts):
            nxt = (starts[pos + 1] if pos + 1 < len(starts)
                   else len(words))
            add(words[idx]["start"],
                " ".join(w["word"] for w in words[idx:nxt]
                         if w["start"] <= peak_rel))
    return list(by_start.values())


def _pick_hook(transcript, peak_rel, fixed_pre):
    """La frase fuerte que abre el clip, o None si no hay ninguna
    válida (sin transcripción o sin marcadores de intensidad).

    Puntuación: intensidad + cercanía al pico (hasta +1,2 para el
    payoff a 3 s; la intensidad manda sobre la cercanía).
    """
    best = None
    for cand in _hook_candidates(transcript, peak_rel, fixed_pre):
        intensity, markers = _hook_intensity(cand["text"])
        if intensity < HOOK_MIN_INTENSITY:
            continue
        offset = cand["payoff_offset_s"]
        total = intensity + (HOOK_MAX_PAYOFF_S - offset) * 0.1
        # Tipo registrable para medir después (2026-12-03).
        if "pregunta" in markers:
            hook_type = "frase_problema"
        elif markers:
            hook_type = "reaccion_fuerte"
        else:
            hook_type = "instante_antes_payoff"
        cand = {**cand, "intensity": intensity,
                "score": round(total, 2), "markers": markers,
                "type": hook_type,
                "text": cand["text"][:120]}
        key = (total, intensity, -offset)
        if best is None or key > best[0]:
            best = (key, cand)
    return best[1] if best else None


def _silence_near_start(silences, start0, peak_rel, fixed_pre):
    """Fin de silencio (la voz retoma) cercano al inicio fijo.

    Solo dentro de la ventana [pico-fixed_pre, pico-3] y a <= 3 s
    del inicio fijo: no cortar dentro de una palabra sin mover el
    momento. None si no hay silencio cercano.
    """
    lo = max(0.0, peak_rel - float(fixed_pre))
    hi = peak_rel - HOOK_MIN_PAYOFF_S
    cands = []
    for _s0, s1 in silences or []:
        try:
            cand = float(s1)
        except (TypeError, ValueError):
            continue
        if lo <= cand <= hi and abs(cand - start0) <= 3.0:
            cands.append(cand)
    if not cands:
        return None
    return min(cands, key=lambda c: (abs(c - start0), -c))


def _snap_result(start, end, peak_rel, transcript, min_duration,
                 max_duration, method, reason, hook=None,
                 fixed_pre=DEFAULT_FIXED_PRE, window_post_max=40):
    """Ajuste final a límite de frase (2026-12-02) dentro de la
    ventana [pico-20, pico+40] y el tope de duración. Si no hay
    límite cercano, el corte queda como estaba."""
    try:
        from .clip_window import snap_to_sentence_boundaries
        snap = snap_to_sentence_boundaries(
            start, end, peak_rel, transcript=transcript,
            min_duration=min_duration, max_duration=max_duration,
            pre_s=float(fixed_pre),
            post_max_s=float(window_post_max))
    except Exception:  # noqa: BLE001 - el ajuste nunca tumba el corte
        snap = None
    if snap is not None:
        start, end = snap["start"], snap["end"]
        if snap["snapped_start"] or snap["snapped_end"]:
            reason = f"{reason}; {snap['reason']}"
    # payoff_offset_s: dónde queda el pico DENTRO del clip final
    # (tras snap/mínimo), para SFX/portada/manifiesto sin asumir 20.
    payoff_offset = round(peak_rel - start, 2)
    if hook is not None:
        hook = {**hook, "start": round(start, 2),
                "payoff_offset_s": payoff_offset}
    return {"start": round(start, 2), "end": round(end, 2),
            "duration": round(end - start, 2), "method": method,
            "reason": reason, "sentence_snap": snap,
            "payoff_offset_s": payoff_offset, "hook": hook}


def refine_cut(segment_duration, peak_rel, transcript=None, silences=None,
               pre_roll=DEFAULT_PRE_ROLL, post_roll=DEFAULT_POST_ROLL,
               max_duration=DEFAULT_MAX_DURATION,
               min_duration=DEFAULT_MIN_DURATION,
               fixed_pre=DEFAULT_FIXED_PRE, fixed_dur=None,
               hype_end_rel=None, window_post_max=40):
    """Ventana VARIABLE [pico-20, pico+hasta 40] (regla 2026-11-30,
    cableada en la ruta VOD el 2026-12-03).

    Inicio: hook audiovisual — la frase/reacción fuerte de la
    transcripción en [pico-``fixed_pre``, pico-3] con payoff
    resultante de 3 a 15 s (intensidad + cercanía al pico); sin
    frase válida, silencio cercano al inicio fijo o pico-
    ``fixed_pre`` como antes. Fin: el mayor de (fin de la frase
    del pico + post_roll, fin del hype de chat ``hype_end_rel``),
    ajustado a límite de frase, con tope pico+``window_post_max``
    y duración máxima 60 s. Sin transcripción ni hype se usa el
    primer silencio tras el pico; sin ninguna señal, el tope
    pico+40. NUNCA el fallback fijo de 40 s totales que dejaba
    todos los clips en 40,0 s exactos (``fixed_dur`` queda como
    parámetro legado ignorado).
    Devuelve dict {start, end, duration, method, reason,
    payoff_offset_s, hook}."""
    segment_duration = float(segment_duration or 0)
    peak_rel = float(peak_rel)
    start = max(0.0, peak_rel - float(fixed_pre))
    hook = _pick_hook(transcript, peak_rel, fixed_pre)
    start_bit = None
    if hook is not None:
        start = hook["start"]
        start_bit = (
            f"hook audiovisual: frase fuerte en {start:.1f}s "
            f"(payoff a {hook['payoff_offset_s']:.1f}s, intensidad "
            f"{hook['intensity']:.0f}: "
            f"{', '.join(hook['markers'])})")
    else:
        silence_start = _silence_near_start(
            silences, start, peak_rel, fixed_pre)
        if silence_start is not None and silence_start != start:
            start = silence_start
            start_bit = (
                "sin frase fuerte válida: silencio cercano, "
                f"inicio en {start:.1f}s")
        else:
            start_bit = (
                "sin frase fuerte válida: inicio fijo "
                f"pico-{fixed_pre}s")
    end_cap = min(segment_duration or peak_rel + window_post_max,
                  peak_rel + float(window_post_max),
                  start + float(max_duration))
    words = _words_from_transcript(transcript)
    candidates = []
    method = "cap"
    reason_bits = []
    if len(words) >= 3:
        peak_idx = next((i for i, w in enumerate(words)
                         if w["end"] >= peak_rel), len(words) - 1)
        phrase_end = _phrase_end(words, peak_idx) + post_roll
        candidates.append(phrase_end)
        method = "phrase"
        reason_bits.append(
            f"fin de frase del pico +{post_roll}s "
            f"({phrase_end:.1f}s)")
    if hype_end_rel is not None:
        candidates.append(float(hype_end_rel))
        method = "hype" if method == "cap" else "phrase+hype"
        reason_bits.append(
            f"fin del hype de chat ({float(hype_end_rel):.1f}s)")
    if not candidates and silences:
        for s0, _s1 in silences:
            if float(s0) > peak_rel + 2.0:
                candidates.append(float(s0) + post_roll)
                method = "silence"
                reason_bits.append(
                    f"primer silencio tras el pico "
                    f"({float(s0):.1f}s +{post_roll}s)")
                break
    if candidates:
        end = min(end_cap, max(candidates))
    else:
        end = end_cap
        reason_bits.append(
            "sin señal de fin (sin transcripción, hype ni "
            f"silencio): tope pico+{window_post_max}s")
    end = max(end, min(end_cap, peak_rel + 1.0))
    start, end, note = enforce_min_duration(
        start, end, segment_duration or end,
        min_duration, max_duration)
    # enforce_min_duration solo mueve el inicio si el segmento no
    # llega al mínimo; el hook manda en el resto de casos.
    if hook is not None:
        method = f"hook+{method}"
    reason = (f"ventana variable pico-{peak_rel - start:.1f}s a "
              f"{end - peak_rel:.1f}s tras el pico: "
              + "; ".join([start_bit] + reason_bits)
              + (f" — {note}" if note else ""))
    return _snap_result(
        start, end, peak_rel, transcript, min_duration,
        max_duration, method, reason, hook=hook,
        fixed_pre=fixed_pre, window_post_max=window_post_max)

def get_duration(video_path):
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", video_path],
        capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def cut_precise(source_path, cut, out_path, crf=23, preset="fast",
                crop="center", layout_mode=None, cfg=None):
    """Corta [cut['start'], cut['end']] en vertical 1080x1920.

    Con layout.py (regla del proyecto) si está disponible, si no con
    clips_chat_v2.cut_vertical_clip. Devuelve la decisión de layout
    (o None si se usó el recorte centrado).
    """
    try:
        from .render import cut_clip_with_layout
        return cut_clip_with_layout(
            source_path, cut["start"], cut["duration"], out_path,
            crf=crf, preset=preset, crop=crop,
            layout_mode=layout_mode, cfg=cfg or {})
    except ImportError:
        from .ingest import cut_vertical_clip
        cut_vertical_clip(source_path, cut["start"], cut["duration"],
                          out_path, crf=crf, preset=preset, crop=crop)
        return None


def main() -> int:
    p = argparse.ArgumentParser(
        description="Recorte preciso por frase/silencio dentro de un "
                    "segmento ya descargado (nunca baja más vídeo).")
    p.add_argument("segment", help="Segmento ya descargado (mp4, 60 s)")
    p.add_argument("--peak", type=float, required=True,
                   help="Pico de chat en segundos ABSOLUTOS del VOD")
    p.add_argument("--segment-start", type=float, required=True,
                   help="Inicio del segmento en segundos absolutos del VOD")
    p.add_argument("--transcript", help="JSON de transcripción (subtitles.py); "
                   "si no se pasa, se transcribe el segmento (tiny, local)")
    p.add_argument("--no-transcribe", action="store_true",
                   help="No transcribir: usa solo silencio o el corte fijo")
    p.add_argument("--out", help="Clip de salida (mp4 vertical 1080x1920)")
    p.add_argument("--pre-roll", type=float, default=DEFAULT_PRE_ROLL)
    p.add_argument("--post-roll", type=float, default=DEFAULT_POST_ROLL)
    p.add_argument("--max-duration", type=float, default=DEFAULT_MAX_DURATION,
                   help="Tope duro del corte en segundos (default: 60, "
                        "decisión del usuario 2026-11-17)")
    p.add_argument("--min-duration", type=float, default=DEFAULT_MIN_DURATION,
                   help="Duración mínima del corte en segundos (default: "
                        "40, decisión del usuario 2026-11-18: entre 40 y "
                        "60 s; por debajo se alarga, nunca se deja corto)")
    p.add_argument("--lang", default=None, help="Idioma para transcribir (es, en...)")
    p.add_argument("--layout", choices=["auto", "stack", "pip", "center"],
                   default=None, help="Forzar layout (default: auto)")
    p.add_argument("--crf", type=int, default=23)
    p.add_argument("--preset", default="fast")
    p.add_argument("--json", action="store_true", help="Salida solo en JSON")
    args = p.parse_args()

    if not os.path.isfile(args.segment):
        print(f"Error: no existe el segmento: {args.segment}", file=sys.stderr)
        return 1
    segment_duration = get_duration(args.segment)
    peak_rel = args.peak - args.segment_start
    if not (0 <= peak_rel <= segment_duration):
        print(f"Error: el pico ({args.peak}) no cae dentro del segmento "
              f"[{args.segment_start}, {args.segment_start + segment_duration}].",
              file=sys.stderr)
        return 1

    transcript = None
    if args.transcript:
        with open(args.transcript, encoding="utf-8") as f:
            transcript = json.load(f)
    elif not args.no_transcribe:
        from .transcribe import transcribe_audio
        transcript, _ = transcribe_audio(args.segment, language=args.lang)

    silences = detect_silences(args.segment)
    cut = refine_cut(segment_duration, peak_rel, transcript=transcript,
                     silences=silences, pre_roll=args.pre_roll,
                     post_roll=args.post_roll,
                     max_duration=args.max_duration,
                     min_duration=args.min_duration)
    result = {"segment": args.segment, "peak_abs": args.peak,
              "segment_start": args.segment_start, "peak_rel": round(peak_rel, 2),
              "segment_duration": round(segment_duration, 2),
              "silences": [[round(a, 2), round(b, 2)] for a, b in silences],
              **cut}
    if args.out:
        layout_decision = cut_precise(
            args.segment, cut, args.out, crf=args.crf, preset=args.preset,
            layout_mode=args.layout)
        result["out"] = args.out
        result["layout"] = (layout_decision or {}).get("mode")
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    print(f"Segmento: {args.segment} ({segment_duration:.1f}s) | "
          f"pico {args.peak}s (rel {peak_rel:.1f}s)")
    print(f"Silencios: {len(silences)} "
          f"({', '.join(f'{a:.1f}-{b:.1f}s' for a, b in silences[:8])}"
          f"{'...' if len(silences) > 8 else ''})")
    print(f"Corte preciso: {cut['start']:.1f}s -> {cut['end']:.1f}s "
          f"({cut['duration']:.1f}s) [{cut['method']}] — {cut['reason']}")
    if args.out:
        print(f"Clip: {args.out} (layout: {result['layout']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
