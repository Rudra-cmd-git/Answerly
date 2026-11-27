# Answerly — screen answer engine

A local web app that watches a screen you share (or a screenshot you drop in), spots a multiple-choice
question the moment it appears, solves it with a vision model, pings you with a notification, and hands
you the answer in a floating always-on-top window.

No server, no account, no database. Your API key lives in your browser's localStorage and only ever goes
to the provider you picked.

## Run it

Double-click **`start.cmd`**. It starts the server, waits until the port really answers, then opens the browser;
if a server is already running on 8123 it just opens the page. If Python is missing it falls back to Node.

Or run it by hand:

```
python -m http.server 8123 --bind 127.0.0.1
```

then open <http://127.0.0.1:8123/> in **Chrome or Edge** (a local server is needed because browsers only
allow screen capture on a secure origin; `localhost` counts as secure). **Do not open `index.html` by double-clicking
it** — on `file://` the browser blocks screen capture and the page will tell you so.

## Use it

1. **Add a free API key** — the setup card opens Settings for you. As soon as the key is pasted, Answerly lists **every model that key can use**, with an `images` badge on the ones that can read a screen and a `free` badge on the zero-cost ones. The picker opens focused on a **search box** (count on the right, e.g. `5/37`) — type to filter by name or family, use `↑`/`↓` to move and `Enter` to take a model, `Esc` to close. Click one, or type any id you like.
   - **Google Gemini** — free key at <https://aistudio.google.com/apikey>, model `gemini-2.5-flash`. Recommended.
   - **OpenRouter** — free key at <https://openrouter.ai/keys>. Free vision models that work with this app:

     | model | why |
     | --- | --- |
     | `nvidia/nemotron-3.5-super-vl:free` | built for images, 1M context (default) |
     | `google/gemma-4-31b-it:free` | strongest general free vision model |
     | `google/gemma-4-26b-a4b-it:free` | MoE, faster than the 31B |
     | `inclusionai/ling-3.2-flash:free` | 1M context, fast |
     | `particle-ai/particle-1:free` | 1M context |
     | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | small, quick, reasons first |

     These appear in the drawer as one-click chips under the model field (the list is built from the
     provider's own `:free` + image-input metadata, so it stays correct as OpenRouter changes models).
     Free models are rate-limited per minute and per day; raise the scan interval if you hit limits.
   - **Groq** — free key at <https://console.groq.com/keys>, `llama-4-scout` is fast.
   - OpenAI / Anthropic / any OpenAI-compatible endpoint (Ollama, LM Studio, vLLM) also work.
2. Press **Test key** in Settings — it solves a tiny built-in question sheet, so you know the whole chain
   (key → model → JSON → answer) works before you rely on it.
3. **Start watching** → pick the window, tab or whole screen that shows the quiz.
4. Click **Overlay** to float the answer over every other app, then go back to your quiz window.

### The camera button in the corner

A round camera button floats in the bottom-right corner of the desktop screens. Click it for three ways to solve a
single picture — each one answers straight away and pings you with a notification:

- **Capture my screen** — grabs one frame of the screen right now (no continuous sharing).
- **Photo or file** — camera on a phone, file picker on a desktop.
- **Paste from clipboard** — or just press **Ctrl+V** anywhere on the page.

### On a phone

Browsers cannot share the screen on phones, so Answerly becomes a **photo scanner**: open <http://127.0.0.1:8123/>
on the phone (same Wi-Fi, use your PC's LAN IP and add `--bind 0.0.0.0` to the server command), then snap the
question with **Scan a question** — it is solved immediately and the answer appears in the first card.

What the phone layout does differently:

- **Answer first.** The answer card is moved above the capture card, so the result is on screen without scrolling.
- **No dead preview.** The screen-share preview stays hidden until a share is live or a photo was solved.
- **Big thumb targets.** Scan / Paste are full-width 46px buttons; the bottom bar (**Start · Scan · Photo · Settings**)
  is always reachable and respects the home-bar safe area.
- **Tuning is folded.** Interval, Auto-solve, Sound and the Diagnose/Frame tools live behind one **Tuning & tools**
  row, so the phone screen stays calm.
- **Settings is a full sheet** with 16px inputs (no iOS zoom-on-focus) and a sticky header.

Add the page to your home screen to run it full-screen.

### On a tablet

Tablets get the same single-column, answer-first layout — screen sharing works there, so the preview shows up
as soon as you press **Start watching**.

### Keys

| key | action |
| --- | --- |
| `s` | start / stop watching |
| `c` | copy the current answer |
| `o` | open / close the floating overlay |
| `Ctrl+V` | solve a pasted screenshot |
| `Esc` | close the settings drawer |

## When it does not detect anything

The **activity tape** under the preview shows every scan in plain language — `scan 2000×1125`, `reply: no question
in the frame`, `read 412 chars of screen text`, `answer B · …`, `rate limited — pausing 30s`. If it is quiet,
nothing is being sent; if it fills with "no question", the model is looking but not finding.

Press **Diagnose** for the full report, and **Frame** to save the exact image the model is sent (that is the
file to send me if you want me to look at it).

Press **Diagnose** in the capture panel. It runs four checks and prints a plain-language verdict you can
copy: provider/model, whether the model can read images, a clean test sheet (is the key + prompt working?),
your own last frame (can it find a question in *your* screen?), and a transcription pass (can it read your
text at all?).

| report says | meaning | fix |
| --- | --- | --- |
| `[1] test sheet` fails | key, model or prompt | pick another model from the free picks, press Test key |
| `[1] ok, [2] found=false, [3] has text` | the model reads your screen but won't structure an answer | nothing — **text-first mode turns on by itself** and solves from the transcribed text |
| `[1] ok, [3] NOTHING` | it cannot read your screen | share the **whole screen**, set Frame detail **Ultra**, or drag a box around the question |
| `capture OFF` | nothing is being captured at all | press **Start watching** and pick a screen — no frames means nothing to solve |
| brightness < 12 | frames are black | share the whole screen, not one window |
| tape says `scan area is only 1291x176 px` | your scan region is a thin strip | press **Full screen**, or drag a taller box around the whole question |
| tape says `slow reply: 75s` | the model is too slow | pick a faster model (gemma-4-26b, nemotron-nano-omni, groq scout, gemini flash) |
| tape says `rate limited` | free-tier request cap | nothing to do — it pauses 30s and slows itself down; raise Interval to 5–8s |

Other common cases:

| symptom | fix |
| --- | --- |
| Page loads only if you double-click `index.html`, and then nothing works | That is `file://` — screen capture is blocked there. Run **start.cmd** and use <http://127.0.0.1:8123/>. |
| `start.cmd` flashes and closes, or says the server did not start | Run `python -m http.server 8123 --bind 127.0.0.1` in the folder to see the real error; usually Python is missing or port 8123 is taken by an old window (close it, or the launcher reuses it). |
| On a phone, everything but the photo buttons is missing | By design: phones cannot share a screen, so the preview, Overlay and keyboard hints are hidden. Use **Scan a question** or **Photo** in the bottom bar. |
| "No question was found" | Press **Try Ultra + Eager** in the banner (one click: Ultra detail + eager detection + rescan), or drag a box on the preview around the question only. |
| "No endpoints found that support image input" | Self-healing: Answerly detects a model that cannot read images and **switches to one that can, then retries automatically** (all providers). Saved to your settings. |
| Black frames | Share your **entire screen**, not a single window (protected/GPU windows capture black). |
| Small or blurry text | Settings → **Frame detail → Sharp (2000px)** or **Ultra (2800px)**. |
| Red banner / "API key rejected" | Check the key, the model name, and press **Test key**. |
| Nothing at all happens | Check the status pill and **What I see**; an error is now shown permanently, not as a 3-second toast. |

Detection keeps working on a still screen: a missed frame is retried twice with the eager prompt, then
re-grabbed at up to 3200px so small on-screen text becomes readable, then read as text instead of as a
picture, and any frame is re-scanned at least every 15 seconds, so a question that appears later is never
ignored.

### Text-first mode (for weak free models)

Some free vision models can describe a screen but cannot keep to the JSON contract, so nothing is ever
returned. When that happens Answerly automatically falls back to two steps — **transcribe the screen, then solve
the question from the text** — and once that works it switches itself to *text-first mode* (toggle in
Settings → Alerts) so every following scan uses the path that works.

Diagnostics live in **What I see** (the exact frame plus the model's raw reply) and **Diagnose** (a full
report you can copy).

### Models that cannot read images

Some models (text-only LLMs, embeddings, whisper, `openrouter/free` routers) reject image input with
`No endpoints found that support image input`. Answerly handles this everywhere:

1. **Before a session starts** it checks the model against the provider's own capability metadata (OpenRouter
   publishes it; other providers are matched by name) and silently swaps in one that can see images.
2. **On the fly** any image-unsupported or model-not-found error triggers one automatic switch to this
   provider's best vision model plus a single retry — the answer still arrives.
3. **In the picker** text-only models carry a red `no images` badge, and choosing one warns you immediately.
4. Capabilities are cached for 12 h, so the check costs nothing after the first time.

## How it works

```
screen / photo → canvas frame (≤3200px, small crops upscaled to 1000px)
   → hash dedupe → vision model (strict JSON schema)
   → answer card + floating overlay + desktop notification
```

- `providers.js` — one adapter per provider, plus `listModels()` which asks each provider for the model ids
  the key can actually use (vision-capable first). Gemini uses `responseSchema`; OpenAI-compatible providers
  use `response_format: json_object`; Anthropic gets the same prompt. Every reply is parsed leniently and
  retried once if it is not JSON.
- `app.js` — capture, interval loop, miss-retry with a higher-resolution pass, black-frame detection, answer
  resolving, history, overlay, notifications, settings.
- `sw.js` — service worker, needed for notifications on Android and for "add to home screen".
- `styles.css` — the whole look: one accent, hairlines instead of boxes, plus the phone layout and bottom bar.

## Settings worth knowing

- **Interval** — how often a frame is grabbed. 3s is a good balance; 1–2s feels instant but costs more.
- **Frame detail** — Sharp (2000px) is the default and is what makes small on-screen text readable.
- **Detection** — Strict / Balanced / Eager. Go Eager if nothing is found on a busy screen.
- **Alerts** — desktop notification per new answer, auto-copy to clipboard, sound on/off.
- **Keep awake** — a near-silent tone so Chrome does not throttle the tab's timers in the background.

## Honest limits

- The browser shows a **"sharing your screen"** indicator while it runs, and the tab must stay open. That is
  a hard browser rule — including for the overlay window.
- One question at a time: it reads the single complete question visible in the captured area.
- Confidence is the model's own estimate, not a guarantee. For maths/code the reasoning line is usually
  worth a glance before you commit the letter.
- Best used for practice tests, homework and study. Where a test forbids outside help, using it is on you.
