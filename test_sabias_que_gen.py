from clipagent.sabias_que_gen import (FACT_BANK, VOICES, needed_counts,
                                      needed_languages, pick_topic,
                                      run_piggyback)


def health(lang="en", projected=0, publishable=0, scheduled=0, bloqueo=None):
    return {"channels": [{"language": lang, "bloqueo": bloqueo,
            "queues": {"clips": {"publishable_queue": 6, "scheduled_jobs": 0},
                       "sabias_que": {"projected": projected, "floor": 3,
                       "publishable_queue": publishable,
                       "scheduled_jobs": scheduled}}}]}


def test_en_bajo_piso_sin_material_necesita_generacion():
    assert needed_languages(health()) == ["en"]


def test_con_colchon_completo_no_genera():
    # Colchón 2 días × 3 = 6 de inventario futuro: nada que generar.
    assert needed_languages(health(publishable=6)) == []
    assert needed_languages(health(scheduled=3, publishable=3)) == []
    # Solo el piso de hoy (3) ya NO basta: falta colchón.
    assert needed_languages(health(publishable=3)) == ["en"]


def test_bloqueado_no_genera():
    assert needed_languages(health(bloqueo="credencial caída")) == []


def test_borrador_en_se_elige_primero():
    draft = {"id": 7, "idioma": "en", "estado": "borrador", "tema": "X",
             "fuente_url": "https://youtube.com/watch?v=abc",
             "guion": " ".join(["word"] * 70)}
    topic = pick_topic("en", [], [draft])
    assert topic["draft_id"] == 7


def test_banco_completo_con_fuente_y_guion_es_en():
    # Banco con fuente real: 8 GTA VI ES+EN y 4 Fortnite
    # Infinite por idioma (2026-12-07). Dos temas Fortnite por
    # idioma comparten fuente pero usan segmentos distintos.
    assert len(FACT_BANK) == 12
    assert len({f["tema"] for f in FACT_BANK}) == 12
    assert len({f["fuente_url"] for f in FACT_BANK}) == 10
    for fact in FACT_BANK[:8]:
        assert fact["fuente_url"].startswith("https://")
        assert fact["script"]["es"].strip()
        assert fact["script"]["en"].strip()
        assert fact["seo_title"]["es"].strip()
        assert fact["seo_title"]["en"].strip()
    for fact in FACT_BANK[8:]:
        assert fact["fuente_url"].startswith("https://")
        assert len(fact["script"]) == 1
        lang = next(iter(fact["script"]))
        assert fact["script"][lang].strip()
        assert fact["seo_title"][lang].strip()
    assert pick_topic("en", [], []) is not None
    assert pick_topic("es", [], []) is not None
    assert VOICES["es"] and VOICES["en"]


def test_sin_tema_honesto_no_inventa():
    # Todos los temas/fuentes usados: no inventa otro.
    temas = [f["tema"] for f in FACT_BANK]
    fuentes = [f["fuente_url"] for f in FACT_BANK]
    assert pick_topic("en", temas, [], fuentes) is None
    # Repetir fuente tampoco vale aunque el tema sea nuevo.
    assert pick_topic("es", [], [], fuentes) is None


def test_needed_counts_cubre_el_colchon_con_tope():
    # Objetivo 6 (3/día × 2 días), tope 6 por corrida.
    assert needed_counts(health()) == {"en": 6}
    assert needed_counts(health(publishable=2)) == {"en": 4}
    assert needed_counts(health(publishable=3, scheduled=3)) == {}
    # Publicados de hoy no son inventario futuro.
    assert needed_counts(health(projected=3)) == {"en": 6}
    # Varios canales mismo idioma: máximo, no suma (mismo vídeo).
    h = health(publishable=2)
    h["channels"].append(dict(h["channels"][0]))
    assert needed_counts(h) == {"en": 4}


def test_buffer_deficits_por_formato_e_idioma():
    from clipagent.sabias_que_gen import buffer_deficits
    h = health(publishable=1, scheduled=1)
    h["channels"][0]["queues"]["clips"] = {"publishable_queue": 4,
                                           "scheduled_jobs": 0}
    assert buffer_deficits(h) == {"en:clips": 2, "en:sabias_que": 4}


def test_sin_fish_key_usa_voz_alternativa(monkeypatch):
    import clipagent.sabias_que_gen as gen
    monkeypatch.delenv("FISH_API_KEY", raising=False)
    called = {}
    monkeypatch.setattr(gen, "_edge_tts",
                        lambda t, lang, out: called.update(lang=lang))
    gen._fish_tts("hola", "es", "/tmp/x.mp3")
    assert called == {"lang": "es"}
    assert gen.EDGE_VOICES["es"] and gen.EDGE_VOICES["en"]


