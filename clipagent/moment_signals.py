#!/usr/bin/env python3
"""moment_signals.py — señales de audio y movimiento del momento.

Idea reimplementada con código propio (2026-12-02, a partir de
estudiar qué hace un clipper local de código abierto; sin copiar
código ajeno): además del chat, un momento se puede puntuar por

  * AUDIO: salto de volumen contra la línea base local, voz
    levantada (energía en la banda 2-4 kHz, donde la voz humana
    grita) y transiciones silencio -> fuerte.
  * MOVIMIENTO: flujo óptico Farneback sobre una copia en gris a
    baja resolución muestreada a 1 fps, y densidad de cortes de
    escena (diferencia media entre fotogramas consecutivos).

Para qué: donde el chat es débil o no existe (Kick con poco chat,
YouTube sin chat, VOD), estas señales ayudan a ordenar candidatos.
NO reemplazan la señal de chat ni bajan ninguna puerta: entran
como componente adicional acotado del score (ver
``detect.score_clip(moment_signals=...)``) y quedan registradas en
el manifiesto con su motivo.

Coste acotado: se analiza el segmento/clip YA descargado (<= 80 s),
nunca se baja el VOD entero por esto. Fail-open: sin cv2, sin
audio o con cualquier fallo, ``available`` es False, el motivo
queda registrado y el pipeline sigue como hoy.

Todo local y gratis: numpy (ya viene con faster-whisper), ffmpeg
(ya exigido) y cv2 si está (dependencia declarada del proyecto;
sin él, el movimiento cae a diferencia de fotogramas).
"""

import math
import statistics

# Banda de voz levantada: la energía 2-4 kHz sube cuando alguien
# grita; la música y el juego reparten más energía en graves.
VOICE_BAND_HZ = (2000.0, 4000.0)
# Banda de referencia para el ratio (voz + juego audible).
REF_BAND_HZ = (100.0, 8000.0)
# Salto de volumen que ya cuenta como subidón claro (dB sobre la
# mediana local). Mismo orden que audio.SHOUT_JUMP_DB (8 dB).
LOUDNESS_JUMP_DB = 8.0
# Transición silencio->fuerte: antes por debajo de este nivel y
# salto mínimo al segundo siguiente.
QUIET_DBFS = -40.0
QUIET_TO_LOUD_JUMP_DB = 12.0
# Corte de escena: diferencia media absoluta (0-255) entre
# fotogramas en gris a 160x90 por encima de esto = cambio de plano,
# no movimiento dentro del plano.
SCENE_CUT_DIFF = 25.0
# Tope de fotogramas analizados por clip (1 fps: 2 min de vídeo).
MAX_MOTION_FRAMES = 120


def _clamp10(value):
    return round(max(0.0, min(10.0, float(value))), 2)


# ---------------------------------------------------------------------------
# Audio
# ---------------------------------------------------------------------------

def rms_series_from_samples(samples, sample_rate, window_s=1.0):
    """[(segundo, dbfs), ...] desde muestras float mono [-1, 1]."""
    import numpy as np

    audio = np.asarray(samples, dtype=np.float64)
    sr = int(sample_rate)
    step = max(1, int(sr * window_s))
    out = []
    for i, start in enumerate(range(0, len(audio) - step + 1, step)):
        seg = audio[start:start + step]
        rms = float(np.sqrt(np.mean(seg ** 2))) if len(seg) else 0.0
        out.append((i * window_s,
                    20 * math.log10(rms) if rms > 1e-9 else -90.0))
    return out


