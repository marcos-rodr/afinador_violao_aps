(() => {
  "use strict";

  // ------------------------------------------------------------------
  // Estado
  // ------------------------------------------------------------------
  let presets = {};
  let presetKey = "standard";
  let toleranceMode = "hz_1_5";
  let currentTargetFreq = 246.94;
  let currentString = null;
  let lastStatus = "silence";
  let lastRms = 0;
  let lastZone = "idle";
  let lastInputMode = null;
  let sweepActive = false;
  let audioCtx = null;
  let lastBenchmark = null;
  let gaugeKey = "";
  let dnExtraSmooth = null;

  // Leituras por corda da afinação atual: { [numero]: { cents, zone } }
  let readings = {};

  let webMicStream = null;
  let webMicCtx = null;
  let webMicProcessor = null;
  let webMicBusy = false;

  // Suavização da agulha e dos avisos
  let targetNeedleCents = 0;
  let displayNeedleCents = 0;
  let lastFrameTime = 0;
  let wasNeedleSilence = true;
  let lastNeedleStringNum = null;
  let visualCueStatus = "silence";
  let pendingCueStatus = "silence";
  let pendingCueCount = 0;

  const GAUGE_RANGE_CENTS = 100; // pontas do arco = semitom vizinho (como na referência)
  const GAUGE_SPAN_DEG = 68;
  const NEAR_MIN_CENTS = 25;
  const ZONE_COLORS = { ok: "#2ee568", near: "#ff9a2e", far: "#ff334b", idle: "#9aa4b2" };
  const reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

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
    tuningChips: $("tuningChips"),
    mainGauge: $("mainGauge"),
    gaugePrompt: $("gaugePrompt"),
    gaugeDetail: $("gaugeDetail"),
    zlOk: $("zlOk"),
    zlNear: $("zlNear"),
    stringTanks: $("stringTanks"),
    tabCanvas: $("tabCanvas"),
    valNote: $("valNote"),
    valStringNum: $("valStringNum"),
    valTarget: $("valTarget"),
    winnerText: $("winnerText"),
    dnStrip: $("dnStrip"),
    dnToggle: $("dnToggle"),
    dnExtra: $("dnExtra"),
    dnGated: $("dnGated"),
    simQuickbar: $("simQuickbar"),
    quickDetune: $("quickDetune"),
    quickDetuneVal: $("quickDetuneVal"),
    btnQuickTuneZero: $("btnQuickTuneZero"),
    btnQuickSweep: $("btnQuickSweep"),
    btnPlayRef: $("btnPlayRef"),
    // Controles da aba Comparação
    filterMode: $("filterMode"),
    butterOrder: $("butterOrder"),
    labRp: $("labRp"),
    labRpVal: $("labRpVal"),
    labRs: $("labRs"),
    labRsVal: $("labRsVal"),
    dnToggleLab: $("dnToggleLab"),
    dnThr: $("dnThr"),
    dnThrVal: $("dnThrVal"),
    dnRange: $("dnRange"),
    dnRangeVal: $("dnRangeVal"),
    dnRed: $("dnRed"),
    dnRedVal: $("dnRedVal"),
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
    canvasDenoise: $("canvasDenoise"),
    dnStopHz: $("dnStopHz"),
    dnExtraLab: $("dnExtraLab"),
    dnPassLab: $("dnPassLab"),
    dnGatedLab: $("dnGatedLab"),
    dnNoteRed: $("dnNoteRed"),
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

  // ------------------------------------------------------------------
  // Notas, tolerância e faixas do medidor
  // ------------------------------------------------------------------
  const NOTE_INDEX = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const SHARP_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
  const FLAT_NAMES = ["C", "D♭", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B"];

  function parseNote(n) {
    const m = /^([A-G])([b#]?)(-?\d)$/.exec(String(n || ""));
    if (!m) return null;
    const pc = NOTE_INDEX[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0);
    return { midi: (Number(m[3]) + 1) * 12 + pc, flat: m[2] === "b" };
  }
  function midiName(midi, flat) {
    const pc = ((midi % 12) + 12) % 12;
    return `${(flat ? FLAT_NAMES : SHARP_NAMES)[pc]}${Math.floor(midi / 12) - 1}`;
  }
  function presetUsesFlats() {
    const p = presets[presetKey];
    return !!(p && p.strings.some((s) => s.note.includes("b")));
  }
  function prettyNote(n) {
    const p = parseNote(n);
    return p ? midiName(p.midi, p.flat) : String(n || "—");
  }
  function neighborNames(note) {
    const p = parseNote(note);
    if (!p) return ["", ""];
    const flat = p.flat || presetUsesFlats();
    return [midiName(p.midi - 1, flat), midiName(p.midi + 1, flat)];
  }

  // Mesmo critério do backend: ±5 cents, ou ±1.5 Hz convertido para cents nesta corda
  function toleranceCents(freq) {
    if (toleranceMode === "cents_5") return 5;
    return 1200 * Math.log2((freq + 1.5) / freq);
  }
  function nearCents(tol) {
    return Math.min(90, Math.max(NEAR_MIN_CENTS, tol + 12));
  }
  function zoneFor(status, cents, freq) {
    if (status === "silence") return "idle";
    if (status === "in_tune") return "ok";
    return Math.abs(cents) <= nearCents(toleranceCents(freq)) ? "near" : "far";
  }
  const clampCents = (c) => Math.max(-GAUGE_RANGE_CENTS, Math.min(GAUGE_RANGE_CENTS, Number(c) || 0));
  const fmtSigned = (v, d = 1) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}`;

  // ------------------------------------------------------------------
  // Medidor em arco (SVG) — usado no cabeçalho e nos mini-medidores por corda
  // ------------------------------------------------------------------
  const SVGNS = "http://www.w3.org/2000/svg";
  const G = { cx: 220, cy: 226, r: 178 };

  function svgEl(tag, attrs, parent) {
    const node = document.createElementNS(SVGNS, tag);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
    if (parent) parent.appendChild(node);
    return node;
  }
  function polar(deg, r) {
    const a = (deg * Math.PI) / 180;
    return [G.cx + r * Math.sin(a), G.cy - r * Math.cos(a)];
  }
  function centsToDeg(c) {
    return (clampCents(c) / GAUGE_RANGE_CENTS) * GAUGE_SPAN_DEG;
  }
  function arcPath(r, d0, d1) {
    const [x0, y0] = polar(d0, r);
    const [x1, y1] = polar(d1, r);
    return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  }

  function buildGauge(svg, { mini = false } = {}) {
    svg.innerHTML = "";
    const s = mini
      ? { arc: 8, zone: 34, zoneR: G.r + 24, needle: 14, hub: 28, endLen: 40 }
      : { arc: 2.5, zone: 15, zoneR: G.r + 11, needle: 4, hub: 13, endLen: 26 };

    const near = svgEl("path", { class: "g-zone near", "stroke-width": s.zone }, svg);
    const ok = svgEl("path", { class: "g-zone ok", "stroke-width": s.zone }, svg);
    svgEl("path", { class: "g-arc", d: arcPath(G.r, -GAUGE_SPAN_DEG, GAUGE_SPAN_DEG), "stroke-width": s.arc }, svg);

    if (!mini) {
      for (let c = -90; c <= 90; c += 10) {
        if (c === 0) continue;
        const major = c % 50 === 0;
        const [x0, y0] = polar(centsToDeg(c), G.r - 4);
        const [x1, y1] = polar(centsToDeg(c), G.r - (major ? 16 : 10));
        svgEl("line", { class: `g-tick${major ? " major" : ""}`, x1: x0, y1: y0, x2: x1, y2: y1, "stroke-width": major ? 2 : 1.5 }, svg);
      }
    }
    [-GAUGE_SPAN_DEG, GAUGE_SPAN_DEG].forEach((d) => {
      const [x0, y0] = polar(d, G.r);
      const [x1, y1] = polar(d, G.r - s.endLen);
      svgEl("line", { class: "g-end", x1: x0, y1: y0, x2: x1, y2: y1, "stroke-width": s.arc }, svg);
    });

    let noteText = null;
    let leftText = null;
    let rightText = null;
    if (!mini) {
      noteText = svgEl("text", { class: "g-note", x: G.cx, y: G.cy - G.r + 60, "font-size": 34 }, svg);
      const [lx, ly] = polar(-GAUGE_SPAN_DEG, G.r - 58);
      const [rx, ry] = polar(GAUGE_SPAN_DEG, G.r - 58);
      leftText = svgEl("text", { class: "g-side", x: lx + 8, y: ly, "font-size": 19 }, svg);
      rightText = svgEl("text", { class: "g-side", x: rx - 8, y: ry, "font-size": 19 }, svg);
    }

    const needle = svgEl("g", { class: "g-needle" }, svg);
    svgEl("line", {
      x1: G.cx, y1: G.cy + (mini ? 0 : 14),
      x2: G.cx, y2: G.cy - G.r + (mini ? 22 : 12),
      "stroke-width": s.needle,
    }, needle);
    svgEl("circle", { class: "g-hub", cx: G.cx, cy: G.cy, r: s.hub }, svg);
    svgEl("circle", { class: "g-hub-inner", cx: G.cx, cy: G.cy, r: s.hub * 0.38 }, svg);

    return {
      setZones(tol, nearC) {
        near.setAttribute("d", arcPath(s.zoneR, centsToDeg(-nearC), centsToDeg(nearC)));
        ok.setAttribute("d", arcPath(s.zoneR, centsToDeg(-tol), centsToDeg(tol)));
      },
      setNeedle(cents) {
        needle.setAttribute("transform", `rotate(${centsToDeg(cents).toFixed(2)} ${G.cx} ${G.cy})`);
      },
      setLabels(center, left, right) {
        if (noteText) noteText.textContent = center;
        if (leftText) leftText.textContent = left;
        if (rightText) rightText.textContent = right;
      },
      setZone(z) {
        svg.dataset.zone = z;
      },
    };
  }

  const mainGauge = buildGauge(el.mainGauge);
  mainGauge.setZones(5, NEAR_MIN_CENTS);
  mainGauge.setLabels("—", "", "");
  mainGauge.setNeedle(0);
  mainGauge.setZone("idle");

  // ------------------------------------------------------------------
  // Afinações (chips) e mini-medidores por corda
  // ------------------------------------------------------------------
  const tankGauges = {};

  function renderTuningChips() {
    el.tuningChips.innerHTML = "";
    Object.entries(presets).forEach(([key, p]) => {
      const b = document.createElement("button");
      b.className = "tuning-chip";
      b.dataset.key = key;
      b.setAttribute("role", "radio");
      const notes = [...p.strings].sort((a, z) => z.number - a.number).map((s) => s.label).join(" ");
      b.innerHTML = `<b>${p.short_name}</b><small>${notes.replace(/b/g, "♭")}</small>`;
      b.title = p.name;
      b.addEventListener("click", () => setPreset(key, true));
      el.tuningChips.appendChild(b);
    });
    syncTuningChips();
  }

  function syncTuningChips() {
    el.tuningChips.querySelectorAll(".tuning-chip").forEach((b) => {
      const on = b.dataset.key === presetKey;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", String(on));
    });
  }

  async function setPreset(key, post) {
    if (!presets[key]) return;
    const changed = key !== presetKey;
    presetKey = key;
    if (changed) readings = {};
    gaugeKey = "";
    syncTuningChips();
    renderTanks();
    layoutTab();
    if (post) await postJSON("/api/config", { tuning_preset: key });
  }

  function renderTanks() {
    const preset = presets[presetKey];
    if (!preset) return;
    el.stringTanks.innerHTML = "";
    Object.keys(tankGauges).forEach((k) => delete tankGauges[k]);

    [...preset.strings].sort((a, z) => z.number - a.number).forEach((s) => {
      const btn = document.createElement("button");
      btn.className = "tank";
      btn.dataset.zone = "idle";
      btn.title = `Corda ${s.number} (${prettyNote(s.note)} · ${s.freq.toFixed(2)} Hz) — clique para fixar e ouvir a referência`;

      const svg = document.createElementNS(SVGNS, "svg");
      svg.setAttribute("viewBox", "0 0 440 250");
      svg.setAttribute("class", "gauge gauge-mini");
      svg.setAttribute("aria-hidden", "true");
      const row = document.createElement("div");
      row.className = "tank-row";
      row.innerHTML = `<span class="tank-note">${prettyNote(s.note)}</span><span class="tank-num">${s.number}ª</span>`;
      const read = document.createElement("div");
      read.className = "tank-read";
      read.textContent = "—";
      btn.append(svg, row, read);

      const g = buildGauge(svg, { mini: true });
      const tol = toleranceCents(s.freq);
      g.setZones(tol, nearCents(tol));
      g.setNeedle(0);
      g.setZone("idle");

      btn.addEventListener("click", () => selectString(s));
      el.stringTanks.appendChild(btn);
      tankGauges[s.number] = { g, btn, read, s, display: 0, tolKey: toleranceMode };
    });
  }

  function updateTanks() {
    const activeNum = currentString ? currentString.number : null;
    Object.values(tankGauges).forEach((t) => {
      if (t.tolKey !== toleranceMode) {
        const tol = toleranceCents(t.s.freq);
        t.g.setZones(tol, nearCents(tol));
        t.tolKey = toleranceMode;
      }
      const r = readings[t.s.number];
      const zone = r ? r.zone : "idle";
      t.btn.dataset.zone = zone;
      t.g.setZone(zone);
      t.btn.classList.toggle("active", t.s.number === activeNum);
      t.read.textContent = !r ? "—" : zone === "ok" ? "✓ afinada" : `${fmtSigned(r.cents, 0)} ¢`;
    });
  }

  async function selectString(s) {
    el.autoToggle.checked = false;
    currentTargetFreq = s.freq;
    playReferenceTone(s.freq);
    await postJSON("/api/config", { auto_mode: false, target_string: s.number });
    await postJSON("/api/simulator", { string_number: s.number });
  }

  // ------------------------------------------------------------------
  // Tablatura (seção inferior): cordas vibrando conforme o sinal
  // ------------------------------------------------------------------
  const tab = { strings: [], w: 0, h: 0, dpr: 1 };

  function layoutTab() {
    const c = el.tabCanvas;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    tab.w = w;
    tab.h = h;
    tab.dpr = dpr;
    const preset = presets[presetKey];
    if (!preset) return;
    const prev = Object.fromEntries(tab.strings.map((s) => [s.number, s]));
    tab.strings = [...preset.strings]
      .sort((a, z) => a.number - z.number) // 1ª (aguda) em cima, como na tablatura
      .map((s) => ({
        number: s.number,
        note: s.note,
        freq: s.freq,
        amp: prev[s.number] ? prev[s.number].amp : 0,
        phase: prev[s.number] ? prev[s.number].phase : s.number * 1.3,
      }));
  }

  function drawTab(dt) {
    if (!tab.w || !tab.strings.length) return;
    const ctx = el.tabCanvas.getContext("2d");
    ctx.setTransform(tab.dpr, 0, 0, tab.dpr, 0, 0);
    ctx.clearRect(0, 0, tab.w, tab.h);

    const padT = 22;
    const padB = 22;
    const x0 = 86;
    const x1 = tab.w - 24;
    const gap = (tab.h - padT - padB) / 5;
    const yBottom = padT + gap * 5;

    // Clave de tablatura
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(220, 228, 238, 0.85)";
    ctx.font = "800 15px Inter, system-ui, sans-serif";
    ["T", "A", "B"].forEach((ch, i) => ctx.fillText(ch, 24, padT + gap * 2.5 + (i - 1) * 19));

    // Compassos, pestana e fim
    ctx.strokeStyle = "rgba(255, 255, 255, 0.07)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const x = x0 + ((x1 - x0) * i) / 4;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, yBottom); ctx.stroke();
    }
    ctx.strokeStyle = "rgba(255, 255, 255, 0.4)";
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(x0, padT - 1); ctx.lineTo(x0, yBottom + 1); ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x1, padT); ctx.lineTo(x1, yBottom); ctx.stroke();

    const activeNum = currentString ? currentString.number : null;
    const sounding = lastStatus !== "silence";

    tab.strings.forEach((s, i) => {
      const y = padT + gap * i;
      const isActive = sounding && s.number === activeNum;
      const targetAmp = isActive && !reduceMotion ? Math.min(gap * 0.42, 2.5 + Math.sqrt(lastRms) * 34) : 0;
      const rate = targetAmp > s.amp ? 16 : 2.4; // ataque rápido, decaimento lento
      s.amp += (targetAmp - s.amp) * (1 - Math.exp(-dt * rate));
      s.phase += dt * 2 * Math.PI * (6 + 9 * Math.min(1.6, s.freq / 330));

      const reading = readings[s.number];
      const zone = isActive ? lastZone : reading ? reading.zone : "idle";
      const lit = isActive || s.amp > 0.4;
      const color = lit ? ZONE_COLORS[zone] : ZONE_COLORS.idle;

      ctx.textAlign = "right";
      ctx.fillStyle = lit ? color : "#8b96a6";
      ctx.font = "700 12px Inter, system-ui, sans-serif";
      ctx.fillText(prettyNote(s.note), x0 - 12, y);

      ctx.beginPath();
      const steps = 80;
      for (let k = 0; k <= steps; k++) {
        const u = k / steps;
        const x = x0 + (x1 - x0) * u;
        const dy = s.amp * (Math.sin(Math.PI * u) * Math.sin(s.phase) + 0.3 * Math.sin(2 * Math.PI * u) * Math.sin(2 * s.phase + 0.7));
        if (k === 0) ctx.moveTo(x, y + dy); else ctx.lineTo(x, y + dy);
      }
      ctx.strokeStyle = color;
      ctx.globalAlpha = lit ? 1 : 0.55;
      ctx.lineWidth = 1 + (s.number - 1) * 0.42;
      if (s.amp > 0.4) { ctx.shadowColor = color; ctx.shadowBlur = 10; }
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;

      if (isActive) {
        // "0" = corda solta na notação de tablatura
        const fx = x0 + 34;
        ctx.beginPath();
        ctx.arc(fx, y, 9, 0, 2 * Math.PI);
        ctx.fillStyle = "#0d1117";
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.textAlign = "center";
        ctx.font = "800 11px Inter, system-ui, sans-serif";
        ctx.fillText("0", fx, y + 0.5);
      }
    });
  }

  // ------------------------------------------------------------------
  // Microfone via WebAudio (fallback quando o PortAudio falha)
  // ------------------------------------------------------------------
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

      syncModeButtons("webaudio");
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

  // ------------------------------------------------------------------
  // Sincronização com o estado do servidor
  // ------------------------------------------------------------------
  function syncModeButtons(mode) {
    lastInputMode = mode;
    const isMic = mode === "microphone" || mode === "webaudio";
    el.btnModeMic.classList.toggle("active", isMic);
    el.btnModeSim.classList.toggle("active", !isMic);
    el.simQuickbar.classList.toggle("hidden", isMic);
    el.deviceSelect.classList.toggle("hidden", mode !== "microphone" || el.deviceSelect.options.length === 0);
    if (mode === "simulator") el.micBanner.classList.add("hidden");
  }

  function updateInputModeUI(status) {
    syncModeButtons(status.input_mode);
    if (status.device_id !== null && status.device_id !== undefined) {
      el.deviceSelect.value = String(status.device_id);
    }
    if (status.mic_error) {
      showBanner(status.mic_error);
    } else if (status.input_mode === "microphone" && status.device_name) {
      showBanner(`Microfone ativo: ${status.device_name}`);
    }
  }

  function applyConfig(cfg) {
    if (!cfg) return;
    toleranceMode = cfg.tolerance_mode || toleranceMode;
    el.autoToggle.checked = !!cfg.auto_mode;
    el.filterMode.value = cfg.filter_mode;
    el.butterOrder.value = String(cfg.butterworth_order);
    el.labRp.value = String(cfg.cheby_rp_db);
    el.labRpVal.textContent = `${Number(cfg.cheby_rp_db).toFixed(1)} dB`;
    el.labRs.value = String(cfg.cheby_rs_db);
    el.labRsVal.textContent = `${Number(cfg.cheby_rs_db).toFixed(0)} dB`;
    el.windowType.value = cfg.window_type;
    el.detectorMethod.value = cfg.detector_method;
    el.toleranceMode.value = cfg.tolerance_mode;
    el.notch60.checked = !!cfg.notch_60hz;
    if ("denoiser_enabled" in cfg) {
      el.dnToggle.checked = !!cfg.denoiser_enabled;
      el.dnToggleLab.checked = !!cfg.denoiser_enabled;
      el.dnThr.value = String(cfg.denoiser_threshold_db);
      el.dnThrVal.textContent = `${Math.round(cfg.denoiser_threshold_db)} dB`;
      el.dnRange.value = String(cfg.denoiser_range_db);
      el.dnRangeVal.textContent = `${Math.round(cfg.denoiser_range_db)} dB`;
      el.dnRed.value = String(cfg.denoiser_reduction_db);
      el.dnRedVal.textContent = `${Math.round(cfg.denoiser_reduction_db)} dB`;
    }
  }

  // ------------------------------------------------------------------
  // Afinador: medidor, mini-medidores, cartões
  // ------------------------------------------------------------------
  function updateTunerUI(data) {
    const str = data.string || { number: 2, note: "B3", freq: 246.94 };
    currentString = str;
    currentTargetFreq = str.freq;
    lastStatus = data.status || "silence";
    lastRms = Math.max(0, data.rms || 0);
    if (data.tolerance_mode) toleranceMode = data.tolerance_mode;

    const vuPct = Math.min(100, Math.round(Math.sqrt(lastRms * 18) * 100));
    el.vuFill.style.width = `${vuPct}%`;

    el.valNote.textContent = prettyNote(str.note);
    el.valStringNum.textContent = `Corda ${str.number}`;
    el.valTarget.textContent = `${Number(data.target_freq || str.freq).toFixed(2)} Hz`;

    const isSilence = lastStatus === "silence";
    const rawCents = isSilence ? 0 : clampCents(data.cents);
    if (isSilence) {
      targetNeedleCents = 0;
    } else if (wasNeedleSilence || lastNeedleStringNum !== str.number) {
      targetNeedleCents = rawCents;
    } else {
      targetNeedleCents += 0.24 * (rawCents - targetNeedleCents);
    }
    wasNeedleSilence = isSilence;
    lastNeedleStringNum = str.number;

    // Debounce dos avisos (evita piscar entre estados)
    if (lastStatus === visualCueStatus) {
      pendingCueStatus = lastStatus;
      pendingCueCount = 0;
    } else {
      if (lastStatus === pendingCueStatus) pendingCueCount += 1;
      else { pendingCueStatus = lastStatus; pendingCueCount = 1; }
      if (pendingCueCount >= (lastStatus === "silence" ? 3 : 2)) {
        visualCueStatus = lastStatus;
        pendingCueCount = 0;
      }
    }

    // Faixas do medidor conforme corda + afinação + critério de tolerância
    const tol = toleranceCents(str.freq);
    const nearC = nearCents(tol);
    const key = `${presetKey}|${str.number}|${toleranceMode}`;
    if (key !== gaugeKey) {
      gaugeKey = key;
      mainGauge.setZones(tol, nearC);
      const [left, right] = neighborNames(str.note);
      mainGauge.setLabels(prettyNote(str.note), left, right);
      el.zlOk.textContent = `±${tol < 10 ? tol.toFixed(1) : Math.round(tol)} ¢`;
      el.zlNear.textContent = `±${Math.round(nearC)} ¢`;
    }

    if (!isSilence) {
      readings[str.number] = { cents: rawCents, zone: zoneFor(lastStatus, rawCents, str.freq) };
    }
    lastZone = zoneFor(lastStatus, rawCents, str.freq);

    const visualZone = zoneFor(visualCueStatus, targetNeedleCents, str.freq);
    mainGauge.setZone(visualZone);
    el.gaugePrompt.dataset.zone = visualZone;
    const low = targetNeedleCents < 0;
    if (visualZone === "idle") {
      el.gaugePrompt.textContent = "Toque!";
      el.gaugeDetail.textContent = `Alvo ${prettyNote(str.note)} · ${Number(str.freq).toFixed(2)} Hz`;
    } else {
      el.gaugePrompt.textContent =
        visualZone === "ok" ? "Afinada!" :
        visualZone === "near" ? (low ? "Quase · aperte" : "Quase · afrouxe") :
        (low ? "Aperte a corda" : "Afrouxe a corda");
      if (!isSilence) {
        el.gaugeDetail.textContent =
          `${Number(data.detected_freq).toFixed(2)} Hz · ${fmtSigned(Number(data.cents))} ¢ · alvo ${Number(data.target_freq).toFixed(2)} Hz`;
      }
    }

    updateTanks();
  }

  function updateDenoiserUI(dn) {
    if (!dn) return;
    const on = !!dn.enabled;
    const extra = dn.stopband_extra_db;
    el.dnStrip.classList.toggle("off", !on);
    let extraTxt = "desligado";
    if (on && (extra === null || extra === undefined)) {
      extraTxt = "sem filtro";
      dnExtraSmooth = null;
    } else if (on) {
      dnExtraSmooth = dnExtraSmooth === null ? extra : dnExtraSmooth + 0.3 * (extra - dnExtraSmooth);
      extraTxt = `+${dnExtraSmooth.toFixed(1)} dB`;
    } else {
      dnExtraSmooth = null;
    }
    const gatedTxt = on ? `${Number(dn.gated_pct).toFixed(0)}%` : "—";
    el.dnExtra.textContent = extraTxt;
    el.dnGated.textContent = gatedTxt;
    el.dnExtraLab.textContent = extraTxt;
    el.dnGatedLab.textContent = gatedTxt;
    el.dnPassLab.textContent = on && dn.passband_removed_db !== null && dn.passband_removed_db !== undefined
      ? `−${Math.max(0, dn.passband_removed_db).toFixed(2)} dB` : "—";
    el.dnStopHz.textContent = dn.stopband_hz ? Math.round(dn.stopband_hz) : "—";
    el.dnNoteRed.textContent = Math.round(dn.reduction_db);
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
        needle.style.left = `${50 + c}%`;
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

  // ------------------------------------------------------------------
  // Aba Comparação: gráficos
  // ------------------------------------------------------------------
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
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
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
    ctxR.textAlign = "left";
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

  // Espectro em dB: saída do IIR × saída do denoiser, com a banda de rejeição sombreada
  function drawDenoiseChart(spec, dn) {
    const c = el.canvasDenoise;
    if (!c || !spec || !spec.freqs || !spec.filtered) return;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height, padB = 20, plotH = h - padB;
    const maxF = 1000.0;
    drawGrid(ctx, w, plotH, 10, 5);

    const pre = spec.pre_denoise || spec.filtered;
    const toDb = (v) => 20 * Math.log10(Math.max(1e-7, v));
    const top = Math.max(...pre.map(toDb), -60) + 6;
    const span = 100;
    const dbToY = (db) => ((top - Math.max(top - span, db)) / span) * (plotH - 6) + 3;
    const xOf = (f) => (f / maxF) * w;

    if (dn && dn.stopband_hz) {
      const xs = xOf(dn.stopband_hz);
      ctx.fillStyle = "rgba(255, 51, 75, 0.07)";
      ctx.fillRect(xs, 0, w - xs, plotH);
      ctx.strokeStyle = "rgba(255, 51, 75, 0.45)";
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(xs, 0); ctx.lineTo(xs, plotH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(255, 120, 135, 0.85)";
      ctx.font = "600 10.5px Inter, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText("banda de rejeição", xs + 6, 6);
    }

    const plot = (arr, stroke, width, fill) => {
      ctx.beginPath();
      for (let i = 0; i < spec.freqs.length && i < arr.length; i++) {
        const x = xOf(spec.freqs[i]);
        const y = dbToY(toDb(arr[i]));
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke();
      if (fill) {
        ctx.lineTo(w, plotH); ctx.lineTo(0, plotH); ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
      }
    };
    plot(pre, "rgba(154, 164, 178, 0.85)", 1.4, "rgba(154, 164, 178, 0.06)");
    if (dn && dn.enabled) plot(spec.filtered, "#2ee568", 1.8, null);

    ctx.fillStyle = "#8b96a6";
    ctx.font = "10.5px Inter, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    [0, 40, 80].forEach((d) => ctx.fillText(d === 0 ? "0 dB" : `−${d}`, 4, dbToY(top - 6 - d)));
    drawFreqAxis(ctx, w, h);
  }

  function renderBenchmark(bm) {
    lastBenchmark = bm;
    el.btnExportCsv.disabled = false;
    el.benchmarkTitle.textContent =
      `Teste nas 6 cordas (N=${bm.order}, Rp=${bm.cheby_rp_db} dB, Rs=${bm.cheby_rs_db} dB, janela ${bm.window_type})`;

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
    ].join(",");
    const lines = lastBenchmark.rows.map((r) => [
      r.string_number, r.note, r.target_freq,
      r.butterworth.detected_freq, r.butterworth.percent_error, r.butterworth.fhr_db,
      r.cheby1.detected_freq, r.cheby1.percent_error, r.cheby1.fhr_db,
      r.cheby2.detected_freq, r.cheby2.percent_error, r.cheby2.fhr_db,
    ].join(","));
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `comparacao_butterworth_chebyshev_N${lastBenchmark.order}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ------------------------------------------------------------------
  // Eventos
  // ------------------------------------------------------------------
  function bindEvents() {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
        btn.classList.add("active");
        const target = $(btn.dataset.view);
        if (target) target.classList.add("active");
        if (btn.dataset.view === "viewTuner") layoutTab();
      });
    });

    window.addEventListener("resize", layoutTab);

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

    // Denoiser de saída (os dois interruptores ficam sincronizados)
    const setDenoiser = (on) => {
      el.dnToggle.checked = on;
      el.dnToggleLab.checked = on;
      postJSON("/api/config", { denoiser_enabled: on });
    };
    el.dnToggle.addEventListener("change", () => setDenoiser(el.dnToggle.checked));
    el.dnToggleLab.addEventListener("change", () => setDenoiser(el.dnToggleLab.checked));
    const cfgSlider = (input, label, field) => {
      input.addEventListener("input", () => {
        const v = Number(input.value);
        label.textContent = `${v} dB`;
        postJSON("/api/config", { [field]: v });
      });
    };
    cfgSlider(el.dnThr, el.dnThrVal, "denoiser_threshold_db");
    cfgSlider(el.dnRange, el.dnRangeVal, "denoiser_range_db");
    cfgSlider(el.dnRed, el.dnRedVal, "denoiser_reduction_db");

    el.windowType.addEventListener("change", () =>
      postJSON("/api/config", { window_type: el.windowType.value })
    );
    el.detectorMethod.addEventListener("change", () =>
      postJSON("/api/config", { detector_method: el.detectorMethod.value })
    );
    el.toleranceMode.addEventListener("change", () => {
      toleranceMode = el.toleranceMode.value;
      gaugeKey = "";
      postJSON("/api/config", { tolerance_mode: el.toleranceMode.value });
    });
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
        if (data.input_mode && data.input_mode !== lastInputMode) syncModeButtons(data.input_mode);
        updateTunerUI(data);
        updateFilterMeters(data.comparison);
        updateDenoiserUI(data.denoiser);
        if ($("viewCompare").classList.contains("active")) {
          updateCompareView(data.comparison, data.spectrum);
          drawDenoiseChart(data.spectrum, data.denoiser);
        }
      } catch (err) {
        console.error("Erro ao processar quadro APS:", err);
      }
    };
  }

  // Um único laço de animação: agulha principal, mini-medidores e tablatura
  function frame(now) {
    const dt = lastFrameTime ? Math.min(0.05, (now - lastFrameTime) / 1000) : 0.016;
    lastFrameTime = now;

    const speed = wasNeedleSilence ? 3.5 : 5.5;
    displayNeedleCents += (targetNeedleCents - displayNeedleCents) * (1 - Math.exp(-dt * speed));
    mainGauge.setNeedle(displayNeedleCents);

    Object.values(tankGauges).forEach((t) => {
      const r = readings[t.s.number];
      const target = r ? r.cents : 0;
      t.display += (target - t.display) * (1 - Math.exp(-dt * 6));
      t.g.setNeedle(t.display);
    });

    if ($("viewTuner").classList.contains("active")) drawTab(dt);
    requestAnimationFrame(frame);
  }

  async function init() {
    bindEvents();
    const [pRes, dRes] = await Promise.all([
      fetch("/api/presets").then((r) => r.json()),
      fetch("/api/devices").then((r) => r.json()),
    ]);
    presets = pRes;
    const cfg = dRes.status && dRes.status.config;
    applyConfig(cfg);
    renderTuningChips();
    await setPreset(cfg && presets[cfg.tuning_preset] ? cfg.tuning_preset : "standard", false);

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
    requestAnimationFrame(frame);
    startStream();
  }

  init();
})();
