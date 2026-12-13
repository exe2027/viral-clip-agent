"""Regresiones arreglos AVC 2026-12-13 (Python).

P0-1 piggyback live --cut + claim anti-duplicado matrix.
P0-2 shared_pool sin bridge otro verificable / déficit colchón.
P0-3 estampa de juego + borradores inútiles (lado cerebro).
P1-7 Fortnite live no se etiqueta GTA 6.
Sin red: bridges falsos y monkeypatch.
"""
import inspect
import unittest
from unittest import mock

from clipagent import cli, live_cutter, sabias_que_gen
from clipagent.shared_pool import TenantCapacity, decide_moment


def health(deficit_es_clips=0, deficit_en_clips=0,
           deficit_es_sq=0, deficit_en_sq=0):
    return {"buffer": {
        "es:clips": {"deficit": deficit_es_clips},
        "en:clips": {"deficit": deficit_en_clips},
        "es:sabias_que": {"deficit": deficit_es_sq},
        "en:sabias_que": {"deficit": deficit_en_sq},
    }, "channels": []}


class TestSharedPool(unittest.TestCase):
    def test_sin_bridge_otro_no_sortea_ni_descarta(self):
        # Antes: other None contaba como elegible y el sorteo
        # descartaba ~la mitad de los picos contra un fantasma.
        mine = TenantCapacity(health(deficit_es_clips=3))
        for other in (None, TenantCapacity(None), TenantCapacity({})):
            decision, motivo = decide_moment(
                "momento-1", "clips", "sebastian", mine,
                other_capacity=other, language="es")
            self.assertEqual(decision, "mio")
            self.assertIn("sin bridge", motivo)

    def test_capacidad_por_deficit_colchon_no_cupo_diario(self):
        # Cupo diario lleno (remaining 0) pero colchón vacío:
        # con payload publish-health manda el déficit.
        cap = TenantCapacity({
            "buffer": {"es:clips": {"deficit": 4}},
            "totals": {"clips": {"remaining_to_cap_efectivo": 0}},
            "channels": [],
        })
        self.assertTrue(cap.known)
        self.assertTrue(cap.has_capacity("clips", "es"))
        # Sin déficit no hay capacidad aunque sobre cupo diario.
        cap2 = TenantCapacity({
            "buffer": {"es:clips": {"deficit": 0}},
            "totals": {"clips": {"remaining_to_cap_efectivo": 6}},
            "channels": [],
        })
        self.assertFalse(cap2.has_capacity("clips", "es"))

    def test_idioma_manda_en_el_deficit(self):
        cap = TenantCapacity(health(deficit_es_clips=0,
                                    deficit_en_clips=5))
        self.assertFalse(cap.has_capacity("clips", "es"))
        self.assertTrue(cap.has_capacity("clips", "en"))

    def test_ambos_sin_deficit_sin_cupo_y_unico_con_deficit_toma(self):
        mine = TenantCapacity(health())
        other = TenantCapacity(health())
        decision, _ = decide_moment(
            "m", "clips", "sebastian", mine, other_capacity=other,
            language="es")
        self.assertEqual(decision, "sin_cupo")
        other2 = TenantCapacity(health(deficit_es_clips=2))
        decision, _ = decide_moment(
            "m", "clips", "sebastian", mine, other_capacity=other2,
            language="es")
        self.assertEqual(decision, "del_otro")

    def test_ya_en_cola_del_otro_manda_aunque_no_haya_bridge(self):
        mine = TenantCapacity(health(deficit_es_clips=3))
        decision, _ = decide_moment(
            "m", "clips", "sebastian", mine, other_capacity=None,
            in_other_queue=True, language="es")
        self.assertEqual(decision, "del_otro")


class FakeBridge:
    """Bridge con déficit sabías-que ES y claim configurable."""

    def __init__(self, claim=None, drafts=None):
        self._claim = claim
        self._drafts = drafts or []
        self.rejected = []
        self.released = []
        self.list_calls = 0

    def publish_health(self):
        return {"channels": [{
            "language": "es", "bloqueo": None,
            "queues": {
                "clips": {"publishable_queue": 6, "scheduled_jobs": 0},
                "sabias_que": {"publishable_queue": 0,
                               "scheduled_jobs": 0},
            },
        }]}

    def claim_sabias_generation(self):
        return self._claim

    def release_sabias_generation(self, claim_id):
        self.released.append(claim_id)
        return True

    def list_sabias_que(self):
        self.list_calls += 1
        return list(self._drafts)

    def reject_sabias_que(self, item_id):
        self.rejected.append(item_id)
        return True


