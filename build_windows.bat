@echo off
setlocal
echo === Compilando executavel Windows (AfinadorAPS.exe) ===

if not exist ".venv" (
    python -m venv .venv
)

call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r requirements.txt pyinstaller

pyinstaller --clean --noconfirm AfinadorAPS.spec

echo.
echo Executavel Windows gerado com sucesso em: %CD%\dist\AfinadorAPS.exe
pause
