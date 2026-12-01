#!/usr/bin/env python3
"""Tests del formato ¿Sabías que...? (SPEC-sabias-que-v2-2026-12-01).

TDD: estos tests se escribieron ANTES de la implementación.
Reglas que verifican (spec §11, corregidas por Goldfish):
- fact sin evidencia -> rechazo runtime (SabiasError, ValueError),
  NUNCA ConfigError (que es solo fallo de carga de config).
- Título fact-check con negación exacta pasa; sin ella, falla.
- Guion con "13 años" -> disputed_claim.
- inspiration_url de Instagram -> cero llamadas a descarga.
- Duración 25 s y 50 s -> rechazo (banda 30-45, tope duro 45).
- Render sin webcam: centinela de cara share is None (NO 0.00).
- Mismo dato dos veces (global) -> already_claimed.
"""

import json
import os
import sys
from datetime import datetime, timedelta, timezone

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from clipagent.sabias_que import (  # noqa: E402
    SABIAS_MAX_DURATION_S,
    SABIAS_MIN_DURATION_S,
    SabiasError,
    build_banner_title,
    build_fact_moment_card,
    build_sabias_job,
    build_sabias_title,
    claim_fact,
    load_claims,
    load_sabias_config,
    normalize_claim,
    sabias_payoff_s,
    sabias_score,
    save_claims,
    script_to_transcript_dict,
    script_word_count,
    sin_webcam_face_sentinel,
    validate_fact,
)
from clipagent.validate import ConfigError  # noqa: E402

SCRIPT_A = (
    "¿Sabías que ese video viral que dicen que es GTA 6 en realidad es "
    "GTA 5? Es la base militar Fort Zancudo. El jugador se infiltra con "
    "equipo táctico, se sube al techo, apunta con francotirador entre los "
    "cazas y baja a los hangares. Lo venden como sigilo impecable, pero "
    "termina a tiros con todo el ejército encima. Como Metal Gear, pero "
    "en Los Santos. ¿Tú lo habrías hecho en sigilo o a lo Rambo?"
)

SCRIPT_B_DISPUTED = (
    "¿Sabías que en GTA 6 un perro se queda junto a su dueño muerto y "
    "aúlla de tristeza? El juego tardó 13 años en desarrollarse y por "
    "eso los animales se comportan como en la vida real, con emociones "
    "y recuerdos de su dueño, y el perro no se mueve de su lado nunca. "
    "El video se hizo viral en todas las redes sociales del mundo entero."
)


def valid_config():
    return {
        "enabled": True,
        "min_duration_s": 30,
        "max_duration_s": 45,
        "languages": ["es"],
        "require_human_approval": True,
        "disputed_phrases": ["13 años", "13 years",
                             "tardó 13 años",
                             "13 años en desarrollarse"],
        "script_link_words": ["es", "en", "la", "el", "los", "las",
                              "un", "una", "y", "o", "pero", "como",
                              "que", "de", "con", "por", "su", "se",
                              "lo", "al", "del", "a"],
        "allow_instagram_download": False,
        "state_file": "sabias-claims.json",
        "cooldown_days": 7,
        "primary_source_channels": ["rockstargames"],
    }


def valid_job(**over):
    job = {
        "fact_claim": "Ese clip viral que circula como GTA 6 es en "
                      "realidad GTA 5 en Fort Zancudo",
        "fact_game": "GTA V",
        "fact_evidence_url": "https://www.youtube.com/watch?v=NrNdw_Y6_bI",
        "inspiration_url": "https://www.instagram.com/reel/DgWlGk6Asyd/",
        "script_es": SCRIPT_A,
        "start_sec": 10,
        "duration_s": 40,
        "language": "es",
        "tenant": "sebastian",
    }
    job.update(over)
    return job


# --- Config fail-hard (§10) -------------------------------------------

def test_load_sabias_config_sin_seccion_falla_fuerte():
    with pytest.raises(ConfigError) as exc:
        load_sabias_config({})  # config completa sin sección sabias_que
    assert "sabias_que" in str(exc.value)


