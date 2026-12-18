"use strict";

const ext = typeof browser !== "undefined" ? browser : chrome;

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const MAX_TEXT_LENGTH = 12000;
const CACHE_LIMIT = 50;

const DEFAULT_SETTINGS = {
  apiKey: "",
  model: "gemini-flash-lite-latest",
  wordingLevel: 2, // 0=Off, 1=Light, 2=Balanced, 3=Proactive
  customInstructions: "",
  autoCheck: true,
  debounceMs: 1500,
  disabledSites: [],
  dailyUsage: { date: "", count: 0 }
};

// Simple in-memory LRU cache keyed by model + mode + text
const resultCache = new Map();

function getCache(key) {
  if (!resultCache.has(key)) return null;
  const val = resultCache.get(key);
  resultCache.delete(key);
  resultCache.set(key, val);
  return val;
}

function setCache(key, value) {
  if (resultCache.has(key)) {
    resultCache.delete(key);
  } else if (resultCache.size >= CACHE_LIMIT) {
    const oldestKey = resultCache.keys().next().value;
    resultCache.delete(oldestKey);
  }
  resultCache.set(key, value);
}

async function getSettings() {
  const keys = [...Object.keys(DEFAULT_SETTINGS), "includeWording"];
  const stored = await ext.storage.local.get(keys);
  let wordingLevel = DEFAULT_SETTINGS.wordingLevel;
  if (typeof stored.wordingLevel === "number" && Number.isFinite(stored.wordingLevel)) {
    wordingLevel = Math.min(3, Math.max(0, Math.round(stored.wordingLevel)));
  } else if (typeof stored.includeWording === "boolean") {
    wordingLevel = stored.includeWording ? 2 : 0;
  }
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    wordingLevel,
    customInstructions: typeof stored.customInstructions === "string" ? stored.customInstructions : "",
    disabledSites: Array.isArray(stored.disabledSites) ? stored.disabledSites : [],
    dailyUsage:
      stored.dailyUsage && typeof stored.dailyUsage === "object"
        ? stored.dailyUsage
        : { date: "", count: 0 }
  };
}

async function incrementDailyUsage() {
  const today = new Date().toISOString().slice(0, 10);
  const settings = await getSettings();
  const prev = settings.dailyUsage || { date: "", count: 0 };
  const next = prev.date === today ? { date: today, count: prev.count + 1 } : { date: today, count: 1 };
  await ext.storage.local.set({ dailyUsage: next });
  return next;
}

function looksLikeLatex(text) {
  if (typeof text !== "string" || !text) return false;
  return /\\(?:documentclass|usepackage|begin|end|section|subsection|subsubsection|chapter|paragraph|cite|citep|citet|ref|eqref|label|textbf|textit|emph|caption|footnote|item)\b/.test(
    text
  );
}

