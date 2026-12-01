"""
Denoiser de saída — *spectral gate* STFT aplicado sobre y[n], a saída do filtro IIR.

Posição na cadeia:

    x[n] → HPF 50 Hz → IIR (Butterworth | Chebyshev I | Chebyshev II) → y[n]
         → **Denoiser** → y_d[n] → janela w[n] → FFT (amostras da DTFT) → HPS → f0

Como funciona (por quadro STFT m e bin k):

1. Y(m, k) = STFT{y[n]} com janela Hann e 75 % de sobreposição (COLA → ISTFT
   reconstrói y[n] exatamente quando nenhum bin é atenuado).
2. Piso de ruído local N(m, k): percentil 20 de |Y| numa vizinhança de ±100 Hz.
   Harmônicos são estreitos (lóbulo principal) e não "puxam" o percentil.
3. Limiar T(m, k) = max( N + δ ,  pico_do_quadro − R )   [em dB]
     - δ (threshold_db): margem acima do piso; remove ruído entre harmônicos.
     - R (range_db): faixa dinâmica útil; o que estiver mais de R dB abaixo do
       componente mais forte do quadro é tratado como sinal indesejado.
4. Ganho suave G(m, k) ∈ [−reduction_db, 0] dB (sigmoide de 2 dB em torno de T),
   suavizado em 3 bins para evitar *musical noise*; y_d = ISTFT{G · Y}.

Relação com o filtro IIR (resumo): o IIR fixa a banda de rejeição com atenuação
finita A_IIR(f). O denoiser não tem H(e^{jω}) fixo — é um ganho adaptativo e não
linear. Tudo o que o IIR já empurrou abaixo do limiar T recebe mais
`reduction_db` de atenuação, então a rejeição efetiva passa a ser
≈ A_IIR(f) + reduction_db nesses pontos. Resíduos fortes que o IIR deixou acima de
T (ex.: Butterworth de ordem baixa perto do corte) continuam passando: o denoiser
reforça um bom filtro, mas não o substitui.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Optional, Sequence, Tuple
import math

import numpy as np
from scipy import ndimage, signal

_EPS = 1e-12


@dataclass(frozen=True)
class DenoiserParams:
    enabled: bool = True
    threshold_db: float = 12.0  # δ: margem acima do piso de ruído local
    range_db: float = 30.0  # R: faixa dinâmica abaixo do pico do quadro
    reduction_db: float = 30.0  # atenuação extra aplicada aos bins reprovados
    floor_percentile: float = 20.0
    floor_halfwidth_hz: float = 100.0
    knee_db: float = 2.0
    stats_max_hz: float = 1000.0  # % de bins atenuados medido só na faixa musical exibida


def _stft_size(fs: int, n: int) -> int:
    """~93 ms de janela (4096 @ 44.1/48 kHz), limitada a n/2 para blocos curtos."""
    target = 2 ** int(round(math.log2(0.093 * fs)))
    cap = 2 ** int(math.log2(max(64, n // 2)))
    return max(64, min(target, cap))


def spectral_gate(
    y: np.ndarray,
    fs: int,
    params: Optional[DenoiserParams] = None,
) -> Tuple[np.ndarray, Dict[str, object]]:
    """Aplica o spectral gate em y[n]. Retorna (y_d[n], estatísticas)."""
    p = params or DenoiserParams()
    y = np.asarray(y, dtype=np.float64).ravel()
    base_stats: Dict[str, object] = {
        "enabled": p.enabled,
        "threshold_db": p.threshold_db,
        "range_db": p.range_db,
        "reduction_db": p.reduction_db,
        "gated_pct": 0.0,
    }
    if not p.enabled or y.size < 128:
        return y, base_stats

    nper = _stft_size(int(fs), y.size)
    nover = 3 * nper // 4
    freqs, _, Y = signal.stft(y, fs=fs, window="hann", nperseg=nper, noverlap=nover)
    mag = np.abs(Y) + _EPS

    df = float(freqs[1] - freqs[0])
    width = max(3, int(2.0 * p.floor_halfwidth_hz / df) | 1)
    floor = ndimage.percentile_filter(mag, p.floor_percentile, size=(width, 1), mode="nearest")

    level_db = 20.0 * np.log10(mag)
    thresh_db = np.maximum(
        20.0 * np.log10(floor) + p.threshold_db,
        level_db.max(axis=0, keepdims=True) - p.range_db,
    )
    # Ganho suave (sigmoide) entre −reduction_db e 0 dB
    knee = max(0.1, p.knee_db)
    open_frac = 1.0 / (1.0 + np.exp(-(level_db - thresh_db) / knee))
    gain = 10.0 ** (-p.reduction_db * (1.0 - open_frac) / 20.0)
    gain = ndimage.uniform_filter1d(gain, size=3, axis=0, mode="nearest")

    _, y_d = signal.istft(Y * gain, fs=fs, window="hann", nperseg=nper, noverlap=nover)
    y_d = np.asarray(y_d[: y.size], dtype=np.float64)
    if y_d.size < y.size:  # segurança: nunca devolver bloco mais curto
        y_d = np.pad(y_d, (0, y.size - y_d.size))

    stats = dict(base_stats)
    band = freqs <= p.stats_max_hz
    stats["gated_pct"] = round(float(np.mean(gain[band] < 10.0 ** (-3.0 / 20.0)) * 100.0), 1)
    stats["stft_size"] = nper
    return y_d, stats


def band_energy_change_db(
    pre_mag: np.ndarray,
    post_mag: np.ndarray,
    freqs: np.ndarray,
    passband_hz: Sequence[float],
) -> Dict[str, Optional[float]]:
    """
    Compara |Y(f)| (saída do IIR) com |Y_d(f)| (saída do denoiser).

    - stopband_extra_db: atenuação extra na banda de rejeição superior
      (f > f_hi, onde ficam harmônicos altos, tons espúrios e chiado)
      = 10·log10(E_rej(Y) / E_rej(Y_d)). A região abaixo do passa-altas não
      entra: ali domina o vazamento da janela da própria fundamental, que
      nenhum estágio de saída consegue remover.
    - passband_removed_db: energia removida dentro de [f_lo, f_hi] (ruído
      entre harmônicos); valores pequenos indicam que a nota foi preservada.
    """
    if not passband_hz or len(passband_hz) < 2:
        return {"stopband_extra_db": None, "passband_removed_db": None}
    lo, hi = float(passband_hz[0]), float(passband_hz[-1])
    pre_p = np.asarray(pre_mag, dtype=np.float64) ** 2
    post_p = np.asarray(post_mag, dtype=np.float64) ** 2
    stop = freqs > hi
    passb = (freqs >= lo) & (freqs <= hi)

    def _ratio_db(mask: np.ndarray) -> float:
        a = float(np.sum(pre_p[mask])) + 1e-30
        b = float(np.sum(post_p[mask])) + 1e-30
        return round(10.0 * math.log10(a / b), 2)

    return {"stopband_extra_db": _ratio_db(stop), "passband_removed_db": _ratio_db(passb)}
