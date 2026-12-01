"""Testes do denoiser de saída (spectral gate STFT aplicado sobre y[n] do filtro IIR)."""

from __future__ import annotations

import unittest

import numpy as np
from fastapi.testclient import TestClient

from backend.denoiser import DenoiserParams, band_energy_change_db, spectral_gate
from backend.dsp_engine import (
    DSPConfig,
    GuitarDSPEngine,
    TUNING_PRESETS,
    synthesize_guitar_note,
)
from backend.server import create_app

FS = 44100
N_BLOCK = 8192


def _filtered_note(engine: GuitarDSPEngine, family: str, freq: float, seed: int, noise: float = 0.035):
    x = synthesize_guitar_note(freq, FS, N_BLOCK / FS, 1.25, noise, 0.0, 0.55, seed=seed)
    x = x - np.mean(x)
    sos, meta = engine.design_filter_chain(None, FS, family_override=family)
    return engine._apply_sos(sos, x), meta


def _stopband_extra_db(y: np.ndarray, y_d: np.ndarray, band) -> float:
    win = np.hanning(y.size)
    freqs = np.fft.rfftfreq(y.size, 1.0 / FS)
    pre = np.abs(np.fft.rfft(y * win))
    post = np.abs(np.fft.rfft(y_d * win))
    return band_energy_change_db(pre, post, freqs, band)["stopband_extra_db"]


class TestSpectralGate(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = GuitarDSPEngine(DSPConfig(sample_rate=FS))

    def test_disabled_returns_input_untouched(self) -> None:
        y, _ = _filtered_note(self.engine, "butterworth", 110.0, seed=1)
        y_d, stats = spectral_gate(y, FS, DenoiserParams(enabled=False))
        np.testing.assert_array_equal(y_d, y)
        self.assertFalse(stats["enabled"])

    def test_zero_reduction_is_transparent(self) -> None:
        """Com redução de 0 dB o caminho STFT → ISTFT reconstrói y[n] (COLA Hann 75%)."""
        y, _ = _filtered_note(self.engine, "butterworth", 146.83, seed=2)
        y_d, _ = spectral_gate(y, FS, DenoiserParams(reduction_db=0.0))
        self.assertEqual(y_d.shape, y.shape)
        self.assertLess(float(np.max(np.abs(y_d - y))), 1e-6 * float(np.max(np.abs(y))) + 1e-9)

    def test_increases_stopband_attenuation_after_cheby2(self) -> None:
        for s in TUNING_PRESETS["standard"]["strings"]:
            y, meta = _filtered_note(self.engine, "cheby2", s["freq"], seed=10 + s["number"])
            y_d, _ = spectral_gate(y, FS, DenoiserParams())
            extra = _stopband_extra_db(y, y_d, meta["cutoffs_hz"])
            self.assertGreaterEqual(extra, 20.0, f"{s['note']}: só +{extra:.1f} dB")

    def test_extra_attenuation_builds_on_the_iir_stopband(self) -> None:
        """O denoiser só reforça o que o IIR já empurrou abaixo do limiar: Cheby II ganha mais que Butterworth."""
        gains = {}
        for fam in ("butterworth", "cheby2"):
            vals = []
            for s in TUNING_PRESETS["standard"]["strings"]:
                y, meta = _filtered_note(self.engine, fam, s["freq"], seed=3)
                y_d, _ = spectral_gate(y, FS, DenoiserParams())
                vals.append(_stopband_extra_db(y, y_d, meta["cutoffs_hz"]))
            gains[fam] = float(np.mean(vals))
        self.assertGreater(gains["cheby2"], gains["butterworth"] + 10.0, gains)

    def test_noise_only_block_is_attenuated(self) -> None:
        rng = np.random.default_rng(0)
        x = rng.normal(0.0, 0.01, N_BLOCK)
        sos, _ = self.engine.design_filter_chain(None, FS)
        y = self.engine._apply_sos(sos, x)
        y_d, stats = spectral_gate(y, FS, DenoiserParams())
        drop_db = 20.0 * np.log10(np.sqrt(np.mean(y ** 2)) / np.sqrt(np.mean(y_d ** 2)))
        self.assertGreaterEqual(drop_db, 8.0)
        self.assertGreater(stats["gated_pct"], 80.0)

    def test_short_block_at_16khz_does_not_crash(self) -> None:
        y = synthesize_guitar_note(196.0, 16000, 0.05, seed=4)
        y_d, stats = spectral_gate(y, 16000, DenoiserParams())
        self.assertEqual(y_d.shape, y.shape)
        self.assertTrue(stats["enabled"])


class TestEngineWithDenoiser(unittest.TestCase):
    def test_all_tunings_all_families_stay_accurate_with_denoiser(self) -> None:
        for preset_key, preset in TUNING_PRESETS.items():
            for family in ("butterworth", "cheby1", "cheby2"):
                engine = GuitarDSPEngine(
                    DSPConfig(sample_rate=FS, tuning_preset=preset_key, filter_family=family, denoiser_enabled=True)
                )
                for s in preset["strings"]:
                    for noise in (0.04, 0.15):
                        sig = synthesize_guitar_note(
                            s["freq"], FS, 0.25, 1.4, noise, 0.0, 0.75, seed=42 + s["number"]
                        )
                        res = engine.analyze(sig, fs=FS)
                        ctx = f"{preset_key}/{family}/{s['note']}/σ={noise}: {res['detected_freq']}"
                        self.assertEqual(res["string"]["number"], s["number"], ctx)
                        self.assertEqual(res["status"], "in_tune", ctx)
                        self.assertLess(abs(res["cents"]), 3.0, ctx)

    def test_analyze_reports_denoiser_metrics_and_pre_spectrum(self) -> None:
        engine = GuitarDSPEngine(DSPConfig(sample_rate=FS, filter_family="cheby2"))
        sig = synthesize_guitar_note(110.0, FS, N_BLOCK / FS, 1.25, 0.035, 0.0, 0.55, seed=5)
        res = engine.analyze(sig, fs=FS)
        dn = res["denoiser"]
        self.assertTrue(dn["enabled"])
        self.assertGreaterEqual(dn["stopband_extra_db"], 20.0)
        for key in ("threshold_db", "range_db", "reduction_db", "gated_pct", "stopband_hz"):
            self.assertIn(key, dn)
        spec = res["spectrum"]
        self.assertEqual(len(spec["pre_denoise"]), len(spec["filtered"]))

    def test_bypass_mode_has_no_stopband_metric(self) -> None:
        engine = GuitarDSPEngine(DSPConfig(sample_rate=FS, filter_mode="none"))
        sig = synthesize_guitar_note(196.0, FS, N_BLOCK / FS, seed=6)
        res = engine.analyze(sig, fs=FS)
        self.assertIsNone(res["denoiser"]["stopband_extra_db"])

    def test_config_api_toggles_and_clamps_denoiser(self) -> None:
        client = TestClient(create_app(start_in_simulator=True))
        r = client.post(
            "/api/config",
            json={"denoiser_enabled": False, "denoiser_range_db": 999, "denoiser_threshold_db": 9},
        )
        cfg = r.json()["status"]["config"]
        self.assertFalse(cfg["denoiser_enabled"])
        self.assertEqual(cfg["denoiser_range_db"], 60.0)
        self.assertEqual(cfg["denoiser_threshold_db"], 9.0)


if __name__ == "__main__":
    unittest.main()