def test_piggyback_sin_necesidad_no_toca_nada():
    class Bridge:
        def publish_health(self):
            return health(publishable=6)
    out = run_piggyback(Bridge(), other_bridge=None)
    assert out["needed"] == [] and out["funnel"]["deficits"]["en:sabias_que"] == 0


def test_banco_agotado_es_sigue_con_temas_nuevos():
    # Regresión 2026-12-06/07: usados temas GTA, la cola no queda
    # en cero y el balance mete Fortnite en la misma cuota.
    usados_es = [f["tema"] for f in FACT_BANK[:5]]
    fuentes_es = [f["fuente_url"] for f in FACT_BANK[:5]]
    assert pick_topic("es", usados_es, [], fuentes_es)["tema"] == "Fortnite Infinite Runs Barrier Bay ES"
    usados_en = [f["tema"] for f in FACT_BANK[:3]]
    fuentes_en = [f["fuente_url"] for f in FACT_BANK[:3]]
    assert pick_topic("en", usados_en, [], fuentes_en)["tema"] == "Fortnite Infinite Runs Barrier Bay EN"
    # Mismo gameplay Fortnite, otro segmento: no repite footage.
    runs_es = FACT_BANK[8]
    topic = pick_topic(
        "es", usados_es + [runs_es["tema"]], [],
        fuentes_es + [f"{runs_es['fuente_url']}#{runs_es['start_sec']}"])
    assert topic["tema"] == "Fortnite Infinite primera persona Cero Construcción"


def test_generate_one_registra_seo_completo(monkeypatch, tmp_path):
    import clipagent.sabias_que_gen as gen
    monkeypatch.setattr(gen.subprocess, "run",
                        lambda *a, **k: None)
    monkeypatch.setattr(gen, "_fish_tts", lambda *a: None)
    seen = {}
    class Bridge:
        def create_sabias_que(self, payload):
            seen.update(payload)
            return {"id": 9}
        def upload_sabias_que_video(self, i, out): seen["upload"] = i
        def approve_sabias_que(self, i): seen["approve"] = seen.get("approve", 0) + 1
    topic = FACT_BANK[5]
    assert gen.generate_one(Bridge(), "es", topic, str(tmp_path)) == 9
    assert seen["seo_description"] == topic["script"]["es"]
    assert "#GTA6" in seen["seo_tags"]
    assert seen["approve"] == 2


def test_borrador_sin_guion_se_convierte_atribuido():
    # Regresión 2026-12-07: borradores del descubridor nacen con
    # guion="" y nunca alimentaban producción (banco agotado -> 0).
    draft = {"id": 9, "idioma": "es", "estado": "borrador",
             "tema": "GTA 6 glitch de dinero en Vice City",
             "fuente_url": "https://www.youtube.com/watch?v=xyz",
             "fuente_autor": "CanalX", "guion": "",
             "verificacion": "Muestra el truco paso a paso"}
    topic = pick_topic("es", [], [draft])
    assert topic is not None and topic["draft_id"] == 9
    assert "CanalX" in topic["script"]["es"]
    assert "no verificado por nosotros" in topic["script"]["es"]


def test_borrador_trailer_o_sin_gta_no_se_usa():
    for tema in ("GTA 6 official trailer reaction", "Minecraft glitch"):
        draft = {"id": 10, "idioma": "es", "estado": "borrador",
                 "tema": tema, "fuente_url": "https://x.test/v",
                 "guion": ""}
        # Sin banco disponible tampoco inventa desde ese borrador.
        temas = [f["tema"] for f in FACT_BANK]
        fuentes = [f["fuente_url"] for f in FACT_BANK]
        assert pick_topic("es", temas, [draft], fuentes) is None


def test_piggyback_dedup_cruzada_excluye_temas_del_otro_tenant(monkeypatch):
    # Fase 1: un tema ya usado por kaez no se genera para seba.
    import clipagent.sabias_que_gen as gen
    made = []
    monkeypatch.setattr(gen, "generate_one",
                        lambda b, lang, topic, td: made.append(topic["tema"]) or 1)
    class Bridge:
        def publish_health(self):
            return health(lang="es", publishable=5)  # falta 1
        def list_sabias_que(self):
            return []
    class Other:
        def list_sabias_que(self):
            return [{"tema": f["tema"], "idioma": "es",
                     "fuente_url": f["fuente_url"], "estado": "listo"}
                    for f in FACT_BANK if f["script"].get("es")]
    out = run_piggyback(Bridge(), other_bridge=Other())
    assert made == []  # todo el banco ES ya lo tiene el otro tenant
    assert out["funnel"]["dedup_cruzada_verificado"] is True
    assert out["funnel"]["sin_tema"] == 1
