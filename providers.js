/* ─────────────────────────────────────────────
   providers.js — one small adapter per AI provider
   Every call takes a base64 JPEG + prompt and returns
   { result: cleaned answer object, raw: the model's raw text }
   ───────────────────────────────────────────── */

const ANSWER_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    question: { type: "string" },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: { k: { type: "string" }, t: { type: "string" } },
        required: ["k", "t"],
      },
    },
    answer: { type: "string" },
    answer_text: { type: "string" },
    explain: { type: "string" },
    confidence: { type: "integer" },
  },
  required: ["found", "question", "answer", "confidence"],
};

const RULES = `
OUTPUT — JSON only, no markdown, no commentary:
{"found":true|false,"question":"question stem verbatim","options":[{"k":"A","t":"option text"}],"answer":"B","answer_text":"text of that option","explain":"1-2 short sentences","confidence":0-100}

SOLVING
- Work it out yourself (maths, code, dates, grammar, logic) then choose the option. Do not pick by position.
- "answer" is one option label exactly as printed (A, B, C, D, E...).
- confidence = your honest probability (0-100) that the option is right.
- If the screen already marks a choice as selected, treat it as a hint and still verify it.`;

const DETECT = {
  strict: `DETECT
Only report a question when the stem AND at least three of its options are readable. Otherwise reply {"found":false,...}.`,
  balanced: `DETECT
Report the question when its stem and at least two options are readable, even if one option is cut off or partly hidden behind an overlay. Its options must belong to that stem.`,
  eager: `DETECT
Be eager. If you can read a question stem and ANY options for it, report it and answer from the options you can read. If the options are cut off, still set found:true with the options visible and give your best judged answer. Only reply {"found":false,...} when there is no question text on screen at all.`,
};

function buildPrompt(sensitivity, retry) {
  const det = DETECT[sensitivity] || DETECT.balanced;
  return `You are an elite exam solver reading ONE screenshot of a user's screen.

STEP 1 — FIND the multiple-choice question that is the focus of the screen: a question stem plus its labelled options (A/B/C/D or checkboxes or radio buttons). Ignore browser chrome, menus, timers, adverts, already-answered questions above it, and stray text.
${det}
STEP 2 — SOLVE it and reply with JSON.
${RULES}
${retry ? "YOUR PREVIOUS REPLY WAS NOT VALID JSON. Reply with the JSON object and nothing else." : ""}`;
}

/* ── helpers ── */
function extractJSON(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) {
    const slice = t.slice(a, b + 1);
    try { return JSON.parse(slice); } catch {}
    // repair trailing commas
    try { return JSON.parse(slice.replace(/,\s*([}\]])/g, "$1")); } catch {}
  }
  return null;
}

function cleanResult(o) {
  if (!o || typeof o !== "object") return { found: false };

  // options: array of {k,t} | array of strings | object map {A:"text"}
  let raw = o.options || o.choices || o.answers || o.answer_options || [];
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map((x, i) =>
      typeof x === "string"
        ? { k: String.fromCharCode(65 + i), t: x }
        : { k: String(x.k || x.key || x.label || x.letter || String.fromCharCode(65 + i)).trim(), t: String(x.t || x.text || x.value || x.option || "").trim() }
    );
  } else if (raw && typeof raw === "object") {
    list = Object.entries(raw).map(([k, v]) => ({ k: String(k).trim(), t: String(v).trim() }));
  }
  list = list.filter((x) => x.t);

  const pick = (...keys) => {
    for (const k of keys) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const answer = pick("answer", "correct", "correct_answer", "correctAnswer", "answer_key", "answerKey", "choice", "selected", "selected_option", "right_answer");
  const question = pick("question", "question_text", "q", "stem", "prompt");

  // models that never set `found` but clearly answered are still right
  const foundFlag = typeof o.found === "boolean" ? o.found : Boolean(question && answer);

  return {
    found: foundFlag,
    question,
    options: list,
    answer: answer.toUpperCase().slice(0, 24),
    answer_text: pick("answer_text", "answerText", "correct_text", "answer_value"),
    explain: pick("explain", "explanation", "reasoning", "reason", "why", "justification"),
    confidence: Math.max(0, Math.min(100, Math.round(Number(o.confidence ?? o.certainty ?? o.probability ?? (foundFlag ? 85 : 0)) || 0))),
  };
}