function buildSystemInstruction(wordingLevel, customInstructions, isLatex, isSelectionFocus) {
  const wordingRules = {
    0: `- Do NOT emit "wording" suggestions. ONLY report clear "orthography" errors.`,
    1: `- "wording" (LIGHT): Only suggest wording changes for clearly awkward, broken, or confusing phrasing. Keep edits minimal and skip sentences that already read okay.`,
    2: `- "wording" (BALANCED): Actively look for ways to make phrases read more naturally, clearly, and concisely (better word choice, smoother phrasing, natural idioms, trimming wordiness), while keeping the user's exact meaning and tone. Aim to catch genuinely helpful phrasing improvements — don't stop at typos.`,
    3: `- "wording" (PROACTIVE): Thoroughly polish phrasing, flow, clarity, conciseness, and word choice across the text (similar to Grammarly's clarity & delivery suggestions). Rewrite clunky clauses into crisp, natural phrasing while keeping 100% of the user's original ideas and intent.`
  };

  const spanGuidance =
    wordingLevel >= 2
      ? "5. Keep orthography spans short (1-5 words). For wording suggestions, select the specific awkward phrase or clause (typically 2-15 words) so the improvement reads smoothly in context — never rewrite whole multi-sentence paragraphs in one chunk."
      : "5. Keep every suggestion surgical and short: highlight ONLY the specific word or short phrase (1-8 words), never a whole paragraph.";

  const lines = [
    "You are OrthoLite, a proofreading and phrasing assistant.",
    wordingLevel === 0
      ? "Your ONLY job is to spot orthography and grammar mistakes."
      : "Your job is to spot orthography mistakes AND suggest better phrasing according to the wording level below.",
    "",
    "HARD RULES (NEVER VIOLATE):",
    "1. NEVER invent, expand, complete, or alter the user's actual ideas, facts, arguments, or content.",
    "2. NEVER add greetings, sign-offs, extra sentences, or finish incomplete thoughts.",
    "3. Keep the EXACT same language as the input (e.g., English stays English, Portuguese stays Portuguese). Never translate unless explicitly asked in User Preferences.",
    "4. Preserve markdown, code snippets, URLs, emails, and @mentions.",
    spanGuidance,
    "6. `original` MUST be an exact, verbatim substring of the input text.",
    "7. `context` MUST be an exact, verbatim short snippet (10-55 chars) from the input containing `original`, used to disambiguate repeated words.",
    "8. `reason` MUST be ultra-short (2-6 words), e.g. 'Spelling typo', 'Missing accent', 'More natural phrasing', 'More concise'.",
    "9. If the text has no worthwhile improvements at the requested level, return {\"suggestions\": []}.",
    "",
    "CATEGORIES:",
    `- "orthography": typos, misspellings, missing/wrong accents or diacritics, clear grammar/agreement errors, duplicate accidental words, or clearly broken punctuation.`,
    wordingRules[wordingLevel] || wordingRules[2]
  ];

  if (isSelectionFocus) {
    lines.push(
      "",
      "FOCUS SELECTION RULES:",
      "- The user highlighted a specific section inside <TARGET>.",
      "- Optional <CONTEXT_BEFORE> and <CONTEXT_AFTER> are provided ONLY as read-only surrounding context (for tense, pronouns, grammar agreement, tone, and flow).",
      "- ONLY emit suggestions for text inside <TARGET>. NEVER suggest edits for text in <CONTEXT_BEFORE> or <CONTEXT_AFTER>.",
      "- `original` MUST be an exact, verbatim substring of <TARGET>.",
      "- `context` MUST be an exact, verbatim snippet from <TARGET> containing `original`.",
      "- Ensure every replacement inside <TARGET> reads seamlessly with <CONTEXT_BEFORE> and <CONTEXT_AFTER>."
    );
  }

  if (isLatex) {
    lines.push(
      "",
      "LATEX RULES (input contains LaTeX):",
      "- Check ALL human-readable prose across the entire provided text — including prose inside \\section{...}, \\subsection{...}, \\textbf{...}, \\textit{...}, \\emph{...}, \\caption{...}, \\footnote{...}, and \\item entries.",
      "- NEVER flag, edit, or include LaTeX commands (\\cmd), braces { }, environments (\\begin{...}/\\end{...}), math ($...$, \\[...\\], equation/align), citation/reference keys (\\cite{...}, \\ref{...}, \\label{...}), preamble lines (\\usepackage, \\newcommand), or % comment lines.",
      "- Keep `original` and `replacement` strictly within the plain prose words (do not wrap surrounding LaTeX commands or braces)."
    );
  }

  const trimmedCustom = (customInstructions || "").trim().slice(0, 600);
  if (trimmedCustom) {
    lines.push(
      "",
      "USER PREFERENCES (follow these style/tone instructions while still obeying Hard Rules 1-2 — never invent content):",
      trimmedCustom
    );
  }

  return lines.join("\n");
}

