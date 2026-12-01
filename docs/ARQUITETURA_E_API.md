# Arquitetura Técnica, Pipeline DSP e API HTTP/SSE

Este documento detalha o funcionamento interno do **Afinador de Violão APS**, suas especificações de processamento digital de sinais, contratos da API local e fluxo de renderização no frontend.

---

## 1. Visão Geral da Arquitetura

O aplicativo opera como uma arquitetura desktop híbrida local (`127.0.0.1`):

```mermaid
flowchart LR
    MIC["Microfone (PortAudio / sounddevice)"] --> AM["AudioManager (Ring Buffer)"]
    WA["Web Audio API (Fallback Navegador)"] -->|POST /api/analyze_pcm| AM
    SIM["Gerador Sintético (synthesize_guitar_note)"] --> AM
    AM -->|"Bloco x[n]"| DSP["GuitarDSPEngine (SciPy SOS + FFT/HPS)"]
    DSP -->|"JSON Telemetria + Espectros"| SSE["FastAPI /api/stream (SSE ~12.5 Hz)"]
    SSE --> UI["Frontend HTML5 + Canvas 2D (PyWebView / Browser)"]
    UI -->|"POST /api/config, /api/simulator, /api/benchmark"| AM
```

### Módulos Principais

| Módulo | Responsabilidade |
| :--- | :--- |
| [`main.py`](../main.py) | Seleciona porta livre (`8765` por padrão), inicia `uvicorn.Server` em thread daemon, aguarda disponibilidade TCP e abre janela PyWebView (`1180x800`) com fallback para `--app` em navegadores Chromium/Edge/Brave ou `webbrowser.open`. |
| [`backend/dsp_engine.py`](../backend/dsp_engine.py) | Implementa `DSPConfig`, `GuitarDSPEngine` e `synthesize_guitar_note`. Realiza projeto IIR em SOS, filtragem fase zero, FFT com zero-padding, interpolação parabólica, HPS, cálculo de FHR e comparação/benchmark simultâneo. |
| [`backend/audio_manager.py`](../backend/audio_manager.py) | Gerencia o buffer circular (`8192` amostras), enumeração e priorização de entradas PortAudio (`pipewire` > `pulse` > `default` > `dmic` > padrão > `hw:0,0`), fallback WebAudio PCM e parâmetros do simulador. |
| [`backend/server.py`](../backend/server.py) | Expõe rotas REST e stream SSE (`/api/stream` com intervalo de `80 ms`), além de resolver caminhos estáticos tanto em execução local quanto empacotada via PyInstaller (`sys._MEIPASS`). |
| [`frontend/app.js`](../frontend/app.js) | Consome `/api/stream` via `EventSource`, atualiza o medidor/headstock SVG, desenha gráficos em Canvas 2D e gerencia captura Web Audio API (`createScriptProcessor(4096, 1, 1)`) quando necessário. |

---

## 2. Pipeline DSP (`GuitarDSPEngine`)

### 2.1 Parâmetros de Configuração (`DSPConfig`)

| Campo | Padrão | Valores / Faixa | Descrição |
| :--- | :--- | :--- | :--- |
| `sample_rate` | `44100` | `>= 8000` Hz | Taxa de amostragem ativa (ajustada dinamicamente ao hardware/WebAudio). |
| `tuning_preset` | `"standard"` | `"standard"`, `"drop_d"`, `"eb_standard"` | Presets de afinação das 6 cordas. |
| `auto_mode` | `True` | `bool` | Detecta automaticamente a corda mais próxima (`min |log2(f0 / f_ref)|`). |
| `target_string` | `2` | `1..6` | Corda alvo no modo manual (`1` = aguda, `6` = grave). |
| `filter_family` | `"butterworth"` | `"butterworth"`, `"cheby1"`, `"cheby2"` | Família IIR principal aplicada ao sinal do afinador. |
| `filter_mode` | `"butterworth_dynamic"` | `"butterworth_dynamic"`, `"butterworth_bandpass"`, `"none"` | Estratégia de filtragem (Dinâmico 100/500 Hz, Passa-faixa adaptativo ou Bypass). |
| `cutoff_mode` | `"equivalent_3db"` | `"equivalent_3db"`, `"nominal_scipy"` | Definição do corte: **Corte em −3 dB** (igual para as três famílias) ou **Corte nominal (SciPy)** (seção 2.2). Valores inválidos são ignorados. |
| `butterworth_order` | `4` | `1..8` (UI: `1, 2, 4, 6`) | Ordem do filtro IIR. |
| `cheby_rp_db` | `1.0` | `0.05..6.0` dB | Ripple máximo permitido na banda passante (Chebyshev Tipo I). |
| `cheby_rs_db` | `40.0` | `15.0..80.0` dB | Atenuação mínima na banda de rejeição (Chebyshev Tipo II). |
| `notch_60hz` | `False` | `bool` | Adiciona seção Notch em `60 Hz` (`Q = 25.0`). |
| `window_type` | `"hann"` | `"hann"`, `"hamming"`, `"blackman"`, `"rect"` | Função de janelamento aplicada antes da FFT. |
| `detector_method` | `"hps_fft"` | `"hps_fft"`, `"fft_peak"` | Estimador de frequência fundamental (`f0`). |
| `tolerance_mode` | `"hz_1_5"` | `"hz_1_5"`, `"cents_5"` | Critério de corda afinada (`|Δf| <= 1.5 Hz` ou `|Δcents| <= 5.0`). |
| `rms_threshold` | `0.0025` | `0.0005..0.2` | Limiar RMS abaixo do qual o sinal é classificado como `silence`. |
| `zero_pad_factor` | `4` | `int >= 1` | Fator de *zero-padding* aplicado ao tamanho `N` do bloco na `rfft`. |