/* ── prompts for the text-only paths ── */
const TRANSCRIBE_PROMPT = `Transcribe every piece of text you can read in this screenshot, top to bottom, exactly as written.
- Keep on-screen layout order and keep option labels (A, B, C, D...) with their text.
- If a multiple-choice question is visible, include its stem and all of its options.
- Ignore browser chrome, menus, clocks and adverts.
- Output plain text only. No commentary, no markdown.`;

function textSolvePrompt(transcript) {
  return `A screenshot was transcribed to text:
---
${transcript.slice(0, 6000)}
---
Find the multiple-choice question in it and solve it.
${RULES}`;
}

/* ── Google Gemini ── */
async function callGemini({ model, key, image, mime, prompt }) {
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) +
    ":generateContent";
  const gen = {
    temperature: 0.1,
    maxOutputTokens: 2048,
  };
  if (/flash-lite|2\.0-flash/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 };
  const parts = [{ text: prompt }];
  if (image) {
    gen.responseMimeType = "application/json";
    gen.responseSchema = ANSWER_SCHEMA;
    parts.push({ inline_data: { mime_type: mime, data: image } });
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: gen }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  const bits = data?.candidates?.[0]?.content?.parts || [];
  const txt = bits.map((p) => p.text || "").join("");
  return { raw: txt || JSON.stringify(data?.candidates?.[0]?.finishReason || "") };
}

/* ── OpenAI-compatible (OpenAI, OpenRouter, Groq, custom) ── */
async function callOpenAICompatible({ endpoint, key, model, image, mime, prompt, extraHeaders, jsonMode }) {
  const content = [{ type: "text", text: prompt }];
  if (image) content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${image}` } });
  const body = {
    model,
    temperature: 0.1,
    max_tokens: 1600,
    messages: [{ role: "user", content }],
  };
  if (jsonMode) body.response_format = { type: "json_object" };
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
      ...(extraHeaders || {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
  if (data?.error) throw new Error(data.error.message || "provider error");
  const c = data?.choices?.[0]?.message?.content;
  return { raw: typeof c === "string" ? c : JSON.stringify(c || "") };
}

/* ── Anthropic ── */
async function callAnthropic({ key, model, image, mime, prompt }) {
  const content = [];
  if (image) content.push({ type: "image", source: { type: "base64", media_type: mime, data: image } });
  content.push({ type: "text", text: prompt });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1600,
      temperature: 0.1,
      messages: [{ role: "user", content }],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Anthropic HTTP ${res.status}`);
  const txt = (data?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return { raw: txt };
}

