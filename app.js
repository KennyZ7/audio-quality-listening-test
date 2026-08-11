const state = {
  manifest: null,
  item: null,
  condition: "real_wet",
  audio: new Audio(),
};

const labels = {
  dry: "Dry input",
  real_wet: "Real wet reference",
  t0: "Noncausal teacher (T0)",
  c1: "Family-adaptive TCN (C1)",
  d1: "Structured dual-path (D1)",
  a1: "No-spline SSM (A1)",
};

const effects = document.querySelector("#effects");
const conditions = document.querySelector("#conditions");
const title = document.querySelector("#effect-title");
const family = document.querySelector("#family");
const play = document.querySelector("#play");
const timeline = document.querySelector("#timeline");
const clock = document.querySelector("#clock");

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "0:00";
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function audioPath(condition) {
  return state.item.conditions[condition];
}

function switchCondition(condition) {
  const wasPlaying = !state.audio.paused;
  const position = state.audio.currentTime || 0;
  state.condition = condition;
  state.audio.src = audioPath(condition);
  state.audio.currentTime = position;
  state.audio.loop = true;
  if (wasPlaying) state.audio.play();
  document.querySelectorAll("#conditions button").forEach((button) => {
    button.classList.toggle("active", button.dataset.condition === condition);
  });
}

function selectItem(item) {
  state.item = item;
  title.textContent = item.effect_id;
  family.textContent = item.effect_family;
  document.querySelectorAll("#effects button").forEach((button) => {
    button.classList.toggle("active", button.dataset.item === item.item_id);
  });
  switchCondition("real_wet");
  play.disabled = false;
  timeline.disabled = false;
}

function render(manifest) {
  state.manifest = manifest;
  effects.replaceChildren(...manifest.items.map((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.item = item.item_id;
    button.textContent = item.effect_id;
    button.addEventListener("click", () => selectItem(item));
    return button;
  }));
  conditions.replaceChildren(...manifest.condition_order.map((condition) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.condition = condition;
    button.textContent = labels[condition];
    button.addEventListener("click", () => switchCondition(condition));
    return button;
  }));
  selectItem(manifest.items[0]);
}

play.addEventListener("click", async () => {
  if (state.audio.paused) await state.audio.play(); else state.audio.pause();
});
state.audio.addEventListener("play", () => { play.textContent = "Pause"; });
state.audio.addEventListener("pause", () => { play.textContent = "Play"; });
state.audio.addEventListener("timeupdate", () => {
  const duration = state.audio.duration || 0;
  timeline.value = duration ? String(Math.round(1000 * state.audio.currentTime / duration)) : "0";
  clock.textContent = `${formatTime(state.audio.currentTime)} / ${formatTime(duration)}`;
});
timeline.addEventListener("input", () => {
  if (state.audio.duration) state.audio.currentTime = Number(timeline.value) * state.audio.duration / 1000;
});

fetch("manifest_public.json", { cache: "no-store" })
  .then((response) => {
    if (!response.ok) throw new Error(`manifest HTTP ${response.status}`);
    return response.json();
  })
  .then(render)
  .catch((error) => { title.textContent = `Unable to load appendix: ${error.message}`; });
