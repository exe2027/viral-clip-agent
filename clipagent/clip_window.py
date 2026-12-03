#!/usr/bin/env python3
"""Ventana de corte VARIABLE de los CLIPS (regla del usuario 2026-11-30).

El clip NO dura siempre lo mismo: el tope es 60 s.

    [pico - 20 s, pico + hasta 40 s]

- Inicio FIJO: 20 s antes del pico (pre-roll, el contexto del
  momento; el payoff queda en el segundo 20 del clip).
- Fin: cuando SE ACABA EL MOMENTO de hype — el fin del burst de
  chat (la ráfaga vuelve a su baseline), o el fin del payoff —
  con TOPE en pico + 40 s. Un hype corto da un clip corto; un
  hype largo se corta en 60 s totales como máximo.
- Sin mínimo artificial: RULES_MIN_DURATION_S ya es 1; el clip
  más corto posible es el pre-roll (20 s) cuando el hype muere
  en el mismo pico.

El fin del hype se mide del CHAT (``score_windows`` de ingest:
ventanas de 10 s, paso 5 s): una ventana está "caliente" mientras
los mensajes por ventana sigan por encima del baseline (mediana
de msgs/ventana de todo el directo/VOD); el hype se da por
terminado al empezar la primera de 2 ventanas seguidas frías
(una sola ventana fría puede ser un bache de 5 s, no el fin).
Sin datos de chat, el fin es el tope (pico + 40 s).

Módulo puro (sin dependencias del resto del cerebro) para que
lo usen igual el corte en vivo (live_cutter), el de VOD
(workers.detect_peaks / advance_pipeline) y los tests.
"""

import re
import statistics

CLIP_PRE_S = 20            # pre-roll fijo antes del pico
CLIP_POST_MAX_S = 40       # tope tras el pico: el momento dura 40 s como mucho
CLIP_MAX_DURATION_S = 60   # tope duro: 20 + 40, ningún clip por encima
CLIP_QUIET_WINDOWS = 2     # ventanas frías seguidas para dar el hype por terminado


def clip_window_for_peak(peak_ts, hype_end_ts=None, available_until=None,
                         pre_s=CLIP_PRE_S, post_max_s=CLIP_POST_MAX_S):
    """Ventana [inicio, fin] de un clip para un pico.

    ``peak_ts``: segundo del pico (chat/VOD). ``hype_end_ts``:
    segundo en que se acabó el hype (fin del burst / fin del
    payoff) o None si no se conoce (se usa el tope).
    ``available_until``: hasta dónde hay vídeo/chat disponible
    (recorta el fin si el directo/VOD se acaba antes).

    Devuelve dict con start / end / duration / post_s (segundos
    tras el pico que dura el clip) / hype_end_ts / capped (True si
    el fin lo puso el tope, no el fin real del hype).
    """
    peak = float(peak_ts)
    start = max(0.0, peak - float(pre_s))
    end_cap = peak + float(post_max_s)
    end = end_cap
    capped = True
    if hype_end_ts is not None:
        hype_end = max(peak, float(hype_end_ts))
        end = min(end_cap, hype_end)
        capped = hype_end >= end_cap
    if available_until is not None:
        end = min(end, float(available_until))
        if float(available_until) < end_cap:
            capped = capped and float(available_until) >= end_cap
    end = max(start, end)
    return {
        "start": start,
        "end": end,
        "duration": end - start,
        "peak_ts": peak,
        "post_s": end - peak,
        "hype_end_ts": (float(hype_end_ts)
                        if hype_end_ts is not None else None),
        "capped": bool(capped),
    }


def hype_end_from_chat(scores, detail, peak_ts,
                       post_max_s=CLIP_POST_MAX_S,
                       quiet_windows=CLIP_QUIET_WINDOWS, up_to=None):
    """Fin del hype tras ``peak_ts`` según el chat, o None.

    ``scores`` / ``detail``: los de ``ingest.score_windows``
    (claves = inicios de ventana, paso 5 s). Una ventana está
    caliente mientras sus msgs/10 s superen el baseline (mediana
    de msgs por ventana; si no hay msgs, se usa el score contra
    su mediana). El hype termina al empezar la primera de
    ``quiet_windows`` ventanas seguidas frías; se devuelve ese
    inicio de ventana.

    Devuelve None cuando el chat sigue caliente en la última
    ventana observada (el llamador espera más o corta en el
    tope), cuando no hay ventanas en [pico, pico+post_max] o
    cuando no hay datos. ``up_to`` limita las ventanas a las que
    ya terminaron (en vivo: no mirar ventanas a medias).
    """
    detail = detail or {}
    scores = scores or {}
    if not detail and not scores:
        return None
    starts = sorted(set(detail) | set(scores))
    cap = float(peak_ts) + float(post_max_s)
    if up_to is not None:
        cap = min(cap, float(up_to))
    in_range = [s for s in starts
                if float(peak_ts) <= float(s) <= cap]
    if not in_range:
        return None

    msgs_vals = [float((detail.get(s) or {}).get("msgs") or 0)
                 for s in starts
                 if (detail.get(s) or {}).get("msgs") is not None]
    use_msgs = bool(msgs_vals)
    if use_msgs:
        baseline = statistics.median(msgs_vals)
    elif scores:
        baseline = statistics.median(
            [float(v) for v in scores.values()])
    else:
        return None

    def _hot(s):
        d = detail.get(s) or {}
        if use_msgs:
            msgs = d.get("msgs")
            if msgs is None:
                return False
            return float(msgs) > max(2.0, 1.5 * baseline)
        sc = scores.get(s)
        if sc is None:
            return False
        return float(sc) > max(1.0, 2.0 * baseline)

    quiet_run = 0
    quiet_start = None
    for s in in_range:
        if _hot(s):
            quiet_run = 0
            quiet_start = None
            continue
        if quiet_run == 0:
            quiet_start = float(s)
        quiet_run += 1
        if quiet_run >= max(1, int(quiet_windows)):
            return quiet_start
    return None