def audio_excitement_from_rms(rms_list):
    """Salto de volumen + silencio->fuerte desde RMS por segundo.

    ``rms_list``: [(segundo, dbfs), ...]. Devuelve dict con
    loudness_jump_db (máx - mediana), quiet_to_loud (nº de
    transiciones) y score 0-10. Sin datos: score None.
    """
    vals = [float(db) for _s, db in (rms_list or [])]
    if len(vals) < 3:
        return {"available": False, "score": None,
                "loudness_jump_db": None, "quiet_to_loud": 0,
                "reason": "RMS insuficiente (<3 s) para medir salto"}
    median = statistics.median(vals)
    jump = max(vals) - median
    transitions = 0
    for prev, cur in zip(vals, vals[1:]):
        if prev <= QUIET_DBFS and cur - prev >= QUIET_TO_LOUD_JUMP_DB:
            transitions += 1
    # 0 dB de salto -> 1; 8 dB -> ~5,5; 16+ dB -> 10.
    score = 1.0 + 9.0 * min(1.0, max(0.0, jump) / 16.0)
    if transitions:
        score = min(10.0, score + 0.75 * min(2, transitions))
    return {
        "available": True,
        "score": _clamp10(score),
        "loudness_jump_db": round(jump, 1),
        "median_dbfs": round(median, 1),
        "max_dbfs": round(max(vals), 1),
        "quiet_to_loud": transitions,
        "reason": (f"salto de volumen {jump:.1f} dB sobre la mediana "
                   f"({median:.1f} dBFS)"
                   + (f", {transitions} transición(es) "
                      f"silencio->fuerte" if transitions else "")),
    }


def voice_band_ratio(samples, sample_rate, window_s=0.5):
    """Ratio de energía 2-4 kHz / 100 Hz-8 kHz por ventana.

    Devuelve dict con ratio mediano, ratio máximo en ventanas
    fuertes (RMS sobre la mediana) y score 0-10 de voz levantada:
    un grito concentra energía en 2-4 kHz; un subidón de juego o
    música, no tanto. Sin muestras suficientes: score None.
    """
    import numpy as np

    audio = np.asarray(samples, dtype=np.float64)
    sr = int(sample_rate)
    step = max(1, int(sr * window_s))
    if len(audio) < step * 2 or sr < 8000:
        return {"available": False, "score": None,
                "voice_ratio_median": None, "voice_ratio_max": None,
                "reason": "audio insuficiente para la banda 2-4 kHz"}
    freqs = np.fft.rfftfreq(step, d=1.0 / sr)
    voice_mask = (freqs >= VOICE_BAND_HZ[0]) & (freqs <= VOICE_BAND_HZ[1])
    ref_mask = (freqs >= REF_BAND_HZ[0]) & (freqs <= REF_BAND_HZ[1])
    ratios = []
    levels = []
    for start in range(0, len(audio) - step + 1, step):
        seg = audio[start:start + step]
        rms = float(np.sqrt(np.mean(seg ** 2)))
        levels.append(20 * math.log10(rms) if rms > 1e-9 else -90.0)
        power = np.abs(np.fft.rfft(seg * np.hanning(step))) ** 2
        ref = float(power[ref_mask].sum())
        ratios.append(float(power[voice_mask].sum()) / ref
                      if ref > 0 else 0.0)
    if not ratios:
        return {"available": False, "score": None,
                "voice_ratio_median": None, "voice_ratio_max": None,
                "reason": "sin ventanas de audio analizables"}
    median_ratio = statistics.median(ratios)
    median_level = statistics.median(levels)
    loud_ratios = [r for r, lv in zip(ratios, levels)
                   if lv >= median_level] or ratios
    max_ratio = max(loud_ratios)
    # Ratio típico de voz normal ~0,05-0,15; grito ~0,25+.
    score = 10.0 * min(1.0, max(0.0, (max_ratio - 0.05) / 0.25))
    return {
        "available": True,
        "score": _clamp10(score),
        "voice_ratio_median": round(median_ratio, 3),
        "voice_ratio_max": round(max_ratio, 3),
        "reason": (f"energía 2-4 kHz: ratio máx. {max_ratio:.2f} "
                   f"(mediana {median_ratio:.2f})"),
    }


