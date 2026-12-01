#!/usr/bin/env python3
"""Pruebas de la cola COMPARTIDA seba/kaez (regla 2026-11-30 13:57,
con la corrección 14:00: el reparto es ALEATORIO, no por orden fijo).

Sin red y sin panel: las capacidades son falsas en memoria.

- Sorteo: en muchas rondas el reparto se equilibra (~50/50) y
  ningún tenant queda sistemáticamente primero.
- El sorteo por momento es el mismo en las dos corridas (misma
  clave + mismo día = mismo dueño): las dos cuentas no pueden
  salir ganadoras del mismo sorteo.
- Un momento no se publica en los dos tenants (ya en la cola del
  otro -> del_otro; ya en la mía -> ya_en_cola).
- El tenant sin cupo no toma momentos; si solo uno tiene cupo,
  lo toma él; si ninguno, nadie lo toma.
- Fallo por token: el momento no se borra, se queda con el mismo
  tenant para reintento; al tercer fallo pasa al otro.
- Publicado: se borra de la cola compartida.
"""

import random

from clipagent.shared_pool import (
    MAX_TOKEN_FAILURES,
    TENANTS,
    SharedPool,
    TenantCapacity,
    decide_moment,
    draw_owner,
    key_str,
    moment_key_for_clip,
    sabias_que_key,
    weighted_order,
)


def _cap(clips_remaining=None, sabias_remaining=None):
    counters = {
        "totals": {
            "clips": {"remaining_to_cap_efectivo": clips_remaining},
            "sabias_que": {"remaining_to_cap_efectivo": sabias_remaining},
        },
        "channels": [],
    }
    if clips_remaining is None:
        counters["totals"]["clips"] = {}
    if sabias_remaining is None:
        counters["totals"]["sabias_que"] = {}
    return TenantCapacity(counters)


def _key(i):
    return moment_key_for_clip(
        "rubius", 123, None, 100 + i * 60, 140 + i * 60, "es"
    )


def test_sorteo_se_equilibra_en_muchas_rondas():
    rng = random.Random(20261130)
    counts = {t: 0 for t in TENANTS}
    for _ in range(1000):
        counts[draw_owner("momento", TENANTS, rng=rng)] += 1
    for tenant in TENANTS:
        assert 400 <= counts[tenant] <= 600, counts


def test_sorteo_ningun_tenant_siempre_primero():
    # 200 sorteos independientes (una semilla distinta por sorteo):
    # el primero no es siempre el mismo tenant.
    firsts = {t: 0 for t in TENANTS}
    for i in range(200):
        firsts[draw_owner(f"momento-{i}", TENANTS, day="2026-11-30")] += 1
    for tenant in TENANTS:
        assert 60 <= firsts[tenant] <= 140, firsts


def test_sorteo_mismo_momento_mismo_dueno_en_las_dos_corridas():
    key = _key(1)
    assert draw_owner(key, TENANTS, day="2026-11-30") == draw_owner(
        key, TENANTS, day="2026-11-30"
    )
    # Y el sorteo con RNG con semilla es reproducible.
    assert draw_owner(key, TENANTS, rng=random.Random(7)) == draw_owner(
        key, TENANTS, rng=random.Random(7)
    )


def test_sorteo_solo_entre_los_con_cupo():
    assert draw_owner("m", ("kaez",)) == "kaez"
    assert draw_owner("m", ()) is None


def test_momento_no_se_publica_en_los_dos_tenants():
    key = _key(2)
    mine = _cap(clips_remaining=3)
    other = _cap(clips_remaining=3)
    d, _ = decide_moment(
        key,
        "clips",
        "sebastian",
        mine,
        other_capacity=other,
        in_other_queue=True,
    )
    assert d == "del_otro"
    d, _ = decide_moment(
        key, "clips", "sebastian", mine, other_capacity=other, in_my_queue=True
    )
    assert d == "ya_en_cola"


def test_tenant_sin_cupo_no_toma_momentos():
    key = _key(3)
    mine = _cap(clips_remaining=0)
    other = _cap(clips_remaining=3)
    d, why = decide_moment(
        key, "clips", "sebastian", mine, other_capacity=other
    )
    assert d == "del_otro", why
    # Si ninguno tiene cupo, nadie lo toma: queda para mañana.
    d, _ = decide_moment(
        key, "clips", "sebastian", mine, other_capacity=_cap(clips_remaining=0)
    )
    assert d == "sin_cupo"
    # Si solo yo tengo cupo, el sorteo es entre uno y lo tomo yo.
    d, _ = decide_moment(
        key,
        "clips",
        "sebastian",
        _cap(clips_remaining=2),
        other_capacity=_cap(clips_remaining=0),
    )
    assert d == "mio"


def test_decide_usa_el_sorteo_no_un_orden_fijo():
    # Con cupo en los dos y RNG con semilla, el reparto en 200
    # momentos distintos no es todo para uno ni alternado exacto
    # uno y uno (eso sería orden fijo, no sorteo).
    rng = random.Random(99)
    mine = _cap(clips_remaining=5)
    other = _cap(clips_remaining=5)
    owners = []
    for i in range(200):
        d, _ = decide_moment(
            _key(100 + i),
            "clips",
            "sebastian",
            mine,
            other_capacity=other,
            rng=rng,
        )
        owners.append(d)
    assert owners.count("mio") > 50
    assert owners.count("del_otro") > 50
    assert owners != ["mio", "del_otro"] * 100


