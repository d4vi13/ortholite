"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Matcher = require("../src/matcher.js");

test("resolves basic orthography and wording suggestions", () => {
  const text = "I use grammarly for doing light orthografy suggestions and better wording.";
  const raw = [
    {
      original: "orthografy",
      replacement: "orthography",
      kind: "orthography",
      reason: "Spelling typo",
      context: "light orthografy suggestions"
    },
    {
      original: "for doing light",
      replacement: "for light",
      kind: "wording",
      reason: "More concise",
      context: "grammarly for doing light orthografy"
    }
  ];

  const resolved = Matcher.resolveSuggestions(text, raw);
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].kind, "wording");
  assert.equal(text.slice(resolved[0].start, resolved[0].end), "for doing light");
  assert.equal(resolved[1].kind, "orthography");
  assert.equal(text.slice(resolved[1].start, resolved[1].end), "orthografy");
});

test("disambiguates repeated words using context", () => {
  const text = "I want teh first book and also teh second book.";
  const raw = [
    {
      original: "teh",
      replacement: "the",
      kind: "orthography",
      reason: "Typo",
      context: "also teh second"
    }
  ];

  const resolved = Matcher.resolveSuggestions(text, raw);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].start, text.indexOf("teh second"));
});

test("prefers word boundaries over substring inside another word", () => {
  const text = "Traveling to tehran to fix teh bug.";
  const raw = [
    {
      original: "teh",
      replacement: "the",
      kind: "orthography",
      reason: "Typo"
    }
  ];

  const resolved = Matcher.resolveSuggestions(text, raw);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].start, text.indexOf("teh bug"));
});

test("prefers orthography over wording when spans overlap", () => {
  const text = "I dont like for it to suggest the actaul content.";
  const raw = [
    {
      original: "the actaul content",
      replacement: "actual content",
      kind: "wording",
      reason: "Tighter phrasing"
    },
    {
      original: "actaul",
      replacement: "actual",
      kind: "orthography",
      reason: "Spelling typo"
    }
  ];

  const resolved = Matcher.resolveSuggestions(text, raw);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].kind, "orthography");
  assert.equal(resolved[0].original, "actaul");
});

test("respects dismissed suggestions", () => {
  const text = "This is kinda cool and very nice.";
  const raw = [
    { original: "kinda", replacement: "kind of", kind: "wording", reason: "More formal" }
  ];
  const dismissed = new Set([Matcher.suggestionKey(raw[0])]);
  const resolved = Matcher.resolveSuggestions(text, raw, dismissed);
  assert.equal(resolved.length, 0);
});

test("applyBatchToString applies multiple fixes cleanly without shifting", () => {
  const text = "i dont want to pay from premium for orthografy.";
  const raw = [
    { original: "dont", replacement: "don't", kind: "orthography", reason: "Missing apostrophe" },
    { original: "orthografy", replacement: "orthography", kind: "orthography", reason: "Spelling" }
  ];
  const { text: updated, appliedCount } = Matcher.applyBatchToString(text, raw);
  assert.equal(appliedCount, 2);
  assert.equal(updated, "i don't want to pay from premium for orthography.");
});

test("shouldAutoCheckText skips trivial inputs, URLs, and JSON", () => {
  assert.equal(Matcher.shouldAutoCheckText("ok"), false);
  assert.equal(Matcher.shouldAutoCheckText("https://example.com/some/long/path"), false);
  assert.equal(Matcher.shouldAutoCheckText('{"hello": "world", "num": 42}'), false);
  assert.equal(Matcher.shouldAutoCheckText("12345 67890 11111"), false);
  assert.equal(Matcher.shouldAutoCheckText("This is a normal sentence with typos."), true);
  assert.equal(Matcher.shouldAutoCheckText("Olá, isso é uma frase em português."), true);
});

test("buildMirrorSegments partitions text cleanly around suggestions", () => {
  const text = "Hello wrold, this is teh test.";
  const sugs = Matcher.resolveSuggestions(text, [
    { original: "wrold", replacement: "world", kind: "orthography", reason: "Typo" },
    { original: "teh", replacement: "the", kind: "orthography", reason: "Typo" }
  ]);
  const segs = Matcher.buildMirrorSegments(text, sugs);
  assert.equal(segs.map((s) => s.text).join(""), text);
  const marked = segs.filter((s) => s.suggestionIndex !== -1);
  assert.equal(marked.length, 2);
  assert.equal(marked[0].text, "wrold");
  assert.equal(marked[1].text, "teh");
});

