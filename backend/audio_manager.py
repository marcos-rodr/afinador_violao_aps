"""
Gerenciador de captura de áudio em tempo real (`sounddevice` / PortAudio +
fallback WebAudio PCM via navegador) e modo Simulador APS.
"""

from __future__ import annotations

import threading
import time
from typing import Dict, List, Optional, Tuple
import numpy as np

from backend.dsp_engine import DSPConfig, GuitarDSPEngine, synthesize_guitar_note

try:
    import sounddevice as sd  # type: ignore
    HAS_SOUNDDEVICE = True
except Exception:
    sd = None
    HAS_SOUNDDEVICE = False


class AudioManager:
    def __init__(self, sample_rate: int = 44100, buffer_size: int = 8192) -> None:
        self.sample_rate = sample_rate
        self.buffer_size = buffer_size
        self.engine = GuitarDSPEngine(DSPConfig(sample_rate=sample_rate))

        self._lock = threading.Lock()
        self._ring = np.zeros(buffer_size, dtype=np.float64)
        self._stream = None
        self._running_mic = False
        self._device_id: Optional[int] = None
        self._active_device_name: Optional[str] = None
        self._mic_error: Optional[str] = None
        self._webaudio_active: bool = False

        self.input_mode: str = "microphone" if HAS_SOUNDDEVICE else "simulator"

        self.sim_params: Dict[str, object] = {
            "active": True,
            "string_number": 2,
            "detune_cents": -24.0,
            "harmonic_boost": 1.25,
            "noise_level": 0.035,
            "hum_60hz": 0.0,
            "spurious_740hz": 0.55,
            "sweep_enabled": False,
        }
        self._sim_t0 = time.monotonic()

    def list_input_devices(self) -> List[Dict[str, object]]:
        if not HAS_SOUNDDEVICE or sd is None:
            return []
        devices: List[Dict[str, object]] = []
        try:
            default_in = None
            if isinstance(sd.default.device, (list, tuple)) and len(sd.default.device) > 0:
                default_in = sd.default.device[0]
            elif isinstance(sd.default.device, int):
                default_in = sd.default.device

            for idx, dev in enumerate(sd.query_devices()):
                if int(dev.get("max_input_channels", 0)) > 0:
                    devices.append({
                        "id": idx,
                        "name": str(dev["name"]),
                        "channels": int(dev["max_input_channels"]),
                        "default_samplerate": int(round(float(dev.get("default_samplerate", 44100)))),
                        "is_default": idx == default_in,
                    })
        except Exception as exc:
            self._mic_error = str(exc)
        return devices

    def _build_candidate_devices(self, requested_id: Optional[int]) -> List[Dict[str, object]]:
        all_devs = self.list_input_devices()
        if not all_devs:
            return []

        if requested_id is not None:
            matched = [d for d in all_devs if d["id"] == requested_id]
            others = [d for d in all_devs if d["id"] != requested_id]
            return matched + others

        # Prioriza pipewire -> pulse -> default -> DMIC (hw:0,6/7) -> padrão do SO -> hw:0,0 por último
        def _priority(d: Dict[str, object]) -> Tuple[int, int]:
            name = str(d["name"]).lower()
            if "pipewire" in name:
                return (0, int(d["id"]))
            if "pulse" in name:
                return (1, int(d["id"]))
            if name == "default" or "default" in name:
                return (2, int(d["id"]))
            if "dmic" in name or "hw:0,6" in name or "hw:0,7" in name:
                return (3, int(d["id"]))
            if d.get("is_default"):
                return (4, int(d["id"]))
            if "hw:0,0" in name:
                return (6, int(d["id"]))
            return (5, int(d["id"]))

        return sorted(all_devs, key=_priority)

    def _try_open_stream(
        self,
        dev_id: Optional[int],
        dev_name: str,
        default_sr: int,
        max_channels: int,
    ) -> Tuple[bool, Optional[str]]:
        assert sd is not None
        candidate_srs: List[int] = []
        for sr in (default_sr, 48000, 44100, 32000, 22050, 16000):
            if sr >= 8000 and sr not in candidate_srs:
                candidate_srs.append(sr)

        candidate_channels = [1]
        if max_channels >= 2:
            candidate_channels.append(2)

        last_err: Optional[str] = None

        for sr in candidate_srs:
            for ch in candidate_channels:
                for blk in (1024, 0):
                    try:
                        def _callback(indata, frames, time_info, status):  # noqa: ARG001
                            if indata.ndim == 2 and indata.shape[1] > 1:
                                mono = np.mean(indata, axis=1, dtype=np.float64)
                            else:
                                mono = np.asarray(indata[:, 0], dtype=np.float64)
                            with self._lock:
                                n = len(mono)
                                if n >= self.buffer_size:
                                    self._ring[:] = mono[-self.buffer_size :]
                                else:
                                    self._ring[:-n] = self._ring[n:]
                                    self._ring[-n:] = mono

                        stream = sd.InputStream(
                            samplerate=sr,
                            channels=ch,
                            dtype="float32",
                            blocksize=blk,
                            device=dev_id,
                            callback=_callback,
                        )
                        stream.start()
                        with self._lock:
                            self._stream = stream
                            self.sample_rate = sr
                            self.engine.config.sample_rate = sr
                            self._ring = np.zeros(self.buffer_size, dtype=np.float64)
                            self._running_mic = True
                            self._webaudio_active = False
                            self._device_id = dev_id
                            self._active_device_name = f"{dev_name} ({sr} Hz, {ch}ch)"
                            self._mic_error = None
                            self.input_mode = "microphone"
                        return True, None
                    except Exception as exc:
                        last_err = str(exc)
        return False, last_err

    def start_microphone(self, device_id: Optional[int] = None) -> Dict[str, object]:
        self.stop_microphone()
        self._mic_error = None

        if not HAS_SOUNDDEVICE or sd is None:
            self.input_mode = "simulator"
            self._mic_error = (
                "PortAudio/sounddevice não disponível. Tentando microfone via WebAudio ou use o Simulador APS."
            )
            return {
                "ok": False,
                "error": self._mic_error,
                "webaudio_fallback": True,
                "input_mode": self.input_mode,
            }

        candidates = self._build_candidate_devices(device_id)
        if not candidates:
            ok, err = self._try_open_stream(None, "Padrão do Sistema", 48000, 2)
            if ok:
                return {
                    "ok": True,
                    "input_mode": "microphone",
                    "device_id": self._device_id,
                    "sample_rate": self.sample_rate,
                    "device_name": self._active_device_name,
                }
            self.input_mode = "simulator"
            self._mic_error = (
                f"Nenhum microfone PortAudio encontrado ({err}). Ativando captura WebAudio do navegador."
            )
            return {
                "ok": False,
                "error": self._mic_error,
                "webaudio_fallback": True,
                "input_mode": self.input_mode,
            }

        last_err = ""
        for dev in candidates:
            ok, err = self._try_open_stream(
                dev_id=int(dev["id"]),
                dev_name=str(dev["name"]),
                default_sr=int(dev.get("default_samplerate", 48000)),
                max_channels=int(dev.get("channels", 1)),
            )
            if ok:
                return {
                    "ok": True,
                    "input_mode": "microphone",
                    "device_id": self._device_id,
                    "sample_rate": self.sample_rate,
                    "device_name": self._active_device_name,
                }
            last_err = err or last_err

        self._running_mic = False
        self.input_mode = "simulator"
        self._mic_error = (
            f"PortAudio não abriu o microfone ({last_err}). Tentando captura WebAudio do navegador."
        )
        return {
            "ok": False,
            "error": self._mic_error,
            "webaudio_fallback": True,
            "input_mode": self.input_mode,
        }

    def stop_microphone(self) -> None:
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            except Exception:
                pass
            self._stream = None
        self._running_mic = False
        self._webaudio_active = False

    def set_input_mode(self, mode: str, device_id: Optional[int] = None) -> Dict[str, object]:
        if mode == "microphone":
            return self.start_microphone(device_id)
        if mode == "webaudio":
            self.stop_microphone()
            self._webaudio_active = True
            self.input_mode = "webaudio"
            self._mic_error = None
            return {"ok": True, "input_mode": "webaudio"}
        self.stop_microphone()
        self.input_mode = "simulator"
        self._mic_error = None
        return {"ok": True, "input_mode": "simulator"}

    def push_external_pcm(self, samples: List[float], sample_rate: int) -> Dict[str, object]:
        arr = np.asarray(samples, dtype=np.float64).ravel()
        sr = max(8000, int(sample_rate))
        with self._lock:
            self.sample_rate = sr
            self.engine.config.sample_rate = sr
            self._webaudio_active = True
            self.input_mode = "webaudio"
            self._mic_error = None
            n = arr.size
            if n >= self.buffer_size:
                self._ring[:] = arr[-self.buffer_size :]
            elif n > 0:
                self._ring[:-n] = self._ring[n:]
                self._ring[-n:] = arr
            block = self._ring.copy()

        res = self.engine.analyze(block, fs=sr)
        res["input_mode"] = "webaudio"
        res["mic_error"] = None
        return res

    def update_config(self, payload: Dict[str, object]) -> Dict[str, object]:
        cfg = self.engine.config
        with self._lock:
            if "tuning_preset" in payload:
                cfg.tuning_preset = str(payload["tuning_preset"])
            if "auto_mode" in payload:
                cfg.auto_mode = bool(payload["auto_mode"])
            if "target_string" in payload:
                cfg.target_string = max(1, min(6, int(payload["target_string"])))
            if "filter_family" in payload:
                fam = str(payload["filter_family"])
                if fam in ("butterworth", "cheby1", "cheby2"):
                    cfg.filter_family = fam
            if "filter_mode" in payload:
                cfg.filter_mode = str(payload["filter_mode"])
            if "butterworth_order" in payload:
                cfg.butterworth_order = max(1, min(8, int(payload["butterworth_order"])))
            if "cheby_rp_db" in payload:
                cfg.cheby_rp_db = max(0.05, min(6.0, float(payload["cheby_rp_db"])))
            if "cheby_rs_db" in payload:
                cfg.cheby_rs_db = max(15.0, min(80.0, float(payload["cheby_rs_db"])))
            if "notch_60hz" in payload:
                cfg.notch_60hz = bool(payload["notch_60hz"])
            if "window_type" in payload:
                cfg.window_type = str(payload["window_type"])
            if "detector_method" in payload:
                cfg.detector_method = str(payload["detector_method"])
            if "tolerance_mode" in payload:
                cfg.tolerance_mode = str(payload["tolerance_mode"])
            if "rms_threshold" in payload:
                cfg.rms_threshold = max(0.0005, min(0.2, float(payload["rms_threshold"])))
            if "denoiser_enabled" in payload:
                cfg.denoiser_enabled = bool(payload["denoiser_enabled"])
            if "denoiser_threshold_db" in payload:
                cfg.denoiser_threshold_db = max(3.0, min(30.0, float(payload["denoiser_threshold_db"])))
            if "denoiser_range_db" in payload:
                cfg.denoiser_range_db = max(10.0, min(60.0, float(payload["denoiser_range_db"])))
            if "denoiser_reduction_db" in payload:
                cfg.denoiser_reduction_db = max(0.0, min(60.0, float(payload["denoiser_reduction_db"])))
        return self.get_status_snapshot()

    def update_simulator(self, payload: Dict[str, object]) -> Dict[str, object]:
        with self._lock:
            for key in (
                "active",
                "string_number",
                "detune_cents",
                "harmonic_boost",
                "noise_level",
                "hum_60hz",
                "spurious_740hz",
                "sweep_enabled",
            ):
                if key in payload:
                    self.sim_params[key] = payload[key]
        return dict(self.sim_params)

    def run_benchmark(self) -> Dict[str, object]:
        with self._lock:
            sim = dict(self.sim_params)
        return self.engine.run_benchmark(
            harmonic_boost=float(sim.get("harmonic_boost", 1.4)),
            noise_level=float(sim.get("noise_level", 0.04)),
            spurious_740hz=float(sim.get("spurious_740hz", 0.70)),
            hum_60hz=float(sim.get("hum_60hz", 0.0)),
        )

    def get_status_snapshot(self) -> Dict[str, object]:
        cfg = self.engine.config
        return {
            "input_mode": self.input_mode,
            "has_sounddevice": HAS_SOUNDDEVICE,
            "mic_running": self._running_mic or self._webaudio_active,
            "mic_error": self._mic_error,
            "device_id": self._device_id,
            "device_name": self._active_device_name,
            "config": {
                "sample_rate": cfg.sample_rate,
                "tuning_preset": cfg.tuning_preset,
                "auto_mode": cfg.auto_mode,
                "target_string": cfg.target_string,
                "filter_family": cfg.filter_family,
                "filter_mode": cfg.filter_mode,
                "butterworth_order": cfg.butterworth_order,
                "cheby_rp_db": cfg.cheby_rp_db,
                "cheby_rs_db": cfg.cheby_rs_db,
                "notch_60hz": cfg.notch_60hz,
                "window_type": cfg.window_type,
                "detector_method": cfg.detector_method,
                "tolerance_mode": cfg.tolerance_mode,
                "rms_threshold": cfg.rms_threshold,
                "denoiser_enabled": cfg.denoiser_enabled,
                "denoiser_threshold_db": cfg.denoiser_threshold_db,
                "denoiser_range_db": cfg.denoiser_range_db,
                "denoiser_reduction_db": cfg.denoiser_reduction_db,
            },
            "simulator": dict(self.sim_params),
        }

    def get_latest_analysis(self) -> Dict[str, object]:
        with self._lock:
            mode = self.input_mode
            fs = self.sample_rate
            if (mode == "microphone" and self._running_mic) or (mode == "webaudio" and self._webaudio_active):
                block = self._ring.copy()
            else:
                sim = dict(self.sim_params)
                if not sim.get("active", True):
                    block = np.zeros(self.buffer_size, dtype=np.float64)
                else:
                    s_info = self.engine.get_string_info(int(sim.get("string_number", 2)))
                    f_base = float(s_info["freq"])
                    cents = float(sim.get("detune_cents", 0.0))
                    if sim.get("sweep_enabled", False):
                        elapsed = time.monotonic() - self._sim_t0
                        cents = 35.0 * float(np.sin(elapsed * 0.9))
                    f_sim = f_base * (2.0 ** (cents / 1200.0))
                    block = synthesize_guitar_note(
                        fundamental_hz=f_sim,
                        fs=fs,
                        duration_s=self.buffer_size / fs,
                        harmonic_boost=float(sim.get("harmonic_boost", 1.25)),
                        noise_level=float(sim.get("noise_level", 0.035)),
                        hum_60hz=float(sim.get("hum_60hz", 0.0)),
                        spurious_740hz=float(sim.get("spurious_740hz", 0.0)),
                    )

        result = self.engine.analyze(block, fs=fs)
        result["input_mode"] = self.input_mode
        result["mic_error"] = self._mic_error
        return result