function buildRequestBody(text, wordingLevel, customInstructions, isLatex, selectionContext) {
  const allowedKinds = wordingLevel > 0 ? ["orthography", "wording"] : ["orthography"];
  const tempByLevel = [0.1, 0.15, 0.25, 0.35];
  const ctxBefore = typeof selectionContext?.contextBefore === "string" ? selectionContext.contextBefore : "";
  const ctxAfter = typeof selectionContext?.contextAfter === "string" ? selectionContext.contextAfter : "";
  const isSelectionFocus = Boolean(selectionContext?.mode === "selection" || ctxBefore || ctxAfter);

  let userPrompt;
  if (isSelectionFocus) {
    const sections = [
      "Review ONLY the highlighted text inside <TARGET> without changing its content or adding new ideas. Use any surrounding context only to understand grammar, tone, and flow. Return JSON matching the schema."
    ];
    if (ctxBefore) {
      sections.push(`<CONTEXT_BEFORE>\n${ctxBefore}\n</CONTEXT_BEFORE>`);
    }
    sections.push(`<TARGET>\n${text}\n</TARGET>`);
    if (ctxAfter) {
      sections.push(`<CONTEXT_AFTER>\n${ctxAfter}\n</CONTEXT_AFTER>`);
    }
    userPrompt = sections.join("\n\n");
  } else {
    userPrompt = `Review the following user text without changing its content or adding new ideas. Return JSON matching the schema.\n\n<TEXT>\n${text}\n</TEXT>`;
  }

  return {
    systemInstruction: {
      parts: [{ text: buildSystemInstruction(wordingLevel, customInstructions, isLatex, isSelectionFocus) }]
    },
    contents: [
      {
        role: "user",
        parts: [
          {
            text: userPrompt
          }
        ]
      }
    ],
    generationConfig: {
      temperature: tempByLevel[wordingLevel] ?? 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          suggestions: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                original: { type: "STRING" },
                replacement: { type: "STRING" },
                kind: { type: "STRING", enum: allowedKinds },
                reason: { type: "STRING" },
                context: { type: "STRING" }
              },
              required: ["original", "replacement", "kind", "reason"]
            }
          }
        },
        required: ["suggestions"]
      }
    }
  };
}

function parseJsonResponse(rawText) {
  if (!rawText || typeof rawText !== "string") {
    return { suggestions: [] };
  }
  let cleaned = rawText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Model returned unreadable JSON.");
  }
}

function sanitizeSuggestions(rawSuggestions, includeWording) {
  if (!Array.isArray(rawSuggestions)) return [];
  const out = [];
  for (const item of rawSuggestions) {
    if (!item || typeof item !== "object") continue;
    const original = typeof item.original === "string" ? item.original : "";
    const replacement = typeof item.replacement === "string" ? item.replacement : "";
    if (!original || original === replacement) continue;
    // Guard against the model trying to rewrite huge chunks or invent content
    if (replacement.length > Math.max(original.length * 2.5 + 30, 140)) continue;
    const rawKind = item.kind === "wording" ? "wording" : "orthography";
    if (rawKind === "wording" && !includeWording) continue;
    const reason =
      typeof item.reason === "string" && item.reason.trim()
        ? item.reason.trim().slice(0, 80)
        : rawKind === "orthography"
          ? "Spelling / grammar"
          : "Light wording";
    const context = typeof item.context === "string" ? item.context : "";
    out.push({ original, replacement, kind: rawKind, reason, context });
  }
  return out;
}

function formatApiError(status, payloadText) {
  let detail = "";
  try {
    const parsed = JSON.parse(payloadText);
    detail = parsed?.error?.message || "";
  } catch {
    detail = payloadText.slice(0, 160);
  }

  if (status === 400 && /API key/i.test(detail)) {
    return "Invalid Gemini API key. Check your key in the OrthoLite popup.";
  }
  if (status === 401 || status === 403) {
    return "API key unauthorized. Verify your Gemini API key in Google AI Studio.";
  }
  if (status === 404) {
    return "Selected model not found. Open OrthoLite popup and click 'Test & load models'.";
  }
  if (status === 429) {
    return "Gemini API rate limit reached. Wait a moment or switch to a Flash-Lite model.";
  }
  return detail ? `Gemini API error (${status}): ${detail}` : `Gemini API error (${status}).`;
}

