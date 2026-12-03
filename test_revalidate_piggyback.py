"""Revalidación piggyback (2026-12-03): enganchada al cerebro
diario, sin depender de actualizar cerebro-revalidate.yml.
Nunca levanta y respeta el opt-out por entorno."""
import os
import unittest
from unittest import mock

from clipagent.revalidate_pending import run_piggyback


class PiggybackTest(unittest.TestCase):
    def test_opt_out_devuelve_none(self):
        with mock.patch.dict(os.environ,
                             {"AVC_REVALIDATE_PIGGYBACK": "0"}):
            self.assertIsNone(run_piggyback())

    def test_sin_panel_devuelve_none(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("AVC_REVALIDATE_PIGGYBACK", None)
            with mock.patch(
                    "clipagent.revalidate_pending.PanelBridge.from_env",
                    return_value=None):
                self.assertIsNone(run_piggyback())

    def test_fallo_interno_no_levanta(self):
        with mock.patch(
                "clipagent.revalidate_pending.PanelBridge.from_env",
                side_effect=RuntimeError("boom")):
            self.assertEqual(run_piggyback(), {"error": "boom"})


if __name__ == "__main__":
    unittest.main()