### 2.2 Projeto dos Filtros IIR e Definição do Corte

Todos os filtros são projetados com `scipy.signal` no formato `output="sos"` e aplicados com `scipy.signal.sosfiltfilt` (com fallback para `sosfilt` em caso de `ValueError`), garantindo **fase linear/zero** e estabilidade numérica:

1. **Remoção de DC**: subtração da média (`x_raw = x - np.mean(x)`).
2. **Passa-altas subsônico**: Butterworth 2ª ordem em `50 Hz`.
3. **Filtro principal**:
   - Em `butterworth_dynamic`: `fc = 100 Hz` (com ordem mínima `4`) para corda 6 (`E2` / `< 95 Hz`), ou `fc = 500 Hz` para as demais cordas. No modo automático, caso `f0` detectada corresponda à corda 6, o motor refina a análise aplicando o filtro dedicado de `100 Hz` sobre `x_raw`.
   - Em `butterworth_bandpass`: banda `[max(55, 0.72·f_ref), min(0.9·nyq, 1.38·f_ref)]` no modo manual, ou `[65, 480] Hz` no modo automático.
   - No modo `nominal_scipy`, para **Chebyshev Tipo II**, como `wn` define a borda da faixa de rejeição, a frequência normalizada é deslocada (`1.35·fc` para `100 Hz`, `1.15·fc` para `500 Hz`, e `[0.85·low, 1.15·high]` no passa-faixa) na tentativa de preservar a banda passante. Esse ajuste não iguala os cortes: com `N = 4`, `Rp = 1 dB` e `Rs = 40 dB`, o `-3 dB` real do corte de `500 Hz` fica em cerca de `500 Hz` (Butterworth), `526 Hz` (Chebyshev I) e `286 Hz` (Chebyshev II).

#### Modos de corte (`cutoff_mode`)

No SciPy, `Wn` é o ponto de `-3 dB` em `butter`, o fim da banda passante (ganho `-Rp`) em `cheby1` e o início da banda de rejeição (ganho `-Rs`) em `cheby2`.

- **Corte em −3 dB** (`equivalent_3db`, padrão): `_equivalent_wn` converte a frequência de `-3 dB` desejada no `Wn` de cada família. Com `Ω = tan(π·f/fs)` (pré-distorção da bilinear):
  - Chebyshev I: `ε = sqrt(10^(Rp/10) − 1)` e `k = 1 / cosh(acosh(1/ε) / N)`. Para `1/ε < 1` (`Rp > 3,01 dB`), usa-se `cos` e `acos`.
  - Chebyshev II: `1/ε = sqrt(10^(Rs/10) − 1)` e `k = cosh(acosh(1/ε) / N)`.
  - Passa-baixas: `Ω_wn = k·Ω_3dB`. Passa-altas: `Ω_wn = Ω_3dB / k`.
  - Passa-faixa: a largura `Ω₂ − Ω₁` é multiplicada por `k` e o produto `Ω₁·Ω₂` é mantido, o que posiciona as duas bordas em `-3 dB`.