async function checkTextWithGemini(text, selectionContext = null) {
  const settings = await getSettings();
  const apiKey = (settings.apiKey || "").trim();
  if (!apiKey) {
    return { ok: false, code: "NO_API_KEY", error: "Add your Gemini API key in the OrthoLite popup." };
  }

  const trimmed = (text || "").trim();
  if (trimmed.length < 4) {
    return { ok: true, suggestions: [], cached: true };
  }

  const boundedText = text.length > MAX_TEXT_LENGTH ? text.slice(0, MAX_TEXT_LENGTH) : text;
  const MAX_CONTEXT_LENGTH = 1200;
  const rawBefore = typeof selectionContext?.contextBefore === "string" ? selectionContext.contextBefore : "";
  const rawAfter = typeof selectionContext?.contextAfter === "string" ? selectionContext.contextAfter : "";
  const contextBefore = rawBefore.length > MAX_CONTEXT_LENGTH ? rawBefore.slice(-MAX_CONTEXT_LENGTH) : rawBefore;
  const contextAfter = rawAfter.length > MAX_CONTEXT_LENGTH ? rawAfter.slice(0, MAX_CONTEXT_LENGTH) : rawAfter;
  const mode = selectionContext?.mode === "selection" ? "selection" : "full";
  const normalizedContext =
    mode === "selection" || contextBefore || contextAfter
      ? { mode: "selection", contextBefore, contextAfter }
      : null;

  const model = (settings.model || DEFAULT_SETTINGS.model).trim().replace(/^models\//, "");
  const wordingLevel = settings.wordingLevel;
  const customInstructions = (settings.customInstructions || "").trim().slice(0, 600);
  const includeWording = wordingLevel > 0;
  const isLatex = looksLikeLatex(
    normalizedContext ? `${contextBefore}\n${boundedText}\n${contextAfter}` : boundedText
  );
  const cacheKey = `${model}|${wordingLevel}|${isLatex ? 1 : 0}|${customInstructions}|${normalizedContext ? "sel" : "full"}|${contextBefore}|${boundedText}|${contextAfter}`;

  const cached = getCache(cacheKey);
  if (cached) {
    return { ok: true, suggestions: cached, cached: true, truncated: text.length > MAX_TEXT_LENGTH };
  }

  const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const body = buildRequestBody(boundedText, wordingLevel, customInstructions, isLatex, normalizedContext);

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify(body)
    });
  } catch (err) {
    return { ok: false, code: "NETWORK", error: `Network error: ${err?.message || "unable to reach Gemini API"}` };
  }

  const responseText = await response.text();
  if (!response.ok) {
    return { ok: false, code: `HTTP_${response.status}`, error: formatApiError(response.status, responseText) };
  }

  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    return { ok: false, code: "BAD_RESPONSE", error: "Unexpected response from Gemini API." };
  }

  const candidateText = data?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p.text === "string" ? p.text : ""))
    .join("");

  if (!candidateText) {
    const finishReason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason;
    if (finishReason && finishReason !== "STOP") {
      return { ok: false, code: "BLOCKED", error: `Request did not complete (${finishReason}).` };
    }
    return { ok: true, suggestions: [], cached: false };
  }

  let parsed;
  try {
    parsed = parseJsonResponse(candidateText);
  } catch (err) {
    return { ok: false, code: "PARSE_ERROR", error: err.message };
  }

  const suggestions = sanitizeSuggestions(parsed?.suggestions, includeWording);
  setCache(cacheKey, suggestions);
  await incrementDailyUsage();

  return {
    ok: true,
    suggestions,
    cached: false,
    truncated: text.length > MAX_TEXT_LENGTH
  };
}

