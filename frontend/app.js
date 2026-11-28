(() => {
  "use strict";

  let presets = {};
  let currentPresetKey = "standard";
  let currentTargetFreq = 246.94;
  let sweepActive = false;
  let audioCtx = null;
  let lastBenchmark = null;

  // Estado do fallback universal de microfone via Web Audio API
  let webMicStream = null;
  let webMicCtx = null;
  let webMicProcessor = null;
  let webMicBusy = false;

  const el = {
    tuningPreset: document.getElementById("tuningPreset"),
    btnModeMic: document.getElementById("btnModeMic"),
    btnModeSim: document.getElementById("btnModeSim"),
    deviceSelect: document.getElementById("deviceSelect"),
    autoToggle: document.getElementById("autoToggle"),
    vuFill: document.getElementById("vuFill"),
    micBanner: document.getElementById("micBanner"),
    leftPegs: document.getElementById("leftPegs"),
    rightPegs: document.getElementById("rightPegs"),
    centerAxis: document.getElementById("centerAxis"),
    needleMarker: document.getElementById("needleMarker"),
    needleHead: document.getElementById("needleHead"),
    cueLow: document.getElementById("cueLow"),
    cueHigh: document.getElementById("cueHigh"),
    cueInTune: document.getElementById("cueInTune"),
    valNote: document.getElementById("valNote"),
    valStringNum: document.getElementById("valStringNum"),
    valDetected: document.getElementById("valDetected"),
    valTarget: document.getElementById("valTarget"),
    valDiff: document.getElementById("valDiff"),
    valCents: document.getElementById("valCents"),
    valError: document.getElementById("valError"),
    valFilterShort: document.getElementById("valFilterShort"),
    simQuickbar: document.getElementById("simQuickbar"),
    quickDetune: document.getElementById("quickDetune"),
    quickDetuneVal: document.getElementById("quickDetuneVal"),
    btnQuickTuneZero: document.getElementById("btnQuickTuneZero"),
    btnQuickSweep: document.getElementById("btnQuickSweep"),
    btnPlayRef: document.getElementById("btnPlayRef"),
    // Lab controls
    filterFamily: document.getElementById("filterFamily"),
    filterMode: document.getElementById("filterMode"),
    butterOrder: document.getElementById("butterOrder"),
    labRp: document.getElementById("labRp"),
    labRpVal: document.getElementById("labRpVal"),
    labRs: document.getElementById("labRs"),
    labRsVal: document.getElementById("labRsVal"),
    windowType: document.getElementById("windowType"),
    detectorMethod: document.getElementById("detectorMethod"),
    toleranceMode: document.getElementById("toleranceMode"),
    notch60: document.getElementById("notch60"),
    labFilterPill: document.getElementById("labFilterPill"),
    labDetune: document.getElementById("labDetune"),
    labDetuneVal: document.getElementById("labDetuneVal"),
    labHarm: document.getElementById("labHarm"),
    labHarmVal: document.getElementById("labHarmVal"),
    labSpur: document.getElementById("labSpur"),
    labSpurVal: document.getElementById("labSpurVal"),
    labNoise: document.getElementById("labNoise"),
    labNoiseVal: document.getElementById("labNoiseVal"),
    labHum: document.getElementById("labHum"),
    labHumVal: document.getElementById("labHumVal"),
    // Canvases Lab
    canvasWave: document.getElementById("canvasWave"),
    canvasSpectrum: document.getElementById("canvasSpectrum"),
    canvasResponse: document.getElementById("canvasResponse"),
    // Aba Comparação
    liveCompareBody: document.getElementById("liveCompareBody"),
    canvasCmpResp: document.getElementById("canvasCmpResp"),
    canvasCmpSpec: document.getElementById("canvasCmpSpec"),
    btnRunBenchmark: document.getElementById("btnRunBenchmark"),
    btnExportCsv: document.getElementById("btnExportCsv"),
    benchmarkTitle: document.getElementById("benchmarkTitle"),
    benchmarkSummary: document.getElementById("benchmarkSummary"),
    benchmarkBody: document.getElementById("benchmarkBody"),
  };

  async function postJSON(url, body = {}) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  // ==================== FALLBACK MICROFONE WEBAUDIO ====================
  function stopWebAudioMic() {
    if (webMicProcessor) {
      try { webMicProcessor.disconnect(); } catch (_) {}
      webMicProcessor = null;
    }
    if (webMicStream) {
      webMicStream.getTracks().forEach((t) => t.stop());
      webMicStream = null;
    }
    if (webMicCtx) {
      try { webMicCtx.close(); } catch (_) {}
      webMicCtx = null;
    }
    webMicBusy = false;
  }

  async function startWebAudioMic() {
    stopWebAudioMic();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      el.micBanner.textContent =
        "Microfone indisponível via PortAudio e WebAudio. Usando Simulador APS.";
      el.micBanner.classList.remove("hidden");
      return false;
    }

    try {
      webMicStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });

      const Ctx = window.AudioContext || window.webkitAudioContext;
      webMicCtx = new Ctx();
      const source = webMicCtx.createMediaStreamSource(webMicStream);
      webMicProcessor = webMicCtx.createScriptProcessor(4096, 1, 1);

      await postJSON("/api/input_mode", { mode: "webaudio" });

      webMicProcessor.onaudioprocess = (ev) => {
        if (webMicBusy) return;
        webMicBusy = true;
        const raw = ev.inputBuffer.getChannelData(0);
        const samples = Array.from(raw);
        postJSON("/api/analyze_pcm", {
          samples,
          sample_rate: Math.round(webMicCtx.sampleRate),
        })
          .catch(() => {})
          .finally(() => {
            webMicBusy = false;
          });
      };

      source.connect(webMicProcessor);
      webMicProcessor.connect(webMicCtx.destination);

      el.btnModeMic.classList.add("active");
      el.btnModeSim.classList.remove("active");
      el.simQuickbar.classList.add("hidden");
      el.micBanner.textContent =
        `Microfone ativo via WebAudio (${Math.round(webMicCtx.sampleRate)} Hz) • Processamento IIR em Python`;
      el.micBanner.classList.remove("hidden");
      return true;
    } catch (err) {
      stopWebAudioMic();
      el.micBanner.textContent =
        `Não foi possível acessar o microfone (${err.message || err}). Alternado para Simulador APS.`;
      el.micBanner.classList.remove("hidden");
      return false;
    }
  }

  function playReferenceTone(freq) {
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === "suspended") audioCtx.resume();
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const osc2 = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "triangle";
      osc2.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      osc2.frequency.setValueAtTime(freq * 2, now);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.24, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 1.4);

      osc.connect(gain);
      osc2.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc2.start(now);
      osc.stop(now + 1.45);
      osc2.stop(now + 1.45);
    } catch (_) {}
  }

  function renderPegButtons() {
    const preset = presets[currentPresetKey];
    if (!preset) return;
    el.leftPegs.innerHTML = "";
    el.rightPegs.innerHTML = "";

    const leftStrings = preset.strings
      .filter((s) => s.side === "left")
      .sort((a, b) => a.slot - b.slot);
    const rightStrings = preset.strings
      .filter((s) => s.side === "right")
      .sort((a, b) => a.slot - b.slot);

    const makeBtn = (s) => {
      const btn = document.createElement("button");
      btn.className = "peg-btn";
      btn.dataset.stringNum = String(s.number);
      btn.innerHTML = `<span class="peg-note">${s.label}</span><span class="peg-freq">${s.freq.toFixed(0)} Hz</span>`;
      btn.addEventListener("click", async () => {
        el.autoToggle.checked = false;
        currentTargetFreq = s.freq;
        await postJSON("/api/config", { auto_mode: false, target_string: s.number });
        await postJSON("/api/simulator", { string_number: s.number });
        playReferenceTone(s.freq);
      });
      return btn;
    };

    leftStrings.forEach((s) => el.leftPegs.appendChild(makeBtn(s)));
    rightStrings.forEach((s) => el.rightPegs.appendChild(makeBtn(s)));
  }

  function updateInputModeUI(status) {
    const isMic = status.input_mode === "microphone" || status.input_mode === "webaudio";
    el.btnModeMic.classList.toggle("active", isMic);
    el.btnModeSim.classList.toggle("active", !isMic);
    el.simQuickbar.classList.toggle("hidden", isMic);
    el.deviceSelect.classList.toggle(
      "hidden",
      status.input_mode !== "microphone" || el.deviceSelect.options.length === 0
    );

    if (status.device_id !== null && status.device_id !== undefined) {
      el.deviceSelect.value = String(status.device_id);
    }

    if (status.mic_error) {
      el.micBanner.textContent = status.mic_error;
      el.micBanner.classList.remove("hidden");
    } else if (status.input_mode === "microphone" && status.device_name) {
      el.micBanner.textContent = `Microfone ativo: ${status.device_name}`;
      el.micBanner.classList.remove("hidden");
    } else if (status.input_mode === "simulator") {
      el.micBanner.classList.add("hidden");
    }
  }

  function updateTunerUI(data) {
    const str = data.string || { number: 2, note: "B3", freq: 246.94 };
    currentTargetFreq = str.freq;

    // Atualiza barra VU (RMS)
    const vuPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, data.rms || 0) * 18) * 100));
    el.vuFill.style.width = `${vuPct}%`;

    el.valNote.textContent = str.note;
    el.valStringNum.textContent = `Corda ${str.number}`;
    el.valTarget.textContent = `Alvo: ${Number(data.target_freq || str.freq).toFixed(2)} Hz`;
    el.valFilterShort.textContent = data.filter ? data.filter.label : "Butterworth";
    el.labFilterPill.textContent = data.filter ? data.filter.label : "Butterworth";

    const isSilence = data.status === "silence";
    const isInTune = data.status === "in_tune";
    const isLow = data.status === "too_low";
    const isHigh = data.status === "too_high";

    if (isSilence) {
      el.valDetected.textContent = "-- Hz";
      el.valDiff.textContent = "-- Hz";
      el.valCents.textContent = "Aguardando sinal...";
      el.valError.textContent = "0.000%";
    } else {
      el.valDetected.textContent = `${data.detected_freq.toFixed(2)} Hz`;
      const sign = data.diff_hz >= 0 ? "+" : "";
      el.valDiff.textContent = `${sign}${data.diff_hz.toFixed(2)} Hz`;
      el.valCents.textContent = `${sign}${data.cents.toFixed(1)} cents`;
      el.valError.textContent = `${data.percent_error.toFixed(3)}%`;
    }

    const clampedCents = isSilence ? 0 : Math.max(-50, Math.min(50, data.cents));
    const pct = 50 + (clampedCents / 50) * 38;
    el.needleMarker.style.left = `${pct.toFixed(1)}%`;

    el.centerAxis.classList.toggle("in-tune", isInTune);
    el.needleHead.classList.toggle("in-tune", isInTune);
    el.needleHead.classList.toggle("out-tune", isLow || isHigh);

    el.cueLow.classList.toggle("hidden", !isLow);
    el.cueHigh.classList.toggle("hidden", !isHigh);
    el.cueInTune.classList.toggle("hidden", !isInTune);

    document.querySelectorAll(".peg-btn").forEach((btn) => {
      const n = Number(btn.dataset.stringNum);
      const isThis = n === str.number;
      btn.classList.toggle("active", isThis && (isInTune || isSilence));
      btn.classList.toggle("out-tune", isThis && (isLow || isHigh));
    });

    for (let i = 1; i <= 6; i++) {
      const line = document.getElementById(`svgStr${i}`);
      if (!line) continue;
      line.classList.remove("active-ok", "active-warn");
      if (i === str.number && !isSilence) {
        line.classList.add(isInTune ? "active-ok" : "active-warn");
      }
    }
  }

  // ==================== GRÁFICOS CANVAS ====================
  function drawGrid(ctx, w, h, cols = 8, rows = 4) {
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    for (let i = 1; i < cols; i++) {
      const x = (w / cols) * i;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let j = 1; j < rows; j++) {
      const y = (h / rows) * j;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  }

  function drawWaveform(wf) {
    const canvas = el.canvasWave;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    drawGrid(ctx, w, h, 8, 4);
    if (!wf || !wf.raw || wf.raw.length < 2) return;

    const mid = h / 2;
    const maxVal = Math.max(
      0.05,
      ...wf.raw.map((v) => Math.abs(v)),
      ...wf.filtered.map((v) => Math.abs(v))
    );
    const scaleY = (h * 0.42) / maxVal;

    const plotLine = (arr, color, width) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const x = (i / (arr.length - 1)) * w;
        const y = mid - arr[i] * scaleY;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    plotLine(wf.raw, "rgba(255, 91, 110, 0.55)", 1.3);
    plotLine(wf.filtered, "#2ee568", 2.0);
  }

  function drawSpectrum(sp, detectedFreq, filterMeta) {
    const canvas = el.canvasSpectrum;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const padB = 22;
    const plotH = h - padB;
    drawGrid(ctx, w, plotH, 10, 4);
    if (!sp || !sp.freqs || sp.freqs.length < 2) return;

    const maxF = 1000.0;
    const maxMag = Math.max(0.01, ...sp.raw, ...sp.filtered);

    const drawSeries = (vals, color, fill) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      for (let i = 0; i < sp.freqs.length; i++) {
        const x = (sp.freqs[i] / maxF) * w;
        const y = plotH - (vals[i] / maxMag) * (plotH - 12);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (fill) {
        ctx.lineTo(w, plotH);
        ctx.lineTo(0, plotH);
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
      }
    };

    drawSeries(sp.raw, "rgba(255, 91, 110, 0.65)", "rgba(255, 91, 110, 0.08)");
    drawSeries(sp.filtered, "#2ee568", "rgba(46, 229, 104, 0.14)");

    if (filterMeta && Array.isArray(filterMeta.cutoffs_hz)) {
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = "rgba(56, 189, 248, 0.75)";
      ctx.lineWidth = 1.2;
      filterMeta.cutoffs_hz.forEach((fc) => {
        const x = (fc / maxF) * w;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotH);
        ctx.stroke();
      });
      ctx.setLineDash([]);
    }

    if (detectedFreq > 0) {
      const x0 = (detectedFreq / maxF) * w;
      ctx.strokeStyle = "#ffb020";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0, plotH);
      ctx.stroke();
      ctx.fillStyle = "#ffb020";
      ctx.font = "bold 11px Inter, sans-serif";
      ctx.fillText(`f₀ = ${detectedFreq.toFixed(1)} Hz`, Math.min(w - 95, x0 + 6), 15);
    }

    ctx.fillStyle = "#8b96a6";
    ctx.font = "10.5px Inter, sans-serif";
    for (let f = 0; f <= 1000; f += 100) {
      const x = (f / maxF) * w;
      ctx.fillText(`${f}`, Math.min(w - 26, x + 2), h - 6);
    }
  }

  function drawFilterResponse(resp) {
    const canvas = el.canvasResponse;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    const padB = 20;
    const plotH = h - padB;
    drawGrid(ctx, w, plotH, 10, 4);
    if (!resp || !resp.freqs || resp.freqs.length < 2) return;

    const maxF = 1000.0;
    const minDb = -65.0;
    const maxDb = 5.0;
    const dbToY = (db) => ((maxDb - db) / (maxDb - minDb)) * (plotH - 8) + 4;

    const y3 = dbToY(-3.0);
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(255, 176, 32, 0.7)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, y3);
    ctx.lineTo(w, y3);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#ffb020";
    ctx.font = "10.5px Inter, sans-serif";
    ctx.fillText("-3 dB", 6, y3 - 4);

    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let i = 0; i < resp.freqs.length; i++) {
      const x = (resp.freqs[i] / maxF) * w;
      const y = dbToY(resp.mag_db[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = "#8b96a6";
    ctx.font = "10.5px Inter, sans-serif";
    for (let f = 0; f <= 1000; f += 200) {
      const x = (f / maxF) * w;
      ctx.fillText(`${f} Hz`, Math.min(w - 38, x + 3), h - 5);
    }
  }

  // ==================== ABA COMPARAÇÃO: BUTTERWORTH vs CHEBYSHEV ====================
  function updateCompareView(cmp) {
    if (!cmp || !cmp.families) return;
    const fams = cmp.families;
    const order = [
      { key: "butterworth", cls: "tag-butt", color: "#38bdf8" },
      { key: "cheby1", cls: "tag-cheby1", color: "#ffb020" },
      { key: "cheby2", cls: "tag-cheby2", color: "#e879f9" },
    ];

    const statusLabel = (s) => {
      if (s === "in_tune") return '<span class="badge-ok">✓ Afinada</span>';
      if (s === "too_low") return '<span class="badge-warn">↓ Abaixo</span>';
      if (s === "too_high") return '<span class="badge-warn">↑ Acima</span>';
      return '<span style="color:#8b96a6">Silêncio</span>';
    };

    el.liveCompareBody.innerHTML = order
      .map(({ key, cls }) => {
        const d = fams[key];
        const sign = d.cents >= 0 ? "+" : "";
        return `<tr>
          <td class="${cls}">${d.label}</td>
          <td>${d.detected_freq > 0 ? d.detected_freq.toFixed(2) + " Hz" : "--"}</td>
          <td>${d.detected_freq > 0 ? d.percent_error.toFixed(4) + "%" : "--"}</td>
          <td>${d.detected_freq > 0 ? sign + d.cents.toFixed(1) : "--"}</td>
          <td>${d.detected_freq > 0 ? d.fhr_db.toFixed(2) + " dB" : "--"}</td>
          <td>${d.elapsed_ms.toFixed(2)} ms</td>
          <td>${statusLabel(d.status)}</td>
        </tr>`;
      })
      .join("");

    // 1. Gráfico de Resposta em Frequência Sobreposta |H(f)|
    const cR = el.canvasCmpResp;
    const ctxR = cR.getContext("2d");
    const wR = cR.width, hR = cR.height, padB = 20, plotHR = hR - padB;
    drawGrid(ctxR, wR, plotHR, 10, 4);

    const maxF = 1000.0, minDb = -65.0, maxDb = 5.0;
    const dbToY = (db) => ((maxDb - db) / (maxDb - minDb)) * (plotHR - 8) + 4;

    const y3 = dbToY(-3.0);
    ctxR.setLineDash([4, 4]);
    ctxR.strokeStyle = "rgba(255,255,255,0.28)";
    ctxR.beginPath();
    ctxR.moveTo(0, y3);
    ctxR.lineTo(wR, y3);
    ctxR.stroke();
    ctxR.setLineDash([]);

    order.forEach(({ key, color }) => {
      const mag = fams[key].mag_db || [];
      ctxR.strokeStyle = color;
      ctxR.lineWidth = 2.0;
      ctxR.beginPath();
      for (let i = 0; i < cmp.resp_freqs.length; i++) {
        const x = (cmp.resp_freqs[i] / maxF) * wR;
        const y = dbToY(mag[i]);
        if (i === 0) ctxR.moveTo(x, y);
        else ctxR.lineTo(x, y);
      }
      ctxR.stroke();
    });

    ctxR.fillStyle = "#8b96a6";
    ctxR.font = "10.5px Inter, sans-serif";
    for (let f = 0; f <= 1000; f += 200) {
      ctxR.fillText(`${f} Hz`, Math.min(wR - 36, (f / maxF) * wR + 2), hR - 5);
    }

    // 2. Gráfico de Espectro FFT Comparado |Y(f)|
    const cS = el.canvasCmpSpec;
    const ctxS = cS.getContext("2d");
    const wS = cS.width, hS = cS.height, plotHS = hS - padB;
    drawGrid(ctxS, wS, plotHS, 10, 4);

    const maxMag = Math.max(
      0.01,
      ...(fams.butterworth.spectrum || [0]),
      ...(fams.cheby1.spectrum || [0]),
      ...(fams.cheby2.spectrum || [0])
    );

    order.forEach(({ key, color }) => {
      const sp = fams[key].spectrum || [];
      ctxS.strokeStyle = color;
      ctxS.lineWidth = 1.8;
      ctxS.beginPath();
      for (let i = 0; i < cmp.spec_freqs.length; i++) {
        const x = (cmp.spec_freqs[i] / maxF) * wS;
        const y = plotHS - (sp[i] / maxMag) * (plotHS - 10);
        if (i === 0) ctxS.moveTo(x, y);
        else ctxS.lineTo(x, y);
      }
      ctxS.stroke();
    });

    ctxS.fillStyle = "#8b96a6";
    ctxS.font = "10.5px Inter, sans-serif";
    for (let f = 0; f <= 1000; f += 200) {
      ctxS.fillText(`${f} Hz`, Math.min(wS - 36, (f / maxF) * wS + 2), hS - 5);
    }
  }

  function renderBenchmark(bm) {
    lastBenchmark = bm;
    el.btnExportCsv.disabled = false;
    el.benchmarkTitle.textContent =
      `Benchmark nas 6 Cordas (Ordem N=${bm.order}, Rp=${bm.cheby_rp_db} dB, Rs=${bm.cheby_rs_db} dB, Janela=${bm.window_type})`;

    const s = bm.summary;
    el.benchmarkSummary.innerHTML =
      `<span class="tag-butt">Butt: ${s.butterworth.mean_error_pct}% (${s.butterworth.mean_fhr_db} dB)</span>` +
      `<span class="tag-cheby1">Cheby I: ${s.cheby1.mean_error_pct}% (${s.cheby1.mean_fhr_db} dB)</span>` +
      `<span class="tag-cheby2">Cheby II: ${s.cheby2.mean_error_pct}% (${s.cheby2.mean_fhr_db} dB)</span>`;

    el.benchmarkBody.innerHTML = bm.rows
      .map(
        (r) => `<tr>
          <td><strong>${r.string_number}ª (${r.note})</strong></td>
          <td>${r.target_freq.toFixed(2)}</td>
          <td>${r.butterworth.detected_freq.toFixed(2)} Hz <small>(${r.butterworth.percent_error.toFixed(3)}%)</small></td>
          <td class="tag-butt">${r.butterworth.fhr_db.toFixed(1)} dB</td>
          <td>${r.cheby1.detected_freq.toFixed(2)} Hz <small>(${r.cheby1.percent_error.toFixed(3)}%)</small></td>
          <td class="tag-cheby1">${r.cheby1.fhr_db.toFixed(1)} dB</td>
          <td>${r.cheby2.detected_freq.toFixed(2)} Hz <small>(${r.cheby2.percent_error.toFixed(3)}%)</small></td>
          <td class="tag-cheby2">${r.cheby2.fhr_db.toFixed(1)} dB</td>
        </tr>`
      )
      .join("");
  }

  function exportBenchmarkCSV() {
    if (!lastBenchmark) return;
    const header = [
      "Corda",
      "Nota",
      "f_ref_Hz",
      "Butt_f0_Hz",
      "Butt_Erro_pct",
      "Butt_FHR_dB",
      "Cheby1_f0_Hz",
      "Cheby1_Erro_pct",
      "Cheby1_FHR_dB",
      "Cheby2_f0_Hz",
      "Cheby2_Erro_pct",
      "Cheby2_FHR_dB",
    ].join(",");
    const lines = lastBenchmark.rows.map((r) =>
      [
        r.string_number,
        r.note,
        r.target_freq,
        r.butterworth.detected_freq,
        r.butterworth.percent_error,
        r.butterworth.fhr_db,
        r.cheby1.detected_freq,
        r.cheby1.percent_error,
        r.cheby1.fhr_db,
        r.cheby2.detected_freq,
        r.cheby2.percent_error,
        r.cheby2.fhr_db,
      ].join(",")
    );
    const csv = [header, ...lines].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `benchmark_butterworth_chebyshev_N${lastBenchmark.order}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ==================== EVENTOS ====================
  function bindEvents() {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
        btn.classList.add("active");
        const target = document.getElementById(btn.dataset.view);
        if (target) target.classList.add("active");
      });
    });

    el.tuningPreset.addEventListener("change", async () => {
      currentPresetKey = el.tuningPreset.value;
      renderPegButtons();
      await postJSON("/api/config", { tuning_preset: currentPresetKey });
    });

    el.autoToggle.addEventListener("change", async () => {
      await postJSON("/api/config", { auto_mode: el.autoToggle.checked });
    });

    [el.btnModeMic, el.btnModeSim].forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mode = btn.dataset.mode;
        if (mode === "simulator") {
          stopWebAudioMic();
          const res = await postJSON("/api/input_mode", { mode: "simulator" });
          if (res.status) updateInputModeUI(res.status);
          return;
        }
        // Passa device_id: null para priorizar pipewire/pulse/default automaticamente
        const res = await postJSON("/api/input_mode", { mode: "microphone", device_id: null });
        if (res.ok) {
          stopWebAudioMic();
          if (res.status) updateInputModeUI(res.status);
        } else if (res.webaudio_fallback) {
          const okWeb = await startWebAudioMic();
          if (!okWeb && res.status) updateInputModeUI(res.status);
        } else if (res.status) {
          updateInputModeUI(res.status);
        }
      });
    });

    el.deviceSelect.addEventListener("change", async () => {
      stopWebAudioMic();
      const res = await postJSON("/api/input_mode", {
        mode: "microphone",
        device_id: el.deviceSelect.value,
      });
      if (res.status) updateInputModeUI(res.status);
    });

    const setDetune = async (val) => {
      const v = Number(val);
      el.quickDetune.value = String(v);
      el.labDetune.value = String(v);
      el.quickDetuneVal.textContent = `${v >= 0 ? "+" : ""}${v} cents`;
      el.labDetuneVal.textContent = `${v >= 0 ? "+" : ""}${v} cents`;
      sweepActive = false;
      el.btnQuickSweep.classList.remove("active");
      await postJSON("/api/simulator", { detune_cents: v, sweep_enabled: false });
    };

    el.quickDetune.addEventListener("input", (e) => setDetune(e.target.value));
    el.labDetune.addEventListener("input", (e) => setDetune(e.target.value));
    el.btnQuickTuneZero.addEventListener("click", () => setDetune(0));
    el.btnQuickSweep.addEventListener("click", async () => {
      sweepActive = !sweepActive;
      el.btnQuickSweep.classList.toggle("active", sweepActive);
      await postJSON("/api/simulator", { sweep_enabled: sweepActive });
    });
    el.btnPlayRef.addEventListener("click", () => playReferenceTone(currentTargetFreq));

    // Controles do Laboratório APS
    el.filterFamily.addEventListener("change", () =>
      postJSON("/api/config", { filter_family: el.filterFamily.value })
    );
    el.filterMode.addEventListener("change", () =>
      postJSON("/api/config", { filter_mode: el.filterMode.value })
    );
    el.butterOrder.addEventListener("change", () =>
      postJSON("/api/config", { butterworth_order: Number(el.butterOrder.value) })
    );
    el.labRp.addEventListener("input", () => {
      const v = Number(el.labRp.value);
      el.labRpVal.textContent = `${v.toFixed(1)} dB`;
      postJSON("/api/config", { cheby_rp_db: v });
    });
    el.labRs.addEventListener("input", () => {
      const v = Number(el.labRs.value);
      el.labRsVal.textContent = `${v.toFixed(0)} dB`;
      postJSON("/api/config", { cheby_rs_db: v });
    });
    el.windowType.addEventListener("change", () =>
      postJSON("/api/config", { window_type: el.windowType.value })
    );
    el.detectorMethod.addEventListener("change", () =>
      postJSON("/api/config", { detector_method: el.detectorMethod.value })
    );
    el.toleranceMode.addEventListener("change", () =>
      postJSON("/api/config", { tolerance_mode: el.toleranceMode.value })
    );
    el.notch60.addEventListener("change", () =>
      postJSON("/api/config", { notch_60hz: el.notch60.checked })
    );

    el.labHarm.addEventListener("input", () => {
      const v = Number(el.labHarm.value);
      el.labHarmVal.textContent = `${v.toFixed(2)}×`;
      postJSON("/api/simulator", { harmonic_boost: v });
    });
    el.labSpur.addEventListener("input", () => {
      const v = Number(el.labSpur.value);
      el.labSpurVal.textContent = v.toFixed(2);
      postJSON("/api/simulator", { spurious_740hz: v });
    });
    el.labNoise.addEventListener("input", () => {
      const v = Number(el.labNoise.value);
      el.labNoiseVal.textContent = v.toFixed(3);
      postJSON("/api/simulator", { noise_level: v });
    });
    el.labHum.addEventListener("input", () => {
      const v = Number(el.labHum.value);
      el.labHumVal.textContent = v.toFixed(2);
      postJSON("/api/simulator", { hum_60hz: v });
    });

    // Benchmark e exportação CSV
    el.btnRunBenchmark.addEventListener("click", async () => {
      el.btnRunBenchmark.disabled = true;
      el.btnRunBenchmark.textContent = "Executando...";
      try {
        const res = await postJSON("/api/benchmark");
        if (res.ok && res.benchmark) renderBenchmark(res.benchmark);
      } finally {
        el.btnRunBenchmark.disabled = false;
        el.btnRunBenchmark.textContent = "▶ Rodar Benchmark (6 Cordas)";
      }
    });
    el.btnExportCsv.addEventListener("click", exportBenchmarkCSV);
  }

  function startStream() {
    const es = new EventSource("/api/stream");
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        updateTunerUI(data);
        if (document.getElementById("viewLab").classList.contains("active")) {
          drawWaveform(data.waveform);
          drawSpectrum(data.spectrum, data.detected_freq, data.filter);
          drawFilterResponse(data.filter_response);
        }
        if (document.getElementById("viewCompare").classList.contains("active")) {
          updateCompareView(data.comparison);
        }
      } catch (err) {
        console.error("Erro ao processar quadro APS:", err);
      }
    };
  }

  async function init() {
    bindEvents();
    const [pRes, dRes] = await Promise.all([
      fetch("/api/presets").then((r) => r.json()),
      fetch("/api/devices").then((r) => r.json()),
    ]);
    presets = pRes;
    renderPegButtons();

    if (Array.isArray(dRes.devices)) {
      el.deviceSelect.innerHTML = "";
      dRes.devices.forEach((d) => {
        const opt = document.createElement("option");
        opt.value = String(d.id);
        opt.textContent = d.name;
        el.deviceSelect.appendChild(opt);
      });
    }
    if (dRes.status) {
      updateInputModeUI(dRes.status);
    }
    startStream();
  }

  init();
})();
