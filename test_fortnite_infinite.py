import unittest
from clipagent.category import supported_game, is_supported_game
from clipagent.metadata import game_hashtags_tags
from clipagent.sabias_que_gen import draft_script

class TestFortniteInfinite(unittest.TestCase):
    def test_supported_games(self):
        self.assertEqual(supported_game("Grand Theft Auto VI"), "GTA VI")
        self.assertEqual(supported_game("Fortnite"), "Fortnite Infinite")
        self.assertEqual(supported_game("Fortnite Infinite"), "Fortnite Infinite")
        self.assertFalse(is_supported_game("Valorant"))
        self.assertFalse(is_supported_game("GTA V"))
    def test_gta_vi_hashtags_canonicos(self):
        hashtags, tags = game_hashtags_tags("GTA VI")
        self.assertIn("#GTA6", hashtags)
        self.assertIn("GTA VI", tags)

    def test_fortnite_hashtags(self):
        tags, _ = game_hashtags_tags("Fortnite Infinite")
        self.assertIn("#FortniteInfinite", tags)
        self.assertNotIn("#GTA6", tags)
    def test_fortnite_draft_script(self):
        d = {"tema": "Fortnite Infinite secret in Barrier Bay", "fuente_autor": "player"}
        self.assertIn("Fortnite Infinite", draft_script(d, "en"))
        d2 = {"tema": "Secreto de Fortnite Infinite en Barrier Bay", "fuente_autor": "jugador"}
        self.assertIn("Fortnite Infinite", draft_script(d2, "es"))

if __name__ == "__main__":
    unittest.main()

class TestClipsGateDiagnostics(unittest.TestCase):
    def test_vod_precheck_accepts_fortnite(self):
        from clipagent.vod_fallback import vod_clearly_not_gta6
        self.assertIsNone(vod_clearly_not_gta6({"title":"Jugando ranked","category":"Fortnite"}))
        self.assertIsNone(vod_clearly_not_gta6({"title":"Fortnite Infinite first person","category":"Valorant"}))
        self.assertIsNotNone(vod_clearly_not_gta6({"title":"Ranked","category":"Valorant"}))
    def test_discard_reasons_include_package_cause(self):
        from clipagent.vod_fallback import clip_passes_gates
        clip={"duration":30,"viral_score":{"total":60},"seo_scores":{p:{"score":26} for p in ["youtube_shorts","tiktok","instagram_reels","facebook_reels"]},"moment_card":{"game":"Fortnite"},"viral":{"best_title":"","gemini_not_used_reason":"Gemini HTTP 429 quota","fallback_rejected_reason":"fallback sin evidencia suficiente"}}
        ok,reasons=clip_passes_gates(clip,"1","es")
        self.assertFalse(ok)
        self.assertTrue(any("429" in r for r in reasons))
        self.assertTrue(any("fallback sin evidencia" in r for r in reasons))

class TestFortniteBankAndBalance(unittest.TestCase):
    def test_bank_has_fortnite_es_en_real_sources(self):
        from clipagent.sabias_que_gen import FACT_BANK
        fort=[f for f in FACT_BANK if 'Fortnite Infinite' in f['tema']]
        self.assertGreaterEqual(len(fort),4)
        self.assertTrue(any((f['script'].get('es') or '') for f in fort))
        self.assertTrue(any((f['script'].get('en') or '') for f in fort))
        for f in fort:
            self.assertIn('youtube.com/watch?v=', f['fuente_url'])
    def test_pick_topic_balances_fortnite_into_same_quota(self):
        from clipagent.sabias_que_gen import pick_topic
        topic=pick_topic('es',['Granero rojo dinero infinito','Skunk Ape Bigfoot'],[],[])
        self.assertIn('Fortnite Infinite', topic['tema'])
    def test_streamers_yaml_fortnite_es_en(self):
        from clipagent.streamers import load_streamers
        rows=[r for r in load_streamers() if r.get('game')=='Fortnite Infinite' and r.get('enabled')]
        self.assertEqual(len(rows),10)
        self.assertEqual(sum(1 for r in rows if r['language']=='es'),5)
        self.assertEqual(sum(1 for r in rows if r['language']=='en'),5)
