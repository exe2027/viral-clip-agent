"""Regresiones auditoría 2026-12-04: bugs/cuellos como sistema."""
from clipagent import publish, revalidate_pending as rv
from clipagent.panel_settings import apply_panel_settings

def test_sin_dia_libre_con_regla_vigente():
    assert publish.REST_DAY_PER_WEEK == 0
    for d in range(1, 29):
        assert publish._is_rest_day("tiktok", f"2026-12-{d:02d}") is False

def test_revalidacion_espejo_del_gate():
    clip = {"status": "aprobado", "language": "en", "viral": {
        "seo_scores": {"youtube_shorts": 90, "tiktok": 90},
        "quality_gate": {"gate_version": 2,
                         "contenido_principal": "gameplay",
                         "gameplay_verificado": True,
                         "caption_verificado": False}}}
    assert rv._needs_work(clip) is True  # falso no es verificado
    clip["viral"]["quality_gate"]["caption_verificado"] = True
    assert rv._needs_work(clip) is False  # EN no exige SEO IG/FB

def test_puente_settings_alias_worker():
    cfg = apply_panel_settings({}, {
        "youtube_plan": 5, "youtube_max": 5, "tiktok_plan": 5,
        "tiktok_max": 5, "instagram_plan": 5, "instagram_max": 5,
        "spacing_hours": 2, "game": "GTA VI"})
    lim = cfg["_panel_limits_override"]
    assert lim["youtube_shorts"] == {"plan_per_day": 5, "max_per_day": 5}
    assert lim["tiktok"]["plan_per_day"] == 5
    assert lim["instagram_reels"]["max_per_day"] == 5
    assert lim["min_spacing_hours"] == 2