def test_load_sabias_config_falta_clave_la_nombra():
    cfg = valid_config()
    del cfg["cooldown_days"]
    with pytest.raises(ConfigError) as exc:
        load_sabias_config({"sabias_que": cfg})
    assert "cooldown_days" in str(exc.value)


def test_load_sabias_config_instagram_true_es_config_error():
    cfg = valid_config()
    cfg["allow_instagram_download"] = True
    with pytest.raises(ConfigError):
        load_sabias_config({"sabias_que": cfg})


def test_load_sabias_config_sin_aprobacion_humana_es_config_error():
    cfg = valid_config()
    cfg["require_human_approval"] = False
    with pytest.raises(ConfigError):
        load_sabias_config({"sabias_que": cfg})


def test_load_sabias_config_max_mayor_que_45_es_config_error():
    cfg = valid_config()
    cfg["max_duration_s"] = 60
    with pytest.raises(ConfigError):
        load_sabias_config({"sabias_que": cfg})


def test_load_sabias_config_valida_devuelve_valores():
    out = load_sabias_config({"sabias_que": valid_config()})
    assert out["min_duration_s"] == 30
    assert out["max_duration_s"] == 45
    assert out["require_human_approval"] is True
    assert out["allow_instagram_download"] is False


def test_load_sabias_config_desde_config_yaml_real():
    out = load_sabias_config()
    assert out["min_duration_s"] == SABIAS_MIN_DURATION_S
    assert out["max_duration_s"] == SABIAS_MAX_DURATION_S


# --- Construcción del trabajo: rechazo runtime, no ConfigError (§2) ---

def test_job_sin_evidencia_rechazo_runtime_no_config_error():
    job = valid_job(fact_evidence_url="")
    with pytest.raises(SabiasError) as exc:
        build_sabias_job(job, valid_config())
    assert not isinstance(exc.value, ConfigError)
    assert isinstance(exc.value, ValueError)


def test_job_juego_no_canonico_rechazo_runtime():
    with pytest.raises(SabiasError):
        build_sabias_job(valid_job(fact_game="gta5"), valid_config())


def test_job_duracion_25_rechazada():
    with pytest.raises(SabiasError):
        build_sabias_job(valid_job(duration_s=25), valid_config())


def test_job_duracion_50_rechazada():
    with pytest.raises(SabiasError):
        build_sabias_job(valid_job(duration_s=50), valid_config())


def test_job_idioma_en_fuera_de_alcance_v1():
    with pytest.raises(SabiasError):
        build_sabias_job(valid_job(language="en"), valid_config())


def test_job_guion_corto_rechazado():
    with pytest.raises(SabiasError):
        build_sabias_job(valid_job(script_es="¿Sabías que esto es GTA?"),
                         valid_config())


def test_job_valido_se_construye():
    job = build_sabias_job(valid_job(), valid_config())
    assert job["fact_game"] == "GTA V"
    assert job["duration_s"] == 40
    assert job["payoff_s"] == sabias_payoff_s(40) == 30


# --- Fact-gate (§5b) ---------------------------------------------------

def test_validate_fact_trabajo_valido_pasa():
    ok, reason = validate_fact(valid_job(), valid_config())
    assert ok is True
    assert reason is None


def test_validate_fact_guion_con_13_anos_disputed():
    job = valid_job(script_es=SCRIPT_B_DISPUTED,
                    fact_claim="En GTA 6 un perro se queda junto a su "
                               "dueño muerto y aúlla",
                    fact_game="GTA 6", asserts_feature=True)
    ok, reason = validate_fact(job, valid_config())
    assert ok is False
    assert reason == "disputed_claim"


