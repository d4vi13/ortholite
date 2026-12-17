"use strict";

const ext = typeof browser !== "undefined" ? browser : chrome;

const WORDING_LEVELS = [
  {
    label: "Off",
    desc: "Orthography only — spelling, accents, grammar & punctuation."
  },
  {
    label: "Light",
    desc: "Fixes clearly awkward or broken phrasing; skips sentences that read okay."
  },
  {
    label: "Balanced",
    desc: "Actively suggests clearer, more natural wording alongside orthography."
  },
  {
    label: "Proactive",
    desc: "Polishes flow, clarity, and word choice across the text without adding content."
  }
];

const els = {
  apiKey: document.getElementById("apiKey"),
  toggleKey: document.getElementById("toggleKey"),
  model: document.getElementById("model"),
  modelPresets: document.getElementById("modelPresets"),
  loadModelsBtn: document.getElementById("loadModelsBtn"),
  statusMsg: document.getElementById("statusMsg"),
  wordingLevel: document.getElementById("wordingLevel"),
  wordingLevelLabel: document.getElementById("wordingLevelLabel"),
  wordingLevelDesc: document.getElementById("wordingLevelDesc"),
  customInstructions: document.getElementById("customInstructions"),
  customCharCount: document.getElementById("customCharCount"),
  autoCheck: document.getElementById("autoCheck"),
  debounceRow: document.getElementById("debounceRow"),
  debounceMs: document.getElementById("debounceMs"),
  debounceLabel: document.getElementById("debounceLabel"),
  siteToggleRow: document.getElementById("siteToggleRow"),
  currentSite: document.getElementById("currentSite"),
  siteEnabled: document.getElementById("siteEnabled"),
  usagePill: document.getElementById("usagePill"),
  saveBtn: document.getElementById("saveBtn")
};

let currentHostname = "";

function setStatus(text, kind = "info") {
  els.statusMsg.textContent = text;
  els.statusMsg.className = `status ${kind}`;
}

function updateWordingUI() {
  const level = Math.min(3, Math.max(0, Number(els.wordingLevel.value) || 0));
  const info = WORDING_LEVELS[level];
  els.wordingLevelLabel.textContent = info.label;
  els.wordingLevelDesc.textContent = info.desc;
}

function updateCustomCharCount() {
  const len = (els.customInstructions.value || "").length;
  els.customCharCount.textContent = `${len}/600`;
}

function updateDebounceUI() {
  const ms = Number(els.debounceMs.value) || 1500;
  els.debounceLabel.textContent = `${(ms / 1000).toFixed(1)}s`;
  els.debounceRow.style.display = els.autoCheck.checked ? "flex" : "none";
}

function populateModelsDatalist(models) {
  const seen = new Set();
  const defaults = [
    { id: "gemini-flash-lite-latest", displayName: "Fastest & highest quota (recommended)" },
    { id: "gemini-flash-latest", displayName: "Standard Flash (richer wording)" }
  ];

  while (els.modelPresets.firstChild) {
    els.modelPresets.removeChild(els.modelPresets.firstChild);
  }

  for (const item of [...defaults, ...models]) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    const opt = document.createElement("option");
    opt.value = item.id;
    opt.textContent = item.displayName || item.id;
    els.modelPresets.appendChild(opt);
  }
}

async function savePatch(patch, showFeedback = true) {
  const res = await ext.runtime.sendMessage({ type: "SAVE_SETTINGS", patch });
  if (res?.ok && showFeedback) {
    setStatus("Saved.", "ok");
  }
  return res;
}

async function init() {
  const res = await ext.runtime.sendMessage({ type: "GET_SETTINGS" });
  const s = res?.settings || {};

  els.apiKey.value = s.apiKey || "";
  els.model.value = s.model || "gemini-flash-lite-latest";
  els.wordingLevel.value = String(typeof s.wordingLevel === "number" ? s.wordingLevel : 2);
  els.customInstructions.value = s.customInstructions || "";
  els.autoCheck.checked = s.autoCheck !== false;
  els.debounceMs.value = String(s.debounceMs || 1500);

  updateWordingUI();
  updateCustomCharCount();
  updateDebounceUI();

  const today = new Date().toISOString().slice(0, 10);
  const count = s.dailyUsage?.date === today ? s.dailyUsage.count : 0;
  els.usagePill.textContent = `${count} today`;

  try {
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    const urlStr = tabs[0]?.url || "";
    if (/^https?:\/\//i.test(urlStr)) {
      currentHostname = new URL(urlStr).hostname.toLowerCase();
      els.currentSite.textContent = currentHostname;
      const disabled = Array.isArray(s.disabledSites) && s.disabledSites.includes(currentHostname);
      els.siteEnabled.checked = !disabled;
      els.siteToggleRow.hidden = false;
    }
  } catch {
    // Ignore non-http tabs (about:*, etc.)
  }
}

els.toggleKey.addEventListener("click", () => {
  const hidden = els.apiKey.type === "password";
  els.apiKey.type = hidden ? "text" : "password";
  els.toggleKey.textContent = hidden ? "Hide" : "Show";
});

els.wordingLevel.addEventListener("input", updateWordingUI);
els.wordingLevel.addEventListener("change", () => {
  savePatch({ wordingLevel: Number(els.wordingLevel.value) }, false);
});

els.customInstructions.addEventListener("input", updateCustomCharCount);

els.autoCheck.addEventListener("change", () => {
  updateDebounceUI();
  savePatch({ autoCheck: els.autoCheck.checked }, false);
});

els.debounceMs.addEventListener("input", updateDebounceUI);
els.debounceMs.addEventListener("change", () => {
  savePatch({ debounceMs: Number(els.debounceMs.value) }, false);
});

els.siteEnabled.addEventListener("change", async () => {
  if (!currentHostname) return;
  await ext.runtime.sendMessage({
    type: "TOGGLE_SITE",
    host: currentHostname,
    disabled: !els.siteEnabled.checked
  });
});

els.saveBtn.addEventListener("click", async () => {
  await savePatch({
    apiKey: els.apiKey.value.trim(),
    model: els.model.value.trim() || "gemini-flash-lite-latest",
    wordingLevel: Number(els.wordingLevel.value),
    customInstructions: els.customInstructions.value.trim(),
    autoCheck: els.autoCheck.checked,
    debounceMs: Number(els.debounceMs.value) || 1500
  });
});

els.loadModelsBtn.addEventListener("click", async () => {
  const key = els.apiKey.value.trim();
  if (!key) {
    setStatus("Enter your Gemini API key first.", "err");
    return;
  }
  setStatus("Testing key & loading models…", "info");
  const res = await ext.runtime.sendMessage({ type: "LIST_MODELS", apiKey: key });
  if (!res?.ok) {
    setStatus(res?.error || "Could not load models.", "err");
    return;
  }
  populateModelsDatalist(res.models || []);
  await savePatch({ apiKey: key }, false);
  setStatus(`Key works! Loaded ${(res.models || []).length} Gemini models.`, "ok");
});

init().catch((err) => {
  setStatus(err?.message || "Failed to load settings.", "err");
});
