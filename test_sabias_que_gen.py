from clipagent.sabias_que_gen import needed_languages, pick_topic, run_piggyback


def health(lang="en", projected=0, publishable=0, scheduled=0, bloqueo=None):
    return {"channels": [{"language": lang, "bloqueo": bloqueo,
            "queues": {"sabias_que": {"projected": projected, "floor": 3,
                       "publishable_queue": publishable,
                       "scheduled_jobs": scheduled}}}]}


def test_en_bajo_piso_sin_material_necesita_generacion():
    assert needed_languages(health()) == ["en"]


def test_con_cola_o_programados_no_genera():
    assert needed_languages(health(publishable=2)) == []
    assert needed_languages(health(scheduled=3)) == []
    assert needed_languages(health(projected=3)) == []


def test_bloqueado_no_genera():
    assert needed_languages(health(bloqueo="credencial caída")) == []


def test_borrador_en_se_elige_primero():
    draft = {"id": 7, "idioma": "en", "estado": "borrador", "tema": "X",
             "fuente_url": "https://youtube.com/watch?v=abc",
             "guion": " ".join(["word"] * 70)}
    topic = pick_topic("en", [], [draft])
    assert topic["draft_id"] == 7


def test_sin_tema_honesto_no_inventa():
    # Banco sin fuente_url: sin B-roll real no se genera.
    assert pick_topic("en", [], []) is None


def test_piggyback_sin_necesidad_no_toca_nada():
    class Bridge:
        def publish_health(self):
            return health(projected=5)
    assert run_piggyback(Bridge()) == {"needed": []}