def test_validate_fact_piloto_b_sin_fuente_primaria_retenido():
    job = valid_job(
        fact_claim="En GTA 6 un perro se queda junto a su dueño muerto",
        fact_game="GTA 6",
        script_es="¿Sabías que en GTA 6 un perro se queda junto a su "
                  "dueño muerto y aúlla de tristeza en el parque? "
                  "El animal no se mueve de su lado y lo espera "
                  "siempre, como si supiera que su dueño no va a "
                  "despertar nunca más en la vida real del juego.",
        asserts_feature=True)
    ok, reason = validate_fact(job, valid_config())
    assert ok is False
    assert reason == "fact_unverified"


def test_validate_fact_evidencia_instagram_no_es_evidencia():
    job = valid_job(
        fact_evidence_url="https://www.instagram.com/reel/DgWlGk6Asyd/")
    ok, reason = validate_fact(job, valid_config())
    assert ok is False
    assert reason == "fact_unverified"


def test_validate_fact_canal_no_permitido():
    job = valid_job()
    ok, reason = validate_fact(job, valid_config(),
                               channel="canal_aleatorio_xyz")
    assert ok is False
    assert reason == "broll_not_allowed"


def test_validate_fact_canal_rockstar_si_es_fuente_primaria():
    job = valid_job(
        fact_claim="En GTA 6 un perro se queda junto a su dueño muerto",
        fact_game="GTA 6",
        script_es="¿Sabías que en GTA 6 un perro se queda junto a su "
                  "dueño muerto y aúlla de tristeza en el parque? "
                  "El animal no se mueve de su lado y lo espera "
                  "siempre, como si supiera que su dueño no va a "
                  "despertar nunca más en la vida real del juego.",
        asserts_feature=True)
    ok, reason = validate_fact(job, valid_config(),
                               channel="rockstargames")
    assert ok is True
    assert reason is None


def test_validate_fact_guion_nombra_otro_juego_falla():
    job = valid_job(script_es=SCRIPT_A.replace("GTA 5", "Fortnite"))
    ok, reason = validate_fact(job, valid_config())
    assert ok is False
    assert reason == "script_adds_claim"


# --- Dedup global (§3) -------------------------------------------------

def test_normalize_claim_iguala_mayusculas_y_puntuacion():
    assert normalize_claim("Ese Clip Viral, ¡GTA 6!") == \
        normalize_claim("ese clip viral gta 6")


def test_claim_fact_primera_vez_pasa_segunda_bloquea(tmp_path):
    path = str(tmp_path / "sabias-claims.json")
    claims = load_claims(path)
    now = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    assert claim_fact(claims, normalize_claim("Un dato GTA"),
                      "sebastian", 7, now) is True
    save_claims(path, claims)
    claims2 = load_claims(path)
    assert claim_fact(claims2, normalize_claim("Un dato GTA"),
                      "sebastian", 7, now) is False


def test_claim_fact_otro_tenant_tampoco_puede_reclamarlo(tmp_path):
    path = str(tmp_path / "sabias-claims.json")
    claims = load_claims(path)
    now = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    assert claim_fact(claims, normalize_claim("Un dato GTA"),
                      "sebastian", 7, now) is True
    assert claim_fact(claims, normalize_claim("Un dato GTA"),
                      "kaez", 7, now) is False


def test_claim_fact_despues_del_cooldown_si_puede(tmp_path):
    path = str(tmp_path / "sabias-claims.json")
    claims = load_claims(path)
    now = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    assert claim_fact(claims, normalize_claim("Un dato GTA"),
                      "sebastian", 7, now) is True
    later = now + timedelta(days=8)
    assert claim_fact(claims, normalize_claim("Un dato GTA"),
                      "sebastian", 7, later) is True


# --- Guion -> transcript (§4) ------------------------------------------

def test_script_word_count_piloto_a_entre_60_y_90():
    assert 60 <= script_word_count(SCRIPT_A) <= 90


def test_script_to_transcript_empieza_a_los_3_5_s():
    d = script_to_transcript_dict(SCRIPT_A, 40)
    segs = d["segments"]
    assert segs
    assert segs[0]["start"] == 3.5
    assert segs[-1]["end"] <= 40
    assert all(s["start"] < s["end"] for s in segs)
    # Ningún segmento cae en la ventana del banner (0,5-3,5 s).
    assert all(s["start"] >= 3.5 for s in segs)


