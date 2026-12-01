"""
Servidor local FastAPI + Server-Sent Events (SSE) para a ponte Python <-> Frontend.
Compatível tanto com execução direta (`python main.py`) quanto empacotado em
executável único via PyInstaller (`sys._MEIPASS`).
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any, Dict

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from backend.audio_manager import AudioManager
from backend.dsp_engine import TUNING_PRESETS


def resolve_frontend_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "frontend"  # type: ignore[attr-defined]
    return Path(__file__).resolve().parent.parent / "frontend"


FRONTEND_DIR = resolve_frontend_dir()


def create_app(start_in_simulator: bool = False) -> FastAPI:
    app = FastAPI(title="Afinador APS — Butterworth vs Chebyshev", version="1.2.0")
    manager = AudioManager()
    if start_in_simulator:
        manager.set_input_mode("simulator")
    else:
        if manager.input_mode == "microphone":
            manager.start_microphone()

    app.state.audio_manager = manager

    @app.on_event("shutdown")
    def _shutdown() -> None:
        manager.stop_microphone()

    @app.get("/")
    def serve_index() -> FileResponse:
        return FileResponse(FRONTEND_DIR / "index.html")

    @app.get("/api/presets")
    def get_presets() -> JSONResponse:
        return JSONResponse(TUNING_PRESETS)

    @app.get("/api/devices")
    def get_devices() -> JSONResponse:
        return JSONResponse({
            "devices": manager.list_input_devices(),
            "status": manager.get_status_snapshot(),
        })

    @app.get("/api/state")
    def get_state() -> JSONResponse:
        return JSONResponse({
            "status": manager.get_status_snapshot(),
            "analysis": manager.get_latest_analysis(),
        })

    @app.post("/api/config")
    async def post_config(request: Request) -> JSONResponse:
        payload: Dict[str, Any] = await request.json()
        snapshot = manager.update_config(payload)
        return JSONResponse({"ok": True, "status": snapshot})

    @app.post("/api/input_mode")
    async def post_input_mode(request: Request) -> JSONResponse:
        payload: Dict[str, Any] = await request.json()
        mode = str(payload.get("mode", "simulator"))
        device_id = payload.get("device_id")
        if device_id is not None and device_id != "":
            device_id = int(device_id)
        else:
            device_id = None
        res = manager.set_input_mode(mode, device_id=device_id)
        return JSONResponse({**res, "status": manager.get_status_snapshot()})

    @app.post("/api/analyze_pcm")
    async def post_analyze_pcm(request: Request) -> JSONResponse:
        payload: Dict[str, Any] = await request.json()
        samples = payload.get("samples") or []
        sample_rate = int(payload.get("sample_rate", 48000))
        if len(samples) < 256:
            return JSONResponse({"ok": False, "error": "Bloco PCM insuficiente"}, status_code=400)
        analysis = await asyncio.to_thread(manager.push_external_pcm, samples, sample_rate)
        return JSONResponse({"ok": True, "analysis": analysis})

    @app.post("/api/simulator")
    async def post_simulator(request: Request) -> JSONResponse:
        payload: Dict[str, Any] = await request.json()
        sim = manager.update_simulator(payload)
        return JSONResponse({"ok": True, "simulator": sim})

    @app.post("/api/benchmark")
    async def post_benchmark() -> JSONResponse:
        """Executa benchmark Butterworth vs Chebyshev I vs Chebyshev II nas 6 cordas."""
        result = manager.run_benchmark()
        return JSONResponse({"ok": True, "benchmark": result})

    @app.get("/api/stream")
    async def stream_analysis(request: Request) -> StreamingResponse:
        async def event_generator():
            while True:
                if await request.is_disconnected():
                    break
                # IIR ×4 + denoiser STFT ≈ 15 ms por quadro: roda fora do event loop
                data = await asyncio.to_thread(manager.get_latest_analysis)
                yield f"data: {json.dumps(data, ensure_ascii=False)}\n\n"
                await asyncio.sleep(0.08)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")
    return app