# Tolerancia del ajuste a frase: solo se mueve un borde si hay un
# límite de frase a <= 3 s; más lejos, el corte queda como estaba
# (moverlo más cambiaría el momento, no solo el borde).
SENTENCE_SNAP_TOLERANCE_S = 3.0
SENTENCE_GAP_S = 0.5


def sentence_boundaries(transcript):
    """Límites de frase de una transcripción, en segundos.

    Fuentes (sin inventar texto): inicios/fines de segmento,
    huecos entre palabras >= 0,5 s y palabras que terminan en
    puntuación de frase (. ! ? …). Devuelve lista ordenada.
    """
    starts, ends = _sentence_start_end(transcript)
    return sorted(starts | ends)


def _sentence_start_end(transcript):
    """(inicios, fines) de frase por separado: el inicio del
    clip se ajusta a inicios y el fin a fines."""
    starts, ends = set(), set()
    words = []
    for seg in (transcript or {}).get("segments", []) or []:
        try:
            s0, s1 = float(seg["start"]), float(seg["end"])
        except (KeyError, TypeError, ValueError):
            s0 = s1 = None
        if s0 is not None and s1 is not None and s1 > s0:
            starts.add(round(s0, 3))
            ends.add(round(s1, 3))
        for w in seg.get("words", []) or []:
            try:
                words.append({
                    "word": str(w.get("word") or ""),
                    "start": float(w["start"]),
                    "end": float(w["end"]),
                })
            except (KeyError, TypeError, ValueError):
                continue
    words.sort(key=lambda w: w["start"])
    for i, w in enumerate(words):
        if re.search(r"[.!?…][\"'»)]*$", w["word"].strip()):
            ends.add(round(w["end"], 3))
            if i + 1 < len(words):
                starts.add(round(words[i + 1]["start"], 3))
        if i + 1 < len(words) and \
                words[i + 1]["start"] - w["end"] >= SENTENCE_GAP_S:
            ends.add(round(w["end"], 3))
            starts.add(round(words[i + 1]["start"], 3))
    return starts, ends


def snap_to_sentence_boundaries(start, end, peak_ts, transcript=None,
                                tolerance_s=SENTENCE_SNAP_TOLERANCE_S,
                                min_duration=1.0,
                                max_duration=CLIP_MAX_DURATION_S,
                                pre_s=CLIP_PRE_S,
                                post_max_s=CLIP_POST_MAX_S):
    """Ajusta inicio/fin al límite de frase cercano, si lo hay.

    Reglas duras (usuario): el clip queda dentro de
    [pico-pre_s, pico+post_max_s], duración <= max_duration (60 s)
    y >= min_duration. Un borde solo se mueve si hay un límite de
    frase dentro de ``tolerance_s`` y el movimiento no saca el
    pico del clip; si no, queda como estaba. Sin transcripción no
    se inventa nada: devuelve el corte intacto.

    Todas las coordenadas (start/end/peak/transcript) en el mismo
    reloj. Devuelve dict con start/end/duration y qué se ajustó.
    """
    start = float(start)
    end = float(end)
    peak = float(peak_ts)
    lo = max(0.0, peak - float(pre_s))
    hi = peak + float(post_max_s)
    start_bounds, end_bounds = _sentence_start_end(transcript)
    bounds = start_bounds | end_bounds
    snapped_start = False
    snapped_end = False
    if bounds and tolerance_s and tolerance_s > 0:
        cands = [b for b in start_bounds
                 if abs(b - start) <= tolerance_s and lo <= b < peak]
        if cands:
            new_start = min(cands, key=lambda b: abs(b - start))
            if new_start != start:
                start = new_start
                snapped_start = True
        cands = [b for b in end_bounds
                 if abs(b - end) <= tolerance_s and peak < b <= hi]
        if cands:
            new_end = min(cands, key=lambda b: abs(b - end))
            if new_end != end:
                end = new_end
                snapped_end = True
    # Ventana y topes mandan sobre el ajuste a frase.
    start = min(max(start, lo), peak)
    end = max(min(end, hi), peak)
    if end - start > max_duration:
        end = start + float(max_duration)
    if end - start < min_duration:
        end = min(hi, start + float(min_duration))
        if end - start < min_duration:
            start = max(lo, end - float(min_duration))
    if snapped_start or snapped_end:
        reason = ("ajustado a límite de frase"
                  + (" (inicio)" if snapped_start else "")
                  + (" (fin)" if snapped_end else ""))
    elif bounds:
        reason = "sin límite de frase dentro de la tolerancia"
    else:
        reason = "sin transcripción: corte sin ajustar"
    return {
        "start": round(start, 2),
        "end": round(end, 2),
        "duration": round(end - start, 2),
        "snapped_start": snapped_start,
        "snapped_end": snapped_end,
        "reason": reason,
    }