def test_script_to_transcript_conserva_todas_las_palabras():
    d = script_to_transcript_dict(SCRIPT_A, 40)
    text = " ".join(s["text"] for s in d["segments"])
    assert len(text.split()) == script_word_count(SCRIPT_A)


# --- Ficha de dato (§5a) ------------------------------------------------

def test_build_fact_moment_card():
    card = build_fact_moment_card(valid_job())
    assert card["game"] == "GTA V"
    assert card["game_label"] == "GTA V"
    assert card["payoff_ts_clip"] == 30
    assert card["clip_duration_s"] == 40
    assert card["transcript_text"] is None
    assert card["transcript_source"] == "script"
    assert card["visible"] == "gameplay"
    assert "https://www.youtube.com/watch?v=NrNdw_Y6_bI" in \
        card["evidence"]


# --- Título fact-check (§5a, exención de negación) ----------------------

def test_titulo_fact_check_con_negacion_exacta_pasa():
    from clipagent.metadata import check_title_detail

    card = build_fact_moment_card(valid_job())
    detail = check_title_detail("Esto no es GTA 6, es GTA V", card)
    assert detail["ok"] is True, detail["reasons"]


def test_titulo_que_afirma_gta6_con_ficha_gta5_falla():
    from clipagent.metadata import check_title_detail

    card = build_fact_moment_card(valid_job())
    detail = check_title_detail("Esto es GTA 6", card)
    assert detail["ok"] is False


def test_titulo_sin_negacion_que_nombra_gta6_falla():
    from clipagent.metadata import check_title_detail

    card = build_fact_moment_card(valid_job())
    detail = check_title_detail("GTA 6 en Fort Zancudo", card)
    assert detail["ok"] is False


# --- Juego desde la evidencia (youtube_game_from_evidence) --------------

def test_youtube_game_from_evidence_gta5():
    from clipagent.youtube import youtube_game_from_evidence

    assert youtube_game_from_evidence(
        {"title": "GTA 5 Fort Zancudo infiltration"}) == "GTA V"


def test_youtube_game_from_evidence_gta6():
    from clipagent.youtube import youtube_game_from_evidence

    assert youtube_game_from_evidence(
        {"title": "GTA 6 gameplay leak"}) == "GTA 6"


def test_youtube_game_from_evidence_ambiguo_es_none():
    from clipagent.youtube import youtube_game_from_evidence

    assert youtube_game_from_evidence(
        {"title": "GTA 6 vs GTA 5 comparison"}) is None


def test_youtube_game_from_evidence_sin_mencion_es_none():
    from clipagent.youtube import youtube_game_from_evidence

    assert youtube_game_from_evidence({"title": "Gameplay épico"}) is None


# --- SEO con keyword del juego real (§5c, §6) ---------------------------

def test_seo_keyword_es_el_juego_real_no_el_default():
    from clipagent.sabias_que import seo_keyword_for_game

    assert seo_keyword_for_game("GTA V") == "GTA V"
    assert seo_keyword_for_game("GTA 6") == "GTA 6"


def test_score_sabias_seo_pasa_keyword_del_juego(monkeypatch):
    import clipagent.sabias_que as sq

    seen = {}

    def fake_score(pkg):
        seen.update(pkg)
        return {"youtube_shorts": {"score": 85}, "tiktok": {"score": 84},
                "instagram_reels": {"score": 83}, "facebook_reels": {"score": 82}}

    monkeypatch.setattr(sq, "score_all_platforms", fake_score)
    out = sq.score_sabias_seo({"title": "x", "description": "y"}, "GTA V")
    assert seen["keyword"] == "GTA V"
    assert out["youtube_shorts"]["score"] == 85


