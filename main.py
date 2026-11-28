"""
Ponto de entrada da aplicação desktop — Afinador de Violão APS.

Inicia o servidor local FastAPI em uma porta livre e abre a interface em janela
desktop nativa via PyWebView. Caso o PyWebView (ou WebKit2/GTK no Linux) não
esteja instalado, abre automaticamente em modo aplicativo (--app) no Chromium/
Chrome/Edge ou no navegador padrão do sistema.
"""

from __future__ import annotations

import argparse
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser

import uvicorn

from backend.server import create_app


class _ThreadedUvicornServer(uvicorn.Server):
    """Permite executar o Uvicorn em uma thread secundária sem registrar sinais do SO."""

    def install_signal_handlers(self) -> None:
        return None


def _find_free_port(preferred: int = 8765) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", preferred))
            return preferred
        except OSError:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])


def _wait_for_server(host: str, port: int, timeout_s: float = 6.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.2)
            if s.connect_ex((host, port)) == 0:
                return True
        time.sleep(0.1)
    return False


def _open_browser_app_mode(url: str) -> None:
    """Fallback elegante: abre janela sem barras no Chromium/Chrome/Edge ou navegador padrão."""
    candidates = [
        "google-chrome",
        "chromium",
        "chromium-browser",
        "microsoft-edge",
        "brave-browser",
    ]
    for exe in candidates:
        path = shutil.which(exe)
        if path:
            try:
                subprocess.Popen(
                    [path, f"--app={url}", "--window-size=1180,800"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                return
            except Exception:
                pass
    webbrowser.open(url)


def main() -> None:
    parser = argparse.ArgumentParser(description="Afinador de Violão Desktop (Python + APS/Butterworth)")
    parser.add_argument("--port", type=int, default=8765, help="Porta local preferencial (padrão: 8765)")
    parser.add_argument("--simulator", action="store_true", help="Iniciar diretamente no modo Simulador APS")
    parser.add_argument("--browser", action="store_true", help="Abrir no navegador em vez de PyWebView")
    parser.add_argument("--headless", action="store_true", help="Apenas subir o servidor HTTP (sem abrir janela)")
    args = parser.parse_args()

    host = "127.0.0.1"
    port = _find_free_port(args.port)
    url = f"http://{host}:{port}"

    app = create_app(start_in_simulator=args.simulator)
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = _ThreadedUvicornServer(config)

    server_thread = threading.Thread(target=server.run, daemon=True)
    server_thread.start()

    if not _wait_for_server(host, port):
        print("Erro: o servidor local não iniciou a tempo.", file=sys.stderr)
        sys.exit(1)

    print(f"Afinador APS em execução em: {url}")

    if args.headless:
        try:
            while server_thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            server.should_exit = True
        return

    if not args.browser:
        try:
            import webview  # type: ignore

            webview.create_window(
                title="Afinador APS — Violão (Butterworth + FFT)",
                url=url,
                width=1180,
                height=800,
                min_size=(960, 680),
                background_color="#0b0d10",
            )
            webview.start()
            server.should_exit = True
            return
        except Exception as exc:
            print(f"Aviso: PyWebView indisponível ({exc}). Abrindo em modo janela do navegador...")

    _open_browser_app_mode(url)
    print("Pressione Ctrl+C no terminal para encerrar o afinador.")
    try:
        while server_thread.is_alive():
            time.sleep(0.5)
    except KeyboardInterrupt:
        server.should_exit = True


if __name__ == "__main__":
    main()