- **Corte nominal (SciPy)** (`nominal_scipy`): usa `Wn` como no projeto original, com os fatores do Chebyshev II descritos acima.

O passa-altas subsônico de `50 Hz` é Butterworth nas três famílias, logo já tem `-3 dB` em `50 Hz` nos dois modos. O alvo de `-3 dB` vale para cada filtro projetado isoladamente: em cascata, o passa-altas acrescenta cerca de `0,26 dB` de atenuação em `100 Hz`, e o Notch opcional também soma a sua.

O gráfico `|H(f)|` mostra a resposta de **uma passada**. Como `sosfiltfilt` aplica o filtro duas vezes, a atenuação efetiva é o dobro em dB (`-6 dB` no ponto de corte), igual para as três famílias no modo **Corte em −3 dB**.

### 2.3 Estimação de Fundamental (`f₀`) e Métricas

- **Espectro**: `|rfft(x_filt * win, n=n_fft)| / (sum(win) / 2)`.
- **HPS (`hps_fft`)**: produto harmônico de 3 ordens (`mag[k] * mag[2k] * mag[3k]`), seguido de busca local (`±4` bins) no espectro de magnitude e **interpolação parabólica em dB** (`_parabolic_peak`).
- **Métricas**:
  - `percent_error = |f0 - f_ref| / f_ref * 100`
  - `cents = 1200 * log2(f0 / f_ref)`
  - `fhr_db = 10 * log10(sum(|Y(f)|^2 em [f0 - 8 Hz, f0 + 8 Hz]) / sum(|Y(f)|^2 em [1.5·f0, 1200 Hz]))`

---

## 3. Presets de Afinação (`TUNING_PRESETS`)

| Preset | Corda 6 | Corda 5 | Corda 4 | Corda 3 | Corda 2 | Corda 1 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `standard` | `E2` (82.41 Hz) | `A2` (110.00 Hz) | `D3` (146.83 Hz) | `G3` (196.00 Hz) | `B3` (246.94 Hz) | `E4` (329.63 Hz) |
| `drop_d` | `D2` (73.42 Hz) | `A2` (110.00 Hz) | `D3` (146.83 Hz) | `G3` (196.00 Hz) | `B3` (246.94 Hz) | `E4` (329.63 Hz) |
| `eb_standard` | `Eb2` (77.78 Hz) | `Ab2` (103.83 Hz) | `Db3` (138.59 Hz) | `Gb3` (185.00 Hz) | `Bb3` (233.08 Hz) | `Eb4` (311.13 Hz) |

---

## 4. Endpoints da API Local (FastAPI)

| Método | Rota | Descrição |
| :--- | :--- | :--- |
| `GET` | `/` | Serve `frontend/index.html`. |
| `GET` | `/static/*` | Serve os assets estáticos (`styles.css`, `app.js`). |
| `GET` | `/api/presets` | Retorna o dicionário `TUNING_PRESETS`. |
| `GET` | `/api/devices` | Lista dispositivos de entrada PortAudio (`devices`) e estado atual (`status`). |
| `GET` | `/api/state` | Retorna snapshot de configuração (`status`) e última análise (`analysis`). |
| `GET` | `/api/stream` | Stream **Server-Sent Events (`text/event-stream`)** emitindo o resultado completo de `get_latest_analysis()` a cada `80 ms`. |
| `POST` | `/api/config` | Atualiza parâmetros de `DSPConfig` (`tuning_preset`, `auto_mode`, `target_string`, `filter_family`, `filter_mode`, `cutoff_mode`, `butterworth_order`, `cheby_rp_db`, `cheby_rs_db`, `notch_60hz`, `window_type`, `detector_method`, `tolerance_mode`, `rms_threshold`). |
| `POST` | `/api/input_mode` | Alterna `mode` entre `"microphone"`, `"webaudio"` e `"simulator"`, aceitando `device_id` opcional. |
| `POST` | `/api/analyze_pcm` | Recebe `{ "samples": float[], "sample_rate": int }` (mínimo `256` amostras) do fallback WebAudio e retorna a análise completa. |
| `POST` | `/api/simulator` | Atualiza `sim_params` (`active`, `string_number`, `detune_cents`, `harmonic_boost`, `noise_level`, `hum_60hz`, `spurious_740hz`, `sweep_enabled`). |
| `POST` | `/api/benchmark` | Executa `run_benchmark()` nas 6 cordas da afinação ativa comparando Butterworth, Chebyshev I e Chebyshev II. |