def test_fallo_por_token_no_borra_y_pasa_al_tercer_fallo(tmp_path):
    pool = SharedPool(state_path=str(tmp_path / "pool.json"))
    key = _key(4)
    ok, _ = pool.claim(key, "clips", "sebastian")
    assert ok
    for _ in range(MAX_TOKEN_FAILURES - 1):
        stays, _ = pool.mark_token_failed(key)
        assert stays is True
        assert pool.assigned_tenant(key) == "sebastian"
    stays, why = pool.mark_token_failed(key)
    assert stays is False
    assert pool.assigned_tenant(key) == "kaez", why


def test_publicado_se_borra_de_la_cola(tmp_path):
    pool = SharedPool(state_path=str(tmp_path / "pool.json"))
    key = _key(5)
    pool.claim(key, "clips", "kaez")
    assert pool.mark_published(key) is True
    assert pool.assigned_tenant(key) is None
    assert key_str(key) not in pool.pending()


def test_claim_conflicto_entre_tenants(tmp_path):
    pool = SharedPool(state_path=str(tmp_path / "pool.json"))
    key = _key(6)
    assert pool.claim(key, "clips", "sebastian")[0] is True
    ok, why = pool.claim(key, "clips", "kaez")
    assert ok is False and "sebastian" in why


def test_sabias_que_clave_por_fuente_e_idioma():
    assert sabias_que_key(
        "https://www.instagram.com/reel/ABC/?x=1", "es"
    ) == sabias_que_key("https://www.instagram.com/reel/ABC/", "es")
    assert sabias_que_key(
        "https://instagram.com/reel/ABC", "es"
    ) != sabias_que_key("https://instagram.com/reel/ABC", "en")


def test_capacidad_desconocida_no_bloquea():
    cap = TenantCapacity(None)
    assert cap.has_capacity("clips") is True


def _cand(name, score):
    return {"key": name, "score": score}


def test_orden_ponderado_los_de_mas_puntaje_salen_antes():
    # 90 vs 10: el de 90 sale antes ~90% de las veces (A-ES:
    # P(90 antes que 10) = 90/(90+10)). No es orden fijo: el de
    # 10 también sale primero alguna vez.
    firsts = {"alto": 0, "bajo": 0}
    for i in range(500):
        order = weighted_order(
            [_cand("alto", 90), _cand("bajo", 10)],
            score_fn=lambda c: c["score"],
            rng=random.Random(i),
        )
        firsts[order[0]["key"]] += 1
    assert 400 <= firsts["alto"] <= 480, firsts
    assert firsts["bajo"] >= 10, firsts


def test_orden_ponderado_es_permutacion():
    cands = [_cand(f"m{i}", score) for i, score in enumerate([95, 70, 50, 30, 10])]
    order = weighted_order(cands, score_fn=lambda c: c["score"], rng=random.Random(3))
    assert sorted(c["key"] for c in order) == sorted(c["key"] for c in cands)
    assert len(order) == len(cands)
    assert len({c["key"] for c in order}) == len(cands)


def test_orden_ponderado_no_muta_la_entrada():
    cands = [_cand("a", 90), _cand("b", 10), _cand("c", 50)]
    before = list(cands)
    weighted_order(cands, score_fn=lambda c: c["score"], rng=random.Random(1))
    assert cands == before


def test_orden_ponderado_con_puntajes_iguales_es_uniforme():
    # Sin diferencia de puntaje el orden es uniforme: en 200
    # sorteos aparecen los dos órdenes, ninguno fijo.
    orders = set()
    for i in range(200):
        order = weighted_order(
            [_cand("a", 50), _cand("b", 50)],
            score_fn=lambda c: c["score"],
            rng=random.Random(i),
        )
        orders.add(tuple(c["key"] for c in order))
    assert orders == {("a", "b"), ("b", "a")}


def test_orden_ponderado_determinista_con_semilla_y_clave():
    cands = [_cand(f"m{i}", s) for i, s in enumerate([95, 70, 50, 30, 10])]
    a = weighted_order(cands, score_fn=lambda c: c["score"], seed=42)
    b = weighted_order(cands, score_fn=lambda c: c["score"], seed=42)
    assert [c["key"] for c in a] == [c["key"] for c in b]
    # Misma clave + mismo día = mismo orden en las dos corridas.
    c = weighted_order(cands, score_fn=lambda c: c["score"],
                       seed_key="vod:123", day="2026-11-30")
    d = weighted_order(cands, score_fn=lambda c: c["score"],
                       seed_key="vod:123", day="2026-11-30")
    assert [c2["key"] for c2 in c] == [c2["key"] for c2 in d]
    # Semillas distintas varían el orden (al menos 2 órdenes
    # distintos en 20 semillas: no es un orden fijo disfrazado).
    seen = {
        tuple(c2["key"] for c2 in weighted_order(
            cands, score_fn=lambda c: c["score"], seed=s))
        for s in range(20)
    }
    assert len(seen) >= 2


def test_orden_ponderado_puntaje_cero_o_sin_puntaje_no_rompe():
    cands = [_cand("a", 0), _cand("b", None), _cand("c", -5), _cand("d", 80)]
    order = weighted_order(cands, score_fn=lambda c: c["score"],
                           rng=random.Random(5))
    assert sorted(c["key"] for c in order) == ["a", "b", "c", "d"]
    # El de 80 sale antes que los de peso piso en la mayoría de
    # los sorteos, pero los de 0 siguen pudiendo salir.
    firsts = {"d": 0, "otros": 0}
    for i in range(200):
        order = weighted_order(cands, score_fn=lambda c: c["score"],
                               rng=random.Random(1000 + i))
        firsts["d" if order[0]["key"] == "d" else "otros"] += 1
    assert firsts["d"] > 100, firsts


def test_orden_ponderado_vacio_y_uno():
    assert weighted_order([], score_fn=lambda c: c["score"]) == []
    solo = [_cand("a", 90)]
    assert weighted_order(solo, score_fn=lambda c: c["score"]) == solo
