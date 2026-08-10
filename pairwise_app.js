(() => {
  "use strict";

  const manifest = window.PAIRWISE_MANIFEST;
  const runtime = window.PAIRWISE_RUNTIME || {};
  if (!manifest) throw new Error("Frozen pairwise manifest is missing.");

  const $ = id => document.getElementById(id);
  const stages = ["setup", "screen", "practice", "rating", "submit"];
  const screens = ["setup", "screen", "practice", "rating", "submit", "unsupported"];
  const requiredListenMs = manifest.minimum_audition_ms;
  let inviteCode = "";
  let storageKey = "";
  let transport = null;
  let screenState = { practice: true, trial: 0, correct: 0, answer: -1, played: false, answers: [] };
  let state = {
    started_at: "",
    participant: {},
    headphone_screen: null,
    practice_complete: false,
    trial_order: [],
    trials: {},
    trial_index: 0,
    completed_at: "",
  };

  function hash(text) {
    let value = 2166136261;
    for (const character of text) {
      value ^= character.charCodeAt(0);
      value = Math.imul(value, 16777619);
    }
    return value >>> 0;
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

  function browserEligible() {
    const userAgent = navigator.userAgent;
    return !/Android|iPhone|iPad|Mobile/i.test(userAgent)
      && window.innerWidth >= 760
      && /(Chrome|Edg)\//.test(userAgent);
  }

  function save() {
    if (storageKey) localStorage.setItem(storageKey, JSON.stringify(state));
  }

  function restore() {
    const raw = storageKey ? localStorage.getItem(storageKey) : null;
    if (!raw) return false;
    try {
      state = { ...state, ...JSON.parse(raw) };
      return true;
    } catch (_) {
      return false;
    }
  }

  function showScreen(id) {
    stopAllAudio();
    screens.forEach(screenId => { $(screenId).hidden = screenId !== id; });
    document.querySelectorAll(".steps li").forEach(item => {
      const itemIndex = stages.indexOf(item.dataset.stage);
      const activeIndex = stages.indexOf(id);
      item.classList.toggle("active", item.dataset.stage === id);
      item.classList.toggle("complete", itemIndex >= 0 && itemIndex < activeIndex);
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function stopAllAudio() {
    if (transport) transport.stop();
    if (window.__screenSource) {
      try { window.__screenSource.stop(); } catch (_) {}
      window.__screenSource = null;
    }
  }

  class SynchronizedTransport {
    constructor(currentElement, totalElement, onProgress) {
      this.currentElement = currentElement;
      this.totalElement = totalElement;
      this.onProgress = onProgress;
      this.context = null;
      this.buffers = new Map();
      this.sources = new Map();
      this.gains = new Map();
      this.selected = "reference";
      this.startedAt = 0;
      this.offset = 0;
      this.duration = manifest.duration_seconds;
      this.playing = false;
      this.animation = 0;
      this.listenMs = { reference: 0, option_a: 0, option_b: 0 };
      this.sourceRoles = new Map();
      this.lastAccountingAt = 0;
      this.switchCount = 0;
      this.selectionMade = false;
    }

    async contextReady() {
      if (!this.context) this.context = new AudioContext({ sampleRate: manifest.sample_rate });
      if (this.context.state === "suspended") await this.context.resume();
    }

    async load(entries, sourceRoles, previous = null) {
      this.stop();
      await this.contextReady();
      this.buffers.clear();
      this.sourceRoles = new Map(sourceRoles);
      const decoded = await Promise.all(entries.map(async ([key, path]) => {
        const response = await fetch(path, { cache: "force-cache" });
        if (!response.ok) throw new Error(`Could not load audio (${response.status}).`);
        return [key, await this.context.decodeAudioData(await response.arrayBuffer())];
      }));
      decoded.forEach(([key, buffer]) => this.buffers.set(key, buffer));
      this.duration = Math.min(...decoded.map(([, buffer]) => buffer.duration));
      this.totalElement.textContent = this.duration.toFixed(1);
      this.selected = "reference";
      this.listenMs = previous?.audition_ms
        ? { ...previous.audition_ms }
        : { reference: 0, option_a: 0, option_b: 0 };
      this.switchCount = Number(previous?.switch_count || 0);
      this.selectionMade = this.switchCount > 0;
      this.updateSelectedButtons();
      this.notifyProgress();
    }

    start() {
      if (!this.buffers.size || this.playing) return;
      this.sources.clear();
      this.gains.clear();
      const when = this.context.currentTime + 0.02;
      for (const [key, buffer] of this.buffers) {
        const source = this.context.createBufferSource();
        const gain = this.context.createGain();
        source.buffer = buffer;
        source.loop = true;
        source.loopEnd = this.duration;
        gain.gain.value = key === this.selected ? 1 : 0;
        source.connect(gain).connect(this.context.destination);
        source.start(when, this.offset % this.duration);
        this.sources.set(key, source);
        this.gains.set(key, gain);
      }
      this.startedAt = when - this.offset;
      this.lastAccountingAt = performance.now();
      this.playing = true;
      this.tick();
    }

    accountListening() {
      if (!this.playing || !this.lastAccountingAt) return;
      const now = performance.now();
      const role = this.sourceRoles.get(this.selected);
      if (role) this.listenMs[role] = Math.round((this.listenMs[role] || 0) + now - this.lastAccountingAt);
      this.lastAccountingAt = now;
    }

    pause() {
      if (!this.playing) return;
      this.accountListening();
      this.offset = (this.context.currentTime - this.startedAt) % this.duration;
      this.stopSources();
      this.notifyProgress();
    }

    stopSources() {
      for (const source of this.sources.values()) {
        try { source.stop(); } catch (_) {}
      }
      this.sources.clear();
      this.gains.clear();
      this.playing = false;
      this.lastAccountingAt = 0;
      cancelAnimationFrame(this.animation);
    }

    stop() {
      this.accountListening();
      this.stopSources();
      this.offset = 0;
      this.currentElement.textContent = "0.0";
      this.notifyProgress();
    }

    select(key) {
      if (!this.buffers.has(key) || key === this.selected) return;
      this.accountListening();
      if (this.selectionMade) this.switchCount += 1;
      else { this.selectionMade = true; this.switchCount = 1; }
      this.selected = key;
      if (this.playing) {
        const now = this.context.currentTime;
        for (const [candidate, gain] of this.gains) {
          gain.gain.cancelScheduledValues(now);
          gain.gain.setTargetAtTime(candidate === key ? 1 : 0, now, 0.006);
        }
      }
      this.updateSelectedButtons();
      this.notifyProgress();
    }

    snapshot() {
      this.accountListening();
      return {
        audition_ms: { ...this.listenMs },
        switch_count: this.switchCount,
      };
    }

    complete() {
      const snapshot = this.snapshot();
      return Object.values(snapshot.audition_ms).every(value => value >= requiredListenMs)
        && snapshot.switch_count >= 2;
    }

    updateSelectedButtons() {
      document.querySelectorAll("[data-source]").forEach(button => {
        button.classList.toggle("selected", button.dataset.source === this.selected);
      });
    }

    notifyProgress() {
      if (this.onProgress) this.onProgress(this.snapshotWithoutAccounting());
    }

    snapshotWithoutAccounting() {
      return { audition_ms: { ...this.listenMs }, switch_count: this.switchCount };
    }

    tick() {
      if (!this.playing) return;
      this.accountListening();
      const position = Math.max(0, (this.context.currentTime - this.startedAt) % this.duration);
      this.currentElement.textContent = position.toFixed(1);
      this.notifyProgress();
      this.animation = requestAnimationFrame(() => this.tick());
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
      hearing_self_report: $("hearingSelfReport").value,
    };
  }

  function screenOrder(trial, practice = false) {
    return shuffled(["target", "normal", "antiphase"], hash(`${inviteCode}:${practice ? "practice" : "screen"}:${trial}`));
  }

  async function playHeadphoneTrial() {
    const context = new AudioContext({ sampleRate: 48000 });
    const order = screenOrder(screenState.trial, screenState.practice);
    const frequency = screenState.practice ? 1000 : 200;
    const intervalSeconds = 0.58;
    const gapSeconds = 0.24;
    const leadSeconds = 0.18;
    const total = leadSeconds + 3 * intervalSeconds + 2 * gapSeconds + 0.18;
    const buffer = context.createBuffer(2, Math.ceil(total * context.sampleRate), context.sampleRate);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    order.forEach((kind, interval) => {
      const start = Math.round((leadSeconds + interval * (intervalSeconds + gapSeconds)) * context.sampleRate);
      const count = Math.round(intervalSeconds * context.sampleRate);
      const amplitude = kind === "target" ? (screenState.practice ? 0.035 : 0.06) : 0.12;
      for (let sample = 0; sample < count; sample += 1) {
        const edge = Math.min(1, sample / 240, (count - sample - 1) / 240);
        const value = amplitude * Math.max(0, edge) * Math.sin(2 * Math.PI * frequency * sample / context.sampleRate);
        left[start + sample] = value;
        right[start + sample] = kind === "antiphase" ? -value : value;
      }
    });
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start();
    window.__screenSource = source;
    screenState.answer = order.indexOf("target");
    screenState.played = true;
    $("playScreenTrial").disabled = true;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
    $("screenFeedback").textContent = "Listen to all three intervals.";
    source.onended = () => {
      window.__screenSource = null;
      document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = false; });
      $("screenFeedback").textContent = "Choose the interval that sounded quietest.";
      context.close();
    };
  }

  function chooseScreenInterval(choice) {
    if (!screenState.played) return;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
    const correct = choice === screenState.answer;
    if (screenState.practice) {
      if (correct) {
        $("screenFeedback").textContent = "Correct. Three scored trials now begin; no feedback will be shown.";
        screenState = { practice: false, trial: 0, correct: 0, answer: -1, played: false, answers: [] };
        setTimeout(renderScreenTrial, 1000);
      } else {
        $("screenFeedback").textContent = "That was not the quietest interval. Play the guided example again.";
        screenState.played = false;
        $("playScreenTrial").disabled = false;
      }
      return;
    }
    if (correct) screenState.correct += 1;
    screenState.answers.push({ trial: screenState.trial + 1, choice, correct });
    screenState.trial += 1;
    screenState.played = false;
    if (screenState.trial >= manifest.headphone_screen.trials) {
      const passed = screenState.correct === manifest.headphone_screen.minimum_correct;
      state.headphone_screen = {
        correct: screenState.correct,
        total: manifest.headphone_screen.trials,
        passed,
        method: "three-trial screening adapted from Woods et al.",
        answers: screenState.answers,
      };
      save();
      if (passed) {
        $("screenFeedback").textContent = "Headphone check passed. Loading the practice comparison.";
        setTimeout(renderPractice, 700);
      } else {
        $("screenFeedback").textContent = "The headphone check did not pass. This session cannot continue.";
        $("playScreenTrial").disabled = true;
      }
      return;
    }
    $("screenFeedback").textContent = "Response recorded.";
    setTimeout(renderScreenTrial, 400);
  }

  function renderScreenTrial() {
    $("screenTrialLabel").textContent = screenState.practice
      ? "Practice"
      : `Trial ${screenState.trial + 1} of ${manifest.headphone_screen.trials}`;
    $("screenScoreLabel").textContent = screenState.practice
      ? "One guided trial"
      : "No feedback during scored trials";
    $("screenFeedback").textContent = "Play the trial when ready.";
    $("playScreenTrial").disabled = false;
    document.querySelectorAll(".interval-buttons button").forEach(button => { button.disabled = true; });
  }

  function sourceButton(label, key, detail = "") {
    const button = document.createElement("button");
    button.className = "source-button";
    button.dataset.source = key;
    button.innerHTML = `${label}${detail ? `<small>${detail}</small>` : ""}`;
    button.onclick = () => transport.select(key);
    return button;
  }

  async function renderPractice() {
    showScreen("practice");
    const options = shuffled(manifest.practice.options, hash(`${inviteCode}:practice-options`));
    const entries = [
      ["reference", manifest.practice.reference],
      [options[0].condition_code, options[0].audio],
      [options[1].condition_code, options[1].audio],
    ];
    const roles = [
      ["reference", "reference"],
      [options[0].condition_code, "option_a"],
      [options[1].condition_code, "option_b"],
    ];
    const sources = $("practiceSources");
    sources.replaceChildren(
      sourceButton("Real wet reference", "reference", "Target"),
      sourceButton("Option A", options[0].condition_code),
      sourceButton("Option B", options[1].condition_code),
    );
    const choices = $("practiceChoices");
    choices.replaceChildren();
    ["A", "B"].forEach((label, index) => {
      const button = document.createElement("button");
      button.textContent = `Option ${label} is closer`;
      button.disabled = true;
      button.onclick = () => {
        const selected = options[index].condition_code;
        if (selected === manifest.practice.closer_condition_code) {
          state.practice_complete = true;
          save();
          $("practiceStatus").textContent = "Correct. The scored comparisons will use the same task.";
          setTimeout(renderRating, 700);
        } else {
          $("practiceStatus").textContent = "Not quite. Compare both options with the reference and try again.";
        }
      };
      choices.append(button);
    });
    const onProgress = snapshot => {
      const ready = Object.values(snapshot.audition_ms).every(value => value >= requiredListenMs);
      choices.querySelectorAll("button").forEach(button => { button.disabled = !ready; });
      $("practiceStatus").textContent = ready
        ? "Choose which option is closer to the reference."
        : "Listen to the reference and both options for at least 1.5 seconds each.";
    };
    transport = new SynchronizedTransport($("practiceCurrent"), $("practiceTotal"), onProgress);
    try {
      await transport.load(entries, roles);
      $("practiceStatus").textContent = "Select a source, then start playback.";
    } catch (error) {
      $("practiceStatus").textContent = `Audio loading failed: ${error.message}`;
    }
  }

  function orderedTrials() {
    const byId = new Map(manifest.trials.map(trial => [trial.trial_id, trial]));
    return state.trial_order.map(trialId => byId.get(trialId));
  }

  function materialById(materialId) {
    return manifest.materials.find(material => material.material_id === materialId);
  }

  function ensureTrialState(trial) {
    if (state.trials[trial.trial_id]) return state.trials[trial.trial_id];
    const material = materialById(trial.material_id);
    const ordered = shuffled(material.options, hash(`${inviteCode}:${trial.trial_id}:options`));
    state.trials[trial.trial_id] = {
      trial_id: trial.trial_id,
      material_id: trial.material_id,
      option_a_code: ordered[0].condition_code,
      option_b_code: ordered[1].condition_code,
      response: null,
      audition_ms: { reference: 0, option_a: 0, option_b: 0 },
      switch_count: 0,
    };
    save();
    return state.trials[trial.trial_id];
  }

  function renderAuditionProgress(snapshot) {
    const labels = [
      ["reference", "Reference"],
      ["option_a", "Option A"],
      ["option_b", "Option B"],
    ];
    const root = $("auditionProgress");
    root.replaceChildren();
    labels.forEach(([key, label]) => {
      const value = Math.min(requiredListenMs, snapshot.audition_ms[key] || 0);
      const complete = value >= requiredListenMs;
      const meter = document.createElement("div");
      meter.className = `audition-meter${complete ? " complete" : ""}`;
      meter.innerHTML = `<span>${label}</span><span>${complete ? "Ready" : `${(value / 1000).toFixed(1)} / 1.5 s`}</span><div class="track"><div class="fill" style="width:${100 * value / requiredListenMs}%"></div></div>`;
      root.append(meter);
    });
    const ready = Object.values(snapshot.audition_ms).every(value => value >= requiredListenMs)
      && snapshot.switch_count >= 2;
    $("preferenceScale").querySelectorAll("button").forEach(button => { button.disabled = !ready; });
    if (!ready) $("ratingStatus").textContent = "Listen to all three sources before rating.";
  }

  function persistCurrentTrial() {
    if (!transport || !state.trial_order.length) return;
    const trial = orderedTrials()[state.trial_index];
    if (!trial) return;
    const trialState = ensureTrialState(trial);
    Object.assign(trialState, transport.snapshot());
    save();
  }

  async function renderRating() {
    showScreen("rating");
    const trial = orderedTrials()[state.trial_index];
    const material = materialById(trial.material_id);
    const trialState = ensureTrialState(trial);
    const optionLookup = new Map(material.options.map(option => [option.condition_code, option]));
    const optionA = optionLookup.get(trialState.option_a_code);
    const optionB = optionLookup.get(trialState.option_b_code);
    $("trialProgress").textContent = `Comparison ${state.trial_index + 1} of ${manifest.trials.length}`;
    $("previousTrial").disabled = state.trial_index === 0;
    $("nextTrial").textContent = state.trial_index === manifest.trials.length - 1
      ? "Review submission"
      : "Next comparison";
    $("comparisonSources").replaceChildren(
      sourceButton("Real wet reference", "reference", "Target"),
      sourceButton("Option A", optionA.condition_code),
      sourceButton("Option B", optionB.condition_code),
    );
    $("preferenceScale").querySelectorAll("button").forEach(button => {
      button.classList.toggle("selected", Number(button.dataset.response) === trialState.response);
    });
    const entries = [
      ["reference", material.reference],
      [optionA.condition_code, optionA.audio],
      [optionB.condition_code, optionB.audio],
    ];
    const roles = [
      ["reference", "reference"],
      [optionA.condition_code, "option_a"],
      [optionB.condition_code, "option_b"],
    ];
    transport = new SynchronizedTransport($("timeCurrent"), $("timeTotal"), renderAuditionProgress);
    try {
      await transport.load(entries, roles, trialState);
      $("ratingStatus").textContent = trialState.response === null
        ? "Select a source, then start playback."
        : "Previous response restored.";
    } catch (error) {
      $("ratingStatus").textContent = `Audio loading failed: ${error.message}`;
    }
  }

  function currentTrialComplete() {
    const trial = orderedTrials()[state.trial_index];
    const trialState = ensureTrialState(trial);
    return Number.isInteger(trialState.response)
      && Object.values(trialState.audition_ms).every(value => value >= requiredListenMs)
      && trialState.switch_count >= 2;
  }

  function renderSubmit() {
    showScreen("submit");
    state.completed_at = new Date().toISOString();
    save();
    $("submissionSummary").textContent = "Ten pairwise responses are ready. The submission contains no name, email address or student identifier.";
  }

  function submissionPayload() {
    return {
      test_type: manifest.test_type,
      package_id: manifest.package_id,
      phase: manifest.phase,
      consent_version: manifest.consent_version,
      invite_code: inviteCode,
      participant: state.participant,
      headphone_screen: state.headphone_screen,
      started_at: state.started_at,
      completed_at: state.completed_at || new Date().toISOString(),
      trials: manifest.trials.map(trial => state.trials[trial.trial_id]),
    };
  }

  function csvEscape(value) {
    const text = String(value ?? "");
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }

  function downloadBackup(payload, receipt) {
    const metadata = {
      submission_id: receipt.submission_id,
      receipt_sha256: receipt.receipt_sha256,
      package_id: payload.package_id,
      phase: payload.phase,
      consent_version: payload.consent_version,
      test_type: payload.test_type,
      ...payload.participant,
      headphone_screen_correct: payload.headphone_screen.correct,
      headphone_screen_total: payload.headphone_screen.total,
      started_at: payload.started_at,
      completed_at: payload.completed_at,
    };
    const trialHeaders = [
      "trial_id", "material_id", "option_a_code", "option_b_code", "response",
      "reference_listen_ms", "option_a_listen_ms", "option_b_listen_ms", "switch_count",
    ];
    const headers = [...Object.keys(metadata), ...trialHeaders];
    const lines = [headers.map(csvEscape).join(",")];
    payload.trials.forEach(trial => {
      const values = [
        trial.trial_id,
        trial.material_id,
        trial.option_a_code,
        trial.option_b_code,
        trial.response,
        trial.audition_ms.reference,
        trial.audition_ms.option_a,
        trial.audition_ms.option_b,
        trial.switch_count,
      ];
      lines.push([...Object.values(metadata), ...values].map(csvEscape).join(","));
    });
    const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/csv" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${payload.package_id}_${receipt.submission_id}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  async function submit() {
    const payload = submissionPayload();
    $("submitScores").disabled = true;
    $("submitStatus").textContent = "Submitting…";
    let receipt;
    let localBackupOnly = false;
    try {
      if (!runtime.submission_endpoint) {
        if (manifest.phase !== "pilot") throw new Error("Formal submission service is not configured.");
        localBackupOnly = true;
        receipt = {
          submission_id: `LOCAL-PILOT-${Date.now().toString(36).toUpperCase()}`,
          receipt_sha256: "LOCAL_BACKUP_ONLY",
          accepted_at: new Date().toISOString(),
        };
      } else {
        const response = await fetch(runtime.submission_endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.detail || body.error || `HTTP ${response.status}`);
        receipt = body;
      }
      downloadBackup(payload, receipt);
      $("submitStatus").textContent = localBackupOnly
        ? "Responses were saved to the downloaded CSV only."
        : "Submission accepted. A CSV backup has been downloaded.";
      $("receipt").hidden = false;
      $("receipt").textContent = `Receipt: ${receipt.submission_id} · ${receipt.receipt_sha256}`;
      localStorage.removeItem(storageKey);
    } catch (error) {
      downloadBackup(payload, { submission_id: "UNSUBMITTED-BACKUP", receipt_sha256: "NOT_ACCEPTED" });
      $("submitStatus").textContent = `Submission failed: ${error.message}. A local backup was downloaded.`;
      $("submitScores").disabled = false;
    }
  }

  $("setupForm").onsubmit = event => {
    event.preventDefault();
    if (!browserEligible()) { showScreen("unsupported"); return; }
    inviteCode = $("inviteCode").value.trim();
    const participant = setupMetadata();
    if (!inviteCode || Object.values(participant).some(value => value === "" || value === false)) {
      $("setupError").textContent = "Complete every field and confirmation before continuing.";
      return;
    }
    if (participant.hearing_self_report === "uncorrected") {
      $("setupError").textContent = "This protocol requires no known uncorrected hearing difficulty.";
      return;
    }
    storageKey = `causalfx-pairwise:${manifest.package_id}:${hash(inviteCode)}`;
    const resumed = restore();
    state.participant = participant;
    if (!state.started_at) state.started_at = new Date().toISOString();
    if (!state.trial_order.length) {
      state.trial_order = shuffled(manifest.trials.map(trial => trial.trial_id), hash(`${inviteCode}:trials`));
    }
    save();
    if (resumed && state.headphone_screen?.passed) {
      if (state.practice_complete) renderRating(); else renderPractice();
    } else if (resumed && state.headphone_screen?.passed === false) {
      showScreen("screen");
      $("screenFeedback").textContent = "The headphone check did not pass. This session cannot continue.";
      $("playScreenTrial").disabled = true;
    } else {
      showScreen("screen");
      renderScreenTrial();
    }
  };

  $("playScreenTrial").onclick = playHeadphoneTrial;
  document.querySelectorAll(".interval-buttons button").forEach(button => {
    button.onclick = () => chooseScreenInterval(Number(button.dataset.choice));
  });
  $("practicePlayPause").onclick = async () => {
    await transport.contextReady();
    if (transport.playing) transport.pause(); else transport.start();
    $("practicePlayPause").textContent = transport.playing ? "Pause" : "Resume";
  };
  $("practiceStop").onclick = () => { transport.stop(); $("practicePlayPause").textContent = "Play selected"; };
  $("playPause").onclick = async () => {
    await transport.contextReady();
    if (transport.playing) transport.pause(); else transport.start();
    $("playPause").textContent = transport.playing ? "Pause" : "Resume";
  };
  $("stopAudio").onclick = () => { transport.stop(); $("playPause").textContent = "Play selected"; };
  $("preferenceScale").querySelectorAll("button").forEach(button => {
    button.onclick = () => {
      persistCurrentTrial();
      const trial = orderedTrials()[state.trial_index];
      const trialState = ensureTrialState(trial);
      trialState.response = Number(button.dataset.response);
      $("preferenceScale").querySelectorAll("button").forEach(candidate => candidate.classList.toggle("selected", candidate === button));
      $("ratingStatus").textContent = "Response saved locally.";
      save();
    };
  });
  $("previousTrial").onclick = () => {
    persistCurrentTrial();
    if (state.trial_index > 0) { state.trial_index -= 1; save(); renderRating(); }
  };
  $("nextTrial").onclick = () => {
    persistCurrentTrial();
    if (!currentTrialComplete()) {
      $("ratingStatus").textContent = "Listen to all sources and select one response before continuing.";
      return;
    }
    if (state.trial_index === manifest.trials.length - 1) { renderSubmit(); return; }
    state.trial_index += 1;
    save();
    renderRating();
  };
  $("returnToRatings").onclick = renderRating;
  $("submitScores").onclick = submit;

  $("phaseBadge").textContent = manifest.phase === "pilot" ? "Pilot · not reportable" : "Formal study";
  $("pilotNotice").hidden = manifest.phase !== "pilot";
  $("packageLabel").textContent = `${manifest.package_id} · ${manifest.sample_rate / 1000} kHz · ${manifest.duration_seconds.toFixed(1)} s materials`;
  if (!browserEligible()) showScreen("unsupported");
})();