def test_sabias_score_es_la_media_seo():
    assert sabias_score({"youtube_shorts": 90, "tiktok": 80,
                         "instagram_reels": 85,
                         "facebook_reels": 85}) == 85


# --- Render sin webcam (§4, §5c) -----------------------------------------

def test_sin_webcam_face_sentinel_share_is_none_no_cero():
    s = sin_webcam_face_sentinel()
    assert s["pasa"] is True
    assert s["method"] == "sin_webcam"
    assert s["share"] is None


def test_cut_clip_with_layout_acepta_banner_y_ass():
    import inspect

    from clipagent.render import cut_clip_with_layout

    params = inspect.signature(cut_clip_with_layout).parameters
    assert "banner_png" in params
    assert "ass_path" in params


def test_build_overlay_cmd_banner_y_ass():
    from clipagent.render import build_overlay_cmd

    cmd = build_overlay_cmd("/tmp/in.mp4", "/tmp/out.mp4",
                            banner_png="/tmp/banner.png",
                            ass_path="/tmp/subs.ass")
    text = " ".join(cmd)
    assert "overlay=103:811" in text
    assert "between(t,0.5,3.5)" in text
    assert "ass=" in text
    assert "/tmp/banner.png" in text


def test_build_overlay_cmd_sin_banner_ni_ass_es_none():
    from clipagent.render import build_overlay_cmd

    assert build_overlay_cmd("/tmp/in.mp4", "/tmp/out.mp4") is None


def test_render_sabias_usa_layout_game_y_plantilla_sin_webcam(monkeypatch):
    import clipagent.sabias_que as sq

    seen = {}

    def fake_cut(video_path, start_sec, duration, output_path, **kw):
        seen.update(kw)
        seen["layout_mode"] = kw.get("layout_mode")
        return {"segments": [{"layout": "game"}],
                "output": output_path}

    monkeypatch.setattr(sq, "cut_clip_with_layout", fake_cut)
    out = sq.render_sabias("/tmp/seg.mp4", "/tmp/out.mp4", 40,
                           banner_png="/tmp/b.png",
                           ass_path="/tmp/s.ass")
    assert seen["layout_mode"] == "game"
    assert seen["banner_png"] == "/tmp/b.png"
    assert seen["ass_path"] == "/tmp/s.ass"
    assert out["plantilla"] == "rubius_sin_webcam"


# --- Descarga: Instagram nunca se descarga (§9) -------------------------

def test_download_sabias_broll_nunca_toca_inspiration_url():
    from clipagent.sabias_que import download_sabias_broll

    calls = []

    def fake_download(url, start_s, end_s, out_path):
        calls.append(url)
        return out_path

    download_sabias_broll(valid_job(), fake_download, "/tmp/seg.mp4")
    assert calls == ["https://www.youtube.com/watch?v=NrNdw_Y6_bI"]
    assert not any("instagram.com" in c for c in calls)
    assert not any("x.com" in c or "twitter.com" in c for c in calls)


# --- Pipeline run_sabias_job: dry-run nunca encola ----------------------

def test_run_sabias_job_dry_run_no_encola(monkeypatch, tmp_path):
    import clipagent.sabias_que as sq

    calls = {"download": 0, "render": 0, "enqueue": 0}

    def fake_download(url, start_s, end_s, out_path):
        calls["download"] += 1
        return out_path

    def fake_render(*a, **k):
        calls["render"] += 1
        return {"output": "/tmp/out.mp4",
                "plantilla": "rubius_sin_webcam"}

    def fake_enqueue(payload):
        calls["enqueue"] += 1
        return {"id": 1}

    report = sq.run_sabias_job(
        valid_job(), valid_config(), dry_run=True,
        download_fn=fake_download, render_fn=fake_render,
        enqueue_fn=fake_enqueue, out_dir="/tmp/sabias-test",
        claims_path=str(tmp_path / "claims.json"))
    assert report["status"] in ("dry_run_ok", "retained")
    assert calls["enqueue"] == 0


