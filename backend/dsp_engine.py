"""
Motor de Análise e Processamento de Sinais (APS) para o Afinador de Violão.

Base teórica implementada (Ingle & Proakis, Caps. 7 e 8 + Hasan & Islam, 2022):
- Filtros IIR digitais projetados via transformação bilinear em Seções de
  Segunda Ordem (SOS) com filtragem de fase zero (`sosfiltfilt`):
    * Butterworth: resposta maximamente plana na banda passante.
    * Chebyshev Tipo I: equiripple na banda passante (rp em dB) e faixa de
      transição mais abrupta para a mesma ordem N.
    * Chebyshev Tipo II: banda passante monotônica/plana e equiripple na faixa
      de rejeição (rs em dB) com zeros de transmissão.
- Filtragem dinâmica por corda conforme Hasan & Islam (2022):
    * Cordas 1 a 5 (E4, B3, G3, D3, A2): LPF com fc = 500 Hz.
    * Corda 6 (E2 = 82.41 Hz): LPF dedicado de 4ª ordem com fc = 100 Hz.
- Janelamento espectral (Hann, Hamming, Blackman, Retangular).
- Estimação de frequência fundamental via FFT com zero-padding + interpolação
  parabólica em dB + Harmonic Product Spectrum (HPS).
- Comparação simultânea (mesmo bloco x[n]) entre Butterworth, Chebyshev I e
  Chebyshev II + benchmark completo nas 6 cordas.
- Denoiser de saída (spectral gate STFT, `backend/denoiser.py`) aplicado sobre
  y[n] do filtro ativo antes da FFT: reforça a atenuação da banda de rejeição.
  A comparação entre famílias continua medindo apenas os filtros IIR.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple
import math
import time
import numpy as np
from scipy import signal

from backend.denoiser import DenoiserParams, band_energy_change_db, spectral_gate


TUNING_PRESETS: Dict[str, Dict[str, object]] = {
    "standard": {
        "name": "Standard (E A D G B E)",
        "short_name": "Standard",
        "strings": [
            {"number": 6, "note": "E2", "label": "E", "freq": 82.41, "side": "left", "slot": 2},
            {"number": 5, "note": "A2", "label": "A", "freq": 110.00, "side": "left", "slot": 1},
            {"number": 4, "note": "D3", "label": "D", "freq": 146.83, "side": "left", "slot": 0},
            {"number": 3, "note": "G3", "label": "G", "freq": 196.00, "side": "right", "slot": 0},
            {"number": 2, "note": "B3", "label": "B", "freq": 246.94, "side": "right", "slot": 1},
            {"number": 1, "note": "E4", "label": "E", "freq": 329.63, "side": "right", "slot": 2},
        ],
    },
    "drop_d": {
        "name": "Drop D (D A D G B E)",
        "short_name": "Drop D",
        "strings": [
            {"number": 6, "note": "D2", "label": "D", "freq": 73.42, "side": "left", "slot": 2},
            {"number": 5, "note": "A2", "label": "A", "freq": 110.00, "side": "left", "slot": 1},
            {"number": 4, "note": "D3", "label": "D", "freq": 146.83, "side": "left", "slot": 0},
            {"number": 3, "note": "G3", "label": "G", "freq": 196.00, "side": "right", "slot": 0},
            {"number": 2, "note": "B3", "label": "B", "freq": 246.94, "side": "right", "slot": 1},
            {"number": 1, "note": "E4", "label": "E", "freq": 329.63, "side": "right", "slot": 2},
        ],
    },
    "eb_standard": {
        "name": "Meio Tom Abaixo (Eb)",
        "short_name": "Eb Std",
        "strings": [
            {"number": 6, "note": "Eb2", "label": "Eb", "freq": 77.78, "side": "left", "slot": 2},
            {"number": 5, "note": "Ab2", "label": "Ab", "freq": 103.83, "side": "left", "slot": 1},
            {"number": 4, "note": "Db3", "label": "Db", "freq": 138.59, "side": "left", "slot": 0},
            {"number": 3, "note": "Gb3", "label": "Gb", "freq": 185.00, "side": "right", "slot": 0},
            {"number": 2, "note": "Bb3", "label": "Bb", "freq": 233.08, "side": "right", "slot": 1},
            {"number": 1, "note": "Eb4", "label": "Eb", "freq": 311.13, "side": "right", "slot": 2},
        ],
    },
}


@dataclass
class DSPConfig:
    sample_rate: int = 44100
    tuning_preset: str = "standard"
    auto_mode: bool = True
    target_string: int = 2  # 1..6 (padrão B3 = corda 2)
    filter_family: str = "butterworth"  # butterworth | cheby1 | cheby2
    filter_mode: str = "butterworth_dynamic"  # butterworth_dynamic | butterworth_bandpass | none
    butterworth_order: int = 4  # 1, 2, 4, 6
    cheby_rp_db: float = 1.0  # Ripple na banda passante para Chebyshev Tipo I (dB)
    cheby_rs_db: float = 40.0  # Atenuação na banda de rejeição para Chebyshev Tipo II (dB)
    notch_60hz: bool = False
    window_type: str = "hann"  # hann | hamming | blackman | rect
    detector_method: str = "hps_fft"  # hps_fft | fft_peak
    tolerance_mode: str = "hz_1_5"  # hz_1_5 (artigo ±1.5 Hz) | cents_5 (±5 cents)
    rms_threshold: float = 0.0025  # Sensibilidade amigável para microfones de notebook
    zero_pad_factor: int = 4
    # Denoiser de saída (spectral gate sobre y[n] do filtro IIR ativo)
    denoiser_enabled: bool = True
    denoiser_threshold_db: float = 12.0  # δ acima do piso de ruído local
    denoiser_range_db: float = 30.0  # R abaixo do pico do quadro
    denoiser_reduction_db: float = 30.0  # atenuação extra nos bins reprovados


class GuitarDSPEngine:
    """Pipeline completo de APS para detecção de afinação e comparação IIR."""

    def __init__(self, config: Optional[DSPConfig] = None) -> None:
        self.config = config or DSPConfig()

    def get_strings(self) -> List[dict]:
        preset = TUNING_PRESETS.get(self.config.tuning_preset, TUNING_PRESETS["standard"])
        return preset["strings"]  # type: ignore[return-value]

    def get_string_info(self, string_number: int) -> dict:
        for s in self.get_strings():
            if s["number"] == string_number:
                return s
        return self.get_strings()[0]

    # ------------------------------------------------------------------
    # Projeto de Filtros IIR (Butterworth, Chebyshev I e Chebyshev II)
    # ------------------------------------------------------------------

    def _design_iir_section(
        self,
        family: str,
        order: int,
        wn,
        btype: str,
    ) -> np.ndarray:
        """Projeta uma seção SOS Butterworth, Chebyshev Tipo I ou Chebyshev Tipo II."""
        rp = max(0.05, min(6.0, float(self.config.cheby_rp_db)))
        rs = max(15.0, min(80.0, float(self.config.cheby_rs_db)))
        if family == "cheby1":
            return signal.cheby1(order, rp, wn, btype=btype, output="sos")
        if family == "cheby2":
            return signal.cheby2(order, rs, wn, btype=btype, output="sos")
        return signal.butter(order, wn, btype=btype, output="sos")

    @staticmethod
    def _family_display_name(family: str) -> str:
        if family == "cheby1":
            return "Chebyshev I"
        if family == "cheby2":
            return "Chebyshev II"
        return "Butterworth"

    def design_filter_chain(
        self,
        target_string_info: Optional[dict],
        fs: int,
        family_override: Optional[str] = None,
        force_low_e2_cutoff: bool = False,
    ) -> Tuple[Optional[np.ndarray], Dict[str, object]]:
        """
        Retorna a cadeia de seções SOS do filtro IIR (Butterworth, Chebyshev I ou
        Chebyshev II) + metadados para exibição didática.
        """
        nyq = 0.5 * fs
        mode = self.config.filter_mode
        family = family_override or self.config.filter_family
        family_name = self._family_display_name(family)
        order = max(1, min(8, int(self.config.butterworth_order)))

        if mode == "none":
            return None, {
                "enabled": False,
                "family": "none",
                "family_name": "Bypass",
                "label": "Bypass (Sem Filtro)",
                "type": "none",
                "order": 0,
                "cutoffs_hz": [],
                "notch_60hz": False,
                "rp_db": self.config.cheby_rp_db,
                "rs_db": self.config.cheby_rs_db,
            }

        sos_blocks: List[np.ndarray] = []
        meta_cutoffs: List[float] = []
        filter_type_desc = ""
        eff_order_out = order

        # 1) Passa-altas anti-DC / subsônico (Butterworth 2ª ordem em 50 Hz)
        hp_fc = 50.0
        sos_hp = signal.butter(2, hp_fc / nyq, btype="highpass", output="sos")
        sos_blocks.append(sos_hp)

        # 2) Filtro principal conforme estratégia
        if mode == "butterworth_dynamic":
            is_low_e2 = force_low_e2_cutoff or (
                (not self.config.auto_mode)
                and target_string_info is not None
                and (target_string_info["number"] == 6 or float(target_string_info["freq"]) < 95.0)
            )
            if is_low_e2:
                eff_order = max(4, order)
                fc = 100.0
                # Em Chebyshev II, wn define o início da faixa de rejeição; ajustamos
                # levemente acima da banda passante (1.35*fc) para manter 82.41 Hz intacto.
                wn = (fc * 1.35) / nyq if family == "cheby2" else fc / nyq
                sos_lp = self._design_iir_section(family, eff_order, wn, "lowpass")
                sos_blocks.append(sos_lp)
                meta_cutoffs = [hp_fc, fc]
                filter_type_desc = (
                    f"{family_name} LPF {eff_order}ª ord (fc = {fc:.0f} Hz • Corda 6)"
                )
                eff_order_out = eff_order
            else:
                fc = 500.0
                wn = (fc * 1.15) / nyq if family == "cheby2" else fc / nyq
                sos_lp = self._design_iir_section(family, order, wn, "lowpass")
                sos_blocks.append(sos_lp)
                meta_cutoffs = [hp_fc, fc]
                suffix = " • AUTO" if self.config.auto_mode else ""
                filter_type_desc = f"{family_name} LPF {order}ª ord (fc = {fc:.0f} Hz{suffix})"
                eff_order_out = order

        elif mode == "butterworth_bandpass":
            if (not self.config.auto_mode) and target_string_info is not None:
                f_ref = float(target_string_info["freq"])
                low = max(55.0, f_ref * 0.72)
                high = min(nyq * 0.9, f_ref * 1.38)
            else:
                low, high = 65.0, 480.0
            if family == "cheby2":
                wn_bp = [max(40.0, low * 0.85) / nyq, min(nyq * 0.92, high * 1.15) / nyq]
            else:
                wn_bp = [low / nyq, high / nyq]
            sos_bp = self._design_iir_section(family, order, wn_bp, "bandpass")
            sos_blocks = [sos_bp]
            meta_cutoffs = [round(low, 1), round(high, 1)]
            filter_type_desc = f"{family_name} BPF {order}ª ord ({low:.0f}–{high:.0f} Hz)"
            eff_order_out = order

        if family == "cheby1":
            filter_type_desc += f" [Rp={self.config.cheby_rp_db:.1f}dB]"
        elif family == "cheby2":
            filter_type_desc += f" [Rs={self.config.cheby_rs_db:.0f}dB]"

        # 3) Notch opcional em 60 Hz
        if self.config.notch_60hz:
            b_n, a_n = signal.iirnotch(w0=60.0, Q=25.0, fs=fs)
            sos_blocks.append(signal.tf2sos(b_n, a_n))
            filter_type_desc += " + Notch 60Hz"

        sos_total = np.vstack(sos_blocks)
        return sos_total, {
            "enabled": True,
            "family": family,
            "family_name": family_name,
            "label": filter_type_desc,
            "type": mode,
            "order": eff_order_out,
            "cutoffs_hz": meta_cutoffs,
            "notch_60hz": self.config.notch_60hz,
            "rp_db": self.config.cheby_rp_db,
            "rs_db": self.config.cheby_rs_db,
        }

    # Mantém alias para compatibilidade
    design_butterworth_chain = design_filter_chain

    def compute_filter_response(
        self,
        sos: Optional[np.ndarray],
        fs: int,
        max_freq: float = 1000.0,
        n_points: int = 160,
    ) -> Tuple[List[float], List[float]]:
        """Calcula |H(e^{jω})| em dB para plotagem no Laboratório APS."""
        freqs = np.linspace(10.0, max_freq, n_points)
        if sos is None:
            return [round(float(f), 1) for f in freqs], [0.0] * n_points
        _, h = signal.sosfreqz(sos, worN=freqs, fs=fs)
        mag_db = 20.0 * np.log10(np.maximum(np.abs(h), 1e-5))
        mag_db = np.clip(mag_db, -65.0, 6.0)
        return [round(float(f), 1) for f in freqs], [round(float(v), 2) for v in mag_db]

    # ------------------------------------------------------------------
    # Janelamento e Estimação de Fundamental
    # ------------------------------------------------------------------

    def _get_window(self, n: int) -> np.ndarray:
        w = self.config.window_type
        if w == "hamming":
            return np.hamming(n)
        if w == "blackman":
            return np.blackman(n)
        if w == "rect":
            return np.ones(n, dtype=np.float64)
        return np.hanning(n)

    @staticmethod
    def _parabolic_peak(mag: np.ndarray, idx: int, df: float) -> float:
        if idx <= 0 or idx >= len(mag) - 1:
            return idx * df
        alpha = math.log(max(float(mag[idx - 1]), 1e-12))
        beta = math.log(max(float(mag[idx]), 1e-12))
        gamma = math.log(max(float(mag[idx + 1]), 1e-12))
        denom = alpha - 2.0 * beta + gamma
        if abs(denom) < 1e-12:
            return idx * df
        delta = 0.5 * (alpha - gamma) / denom
        delta = max(-0.5, min(0.5, delta))
        return (idx + delta) * df

    def _estimate_f0(
        self,
        mag: np.ndarray,
        freqs: np.ndarray,
        f_min: float,
        f_max: float,
    ) -> Tuple[float, float]:
        df = float(freqs[1] - freqs[0])
        i_min = max(1, int(math.floor(f_min / df)))
        i_max = min(len(mag) - 2, int(math.ceil(f_max / df)))
        if i_max <= i_min:
            return 0.0, 0.0

        if self.config.detector_method == "hps_fft":
            max_hps_len = len(mag) // 3
            if max_hps_len > i_min + 2:
                hps = mag[:max_hps_len].copy()
                hps *= mag[0 : max_hps_len * 2 : 2]
                hps *= mag[0 : max_hps_len * 3 : 3]
                hi = min(i_max, max_hps_len - 2)
                if hi > i_min:
                    hps_idx = i_min + int(np.argmax(hps[i_min : hi + 1]))
                    win_lo = max(i_min, hps_idx - 4)
                    win_hi = min(i_max, hps_idx + 4)
                    peak_idx = win_lo + int(np.argmax(mag[win_lo : win_hi + 1]))
                    if mag[peak_idx] > 0.08 * np.max(mag[i_min : i_max + 1]):
                        f0 = self._parabolic_peak(mag, peak_idx, df)
                        return f0, float(mag[peak_idx])

        peak_idx = i_min + int(np.argmax(mag[i_min : i_max + 1]))
        f0 = self._parabolic_peak(mag, peak_idx, df)
        return f0, float(mag[peak_idx])

    @staticmethod
    def _compute_fhr_db(mag: np.ndarray, freqs: np.ndarray, f0: float) -> float:
        """
        Fundamental-to-Harmonic/Out-of-Band Ratio (dB): compara a energia do pico
        em torno de f0 (±8 Hz) com a energia de harmônicos/ruído acima de 1.5·f0.
        """
        if f0 <= 10.0:
            return 0.0
        fund_mask = (freqs >= max(10.0, f0 - 8.0)) & (freqs <= f0 + 8.0)
        harm_mask = (freqs >= f0 * 1.5) & (freqs <= 1200.0)
        p_fund = float(np.sum(mag[fund_mask] ** 2)) + 1e-15
        p_harm = float(np.sum(mag[harm_mask] ** 2)) + 1e-15
        return round(10.0 * math.log10(p_fund / p_harm), 2)

    def _find_nearest_string(self, freq: float) -> dict:
        strings = self.get_strings()
        return min(strings, key=lambda s: abs(math.log2(max(freq, 1.0) / s["freq"])))

    @staticmethod
    def _downsample_spectrum(
        freqs: np.ndarray,
        mag: np.ndarray,
        max_plot_hz: float = 1000.0,
        spec_bins: int = 180,
    ) -> Tuple[List[float], List[float]]:
        idx_max = int(np.searchsorted(freqs, max_plot_hz))
        if idx_max <= spec_bins:
            return (
                [round(float(v), 1) for v in freqs[:idx_max]],
                [round(float(v), 5) for v in mag[:idx_max]],
            )
        edges = np.linspace(0, idx_max, spec_bins + 1, dtype=int)
        pf, pm = [], []
        for a, b in zip(edges[:-1], edges[1:]):
            if b <= a:
                b = a + 1
            sub_m = mag[a:b]
            i_p = int(np.argmax(sub_m))
            pf.append(round(float(freqs[a + i_p]), 1))
            pm.append(round(float(sub_m[i_p]), 5))
        return pf, pm

    # ------------------------------------------------------------------
    # Denoiser de saída (após o filtro IIR, antes da FFT)
    # ------------------------------------------------------------------

    def _denoise(self, y: np.ndarray, fs: int) -> Tuple[np.ndarray, Dict[str, object]]:
        c = self.config
        params = DenoiserParams(
            enabled=bool(c.denoiser_enabled),
            threshold_db=float(c.denoiser_threshold_db),
            range_db=float(c.denoiser_range_db),
            reduction_db=float(c.denoiser_reduction_db),
        )
        return spectral_gate(y, fs, params)

    @staticmethod
    def _denoiser_report(
        stats: Dict[str, object],
        spec_pre: np.ndarray,
        spec_post: np.ndarray,
        freqs: np.ndarray,
        filter_meta: Dict[str, object],
    ) -> Dict[str, object]:
        cutoffs = list(filter_meta.get("cutoffs_hz") or [])  # type: ignore[arg-type]
        metrics = band_energy_change_db(spec_pre, spec_post, freqs, cutoffs)
        return {**stats, **metrics, "stopband_hz": cutoffs[-1] if cutoffs else None}

    @staticmethod
    def _apply_sos(sos: Optional[np.ndarray], x: np.ndarray) -> np.ndarray:
        if sos is None:
            return x.copy()
        try:
            return signal.sosfiltfilt(sos, x)
        except ValueError:
            return signal.sosfilt(sos, x)

    # ------------------------------------------------------------------
    # Comparação Simultânea: Butterworth vs Chebyshev I vs Chebyshev II
    # ------------------------------------------------------------------

    def compare_families(
        self,
        samples: np.ndarray,
        fs: Optional[int] = None,
        target_string_info: Optional[dict] = None,
    ) -> Dict[str, object]:
        """
        Aplica Butterworth, Chebyshev Tipo I e Chebyshev Tipo II sobre o MESMO
        bloco de entrada x[n] para comparação direta de precisão, resposta |H(f)|,
        rejeição de harmônicos (FHR dB) e tempo de execução.
        """
        fs = int(fs or self.config.sample_rate)
        x = np.asarray(samples, dtype=np.float64).ravel()
        x_raw = x - np.mean(x)
        rms = float(np.sqrt(np.mean(x_raw ** 2)))

        n = x_raw.size
        win = self._get_window(n)
        win_norm = float(np.sum(win)) / 2.0
        n_fft = int(2 ** math.ceil(math.log2(n * max(1, self.config.zero_pad_factor))))
        freqs = np.fft.rfftfreq(n_fft, d=1.0 / fs)

        if target_string_info is None and not self.config.auto_mode:
            target_string_info = self.get_string_info(self.config.target_string)

        is_low_e2 = (
            target_string_info is not None
            and (target_string_info["number"] == 6 or float(target_string_info["freq"]) < 95.0)
        )

        if target_string_info is not None:
            f_ref_search = float(target_string_info["freq"])
            f_min = max(55.0, f_ref_search * 0.65)
            f_max = min(500.0, f_ref_search * 1.48)
        else:
            f_min, f_max = 62.0, 420.0

        families = ("butterworth", "cheby1", "cheby2")
        results: Dict[str, Dict[str, object]] = {}
        resp_freqs: List[float] = []
        spec_freqs: List[float] = []

        for fam in families:
            t0 = time.perf_counter()
            sos, meta = self.design_filter_chain(
                target_string_info,
                fs,
                family_override=fam,
                force_low_e2_cutoff=is_low_e2,
            )
            x_f = self._apply_sos(sos, x_raw)
            spec_f = np.abs(np.fft.rfft(x_f * win, n=n_fft)) / win_norm
            f0, _ = self._estimate_f0(spec_f, freqs, f_min, f_max) if rms >= self.config.rms_threshold else (0.0, 0.0)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            active_str = target_string_info or (
                self._find_nearest_string(f0) if f0 > 0 else self.get_string_info(self.config.target_string)
            )
            f_ref = float(active_str["freq"])
            if f0 > 0:
                diff_hz = f0 - f_ref
                pct_err = abs(diff_hz) / f_ref * 100.0
                cents = 1200.0 * math.log2(max(f0, 1.0) / f_ref)
                in_tune = abs(cents) <= 5.0 if self.config.tolerance_mode == "cents_5" else abs(diff_hz) <= 1.5
                fhr_db = self._compute_fhr_db(spec_f, freqs, f0)
                status = "in_tune" if in_tune else ("too_low" if diff_hz < 0 else "too_high")
            else:
                diff_hz, pct_err, cents, fhr_db, status = 0.0, 0.0, 0.0, 0.0, "silence"

            rf, rdb = self.compute_filter_response(sos, fs, max_freq=1000.0, n_points=160)
            sf, sm = self._downsample_spectrum(freqs, spec_f, max_plot_hz=1000.0, spec_bins=180)
            if not resp_freqs:
                resp_freqs = rf
            if not spec_freqs:
                spec_freqs = sf

            results[fam] = {
                "family": fam,
                "name": meta["family_name"],
                "label": meta["label"],
                "order": meta["order"],
                "detected_freq": round(f0, 3),
                "target_freq": round(f_ref, 2),
                "string_note": active_str["note"],
                "diff_hz": round(diff_hz, 3),
                "cents": round(cents, 2),
                "percent_error": round(pct_err, 4),
                "fhr_db": fhr_db,
                "elapsed_ms": round(elapsed_ms, 2),
                "status": status,
                "mag_db": rdb,
                "spectrum": sm,
            }

        return {
            "rms": round(rms, 5),
            "resp_freqs": resp_freqs,
            "spec_freqs": spec_freqs,
            "families": results,
        }

    def run_benchmark(
        self,
        harmonic_boost: float = 1.4,
        noise_level: float = 0.04,
        spurious_740hz: float = 0.70,
        hum_60hz: float = 0.0,
    ) -> Dict[str, object]:
        """
        Executa benchmark comparativo Butterworth vs Chebyshev I vs Chebyshev II
        em todas as 6 cordas da afinação atual sob condições idênticas de sinal.
        """
        fs = int(self.config.sample_rate)
        rows: List[Dict[str, object]] = []
        agg: Dict[str, Dict[str, List[float]]] = {
            fam: {"err": [], "fhr": [], "ms": []} for fam in ("butterworth", "cheby1", "cheby2")
        }

        for s in self.get_strings():
            sig = synthesize_guitar_note(
                fundamental_hz=float(s["freq"]),
                fs=fs,
                duration_s=0.25,
                harmonic_boost=harmonic_boost,
                noise_level=noise_level,
                hum_60hz=hum_60hz,
                spurious_740hz=spurious_740hz,
                seed=100 + int(s["number"]),
            )
            cmp_res = self.compare_families(sig, fs=fs, target_string_info=s)
            fams = cmp_res["families"]  # type: ignore[assignment]
            row = {
                "string_number": s["number"],
                "note": s["note"],
                "target_freq": s["freq"],
                "butterworth": {
                    "detected_freq": fams["butterworth"]["detected_freq"],
                    "percent_error": fams["butterworth"]["percent_error"],
                    "fhr_db": fams["butterworth"]["fhr_db"],
                    "elapsed_ms": fams["butterworth"]["elapsed_ms"],
                },
                "cheby1": {
                    "detected_freq": fams["cheby1"]["detected_freq"],
                    "percent_error": fams["cheby1"]["percent_error"],
                    "fhr_db": fams["cheby1"]["fhr_db"],
                    "elapsed_ms": fams["cheby1"]["elapsed_ms"],
                },
                "cheby2": {
                    "detected_freq": fams["cheby2"]["detected_freq"],
                    "percent_error": fams["cheby2"]["percent_error"],
                    "fhr_db": fams["cheby2"]["fhr_db"],
                    "elapsed_ms": fams["cheby2"]["elapsed_ms"],
                },
            }
            rows.append(row)
            for fam in ("butterworth", "cheby1", "cheby2"):
                agg[fam]["err"].append(float(fams[fam]["percent_error"]))
                agg[fam]["fhr"].append(float(fams[fam]["fhr_db"]))
                agg[fam]["ms"].append(float(fams[fam]["elapsed_ms"]))

        summary = {
            fam: {
                "mean_error_pct": round(float(np.mean(agg[fam]["err"])), 4),
                "max_error_pct": round(float(np.max(agg[fam]["err"])), 4),
                "mean_fhr_db": round(float(np.mean(agg[fam]["fhr"])), 2),
                "mean_ms": round(float(np.mean(agg[fam]["ms"])), 2),
            }
            for fam in ("butterworth", "cheby1", "cheby2")
        }

        return {
            "order": self.config.butterworth_order,
            "cheby_rp_db": self.config.cheby_rp_db,
            "cheby_rs_db": self.config.cheby_rs_db,
            "window_type": self.config.window_type,
            "detector_method": self.config.detector_method,
            "rows": rows,
            "summary": summary,
        }

    # ------------------------------------------------------------------
    # Análise completa de um bloco de áudio (para o afinador em tempo real)
    # ------------------------------------------------------------------

    def analyze(self, samples: np.ndarray, fs: Optional[int] = None) -> Dict[str, object]:
        fs = int(fs or self.config.sample_rate)
        x = np.asarray(samples, dtype=np.float64).ravel()
        if x.size < 256:
            raise ValueError("Bloco de áudio muito curto para análise espectral.")

        x_raw = x - np.mean(x)
        rms = float(np.sqrt(np.mean(x_raw ** 2)))

        target_info = (
            None if self.config.auto_mode else self.get_string_info(self.config.target_string)
        )
        sos, filter_meta = self.design_filter_chain(target_info, fs)
        x_iir = self._apply_sos(sos, x_raw)
        x_filt, dn_stats = self._denoise(x_iir, fs)

        n = x_raw.size
        win = self._get_window(n)
        win_norm = float(np.sum(win)) / 2.0
        n_fft = int(2 ** math.ceil(math.log2(n * max(1, self.config.zero_pad_factor))))

        spec_raw = np.abs(np.fft.rfft(x_raw * win, n=n_fft)) / win_norm
        spec_iir = np.abs(np.fft.rfft(x_iir * win, n=n_fft)) / win_norm
        spec_filt = (
            np.abs(np.fft.rfft(x_filt * win, n=n_fft)) / win_norm if dn_stats["enabled"] else spec_iir
        )
        freqs = np.fft.rfftfreq(n_fft, d=1.0 / fs)
        dn_report = self._denoiser_report(dn_stats, spec_iir, spec_filt, freqs, filter_meta)

        if (not self.config.auto_mode) and target_info is not None:
            f_ref_search = float(target_info["freq"])
            f_min = max(55.0, f_ref_search * 0.65)
            f_max = min(500.0, f_ref_search * 1.48)
        else:
            f_min, f_max = 62.0, 420.0

        wave_len = min(320, n)
        wave_step = max(1, n // wave_len)
        time_ms = [round(i * wave_step * 1000.0 / fs, 2) for i in range(0, n, wave_step)][:wave_len]
        wave_raw = [round(float(v), 4) for v in x_raw[::wave_step][:wave_len]]
        wave_filt = [round(float(v), 4) for v in x_filt[::wave_step][:wave_len]]

        max_plot_hz = 1000.0
        plot_freqs, plot_raw = self._downsample_spectrum(freqs, spec_raw, max_plot_hz, 200)
        _, plot_pre = self._downsample_spectrum(freqs, spec_iir, max_plot_hz, 200)
        _, plot_filt = self._downsample_spectrum(freqs, spec_filt, max_plot_hz, 200)
        resp_freqs, resp_db = self.compute_filter_response(sos, fs, max_freq=max_plot_hz)

        if rms < self.config.rms_threshold:
            active_str = target_info or self.get_string_info(self.config.target_string)
            comparison = self.compare_families(x_raw, fs=fs, target_string_info=active_str)
            return {
                "status": "silence",
                "message": "Toque uma corda...",
                "action_hint": "Aguardando sinal acústico",
                "rms": round(rms, 5),
                "detected_freq": 0.0,
                "target_freq": active_str["freq"],
                "diff_hz": 0.0,
                "cents": 0.0,
                "percent_error": 0.0,
                "string": active_str,
                "auto_mode": self.config.auto_mode,
                "filter": filter_meta,
                "window_type": self.config.window_type,
                "detector_method": self.config.detector_method,
                "tolerance_mode": self.config.tolerance_mode,
                "waveform": {"time_ms": time_ms, "raw": wave_raw, "filtered": wave_filt},
                "spectrum": {"freqs": plot_freqs, "raw": plot_raw, "pre_denoise": plot_pre, "filtered": plot_filt},
                "denoiser": dn_report,
                "filter_response": {"freqs": resp_freqs, "mag_db": resp_db},
                "comparison": comparison,
            }

        f0, _ = self._estimate_f0(spec_filt, freqs, f_min, f_max)

        if self.config.auto_mode:
            active_str = self._find_nearest_string(f0)
            if (
                self.config.filter_mode == "butterworth_dynamic"
                and (active_str["number"] == 6 or float(active_str["freq"]) < 95.0)
            ):
                sos_e2, meta_e2 = self.design_filter_chain(
                    active_str, fs, force_low_e2_cutoff=True
                )
                x_e2_iir = self._apply_sos(sos_e2, x_raw)
                x_e2, dn_e2 = self._denoise(x_e2_iir, fs)
                spec_e2_iir = np.abs(np.fft.rfft(x_e2_iir * win, n=n_fft)) / win_norm
                spec_e2 = (
                    np.abs(np.fft.rfft(x_e2 * win, n=n_fft)) / win_norm if dn_e2["enabled"] else spec_e2_iir
                )
                f0_refined, _ = self._estimate_f0(spec_e2, freqs, 58.0, 115.0)
                if f0_refined > 0:
                    f0 = f0_refined
                    filter_meta = meta_e2
                    resp_freqs, resp_db = self.compute_filter_response(sos_e2, fs, max_freq=max_plot_hz)
                    _, plot_pre = self._downsample_spectrum(freqs, spec_e2_iir, max_plot_hz, 200)
                    _, plot_filt = self._downsample_spectrum(freqs, spec_e2, max_plot_hz, 200)
                    dn_report = self._denoiser_report(dn_e2, spec_e2_iir, spec_e2, freqs, meta_e2)
        else:
            active_str = target_info or self.get_string_info(self.config.target_string)

        f_ref = float(active_str["freq"])
        diff_hz = f0 - f_ref
        percent_error = abs(diff_hz) / f_ref * 100.0
        cents = 1200.0 * math.log2(max(f0, 1.0) / f_ref)

        if self.config.tolerance_mode == "cents_5":
            in_tune = abs(cents) <= 5.0
        else:
            in_tune = abs(diff_hz) <= 1.5

        if in_tune:
            status = "in_tune"
            message = "Corda Afinada!"
            action_hint = "Perfeito • Mantenha a tensão"
        elif diff_hz < 0:
            status = "too_low"
            message = "Abaixo (♭)"
            action_hint = "Aperte a corda"
        else:
            status = "too_high"
            message = "Acima (♯)"
            action_hint = "Afrouxe a corda"

        comparison = self.compare_families(x_raw, fs=fs, target_string_info=active_str)

        return {
            "status": status,
            "message": message,
            "action_hint": action_hint,
            "rms": round(rms, 5),
            "detected_freq": round(f0, 2),
            "target_freq": round(f_ref, 2),
            "diff_hz": round(diff_hz, 2),
            "cents": round(cents, 1),
            "percent_error": round(percent_error, 4),
            "string": active_str,
            "auto_mode": self.config.auto_mode,
            "filter": filter_meta,
            "window_type": self.config.window_type,
            "detector_method": self.config.detector_method,
            "tolerance_mode": self.config.tolerance_mode,
            "waveform": {"time_ms": time_ms, "raw": wave_raw, "filtered": wave_filt},
            "spectrum": {"freqs": plot_freqs, "raw": plot_raw, "pre_denoise": plot_pre, "filtered": plot_filt},
            "denoiser": dn_report,
            "filter_response": {"freqs": resp_freqs, "mag_db": resp_db},
            "comparison": comparison,
        }


def synthesize_guitar_note(
    fundamental_hz: float,
    fs: int = 44100,
    duration_s: float = 0.25,
    harmonic_boost: float = 1.25,
    noise_level: float = 0.04,
    hum_60hz: float = 0.0,
    spurious_740hz: float = 0.0,
    seed: Optional[int] = None,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    n = int(fs * duration_s)
    t = np.arange(n, dtype=np.float64) / fs
    env = np.exp(-1.8 * t)

    sig = 0.48 * np.sin(2.0 * np.pi * fundamental_hz * t)
    sig += (0.34 * harmonic_boost) * np.sin(2.0 * np.pi * (2.0 * fundamental_hz) * t + 0.4)
    sig += (0.24 * harmonic_boost) * np.sin(2.0 * np.pi * (3.0 * fundamental_hz) * t + 1.1)
    sig += (0.14 * harmonic_boost) * np.sin(2.0 * np.pi * (4.0 * fundamental_hz) * t + 2.0)
    sig += (0.08 * harmonic_boost) * np.sin(2.0 * np.pi * (5.0 * fundamental_hz) * t + 0.7)
    sig *= env

    if spurious_740hz > 0.0:
        sig += spurious_740hz * np.sin(2.0 * np.pi * 740.2 * t)
    if hum_60hz > 0.0:
        sig += hum_60hz * np.sin(2.0 * np.pi * 60.0 * t)
    if noise_level > 0.0:
        sig += rng.normal(0.0, noise_level, size=n)

    peak = float(np.max(np.abs(sig)))
    if peak > 0.95:
        sig = sig / peak * 0.92
    return sig
