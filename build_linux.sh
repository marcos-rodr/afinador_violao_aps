#!/usr/bin/env bash
set -euo pipefail

echo "=== Compilando executável Linux (AfinadorAPS) ==="

if [ ! -d ".venv" ]; then
  python3 -m venv .venv
fi

source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt pyinstaller

pyinstaller --clean --noconfirm AfinadorAPS.spec

chmod +x dist/AfinadorAPS
echo ""
echo "Executável Linux gerado com sucesso em: $(pwd)/dist/AfinadorAPS"

# Cria atalho .desktop opcional para o menu do Linux Mint
DESKTOP_FILE="$HOME/.local/share/applications/afinador-aps.desktop"
mkdir -p "$(dirname "$DESKTOP_FILE")"
cat > "$DESKTOP_FILE" << EOF
[Desktop Entry]
Name=Afinador APS (Violão)
Comment=Afinador de Violão com Filtro Butterworth e FFT
Exec=$(pwd)/dist/AfinadorAPS
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Education;
EOF
echo "Atalho criado no menu do sistema: $DESKTOP_FILE"
