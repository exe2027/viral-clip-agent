#!/usr/bin/env python3
"""Duración VARIABLE de los CLIPS (regla del usuario 2026-11-30).

El clip NO dura siempre lo mismo: [pico-20, pico+fin-del-hype],
tope pico+40 (60 s totales). Inicio fijo pico-20; el fin lo pone
el fin del burst de chat; un hype corto da un clip corto, un hype
largo se corta en 60 s. El payoff sigue en el segundo 20.
"""

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.clip_window import (  # noqa: E402
    CLIP_MAX_DURATION_S,
    CLIP_POST_MAX_S,
    CLIP_PRE_S,
    clip_window_for_peak,
    hype_end_from_chat,
)
from clipagent.jobs import StepJobs  # noqa: E402
from clipagent.workers import advance_pipeline  # noqa: E402


def _detail(msgs_by_start, extra=None):
    """detail de score_windows: {inicio_ventana: {msgs, ...}}."""
    d = {s: {"msgs": m, "risas": 0, "hype": 0, "users": 1}
         for s, m in msgs_by_start.items()}
    if extra:
        d.update(extra)
    return d


def _burst_detail(peak, hot_until, baseline=10, hot=120, end=200):
    """Ventanas cada 5 s: calientes en [peak, hot_until), frías
    después (baseline). hot_until es el inicio de la primera
    ventana fría."""
    d = {}
    for s in range(0, end + 1, 5):
        d[s] = {"msgs": hot if peak <= s < hot_until else baseline,
                "risas": 0, "hype": 0, "users": 1}
    return d


# -- clip_window_for_peak --------------------------------------------

def test_sin_fin_de_hype_corta_en_el_tope_60s():
    w = clip_window_for_peak(100)
    assert w["start"] == 80
    assert w["end"] == 140
    assert w["duration"] == 60
    assert w["post_s"] == 40
    assert w["capped"] is True


def test_hype_corto_da_clip_corto():
    w = clip_window_for_peak(100, hype_end_ts=115)
    assert w["start"] == 80
    assert w["end"] == 115
    assert w["duration"] == 35
    assert w["post_s"] == 15
    assert w["capped"] is False


def test_hype_que_muere_en_el_pico_deja_solo_el_pre_roll():
    w = clip_window_for_peak(100, hype_end_ts=100)
    assert w["duration"] == 20
    assert w["post_s"] == 0
    assert w["capped"] is False


def test_hype_mas_largo_que_el_tope_se_recorta_a_60s():
    w = clip_window_for_peak(100, hype_end_ts=200)
    assert w["duration"] == 60
    assert w["end"] == 140
    assert w["capped"] is True


def test_pico_cerca_del_inicio_no_da_inicio_negativo():
    w = clip_window_for_peak(10, hype_end_ts=25)
    assert w["start"] == 0
    assert w["duration"] == 25
    w2 = clip_window_for_peak(10)
    assert w2["start"] == 0
    assert w2["duration"] == 50


def test_available_until_recorta_el_fin():
    w = clip_window_for_peak(100, available_until=120)
    assert w["end"] == 120
    assert w["duration"] == 40


# -- hype_end_from_chat ----------------------------------------------

def test_burst_normal_termina_al_volver_al_baseline():
    detail = _burst_detail(peak=100, hot_until=120)
    end = hype_end_from_chat({}, detail, 100)
    assert end == 120
    w = clip_window_for_peak(100, hype_end_ts=end)
    assert w["duration"] == 40


def test_hype_corto_de_una_ventana():
    detail = _burst_detail(peak=100, hot_until=105)
    end = hype_end_from_chat({}, detail, 100)
    assert end == 105
    assert clip_window_for_peak(100, hype_end_ts=end)["duration"] == 25


def test_hype_largo_sin_fin_dentro_del_tope_devuelve_none():
    detail = _burst_detail(peak=100, hot_until=200)
    assert hype_end_from_chat({}, detail, 100) is None
    w = clip_window_for_peak(100, hype_end_ts=None)
    assert w["duration"] == 60


def test_una_sola_ventana_fria_no_cierra_el_hype():
    # Bache de 5 s en mitad del burst: no es el fin.
    detail = _burst_detail(peak=100, hot_until=130)
    detail[115] = {"msgs": 10, "risas": 0, "hype": 0, "users": 1}
    end = hype_end_from_chat({}, detail, 100)
    assert end == 130


def test_sin_datos_devuelve_none():
    assert hype_end_from_chat({}, {}, 100) is None
    assert hype_end_from_chat(None, None, 100) is None


def test_up_to_ignora_ventanas_que_aun_no_terminaron():
    # En vivo: la ventana a medias puede parecer fría sin serlo.
    detail = _burst_detail(peak=100, hot_until=200)
    assert hype_end_from_chat({}, detail, 100, up_to=110) is None


def test_fallback_por_score_sin_msgs():
    scores = {s: (50.0 if 100 <= s < 120 else 1.0)
              for s in range(0, 201, 5)}
    end = hype_end_from_chat(scores, {}, 100)
    assert end == 120


# -- advance_pipeline: picos -> corte honra la duración variable ----

@pytest.fixture()
def store(tmp_path):
    s = StepJobs(str(tmp_path / "jobs.db"))
    yield s
    s.close()


def _picos_job(tmp_path):
    video = tmp_path / "vod.mp4"
    video.write_bytes(b"v" * 10)
    out_dir = tmp_path / "runs" / "vod1"
    out_dir.mkdir(parents=True)
    job = {"id": 1, "clip_id": "vod1", "paso": "picos",
           "payload": {"video": str(video), "out_dir": str(out_dir)}}
    return job


def test_corte_usa_la_duracion_variable_del_pico(store, tmp_path):
    """Hype corto (25 s) -> el job de corte dura 25 s, no 40."""
    job = _picos_job(tmp_path)
    result = {"peaks": [{"start": 100, "score": 15.0, "multiple": 3.0,
                         "viral_total": 57.5,
                         "clip_duration_s": 25.0}]}
    created = advance_pipeline(store, job, result)
    assert len(created) == 1
    assert created[0]["payload"]["start_sec"] == 80
    assert created[0]["payload"]["duration"] == 25.0


def test_corte_sin_duracion_variable_cae_al_fallback_40(store, tmp_path):
    job = _picos_job(tmp_path)
    result = {"peaks": [{"start": 100, "score": 15.0, "multiple": 3.0,
                         "viral_total": 57.5}]}
    created = advance_pipeline(store, job, result)
    assert created[0]["payload"]["duration"] == 40.0


def test_corte_nunca_pasa_de_60s(store, tmp_path):
    job = _picos_job(tmp_path)
    result = {"peaks": [{"start": 100, "score": 15.0, "multiple": 3.0,
                         "viral_total": 57.5,
                         "clip_duration_s": 90.0}]}
    created = advance_pipeline(store, job, result)
    assert created[0]["payload"]["duration"] == 60.0


def test_constantes_de_la_regla():
    assert CLIP_PRE_S == 20
    assert CLIP_POST_MAX_S == 40
    assert CLIP_MAX_DURATION_S == 60
