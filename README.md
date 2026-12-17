# OrthoLite

A lightweight, privacy-first **Firefox Manifest V3** extension for **orthography** (spelling, accents, grammar, punctuation) and customizable **light wording polish**, powered directly by your own **Google Gemini API key** — strictly designed to **never invent, expand, or rewrite your actual content**.

## Features

- **Inline underlines & hover fix cards**: Misspelled or awkward spans are underlined directly inside text fields (coral for orthography, sky blue for wording) via a non-intrusive Shadow DOM overlay. Hover or click any underlined word for a one-click replacement card.
- **Orthography vs. Wording separation**: Fix all orthography mistakes in one click without touching wording suggestions.
- **Customizable wording aggressiveness & instructions**:
  - 4-level slider (**Off / Light / Balanced / Proactive**) controlling how actively wording improvements are suggested.
  - Optional **Custom instructions** box (e.g., tone, conciseness, non-native idiom polish) while preserving the strict no-content-generation rule.
- **Subtle auto-check + on-demand triggers**:
  - Auto-checks silently after you pause typing (configurable delay, default `1.5s`).
  - Trigger manually anytime via `Alt+G`, `Alt+Shift+G`, clicking the corner badge, or right-click → **Check with OrthoLite**.
  - Highlight any text and press `Alt+G` to check just that selection.
- **Works across the web + Overleaf (LaTeX)**:
  - Supports `<textarea>`, wide text `<input>`, and `contenteditable` editors (Gmail, Reddit, Slack, GitHub, etc.) while preserving `Ctrl+Z` undo.
  - First-class **Overleaf** (CodeMirror 6) support with **LaTeX-aware** proofreading that checks only human-readable prose and leaves commands, math, `\cite{}`/`\ref{}`, preamble, and `%` comments untouched.
- **Zero middleman**: Your API key stays in `browser.storage.local` and requests go directly to `generativelanguage.googleapis.com`.

## 1. Get a Gemini API Key

1. Sign into [Google AI Studio API Keys](https://aistudio.google.com/apikey).
2. Create an API key (works with either the free tier on Flash-Lite/Flash models or a billed/Google AI Pro credit-linked project).

## 2. Build & Install in Firefox

### Package the `.xpi`
```bash
mkdir -p dist
zip -r dist/ortholite.xpi manifest.json icons/ src/
```

### Option A: Temporary add-on (any Firefox)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `manifest.json`.

### Option B: Permanent install (Firefox ESR / Developer Edition / Nightly)
1. Open `about:config` and set `xpinstall.signatures.required` to `false`.
2. Open `about:addons` → gear icon (⚙) → **Install Add-on From File…**.
3. Select `dist/ortholite.xpi`.

### Configure
Click the **OrthoLite** toolbar icon, paste your Gemini API key, click **Test key & load models**, and click **Save**.

## Tests

```bash
node --test tests/matcher.test.js
```

## License

MIT