def test_run_sabias_job_retenido_no_renderiza_ni_encola(tmp_path):
    import clipagent.sabias_que as sq

    calls = {"download": 0, "render": 0, "enqueue": 0}

    def fake_download(url, start_s, end_s, out_path):
        calls["download"] += 1
        return out_path

    def fake_render(*a, **k):
        calls["render"] += 1
        return {"output": "/tmp/out.mp4",
                "plantilla": "rubius_sin_webcam"}

    def fake_enqueue(payload):
        calls["enqueue"] += 1
        return {"id": 1}

    job = valid_job(script_es=SCRIPT_B_DISPUTED,
                    fact_claim="En GTA 6 un perro se queda junto a su "
                               "dueño muerto y aúlla",
                    fact_game="GTA 6", asserts_feature=True)
    report = sq.run_sabias_job(
        job, valid_config(), dry_run=False,
        download_fn=fake_download, render_fn=fake_render,
        enqueue_fn=fake_enqueue, out_dir="/tmp/sabias-test",
        claims_path=str(tmp_path / "claims.json"))
    assert report["status"] == "retained"
    assert report["retention_reason"] == "disputed_claim"
    assert calls == {"download": 0, "render": 0, "enqueue": 0}


def test_run_sabias_job_encola_con_job_type_y_sin_auto_publicar(tmp_path):
    import clipagent.sabias_que as sq

    payloads = []

    def fake_download(url, start_s, end_s, out_path):
        return out_path

    def fake_render(*a, **k):
        return {"output": "/tmp/out.mp4",
                "plantilla": "rubius_sin_webcam"}

    def fake_enqueue(payload):
        payloads.append(payload)
        return {"id": 7}

    report = sq.run_sabias_job(
        valid_job(), valid_config(), dry_run=False,
        download_fn=fake_download, render_fn=fake_render,
        enqueue_fn=fake_enqueue, out_dir="/tmp/sabias-test",
        claims_path=str(tmp_path / "claims.json"))
    assert report["status"] == "enqueued"
    assert len(payloads) == 1
    p = payloads[0]
    # Los campos del dato viajan dentro de `viral` (parseViralInput
    # solo deja sobrevivir esos; cualquier otro campo lo descartaría
    # en silencio).
    assert p["viral"]["job_type"] == "sabias_que"
    assert p["viral"]["fact_game"] == "GTA V"
    assert p["viral"]["subtitles_source"] == "script"
    assert p["viral"]["plantilla"] == "rubius_sin_webcam"
    assert p["publish_blocked"] == 1
    assert p["subtitles_complete"] == 0


def test_banner_title_para_claim():
    title = build_banner_title("Ese clip viral que circula como GTA 6 "
                               "es en realidad GTA 5 en Fort Zancudo")
    assert title.startswith("¿SABÍAS QUE...?")
    assert len(title) <= 90


def test_build_sabias_title_fact_check_negacion():
    assert build_sabias_title(valid_job()) == "Esto no es GTA 6, es GTA V"


def test_build_sabias_title_sin_fact_check_recorta_y_canoniza():
    job = valid_job(fact_claim="En GTA 5 los perros ladran a los "
                               "coches de policía en la calle")
    title = build_sabias_title(job)
    assert "GTA V" in title
    assert len(title) <= 55


def test_seo_keyword_gta5_es_alias_de_gta_v():
    from clipagent.seo_score import title_component

    value, _notes = title_component("No es GTA 6, es GTA 5",
                                    keyword="GTA V")
    # Keyword (alias "GTA 5") en los primeros 40 car.: +40.
    assert value >= 70


def test_seo_piloto_a_pasa_la_puerta_80():
    from clipagent.sabias_que import _seo_package, score_sabias_seo, sabias_score

    job = build_sabias_job(valid_job(), valid_config())
    pkg = _seo_package(job, build_sabias_title(job))
    seo = score_sabias_seo(pkg, job["fact_game"])
    assert sabias_score(seo) >= 80, seo
