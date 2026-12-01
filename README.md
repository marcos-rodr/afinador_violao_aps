# Afinador de Violão Desktop — APS (Butterworth vs. Chebyshev + FFT)

Aplicação desktop multiplataforma para afinação de violão e análise em tempo real de **Análise e Processamento de Sinais (APS)**, desenvolvida em **Python** (motor DSP em NumPy/SciPy, servidor **FastAPI + SSE**, captura via **PortAudio/sounddevice** e janela nativa **PyWebView**) com interface **HTML5/CSS3/JS + Canvas 2D**.

Além do afinador cromático/por corda no estilo *GuitarTuna*, o aplicativo inclui um **Laboratório APS**, um **comparador simultâneo entre filtros IIR (Butterworth, Chebyshev Tipo I e Chebyshev Tipo II)** com benchmark automatizado nas 6 cordas e uma aba de **Base Teórica**.

> Documentação técnica detalhada da arquitetura, pipeline DSP e endpoints HTTP/SSE disponível em [`docs/ARQUITETURA_E_API.md`](docs/ARQUITETURA_E_API.md).

---

## Principais Recursos

- **Afinador em Tempo Real (Aba `Afinador`)**:
  - Headstock interativo em SVG com 6 tarraxas clicáveis e tom de referência sintetizado via Web Audio API.
  - Modo **AUTO** (identifica automaticamente a corda mais próxima pela distância logarítmica em frequência) ou seleção manual por corda.
  - 3 afinações pré-configuradas: **Standard** (`E2 A2 D3 G3 B3 E4`), **Drop D** (`D2 A2 D3 G3 B3 E4`) e **Meio Tom Abaixo / Eb** (`Eb2 Ab2 Db3 Gb3 Bb3 Eb4`).
  - Medidor visual com agulha, indicação de direção (`Abaixo / Aperte a corda` ou `Acima / Afrouxe a corda`), nível RMS (VU) e telemetria (`f₀` detectada, alvo, desvio em Hz/cents e erro percentual).
- **Laboratório APS (Aba `Laboratório APS`)**:
  - Gráficos em tempo real no Canvas 2D: sinal no domínio do tempo (`x[n]` bruto vs. `y[n]` filtrado), espectro FFT (`|X(f)|` vs. `|Y(f)|` em `0–1000 Hz`) e resposta em frequência do filtro (`20·log₁₀|H(e^{jω})|` em dB).
  - Controles ao vivo de família de filtro, estratégia de corte, ordem (`1ª`, `2ª`, `4ª`, `6ª`), parâmetros `Rp` (Chebyshev I) e `Rs` (Chebyshev II), filtro **Notch 60 Hz**, janela espectral, estimador de fundamental (`HPS + FFT Parabólica` ou `Pico FFT Direto`) e critério de tolerância (`±1.5 Hz` ou `±5 cents`).
  - **Gerador Sintético de Corda** integrado para testes sem microfone (com controle de desafinação em cents, reforço de harmônicos, ruído branco gaussiano, zumbido de 60 Hz, componente espúria em `740.2 Hz` e varredura automática).