/* ── registry ── */
const PROVIDERS = {
  gemini: {
    label: "Google Gemini",
    defaultModel: "gemini-2.5-flash",
    hint: "Free key at aistudio.google.com/apikey → Create API key. Free tier includes 2.5 Flash.",
    hintModel: "gemini-2.5-flash (best) · gemini-2.5-flash-lite (cheapest)",
    needsKey: true,
    picks: [
      { id: "gemini-2.5-flash", note: "free tier, fast and accurate" },
      { id: "gemini-2.5-flash-lite", note: "free tier, most requests per minute" },
    ],
    run: (o) => callGemini(o),
  },
  openrouter: {
    label: "OpenRouter",
    defaultModel: "nvidia/nemotron-3.5-super-vl:free",
    hint: "Free key at openrouter.ai/keys. Every model below marked free costs nothing.",
    hintModel: "Free picks are listed under the field — :free = zero cost, 'images' = can read a screen.",
    needsKey: true,
    picks: [
      { id: "nvidia/nemotron-3.5-super-vl:free", note: "1M context, built for images — best free pick" },
      { id: "google/gemma-4-31b-it:free", note: "262k context, strong general vision" },
      { id: "google/gemma-4-26b-a4b-it:free", note: "MoE, faster than the 31B" },
      { id: "inclusionai/ling-3.2-flash:free", note: "1M context, fast" },
      { id: "particle-ai/particle-1:free", note: "1M context" },
      { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", note: "small + quick, reasons before answering" },
    ],
    run: (o) =>
      callOpenAICompatible({
        ...o,
        endpoint: "https://openrouter.ai/api/v1/chat/completions",
        extraHeaders: { "HTTP-Referer": location.origin, "X-Title": "Answerly screen solver" },
      }),
  },
  groq: {
    label: "Groq",
    defaultModel: "meta-llama/llama-4-scout-17b-16e-instruct",
    hint: "Free key at console.groq.com/keys. Very fast, generous free tier.",
    hintModel: "meta-llama/llama-4-scout-17b-16e-instruct",
    needsKey: true,
    picks: [{ id: "meta-llama/llama-4-scout-17b-16e-instruct", note: "free tier, sees images" }],
    run: (o) => callOpenAICompatible({ ...o, endpoint: "https://api.groq.com/openai/v1/chat/completions", jsonMode: true }),
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    hint: "Key at platform.openai.com/api-keys. Paid, but 4o-mini is cheap.",
    hintModel: "gpt-4o-mini · gpt-4.1-mini",
    needsKey: true,
    picks: [
      { id: "gpt-4o-mini", note: "cheapest vision model" },
      { id: "gpt-4.1-mini", note: "stronger, still cheap" },
    ],
    run: (o) => callOpenAICompatible({ ...o, endpoint: "https://api.openai.com/v1/chat/completions", jsonMode: true }),
  },
  anthropic: {
    label: "Anthropic",
    defaultModel: "claude-sonnet-4-20250514",
    hint: "Key at console.anthropic.com. Paid.",
    hintModel: "claude-sonnet-4-20250514 · claude-haiku-3-5",
    needsKey: true,
    picks: [
      { id: "claude-haiku-3-5", note: "cheapest, still reads images" },
      { id: "claude-sonnet-4-20250514", note: "most accurate" },
    ],
    run: (o) => callAnthropic(o),
  },
  custom: {
    label: "Custom",
    defaultModel: "",
    hint: "Any OpenAI-compatible vision endpoint (Ollama, LM Studio, vLLM, a proxy...).",
    hintModel: "Model id your endpoint expects",
    needsKey: false,
    picks: [],
    run: (o) => callOpenAICompatible({ ...o, endpoint: (o.base || "").replace(/\/+$/, "") + "/chat/completions" }),
  },
};

/* ── model lists ── */
const VISION_HINT = /vision|scout|maverick|llava|qwen2\.5-vl|vl-|gemini|gpt-4o|gpt-4\.1|claude|pixtral|internvl|minicpm|moondream|glm-4\.?[1-9]?v/i;

async function geminiModels({ key }) {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
    headers: { "x-goog-api-key": key },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return (data?.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => {
      const id = String(m.name || "").replace(/^models\//, "");
      const dead = /embed|aqa|imagen|veo|tts|audio|live|learnlm|gemma-3n/i.test(id);
      return { id, label: m.displayName || id, vision: !dead && /gemini|gemma/i.test(id) };
    })
    .filter((m) => m.id && !/embed|aqa|imagen|veo|tts|audio|live|learnlm/i.test(m.id));
}

async function openAIModels({ key, base }) {
  const root = (base || "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await fetch(root + "/models", { headers: { Authorization: "Bearer " + key } });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return (data?.data || [])
    .map((m) => ({ id: m.id, label: m.id, vision: /gpt-4o|gpt-4\.1|gpt-5|o3|o4|chatgpt-4o/.test(m.id) && !/audio|realtime|tts|whisper|dall|embed|moderation|image-1/.test(m.id) }))
    .filter((m) => m.id && !/embedding|whisper|tts|dall-e|moderation|davinci|babbage/.test(m.id));
}

async function openrouterModels() {
  const res = await fetch("https://openrouter.ai/api/v1/models");
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return (data?.data || []).map((m) => {
    const mods = (m.architecture && m.architecture.input_modalities) || [];
    const outMod = String((m.architecture && m.architecture.modality) || "").split("->")[1] || "";
    const free = String(m.pricing?.prompt ?? "1") === "0" || /:free$/.test(m.id);
    // must accept an image AND answer with text (skips music / image generators)
    return { id: m.id, label: m.name || m.id, vision: mods.includes("image") && outMod.trim() === "text", free };
  });
}

async function groqModels({ key }) {
  const res = await fetch("https://api.groq.com/openai/v1/models", {
    headers: { Authorization: "Bearer " + key },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return (data?.data || [])
    .map((m) => ({ id: m.id, label: m.id, vision: VISION_HINT.test(m.id) }))
    .filter((m) => !/whisper|tts|guard|embed/.test(m.id));
}

async function anthropicModels({ key }) {
  const res = await fetch("https://api.anthropic.com/v1/models?limit=100", {
    headers: {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return (data?.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id, vision: true }));
}

async function customModels({ key, base }) {
  const root = (base || "").replace(/\/+$/, "");
  if (!root) throw new Error("Add a base URL first");
  const res = await fetch(root + "/models", { headers: key ? { Authorization: "Bearer " + key } : {} });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  const rows = data?.data || data?.models || [];
  return rows.map((m) => ({ id: m.id || m.name, label: m.id || m.name, vision: VISION_HINT.test(m.id || m.name || "") }));
}

const MODEL_LISTS = {
  gemini: geminiModels,
  openrouter: openrouterModels,
  groq: groqModels,
  openai: openAIModels,
  anthropic: anthropicModels,
  custom: customModels,
};

/** Fetch every model id the key can use, vision-capable ones first. */
async function listModels({ provider, key, base }) {
  const fn = MODEL_LISTS[provider];
  if (!fn) throw new Error("Unknown provider");
  const items = (await fn({ key, base })).filter((m) => m && m.id);
  const seen = new Set();
  const out = items.filter((m) => (seen.has(m.id) ? false : seen.add(m.id)));
  const rank = (m) => (m.vision ? 2 : 0) + (m.free ? 1 : 0);
  out.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
  return out;
}

const REQUEST_TIMEOUT = 60000;

/** A hung provider must never freeze the app for a minute+. */
function withTimeout(promise, ms, model) {
  return Promise.race([
    promise,
    new Promise((_, rej) =>
      setTimeout(
        () => rej(new Error("timed out after " + Math.round(ms / 1000) + "s — " + model + " is too slow, pick a smaller model")),
        ms
      )
    ),
  ]);
}

/**
 * Solve one frame.
 * @returns {{result: object, raw: string}}
 */
async function solveFrame({ provider, model, key, base, image, mime, sensitivity }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error("Unknown provider");
  if (!key && p.needsKey) throw new Error("Missing API key");
  if (provider === "custom" && !base) throw new Error("Missing base URL");

  let lastRaw = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = buildPrompt(sensitivity, attempt === 1);
    const { raw } = await withTimeout(p.run({ model, key, base, image, mime, prompt }), REQUEST_TIMEOUT, model);
    lastRaw = raw || "";
    const parsed = extractJSON(lastRaw);
    if (parsed) return { result: cleanResult(parsed), raw: lastRaw };
    if (!lastRaw.trim()) throw new Error("Model returned an empty reply");
  }
  return { result: { found: false, _badJson: true }, raw: lastRaw };
}

/** Raw model reply with an optional image — used for transcription. */
async function askRaw({ provider, model, key, base, prompt, image, mime }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error("Unknown provider");
  if (!key && p.needsKey) throw new Error("Missing API key");
  const { raw } = await withTimeout(p.run({ model, key, base, image, mime, prompt }), REQUEST_TIMEOUT, model);
  return raw || "";
}

/** OCR: read the words on the screen. */
async function transcribeFrame({ provider, model, key, base, image, mime }) {
  const raw = await askRaw({ provider, model, key, base, image, mime, prompt: TRANSCRIBE_PROMPT });
  return (raw || "").trim();
}

/** Solve from transcript text only — works even when the model is blind. */
async function solveText({ provider, model, key, base, transcript }) {
  let lastRaw = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt =
      textSolvePrompt(transcript) +
      (attempt ? "\nYOUR PREVIOUS REPLY WAS NOT VALID JSON. Reply with the JSON object and nothing else." : "");
    lastRaw = await askRaw({ provider, model, key, base, prompt });
    const parsed = extractJSON(lastRaw);
    if (parsed) return { result: cleanResult(parsed), raw: lastRaw };
  }
  return { result: { found: false, _badJson: true }, raw: lastRaw };
}

/* ═══════════════════════════════════════════
   capability checks — can this model read an image?
   ═══════════════════════════════════════════ */
const CAPS_STORE = "answerly.caps.v1";
let CAPS = (() => {
  try {
    return JSON.parse(localStorage.getItem(CAPS_STORE) || "{}");
  } catch {
    return {};
  }
})();

function saveCaps() {
  try {
    localStorage.setItem(CAPS_STORE, JSON.stringify(CAPS));
  } catch {}
}

function rememberCaps(items) {
  const now = Date.now();
  items.forEach((m) => {
    CAPS[m.id] = { vision: !!m.vision, free: !!m.free, at: now };
  });
  saveCaps();
}

/** Cached answer: true / false / null */
function knownVision(id) {
  const c = CAPS[id];
  if (c && Date.now() - c.at < 12 * 3600 * 1000) return c.vision;
  return null;
}

/** Offline guess for when the provider gives us no capability data. */
function heuristicVision(provider, id) {
  const s = String(id || "").toLowerCase();
  if (!s) return null;
  if (provider === "anthropic") return /claude-(3|4|sonnet|haiku|opus)/.test(s) ? true : null;
  if (provider === "gemini") {
    if (/embedding|aqa|imagen|veo|tts|text-/.test(s)) return false;
    if (/gemma-3|gemma-4|gemini-(1\.5|2|3)/.test(s)) return true;
    return null;
  }
  if (provider === "openai") {
    if (/embedding|whisper|tts|dall-e|moderation|davinci|babbage|audio|realtime/.test(s)) return false;
    if (/gpt-4o|gpt-4\.1|gpt-5|o3|o4|chatgpt-4o/.test(s)) return true;
    return null;
  }
  if (provider === "groq") {
    if (/whisper|tts|guard|embed/.test(s)) return false;
    if (/vision|scout|maverick|llama-4|qwen.*vl/.test(s)) return true;
    return null;
  }
  return null;
}

/** true / false / null (unknown) — asks the provider when it publishes metadata. */
async function supportsImage({ provider, model, key, base }) {
  const cached = knownVision(model);
  if (cached !== null) return cached;
  const guess = heuristicVision(provider, model);
  if (guess !== null) return guess;
  try {
    const items = await listModels({ provider, key, base });
    rememberCaps(items);
    const again = knownVision(model);
    return again === null ? null : again;
  } catch {
    return null;
  }
}

/** A model for this provider that can actually see images (best available). */
async function visionPick({ provider, key, base, skip }) {
  const p = PROVIDERS[provider];
  if (!p) return null;
  const picks = (p.picks || []).filter((k) => k.id !== skip);
  for (const k of picks) {
    const v = await supportsImage({ provider, model: k.id, key, base });
    if (v !== false) return k.id;
  }
  // ids we learned about from THIS provider's own catalogue only
  const known = Object.keys(CAPS).filter((id) => {
    if (id === skip || !CAPS[id].vision) return false;
    if (provider === "custom") return false;
    if (provider === "openrouter") return /:free$|\//.test(id) && /\//.test(id);
    return !id.includes("/") || provider === "groq" || provider === "gemini";
  });
  if (known.length) return known[0];
  if (p.defaultModel && p.defaultModel !== skip) return p.defaultModel;
  return null;
}

function isImageUnsupported(msg) {
  return /no endpoints found that support image|support image input|does not support image|image input is not supported|not a vision|vision (is )?not supported|cannot read images|images are not supported/i.test(
    String(msg || "")
  );
}

function isModelMissing(msg) {
  return /model[_ ]not[_ ]found|no such model|does not exist|not a valid model|unknown model|invalid model|unsupported model|endpoint not found/i.test(
    String(msg || "")
  );
}
