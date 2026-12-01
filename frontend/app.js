(() => {
  "use strict";

  
  let presets = {};
  const PRESET_KEY = "standard"; 
  let currentTargetFreq = 246.94;
  let sweepActive = false;
  let audioCtx = null;
  let lastBenchmark = null;

  
  let webMicStream = null;
  let webMicCtx = null;
  let webMicProcessor = null;
  let webMicBusy = false;

  // Estado de suavização do ponteiro e dos avisos de direção
  let targetNeedleCents = 0;
  let displayNeedleCents = 0;
  let lastNeedleTime = 0;
  let wasNeedleSilence = true;
  let lastNeedleStringNum = null;
  let visualCueStatus = "silence";
  let pendingCueStatus = "silence";
  let pendingCueCount = 0;

  const FAMILIES = [
    { key: "butterworth", name: "Butterworth", cls: "tag-butt", color: "#38bdf8" },
    { key: "cheby1", name: "Chebyshev I", cls: "tag-cheby1", color: "#ffb020" },
    { key: "cheby2", name: "Chebyshev II", cls: "tag-cheby2", color: "#e879f9" },
  ];

  const $ = (id) => document.getElementById(id);

  const el = {
    btnModeMic: $("btnModeMic"),
    btnModeSim: $("btnModeSim"),
    deviceSelect: $("deviceSelect"),
    autoToggle: $("autoToggle"),
    vuFill: $("vuFill"),
    micBanner: $("micBanner"),
    leftPegs: $("leftPegs"),
    rightPegs: $("rightPegs"),
    valNote: $("valNote"),
    valStringNum: $("valStringNum"),
    valTarget: $("valTarget"),
    winnerText: $("winnerText"),
    simQuickbar: $("simQuickbar"),
    quickDetune: $("quickDetune"),
    quickDetuneVal: $("quickDetuneVal"),
    btnQuickTuneZero: $("btnQuickTuneZero"),
    btnQuickSweep: $("btnQuickSweep"),
    btnPlayRef: $("btnPlayRef"),
    // Controles da aba Comparação
    filterMode: $("filterMode"),
    cutoffMode: $("cutoffMode"),
    butterOrder: $("butterOrder"),
    labRp: $("labRp"),
    labRpVal: $("labRpVal"),
    labRs: $("labRs"),
    labRsVal: $("labRsVal"),
    windowType: $("windowType"),
    detectorMethod: $("detectorMethod"),
    toleranceMode: $("toleranceMode"),
    notch60: $("notch60"),
    labDetune: $("labDetune"),
    labDetuneVal: $("labDetuneVal"),
    labHarm: $("labHarm"),
    labHarmVal: $("labHarmVal"),
    labSpur: $("labSpur"),
    labSpurVal: $("labSpurVal"),
    labNoise: $("labNoise"),
    labNoiseVal: $("labNoiseVal"),
    labHum: $("labHum"),
    labHumVal: $("labHumVal"),
    // Resultados da comparação
    liveCompareBody: $("liveCompareBody"),
    canvasCmpResp: $("canvasCmpResp"),
    canvasCmpSpec: $("canvasCmpSpec"),
    btnRunBenchmark: $("btnRunBenchmark"),
    btnExportCsv: $("btnExportCsv"),
    benchmarkTitle: $("benchmarkTitle"),
    benchmarkConclusion: $("benchmarkConclusion"),
    benchmarkBody: $("benchmarkBody"),
  };

  async function postJSON(url, body = {}) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }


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
      showBanner("Microfone indisponível. Usando o simulador.");
      return false;
    }
    try {
      webMicStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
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
        const samples = Array.from(ev.inputBuffer.getChannelData(0));
        postJSON("/api/analyze_pcm", { samples, sample_rate: Math.round(webMicCtx.sampleRate) })
          .catch(() => {})
          .finally(() => { webMicBusy = false; });
      };

      source.connect(webMicProcessor);
      webMicProcessor.connect(webMicCtx.destination);

      el.btnModeMic.classList.add("active");
      el.btnModeSim.classList.remove("active");
      el.simQuickbar.classList.add("hidden");
      showBanner(`Microfone ativo via navegador (${Math.round(webMicCtx.sampleRate)} Hz)`);
      return true;
    } catch (err) {
      stopWebAudioMic();
      showBanner(`Não foi possível acessar o microfone (${err.message || err}). Usando o simulador.`);
      return false;
    }
  }

  function showBanner(text) {
    el.micBanner.textContent = text;
    el.micBanner.classList.remove("hidden");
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
    const preset = presets[PRESET_KEY];
    if (!preset) return;
    el.leftPegs.innerHTML = "";
    el.rightPegs.innerHTML = "";

    const bySide = (side) =>
      preset.strings.filter((s) => s.side === side).sort((a, b) => a.slot - b.slot);

    const makeBtn = (s) => {
      const btn = document.createElement("button");
      btn.className = "peg-btn";
      btn.dataset.stringNum = String(s.number);
      btn.title = `Corda ${s.number} — clique para fixar e ouvir`;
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

    bySide("left").forEach((s) => el.leftPegs.appendChild(makeBtn(s)));
    bySide("right").forEach((s) => el.rightPegs.appendChild(makeBtn(s)));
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
      showBanner(status.mic_error);
    } else if (status.input_mode === "microphone" && status.device_name) {
      showBanner(`Microfone ativo: ${status.device_name}`);
    } else if (status.input_mode === "simulator") {
      el.micBanner.classList.add("hidden");
    }
  }

  
  function updateTunerUI(data) {
    const str = data.string || { number: 2, note: "B3", freq: 246.94 };
    currentTargetFreq = str.freq;

    const vuPct = Math.min(100, Math.round(Math.sqrt(Math.max(0, data.rms || 0) * 18) * 100));
    el.vuFill.style.width = `${vuPct}%`;

    el.valNote.textContent = str.note;
    el.valStringNum.textContent = `Corda ${str.number}`;
    el.valTarget.textContent = `${Number(data.target_freq || str.freq).toFixed(2)} Hz`;

    const isSilence = data.status === "silence";
    const isInTune = data.status === "in_tune";
    const isOut = data.status === "too_low" || data.status === "too_high";

    const rawCents = isSilence ? 0 : Math.max(-50, Math.min(50, Number(data.cents) || 0));
    if (isSilence) {
      targetNeedleCents = 0;
    } else if (wasNeedleSilence || lastNeedleStringNum !== str.number) {
      targetNeedleCents = rawCents;
    } else {
      targetNeedleCents += 0.24 * (rawCents - targetNeedleCents);
    }
    wasNeedleSilence = isSilence;
    lastNeedleStringNum = str.number;

    const rawStatus = data.status || "silence";
    if (rawStatus === visualCueStatus) {
      pendingCueStatus = rawStatus;
      pendingCueCount = 0;
    } else {
      if (rawStatus === pendingCueStatus) {
        pendingCueCount += 1;
      } else {
        pendingCueStatus = rawStatus;
        pendingCueCount = 1;
      }
      const neededFrames = rawStatus === "silence" ? 3 : 2;
      if (pendingCueCount >= neededFrames) {
        visualCueStatus = rawStatus;
        pendingCueCount = 0;
      }
    }

    const cueInTune = visualCueStatus === "in_tune";
    const cueLow = visualCueStatus === "too_low";
    const cueHigh = visualCueStatus === "too_high";
    const cueOut = cueLow || cueHigh;

    $("centerAxis").classList.toggle("in-tune", cueInTune);
    $("needleHead").classList.toggle("in-tune", cueInTune);
    $("needleHead").classList.toggle("out-tune", cueOut);
    $("cueLow").classList.toggle("is-visible", cueLow);
    $("cueHigh").classList.toggle("is-visible", cueHigh);
    $("cueInTune").classList.toggle("is-visible", cueInTune);
    if (data.filter && data.filter.label) {
      $("meterCaption").textContent = `Agulha: ${data.filter.label}`;
    }

    document.querySelectorAll(".peg-btn").forEach((btn) => {
      const isThis = Number(btn.dataset.stringNum) === str.number;
      btn.classList.toggle("active", isThis && (isInTune || isSilence));
      btn.classList.toggle("out-tune", isThis && isOut);
    });

    for (let i = 1; i <= 6; i++) {
      const line = $(`svgStr${i}`);
      if (!line) continue;
      line.classList.remove("active-ok", "active-warn");
      if (i === str.number && !isSilence) line.classList.add(isInTune ? "active-ok" : "active-warn");
    }
  }

  function statusText(s) {
    if (s === "in_tune") return { txt: "✓ Afinada", cls: "ok" };
    if (s === "too_low") return { txt: "↓ Abaixo — aperte", cls: "warn" };
    if (s === "too_high") return { txt: "↑ Acima — afrouxe", cls: "warn" };
    return { txt: "Silêncio", cls: "" };
  }


  function updateFilterMeters(cmp) {
    const fams = cmp && cmp.families ? cmp.families : null;
    const active = [];

    FAMILIES.forEach(({ key }) => {
      const card = $(`fm-${key}`);
      if (!card) return;
      const q = (role) => card.querySelector(`[data-role="${role}"]`);
      const d = fams ? fams[key] : null;
      const has = d && d.detected_freq > 0;

      const st = statusText(has ? d.status : "silence");
      q("status").textContent = st.txt;
      q("status").className = `fmeter-status ${st.cls}`;

      const needle = q("needle");
      if (has) {
        const c = Math.max(-50, Math.min(50, d.cents));
        needle.style.left = `${50 + c}%`; // -50 cents = 0%, +50 cents = 100%
        needle.classList.remove("idle");
        const sign = d.cents >= 0 ? "+" : "";
        q("freq").textContent = `${d.detected_freq.toFixed(2)} Hz`;
        q("cents").textContent = `${sign}${d.cents.toFixed(1)} ¢`;
        q("err").textContent = `${d.percent_error.toFixed(3)}%`;
        q("fhr").textContent = `${d.fhr_db.toFixed(1)} dB`;
        active.push({ key, d });
      } else {
        needle.style.left = "50%";
        needle.classList.add("idle");
        ["freq", "cents", "err", "fhr"].forEach((r) => { q(r).textContent = "--"; });
      }
      card.classList.remove("best");
    });

    if (active.length === 0) {
      el.winnerText.textContent = "Aguardando sinal...";
      el.winnerText.classList.add("muted");
      return;
    }
    const nameOf = (k) => FAMILIES.find((f) => f.key === k).name;
    const bestErr = active.reduce((a, b) => (b.d.percent_error < a.d.percent_error ? b : a));
    const bestFhr = active.reduce((a, b) => (b.d.fhr_db > a.d.fhr_db ? b : a));
    $(`fm-${bestFhr.key}`).classList.add("best");
    el.winnerText.classList.remove("muted");
    el.winnerText.innerHTML =
      `Menor erro: <strong>${nameOf(bestErr.key)}</strong><br>` +
      `Mais rejeição de harmônicos: <strong>${nameOf(bestFhr.key)}</strong>`;
  }

  
  function drawGrid(ctx, w, h, cols = 10, rows = 4) {
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    for (let i = 1; i < cols; i++) {
      const x = (w / cols) * i;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let j = 1; j < rows; j++) {
      const y = (h / rows) * j;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
  }

  function drawFreqAxis(ctx, w, h) {
    ctx.fillStyle = "#8b96a6";
    ctx.font = "10.5px Inter, sans-serif";
    for (let f = 0; f <= 1000; f += 200) {
      ctx.fillText(`${f} Hz`, Math.min(w - 38, (f / 1000) * w + 3), h - 5);
    }
  }

  function updateCompareView(cmp, rawSpectrum) {
    if (!cmp || !cmp.families) return;
    const fams = cmp.families;


    const withSignal = FAMILIES.filter(({ key }) => fams[key] && fams[key].detected_freq > 0);
    const bestKey = withSignal.length
      ? withSignal.reduce((a, b) => (fams[b.key].fhr_db > fams[a.key].fhr_db ? b : a)).key
      : null;

    el.liveCompareBody.innerHTML = FAMILIES.map(({ key, cls }) => {
      const d = fams[key];
      if (!d) return "";
      const has = d.detected_freq > 0;
      const sign = d.cents >= 0 ? "+" : "";
      const st = statusText(has ? d.status : "silence");
      const stHtml = st.cls === "ok" ? `<span class="badge-ok">${st.txt}</span>`
        : st.cls === "warn" ? `<span class="badge-warn">${st.txt}</span>`
        : `<span style="color:#8b96a6">${st.txt}</span>`;
      return `<tr class="${key === bestKey ? "best-row" : ""}">
        <td class="${cls}">${d.label}</td>
        <td>${has ? d.detected_freq.toFixed(2) + " Hz" : "--"}</td>
        <td>${has ? d.percent_error.toFixed(4) + "%" : "--"}</td>
        <td>${has ? sign + d.cents.toFixed(1) : "--"}</td>
        <td>${has ? d.fhr_db.toFixed(2) + " dB" + (key === bestKey ? " ★" : "") : "--"}</td>
        <td>${d.elapsed_ms.toFixed(2)} ms</td>
        <td>${stHtml}</td>
      </tr>`;
    }).join("");

    const padB = 20;
    const maxF = 1000.0;

    const cR = el.canvasCmpResp;
    const ctxR = cR.getContext("2d");
    const wR = cR.width, hR = cR.height, plotHR = hR - padB;
    drawGrid(ctxR, wR, plotHR);
    const minDb = -65.0, maxDb = 5.0;
    const dbToY = (db) => ((maxDb - Math.max(minDb, db)) / (maxDb - minDb)) * (plotHR - 8) + 4;

    const y3 = dbToY(-3.0);
    ctxR.setLineDash([4, 4]);
    ctxR.strokeStyle = "rgba(255,255,255,0.28)";
    ctxR.beginPath(); ctxR.moveTo(0, y3); ctxR.lineTo(wR, y3); ctxR.stroke();
    ctxR.setLineDash([]);
    ctxR.fillStyle = "rgba(255,255,255,0.5)";
    ctxR.font = "10.5px Inter, sans-serif";
    ctxR.fillText("−3 dB", wR - 40, y3 - 4);

    FAMILIES.forEach(({ key, color }) => {
      const mag = (fams[key] && fams[key].mag_db) || [];
      ctxR.strokeStyle = color;
      ctxR.lineWidth = 2.0;
      ctxR.beginPath();
      for (let i = 0; i < cmp.resp_freqs.length && i < mag.length; i++) {
        const x = (cmp.resp_freqs[i] / maxF) * wR;
        const y = dbToY(mag[i]);
        if (i === 0) ctxR.moveTo(x, y); else ctxR.lineTo(x, y);
      }
      ctxR.stroke();
    });
    drawFreqAxis(ctxR, wR, hR);

   
    const cS = el.canvasCmpSpec;
    const ctxS = cS.getContext("2d");
    const wS = cS.width, hS = cS.height, plotHS = hS - padB;
    drawGrid(ctxS, wS, plotHS);

    const hasRaw = rawSpectrum && rawSpectrum.freqs && rawSpectrum.raw;
    const allVals = [0.01];
    FAMILIES.forEach(({ key }) => (fams[key].spectrum || []).forEach((v) => allVals.push(v)));
    if (hasRaw) rawSpectrum.raw.forEach((v) => allVals.push(v));
    const maxMag = Math.max(...allVals);
    const magToY = (v) => plotHS - (v / maxMag) * (plotHS - 10);

    if (hasRaw) {
      ctxS.beginPath();
      for (let i = 0; i < rawSpectrum.freqs.length; i++) {
        const x = (rawSpectrum.freqs[i] / maxF) * wS;
        const y = magToY(rawSpectrum.raw[i]);
        if (i === 0) ctxS.moveTo(x, y); else ctxS.lineTo(x, y);
      }
      ctxS.strokeStyle = "rgba(255, 91, 110, 0.55)";
      ctxS.lineWidth = 1.3;
      ctxS.stroke();
      ctxS.lineTo(wS, plotHS); ctxS.lineTo(0, plotHS); ctxS.closePath();
      ctxS.fillStyle = "rgba(255, 91, 110, 0.07)";
      ctxS.fill();
    }

    FAMILIES.forEach(({ key, color }) => {
      const sp = fams[key].spectrum || [];
      ctxS.strokeStyle = color;
      ctxS.lineWidth = 1.8;
      ctxS.beginPath();
      for (let i = 0; i < cmp.spec_freqs.length && i < sp.length; i++) {
        const x = (cmp.spec_freqs[i] / maxF) * wS;
        const y = magToY(sp[i]);
        if (i === 0) ctxS.moveTo(x, y); else ctxS.lineTo(x, y);
      }
      ctxS.stroke();
    });
    drawFreqAxis(ctxS, wS, hS);
  }


  function renderBenchmark(bm) {
    lastBenchmark = bm;
    el.btnExportCsv.disabled = false;
    const cutoffLabel = bm.cutoff_mode === "nominal_scipy" ? "Corte nominal (SciPy)" : "Corte em −3 dB";
    el.benchmarkTitle.textContent =
      `Teste nas 6 cordas (${cutoffLabel}, N=${bm.order}, Rp=${bm.cheby_rp_db} dB, Rs=${bm.cheby_rs_db} dB, janela ${bm.window_type})`;


    const s = bm.summary;
    const stats = FAMILIES.map(({ key, name }) => ({
      name,
      err: Number(s[key].mean_error_pct),
      fhr: Number(s[key].mean_fhr_db),
    }));
    const bestFhr = stats.reduce((a, b) => (b.fhr > a.fhr ? b : a));
    const bestErr = stats.reduce((a, b) => (b.err < a.err ? b : a));
    const list = stats.map((x) => `${x.name}: ${x.err}% de erro, ${x.fhr} dB de FHR`).join(" · ");
    el.benchmarkConclusion.innerHTML =
      `<strong>Conclusão:</strong> os 3 filtros acertam a frequência (menor erro médio: <strong>${bestErr.name}</strong>), ` +
      `mas o <strong>${bestFhr.name}</strong> foi o que mais separou a nota dos harmônicos (maior FHR médio).<br>` +
      `<small>${list}</small>`;
    el.benchmarkConclusion.classList.remove("hidden");

    el.benchmarkBody.innerHTML = bm.rows.map((r) => {
      const fhrs = FAMILIES.map(({ key }) => r[key].fhr_db);
      const maxF = Math.max(...fhrs);
      const cell = (key, cls) => {
        const v = r[key];
        const star = v.fhr_db === maxF ? " ★" : "";
        return `<td>${v.detected_freq.toFixed(2)} Hz <small>(${v.percent_error.toFixed(3)}%)</small></td>
                <td class="${cls}">${v.fhr_db.toFixed(1)} dB${star}</td>`;
      };
      return `<tr>
        <td><strong>${r.string_number}ª (${r.note})</strong></td>
        <td>${r.target_freq.toFixed(2)}</td>
        ${cell("butterworth", "tag-butt")}
        ${cell("cheby1", "tag-cheby1")}
        ${cell("cheby2", "tag-cheby2")}
      </tr>`;
    }).join("");
  }

  function exportBenchmarkCSV() {
    if (!lastBenchmark) return;
    const header = [
      "Corda", "Nota", "f_ref_Hz",
      "Butt_f0_Hz", "Butt_Erro_pct", "Butt_FHR_dB",
      "Cheby1_f0_Hz", "Cheby1_Erro_pct", "Cheby1_FHR_dB",
      "Cheby2_f0_Hz", "Cheby2_Erro_pct", "Cheby2_FHR_dB",
      "cutoff_mode",
    ].join(",");
    const lines = lastBenchmark.rows.map((r) => [
      r.string_number, r.note, r.target_freq,
      r.butterworth.detected_freq, r.butterworth.percent_error, r.butterworth.fhr_db,
      r.cheby1.detected_freq, r.cheby1.percent_error, r.cheby1.fhr_db,
      r.cheby2.detected_freq, r.cheby2.percent_error, r.cheby2.fhr_db,
      lastBenchmark.cutoff_mode,
    ].join(","));
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `comparacao_butterworth_chebyshev_N${lastBenchmark.order}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function bindEvents() {
    // Troca de abas
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
        btn.classList.add("active");
        const target = $(btn.dataset.view);
        if (target) target.classList.add("active");
      });
    });

    el.autoToggle.addEventListener("change", () =>
      postJSON("/api/config", { auto_mode: el.autoToggle.checked })
    );

    [el.btnModeMic, el.btnModeSim].forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.mode === "simulator") {
          stopWebAudioMic();
          const res = await postJSON("/api/input_mode", { mode: "simulator" });
          if (res.status) updateInputModeUI(res.status);
          return;
        }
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
      const res = await postJSON("/api/input_mode", { mode: "microphone", device_id: el.deviceSelect.value });
      if (res.status) updateInputModeUI(res.status);
    });

    
    const setDetune = async (val) => {
      const v = Number(val);
      const txt = `${v >= 0 ? "+" : ""}${v} cents`;
      el.quickDetune.value = String(v);
      el.labDetune.value = String(v);
      el.quickDetuneVal.textContent = txt;
      el.labDetuneVal.textContent = txt;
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

   
    el.filterMode.addEventListener("change", () =>
      postJSON("/api/config", { filter_mode: el.filterMode.value })
    );
    el.cutoffMode.addEventListener("change", () =>
      postJSON("/api/config", { cutoff_mode: el.cutoffMode.value })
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
    const simSlider = (input, label, fmt, field) => {
      input.addEventListener("input", () => {
        const v = Number(input.value);
        label.textContent = fmt(v);
        postJSON("/api/simulator", { [field]: v });
      });
    };
    simSlider(el.labHarm, el.labHarmVal, (v) => `${v.toFixed(2)}×`, "harmonic_boost");
    simSlider(el.labSpur, el.labSpurVal, (v) => v.toFixed(2), "spurious_740hz");
    simSlider(el.labNoise, el.labNoiseVal, (v) => v.toFixed(3), "noise_level");
    simSlider(el.labHum, el.labHumVal, (v) => v.toFixed(2), "hum_60hz");

  
    el.btnRunBenchmark.addEventListener("click", async () => {
      el.btnRunBenchmark.disabled = true;
      el.btnRunBenchmark.textContent = "Executando...";
      try {
        const res = await postJSON("/api/benchmark");
        if (res.ok && res.benchmark) renderBenchmark(res.benchmark);
      } finally {
        el.btnRunBenchmark.disabled = false;
        el.btnRunBenchmark.textContent = "▶ Rodar teste";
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
        updateFilterMeters(data.comparison);
        if ($("viewCompare").classList.contains("active")) {
          updateCompareView(data.comparison, data.spectrum);
        }
      } catch (err) {
        console.error("Erro ao processar quadro APS:", err);
      }
    };
  }

  function animateNeedle(now) {
    const dt = lastNeedleTime ? Math.min(0.05, (now - lastNeedleTime) / 1000) : 0.016;
    lastNeedleTime = now;

    const smoothSpeed = wasNeedleSilence ? 3.5 : 5.5;
    const factor = 1 - Math.exp(-dt * smoothSpeed);
    displayNeedleCents += (targetNeedleCents - displayNeedleCents) * factor;

    const marker = $("needleMarker");
    if (marker) {
      const pct = 50 + (displayNeedleCents / 50) * 38;
      marker.style.left = `${pct.toFixed(2)}%`;
    }
    requestAnimationFrame(animateNeedle);
  }

  async function init() {
    requestAnimationFrame(animateNeedle);
    bindEvents();
    const [pRes, dRes] = await Promise.all([
      fetch("/api/presets").then((r) => r.json()),
      fetch("/api/devices").then((r) => r.json()),
    ]);
    presets = pRes;
    renderPegButtons();
  
    postJSON("/api/config", { tuning_preset: PRESET_KEY }).catch(() => {});

    if (Array.isArray(dRes.devices)) {
      el.deviceSelect.innerHTML = "";
      dRes.devices.forEach((d) => {
        const opt = document.createElement("option");
        opt.value = String(d.id);
        opt.textContent = d.name;
        el.deviceSelect.appendChild(opt);
      });
    }
    if (dRes.status) updateInputModeUI(dRes.status);
    startStream();
  }

  init();
})();
