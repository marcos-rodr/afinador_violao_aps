"""Testes automatizados do motor APS (Butterworth vs Chebyshev + FFT/HPS) e endpoints."""

from __future__ import annotations

import unittest
import numpy as np
from fastapi.testclient import TestClient

from backend.dsp_engine import (
    DSPConfig,
    GuitarDSPEngine,
    TUNING_PRESETS,
    synthesize_guitar_note,
)
from backend.server import create_app


class TestGuitarDSPEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.fs = 44100

    def test_all_six_strings_in_tune_butterworth_and_chebyshev(self) -> None:
        """Valida erro < 0.2% nas 6 cordas para Butterworth, Chebyshev I e Chebyshev II."""
        for family in ("butterworth", "cheby1", "cheby2"):
            engine = GuitarDSPEngine(
                DSPConfig(
                    sample_rate=self.fs,
                    auto_mode=True,
                    filter_family=family,
                    filter_mode="butterworth_dynamic",
                    butterworth_order=4,
                    cheby_rp_db=1.0,
                    cheby_rs_db=40.0,
                    detector_method="hps_fft",
                    tolerance_mode="hz_1_5",
                )
            )
            for s in TUNING_PRESETS["standard"]["strings"]:
                sig = synthesize_guitar_note(
                    fundamental_hz=s["freq"],
                    fs=self.fs,
                    duration_s=0.25,
                    harmonic_boost=1.4,
                    noise_level=0.04,
                    spurious_740hz=0.75,
                    seed=42 + s["number"],
                )
                res = engine.analyze(sig, fs=self.fs)
                self.assertEqual(res["status"], "in_tune", f"Falha {family} em {s['note']}: {res}")
                self.assertEqual(res["string"]["number"], s["number"])
                self.assertLess(res["percent_error"], 0.2, f"Erro alto ({family}) em {s['note']}: {res['percent_error']}%")

    def test_e2_low_string_uses_100hz_cutoff(self) -> None:
        engine = GuitarDSPEngine(
            DSPConfig(
                sample_rate=self.fs,
                auto_mode=False,
                target_string=6,
                filter_family="cheby1",
                filter_mode="butterworth_dynamic",
                butterworth_order=2,
            )
        )
        sig = synthesize_guitar_note(82.41, fs=self.fs, duration_s=0.25, harmonic_boost=1.8, seed=7)
        res = engine.analyze(sig, fs=self.fs)
        self.assertIn(100.0, res["filter"]["cutoffs_hz"])
        self.assertGreaterEqual(res["filter"]["order"], 4)
        self.assertLess(res["percent_error"], 0.2)

    def test_simultaneous_comparison_and_benchmark_api(self) -> None:
        app = create_app(start_in_simulator=True)
        client = TestClient(app)

        r_cfg = client.post("/api/config", json={"filter_family": "cheby1", "cheby_rp_db": 1.5})
        self.assertEqual(r_cfg.status_code, 200)
        self.assertEqual(r_cfg.json()["status"]["config"]["filter_family"], "cheby1")

        r_bm = client.post("/api/benchmark")
        self.assertEqual(r_bm.status_code, 200)
        bm = r_bm.json()["benchmark"]
        self.assertEqual(len(bm["rows"]), 6)
        for fam in ("butterworth", "cheby1", "cheby2"):
            self.assertIn(fam, bm["summary"])
            self.assertLess(bm["summary"][fam]["mean_error_pct"], 0.2)

    def test_webaudio_48khz_pcm_fallback(self) -> None:
        app = create_app(start_in_simulator=True)
        client = TestClient(app)
        sig_48k = synthesize_guitar_note(146.83, fs=48000, duration_s=0.22, spurious_740hz=0.6, seed=99)
        r_pcm = client.post(
            "/api/analyze_pcm",
            json={"samples": sig_48k.tolist(), "sample_rate": 48000},
        )
        self.assertEqual(r_pcm.status_code, 200)
        analysis = r_pcm.json()["analysis"]
        self.assertEqual(analysis["status"], "in_tune")
        self.assertEqual(analysis["string"]["note"], "D3")
        self.assertIn("comparison", analysis)
        self.assertIn("cheby1", analysis["comparison"]["families"])


if __name__ == "__main__":
    unittest.main()
