#!/usr/bin/env python3
"""Tests de la CLI unificada `avc` (clipagent/avc_cli.py).

HTTP mockeado: ningún test toca la red ni usa credenciales reales.
Los secretos de prueba deben NO aparecer jamás en la salida.
"""
import io
import json
import unittest
import urllib.error

from clipagent.avc_cli import main, sanitize

SECRET = "secreto-de-prueba-no-imprimir"
PASSWORD = "password-de-prueba-no-imprimir"


class FakeResponse:
    def __init__(self, payload):
        self._payload = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def make_opener(routes, calls=None):
    """routes: {(host_substr, path): payload | Exception}."""
    def opener(req, timeout=None):
        if calls is not None:
            calls.append((req.method, req.full_url,
                          req.headers.get("Authorization")))
        for (host, path), payload in routes.items():
            if host in req.full_url and req.full_url.endswith(path):
                if isinstance(payload, Exception):
                    raise payload
                return FakeResponse(payload)
        raise urllib.error.URLError("sin ruta mockeada")
    return opener


def http_error(code, payload):
    return urllib.error.HTTPError(
        "https://x", code, "err", {},
        io.BytesIO(json.dumps(payload).encode("utf-8")))


ENV_OK = {
    "AVC_SEBASTIAN_PANEL_USERNAME": "seba",
    "AVC_SEBASTIAN_PANEL_PASSWORD": PASSWORD,
    "AVC_KAEZ_PANEL_USERNAME": "kaez",
    "AVC_KAEZ_PANEL_PASSWORD": PASSWORD,
}

ROUTES_OK = {
    ("avc.vikingosfoodspa", "/api/health"):
        {"ok": True, "tenant": "sebastian", "worker_running": True},
    ("avc-kaez.vikingosfoodspa", "/api/health"):
        {"ok": True, "tenant": "kaez", "worker_running": True},
    ("avc.vikingosfoodspa", "/api/auth/login"):
        {"ok": True, "tenant": "sebastian", "token": SECRET},
    ("avc-kaez.vikingosfoodspa", "/api/auth/login"):
        {"ok": True, "tenant": "kaez", "token": SECRET},
    ("avc.vikingosfoodspa", "/api/counters"):
        {"ok": True, "total_24h": 12},
    ("avc-kaez.vikingosfoodspa", "/api/counters"):
        {"ok": True, "total_24h": 0},
    ("avc.vikingosfoodspa", "/api/clips"): {"ok": True, "clips": [
        {"id": 1, "status": "aprobado", "language": "es",
         "title": "Rubius clip", "score": 90, "token": SECRET},
        {"id": 2, "status": "en_carpeta", "language": "en",
         "title": "Kai clip", "score": 80},
    ]},
    ("avc-kaez.vikingosfoodspa", "/api/clips"):
        {"ok": True, "clips": []},
    ("avc.vikingosfoodspa", "/api/influencers"):
        {"ok": True, "influencers": [
            {"handle": "rubius", "platform": "twitch",
             "language": "es", "active": True}]},
    ("avc-kaez.vikingosfoodspa", "/api/influencers"):
        {"ok": True, "influencers": []},
    ("avc.vikingosfoodspa", "/api/accounts"):
        {"ok": True, "accounts": [
            {"platform": "tiktok", "language": "es", "label": "ES",
             "status": "connected", "has_credential": True,
             "credential": SECRET, "credential_masked": SECRET}]},
    ("avc-kaez.vikingosfoodspa", "/api/accounts"):
        {"ok": True, "accounts": []},
    ("avc.vikingosfoodspa", "/api/settings"):
        {"ok": True, "settings": {"rolling_24h_max": 5,
                                  "auto_publish_top": True,
                                  "api_key": SECRET}},
    ("avc-kaez.vikingosfoodspa", "/api/settings"):
        {"ok": True, "settings": {"rolling_24h_max": 5}},
}


def run(argv, env=None, routes=None):
    out = io.StringIO()
    code = main(argv, env=dict(env or {}),
                opener=make_opener(routes or ROUTES_OK), out=out)
    return code, out.getvalue()


