"use strict";

(function initOrthoLiteMatcher(root) {
  function isWordChar(ch) {
    if (!ch) return false;
    return /[\p{L}\p{N}_]/u.test(ch);
  }

  function hasCleanBoundaries(text, start, end) {
    const first = text[start];
    const last = text[end - 1];
    const before = start > 0 ? text[start - 1] : "";
    const after = end < text.length ? text[end] : "";
    const leftOk = !isWordChar(first) || !isWordChar(before);
    const rightOk = !isWordChar(last) || !isWordChar(after);
    return leftOk && rightOk;
  }

  function findAllOccurrences(text, needle) {
    const indices = [];
    if (!needle) return indices;
    let from = 0;
    while (from <= text.length - needle.length) {
      const idx = text.indexOf(needle, from);
      if (idx === -1) break;
      indices.push(idx);
      from = idx + 1;
    }
    return indices;
  }

  function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
  }

  function suggestionKey(item) {
    return `${item.kind || "orthography"}|${item.original}|${item.replacement}`;
  }

  /**
   * Resolve model suggestions to concrete [start, end) ranges in `text`.
   * Disambiguates repeated words using `context` and prefers clean word boundaries.
   */
  function resolveSuggestions(text, rawSuggestions, dismissedSet) {
    if (typeof text !== "string" || !text || !Array.isArray(rawSuggestions)) {
      return [];
    }
    const dismissed = dismissedSet instanceof Set ? dismissedSet : new Set();
    const claimed = [];
    const resolved = [];

    const isClaimed = (start, end) =>
      claimed.some((r) => rangesOverlap(start, end, r.start, r.end));

    for (let i = 0; i < rawSuggestions.length; i++) {
      const item = rawSuggestions[i];
      if (!item || typeof item.original !== "string" || typeof item.replacement !== "string") {
        continue;
      }
      if (!item.original || item.original === item.replacement) continue;
      const key = suggestionKey(item);
      if (dismissed.has(key)) continue;

      let chosenStart = -1;

      // 1. Try disambiguating with exact context snippet first
      if (typeof item.context === "string" && item.context.includes(item.original)) {
        const innerOffset = item.context.indexOf(item.original);
        const ctxHits = findAllOccurrences(text, item.context);
        for (const ctxStart of ctxHits) {
          const candStart = ctxStart + innerOffset;
          const candEnd = candStart + item.original.length;
          if (!isClaimed(candStart, candEnd)) {
            chosenStart = candStart;
            break;
          }
        }
      }

      // 2. Fall back to direct occurrences of `original`, preferring clean word boundaries
      if (chosenStart === -1) {
        const hits = findAllOccurrences(text, item.original);
        const unclaimed = hits.filter((s) => !isClaimed(s, s + item.original.length));
        const boundaryHits = unclaimed.filter((s) =>
          hasCleanBoundaries(text, s, s + item.original.length)
        );
        if (boundaryHits.length > 0) {
          chosenStart = boundaryHits[0];
        } else if (unclaimed.length > 0) {
          chosenStart = unclaimed[0];
        } else if (hits.length > 0) {
          // Allow overlap detection pass below to decide priority (orthography > wording)
          const boundaryAny = hits.filter((s) =>
            hasCleanBoundaries(text, s, s + item.original.length)
          );
          chosenStart = boundaryAny.length > 0 ? boundaryAny[0] : hits[0];
        }
      }

      if (chosenStart === -1) continue;

      const start = chosenStart;
      const end = chosenStart + item.original.length;
      claimed.push({ start, end });
      resolved.push({
        id: `${start}:${end}:${key}`,
        key,
        start,
        end,
        original: item.original,
        replacement: item.replacement,
        kind: item.kind === "wording" ? "wording" : "orthography",
        reason: item.reason || "",
        context: item.context || ""
      });
    }

    // Sort by start ascending, preferring orthography on identical start
    resolved.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      if (a.kind !== b.kind) return a.kind === "orthography" ? -1 : 1;
      return (a.end - a.start) - (b.end - b.start);
    });

    // Deduplicate overlapping spans (prefer orthography over wording)
    const deduped = [];
    for (const sug of resolved) {
      const overlapIdx = deduped.findIndex((existing) =>
        rangesOverlap(existing.start, existing.end, sug.start, sug.end)
      );
      if (overlapIdx === -1) {
        deduped.push(sug);
      } else if (deduped[overlapIdx].kind === "wording" && sug.kind === "orthography") {
        deduped[overlapIdx] = sug;
      }
    }

    return deduped;
  }

  function applySuggestionToString(text, suggestion) {
    if (typeof text !== "string" || !suggestion) return null;
    let { start, end } = suggestion;
    if (text.slice(start, end) !== suggestion.original) {
      const reResolved = resolveSuggestions(text, [suggestion]);
      if (reResolved.length === 0) return null;
      start = reResolved[0].start;
      end = reResolved[0].end;
    }
    const nextText = text.slice(0, start) + suggestion.replacement + text.slice(end);
    return {
      text: nextText,
      start,
      end,
      delta: suggestion.replacement.length - (end - start)
    };
  }

  function applyBatchToString(text, suggestions) {
    if (typeof text !== "string" || !Array.isArray(suggestions) || suggestions.length === 0) {
      return { text, appliedCount: 0 };
    }
    // Re-resolve cleanly against current text to ensure zero stale overlaps
    const resolved = resolveSuggestions(text, suggestions);
    if (resolved.length === 0) return { text, appliedCount: 0 };

    // Apply from end to start so earlier offsets remain untouched
    let current = text;
    let appliedCount = 0;
    const descending = [...resolved].sort((a, b) => b.start - a.start);
    for (const sug of descending) {
      if (current.slice(sug.start, sug.end) !== sug.original) continue;
      current = current.slice(0, sug.start) + sug.replacement + current.slice(sug.end);
      appliedCount++;
    }
    return { text: current, appliedCount };
  }

  /**
   * Heuristic to skip auto-checking trivial or non-prose inputs (URLs, paths, pure numbers).
   * When `options.isSelection` is true, allows shorter highlighted phrases/words (>= 4 chars).
   */
  function shouldAutoCheckText(text, options = {}) {
    if (typeof text !== "string") return false;
    const trimmed = text.trim();
    const isSelection = Boolean(options && options.isSelection);
    if (trimmed.length < (isSelection ? 4 : 12)) return false;
    // Must contain word-like tokens with letters
    const words = trimmed.match(/[\p{L}]{2,}/gu);
    if (!words || words.length < (isSelection ? 1 : 2)) return false;
    // Skip pure URLs
    if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
    // Skip obvious JSON blobs
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        JSON.parse(trimmed);
        return false;
      } catch {
        // Not valid JSON, continue
      }
    }
    return true;
  }

  function clipRectToBox(rect, box) {
    if (!rect || !box) return null;
    const left = Math.max(rect.left, box.left);
    const top = Math.max(rect.top, box.top);
    const right = Math.min(rect.left + rect.width, box.right);
    const bottom = Math.min(rect.top + rect.height, box.bottom);
    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1) return null;
    return { left, top, width, height, right, bottom };
  }

  function findHitHighlight(highlights, x, y, padY = 4) {
    if (!Array.isArray(highlights)) return null;
    for (let i = 0; i < highlights.length; i++) {
      const h = highlights[i];
      if (!h || !Array.isArray(h.rects)) continue;
      for (const r of h.rects) {
        if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y <= r.bottom + padY) {
          return { suggestion: h.suggestion, rect: r };
        }
      }
    }
    return null;
  }

  function buildMirrorSegments(text, suggestions) {
    if (typeof text !== "string") return [];
    if (!Array.isArray(suggestions) || suggestions.length === 0) {
      return text ? [{ text, suggestionIndex: -1 }] : [];
    }
    const ordered = suggestions
      .map((s, idx) => ({ start: s.start, end: s.end, idx }))
      .filter((s) => s.start >= 0 && s.end > s.start && s.end <= text.length)
      .sort((a, b) => a.start - b.start);

    const out = [];
    let cursor = 0;
    for (const span of ordered) {
      if (span.start < cursor) continue;
      if (span.start > cursor) {
        out.push({ text: text.slice(cursor, span.start), suggestionIndex: -1 });
      }
      out.push({ text: text.slice(span.start, span.end), suggestionIndex: span.idx });
      cursor = span.end;
    }
    if (cursor < text.length) {
      out.push({ text: text.slice(cursor), suggestionIndex: -1 });
    }
    return out;
  }

  function looksLikeLatex(text) {
    if (typeof text !== "string" || !text) return false;
    return /\\(?:documentclass|usepackage|begin|end|section|subsection|subsubsection|chapter|paragraph|cite|citep|citet|ref|eqref|label|textbf|textit|emph|caption|footnote|item)\b/.test(
      text
    );
  }

  /**
   * Choose the text slice to send to Gemini:
   * - If user highlighted a selection (>= 4 chars), check that exact selection
   *   and include up to `contextChars` of surrounding context before/after it.
   * - If full text fits within maxLength, check the entire text.
   * - Otherwise, take a maxLength window centered around the cursor (snapped to line breaks).
   */
  function extractCheckWindow(text, options = {}) {
    if (typeof text !== "string") {
      return { text: "", offset: 0, end: 0, mode: "full", truncated: false, contextBefore: "", contextAfter: "" };
    }
    const maxLength = Number(options.maxLength) || 12000;
    const contextChars = typeof options.contextChars === "number" ? Math.max(0, options.contextChars) : 600;
    const selStart = typeof options.selectionStart === "number" ? options.selectionStart : -1;
    const selEnd = typeof options.selectionEnd === "number" ? options.selectionEnd : -1;

    if (selStart >= 0 && selEnd > selStart && selEnd - selStart >= 4) {
      const end = Math.min(text.length, selEnd, selStart + maxLength);
      let ctxBeforeStart = Math.max(0, selStart - contextChars);
      if (ctxBeforeStart > 0) {
        const snapNl = text.indexOf("\n", ctxBeforeStart);
        if (snapNl !== -1 && snapNl < selStart && snapNl - ctxBeforeStart < 120) {
          ctxBeforeStart = snapNl + 1;
        } else {
          const snapWs = text.indexOf(" ", ctxBeforeStart);
          if (snapWs !== -1 && snapWs < selStart && snapWs - ctxBeforeStart < 40) {
            ctxBeforeStart = snapWs + 1;
          }
        }
      }
      let ctxAfterEnd = Math.min(text.length, end + contextChars);
      if (ctxAfterEnd < text.length) {
        const snapNl = text.lastIndexOf("\n", ctxAfterEnd);
        if (snapNl > end && ctxAfterEnd - snapNl < 120) {
          ctxAfterEnd = snapNl;
        } else {
          const snapWs = text.lastIndexOf(" ", ctxAfterEnd);
          if (snapWs > end && ctxAfterEnd - snapWs < 40) {
            ctxAfterEnd = snapWs;
          }
        }
      }
      return {
        text: text.slice(selStart, end),
        offset: selStart,
        end,
        mode: "selection",
        truncated: selEnd - selStart > maxLength,
        contextBefore: text.slice(ctxBeforeStart, selStart),
        contextAfter: text.slice(end, ctxAfterEnd)
      };
    }

    if (text.length <= maxLength) {
      return { text, offset: 0, end: text.length, mode: "full", truncated: false, contextBefore: "", contextAfter: "" };
    }

    const caret = selStart >= 0 ? Math.min(text.length, selStart) : 0;
    let start = Math.max(0, Math.min(text.length - maxLength, Math.floor(caret - maxLength / 2)));
    let end = Math.min(text.length, start + maxLength);

    if (start > 0) {
      const nl = text.indexOf("\n", start);
      if (nl !== -1 && nl - start < 240 && nl + 1 < end) {
        start = nl + 1;
      }
    }
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      if (nl > start && end - nl < 240) {
        end = nl;
      }
    }

    return {
      text: text.slice(start, end),
      offset: start,
      end,
      mode: "window",
      truncated: true,
      contextBefore: "",
      contextAfter: ""
    };
  }

  function resolveSuggestionsInWindow(fullText, windowInfo, rawSuggestions, dismissedSet) {
    if (!windowInfo || windowInfo.offset === 0 && windowInfo.mode === "full") {
      return resolveSuggestions(fullText, rawSuggestions, dismissedSet);
    }
    const offset = windowInfo.offset || 0;
    const slice = windowInfo.text || "";
    const local = resolveSuggestions(slice, rawSuggestions, dismissedSet);
    return local
      .map((s) => ({
        ...s,
        start: s.start + offset,
        end: s.end + offset,
        id: `${s.start + offset}:${s.end + offset}:${s.key}`
      }))
      .filter((s) => fullText.slice(s.start, s.end) === s.original);
  }

  const exported = {
    suggestionKey,
    resolveSuggestions,
    resolveSuggestionsInWindow,
    applySuggestionToString,
    applyBatchToString,
    shouldAutoCheckText,
    clipRectToBox,
    findHitHighlight,
    buildMirrorSegments,
    looksLikeLatex,
    extractCheckWindow
  };

  root.OrthoLiteMatcher = exported;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