class TestPiggybackClaim(unittest.TestCase):
    def test_claim_ocupado_no_genera(self):
        bridge = FakeBridge(claim={"claimed": False,
                                   "expires_at": 123})
        out = sabias_que_gen.run_piggyback(bridge=bridge,
                                           other_bridge=None)
        self.assertIn("ya en curso", out["skipped"])
        self.assertEqual(out["funnel"]["claim"], "ocupado")
        self.assertEqual(out["funnel"]["generados"], 0)
        # Ni siquiera lista borradores: el otro corredor genera.
        self.assertEqual(bridge.list_calls, 0)

    def test_borradores_inutiles_se_rechazan(self):
        drafts = [
            {"id": 1, "estado": "borrador",
             "tema": "GTA 6 official trailer reaction",
             "verificacion": "juego=GTA VI; desc"},
            {"id": 2, "estado": "borrador",
             "tema": "Truco de la isla nueva",
             "verificacion": "juego=Fortnite Infinite; desc"},
            {"id": 3, "estado": "borrador",
             "tema": "Algo sin juego atribuible",
             "verificacion": "desc suelta"},
        ]
        bridge = FakeBridge(
            claim={"claimed": True, "claim_id": "abc"}, drafts=drafts)
        with mock.patch.object(sabias_que_gen, "generate_one",
                               return_value=None):
            out = sabias_que_gen.run_piggyback(
                bridge=bridge, other_bridge=None)
        self.assertEqual(sorted(bridge.rejected), [1, 3])
        self.assertEqual(out["funnel"]["rechazados_inutiles"], 2)
        self.assertEqual(out["funnel"]["claim"], "tomado")
        # El claim se libera al terminar.
        self.assertEqual(bridge.released, ["abc"])


class TestEstampaJuego(unittest.TestCase):
    def test_estampa_manda_sobre_titulo_generico(self):
        d = {"tema": "El truco de la isla nueva",
             "verificacion": "juego=Fortnite Infinite; gameplay"}
        self.assertEqual(sabias_que_gen.draft_game(d),
                         "Fortnite Infinite")
        self.assertFalse(sabias_que_gen.is_useless_draft(d))
        script = sabias_que_gen.draft_script(d, "es")
        self.assertIsNotNone(script)

    def test_sin_estampa_ni_juego_en_tema_es_inutil(self):
        d = {"tema": "Algo curioso del mapa", "verificacion": "desc"}
        self.assertIsNone(sabias_que_gen.draft_game(d))
        self.assertTrue(sabias_que_gen.is_useless_draft(d))


class TestPiggybackLiveCut(unittest.TestCase):
    def test_cli_live_cut_invoca_piggyback(self):
        src = inspect.getsource(cli)
        self.assertIn("run_piggyback", src)
        # El piggyback va tras run_live_cut (no roba ventana viva).
        self.assertLess(src.index("run_live_cut("),
                        src.rindex("run_piggyback"))


class TestFortniteLive(unittest.TestCase):
    def test_paquete_definitivo_fortnite_no_gta(self):
        captured = {}

        def fake_package(**kwargs):
            captured.update(kwargs)
            return {"best_title": "Fortnite truco"}

        with mock.patch.object(live_cutter, "_call_package_clip",
                               side_effect=fake_package), \
                mock.patch.object(live_cutter, "_recent_titles",
                                  return_value=([], True)):
            pkg, _txt, _dedup = live_cutter._definitive_package(
                1, 100.0, 80, {}, None, "es", "streamer", 90.0,
                "Fortnite Infinite", True, None, None, {}, None,
                "vod1")
        self.assertEqual(captured["game"], "Fortnite Infinite")
        self.assertEqual(captured["moment_card"]["game"],
                         "Fortnite Infinite")
        self.assertNotIn("GTA", str(captured["game"]))

    def test_sin_literales_gta6_en_live_cutter(self):
        src = inspect.getsource(live_cutter)
        self.assertNotIn('"GTA 6"', src)
        self.assertNotIn("'GTA 6'", src)


if __name__ == "__main__":
    unittest.main()
