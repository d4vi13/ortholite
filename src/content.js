"use strict";

(function initOrthoLiteContent() {
  if (window.__ortholiteLoaded) return;
  window.__ortholiteLoaded = true;

  const ext = typeof browser !== "undefined" ? browser : chrome;
  const Matcher = globalThis.OrthoLiteMatcher;
  if (!Matcher) return;

  const BLOCK_TAGS = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT",
    "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3",
    "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE",
    "SECTION", "TABLE", "TR", "UL"
  ]);

  const IGNORED_INPUT_TYPES = new Set([
    "password", "email", "url", "tel", "number", "date", "datetime-local",
    "month", "week", "time", "color", "range", "hidden", "file", "checkbox",
    "radio", "submit", "button", "reset", "image", "search"
  ]);

  const CODE_EDITOR_SELECTOR =
    ".CodeMirror, .cm-editor, .monaco-editor, .ace_editor, .xterm, [data-gramm='false']";

  const MAX_WINDOW_CHARS = 12000;
  const SELECTION_CONTEXT_CHARS = 600;

  function isOverleafSite() {
    return (
      hostname === "overleaf.com" ||
      hostname.endsWith(".overleaf.com") ||
      Boolean(document.querySelector(".ide-root, #ide-body, .editor-wrapper .cm-editor"))
    );
  }

  function isCodeMirror6(el) {
    return Boolean(el && el.closest && el.closest(".cm-editor"));
  }

  const MIRROR_STYLE_PROPS = [
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "fontStretch",
    "letterSpacing", "wordSpacing", "lineHeight", "textTransform", "textIndent",
    "tabSize", "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "overflowWrap", "wordBreak", "hyphens", "textAlign"
  ];

  let settings = {
    apiKey: "",
    model: "gemini-flash-lite-latest",
    includeWording: true,
    autoCheck: true,
    debounceMs: 1500,
    disabledSites: []
  };

  const hostname = (window.location.hostname || "").toLowerCase();
  const fieldStates = new WeakMap();

  let activeField = null;
  let observedField = null;
  let fieldResizeObserver = null;

  let popoverOpen = false;
  let shadowRoot = null;
  let hlLayerEl = null;
  let mirrorEl = null;
  let badgeEl = null;
  let popoverEl = null;
  let hoverCardEl = null;

  let repositionRaf = null;
  let renderedHighlights = []; // [{ suggestion, rects }]
  let hoveredSuggestionId = null;
  let hoveredAnchorRect = null;
  let hoverShowTimer = null;
  let hoverHideTimer = null;
  let pointerInsideHoverCard = false;
  let lastMouseX = -1;
  let lastMouseY = -1;
  let mouseMoveRaf = null;

  function isSiteDisabled() {
    return Array.isArray(settings.disabledSites) && settings.disabledSites.includes(hostname);
  }

  function getFieldState(el) {
    let st = fieldStates.get(el);
    if (!st) {
      st = {
        status: "idle", // idle | checking | ready | error
        error: "",
        rawSuggestions: [],
        suggestions: [],
        dismissed: new Set(),
        lastCheckedText: null,
        lastCheckKey: null,
        lastWindow: null,
        debounceTimer: null,
        selectionTimer: null,
        requestSeq: 0,
        truncated: false,
        windowMode: "full",
        hasContext: false,
        checkedChars: 0,
        manuallyEnabled: false
      };
      fieldStates.set(el, st);
    }
    return st;
  }

  function isTextControl(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.tagName === "TEXTAREA") return !el.disabled && !el.readOnly;
    if (el.tagName === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      if (IGNORED_INPUT_TYPES.has(type)) return false;
      return !el.disabled && !el.readOnly;
    }
    return false;
  }

  function getEditableRoot(node) {
    if (!node) return null;
    let el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el) return null;
    if (isTextControl(el)) return el;
    if (el.isContentEditable) {
      while (el.parentElement && el.parentElement.isContentEditable) {
        el = el.parentElement;
      }
      return el;
    }
    return null;
  }

  function isEligibleForAutoAttach(el) {
    if (!el) return false;
    const st = fieldStates.get(el);
    if (st && st.manuallyEnabled) return true;
    const inCodeEditor = Boolean(el.closest && el.closest(CODE_EDITOR_SELECTOR));
    if (inCodeEditor) {
      // Allow Overleaf's CodeMirror 6 LaTeX editor natively; skip generic web code IDEs
      if (!(isOverleafSite() && isCodeMirror6(el))) {
        return false;
      }
    }
    if (el.getAttribute && el.getAttribute("spellcheck") === "false" && el.tagName === "INPUT") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 140 || rect.height < 26) return false;
    if (el.tagName === "INPUT" && rect.width < 220) return false;
    return true;
  }

  function readContentEditable(el) {
    const segments = [];
    let text = "";
    let needsBreak = false;

    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const val = node.nodeValue || "";
        if (val.length > 0) {
          if (needsBreak && text.length > 0 && !text.endsWith("\n")) {
            text += "\n";
          }
          needsBreak = false;
          const start = text.length;
          text += val;
          segments.push({ node, start, end: text.length });
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return;
      if (tag === "BR") {
        text += "\n";
        needsBreak = false;
        return;
      }
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock && text.length > 0 && !text.endsWith("\n")) {
        needsBreak = true;
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
      if (isBlock && text.length > 0 && !text.endsWith("\n")) {
        needsBreak = true;
      }
    }

    walk(el);
    return { text, segments };
  }

  function readFieldText(el) {
    if (isTextControl(el)) return el.value || "";
    if (el.isContentEditable) return readContentEditable(el).text;
    return "";
  }

  function domPointToTextOffset(el, segments, container, offset) {
    if (!container || segments.length === 0) return -1;
    if (container.nodeType === Node.TEXT_NODE) {
      for (const seg of segments) {
        if (seg.node === container) {
          return Math.min(seg.end, seg.start + Math.max(0, offset));
        }
      }
    }
    if (container.nodeType === Node.ELEMENT_NODE) {
      // Find first text segment at or after childNodes[offset]
      const targetChild = container.childNodes[offset] || null;
      if (targetChild) {
        for (const seg of segments) {
          if (targetChild === seg.node || targetChild.contains(seg.node)) {
            return seg.start;
          }
        }
      }
      // Otherwise find last text segment inside container
      let lastEnd = -1;
      for (const seg of segments) {
        if (container.contains(seg.node)) {
          lastEnd = seg.end;
        }
      }
      if (lastEnd !== -1) return lastEnd;
    }
    return -1;
  }

  function getSelectionOffsets(el, ceSegments) {
    if (isTextControl(el)) {
      const s = typeof el.selectionStart === "number" ? el.selectionStart : -1;
      const e = typeof el.selectionEnd === "number" ? el.selectionEnd : s;
      return { selectionStart: Math.min(s, e), selectionEnd: Math.max(s, e) };
    }
    if (el.isContentEditable) {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return { selectionStart: -1, selectionEnd: -1 };
      const range = sel.getRangeAt(0);
      if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
        return { selectionStart: -1, selectionEnd: -1 };
      }
      const segments = ceSegments || readContentEditable(el).segments;
      const start = domPointToTextOffset(el, segments, range.startContainer, range.startOffset);
      const end = domPointToTextOffset(el, segments, range.endContainer, range.endOffset);
      if (start === -1 || end === -1) return { selectionStart: -1, selectionEnd: -1 };
      return { selectionStart: Math.min(start, end), selectionEnd: Math.max(start, end) };
    }
    return { selectionStart: -1, selectionEnd: -1 };
  }

  function getActiveSelection(el, ceData) {
    if (!el) return null;
    const data = ceData || (el.isContentEditable ? readContentEditable(el) : null);
    const fullText = isTextControl(el) ? el.value || "" : data ? data.text : "";
    const sel = getSelectionOffsets(el, data ? data.segments : null);
    if (sel.selectionStart < 0 || sel.selectionEnd <= sel.selectionStart) return null;
    if (sel.selectionEnd - sel.selectionStart < 4) return null;
    const selectedText = fullText.slice(sel.selectionStart, sel.selectionEnd);
    if (selectedText.trim().length < 4) return null;
    return {
      selectionStart: sel.selectionStart,
      selectionEnd: sel.selectionEnd,
      text: selectedText,
      fullText
    };
  }

  function replaceRangeInTextControl(el, start, end, replacement) {
    const before = el.value;
    if (start < 0 || end > before.length || start > end) return false;

    el.focus();
    try {
      el.setSelectionRange(start, end);
      const ok = document.execCommand("insertText", false, replacement);
      if (ok && el.value !== before) {
        return true;
      }
    } catch {
      // Fall through to setRangeText
    }

    try {
      el.setRangeText(replacement, start, end, "end");
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: false,
          inputType: "insertReplacementText",
          data: replacement
        })
      );
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value !== before || replacement === before.slice(start, end);
    } catch {
      return false;
    }
  }

  function locateDomPoint(segments, offset, preferEnd) {
    for (const seg of segments) {
      if (preferEnd) {
        if (offset >= seg.start && offset <= seg.end) {
          return { node: seg.node, offset: offset - seg.start };
        }
      } else {
        if (offset >= seg.start && offset < seg.end) {
          return { node: seg.node, offset: offset - seg.start };
        }
      }
    }
    if (segments.length > 0) {
      const last = segments[segments.length - 1];
      if (offset === last.end) {
        return { node: last.node, offset: last.end - last.start };
      }
    }
    return null;
  }

  function replaceRangeInContentEditable(el, start, end, replacement) {
    const { text, segments } = readContentEditable(el);
    if (start < 0 || end > text.length || start > end) return false;

    const startPt = locateDomPoint(segments, start, false);
    const endPt = locateDomPoint(segments, end, true);
    if (!startPt || !endPt) return false;

    const range = document.createRange();
    try {
      range.setStart(startPt.node, startPt.offset);
      range.setEnd(endPt.node, endPt.offset);
    } catch {
      return false;
    }

    el.focus();
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        const ok = document.execCommand("insertText", false, replacement);
        if (ok) return true;
      } catch {
        // Fall back to direct DOM range replacement
      }
    }

    try {
      range.deleteContents();
      const textNode = document.createTextNode(replacement);
      range.insertNode(textNode);
      if (sel) {
        const after = document.createRange();
        after.setStartAfter(textNode);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
      }
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: false,
          inputType: "insertReplacementText",
          data: replacement
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  function applySingleSuggestion(el, suggestion) {
    const currentText = readFieldText(el);
    let target = suggestion;
    if (currentText.slice(target.start, target.end) !== target.original) {
      const reFound = Matcher.resolveSuggestions(currentText, [target]);
      if (reFound.length === 0) return false;
      target = reFound[0];
    }

    const applied = isTextControl(el)
      ? replaceRangeInTextControl(el, target.start, target.end, target.replacement)
      : replaceRangeInContentEditable(el, target.start, target.end, target.replacement);

    if (!applied) return false;

    closeHoverCard(true);
    const st = getFieldState(el);
    const updatedText = readFieldText(el);
    const delta = target.replacement.length - (target.end - target.start);
    st.rawSuggestions = st.rawSuggestions.filter(
      (s) => Matcher.suggestionKey(s) !== target.key
    );
    if (st.lastWindow && st.lastWindow.mode === "selection") {
      const nextEnd = Math.max(st.lastWindow.offset, (st.lastWindow.end || st.lastWindow.offset) + delta);
      const nextSlice = updatedText.slice(st.lastWindow.offset, nextEnd);
      st.lastWindow = { ...st.lastWindow, end: nextEnd, text: nextSlice };
      st.lastCheckedText = nextSlice;
      st.suggestions = Matcher.resolveSuggestionsInWindow(updatedText, st.lastWindow, st.rawSuggestions, st.dismissed);
    } else {
      st.lastCheckedText = updatedText;
      st.suggestions = Matcher.resolveSuggestions(updatedText, st.rawSuggestions, st.dismissed);
    }
    if (st.suggestions.length === 0) {
      popoverOpen = false;
    }
    renderUI();
    return true;
  }

  function applyAllOrthography(el) {
    const st = getFieldState(el);
    const orthoList = st.suggestions
      .filter((s) => s.kind === "orthography")
      .sort((a, b) => b.start - a.start);
    if (orthoList.length === 0) return;

    const beforeFullText = readFieldText(el);
    closeHoverCard(true);
    for (const sug of orthoList) {
      const currentText = readFieldText(el);
      if (currentText.slice(sug.start, sug.end) !== sug.original) continue;
      if (isTextControl(el)) {
        replaceRangeInTextControl(el, sug.start, sug.end, sug.replacement);
      } else {
        replaceRangeInContentEditable(el, sug.start, sug.end, sug.replacement);
      }
    }

    const updatedText = readFieldText(el);
    const totalDelta = updatedText.length - beforeFullText.length;
    st.rawSuggestions = st.rawSuggestions.filter((s) => s.kind !== "orthography");
    if (st.lastWindow && st.lastWindow.mode === "selection") {
      const nextEnd = Math.max(st.lastWindow.offset, (st.lastWindow.end || st.lastWindow.offset) + totalDelta);
      const nextSlice = updatedText.slice(st.lastWindow.offset, nextEnd);
      st.lastWindow = { ...st.lastWindow, end: nextEnd, text: nextSlice };
      st.lastCheckedText = nextSlice;
      st.suggestions = Matcher.resolveSuggestionsInWindow(updatedText, st.lastWindow, st.rawSuggestions, st.dismissed);
    } else {
      st.lastCheckedText = updatedText;
      st.suggestions = Matcher.resolveSuggestions(updatedText, st.rawSuggestions, st.dismissed);
    }
    if (st.suggestions.length === 0) {
      popoverOpen = false;
    }
    renderUI();
  }

  function dismissSuggestion(el, suggestion) {
    closeHoverCard(true);
    const st = getFieldState(el);
    st.dismissed.add(suggestion.key);
    st.suggestions = st.suggestions.filter((s) => s.id !== suggestion.id);
    if (st.suggestions.length === 0) {
      popoverOpen = false;
    }
    renderUI();
  }

  async function runCheck(el, { force = false, openAfter = false, useSelection = false } = {}) {
    if (!el) return;
    const st = getFieldState(el);
    if (force) st.manuallyEnabled = true;
    if (st.debounceTimer) {
      clearTimeout(st.debounceTimer);
      st.debounceTimer = null;
    }
    if (st.selectionTimer) {
      clearTimeout(st.selectionTimer);
      st.selectionTimer = null;
    }

    const ceData = el.isContentEditable ? readContentEditable(el) : null;
    const fullText = isTextControl(el) ? el.value || "" : ceData ? ceData.text : "";
    const sel = getSelectionOffsets(el, ceData ? ceData.segments : null);
    const allowSelection = Boolean(force || useSelection);

    // On manual trigger or mouse-highlight focus, check highlighted selection (>= 4 chars)
    // with surrounding context; on typing auto-check, check full field (or cursor window).
    const win = Matcher.extractCheckWindow(fullText, {
      selectionStart: sel.selectionStart,
      selectionEnd: allowSelection ? sel.selectionEnd : sel.selectionStart,
      maxLength: MAX_WINDOW_CHARS,
      contextChars: SELECTION_CONTEXT_CHARS
    });
    const textToSend = win.text;
    const checkKey = `${win.mode}|${win.offset}|${textToSend}|${win.contextBefore || ""}|${win.contextAfter || ""}`;

    if (!force && !Matcher.shouldAutoCheckText(textToSend, { isSelection: win.mode === "selection" })) {
      if (win.mode !== "selection") {
        st.status = "idle";
        st.error = "";
        st.suggestions = [];
        renderUI();
      }
      return;
    }

    if (textToSend.trim().length < 4) {
      st.status = "ready";
      st.error = "";
      st.rawSuggestions = [];
      st.suggestions = [];
      st.lastCheckedText = textToSend;
      st.lastCheckKey = checkKey;
      st.lastWindow = win;
      st.windowMode = win.mode;
      st.hasContext = Boolean(win.contextBefore || win.contextAfter);
      st.checkedChars = textToSend.length;
      if (openAfter) popoverOpen = true;
      renderUI();
      return;
    }

    if (!force && st.lastCheckKey === checkKey && st.status === "ready") {
      if (openAfter) popoverOpen = true;
      renderUI();
      return;
    }

    const seq = ++st.requestSeq;
    st.status = "checking";
    st.error = "";
    renderUI();

    let resp;
    try {
      resp = await ext.runtime.sendMessage({
        type: "CHECK_TEXT",
        text: textToSend,
        mode: win.mode,
        contextBefore: win.contextBefore || "",
        contextAfter: win.contextAfter || ""
      });
    } catch (err) {
      if (seq !== st.requestSeq) return;
      st.status = "error";
      st.error = err?.message || "Extension background unavailable.";
      if (openAfter) popoverOpen = true;
      renderUI();
      return;
    }

    if (seq !== st.requestSeq) return;
    const latestFullText = readFieldText(el);
    if (latestFullText !== fullText) {
      const stillValid =
        win.mode === "selection"
          ? Matcher.resolveSuggestionsInWindow(latestFullText, win, resp?.suggestions || [], st.dismissed)
          : Matcher.resolveSuggestions(latestFullText, resp?.suggestions || [], st.dismissed);
      if (stillValid.length > 0 && resp?.ok) {
        st.status = "ready";
        st.rawSuggestions = resp.suggestions || [];
        st.suggestions = stillValid;
      } else {
        st.status = "idle";
      }
      renderUI();
      return;
    }

    if (!resp || !resp.ok) {
      st.status = "error";
      st.error = resp?.error || "Check failed.";
      st.suggestions = [];
      if (openAfter) popoverOpen = true;
      renderUI();
      return;
    }

    st.status = "ready";
    st.error = "";
    st.lastCheckedText = textToSend;
    st.lastCheckKey = checkKey;
    st.lastWindow = win;
    st.truncated = Boolean(win.truncated || resp.truncated);
    st.windowMode = win.mode;
    st.hasContext = Boolean(win.contextBefore || win.contextAfter);
    st.checkedChars = textToSend.length;
    st.rawSuggestions = Array.isArray(resp.suggestions) ? resp.suggestions : [];
    st.suggestions = Matcher.resolveSuggestionsInWindow(fullText, win, st.rawSuggestions, st.dismissed);

    if (openAfter) {
      popoverOpen = true;
      closeHoverCard(true);
    }
    renderUI();
  }

  function scheduleSelectionCheck(el, initialSelection) {
    if (!el || !settings.autoCheck || isSiteDisabled()) return;
    if (!isEligibleForAutoAttach(el)) return;

    const st = getFieldState(el);
    if (st.selectionTimer) {
      clearTimeout(st.selectionTimer);
      st.selectionTimer = null;
    }

    const targetStart = initialSelection.selectionStart;
    const targetEnd = initialSelection.selectionEnd;
    const targetText = initialSelection.text;
    const delay = Math.min(Number(settings.debounceMs) || 1500, 900);

    st.selectionTimer = setTimeout(() => {
      st.selectionTimer = null;
      if (activeField !== el) return;
      const currentSel = getActiveSelection(el);
      if (!currentSel) return;
      if (
        currentSel.selectionStart !== targetStart ||
        currentSel.selectionEnd !== targetEnd ||
        currentSel.text !== targetText
      ) {
        return;
      }
      runCheck(el, { force: false, openAfter: false, useSelection: true });
    }, delay);
  }

  function scheduleAutoCheck(el) {
    if (!el || !settings.autoCheck || isSiteDisabled()) return;
    if (!isEligibleForAutoAttach(el)) return;

    const st = getFieldState(el);
    if (st.debounceTimer) clearTimeout(st.debounceTimer);
    if (st.selectionTimer) {
      clearTimeout(st.selectionTimer);
      st.selectionTimer = null;
    }

    const currentText = readFieldText(el);
    if (st.rawSuggestions.length > 0) {
      st.suggestions = Matcher.resolveSuggestions(currentText, st.rawSuggestions, st.dismissed);
      renderUI();
    }

    const delay = Number(settings.debounceMs) || 1500;
    st.debounceTimer = setTimeout(() => {
      st.debounceTimer = null;
      if (activeField !== el) return;
      runCheck(el, { force: false, openAfter: false });
    }, delay);
  }

  // -------------------- Inline Highlight Measurement --------------------

  function getClipBox(el) {
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const bLeft = parseFloat(cs.borderLeftWidth) || 0;
    const bTop = parseFloat(cs.borderTopWidth) || 0;

    let left = Math.max(0, rect.left + bLeft);
    let top = Math.max(0, rect.top + bTop);
    let right = Math.min(window.innerWidth, rect.left + bLeft + el.clientWidth);
    let bottom = Math.min(window.innerHeight, rect.top + bTop + el.clientHeight);

    // Also intersect with scrollable/clipping ancestors (up to 6 levels)
    let parent = el.parentElement;
    let depth = 0;
    while (parent && parent !== document.body && parent !== document.documentElement && depth < 6) {
      const pcs = window.getComputedStyle(parent);
      const ox = pcs.overflowX;
      const oy = pcs.overflowY;
      if (ox !== "visible" || oy !== "visible") {
        const pr = parent.getBoundingClientRect();
        if (ox !== "visible") {
          left = Math.max(left, pr.left);
          right = Math.min(right, pr.right);
        }
        if (oy !== "visible") {
          top = Math.max(top, pr.top);
          bottom = Math.min(bottom, pr.bottom);
        }
      }
      parent = parent.parentElement;
      depth++;
    }

    return { left, top, right, bottom };
  }

  function measureTextControlHighlights(el, suggestions) {
    if (!mirrorEl || suggestions.length === 0) return [];
    const text = el.value || "";
    if (!text) return [];

    const cs = window.getComputedStyle(el);
    const fieldRect = el.getBoundingClientRect();
    const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
    const borderTop = parseFloat(cs.borderTopWidth) || 0;
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;

    mirrorEl.style.boxSizing = "border-box";
    mirrorEl.style.border = "0";
    mirrorEl.style.margin = "0";
    mirrorEl.style.width = `${el.clientWidth}px`;
    mirrorEl.style.height = "auto";
    for (const prop of MIRROR_STYLE_PROPS) {
      mirrorEl.style[prop] = cs[prop];
    }

    if (el.tagName === "INPUT") {
      mirrorEl.style.whiteSpace = "pre";
      mirrorEl.style.overflowWrap = "normal";
      mirrorEl.style.wordBreak = "normal";
      const innerH = Math.max(1, el.clientHeight - padTop - padBottom);
      mirrorEl.style.lineHeight = `${innerH}px`;
    } else {
      mirrorEl.style.whiteSpace = "pre-wrap";
    }

    const segments = Matcher.buildMirrorSegments(text, suggestions);
    clearChildren(mirrorEl);

    const spanMap = new Map();
    for (const seg of segments) {
      if (seg.suggestionIndex === -1) {
        mirrorEl.appendChild(document.createTextNode(seg.text));
      } else {
        const span = document.createElement("span");
        span.textContent = seg.text;
        mirrorEl.appendChild(span);
        spanMap.set(seg.suggestionIndex, span);
      }
    }
    // Preserve trailing newline geometry if present
    if (text.endsWith("\n")) {
      mirrorEl.appendChild(document.createTextNode("\u200b"));
    }

    const mirrorRect = mirrorEl.getBoundingClientRect();
    const clipBox = getClipBox(el);
    const padBoxLeft = fieldRect.left + borderLeft;
    const padBoxTop = fieldRect.top + borderTop;

    const results = [];
    for (let i = 0; i < suggestions.length; i++) {
      const span = spanMap.get(i);
      if (!span) continue;
      const rawRects = span.getClientRects();
      const clipped = [];
      for (const r of rawRects) {
        if (r.width < 1 || r.height < 1) continue;
        const screenRect = {
          left: padBoxLeft + (r.left - mirrorRect.left) - el.scrollLeft,
          top: padBoxTop + (r.top - mirrorRect.top) - el.scrollTop,
          width: r.width,
          height: r.height
        };
        const c = Matcher.clipRectToBox(screenRect, clipBox);
        if (c) clipped.push(c);
      }
      if (clipped.length > 0) {
        results.push({ suggestion: suggestions[i], rects: clipped });
      }
    }
    return results;
  }

  function measureContentEditableHighlights(el, suggestions) {
    if (suggestions.length === 0) return [];
    const { text, segments } = readContentEditable(el);
    if (!text || segments.length === 0) return [];

    const clipBox = getClipBox(el);
    const results = [];

    for (const sug of suggestions) {
      if (sug.start < 0 || sug.end > text.length || sug.start >= sug.end) continue;
      const startPt = locateDomPoint(segments, sug.start, false);
      const endPt = locateDomPoint(segments, sug.end, true);
      if (!startPt || !endPt) continue;

      const range = document.createRange();
      try {
        range.setStart(startPt.node, startPt.offset);
        range.setEnd(endPt.node, endPt.offset);
      } catch {
        continue;
      }

      const rawRects = range.getClientRects();
      const clipped = [];
      for (const r of rawRects) {
        if (r.width < 1 || r.height < 1) continue;
        const c = Matcher.clipRectToBox(
          { left: r.left, top: r.top, width: r.width, height: r.height },
          clipBox
        );
        if (c) clipped.push(c);
      }
      if (clipped.length > 0) {
        results.push({ suggestion: sug, rects: clipped });
      }
    }
    return results;
  }

  function renderHighlights() {
    if (!hlLayerEl) return;
    clearChildren(hlLayerEl);
    renderedHighlights = [];

    if (!activeField || isSiteDisabled() || !document.contains(activeField)) {
      return;
    }

    const st = getFieldState(activeField);
    if (!st.suggestions || st.suggestions.length === 0) {
      if (!isCodeMirror6(activeField) || !st.rawSuggestions || st.rawSuggestions.length === 0) {
        return;
      }
    }

    // CodeMirror 6 (Overleaf) virtualizes lines on scroll; re-resolve against rendered DOM text
    let activeSuggestions = st.suggestions;
    if (isCodeMirror6(activeField) && st.rawSuggestions.length > 0) {
      const liveText = readContentEditable(activeField).text;
      if (
        st.lastWindow &&
        st.lastWindow.mode === "selection" &&
        liveText.slice(st.lastWindow.offset, st.lastWindow.end) === st.lastWindow.text
      ) {
        activeSuggestions = Matcher.resolveSuggestionsInWindow(
          liveText,
          st.lastWindow,
          st.rawSuggestions,
          st.dismissed
        );
      } else {
        activeSuggestions = Matcher.resolveSuggestions(liveText, st.rawSuggestions, st.dismissed);
      }
      st.suggestions = activeSuggestions;
    }

    const measured = isTextControl(activeField)
      ? measureTextControlHighlights(activeField, activeSuggestions)
      : measureContentEditableHighlights(activeField, activeSuggestions);

    renderedHighlights = measured;

    const frag = document.createDocumentFragment();
    for (const item of measured) {
      const kindCls = item.suggestion.kind === "wording" ? "wording" : "ortho";
      const isHovered = hoveredSuggestionId === item.suggestion.id;
      for (const r of item.rects) {
        const mark = document.createElement("div");
        mark.className = `ol-hl ${kindCls}${isHovered ? " active" : ""}`;
        mark.dataset.sugId = item.suggestion.id;
        mark.style.left = `${r.left}px`;
        mark.style.top = `${r.top}px`;
        mark.style.width = `${r.width}px`;
        mark.style.height = `${r.height}px`;
        frag.appendChild(mark);
      }
    }
    hlLayerEl.appendChild(frag);
  }

  function updateHoveredHighlightStyle() {
    if (!hlLayerEl) return;
    for (const child of hlLayerEl.children) {
      if (child.dataset && child.dataset.sugId === hoveredSuggestionId) {
        child.classList.add("active");
      } else {
        child.classList.remove("active");
      }
    }
  }

  // -------------------- Inline Hover Fix Card --------------------

  function clearHoverTimers() {
    if (hoverShowTimer) {
      clearTimeout(hoverShowTimer);
      hoverShowTimer = null;
    }
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
  }

  function closeHoverCard(immediate = false) {
    clearHoverTimers();
    if (immediate) {
      pointerInsideHoverCard = false;
    }
    hoveredSuggestionId = null;
    hoveredAnchorRect = null;
    if (hoverCardEl) {
      hoverCardEl.style.display = "none";
    }
    updateHoveredHighlightStyle();
  }

  function scheduleCloseHoverCard() {
    if (hoverHideTimer) clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      if (!pointerInsideHoverCard) {
        closeHoverCard(false);
      }
    }, 260);
  }

  function positionHoverCard() {
    if (!hoverCardEl || !hoveredAnchorRect || hoverCardEl.style.display === "none") return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardW = hoverCardEl.offsetWidth || 260;
    const cardH = hoverCardEl.offsetHeight || 96;
    const r = hoveredAnchorRect;

    let left = r.left + r.width / 2 - cardW / 2;
    left = Math.min(vw - cardW - 10, Math.max(10, left));

    const spaceAbove = r.top - 10;
    const spaceBelow = vh - r.bottom - 10;
    let top;
    if (spaceAbove >= cardH + 6 || spaceAbove >= spaceBelow) {
      top = Math.max(10, r.top - cardH - 6);
    } else {
      top = Math.min(vh - cardH - 10, r.bottom + 6);
    }

    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
  }

  function openHoverCard(suggestion, anchorRect) {
    if (!activeField || !suggestion || !anchorRect) return;
    ensureShadowUI();
    clearHoverTimers();

    hoveredSuggestionId = suggestion.id;
    hoveredAnchorRect = anchorRect;
    updateHoveredHighlightStyle();

    clearChildren(hoverCardEl);
    const kindCls = suggestion.kind === "wording" ? "wording" : "ortho";

    const topRow = document.createElement("div");
    topRow.className = "ol-hc-top";

    const meta = document.createElement("div");
    meta.className = "ol-hc-meta";

    const dot = document.createElement("span");
    dot.className = `ol-dot ${kindCls}`;

    const label = document.createElement("span");
    label.className = `ol-hc-kind ${kindCls}`;
    label.textContent = suggestion.kind === "wording" ? "Wording" : "Orthography";

    const reason = document.createElement("span");
    reason.className = "ol-hc-reason";
    reason.textContent = suggestion.reason ? `· ${suggestion.reason}` : "";

    meta.appendChild(dot);
    meta.appendChild(label);
    if (suggestion.reason) meta.appendChild(reason);

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "ol-icon-btn";
    dismissBtn.title = "Dismiss suggestion";
    dismissBtn.textContent = "✕";
    dismissBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeField) dismissSuggestion(activeField, suggestion);
    });

    topRow.appendChild(meta);
    topRow.appendChild(dismissBtn);

    const body = document.createElement("div");
    body.className = "ol-hc-body";

    const origLine = document.createElement("div");
    origLine.className = "ol-hc-orig";
    origLine.textContent = suggestion.original;

    const fixBtn = document.createElement("button");
    fixBtn.type = "button";
    fixBtn.className = `ol-hc-fix ${kindCls}`;
    fixBtn.title = "Click to replace";
    fixBtn.textContent = suggestion.replacement || "(delete)";
    fixBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeField) applySingleSuggestion(activeField, suggestion);
    });

    body.appendChild(origLine);
    body.appendChild(fixBtn);

    hoverCardEl.appendChild(topRow);
    hoverCardEl.appendChild(body);
    hoverCardEl.style.display = "flex";
    positionHoverCard();
  }

  function handlePointerHover(x, y, immediate = false) {
    if (!activeField || popoverOpen || renderedHighlights.length === 0) return;
    if (pointerInsideHoverCard) return;

    const hit = Matcher.findHitHighlight(renderedHighlights, x, y, 4);
    if (hit) {
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = null;
      }
      if (hoveredSuggestionId === hit.suggestion.id && hoverCardEl && hoverCardEl.style.display !== "none") {
        hoveredAnchorRect = hit.rect;
        positionHoverCard();
        return;
      }
      if (immediate || hoveredSuggestionId !== null) {
        openHoverCard(hit.suggestion, hit.rect);
      } else {
        if (hoverShowTimer) clearTimeout(hoverShowTimer);
        hoverShowTimer = setTimeout(() => {
          hoverShowTimer = null;
          const stillHit = Matcher.findHitHighlight(renderedHighlights, lastMouseX, lastMouseY, 4);
          if (stillHit && !popoverOpen) {
            openHoverCard(stillHit.suggestion, stillHit.rect);
          }
        }, 90);
      }
    } else {
      if (hoverShowTimer) {
        clearTimeout(hoverShowTimer);
        hoverShowTimer = null;
      }
      if (hoveredSuggestionId !== null) {
        scheduleCloseHoverCard();
      }
    }
  }

  // -------------------- Field Observer --------------------

  function bindActiveFieldObservers(el) {
    if (observedField === el) return;
    if (observedField) {
      observedField.removeEventListener("scroll", scheduleReposition);
    }
    if (fieldResizeObserver) {
      fieldResizeObserver.disconnect();
      fieldResizeObserver = null;
    }

    observedField = el;
    if (el) {
      el.addEventListener("scroll", scheduleReposition, { passive: true });
      if (typeof ResizeObserver !== "undefined") {
        fieldResizeObserver = new ResizeObserver(() => scheduleReposition());
        fieldResizeObserver.observe(el);
      }
    }
  }

  // -------------------- Shadow DOM UI --------------------

  function ensureShadowUI() {
    if (shadowRoot) return;
    const host = document.createElement("div");
    host.id = "ortholite-shadow-host";
    host.style.cssText =
      "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;pointer-events:none;";
    document.documentElement.appendChild(host);
    shadowRoot = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        --ol-bg: #ffffff;
        --ol-bg-subtle: #f8fafc;
        --ol-border: #e2e8f0;
        --ol-text: #0f172a;
        --ol-muted: #64748b;
        --ol-shadow: 0 10px 28px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08);
        --ol-ortho: #e11d48;
        --ol-ortho-bg: #fff1f2;
        --ol-ortho-wash: rgba(225, 29, 72, 0.09);
        --ol-ortho-wash-active: rgba(225, 29, 72, 0.22);
        --ol-wording: #0284c7;
        --ol-wording-bg: #f0f9ff;
        --ol-wording-wash: rgba(2, 132, 199, 0.09);
        --ol-wording-wash-active: rgba(2, 132, 199, 0.22);
        --ol-ok: #0d9488;
        --ol-ok-hover: #0f766e;
        --ol-warn: #d97706;
        --ol-hover: #f1f5f9;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }

      @media (prefers-color-scheme: dark) {
        :host {
          --ol-bg: #1e293b;
          --ol-bg-subtle: #0f172a;
          --ol-border: #334155;
          --ol-text: #f1f5f9;
          --ol-muted: #94a3b8;
          --ol-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.3);
          --ol-ortho: #fb7185;
          --ol-ortho-bg: rgba(225, 29, 72, 0.18);
          --ol-ortho-wash: rgba(251, 113, 133, 0.12);
          --ol-ortho-wash-active: rgba(251, 113, 133, 0.28);
          --ol-wording: #38bdf8;
          --ol-wording-bg: rgba(2, 132, 199, 0.18);
          --ol-wording-wash: rgba(56, 189, 248, 0.12);
          --ol-wording-wash-active: rgba(56, 189, 248, 0.28);
          --ol-ok: #14b8a6;
          --ol-ok-hover: #0d9488;
          --ol-warn: #fbbf24;
          --ol-hover: #293548;
        }
      }

      * { box-sizing: border-box; }

      .ol-mirror {
        position: fixed;
        top: -99999px;
        left: -99999px;
        visibility: hidden;
        pointer-events: none;
        overflow: hidden;
      }

      .ol-hl-layer {
        position: fixed;
        top: 0;
        left: 0;
        width: 0;
        height: 0;
        pointer-events: none;
      }

      .ol-hl {
        position: fixed;
        pointer-events: none;
        border-radius: 2px 2px 0 0;
        transition: background-color 0.1s ease;
      }

      .ol-hl.ortho {
        border-bottom: 2px solid var(--ol-ortho);
        background: var(--ol-ortho-wash);
      }
      .ol-hl.ortho.active {
        background: var(--ol-ortho-wash-active);
      }

      .ol-hl.wording {
        border-bottom: 2px solid var(--ol-wording);
        background: var(--ol-wording-wash);
      }
      .ol-hl.wording.active {
        background: var(--ol-wording-wash-active);
      }

      /* Grammarly-style compact hover fix card */
      .ol-hover-card {
        position: fixed;
        pointer-events: auto;
        display: none;
        flex-direction: column;
        gap: 8px;
        min-width: 190px;
        max-width: min(320px, calc(100vw - 20px));
        padding: 9px 11px 10px;
        border-radius: 10px;
        border: 1px solid var(--ol-border);
        background: var(--ol-bg);
        color: var(--ol-text);
        box-shadow: var(--ol-shadow);
        font-size: 13px;
        z-index: 2;
      }

      .ol-hc-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }

      .ol-hc-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        font-size: 11.5px;
      }

      .ol-hc-kind {
        font-weight: 700;
        flex-shrink: 0;
      }
      .ol-hc-kind.ortho { color: var(--ol-ortho); }
      .ol-hc-kind.wording { color: var(--ol-wording); }

      .ol-hc-reason {
        color: var(--ol-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .ol-hc-body {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 5px;
      }

      .ol-hc-orig {
        font-size: 12px;
        color: var(--ol-muted);
        text-decoration: line-through;
        word-break: break-word;
      }

      .ol-hc-fix {
        border: none;
        background: var(--ol-ok);
        color: #ffffff;
        font-size: 13px;
        font-weight: 600;
        padding: 6px 11px;
        border-radius: 7px;
        cursor: pointer;
        text-align: left;
        line-height: 1.35;
        word-break: break-word;
        transition: background-color 0.12s ease, transform 0.1s ease;
      }
      .ol-hc-fix:hover {
        background: var(--ol-ok-hover);
      }
      .ol-hc-fix:active {
        transform: scale(0.98);
      }

      .ol-badge {
        position: fixed;
        pointer-events: auto;
        display: none;
        align-items: center;
        gap: 5px;
        height: 24px;
        min-width: 24px;
        padding: 0 7px;
        border-radius: 999px;
        border: 1px solid var(--ol-border);
        background: var(--ol-bg);
        color: var(--ol-text);
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.14);
        opacity: 0.8;
        transition: opacity 0.15s ease, transform 0.15s ease, border-color 0.15s ease;
        user-select: none;
      }

      .ol-badge:hover, .ol-badge.has-items, .ol-badge.checking {
        opacity: 1;
      }

      .ol-badge:hover {
        transform: translateY(-1px);
      }

      .ol-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
        background: var(--ol-muted);
      }
      .ol-dot.ok { background: var(--ol-ok); }
      .ol-dot.ortho { background: var(--ol-ortho); }
      .ol-dot.wording { background: var(--ol-wording); }
      .ol-dot.warn { background: var(--ol-warn); }

      .ol-spinner {
        width: 11px;
        height: 11px;
        border-radius: 50%;
        border: 2px solid var(--ol-border);
        border-top-color: var(--ol-ok);
        animation: ol-spin 0.75s linear infinite;
      }
      @keyframes ol-spin {
        to { transform: rotate(360deg); }
      }

      .ol-popover {
        position: fixed;
        pointer-events: auto;
        display: none;
        width: 340px;
        max-width: calc(100vw - 24px);
        max-height: 380px;
        flex-direction: column;
        border-radius: 12px;
        border: 1px solid var(--ol-border);
        background: var(--ol-bg);
        color: var(--ol-text);
        box-shadow: var(--ol-shadow);
        overflow: hidden;
        font-size: 13px;
        z-index: 3;
      }

      .ol-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 12px;
        border-bottom: 1px solid var(--ol-border);
        background: var(--ol-bg-subtle);
      }

      .ol-title-group {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
      }

      .ol-title {
        font-weight: 700;
        font-size: 12.5px;
        letter-spacing: 0.01em;
      }

      .ol-counts {
        display: flex;
        gap: 5px;
        font-size: 11px;
        color: var(--ol-muted);
      }

      .ol-header-actions {
        display: flex;
        align-items: center;
        gap: 4px;
      }

      .ol-icon-btn {
        border: none;
        background: transparent;
        color: var(--ol-muted);
        border-radius: 6px;
        padding: 3px 6px;
        font-size: 12px;
        cursor: pointer;
        line-height: 1;
        flex-shrink: 0;
      }
      .ol-icon-btn:hover {
        background: var(--ol-hover);
        color: var(--ol-text);
      }

      .ol-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 7px 12px;
        border-bottom: 1px solid var(--ol-border);
        background: var(--ol-bg);
      }

      .ol-bulk-btn {
        border: 1px solid var(--ol-ortho);
        background: var(--ol-ortho-bg);
        color: var(--ol-ortho);
        font-size: 11.5px;
        font-weight: 600;
        padding: 4px 9px;
        border-radius: 7px;
        cursor: pointer;
      }
      .ol-bulk-btn:hover {
        filter: brightness(0.95);
      }

      .ol-list {
        overflow-y: auto;
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }

      .ol-card {
        border: 1px solid var(--ol-border);
        border-left-width: 3px;
        border-radius: 8px;
        padding: 8px 10px;
        background: var(--ol-bg);
        transition: background 0.12s ease;
      }
      .ol-card.ortho { border-left-color: var(--ol-ortho); }
      .ol-card.wording { border-left-color: var(--ol-wording); }
      .ol-card:hover { background: var(--ol-hover); }

      .ol-card-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 5px;
      }

      .ol-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }

      .ol-tag {
        font-size: 10px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        padding: 2px 6px;
        border-radius: 4px;
        flex-shrink: 0;
      }
      .ol-tag.ortho {
        color: var(--ol-ortho);
        background: var(--ol-ortho-bg);
      }
      .ol-tag.wording {
        color: var(--ol-wording);
        background: var(--ol-wording-bg);
      }

      .ol-reason {
        font-size: 11.5px;
        color: var(--ol-muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .ol-diff {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 6px;
        cursor: pointer;
        line-height: 1.4;
      }

      .ol-orig {
        color: var(--ol-muted);
        text-decoration: line-through;
        word-break: break-word;
      }

      .ol-arrow {
        color: var(--ol-muted);
        font-size: 11px;
      }

      .ol-repl {
        font-weight: 600;
        color: var(--ol-text);
        word-break: break-word;
      }

      .ol-card-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }

      .ol-apply-btn {
        border: none;
        background: var(--ol-ok);
        color: #ffffff;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 8px;
        border-radius: 5px;
        cursor: pointer;
      }
      .ol-apply-btn:hover { background: var(--ol-ok-hover); }

      .ol-empty {
        padding: 16px 12px;
        text-align: center;
        color: var(--ol-muted);
        font-size: 12.5px;
        line-height: 1.45;
      }
      .ol-empty.error {
        color: var(--ol-warn);
      }

      .ol-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 12px;
        border-top: 1px solid var(--ol-border);
        background: var(--ol-bg-subtle);
        font-size: 11px;
        color: var(--ol-muted);
      }

      .ol-link-btn {
        border: none;
        background: transparent;
        color: var(--ol-muted);
        font-size: 11px;
        cursor: pointer;
        padding: 0;
        text-decoration: underline;
      }
      .ol-link-btn:hover { color: var(--ol-text); }
    `;

    mirrorEl = document.createElement("div");
    mirrorEl.className = "ol-mirror";
    mirrorEl.setAttribute("aria-hidden", "true");

    hlLayerEl = document.createElement("div");
    hlLayerEl.className = "ol-hl-layer";

    hoverCardEl = document.createElement("div");
    hoverCardEl.className = "ol-hover-card";
    hoverCardEl.addEventListener("mousedown", (e) => e.preventDefault());
    hoverCardEl.addEventListener("mouseenter", () => {
      pointerInsideHoverCard = true;
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = null;
      }
    });
    hoverCardEl.addEventListener("mouseleave", () => {
      pointerInsideHoverCard = false;
      scheduleCloseHoverCard();
    });

    badgeEl = document.createElement("button");
    badgeEl.type = "button";
    badgeEl.className = "ol-badge";
    badgeEl.title = "OrthoLite (Alt+G)";

    badgeEl.addEventListener("mousedown", (e) => e.preventDefault());
    badgeEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeField) return;
      const st = getFieldState(activeField);
      if (st.status === "checking") return;
      if (popoverOpen) {
        popoverOpen = false;
        renderUI();
        return;
      }
      closeHoverCard(true);
      const activeSel = getActiveSelection(activeField);
      if (activeSel) {
        const alreadyCheckedSel =
          st.status === "ready" &&
          st.windowMode === "selection" &&
          st.lastWindow &&
          st.lastWindow.offset === activeSel.selectionStart &&
          st.lastCheckedText === activeSel.text;
        if (alreadyCheckedSel) {
          popoverOpen = true;
          renderUI();
        } else {
          runCheck(activeField, { force: true, openAfter: true });
        }
        return;
      }
      if (st.status === "ready" && st.lastCheckedText === readFieldText(activeField)) {
        popoverOpen = true;
        renderUI();
      } else if (st.status === "error") {
        popoverOpen = true;
        renderUI();
      } else {
        runCheck(activeField, { force: true, openAfter: true });
      }
    });

    popoverEl = document.createElement("div");
    popoverEl.className = "ol-popover";
    popoverEl.addEventListener("mousedown", (e) => e.preventDefault());

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(mirrorEl);
    shadowRoot.appendChild(hlLayerEl);
    shadowRoot.appendChild(hoverCardEl);
    shadowRoot.appendChild(badgeEl);
    shadowRoot.appendChild(popoverEl);
  }

  function positionElements() {
    if (!badgeEl || !popoverEl || !activeField) return;
    if (!document.contains(activeField)) {
      hideUI();
      return;
    }

    const rect = activeField.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      badgeEl.style.display = "none";
      popoverEl.style.display = "none";
      if (hlLayerEl) clearChildren(hlLayerEl);
      closeHoverCard(true);
      return;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const badgeWidth = badgeEl.offsetWidth || 28;
    const badgeHeight = 24;

    // Anchor badge to the visible clipped box of the field (important for split-pane editors like Overleaf)
    const clip = getClipBox(activeField);
    const anchorRight = clip.right > clip.left ? clip.right : rect.right;
    const anchorBottom = clip.bottom > clip.top ? clip.bottom : rect.bottom;

    const badgeLeft = Math.min(vw - badgeWidth - 8, Math.max(8, anchorRight - badgeWidth - 10));
    const badgeTop = Math.min(vh - badgeHeight - 8, Math.max(8, anchorBottom - badgeHeight - 8));

    badgeEl.style.left = `${Math.round(badgeLeft)}px`;
    badgeEl.style.top = `${Math.round(badgeTop)}px`;

    renderHighlights();

    // Refresh hover card anchor if still open
    if (hoveredSuggestionId && hoverCardEl && hoverCardEl.style.display !== "none") {
      const match = renderedHighlights.find((h) => h.suggestion.id === hoveredSuggestionId);
      if (match && match.rects.length > 0) {
        hoveredAnchorRect = match.rects[0];
        positionHoverCard();
      } else {
        closeHoverCard(true);
      }
    }

    if (popoverOpen) {
      const popWidth = Math.min(340, vw - 24);
      const popHeight = popoverEl.offsetHeight || 220;
      const popLeft = Math.min(vw - popWidth - 12, Math.max(12, badgeLeft + badgeWidth - popWidth));

      const spaceBelow = vh - (badgeTop + badgeHeight + 8);
      const spaceAbove = badgeTop - 8;
      let popTop;
      if (spaceBelow >= Math.min(popHeight, 180) || spaceBelow >= spaceAbove) {
        popTop = Math.min(vh - Math.min(popHeight, vh - 24) - 12, badgeTop + badgeHeight + 6);
      } else {
        popTop = Math.max(12, badgeTop - popHeight - 6);
      }

      popoverEl.style.left = `${Math.round(popLeft)}px`;
      popoverEl.style.top = `${Math.round(popTop)}px`;
    }
  }

  function scheduleReposition() {
    if (repositionRaf != null) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = null;
      positionElements();
    });
  }

  function clearChildren(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function renderUI() {
    if (!activeField || isSiteDisabled()) {
      hideUI();
      return;
    }

    ensureShadowUI();
    bindActiveFieldObservers(activeField);
    const st = getFieldState(activeField);

    // Render badge
    clearChildren(badgeEl);
    badgeEl.className = "ol-badge";
    badgeEl.style.display = "inline-flex";

    const orthoCount = st.suggestions.filter((s) => s.kind === "orthography").length;
    const wordingCount = st.suggestions.filter((s) => s.kind === "wording").length;
    const total = st.suggestions.length;

    if (st.status === "checking") {
      badgeEl.classList.add("checking");
      const spinner = document.createElement("span");
      spinner.className = "ol-spinner";
      badgeEl.appendChild(spinner);
    } else if (st.status === "error") {
      badgeEl.classList.add("has-items");
      const dot = document.createElement("span");
      dot.className = "ol-dot warn";
      const lbl = document.createElement("span");
      lbl.textContent = "!";
      badgeEl.appendChild(dot);
      badgeEl.appendChild(lbl);
    } else if (total > 0) {
      badgeEl.classList.add("has-items");
      if (orthoCount > 0) {
        const dot = document.createElement("span");
        dot.className = "ol-dot ortho";
        const lbl = document.createElement("span");
        lbl.textContent = String(orthoCount);
        badgeEl.appendChild(dot);
        badgeEl.appendChild(lbl);
      }
      if (wordingCount > 0) {
        const dot = document.createElement("span");
        dot.className = "ol-dot wording";
        const lbl = document.createElement("span");
        lbl.textContent = String(wordingCount);
        badgeEl.appendChild(dot);
        badgeEl.appendChild(lbl);
      }
    } else if (st.status === "ready") {
      const dot = document.createElement("span");
      dot.className = "ol-dot ok";
      badgeEl.appendChild(dot);
    } else {
      const dot = document.createElement("span");
      dot.className = "ol-dot";
      badgeEl.appendChild(dot);
    }

    // Render popover
    if (!popoverOpen) {
      popoverEl.style.display = "none";
      positionElements();
      return;
    }

    closeHoverCard(true);
    popoverEl.style.display = "flex";
    clearChildren(popoverEl);

    const header = document.createElement("div");
    header.className = "ol-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "ol-title-group";
    const title = document.createElement("span");
    title.className = "ol-title";
    title.textContent = "OrthoLite";
    titleGroup.appendChild(title);

    if (total > 0) {
      const counts = document.createElement("span");
      counts.className = "ol-counts";
      const parts = [];
      if (orthoCount > 0) parts.push(`${orthoCount} ortho`);
      if (wordingCount > 0) parts.push(`${wordingCount} wording`);
      counts.textContent = parts.join(" · ");
      titleGroup.appendChild(counts);
    }

    const actions = document.createElement("div");
    actions.className = "ol-header-actions";

    const recheckBtn = document.createElement("button");
    recheckBtn.type = "button";
    recheckBtn.className = "ol-icon-btn";
    recheckBtn.title = "Re-check now (Alt+G)";
    recheckBtn.textContent = "↻";
    recheckBtn.addEventListener("click", () => runCheck(activeField, { force: true, openAfter: true }));

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ol-icon-btn";
    closeBtn.title = "Close (Esc)";
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", () => {
      popoverOpen = false;
      renderUI();
    });

    actions.appendChild(recheckBtn);
    actions.appendChild(closeBtn);
    header.appendChild(titleGroup);
    header.appendChild(actions);
    popoverEl.appendChild(header);

    if (orthoCount >= 2) {
      const toolbar = document.createElement("div");
      toolbar.className = "ol-toolbar";
      const bulkBtn = document.createElement("button");
      bulkBtn.type = "button";
      bulkBtn.className = "ol-bulk-btn";
      bulkBtn.textContent = `Fix all ${orthoCount} orthography`;
      bulkBtn.addEventListener("click", () => applyAllOrthography(activeField));
      toolbar.appendChild(bulkBtn);
      popoverEl.appendChild(toolbar);
    }

    const list = document.createElement("div");
    list.className = "ol-list";

    if (st.status === "checking") {
      const msg = document.createElement("div");
      msg.className = "ol-empty";
      msg.textContent = "Checking text…";
      list.appendChild(msg);
    } else if (st.status === "error") {
      const msg = document.createElement("div");
      msg.className = "ol-empty error";
      msg.textContent = st.error || "Something went wrong.";
      list.appendChild(msg);
    } else if (total === 0) {
      const msg = document.createElement("div");
      msg.className = "ol-empty";
      msg.textContent = "Looks clean — no spelling or wording issues found.";
      list.appendChild(msg);
    } else {
      for (const sug of st.suggestions) {
        const card = document.createElement("div");
        card.className = `ol-card ${sug.kind === "wording" ? "wording" : "ortho"}`;

        card.addEventListener("mouseenter", () => {
          hoveredSuggestionId = sug.id;
          updateHoveredHighlightStyle();
        });
        card.addEventListener("mouseleave", () => {
          if (hoveredSuggestionId === sug.id) {
            hoveredSuggestionId = null;
            updateHoveredHighlightStyle();
          }
        });

        const top = document.createElement("div");
        top.className = "ol-card-top";

        const meta = document.createElement("div");
        meta.className = "ol-meta";

        const tag = document.createElement("span");
        tag.className = `ol-tag ${sug.kind === "wording" ? "wording" : "ortho"}`;
        tag.textContent = sug.kind === "wording" ? "Wording" : "Ortho";

        const reason = document.createElement("span");
        reason.className = "ol-reason";
        reason.textContent = sug.reason;
        reason.title = sug.reason;

        meta.appendChild(tag);
        meta.appendChild(reason);

        const cardActions = document.createElement("div");
        cardActions.className = "ol-card-actions";

        const applyBtn = document.createElement("button");
        applyBtn.type = "button";
        applyBtn.className = "ol-apply-btn";
        applyBtn.textContent = "Apply";
        applyBtn.addEventListener("click", () => applySingleSuggestion(activeField, sug));

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "ol-icon-btn";
        dismissBtn.title = "Dismiss";
        dismissBtn.textContent = "✕";
        dismissBtn.addEventListener("click", () => dismissSuggestion(activeField, sug));

        cardActions.appendChild(applyBtn);
        cardActions.appendChild(dismissBtn);

        top.appendChild(meta);
        top.appendChild(cardActions);

        const diff = document.createElement("div");
        diff.className = "ol-diff";
        diff.title = "Click to apply";
        diff.addEventListener("click", () => applySingleSuggestion(activeField, sug));

        const origSpan = document.createElement("span");
        origSpan.className = "ol-orig";
        origSpan.textContent = sug.original;

        const arrow = document.createElement("span");
        arrow.className = "ol-arrow";
        arrow.textContent = "→";

        const replSpan = document.createElement("span");
        replSpan.className = "ol-repl";
        replSpan.textContent = sug.replacement || "(delete)";

        diff.appendChild(origSpan);
        diff.appendChild(arrow);
        diff.appendChild(replSpan);

        card.appendChild(top);
        card.appendChild(diff);
        list.appendChild(card);
      }
    }

    popoverEl.appendChild(list);

    const footer = document.createElement("div");
    footer.className = "ol-footer";

    const hint = document.createElement("span");
    if (st.windowMode === "selection") {
      hint.textContent = st.hasContext
        ? `Focused on selection (${st.checkedChars} chars + context) · Alt+G`
        : `Focused on selection (${st.checkedChars} chars) · Alt+G`;
    } else if (st.windowMode === "window" || st.truncated) {
      hint.textContent = `Checked ${Math.round((st.checkedChars || MAX_WINDOW_CHARS) / 1000)}k chars around cursor · Alt+G`;
    } else if (isCodeMirror6(activeField)) {
      hint.textContent = `Checked visible editor (${st.checkedChars} chars) · Alt+G`;
    } else {
      hint.textContent = "Hover underlined text · Alt+G";
    }

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "ol-link-btn";
    muteBtn.textContent = "Disable on site";
    muteBtn.addEventListener("click", async () => {
      if (!hostname) return;
      const res = await ext.runtime.sendMessage({
        type: "TOGGLE_SITE",
        host: hostname,
        disabled: true
      });
      if (res?.ok) {
        settings.disabledSites = res.disabledSites;
        hideUI();
      }
    });

    footer.appendChild(hint);
    if (hostname) footer.appendChild(muteBtn);
    popoverEl.appendChild(footer);

    positionElements();
  }

  function hideUI() {
    popoverOpen = false;
    closeHoverCard(true);
    bindActiveFieldObservers(null);
    renderedHighlights = [];
    if (hlLayerEl) clearChildren(hlLayerEl);
    if (badgeEl) badgeEl.style.display = "none";
    if (popoverEl) popoverEl.style.display = "none";
  }

  // -------------------- Event Listeners --------------------

  document.addEventListener(
    "focusin",
    (e) => {
      if (isSiteDisabled()) return;
      const editable = getEditableRoot(e.target);
      if (!editable) return;
      if (!isEligibleForAutoAttach(editable)) {
        if (activeField !== editable) {
          activeField = null;
          hideUI();
        }
        return;
      }
      if (activeField !== editable) {
        activeField = editable;
        popoverOpen = false;
        closeHoverCard(true);
      }
      renderUI();
    },
    true
  );

  document.addEventListener(
    "focusout",
    (e) => {
      if (!activeField) return;
      const related = e.relatedTarget;
      if (related && shadowRoot && shadowRoot.host.contains(related)) return;
      setTimeout(() => {
        const nowEditable = getEditableRoot(document.activeElement);
        if (!nowEditable && !popoverOpen && !pointerInsideHoverCard) {
          activeField = null;
          hideUI();
        }
      }, 150);
    },
    true
  );

  document.addEventListener(
    "input",
    (e) => {
      if (isSiteDisabled()) return;
      const editable = getEditableRoot(e.target);
      if (!editable) return;
      if (!isEligibleForAutoAttach(editable)) return;
      activeField = editable;
      closeHoverCard(true);
      scheduleReposition();
      scheduleAutoCheck(editable);
    },
    true
  );

  document.addEventListener(
    "mousemove",
    (e) => {
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      if (e.buttons !== 0) return;
      if (!activeField || popoverOpen || renderedHighlights.length === 0) return;
      if (mouseMoveRaf != null) return;
      mouseMoveRaf = requestAnimationFrame(() => {
        mouseMoveRaf = null;
        handlePointerHover(lastMouseX, lastMouseY, false);
      });
    },
    true
  );

  document.addEventListener(
    "mouseup",
    (e) => {
      if (isSiteDisabled()) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (shadowRoot && path.includes(shadowRoot.host)) return;
      const editable =
        getEditableRoot(e.target) || (activeField && path.includes(activeField) ? activeField : null);
      if (!editable || !isEligibleForAutoAttach(editable)) return;

      setTimeout(() => {
        if (isSiteDisabled() || !document.contains(editable)) return;
        const st = getFieldState(editable);
        const sel = getActiveSelection(editable);
        if (sel) {
          activeField = editable;
          closeHoverCard(true);
          renderUI();
          scheduleSelectionCheck(editable, sel);
        } else if (st.selectionTimer) {
          clearTimeout(st.selectionTimer);
          st.selectionTimer = null;
        }
      }, 0);
    },
    true
  );

  document.addEventListener(
    "mousedown",
    (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      if (shadowRoot && path.includes(shadowRoot.host)) return;

      if (popoverOpen && (!activeField || !path.includes(activeField))) {
        popoverOpen = false;
        renderUI();
      }

      // Clicking directly on an underlined word opens its fix card right away
      if (activeField && path.includes(activeField) && renderedHighlights.length > 0) {
        const hit = Matcher.findHitHighlight(renderedHighlights, e.clientX, e.clientY, 4);
        if (hit) {
          popoverOpen = false;
          openHoverCard(hit.suggestion, hit.rect);
          return;
        }
      }

      if (hoveredSuggestionId !== null && !pointerInsideHoverCard) {
        closeHoverCard(true);
      }
    },
    true
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        if (popoverOpen || hoveredSuggestionId !== null) {
          popoverOpen = false;
          closeHoverCard(true);
          renderUI();
        }
        return;
      }

      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "g") {
        const editable = getEditableRoot(document.activeElement);
        if (!editable) return;
        e.preventDefault();
        e.stopPropagation();
        activeField = editable;
        runCheck(editable, { force: true, openAfter: true });
        return;
      }

      // Close inline hover card when user resumes typing
      if (hoveredSuggestionId !== null && !e.altKey && !e.ctrlKey && !e.metaKey && e.key.length === 1) {
        closeHoverCard(true);
      }
    },
    true
  );

  window.addEventListener("scroll", scheduleReposition, true);
  window.addEventListener("resize", scheduleReposition, true);

  ext.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "TRIGGER_CHECK") {
      const editable = getEditableRoot(document.activeElement) || activeField;
      if (editable) {
        activeField = editable;
        runCheck(editable, { force: true, openAfter: true });
      }
    }
  });

  if (ext.storage && ext.storage.onChanged) {
    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      for (const [k, v] of Object.entries(changes)) {
        settings[k] = v.newValue;
      }
      if (activeField && (changes.wordingLevel || changes.customInstructions || changes.model)) {
        const st = getFieldState(activeField);
        st.lastCheckedText = null;
        st.lastCheckKey = null;
      }
      if (isSiteDisabled()) {
        hideUI();
      } else if (activeField) {
        renderUI();
      }
    });
  }

  ext.runtime
    .sendMessage({ type: "GET_SETTINGS" })
    .then((res) => {
      if (res?.ok && res.settings) {
        settings = { ...settings, ...res.settings };
      }
    })
    .catch(() => {});
})();