- **Definição do corte selecionável** (`Corte em −3 dB` ou `Corte nominal (SciPy)`), para que a comparação entre famílias use o mesmo ponto de corte (veja [Definição do corte](#definição-do-corte)).
- **Comparação Butterworth vs. Chebyshev (Aba `Butt vs Cheby`)**:
  - Processa o **mesmo bloco de entrada `x[n]`** simultaneamente pelos três filtros IIR na mesma ordem `N`, exibindo frequência detectada, erro percentual, desvio em cents, **Rejeição Harmônica (`FHR dB`)** e tempo de execução em ms.
  - Benchmark automatizado nas 6 cordas com exportação dos resultados para **CSV**.
- **Captura de Áudio Resiliente (Linux e Windows)**:
  - Negociação automática de taxa de amostragem (`48000`, `44100`, `32000`, `22050`, `16000 Hz`), canais (mono/estéreo) e prioridade para dispositivos virtuais no Linux (`pipewire`, `pulse`, `default`) antes de dispositivos ALSA diretos (`hw:*`).
  - **Fallback automático via Web Audio API (`getUserMedia`)**: caso o PortAudio não consiga abrir o microfone, o navegador/WebView captura o áudio diretamente e envia os quadros PCM para `/api/analyze_pcm`.

---

## Base Teórica de APS Implementada

O motor DSP ([`backend/dsp_engine.py`](backend/dsp_engine.py)) combina conceitos de **Ingle & Proakis (*Digital Signal Processing Using MATLAB*, Caps. 7 e 8)** com a metodologia de **Hasan & Islam (2022)** (*Development of an acoustic guitar tuner and graphical user interface (GUI) using MATLAB*):

1. **Filtragem IIR Digital (Transformação Bilinear, Seções de Segunda Ordem `SOS`, fase zero via `scipy.signal.sosfiltfilt`)**:
   - **Passa-altas anti-DC / subsônico**: Butterworth 2ª ordem em `fc = 50 Hz`.
   - **Passa-baixas Dinâmico (`butterworth_dynamic`)**:
     - Cordas 1 a 5 (`E4`, `B3`, `G3`, `D3`, `A2`): LPF com `fc = 500 Hz` (ordem configurável).
     - Corda 6 (`E2 = 82.41 Hz` ou `< 95 Hz`): LPF dedicado de no mínimo **4ª ordem com `fc = 100 Hz`** para isolar a fundamental dos harmônicos superiores.
   - **Modo Passa-Faixa Adaptativo (`butterworth_bandpass`)**: banda `[0.72·f_ref, 1.38·f_ref]` por corda (ou `65–480 Hz` no modo automático).
   - **Filtro Notch 60 Hz opcional**: `iirnotch` (`Q = 25.0`) para rejeição de zumbido da rede elétrica.
   - **Comparação de Famílias**: `Butterworth` (maximamente plano), `Chebyshev Tipo I` (ripple configurável `Rp` na banda passante, transição mais íngreme) e `Chebyshev Tipo II` (banda passante plana com zeros de transmissão e atenuação `Rs` na rejeição).
2. **Janelamento Espectral**: `Hann` (padrão), `Hamming`, `Blackman` e `Retangular`.
3. **Estimação de `f₀`**: FFT real (`rfft`) com *zero-padding* `4×`, **Harmonic Product Spectrum (HPS)** de 3 ordens (`hps_fft`) e **interpolação parabólica em escala logarítmica (dB)** para resolução sub-bin.

### Definição do corte

No SciPy, o parâmetro `Wn` tem um significado diferente em cada família:

| Família | Significado de `Wn` | Ganho em `Wn` |
| :--- | :--- | :--- |
| Butterworth | Ponto de meia potência | `-3 dB` |
| Chebyshev I | Fim da banda passante | `-Rp` |
| Chebyshev II | Início da banda de rejeição | `-Rs` |

O seletor **Definição do corte** (parâmetro `cutoff_mode`) oferece dois modos:

- **Corte em −3 dB** (`equivalent_3db`, padrão): calcula o `Wn` de cada família para que o ganho seja `-3 dB` na frequência pedida. As diferenças observadas vêm da forma da resposta, e não de cortes diferentes. É o modo indicado para comparar os filtros.
- **Corte nominal (SciPy)** (`nominal_scipy`): mantém o projeto original, útil para mostrar o efeito das convenções do SciPy. O Chebyshev II usa ainda os fatores `1.15` (500 Hz), `1.35` (100 Hz) e `0.85`/`1.15` (bordas do passa-faixa). Com `N = 4`, `Rp = 1 dB` e `Rs = 40 dB`, o corte "de 500 Hz" fica em cerca de `500`, `526` e `286 Hz` para Butterworth, Chebyshev I e Chebyshev II.

O valor de `-3 dB` refere-se a **uma passada** do filtro, que é também a resposta exibida no gráfico `|H(f)|`. O `sosfiltfilt` aplica o filtro duas vezes (ida e volta), então a atenuação efetiva é o dobro em dB: `-6 dB` no ponto de corte, igual para as três famílias no modo **Corte em −3 dB**.

---

## Estrutura do Projeto

```text
afinador_violao_aps/
├── main.py                              # Ponto de entrada desktop (Uvicorn + PyWebView / fallback navegador)
├── requirements.txt                     # Dependências Python de execução
├── AfinadorAPS.spec                     # Especificação PyInstaller (executável único Linux/Windows)
├── build_linux.sh                       # Script de build local no Linux + atalho .desktop
├── build_windows.bat                    # Script de build local no Windows (.exe)
├── backend/
│   ├── __init__.py
│   ├── dsp_engine.py                    # Motor APS: filtros IIR, FFT/HPS, métricas, benchmark e síntese
│   ├── audio_manager.py                 # Captura PortAudio/sounddevice, fallback WebAudio PCM e simulador
│   └── server.py                        # API FastAPI + Server-Sent Events (/api/stream) + arquivos estáticos
├── frontend/
│   ├── index.html                       # Layout das 4 abas (Afinador, Lab APS, Comparação, Base Teórica)
│   ├── styles.css                       # Tema escuro responsivo
│   └── app.js                           # Cliente SSE, Canvas 2D, WebAudio fallback e controles interativos
├── tests/
│   └── test_dsp_engine.py               # Testes unitários do motor DSP e endpoints FastAPI
├── docs/
│   └── ARQUITETURA_E_API.md             # Documentação técnica detalhada da arquitetura e API REST/SSE
└── .github/
    └── workflows/
        └── build-executables.yml        # Workflow CI para compilar binários Linux e Windows no GitHub Actions
```

---

## Execução em Modo Desenvolvimento

### Pré-requisitos
- **Python 3.10+**
- No Linux (Debian/Ubuntu/Linux Mint), bibliotecas de sistema para PortAudio e PyWebView:
  ```bash
  sudo apt update
  sudo apt install -y libportaudio2 python3-venv python3-gi gir1.2-webkit2-4.1
  ```

### Instalação e Execução

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

Modos de inicialização disponíveis em `main.py`:

```bash
python main.py              # Abre a janela desktop nativa (PyWebView, ou fallback para navegador)
python main.py --simulator  # Inicia diretamente no modo Simulador APS (ideal sem microfone)
python main.py --browser    # Abre em modo aplicativo (--app) no Chrome/Chromium/Edge ou navegador padrão
python main.py --headless   # Sobe apenas o servidor FastAPI local (sem abrir janela)
python main.py --port 8765  # Define a porta local preferencial (padrão: 8765)
```

---

## Testes Automatizados

Os testes em [`tests/test_dsp_engine.py`](tests/test_dsp_engine.py) validam:
- Erro `< 0.2%` nas 6 cordas padrão para Butterworth, Chebyshev I e Chebyshev II.
- Aplicação do corte dedicado de `100 Hz` (ordem >= 4) na corda 6 (`E2`).
- Corte de `-3 dB` a menos de `1%` do alvo no modo `equivalent_3db`, para cada família, ordem e tipo de filtro.
- Preservação do projeto original no modo `nominal_scipy`.
- Endpoints `/api/config`, `/api/benchmark` e fallback WebAudio em `48 kHz` via `/api/analyze_pcm`.

Para executar os testes (requer `httpx` instalado para o `fastapi.testclient.TestClient`):

```bash
pip install httpx
python -m unittest discover -s tests -v
```

---

## Como Gerar os Executáveis (Linux e Windows)

### 1. Linux (Linux Mint / Ubuntu)
```bash
chmod +x build_linux.sh
./build_linux.sh
```
Gera o executável em `dist/AfinadorAPS` e cria um atalho `.desktop` em `~/.local/share/applications/afinador-aps.desktop`.

### 2. Windows 10/11 (`.exe`)
```bat
build_windows.bat
```
Gera o executável em `dist\AfinadorAPS.exe`.

### 3. Compilação Automática via GitHub Actions
O workflow [`.github/workflows/build-executables.yml`](.github/workflows/build-executables.yml) compila automaticamente os artefatos **`AfinadorAPS-Linux`** e **`AfinadorAPS-Windows`** a cada `push` nas branches `main` ou `master` (ou sob demanda via `workflow_dispatch`).
