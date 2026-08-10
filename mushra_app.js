(() => {
  "use strict";

  const manifest = window.MUSHRA_MANIFEST;
  const runtime = window.MUSHRA_RUNTIME || {};
  if (!manifest) throw new Error("Frozen listening manifest is missing.");

  const $ = id => document.getElementById(id);
  const stages = ["setup", "screen", "training", "rating", "submit"];
  const screens = ["setup", "screen", "training", "rating", "breakScreen", "submit", "unsupported"];
  let inviteCode = "";
  let state = {
    started_at: "",
    participant: {},
    headphone_screen: null,
    training_heard: [],
    item_order: [],
    scores: {},
    item_index: 0,
    break_completed: false,
    completed_at: ""
  };
  let storageKey = "";
  let transport = null;
  let screen = { practice: true, trial: 0, correct: 0, answer: -1, played: false };
  let breakTimer = null;

  function hash(text) {
    let h = 2166136261;
    for (const character of text) { h ^= character.charCodeAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  function shuffled(values, seed) {
    const output = [...values];
    let value = seed || 1;
    for (let index = output.length - 1; index > 0; index -= 1) {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      const swap = value % (index + 1);
      [output[index], output[swap]] = [output[swap], output[index]];
    }
    return output;
  }

  function save() {
    if (storageKey) localStorage.setItem(storageKey, JSON.stringify(state));
  }

  function restore() {
    const raw = storageKey ? localStorage.getItem(storageKey) : null;
    if (!raw) return false;
    try { state = { ...state, ...JSON.parse(raw) }; return true; } catch (_) { return false; }
  }

  function showScreen(id, navStage = id) {
    stopAllAudio();
    for (const screenId of screens) $(screenId).hidden = screenId !== id;
    document.querySelectorAll(".steps li").forEach(item => {
      const stageIndex = stages.indexOf(item.dataset.stage);
      const activeIndex = stages.indexOf(navStage);
      item.classList.toggle("active", item.dataset.stage === navStage);
      item.classList.toggle("complete", stageIndex >= 0 && stageIndex < activeIndex);
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function browserEligible() {
    const ua = navigator.userAgent;
    const desktop = !/Android|iPhone|iPad|Mobile/i.test(ua) && window.innerWidth >= 760;
    const browser = /(Chrome|Edg)\//.test(ua);
    return desktop && browser;
  }

  class SynchronizedTransport {
    constructor() {
      this.context = null;
      this.buffers = new Map();
      this.sources = new Map();
      this.gains = new Map();
      this.selected = "reference";
      this.startedAt = 0;
      this.offset = 0;
      this.playing = false;
      this.duration = manifest.duration_seconds;
      this.animation = 0;
    }

    async contextReady() {
      if (!this.context) this.context = new AudioContext({ sampleRate: manifest.sample_rate });
      if (this.context.state === "suspended") await this.context.resume();
    }

    async load(item) {
      this.stop();
      await this.contextReady();
      this.buffers.clear();
      const entries = [["reference", item.reference], ...item.conditions.map(value => [value.condition_code, value.audio])];
      const decoded = await Promise.all(entries.map(async ([key, path]) => {
        const response = await fetch(path, { cache: "force-cache" });
        if (!response.ok) throw new Error(`Could not load audio (${response.status}).`);
        return [key, await this.context.decodeAudioData(await response.arrayBuffer())];
      }));
      decoded.forEach(([key, buffer]) => this.buffers.set(key, buffer));
      this.duration = Math.min(...decoded.map(([, buffer]) => buffer.duration));
      $("timeTotal").textContent = this.duration.toFixed(1);
      this.selected = "reference";
      this.updateSelectedButtons();
    }

    start() {
      if (!this.buffers.size || this.playing) return;
      this.sources.clear(); this.gains.clear();
      const when = this.context.currentTime + 0.02;
      for (const [key, buffer] of this.buffers) {
        const source = this.context.createBufferSource();
        const gain = this.context.createGain();
        source.buffer = buffer; source.loop = true; source.loopEnd = this.duration;
        gain.gain.value = key === this.selected ? 1 : 0;
        source.connect(gain).connect(this.context.destination);
        source.start(when, this.offset % this.duration);
        this.sources.set(key, source); this.gains.set(key, gain);
      }
      this.startedAt = when - this.offset;
      this.playing = true;
      $("playPause").textContent = "Pause";
      this.tick();
    }

    pause() {
      if (!this.playing) return;
      this.offset = (this.context.currentTime - this.startedAt) % this.duration;
      this.stopSources();
      $("playPause").textContent = "Resume";
    }

    stopSources() {
      for (const source of this.sources.values()) { try { source.stop(); } catch (_) {} }
      this.sources.clear(); this.gains.clear(); this.playing = false;
      cancelAnimationFrame(this.animation);
    }

    stop() {
      this.stopSources(); this.offset = 0;
      if ($("playPause")) $("playPause").textContent = "Play selected";
      if ($("timeCurrent")) $("timeCurrent").textContent = "0.0";
    }

    select(key) {
      if (!this.buffers.has(key)) return;
      this.selected = key;
      if (this.playing) {
        const now = this.context.currentTime;
        for (const [candidate, gain] of this.gains) {
          gain.gain.cancelScheduledValues(now);
          gain.gain.setTargetAtTime(candidate === key ? 1 : 0, now, 0.006);
        }
      }
      this.updateSelectedButtons();
    }

    updateSelectedButtons() {
      document.querySelectorAll("[data-source]").forEach(button => button.classList.toggle("selected", button.dataset.source === this.selected));
      $("selectReference").classList.toggle("selected", this.selected === "reference");
    }

    tick() {
      if (!this.playing) return;
      const position = Math.max(0, (this.context.currentTime - this.startedAt) % this.duration);
      $("timeCurrent").textContent = position.toFixed(1);
      this.animation = requestAnimationFrame(() => this.tick());
    }
  }

  function stopAllAudio() {
    if (transport) transport.stop();
    if (window.__screenSource) {
      try {
        if (typeof window.__screenSource.pause === "function") {
          window.__screenSource.pause(); window.__screenSource.currentTime = 0;
        } else { window.__screenSource.stop(); }
      } catch (_) {}
      window.__screenSource = null;
    }
  }

  function setupMetadata() {
    return {
      age_18_or_over: $("ageCheck").checked,
      headphones: $("headphoneCheck").checked,
      desktop_browser: browserEligible(),
      quiet_environment: $("quietCheck").checked,
      audio_enhancements_off: $("enhancementCheck").checked,
      headphone_type: $("headphoneType").value,
      headphone_model: $("headphoneModel").value.trim(),
      experience_group: $("experienceGroup").value,
      years_experience: $("yearsExperience").value,
      hearing_self_report: $("hearingSelfReport").value
    };
  }

  function screenOrder(trial, practice = false) {
    const seed = hash(`${inviteCode}:${practice ? "practice" : "screen"}:${trial}`);
    return shuffled(["target", "normal", "antiphase"], seed);
  }

  async function playHeadphoneTrial() {
    const context = new AudioContext({ sampleRate: 48000 });
    const order = screenOrder(screen.trial, screen.practice);
    const frequency = screen.practice ? 1000 : 200;
    const intervalSeconds = 0.58;
    const gapSeconds = 0.24;
    const leadSeconds = 0.18;
    const total = leadSeconds + 3 * intervalSeconds + 2 * gapSeconds + 0.18;
    const buffer = context.createBuffer(2, Math.ceil(total * context.sampleRate), context.sampleRate);
    const left = buffer.getChannelData(0); const right = buffer.getChannelData(1);
    order.forEach((kind, interval) => {
      const start = Math.round((leadSeconds + interval * (intervalSeconds + gapSeconds)) * context.sampleRate);
      const count = Math.round(intervalSeconds * context.sampleRate);
      const amplitude = kind === "target" ? (screen.practice ? 0.035 : 0.06) : 0.12;
      for (let n = 0; n < count; n += 1) {
        const edge = Math.min(1, n / 240, (count - n - 1) / 240);
        const value = amplitude * Math.max(0, edge) * Math.sin(2 * Math.PI * frequency * n / context.sampleRate);
        left[start + n] = value;
        right[start + n] = kind === "antiphase" ? -value : value;
      }
    });
    const source = context.createBufferSource(); source.buffer = buffer; source.connect(context.destination); source.start();
    window.__screenSource = source;
    screen.answer = order.indexOf("target"); screen.played = true;
    $("playScreenTrial").disabled = true;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
    $("screenFeedback").textContent = "Listen to all three intervals…";
    source.onended = () => {
      window.__screenSource = null;
      document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = false; });
      $("screenFeedback").textContent = "Choose the interval that sounded quietest.";
      context.close();
    };
  }

  function chooseScreenInterval(choice) {
    if (!screen.played) return;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
    const correct = choice === screen.answer;
    if (screen.practice) {
      $("screenFeedback").textContent = correct ? "Correct. The six scored trials now begin; no feedback will be shown." : "That was not the quietest interval. Listen once more before the scored trials.";
      if (correct) {
        screen = { practice: false, trial: 0, correct: 0, answer: -1, played: false };
        setTimeout(renderScreenTrial, 1200);
      } else { screen.played = false; }
      return;
    }
    if (correct) screen.correct += 1;
    screen.trial += 1; screen.played = false;
    if (screen.trial >= 6) {
      const passed = screen.correct >= 5;
      state.headphone_screen = { correct: screen.correct, total: 6, passed, method: "Woods anti-phase 3AFC" };
      save();
      if (passed) {
        $("screenFeedback").textContent = "Headphone check passed. Loading familiarization material…";
        setTimeout(renderTraining, 700);
      } else {
        $("screenFeedback").textContent = "The headphone check did not pass. This session cannot continue. Confirm stereo headphone routing with the administrator.";
        $("playScreenTrial").disabled = true;
      }
      return;
    }
    $("screenFeedback").textContent = "Response recorded.";
    setTimeout(renderScreenTrial, 450);
  }

  function renderScreenTrial() {
    $("screenTrialLabel").textContent = screen.practice ? "Practice" : `Trial ${screen.trial + 1} of 6`;
    $("screenScoreLabel").textContent = screen.practice ? "One guided trial" : "No feedback during scored trials";
    $("screenFeedback").textContent = "Play the trial when ready.";
    $("playScreenTrial").disabled = false;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
  }

  function simpleAudioButton(label, path, onPlayed) {
    const row = document.createElement("div"); row.className = "training-row";
    const name = document.createElement("strong"); name.textContent = label;
    const button = document.createElement("button"); button.textContent = "Play";
    const heard = document.createElement("span"); heard.className = "heard-state"; heard.textContent = "Not heard";
    button.onclick = () => {
      stopAllAudio();
      const audio = new Audio(path); audio.play(); window.__screenSource = audio; button.disabled = true; heard.textContent = "Playing";
      audio.onended = () => {
        window.__screenSource = null; button.disabled = false;
        if (!state.training_heard.includes(label)) state.training_heard.push(label);
        row.classList.add("heard"); heard.textContent = "Heard"; save(); onPlayed();
      };
    };
    if (state.training_heard.includes(label)) { row.classList.add("heard"); heard.textContent = "Heard"; }
    row.append(name, button, heard); return row;
  }

  function renderTraining() {
    showScreen("training");
    const examples = [["Real wet reference", manifest.training.reference], ...manifest.training.examples.map(value => [value.label, value.audio])];
    const list = $("trainingButtons"); list.replaceChildren();
    const update = () => {
      const heard = new Set(state.training_heard);
      $("trainingStatus").textContent = `${heard.size} of ${examples.length} examples heard`;
      $("finishTraining").disabled = examples.some(([label]) => !heard.has(label));
    };
    examples.forEach(([label, path]) => list.append(simpleAudioButton(label, path, update)));
    update();
  }

  function orderedItems() {
    const byId = new Map(manifest.items.map(item => [item.item_id, item]));
    return state.item_order.map(id => byId.get(id));
  }

  function scoreKey(itemId, code) { return `${itemId}|${code}`; }

  async function renderRating() {
    showScreen("rating");
    const item = orderedItems()[state.item_index];
    $("itemProgress").textContent = `Material ${state.item_index + 1} of ${manifest.items.length}`;
    $("ratingStatus").textContent = "Loading synchronized audio…";
    $("previousItem").disabled = state.item_index === 0;
    $("nextItem").textContent = state.item_index === manifest.items.length - 1 ? "Review submission" : "Next material";
    const conditions = shuffled(item.conditions, hash(`${inviteCode}:${item.item_id}:conditions`));
    const list = $("conditionRows"); list.replaceChildren();
    conditions.forEach((condition, position) => {
      const key = scoreKey(item.item_id, condition.condition_code);
      const row = document.createElement("div"); row.className = "condition-row";
      if (Object.hasOwn(state.scores, key)) row.classList.add("rated");
      const label = document.createElement("strong"); label.textContent = `System ${String.fromCharCode(65 + position)}`;
      const select = document.createElement("button"); select.textContent = "Select"; select.className = "source-button"; select.dataset.source = condition.condition_code;
      select.onclick = () => transport.select(condition.condition_code);
      const slider = document.createElement("input"); slider.type = "range"; slider.min = "0"; slider.max = "100"; slider.step = "1"; slider.value = Object.hasOwn(state.scores, key) ? state.scores[key] : 50;
      slider.setAttribute("aria-label", `${label.textContent} quality score`);
      const value = document.createElement("span"); value.className = "score-value"; value.textContent = Object.hasOwn(state.scores, key) ? state.scores[key] : "—";
      slider.oninput = () => { state.scores[key] = Number(slider.value); value.textContent = slider.value; row.classList.add("rated"); $("ratingStatus").textContent = "Saved locally"; save(); };
      row.append(label, select, slider, value); list.append(row);
    });
    $("selectReference").dataset.source = "reference";
    try {
      if (!transport) transport = new SynchronizedTransport();
      await transport.load(item);
      $("ratingStatus").textContent = "Ready. Select a source and start playback.";
    } catch (error) {
      $("ratingStatus").textContent = `Audio loading failed: ${error.message}`;
    }
  }

  function itemComplete(item) {
    return item.conditions.every(condition => Object.hasOwn(state.scores, scoreKey(item.item_id, condition.condition_code)));
  }

  function startBreak() {
    showScreen("breakScreen", "rating");
    let remaining = 120;
    $("continueAfterBreak").disabled = true;
    clearInterval(breakTimer);
    const tick = () => {
      $("breakClock").textContent = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
      if (remaining <= 0) { clearInterval(breakTimer); $("continueAfterBreak").disabled = false; }
      remaining -= 1;
    };
    tick(); breakTimer = setInterval(tick, 1000);
  }

  function renderSubmit() {
    showScreen("submit");
    state.completed_at = new Date().toISOString(); save();
    $("submissionSummary").textContent = `${Object.keys(state.scores).length} ratings across ${manifest.items.length} materials are ready. The submission contains no name, email address or student identifier.`;
  }

  function submissionPayload() {
    const scores = [];
    for (const item of manifest.items) for (const condition of item.conditions) scores.push({ item_id: item.item_id, condition_code: condition.condition_code, score: state.scores[scoreKey(item.item_id, condition.condition_code)] });
    return {
      package_id: manifest.package_id,
      phase: manifest.phase,
      consent_version: manifest.consent_version,
      invite_code: inviteCode,
      participant: state.participant,
      headphone_screen: state.headphone_screen,
      started_at: state.started_at,
      completed_at: state.completed_at || new Date().toISOString(),
      scores
    };
  }

  function csvEscape(value) { const text = String(value ?? ""); return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; }

  function downloadBackup(payload, receipt) {
    const metadata = { submission_id: receipt.submission_id, receipt_sha256: receipt.receipt_sha256, package_id: payload.package_id, phase: payload.phase, consent_version: payload.consent_version, ...payload.participant, headphone_screen_correct: payload.headphone_screen.correct, headphone_screen_total: payload.headphone_screen.total, started_at: payload.started_at, completed_at: payload.completed_at };
    const headers = [...Object.keys(metadata), "item_id", "condition_code", "score"];
    const lines = [headers.map(csvEscape).join(",")];
    payload.scores.forEach(score => lines.push([...Object.values(metadata), score.item_id, score.condition_code, score.score].map(csvEscape).join(",")));
    const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/csv" });
    const link = document.createElement("a"); link.href = URL.createObjectURL(blob); link.download = `${payload.package_id}_${receipt.submission_id}.csv`; link.click(); URL.revokeObjectURL(link.href);
  }

  async function submit() {
    const payload = submissionPayload();
    $("submitScores").disabled = true; $("submitStatus").textContent = "Submitting…";
    let receipt;
    let localBackupOnly = false;
    try {
      if (!runtime.submission_endpoint) {
        if (manifest.phase !== "pilot") throw new Error("Formal submission service is not configured.");
        localBackupOnly = true;
        const localId = `LOCAL-PILOT-${Date.now().toString(36).toUpperCase()}`;
        receipt = { submission_id: localId, receipt_sha256: "LOCAL_BACKUP_ONLY", accepted_at: new Date().toISOString() };
      } else {
        const response = await fetch(runtime.submission_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
        const body = await response.json();
        if (!response.ok) throw new Error(body.detail || body.error || `HTTP ${response.status}`);
        receipt = body;
      }
      downloadBackup(payload, receipt);
      $("submitStatus").textContent = localBackupOnly
        ? "Pilot ratings were saved only to the downloaded CSV; they were not uploaded. Send the CSV to the study administrator."
        : "Submission accepted. A CSV backup has been downloaded.";
      $("receipt").hidden = false;
      $("receipt").textContent = `${localBackupOnly ? "Local backup" : "Receipt"}: ${receipt.submission_id} · ${receipt.receipt_sha256}`;
      localStorage.removeItem(storageKey);
    } catch (error) {
      downloadBackup(payload, { submission_id: "UNSUBMITTED-BACKUP", receipt_sha256: "NOT_ACCEPTED" });
      $("submitStatus").textContent = `Submission failed: ${error.message}. A local backup was downloaded; contact the administrator before retrying.`;
      $("submitScores").disabled = false;
    }
  }

  $("setupForm").onsubmit = event => {
    event.preventDefault();
    if (!browserEligible()) { showScreen("unsupported"); return; }
    inviteCode = $("inviteCode").value.trim();
    const participant = setupMetadata();
    if (!inviteCode || Object.values(participant).some(value => value === "" || value === false)) { $("setupError").textContent = "Complete every field and confirmation before continuing."; return; }
    if (participant.hearing_self_report === "uncorrected") { $("setupError").textContent = "This protocol requires no known uncorrected hearing difficulty."; return; }
    storageKey = `causalfx-mushra:${manifest.package_id}:${hash(inviteCode)}`;
    const resumed = restore();
    state.participant = participant;
    if (!state.started_at) state.started_at = new Date().toISOString();
    if (!state.item_order.length) state.item_order = shuffled(manifest.items.map(item => item.item_id), hash(`${inviteCode}:items`));
    save();
    if (resumed && state.headphone_screen?.passed) {
      if (state.training_heard.length >= manifest.training.examples.length + 1) renderRating(); else renderTraining();
    } else { showScreen("screen"); renderScreenTrial(); }
  };

  $("playScreenTrial").onclick = playHeadphoneTrial;
  document.querySelectorAll(".interval-buttons button").forEach(button => { button.onclick = () => chooseScreenInterval(Number(button.dataset.choice)); });
  $("finishTraining").onclick = renderRating;
  $("selectReference").onclick = () => transport.select("reference");
  $("playPause").onclick = async () => { await transport.contextReady(); if (transport.playing) transport.pause(); else transport.start(); };
  $("stopAudio").onclick = () => transport.stop();
  $("previousItem").onclick = () => { if (state.item_index > 0) { state.item_index -= 1; save(); renderRating(); } };
  $("nextItem").onclick = () => {
    const item = orderedItems()[state.item_index];
    if (!itemComplete(item)) { $("ratingStatus").textContent = "Score all seven systems before continuing."; return; }
    if (state.item_index === manifest.items.length - 1) { renderSubmit(); return; }
    state.item_index += 1; save();
    if (state.item_index === manifest.break_after_item && !state.break_completed) startBreak(); else renderRating();
  };
  $("continueAfterBreak").onclick = () => { state.break_completed = true; save(); renderRating(); };
  $("returnToRatings").onclick = renderRating;
  $("submitScores").onclick = submit;

  $("phaseBadge").textContent = manifest.phase === "pilot" ? "Pilot · not reportable" : "Formal study";
  $("pilotNotice").hidden = manifest.phase !== "pilot";
  $("packageLabel").textContent = `${manifest.package_id} · ${manifest.sample_rate / 1000} kHz · ${manifest.duration_seconds.toFixed(1)} s materials`;
  if (!browserEligible()) showScreen("unsupported");
})();