test("clipRectToBox clips partially visible rects and drops off-screen rects", () => {
  const box = { left: 100, top: 50, right: 300, bottom: 150 };
  const clipped = Matcher.clipRectToBox({ left: 80, top: 60, width: 60, height: 20 }, box);
  assert.deepEqual(clipped, { left: 100, top: 60, width: 40, height: 20, right: 140, bottom: 80 });
  assert.equal(Matcher.clipRectToBox({ left: 10, top: 60, width: 50, height: 20 }, box), null);
});

test("findHitHighlight detects pointer over underlined word", () => {
  const sug = { id: "1", original: "teh", replacement: "the", kind: "orthography" };
  const highlights = [
    {
      suggestion: sug,
      rects: [{ left: 50, top: 100, width: 30, height: 16, right: 80, bottom: 116 }]
    }
  ];
  assert.equal(Matcher.findHitHighlight(highlights, 60, 118)?.suggestion.id, "1");
  assert.equal(Matcher.findHitHighlight(highlights, 200, 118), null);
});

test("looksLikeLatex detects LaTeX documents without false positives on plain prose", () => {
  assert.equal(Matcher.looksLikeLatex("\\section{Intro}\nThis is a paper with \\cite{foo}."), true);
  assert.equal(Matcher.looksLikeLatex("Just a regular English sentence with a backslash \\."), false);
});

test("extractCheckWindow checks selection when highlighted, or centers around cursor for long docs", () => {
  const doc = "Header line\n" + "a".repeat(500) + "\nTarget teh typo here.\n" + "b".repeat(500);
  const selStart = doc.indexOf("Target");
  const selEnd = selStart + "Target teh typo here.".length;

  const selWin = Matcher.extractCheckWindow(doc, {
    selectionStart: selStart,
    selectionEnd: selEnd,
    maxLength: 200
  });
  assert.equal(selWin.mode, "selection");
  assert.equal(selWin.text, "Target teh typo here.");
  assert.equal(selWin.offset, selStart);

  const cursorWin = Matcher.extractCheckWindow(doc, {
    selectionStart: selStart + 5,
    selectionEnd: selStart + 5,
    maxLength: 200
  });
  assert.equal(cursorWin.mode, "window");
  assert.equal(cursorWin.truncated, true);
  assert.ok(cursorWin.text.includes("Target teh typo here."));

  const resolved = Matcher.resolveSuggestionsInWindow(doc, cursorWin, [
    { original: "teh", replacement: "the", kind: "orthography", reason: "Typo" }
  ]);
  assert.equal(resolved.length, 1);
  assert.equal(doc.slice(resolved[0].start, resolved[0].end), "teh");
});

test("extractCheckWindow includes surrounding context for selections and strictly scopes resolved edits", () => {
  const doc =
    "Introductory paragraph with teh earlier typo.\n" +
    "The highlighted sentence has teh target typo right here.\n" +
    "Concluding paragraph with teh trailing typo.";
  const selStart = doc.indexOf("The highlighted");
  const selEnd = selStart + "The highlighted sentence has teh target typo right here.".length;

  const selWin = Matcher.extractCheckWindow(doc, {
    selectionStart: selStart,
    selectionEnd: selEnd,
    maxLength: 500,
    contextChars: 200
  });

  assert.equal(selWin.mode, "selection");
  assert.equal(selWin.text, "The highlighted sentence has teh target typo right here.");
  assert.equal(selWin.offset, selStart);
  assert.equal(selWin.end, selEnd);
  assert.ok(selWin.contextBefore.includes("Introductory paragraph"));
  assert.ok(selWin.contextAfter.includes("Concluding paragraph"));

  // Even if the model returns a suggestion for surrounding context, only in-selection edits resolve
  const resolved = Matcher.resolveSuggestionsInWindow(doc, selWin, [
    { original: "teh", replacement: "the", kind: "orthography", reason: "Typo", context: "has teh target" },
    { original: "earlier", replacement: "previous", kind: "wording", reason: "Wording", context: "teh earlier typo" },
    { original: "trailing", replacement: "final", kind: "wording", reason: "Wording", context: "teh trailing typo" }
  ]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].start, doc.indexOf("teh target"));
  assert.ok(resolved[0].start >= selStart && resolved[0].end <= selEnd);
});

test("shouldAutoCheckText allows short highlighted selections while still skipping URLs and numbers", () => {
  assert.equal(Matcher.shouldAutoCheckText("orthografy"), false);
  assert.equal(Matcher.shouldAutoCheckText("orthografy", { isSelection: true }), true);
  assert.equal(Matcher.shouldAutoCheckText("hi!", { isSelection: true }), false);
  assert.equal(Matcher.shouldAutoCheckText("https://example.com", { isSelection: true }), false);
  assert.equal(Matcher.shouldAutoCheckText("123456", { isSelection: true }), false);
});