def analyze_audio_samples(samples, sample_rate):
    """Señal de audio completa desde muestras: salto + voz."""
    rms = rms_series_from_samples(samples, sample_rate)
    excitement = audio_excitement_from_rms(rms)
    voice = voice_band_ratio(samples, sample_rate)
    parts = [p for p in (excitement, voice) if p.get("available")]
    if not parts:
        return {"available": False, "score": None,
                "excitement": excitement, "voice": voice,
                "reason": "sin señal de audio medible"}
    # El salto manda (0,6) y la voz confirma (0,4): un subidón sin
    # voz puede ser una explosión del juego.
    if excitement.get("available") and voice.get("available"):
        score = 0.6 * excitement["score"] + 0.4 * voice["score"]
    else:
        score = parts[0]["score"]
    return {
        "available": True,
        "score": _clamp10(score),
        "excitement": excitement,
        "voice": voice,
        "reason": "; ".join(p["reason"] for p in parts),
    }


def analyze_audio_file(path, start=0.0, end=None):
    """Señal de audio de un archivo ya descargado. Fail-open."""
    try:
        from .audio import decode_audio
        samples, sr = decode_audio(path, start=start, end=end)
    except Exception as exc:  # noqa: BLE001 - nunca tumba el job
        return {"available": False, "score": None,
                "reason": f"audio no analizable: {exc}"}
    try:
        return analyze_audio_samples(samples, sr)
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "score": None,
                "reason": f"análisis de audio falló: {exc}"}


# ---------------------------------------------------------------------------
# Movimiento: flujo óptico + cortes de escena
# ---------------------------------------------------------------------------

def _frame_diffs(frames):
    """Diferencia media absoluta entre fotogramas consecutivos."""
    import numpy as np

    diffs = []
    for prev, cur in zip(frames, frames[1:]):
        a = np.asarray(prev, dtype=np.float64)
        b = np.asarray(cur, dtype=np.float64)
        if a.shape != b.shape or a.size == 0:
            continue
        diffs.append(float(np.mean(np.abs(b - a))))
    return diffs


def _farneback_magnitudes(frames):
    """Magnitud media del flujo óptico Farneback por par de
    fotogramas, o None si cv2 no está disponible."""
    try:
        import cv2
        import numpy as np
    except Exception:
        return None
    mags = []
    for prev, cur in zip(frames, frames[1:]):
        a = np.asarray(prev, dtype=np.uint8)
        b = np.asarray(cur, dtype=np.uint8)
        if a.shape != b.shape or a.ndim != 2:
            return None
        flow = cv2.calcOpticalFlowFarneback(
            a, b, None, 0.5, 3, 15, 3, 5, 1.2, 0)
        mag = np.sqrt(flow[..., 0] ** 2 + flow[..., 1] ** 2)
        mags.append(float(np.mean(mag)))
    return mags


def motion_from_frames(frames, fps=1.0, flow_fn=None):
    """Señal de movimiento desde fotogramas en gris (listas/arrays).

    Con cv2: flujo óptico Farneback. Sin cv2 (o con ``flow_fn``
    inyectado en tests): diferencia de fotogramas como respaldo,
    registrado en ``method``. Los cortes de escena salen siempre
    de la diferencia media. Score 0-10: movimiento sostenido y
    algún corte puntúan; imagen fija, ~0.
    """
    frames = list(frames or [])[:MAX_MOTION_FRAMES]
    if len(frames) < 2:
        return {"available": False, "score": None,
                "method": None, "scene_cuts": 0,
                "reason": "menos de 2 fotogramas para medir movimiento"}
    diffs = _frame_diffs(frames)
    if not diffs:
        return {"available": False, "score": None,
                "method": None, "scene_cuts": 0,
                "reason": "fotogramas incompatibles entre sí"}
    cuts = sum(1 for d in diffs if d >= SCENE_CUT_DIFF)
    duration_s = len(frames) / float(fps or 1.0)
    cuts_per_min = cuts * 60.0 / duration_s if duration_s else 0.0
    mags = None
    method = "frame_diff"
    if flow_fn is not None:
        try:
            mags = [float(flow_fn(a, b))
                    for a, b in zip(frames, frames[1:])]
            method = "optical_flow_injected"
        except Exception:
            mags = None
    if mags is None:
        mags = _farneback_magnitudes(frames)
        if mags is not None:
            method = "farneback"
    if mags:
        mean_mag = statistics.fmean(mags)
        # Magnitud media a 160x90, 1 fps: fijo ~0, gameplay ~0,5-3.
        motion_score = 10.0 * min(1.0, mean_mag / 2.0)
        detail = f"flujo óptico medio {mean_mag:.2f} px/fotograma"
    else:
        mean_diff = statistics.fmean(diffs)
        motion_score = 10.0 * min(1.0, mean_diff / 12.0)
        detail = (f"diferencia media {mean_diff:.1f} "
                  f"(sin cv2: respaldo por diferencia)")
    # Algún corte de escena suma (ritmo), demasiados no: tope.
    cut_bonus = min(1.5, 0.5 * cuts)
    score = _clamp10(0.85 * motion_score + cut_bonus)
    return {
        "available": True,
        "score": score,
        "method": method,
        "mean_flow": (round(statistics.fmean(mags), 3)
                      if mags else None),
        "mean_diff": round(statistics.fmean(diffs), 2),
        "scene_cuts": cuts,
        "scene_cuts_per_min": round(cuts_per_min, 1),
        "frames": len(frames),
        "reason": (f"{detail}; {cuts} corte(s) de escena "
                   f"({cuts_per_min:.1f}/min)"),
    }