class TestAvcCli(unittest.TestCase):
    def test_health_all_json_sin_credenciales(self):
        code, text = run(["health", "--tenant", "all", "--json"])
        self.assertEqual(code, 0)
        payload = json.loads(text)
        self.assertTrue(payload["ok"])
        self.assertEqual([r["tenant"] for r in payload["results"]],
                         ["sebastian", "kaez"])
        self.assertTrue(all(r["ok"] for r in payload["results"]))

    def test_counters_con_credenciales_y_sin_secretos(self):
        code, text = run(["counters", "--tenant", "all", "--json"],
                         env=ENV_OK)
        self.assertEqual(code, 0)
        payload = json.loads(text)
        self.assertEqual(
            payload["results"][0]["data"]["total_24h"], 12)
        self.assertNotIn(SECRET, text)
        self.assertNotIn(PASSWORD, text)

    def test_sin_credenciales_dice_que_variable_falta(self):
        code, text = run(["counters", "--tenant", "sebastian",
                          "--json"])
        self.assertEqual(code, 1)
        payload = json.loads(text)
        self.assertFalse(payload["ok"])
        error = payload["results"][0]["error"]
        self.assertIn("AVC_SEBASTIAN_PANEL_USERNAME",
                      error["missing_env"])
        self.assertIn("AVC_SEBASTIAN_PANEL_PASSWORD",
                      error["missing_env"])

    def test_tenant_caido_no_tumba_a_los_demas(self):
        routes = dict(ROUTES_OK)
        routes[("avc-kaez.vikingosfoodspa", "/api/health")] = \
            http_error(503, {"error": "caído"})
        code, text = run(["health", "--tenant", "all", "--json"],
                         routes=routes)
        self.assertEqual(code, 1)
        payload = json.loads(text)
        self.assertTrue(payload["results"][0]["ok"])
        self.assertFalse(payload["results"][1]["ok"])
        self.assertEqual(
            payload["results"][1]["error"]["status"], 503)

    def test_queue_filtros_en_cliente(self):
        code, text = run(
            ["queue", "--tenant", "sebastian", "--language", "es",
             "--influencer", "rubius", "--json"], env=ENV_OK)
        self.assertEqual(code, 0)
        clips = json.loads(text)["results"][0]["data"]["clips"]
        self.assertEqual([c["id"] for c in clips], [1])
        self.assertNotIn(SECRET, text)

    def test_influencers_y_accounts_saneados(self):
        code, text = run(["influencers", "--tenant", "all", "--json"],
                         env=ENV_OK)
        self.assertEqual(code, 0)
        self.assertIn("rubius", text)
        code, text = run(["accounts", "--tenant", "all", "--json"],
                         env=ENV_OK)
        self.assertEqual(code, 0)
        self.assertIn('"has_credential": true', text)
        self.assertNotIn(SECRET, text)
        self.assertNotIn("credential_masked", text)

    def test_settings_sin_claves_secretas(self):
        code, text = run(["settings", "--tenant", "sebastian",
                          "--json"], env=ENV_OK)
        self.assertEqual(code, 0)
        self.assertIn("rolling_24h_max", text)
        self.assertNotIn(SECRET, text)
        self.assertNotIn("api_key", text)

    def test_salida_humana_y_tenants_sin_red(self):
        code, text = run(["health", "--tenant", "kaez"])
        self.assertEqual(code, 0)
        self.assertIn("[kaez] ok=True", text)
        code, text = run(["tenants", "--json"])
        self.assertEqual(code, 0)
        self.assertIn("avc-kaez.vikingosfoodspa", text)

    def test_tenant_desconocido_y_base_url_con_all(self):
        code, text = run(["health", "--tenant", "nadie", "--json"])
        self.assertEqual(code, 2)
        self.assertFalse(json.loads(text)["ok"])
        code, text = run(["health", "--tenant", "all",
                          "--base-url", "https://x", "--json"])
        self.assertEqual(code, 2)

    def test_sanitize_recursivo(self):
        data = {"a": {"token": SECRET, "ok": 1},
                "has_credential": True, "list": [{"password": SECRET}]}
        self.assertEqual(sanitize(data),
                         {"a": {"ok": 1}, "has_credential": True,
                          "list": [{}]})


if __name__ == "__main__":
    unittest.main()