async function listAvailableModels(overrideApiKey) {
  const settings = await getSettings();
  const apiKey = (overrideApiKey !== undefined ? overrideApiKey : settings.apiKey || "").trim();
  if (!apiKey) {
    return { ok: false, error: "Enter your Gemini API key first." };
  }

  const url = `${GEMINI_API_BASE}/models?pageSize=100`;
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        "x-goog-api-key": apiKey
      }
    });
  } catch (err) {
    return { ok: false, error: `Network error: ${err?.message || "unable to reach Gemini API"}` };
  }

  const text = await response.text();
  if (!response.ok) {
    return { ok: false, error: formatApiError(response.status, text) };
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, error: "Could not parse models list." };
  }

  const rawModels = Array.isArray(payload.models) ? payload.models : [];
  const models = rawModels
    .filter((m) => {
      const name = (m?.name || "").replace(/^models\//, "");
      const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes("generateContent")) return false;
      if (!name.startsWith("gemini-")) return false;
      if (/(embedding|imagen|veo|tts|audio|robotics|computer-use)/i.test(name)) return false;
      return true;
    })
    .map((m) => ({
      id: (m.name || "").replace(/^models\//, ""),
      displayName: m.displayName || (m.name || "").replace(/^models\//, "")
    }));

  // Prefer flash-lite and flash models near the top
  const rank = (id) => {
    if (id.includes("flash-lite")) return 0;
    if (id.includes("flash")) return 1;
    return 2;
  };
  models.sort((a, b) => rank(a.id) - rank(b.id) || b.id.localeCompare(a.id));

  return { ok: true, models };
}

function setupContextMenu() {
  if (!ext.contextMenus) return;
  try {
    ext.contextMenus.removeAll().then(() => {
      ext.contextMenus.create({
        id: "ortholite-check",
        title: "Check with OrthoLite",
        contexts: ["editable"]
      });
    });
  } catch {
    // Ignore duplicate menu errors on hot reload
  }
}

ext.runtime.onInstalled.addListener(() => {
  setupContextMenu();
});

if (ext.runtime.onStartup) {
  ext.runtime.onStartup.addListener(() => {
    setupContextMenu();
  });
}

setupContextMenu();

if (ext.contextMenus) {
  ext.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "ortholite-check" && tab?.id != null) {
      ext.tabs.sendMessage(tab.id, { type: "TRIGGER_CHECK" }).catch(() => {});
    }
  });
}

if (ext.commands) {
  ext.commands.onCommand.addListener(async (command) => {
    if (command !== "check-focused-field") return;
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]?.id != null) {
      ext.tabs.sendMessage(tabs[0].id, { type: "TRIGGER_CHECK" }).catch(() => {});
    }
  });
}

ext.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== "object") return undefined;

  switch (message.type) {
    case "CHECK_TEXT":
      return checkTextWithGemini(message.text, {
        mode: message.mode,
        contextBefore: message.contextBefore,
        contextAfter: message.contextAfter
      });

    case "LIST_MODELS":
      return listAvailableModels(message.apiKey);

    case "GET_SETTINGS":
      return getSettings().then((settings) => ({ ok: true, settings }));

    case "SAVE_SETTINGS":
      return (async () => {
        const current = await getSettings();
        const patch = message.patch || {};
        const next = {
          ...current,
          ...(typeof patch.apiKey === "string" ? { apiKey: patch.apiKey.trim() } : {}),
          ...(typeof patch.model === "string" && patch.model.trim()
            ? { model: patch.model.trim().replace(/^models\//, "") }
            : {}),
          ...(typeof patch.wordingLevel === "number"
            ? { wordingLevel: Math.min(3, Math.max(0, Math.round(patch.wordingLevel))) }
            : {}),
          ...(typeof patch.customInstructions === "string"
            ? { customInstructions: patch.customInstructions.trim().slice(0, 600) }
            : {}),
          ...(typeof patch.autoCheck === "boolean" ? { autoCheck: patch.autoCheck } : {}),
          ...(typeof patch.debounceMs === "number"
            ? { debounceMs: Math.min(4000, Math.max(600, Math.round(patch.debounceMs))) }
            : {}),
          ...(Array.isArray(patch.disabledSites) ? { disabledSites: patch.disabledSites } : {})
        };
        await ext.storage.local.set(next);
        resultCache.clear();
        return { ok: true, settings: next };
      })();

    case "TOGGLE_SITE":
      return (async () => {
        const host = typeof message.host === "string" ? message.host.trim().toLowerCase() : "";
        if (!host) return { ok: false, error: "Invalid site hostname." };
        const settings = await getSettings();
        const set = new Set(settings.disabledSites);
        if (message.disabled) {
          set.add(host);
        } else {
          set.delete(host);
        }
        const disabledSites = Array.from(set).sort();
        await ext.storage.local.set({ disabledSites });
        return { ok: true, disabledSites };
      })();

    default:
      return undefined;
  }
});