def analyze_video_motion(path, duration=None):
    """Movimiento de un archivo ya descargado (1 fps, 160x90).

    Reutiliza la pasada única de ffmpeg de render.extract_gray_frames.
    Fail-open: sin fotogramas, available False con motivo.
    """
    try:
        from .render import SAMPLE_H, SAMPLE_W, extract_gray_frames
        if duration is None:
            from .render import _probe_duration
            duration = _probe_duration(path)
        if not duration or duration <= 0:
            return {"available": False, "score": None, "method": None,
                    "scene_cuts": 0,
                    "reason": "sin duración: movimiento no medible"}
        raw = extract_gray_frames(
            path, min(float(duration), MAX_MOTION_FRAMES))
        import numpy as np
        frames = [np.frombuffer(b, dtype=np.uint8).reshape(
            SAMPLE_H, SAMPLE_W) for b in raw]
    except Exception as exc:  # noqa: BLE001 - nunca tumba el job
        return {"available": False, "score": None, "method": None,
                "scene_cuts": 0,
                "reason": f"movimiento no analizable: {exc}"}
    try:
        return motion_from_frames(frames, fps=1.0)
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "score": None, "method": None,
                "scene_cuts": 0,
                "reason": f"análisis de movimiento falló: {exc}"}


# ---------------------------------------------------------------------------
# Combinación
# ---------------------------------------------------------------------------

def combine_moment_signals(audio_signal=None, motion_signal=None):
    """Combina audio + movimiento en una señal 0-10.

    Audio 0,6 / movimiento 0,4 cuando están las dos; si solo hay
    una, esa manda. Sin ninguna: available False (el score sigue
    como hoy, sin inventar).
    """
    audio_signal = audio_signal or {}
    motion_signal = motion_signal or {}
    parts = []
    if audio_signal.get("available") and \
            audio_signal.get("score") is not None:
        parts.append(("audio", 0.6, audio_signal))
    if motion_signal.get("available") and \
            motion_signal.get("score") is not None:
        parts.append(("movimiento", 0.4, motion_signal))
    if not parts:
        reasons = [s.get("reason") for s in (audio_signal, motion_signal)
                   if s.get("reason")]
        return {"available": False, "score": None,
                "audio": audio_signal or None,
                "motion": motion_signal or None,
                "reason": ("; ".join(reasons)
                           or "sin señales de momento medibles")}
    weight = sum(w for _n, w, _s in parts)
    score = sum(w * s["score"] for _n, w, s in parts) / weight
    return {
        "available": True,
        "score": _clamp10(score),
        "audio": audio_signal if audio_signal.get("available") else None,
        "motion": (motion_signal
                   if motion_signal.get("available") else None),
        "reason": "; ".join(
            f"{name} {s['score']}/10 ({s.get('reason', '')})"
            for name, _w, s in parts),
    }


def analyze_clip_moment(path, duration=None):
    """Audio + movimiento de un clip/segmento ya descargado."""
    return combine_moment_signals(
        analyze_audio_file(path),
        analyze_video_motion(path, duration=duration))
