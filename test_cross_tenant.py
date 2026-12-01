#!/usr/bin/env python3
"""Pruebas del dedup ENTRE tenants (regla 2026-11-30 13:19).

Los vídeos de kaez NUNCA son los mismos que los de seba. Sin
red y sin panel: los bridges son falsos en memoria.

- Clave: streamer normalizado, origen (twitch:<vod> / yt:<id> /
  fb:<id> / live:<stream>), ventana, idioma.
- Mismo momento: mismo streamer + mismo idioma + ventanas que
  se solapan (±5 s) + mismo origen cuando se conoce en los dos.
- ES y EN del mismo momento son vídeos distintos (no duplicado).
- Otro streamer, otro origen u otra ventana no son duplicado.
- "Sabías que": misma fuente_url + mismo idioma = duplicado.
- Fail-open: sin PANEL_OTHER_* configurado, la comprobación
  devuelve verificado=False y NO bloquea.
"""
import os

from clipagent.cross_tenant import (
    check_moment_other_tenant,
    check_sabias_que_other_tenant,
    clip_dict_to_key,
    find_cross_tenant_duplicate,
    find_sabias_que_duplicate,
    moment_key,
    moments_overlap,
    norm_source_url,
)


def _clip(streamer, source_id=None, source_key=None, start=0, end=0,
          language="es", clip_id=1):
    return {
        "id": clip_id, "streamer": streamer, "source_id": source_id,
        "source_key": source_key or "", "start_sec": start,
        "end_sec": end, "language": language,
    }


class FakeBridge:
    """Bridge falso: devuelve las colas que se le pasan."""

    def __init__(self, clips=None, published=None, sabias=None):
        self._clips = clips or []
        self._published = published or []
        self._sabias = sabias or []

    def list_clips(self):
        return list(self._clips)

    def list_published(self, limit=500):
        return list(self._published)

    def list_sabias_que(self):
        return list(self._sabias)


def test_moment_key_normaliza():
    assert moment_key("Rubius", 123, None, 100, 140, "es") == (
        "rubius", "twitch:123", 100, 140, "es")
    assert moment_key("@RUBIUS ", 0, "NrNdw_Y6_bI", 10, 50, "EN") == (
        "rubius", "yt:NrNdw_Y6_bI", 10, 50, "en")
    assert moment_key("rubius", 0, "fb:123", 10, 50, "es") == (
        "rubius", "fb:123", 10, 50, "es")
    assert moment_key("rubius", None, None, 10, 50, "es",
                       source="live:555") == (
        "rubius", "live:555", 10, 50, "es")
    assert moment_key("rubius", None, None, 10, 50, "xx") == (
        "rubius", "", 10, 50, "es")


def test_mismo_momento_ventana_exacta():
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("rubius", 123, None, 100, 140, "es")
    assert moments_overlap(a, b)


def test_mismo_momento_pico_desplazado_dentro_de_tolerancia():
    # El otro cerebro detectó el pico 3 s después: ventanas
    # solapadas, mismo momento.
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("rubius", 123, None, 103, 143, "es")
    assert moments_overlap(a, b)


def test_otro_momento_misma_ventana_no_solapada():
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("rubius", 123, None, 200, 240, "es")
    assert not moments_overlap(a, b)


def test_otro_streamer_no_es_duplicado():
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("illojuan", 123, None, 100, 140, "es")
    assert not moments_overlap(a, b)


def test_otro_origen_no_es_duplicado():
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("rubius", 999, None, 100, 140, "es")
    assert not moments_overlap(a, b)


def test_mismo_momento_en_otro_idioma_no_es_duplicado():
    # ES y EN del mismo momento son vídeos distintos (cada tenant
    # ya corta ES y EN del mismo momento para sus cuentas).
    a = moment_key("rubius", 123, None, 100, 140, "es")
    b = moment_key("rubius", 123, None, 100, 140, "en")
    assert not moments_overlap(a, b)


def test_find_duplicate_en_cola_y_publicados():
    key = moment_key("rubius", 123, None, 100, 140, "es")
    other = [
        _clip("illojuan", 123, None, 100, 140, "es", clip_id=10),
        _clip("rubius", 123, None, 105, 145, "es", clip_id=11),
    ]
    assert find_cross_tenant_duplicate(key, other)["id"] == 11
    assert find_cross_tenant_duplicate(
        moment_key("xokas", 123, None, 100, 140, "es"), other) is None


def test_clip_dict_to_key_usa_streamer_del_panel():
    clip = _clip("Rubius", 123, None, 100, 140, "ES", clip_id=7)
    assert clip_dict_to_key(clip) == (
        "rubius", "twitch:123", 100, 140, "es")


def test_sabias_que_misma_fuente_mismo_idioma():
    items = [
        {"id": 3, "tema": "El búnker", "idioma": "es",
         "fuente_url": "https://www.tiktok.com/@alexinformagta/video/1"},
        {"id": 4, "tema": "Other", "idioma": "en",
         "fuente_url": "https://www.tiktok.com/@alexinformagta/video/1"},
    ]
    dup = find_sabias_que_duplicate(
        "https://www.tiktok.com/@alexinformagta/video/1/?x=1",
        "es", items)
    assert dup is not None and dup["id"] == 3
    assert find_sabias_que_duplicate(
        "https://www.tiktok.com/@alexinformagta/video/1",
        "en", items)["id"] == 4
    assert find_sabias_que_duplicate(
        "https://www.tiktok.com/@otro/video/9", "es", items) is None
    assert norm_source_url("https://Example.com/A/?b=1#x") == \
        "https://example.com/a"


def test_fail_open_sin_otro_tenant_configurado():
    for var in ("PANEL_OTHER_BASE_URL", "PANEL_OTHER_TENANT",
                "PANEL_OTHER_USERNAME", "PANEL_OTHER_BRAIN_TOKEN"):
        os.environ.pop(var, None)
    dup, verified, motivo = check_moment_other_tenant(
        moment_key("rubius", 123, None, 100, 140, "es"))
    assert dup is None and verified is False and motivo
    dup, verified, motivo = check_sabias_que_other_tenant(
        "https://example.com/v", "es")
    assert dup is None and verified is False


def test_check_con_bridge_falso_encuentra_y_descarta():
    bridge = FakeBridge(
        clips=[_clip("rubius", 123, None, 102, 142, "es", clip_id=21)],
        published=[_clip("rubius", 123, None, 500, 540, "es",
                         clip_id=22)],
        sabias=[{"id": 5, "tema": "T", "idioma": "es",
                 "fuente_url": "https://example.com/v"}])
    dup, verified, motivo = check_moment_other_tenant(
        moment_key("rubius", 123, None, 100, 140, "es"),
        other_bridge=bridge)
    assert verified is True and dup is not None and dup["id"] == 21
    assert "otro tenant" in motivo
    dup, verified, _ = check_moment_other_tenant(
        moment_key("rubius", 123, None, 300, 340, "es"),
        other_bridge=bridge)
    assert verified is True and dup is None
    dup, verified, _ = check_sabias_que_other_tenant(
        "https://example.com/v", "es", other_bridge=bridge)
    assert verified is True and dup is not None and dup["id"] == 5
