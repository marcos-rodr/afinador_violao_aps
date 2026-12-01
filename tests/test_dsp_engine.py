"""Testes automatizados do motor APS (Butterworth vs Chebyshev + FFT/HPS) e endpoints."""

from __future__ import annotations

import unittest
import numpy as np
from scipy import signal
from fastapi.testclient import TestClient

from backend.audio_manager import AudioManager
from backend.dsp_engine import (
    DSPConfig,
    GuitarDSPEngine,
    TUNING_PRESETS,
    synthesize_guitar_note,
)
from backend.server import create_app


FAMILIES = ("butterworth", "cheby1", "cheby2")
ORDERS = (1, 2, 4, 6)
SAMPLE_RATES = (16000, 44100, 48000)
RIPPLES = ((0.1, 20.0), (1.0, 40.0), (3.0, 60.0), (6.0, 80.0))


def passband_edges_3db(sos, fs, low_target, high_target):
    freqs = np.geomspace(0.3 * low_target, min(3.0 * high_target, 0.499 * fs), 8001)
    _, h = signal.sosfreqz(sos, worN=freqs, fs=fs)
    passed = freqs[np.abs(h) >= np.sqrt(0.5)]
    return float(passed[0]), float(passed[-1])


class TestCutoffMode(unittest.TestCase):
    def assert_cutoff(self, measured: float, target: float) -> None:
        self.assertLess(abs(measured - target) / target, 0.01, f"{measured:.2f} Hz != {target:.2f} Hz")

    def test_default_mode_is_equivalent(self) -> None:
        self.assertEqual(DSPConfig().cutoff_mode, "equivalent_3db")

    def test_equivalent_lowpass(self) -> None:
        for fs in SAMPLE_RATES:
            for rp, rs in RIPPLES:
                for family in FAMILIES:
                    for order in ORDERS:
                        for low_e2, fc in ((False, 500.0), (True, 100.0)):
                            with self.subTest(fs=fs, rp=rp, rs=rs, family=family, order=order, fc=fc):
                                engine = GuitarDSPEngine(
                                    DSPConfig(butterworth_order=order, cheby_rp_db=rp, cheby_rs_db=rs)
                                )
                                sos, meta = engine.design_filter_chain(
                                    None, fs, family_override=family, force_low_e2_cutoff=low_e2
                                )
                                self.assertEqual(meta["cutoff_mode"], "equivalent_3db")
                                _, high = passband_edges_3db(sos[1:], fs, fc, fc)
                                self.assert_cutoff(high, fc)

    def test_equivalent_highpass(self) -> None:
        for fs in SAMPLE_RATES:
            for rp, rs in RIPPLES:
                for family in FAMILIES:
                    for order in ORDERS:
                        for fc in (50.0, 500.0):
                            with self.subTest(fs=fs, rp=rp, rs=rs, family=family, order=order, fc=fc):
                                engine = GuitarDSPEngine(DSPConfig(cheby_rp_db=rp, cheby_rs_db=rs))
                                wn = engine._equivalent_wn(family, order, 2.0 * fc / fs, "highpass")
                                sos = engine._design_iir_section(family, order, wn, "highpass")
                                low, _ = passband_edges_3db(sos, fs, fc, fc)
                                self.assert_cutoff(low, fc)

    def test_equivalent_bandpass_both_edges(self) -> None:
        for fs in SAMPLE_RATES:
            for rp, rs in RIPPLES:
                for family in FAMILIES:
                    for order in ORDERS:
                        for string in (None, *TUNING_PRESETS["standard"]["strings"]):
                            number = string["number"] if string else 0
                            with self.subTest(
                                fs=fs, rp=rp, rs=rs, family=family, order=order, string=number
                            ):
                                engine = GuitarDSPEngine(
                                    DSPConfig(
                                        auto_mode=string is None,
                                        filter_mode="butterworth_bandpass",
                                        butterworth_order=order,
                                        cheby_rp_db=rp,
                                        cheby_rs_db=rs,
                                    )
                                )
                                sos, _ = engine.design_filter_chain(string, fs, family_override=family)
                                low_target, high_target = 65.0, 480.0
                                if string:
                                    low_target = max(55.0, string["freq"] * 0.72)
                                    high_target = string["freq"] * 1.38
                                low, high = passband_edges_3db(sos, fs, low_target, high_target)
                                self.assert_cutoff(low, low_target)
                                self.assert_cutoff(high, high_target)

    def test_nominal_mode_keeps_previous_design(self) -> None:
        fs = 44100
        nyq = 0.5 * fs
        string = TUNING_PRESETS["standard"]["strings"][3]
        low, high = string["freq"] * 0.72, string["freq"] * 1.38
        design = {
            "butterworth": lambda n, wn, btype: signal.butter(n, wn, btype, output="sos"),
            "cheby1": lambda n, wn, btype: signal.cheby1(n, 1.0, wn, btype, output="sos"),
            "cheby2": lambda n, wn, btype: signal.cheby2(n, 40.0, wn, btype, output="sos"),
        }
        for order in ORDERS:
            config = DSPConfig(auto_mode=False, cutoff_mode="nominal_scipy", butterworth_order=order)
            engine = GuitarDSPEngine(config)
            for family in FAMILIES:
                is_c2 = family == "cheby2"
                with self.subTest(family=family, order=order):
                    config.filter_mode = "butterworth_dynamic"
                    sos, _ = engine.design_filter_chain(string, fs, family_override=family)
                    wn = 500.0 * (1.15 if is_c2 else 1.0) / nyq
                    np.testing.assert_allclose(sos[1:], design[family](order, wn, "lowpass"))

                    sos, _ = engine.design_filter_chain(
                        string, fs, family_override=family, force_low_e2_cutoff=True
                    )
                    wn = 100.0 * (1.35 if is_c2 else 1.0) / nyq
                    np.testing.assert_allclose(sos[1:], design[family](max(4, order), wn, "lowpass"))

                    config.filter_mode = "butterworth_bandpass"
                    sos, _ = engine.design_filter_chain(string, fs, family_override=family)
                    edges = [low * 0.85 / nyq, high * 1.15 / nyq] if is_c2 else [low / nyq, high / nyq]
                    np.testing.assert_allclose(sos, design[family](order, edges, "bandpass"))

    def test_response_and_benchmark_follow_mode(self) -> None:
        engine = GuitarDSPEngine()
        sig = synthesize_guitar_note(196.0, seed=3)
        results = {}
        for mode in ("equivalent_3db", "nominal_scipy"):
            engine.config.cutoff_mode = mode
            comparison = engine.compare_families(sig)
            benchmark = engine.run_benchmark()
            self.assertEqual(comparison["cutoff_mode"], mode)
            self.assertEqual(benchmark["cutoff_mode"], mode)
            results[mode] = (
                comparison["families"]["cheby2"]["mag_db"],
                benchmark["summary"]["cheby2"]["mean_fhr_db"],
            )
        self.assertNotEqual(results["equivalent_3db"][0], results["nominal_scipy"][0])
        self.assertNotEqual(results["equivalent_3db"][1], results["nominal_scipy"][1])

    def test_audio_manager_accepts_valid_and_ignores_invalid_mode(self) -> None:
        manager = AudioManager()
        self.assertEqual(manager.get_status_snapshot()["config"]["cutoff_mode"], "equivalent_3db")
        status = manager.update_config({"cutoff_mode": "nominal_scipy"})
        self.assertEqual(status["config"]["cutoff_mode"], "nominal_scipy")
        status = manager.update_config({"cutoff_mode": "invalido"})
        self.assertEqual(status["config"]["cutoff_mode"], "nominal_scipy")

    def test_config_api_exposes_mode(self) -> None:
        client = TestClient(create_app(start_in_simulator=True))
        response = client.post("/api/config", json={"cutoff_mode": "nominal_scipy"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"]["config"]["cutoff_mode"], "nominal_scipy")
        benchmark = client.post("/api/benchmark").json()["benchmark"]
        self.assertEqual(benchmark["cutoff_mode"], "nominal_scipy")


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
