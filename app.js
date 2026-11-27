/* ─────────────────────────────────────────────
   app.js — capture, detect, solve, announce
   ───────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const KEY = "answerly.cfg.v2";
const OLDKEY = "ghost.cfg.v2";
const OLDKEY2 = "ghost.cfg.v1";

const DEFAULTS = {
  provider: "gemini",
  model: "gemini-2.5-flash",
  key: "",
  base: "",
  interval: 3,
  auto: true,
  sound: true,
  keep: true,
  notify: true,
  autoCopy: false,
  sensitivity: "balanced",
  detail: 2000,
  ocrMode: false,
  region: { x: 0, y: 0, w: 1, h: 1 },
};

function loadCfg() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || localStorage.getItem(OLDKEY) || localStorage.getItem(OLDKEY2) || "{}");
    return { ...DEFAULTS, ...raw, region: { ...DEFAULTS.region, ...(raw.region || {}) } };
  } catch {
    return { ...DEFAULTS };
  }
}
let cfg = loadCfg();
const saveCfg = () => localStorage.setItem(KEY, JSON.stringify(cfg));

/* ── runtime state ── */
let stream = null;
let running = false;
let solving = false;
let timer = null;
let scans = 0;
let frames = 0;
let lastMs = 0;
let lastHash = "";
let sharpHash = "";
let lastScanAt = 0;
let missStreak = 0;
let hintShown = false;
let lastRec = null;
let lastRaw = "";
let lastFrameUrl = "";
let lastFrameSize = { w: 0, h: 0 };
let lastQKey = "";
let history = [];
let pipWin = null;
let audioCtx = null;
let keepNode = null;
let lastErrAt = 0;
let lastLum = 0;
let lastOcrHash = "";
let lastOcr = "";
let captureInfo = { surface: "", w: 0, h: 0 };
let stuckAt = 0;
let tape = [];
let backoffFactor = 1;
let backoffUntil = 0;
let waitTimer = null;
let regionDrag = null;

const video = $("video");
const screenEl = $("screen");
const strip = $("strip");
const probe = document.createElement("canvas");
probe.width = 48;
probe.height = 27;

/* ── ui helpers ── */
let toastTimer;
function toast(msg, kind) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast on" + (kind === "bad" ? " bad" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast" + (kind === "bad" ? " bad" : "")), 4000);
}

function setStatus(text, mode) {
  $("statusText").textContent = text;
  $("pillStatus").className = "pill" + (mode ? " " + mode : "");
}

function setModelPill() {
  const p = PROVIDERS[cfg.provider];
  $("modelText").textContent =
    cfg.key || (p && !p.needsKey) ? `${p ? p.label : cfg.provider} · ${cfg.model || "—"}` : "no key";
}

function showAlert(html) {
  const a = $("alertBar");
  a.innerHTML = html;
  a.hidden = false;
}
function hideAlert() {
  $("alertBar").hidden = true;
}

/* ── activity tape: what the app is doing, visibly ── */
function logTape(msg, kind) {
  tape.unshift({ t: new Date(), msg, kind: kind || "" });
  tape = tape.slice(0, 30);
  renderTape();
}
function renderTape() {
  const box = $("tape");
  if (!box) return;
  if (!tape.length) {
    box.innerHTML = '<div class="tape-row dim">waiting for the first scan…</div>';
    return;
  }
  box.innerHTML = "";
  tape.forEach((e) => {
    const row = document.createElement("div");
    row.className = "tape-row " + e.kind;
    const tm = document.createElement("b");
    tm.textContent = e.t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const tx = document.createElement("span");
    tx.textContent = e.msg;
    row.append(tm, tx);
    box.append(row);
  });
}

const isRateLimited = () => Date.now() < backoffUntil;

function slowDown(reason) {
  backoffFactor = Math.min(6, backoffFactor * 1.7);
  backoffUntil = Date.now() + 30000;
  clearInterval(waitTimer);
  const paint = () => {
    const left = Math.ceil((backoffUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(waitTimer);
      waitTimer = null;
      if (running) setStatus("live", "live");
      return;
    }
    setStatus("rate limited · " + left + "s", "err");
  };
  paint();
  waitTimer = setInterval(paint, 1000);
  logTape(reason + " — pausing 30s, then every " + Math.round(cfg.interval * backoffFactor) + "s", "bad");
  showAlert(
    "<b>Rate limited by " +
      (PROVIDERS[cfg.provider] ? PROVIDERS[cfg.provider].label : cfg.provider) +
      ".</b> Free tiers allow only a few requests a minute. Answerly is waiting and will slow down by itself. Raise <b>Interval</b> to 5–8s to avoid this."
  );
}

function resetBackoff() {
  if (backoffFactor !== 1 || backoffUntil) {
    backoffFactor = 1;
    backoffUntil = 0;
    clearInterval(waitTimer);
    waitTimer = null;
  }
}

/* ── audio ── */
function ensureAudio() {
  if (!audioCtx) {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function beep(kind) {
  if (!cfg.sound) return;
  const ac = ensureAudio();
  if (!ac) return;
  const t = ac.currentTime;
  const o = ac.createOscillator();
  const g = ac.createGain();
  o.type = "sine";
  o.frequency.setValueAtTime(kind === "bad" ? 240 : 760, t);
  o.frequency.exponentialRampToValueAtTime(kind === "bad" ? 150 : 1240, t + 0.14);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.14, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  o.connect(g).connect(ac.destination);
  o.start(t);
  o.stop(t + 0.32);
}

/* a near-silent tone keeps Chrome from throttling background timers */
function keepAwake(on) {
  const ac = ensureAudio();
  if (!ac) return;
  if (on && !keepNode && cfg.keep) {
    const o = ac.createOscillator();
    const g = ac.createGain();
    g.gain.value = 0.00006;
    o.frequency.value = 62;
    o.connect(g).connect(ac.destination);
    o.start();
    keepNode = { o, g };
  } else if ((!on || !cfg.keep) && keepNode) {
    try {
      keepNode.o.stop();
      keepNode.o.disconnect();
    } catch {}
    keepNode = null;
  }
}

/* ── frame rendering ── */
function meanLum(ctx, w, h) {
  const p = probe.getContext("2d", { alpha: false });
  p.drawImage(ctx.canvas, 0, 0, w, h, 0, 0, probe.width, probe.height);
  const d = p.getImageData(0, 0, probe.width, probe.height).data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  return sum / (probe.width * probe.height);
}

/**
 * Draw a source (video or image) onto the strip canvas at a resolution the
 * model can actually read. Small crops are upscaled, big screens are capped.
 */
function renderFrame(src, sx, sy, sw, sh, capOverride) {
  const cap = Number(capOverride) || Number(cfg.detail) || 2000;
  let scale = Math.min(1, cap / Math.max(sw, sh));
  if (sw * scale < 1000) scale = Math.min(2.5, 1000 / sw); // never send unreadable text
  const c = strip;
  c.width = Math.max(16, Math.round(sw * scale));
  c.height = Math.max(16, Math.round(sh * scale));
  const ctx = c.getContext("2d", { alpha: false });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const lum = meanLum(ctx, c.width, c.height);
  lastFrameSize = { w: c.width, h: c.height };
  return { dataUrl: c.toDataURL("image/jpeg", 0.9), lum, w: c.width, h: c.height };
}

function grab(opts) {
  const extra = opts || {};
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) throw new Error("No video signal — share a screen again");
  const r = cfg.region;
  const sx = Math.round(r.x * vw);
  const sy = Math.round(r.y * vh);
  const sw = Math.max(16, Math.round(r.w * vw));
  const sh = Math.max(16, Math.round(r.h * vh));
  return renderFrame(video, sx, sy, sw, sh, extra.detail);
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 7) {
    h ^= str.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h.toString(36) + ":" + str.length;
}

function checkFrame(lum) {
  lastLum = lum;
  if (lum < 8) {
    showAlert(
      "<b>Black frames.</b> The browser is capturing nothing. Share your <b>entire screen</b> instead of a single window — protected or hardware-accelerated windows come through black."
    );
  } else if (lum > 249) {
    showAlert("<b>White frames.</b> You are probably capturing the wrong window — the surface looks empty.");
  } else {
    hideAlert();
  }
}

/** A question + options cannot fit in a thin strip — say so out loud. */
function checkFrameShape(w, h) {
  const small = h < 240 || w < 420;
  const regionSet = !isFull();
  $("btnRegion").classList.toggle("alert", regionSet && small);
  if (small && regionSet) {
    showAlert(
      "<b>You are only scanning " +
        w +
        "×" +
        h +
        " px.</b> A question plus its options needs more room — the options are outside your box, so you get a formula instead of a letter. " +
        '<button class="alert-btn" data-act="fullscreen">Use full screen</button>'
    );
    logTape("scan area is only " + w + "×" + h + " px — options are outside it", "bad");
    if (Date.now() - stuckAt > 25000) {
      stuckAt = Date.now();
      toast("Your scan box is too small — press “Use full screen”", "bad");
    }
    return false;
  }
  return true;
}

/** One-click fix for “no question was found”: max detail + eager detection. */
function applyBoost() {
  cfg.detail = 2800;
  cfg.sensitivity = "eager";
  saveCfg();
  if ($("selSens")) $("selSens").value = "eager";
  if ($("selDetail")) $("selDetail").value = "2800";
  hintShown = false;
  lastHash = "";
  sharpHash = "";
  missStreak = 0;
  hideAlert();
  logTape("fix applied: Ultra detail + eager detection", "ok");
  toast("Ultra detail + eager detection on — rescanning");
  forceScan();
}

function resetRegion(silent) {
  cfg.region = { x: 0, y: 0, w: 1, h: 1 };
  saveCfg();
  regionInputs();
  paintRegion();
  hideAlert();
  lastHash = "";
  missStreak = 0;
  logTape("scan area reset to the whole screen", "ok");
  if (!silent) toast("Scanning the whole screen now");
}

/* ── the loop ── */
async function loop() {
  if (!running) return;
  const wait = Math.max(0, backoffUntil - Date.now());
  if (wait > 0) {
    timer = setTimeout(loop, Math.min(wait, 5000));
    return;
  }
  if (!solving && cfg.auto) {
    try {
      await tick();
    } catch (e) {
      handleErr(e);
    }
  }
  timer = setTimeout(loop, Math.max(800, cfg.interval * 1000 * backoffFactor));
}

async function tick(force) {
  const f = grab();
  frames++;
  $("hudFps").textContent = frames + " frames";
  const h = hash(f.dataUrl);
  const stale = Date.now() - lastScanAt > 15000;

  // identical frames cost nothing — unless the last answer was a miss (retry
  // with the eager prompt) or the frame has been sitting there a while.
  const retryDue = missStreak > 0 && missStreak <= 2;
  if (!force && h === lastHash && !stale && !retryDue) return;

  lastHash = h;
  lastScanAt = Date.now();
  checkFrame(f.lum);
  checkFrameShape(f.w, f.h);

  if (cfg.ocrMode) {
    // text-first: OCR the frame, then solve from the words
    const ok = await ocrSolve(f.dataUrl);
    if (!ok) await solveImage(f.dataUrl, { sensitivity: "balanced" });
    return;
  }

  logTape("scan " + lastFrameSize.w + "×" + lastFrameSize.h, "");
  await solveImage(f.dataUrl, { sensitivity: missStreak >= 1 && !isRateLimited() ? "eager" : cfg.sensitivity });

  // Still nothing? The frame may simply be too small for the model to read.
  // Re-grab the same area nearer to native resolution and ask once more.
  let bestUrl = f.dataUrl;
  if (missStreak > 0 && missStreak <= 2 && !isRateLimited() && sharpHash !== h && video.videoWidth) {
    const wasSmall = lastFrameSize.w < video.videoWidth * 0.92;
    if (wasSmall) {
      const before = lastFrameSize;
      const sharp = grab({ detail: 3200 });
      if (sharp.w > before.w) {
        sharpHash = h;
        bestUrl = sharp.dataUrl;
        logTape("no question at " + before.w + "px — retrying at " + sharp.w + "px", "dim");
        await solveImage(sharp.dataUrl, { sensitivity: "eager" });
      }
    }
  }

  // the vision prompt kept missing it — try reading the text instead of solving the picture
  if (missStreak >= 2 && lastOcrHash !== h && !isRateLimited()) {
    lastOcrHash = h;
    logTape("vision missed it — reading the text instead", "dim");
    await ocrSolve(bestUrl);
  }
}

const mimeOf = (u) => (u.startsWith("data:image/png") ? "image/png" : "image/jpeg");

/** Fallback: OCR the frame, then solve the question from the transcribed text. */
async function ocrSolve(dataUrl) {
  setStatus("reading the text", "work");
  try {
    const text = await transcribeFrame({
      provider: cfg.provider,
      model: cfg.model,
      key: cfg.key,
      base: cfg.base,
      image: dataUrl.split(",")[1],
      mime: mimeOf(dataUrl),
    });
    lastOcr = text || "";
    $("hudSeen").textContent = text ? "ocr " + text.length + " chars" : "ocr empty";
    logTape(text ? "read " + text.length + " chars of screen text" : "no text readable in the frame", text ? "" : "bad");
    paintDiag();

    if (!text || text.length < 15) {
      stuck("The model returned no text at all from your screen — it may not really be reading the image.");
      return false;
    }
    const { result, raw } = await solveText({
      provider: cfg.provider,
      model: cfg.model,
      key: cfg.key,
      base: cfg.base,
      transcript: text,
    });
    lastRaw = raw;
    paintDiag();
    if (result.found && result.question) {
      applyResult(result);
      if (!cfg.ocrMode) {
        cfg.ocrMode = true;
        saveCfg();
        if ($("chkOcr")) $("chkOcr").checked = true;
        toast("This model answers better from text — text-first mode is on");
      } else {
        toast("Solved from the text on your screen");
      }
      return true;
    }
    stuck("I can read text from your screen, but no multiple-choice question was found in it.");
    return false;
  } catch (e) {
    handleErr(e);
    return false;
  }
}

function stuck(msg) {
  if (Date.now() - stuckAt < 20000) return;
  stuckAt = Date.now();
  showAlert("<b>No answer yet.</b> " + msg + " Press <b>⚕ Diagnose</b> for a full report.");
}

async function solveImage(dataUrl, opts = {}) {
  if (solving) return;
  solving = true;
  setStatus("reading the screen", "work");
  if (running) screenEl.classList.add("scanning");
  const t0 = performance.now();
  try {
    const { result, raw } = await requestAnswer(dataUrl, opts);
    lastMs = Math.round(performance.now() - t0);
    scans++;
    lastRaw = raw;
    lastFrameUrl = dataUrl;
    if (lastMs > 20000) logTape("slow reply: " + Math.round(lastMs / 1000) + "s — use a smaller/faster model", "warn");
    $("hudMs").textContent = lastMs + " ms";
    $("hudCount").textContent = scans + " scans";
    paintDiag();
    applyResult(result);
    resetBackoff();
  } catch (e) {
    handleErr(e);
  } finally {
    solving = false;
    screenEl.classList.remove("scanning");
    if (running && $("pillStatus").classList.contains("work")) setStatus("live", "live");
  }
}

/** One request; if the model can't take an image, swap to one that can and retry once. */
async function requestAnswer(dataUrl, opts) {
  const mime = dataUrl.startsWith("data:image/png") ? "image/png" : "image/jpeg";
  const sensitivity = opts.sensitivity || (missStreak >= 1 ? "eager" : cfg.sensitivity);
  try {
    return await solveFrame({
      provider: cfg.provider,
      model: cfg.model,
      key: cfg.key,
      base: cfg.base,
      image: dataUrl.split(",")[1],
      mime,
      sensitivity,
    });
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (!opts.repaired && (isImageUnsupported(msg) || isModelMissing(msg))) {
      const fixed = await repairModel(msg);
      if (fixed) return await requestAnswer(dataUrl, { ...opts, repaired: true });
    }
    throw e;
  }
}

const shortModel = (id) => String(id || "").split("/").pop().replace(/:free$/, "");

/** Swap cfg.model to something that can actually do the job. */
async function repairModel(msg) {
  const prev = cfg.model;
  const img = isImageUnsupported(msg);
  let cand = null;
  if (img) {
    cand = await visionPick({ provider: cfg.provider, key: cfg.key, base: cfg.base, skip: prev });
  } else {
    const p = PROVIDERS[cfg.provider];
    cand =
      p && p.defaultModel && p.defaultModel !== prev
        ? p.defaultModel
        : await visionPick({ provider: cfg.provider, key: cfg.key, base: cfg.base, skip: prev });
  }
  if (!cand || cand === prev) return false;
  cfg.model = cand;
  saveCfg();
  setModelPill();
  renderPicks();
  $("inpModel").value = cand;
  $("modelStatus").textContent = img
    ? `“${shortModel(prev)}” can't read images — switched to ${cand}`
    : `“${shortModel(prev)}” was not available — switched to ${cand}`;
  $("modelStatus").className = "hint model-status ok-line";
  toast(img ? `That model can't read images — switched to ${shortModel(cand)}` : `Model swapped to ${shortModel(cand)}`);
  return true;
}

/** Runs before watching starts: never begin a session with a blind model. */
async function preflightModel() {
  let v = null;
  try {
    v = await supportsImage({ provider: cfg.provider, model: cfg.model, key: cfg.key, base: cfg.base });
  } catch {}
  if (v === false) await repairModel("no endpoints found that support image input");
}

async function checkModelVision() {
  let v = null;
  try {
    v = await supportsImage({ provider: cfg.provider, model: cfg.model, key: cfg.key, base: cfg.base });
  } catch {}
  if (v === false) {
    $("modelStatus").textContent = `⚠ ${cfg.model} can't read images — pick one with the images badge`;
    $("modelStatus").className = "hint model-status fail-line";
    beep("bad");
  }
}

function handleErr(e) {
  const msg = (e && e.message) || String(e);
  if (/429|rate limit|quota|resource_exhausted|too many requests/i.test(msg)) {
    solving = false;
    screenEl.classList.remove("scanning");
    slowDown("rate limited");
    return;
  }
  setStatus("error", "err");
  $("hudSeen").textContent = "error";
  logTape("error: " + shortErr(msg), "bad");
  showAlert("<b>Request failed:</b> " + shortErr(msg) + " — open <b>⚙ Settings</b> or press <b>⚕ Diagnose</b>.");
  if (Date.now() - lastErrAt > 6000) {
    lastErrAt = Date.now();
    toast(shortErr(msg), "bad");
    beep("bad");
  }
}

function shortErr(m) {
  if (isImageUnsupported(m)) return "This model can't read images — pick one with the images badge";
  if (/401|403|invalid api key|api key not valid|unauthor|permission denied/i.test(m))
    return "API key rejected — check it in Settings";
  if (/429|quota|rate limit|resource_exhausted/i.test(m)) return "Rate limited — slow the interval down";
  if (isModelMissing(m)) return "Model name not available for this key";
  if (/Failed to fetch|NetworkError|CORS|load failed/i.test(m)) return "Network/CORS blocked by the provider";
  return m.slice(0, 180);
}

/* ── resolving the answer ── */
function resolveAnswer(rec) {
  const opts = rec.options || [];
  let a = (rec.answer || "").trim();
  const letterOnly = a.match(/^\(?([A-Za-z])\)?$/);
  if (letterOnly) {
    const L = letterOnly[1].toUpperCase();
    const hit = opts.find((o) => o.k.toUpperCase() === L);
    return { letter: L, text: hit ? hit.t : rec.answer_text || "" };
  }
  const lead = a.match(/^\(?([A-Za-z])\)?\s*[.):\-]/);
  if (lead) {
    const L = lead[1].toUpperCase();
    const hit = opts.find((o) => o.k.toUpperCase() === L);
    return { letter: L, text: hit ? hit.t : a };
  }
  if (a) {
    const byText = opts.find(
      (o) => o.t.toLowerCase().includes(a.toLowerCase()) || a.toLowerCase().includes(o.t.toLowerCase())
    );
    if (byText) return { letter: byText.k || "?", text: byText.t };
  }
  // a worked answer (formula, value, phrase) rather than an option letter
  return { letter: "✓", text: rec.answer_text || a || "—", worked: true };
}

const norm = (s) =>
  (s || "").toLowerCase().replace(/\s+/g, " ").replace(/[^\w ?%.,/+\-=()]/g, "").trim();

function applyResult(rec) {
  if (!rec || !rec.found || !rec.question) {
    missStreak++;
    $("hudSeen").textContent = "no question";
    logTape("reply: no question in the frame", "warn");
    setStatus(missStreak >= 2 ? "no question found" : "watching", running ? "live" : "");
    if (missStreak === 2 && !hintShown) {
      hintShown = true;
      hideAlert();
      showAlert(
        "<b>Frames look fine, but no question was found.</b> It is usually one of three things: “Eager” detection, too-small text, or a scan box that cuts off the options. " +
          '<button class="alert-btn" data-act="boost">Try Ultra + Eager</button> ' +
          '<button class="alert-btn" data-act="fullscreen">Use full screen</button> '
      );
    }
    return;
  }

  missStreak = 0;
  hideAlert();
  const qkey = norm(rec.question);
  const isNew = qkey !== lastQKey;
  lastQKey = qkey;
  lastRec = rec;

  renderAnswer(rec);
  updatePip(rec);
  $("hudSeen").textContent = "answer " + resolveAnswer(rec).letter;
  logTape("answer " + resolveAnswer(rec).letter + " · " + resolveAnswer(rec).text.slice(0, 46), "ok");
  resetBackoff();

  if (isNew) {
    addHistory(rec);
    notifyAnswer(rec);
  }
  setStatus("answer ready", "live");
}

/* ── rendering ── */
function renderAnswer(rec) {
  $("answerEmpty").hidden = true;
  const body = $("answerBody");
  body.hidden = false;
  const { letter, text, worked } = resolveAnswer(rec);

  $("ansLetter").textContent = letter || "?";
  $("ansLetter").classList.toggle("worked", !!worked);
  $("ansText").textContent = text || "—";
  $("qText").textContent = rec.question;
  $("confVal").textContent = rec.confidence || 0;
  $("confRing").style.setProperty("--p", rec.confidence || 0);

  const opts = $("opts");
  opts.innerHTML = "";
  (rec.options || []).forEach((o) => {
    const d = document.createElement("div");
    d.className = "opt" + (o.k && o.k.toUpperCase() === (letter || "").toUpperCase() ? " hit" : "");
    const b = document.createElement("b");
    b.textContent = o.k || "·";
    const s = document.createElement("span");
    s.textContent = o.t;
    d.append(b, s);
    opts.append(d);
  });

  $("why").textContent = rec.explain || "";
  $("why").style.display = rec.explain ? "" : "none";
  body.style.animation = "none";
  void body.offsetWidth;
  body.style.animation = "";
}

function addHistory(rec) {
  const { letter, text } = resolveAnswer(rec);
  history.unshift({ letter, text, q: rec.question, at: new Date() });
  history = history.slice(0, 40);
  $("histCount").textContent = history.length;
  const box = $("history");
  box.innerHTML = "";
  history.forEach((h) => {
    const row = document.createElement("div");
    row.className = "hist";
    row.title = "Click to copy: " + h.text;
    const l = document.createElement("div");
    l.className = "hl";
    l.textContent = h.letter;
    const t = document.createElement("div");
    t.className = "ht";
    t.textContent = h.q || h.text;
    const tm = document.createElement("div");
    tm.className = "hh";
    tm.textContent = h.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    row.append(l, t, tm);
    row.onclick = () => copyText(h.letter === "✓" ? h.text : `${h.letter}. ${h.text}`);
    box.append(row);
  });
}

async function copyText(txt, silent) {
  try {
    await navigator.clipboard.writeText(txt);
    if (!silent) toast("Copied — " + txt.slice(0, 60));
  } catch {
    if (!silent) toast("Clipboard blocked by the browser", "bad");
  }
}

function copyCurrent() {
  if (!lastRec) return toast("Nothing to copy yet", "bad");
  const r = resolveAnswer(lastRec);
  copyText(r.worked ? r.text : `${r.letter}. ${r.text}`);
}

/* ── notifications ── */
async function ensureNotify() {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  try {
    return (await Notification.requestPermission()) === "granted";
  } catch {
    return false;
  }
}

function notifyAnswer(rec) {
  const { letter, text } = resolveAnswer(rec);
  beep();
  if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
    try { navigator.vibrate([0, 35, 60, 35]); } catch {}
  }
  if (cfg.autoCopy) copyText(`${letter}. ${text}`, true);

  if (!cfg.notify) return;
  const title = `${letter} — ${text.slice(0, 90)}`;
  const body = rec.question.slice(0, 170);
  const fire = (reg) =>
    reg.showNotification(title, {
      body,
      tag: "answerly-answer",
      renotify: true,
      silent: true,
      badge: "icon-192.png",
      icon: "icon-192.png",
    });
  if (navigator.serviceWorker && navigator.serviceWorker.ready) {
    navigator.serviceWorker.ready
      .then((reg) => (reg && reg.showNotification ? fire(reg) : fallbackNotify(title, body)))
      .catch(() => fallbackNotify(title, body));
  } else {
    fallbackNotify(title, body);
  }
}

function fallbackNotify(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, tag: "answerly-answer" });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {}
}

/* ── diagnostic panel ── */
function paintDiag() {
  if ($("diag").hidden) return;
  $("diagThumb").src = lastFrameUrl || "";
  const seen = lastRec && lastRec.found ? "question found" : "no question";
  $("diagLine").textContent = `${lastMs} ms · ${lastFrameSize.w}×${lastFrameSize.h}px · ${lastRaw ? seen : "no reply yet"}`;
  $("diagRaw").textContent = lastRaw || "(no raw reply yet)";
}

/* ── capture lifecycle ── */
async function start() {
  if (running) return stop();
  const prov = PROVIDERS[cfg.provider];
  if (prov && prov.needsKey && !cfg.key) {
    openSettings();
    toast("Add a free API key first", "bad");
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    if (location.protocol === "file:") {
      showAlert(
        "<b>Screen sharing is blocked because this page was opened from a file.</b> Double-click <b>start.cmd</b> in the Answerly folder and open <b>http://127.0.0.1:8123/</b>."
      );
      return;
    }
    toast("This browser cannot share a screen. Use Screenshot instead.", "bad");
    $("fileInput").click();
    return;
  }
  ensureNotify();
  // never start a session with a model that cannot see the screen
  try {
    await Promise.race([preflightModel(), new Promise((r) => setTimeout(r, 2500))]);
  } catch {}
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 6, width: { ideal: 2560 }, height: { ideal: 1440 } },
      audio: false,
    });
  } catch (e) {
    logTape("screen share cancelled or blocked — nothing is being captured", "bad");
    showAlert(
      "<b>Answerly is not watching anything.</b> The screen-share picker was closed or blocked, so no frames exist to read. " +
        '<button class="alert-btn" data-act="start">Start watching</button> '
    );
    return;
  }
  video.style.display = "";
  $("shotView").hidden = true;
  video.srcObject = stream;
  try {
    await video.play();
  } catch {}
  const track = stream.getVideoTracks()[0];
  track.addEventListener("ended", () => stop(true));
  const ts = (track && track.getSettings && track.getSettings()) || {};
  captureInfo = {
    surface: ts.displaySurface || "unknown",
    w: ts.width || 0,
    h: ts.height || 0,
  };
  logTape(
    "capture started · " + captureInfo.surface + (captureInfo.w ? " · " + captureInfo.w + "×" + captureInfo.h : ""),
    "ok"
  );
  if (captureInfo.surface === "window" || captureInfo.surface === "browser") {
    logTape("sharing a single " + captureInfo.surface + " — if the quiz page is elsewhere, share the whole screen", "dim");
  }

  running = true;
  lastHash = "";
  lastQKey = "";
  missStreak = 0;
  lastScanAt = 0;
  frames = 0;
  scans = 0;
  $("hudFps").textContent = "0 frames";
  $("hudMs").textContent = "0 ms";
  $("hudCount").textContent = "0 scans";
  $("hudSeen").textContent = "no question";
  $("placeholder").style.display = "none";
  $("hud").hidden = false;
  screenEl.classList.add("live");
  updateStartUI();
  setStatus("live", "live");
  ensureAudio();
  keepAwake(true);
  paintRegion();
  toast("Watching. Answers drop here and in the overlay.");
  setTimeout(() => {
    if (running) loop();
  }, 350);
}

function stop(silent) {
  running = false;
  clearTimeout(timer);
  timer = null;
  solving = false;
  screenEl.classList.remove("scanning", "live");
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  video.srcObject = null;
  $("placeholder").style.display = "";
  $("hud").hidden = true;
  if ($("shotView").hidden) video.style.display = "";
  updateStartUI();
  setStatus("standby");
  keepAwake(false);
  if (!silent) toast("Stopped watching.");
}

function updateStartUI() {
  $("btnStart").textContent = running ? "Stop" : "Start watching";
  $("btnStart").classList.toggle("stop", running);
  if ($("mbStart")) {
    $("mbStart").innerHTML = running ? "<i>■</i>Stop" : "<i>▶</i>Start";
    $("mbStart").classList.toggle("on", running);
  }
}

async function forceScan() {
  if (running) {
    lastHash = "";
    missStreak = 0;
    try {
      await tick(true);
    } catch (e) {
      handleErr(e);
    }
    return;
  }
  if (lastFrameUrl) {
    await solveImage(lastFrameUrl, { sensitivity: cfg.sensitivity });
    return;
  }
  toast("Share a screen or send a screenshot first", "bad");
}

/* ── screenshots: file, camera, clipboard ── */
function showShot(dataUrl) {
  const v = $("shotView");
  v.src = dataUrl;
  v.hidden = false;
  $("placeholder").style.display = "none";
  if (!running) video.style.display = "none";
  screenEl.classList.add("has-shot");
}

async function solveFile(file) {
  if (!file || !file.type.startsWith("image/")) return toast("That is not an image", "bad");
  try {
    const url = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(file);
    });
    const img = new Image();
    img.src = url;
    await img.decode();
    const f = renderFrame(img, 0, 0, img.naturalWidth, img.naturalHeight);
    showShot(f.dataUrl);
    checkFrame(f.lum);
    await solveImage(f.dataUrl, { sensitivity: cfg.sensitivity });
  } catch (e) {
    handleErr(e);
  }
}

/* ── screenshots: one-shot screen grab, camera, clipboard ── */
const debounce = (fn, ms) => {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
};

function toggleFabSheet(force) {
  const s = $("fabSheet");
  s.hidden = force === undefined ? !s.hidden : !force;
}

async function captureOnce() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast("This browser cannot capture the screen — use Photo or File.", "bad");
    $("fileInput").click();
    return;
  }
  ensureNotify();
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 2, width: { ideal: 2560 }, height: { ideal: 1440 } },
      audio: false,
    });
  } catch {
    toast("Screen capture cancelled", "bad");
    return;
  }
  const fab = $("fab");
  fab.classList.add("busy");
  screenEl.classList.add("scanning");
  try {
    const v = document.createElement("video");
    v.playsInline = true;
    v.muted = true;
    v.srcObject = s;
    await v.play();
    await new Promise((r) => setTimeout(r, 450));
    if (!v.videoWidth) throw new Error("No frame arrived from the screen");
    const f = renderFrame(v, 0, 0, v.videoWidth, v.videoHeight);
    showShot(f.dataUrl);
    checkFrame(f.lum);
    toast("Captured — thinking…");
    await solveImage(f.dataUrl, { sensitivity: cfg.sensitivity });
  } catch (e) {
    handleErr(e);
  } finally {
    s.getTracks().forEach((t) => t.stop());
    fab.classList.remove("busy");
    screenEl.classList.remove("scanning");
  }
}

async function pasteFromClipboard() {
  try {
    if (!navigator.clipboard?.read) throw new Error("no clipboard read here");
    const items = await navigator.clipboard.read();
    for (const it of items) {
      const type = (it.types || []).find((t) => t.startsWith("image/"));
      if (type) {
        const blob = await it.getType(type);
        return solveFile(new File([blob], "clipboard.png", { type }));
      }
    }
    toast("No image in the clipboard", "bad");
  } catch {
    toast("Clipboard blocked — press Ctrl + V instead", "bad");
  }
}

/* ── scan region ── */
function clampRegion(r) {
  const c = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
  const x = c(r.x, 0, 0.95), y = c(r.y, 0, 0.95);
  return { x, y, w: c(r.w, 0.06, 1 - x), h: c(r.h, 0.06, 1 - y) };
}
const isFull = () => {
  const r = cfg.region;
  return r.x < 0.005 && r.y < 0.005 && r.w > 0.99 && r.h > 0.99;
};

function videoRect() {
  const er = screenEl.getBoundingClientRect();
  const vw = video.videoWidth || 16;
  const vh = video.videoHeight || 9;
  const s = Math.min(er.width / vw, er.height / vh);
  const dw = vw * s, dh = vh * s;
  return { left: (er.width - dw) / 2, top: (er.height - dh) / 2, width: dw, height: dh, er };
}

function paintRegion() {
  const full = isFull();
  $("btnRegion").textContent = full ? "Full screen" : "Region set";
  $("btnRegion").classList.toggle("on", !full);
  const el = $("region");
  if (full || !running) {
    el.hidden = true;
    return;
  }
  const r = cfg.region, vr = videoRect();
  if (!vr.width) {
    el.hidden = true;
    return;
  }
  el.style.left = vr.left + r.x * vr.width + "px";
  el.style.top = vr.top + r.y * vr.height + "px";
  el.style.width = r.w * vr.width + "px";
  el.style.height = r.h * vr.height + "px";
  el.hidden = false;
}

function regionInputs() {
  const r = cfg.region;
  $("regX").value = Math.round(r.x * 100);
  $("regY").value = Math.round(r.y * 100);
  $("regW").value = Math.round(r.w * 100);
  $("regH").value = Math.round(r.h * 100);
}

function regionDragDraw(x1, y1, x2, y2, vr) {
  const el = $("region");
  el.hidden = false;
  el.style.left = vr.left + Math.min(x1, x2) + "px";
  el.style.top = vr.top + Math.min(y1, y2) + "px";
  el.style.width = Math.max(4, Math.abs(x2 - x1)) + "px";
  el.style.height = Math.max(4, Math.abs(y2 - y1)) + "px";
}

function pointInVideo(e) {
  const vr = videoRect();
  if (!vr.width) return null;
  return { x: e.clientX - vr.er.left - vr.left, y: e.clientY - vr.er.top - vr.top, vr };
}

screenEl.addEventListener("pointerdown", (e) => {
  if (!running || e.button !== 0) return;
  const p = pointInVideo(e);
  if (!p || p.x < 0 || p.y < 0 || p.x > p.vr.width || p.y > p.vr.height) return;
  regionDrag = { sx: p.x, sy: p.y, vr: p.vr };
  try {
    screenEl.setPointerCapture(e.pointerId);
  } catch {}
  e.preventDefault();
});

screenEl.addEventListener("pointermove", (e) => {
  if (!regionDrag) return;
  const p = pointInVideo(e);
  if (!p) return;
  const { sx, sy, vr } = regionDrag;
  regionDragDraw(sx, sy, Math.max(0, Math.min(vr.width, p.x)), Math.max(0, Math.min(vr.height, p.y)), vr);
});

screenEl.addEventListener("pointerup", (e) => {
  if (!regionDrag) return;
  const { sx, sy, vr } = regionDrag;
  regionDrag = null;
  const p = pointInVideo(e);
  if (!p) return paintRegion();
  const w = Math.abs(p.x - sx), h = Math.abs(p.y - sy);
  if (w < 24 || h < 24) return paintRegion();
  cfg.region = clampRegion({
    x: Math.min(sx, p.x) / vr.width,
    y: Math.min(sy, p.y) / vr.height,
    w: w / vr.width,
    h: h / vr.height,
  });
  saveCfg();
  regionInputs();
  paintRegion();
  lastHash = "";
  missStreak = 0;
  toast("Scanning only that area now — much sharper for the model");
});

/* ── floating overlay (Document Picture-in-Picture) ── */
async function togglePip() {
  if (pipWin) {
    pipWin.close();
    return;
  }
  if (!("documentPictureInPicture" in window)) {
    toast("Overlay needs Chrome/Edge 116+. Everything else still works.", "bad");
    return;
  }
  try {
    const w = await documentPictureInPicture.requestWindow({ width: 400, height: 470 });
    const link = w.document.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL("styles.css", location.href).href;
    w.document.head.appendChild(link);
    w.document.title = "Answerly · live answer";
    w.document.body.className = "pip";
    w.document.body.innerHTML =
      '<div class="pip-wrap">' +
      '<div class="pip-head"><span class="t">answerly · live answer</span><span class="t" id="pipState">ready</span></div>' +
      '<div class="pip-answer">' +
      '<div class="pip-letter" id="pipLetter">–</div>' +
      '<div class="pip-text" id="pipText">waiting for a question…</div>' +
      '<div class="pip-q" id="pipQ"></div>' +
      '</div>' +
      '<div class="pip-foot"><button id="pipCopy">Copy answer</button><button id="pipScan">Scan now</button></div>' +
      '</div>';
    w.document.getElementById("pipCopy").onclick = copyCurrent;
    w.document.getElementById("pipScan").onclick = forceScan;
    pipWin = w;
    $("btnPip").classList.add("on");
    w.addEventListener("pagehide", () => {
      pipWin = null;
      $("btnPip").classList.remove("on");
    });
    if (lastRec) updatePip(lastRec);
    toast("Overlay floats on top of every window now.");
  } catch (e) {
    toast("Could not open the overlay: " + ((e && e.message) || e), "bad");
  }
}

function updatePip(rec) {
  if (!pipWin) return;
  const d = pipWin.document;
  const L = d.getElementById("pipLetter");
  if (!L) return;
  const { letter, text } = resolveAnswer(rec);
  L.textContent = letter || "?";
  d.getElementById("pipText").textContent = text || "—";
  d.getElementById("pipQ").textContent = rec.question || "";
}

/* ── model picker ── */
let modelItems = [];
let modelBusy = false;

async function loadModels(force, silent) {
  const st = $("modelStatus");
  const prov = $("selProvider").value;
  const key = $("inpKey").value.trim();
  const base = $("inpBase").value.trim();
  const p = PROVIDERS[prov];
  if (!p) return;
  if (modelBusy && !force) return;
  if (p.needsKey && !key) {
    st.textContent = "Paste a key above — your models load automatically.";
    st.className = "hint model-status";
    return;
  }
  if (prov === "custom" && !base) {
    st.textContent = "Add a base URL first.";
    st.className = "hint model-status";
    return;
  }
  modelBusy = true;
  st.textContent = "loading models…";
  st.className = "hint model-status";
  try {
    const items = await listModels({ provider: prov, key, base });
    modelItems = items;
    rememberCaps(items);
    const vision = items.filter((x) => x.vision).length;
    st.textContent = `${items.length} models · ${vision} can read images${prov === "openrouter" ? " · :free costs nothing" : ""}`;
    st.className = "hint model-status ok-line";
    if (items.length && !silent) {
      renderModelList($("comboSearch").value || "");
      openCombo();
    }
  } catch (e) {
    modelItems = [];
    st.textContent = "Could not list models: " + shortErr((e && e.message) || String(e));
    st.className = "hint model-status fail-line";
  } finally {
    modelBusy = false;
  }
}

let comboIndex = -1;
const comboRows = () => [...$("comboResults").querySelectorAll(".combo-item")];

function renderModelList(q) {
  const box = $("comboResults");
  const cur = $("inpModel").value.trim();
  const needle = (q || "").toLowerCase().trim();
  const rows = modelItems
    .filter((m) => !needle || m.id.toLowerCase().includes(needle) || (m.label || "").toLowerCase().includes(needle))
    .slice(0, 200);
  box.innerHTML = "";
  comboIndex = -1;
  $("comboCount").textContent =
    rows.length === modelItems.length ? String(modelItems.length) : rows.length + "/" + modelItems.length;

  if (!rows.length) {
    const e = document.createElement("div");
    e.className = "combo-empty";
    e.textContent = modelItems.length ? `nothing matches “${needle}”` : "press ↻ to load models";
    box.append(e);
    return;
  }

  rows.forEach((m) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.id = m.id;
    b.className = "combo-item" + (m.id === cur ? " sel" : "");
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = m.id;
    b.append(nm);
    if (m.vision) {
      const t = document.createElement("span");
      t.className = "bdg eye";
      t.textContent = "images";
      b.append(t);
    }
    if (m.free) {
      const t = document.createElement("span");
      t.className = "bdg free";
      t.textContent = "free";
      b.append(t);
    }
    if (m.vision === false) {
      const t = document.createElement("span");
      t.className = "bdg textonly";
      t.textContent = "no images";
      b.append(t);
    }
    b.onpointerdown = (ev) => {
      ev.preventDefault();
      pickModel(m.id);
    };
    box.append(b);
  });

  // start the keyboard cursor on the current model so Enter keeps it
  const sel = box.querySelector(".combo-item.sel") || comboRows()[0];
  if (sel) {
    sel.classList.add("active");
    comboIndex = comboRows().indexOf(sel);
  }
}

function showCombo() {
  if (modelItems.length) $("comboList").hidden = false;
}
function openCombo() {
  showCombo();
  if (!$("comboList").hidden) setTimeout(() => $("comboSearch").focus(), 0);
}
function closeCombo() {
  $("comboList").hidden = true;
  comboIndex = -1;
  $("comboSearch").value = "";
}
function pickModel(id) {
  $("inpModel").value = id;
  closeCombo();
  const m = modelItems.find((x) => x.id === id);
  const blind = knownVision(id) === false || (m && m.vision === false);
  $("modelStatus").textContent = blind
    ? `⚠ ${id} can't read images — the app will switch automatically`
    : "selected · " + id + (m && m.vision ? " (reads images)" : "");
  $("modelStatus").className = "hint model-status " + (blind ? "fail-line" : "ok-line");
  if (blind) toast("Heads-up: that model can't read images — I'll pick one that can", "bad");
  renderPicks();
}

function renderPicks() {
  const box = $("modelPicks");
  const p = PROVIDERS[$("selProvider").value];
  const picks = (p && p.picks) || [];
  box.innerHTML = "";
  if (!picks.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const lab = document.createElement("div");
  lab.className = "picks-label";
  lab.textContent = picks.some((k) => /:free$/.test(k.id)) ? "free models you can use" : "suggested";
  box.append(lab);
  const cur = $("inpModel").value.trim();
  picks.forEach((k) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pick" + (k.id === cur ? " on" : "");
    b.title = k.id + (k.note ? " — " + k.note : "");
    const nm = document.createElement("span");
    nm.textContent = k.id.split("/").pop().replace(/:free$/, "");
    b.append(nm);
    if (/:free$/.test(k.id)) {
      const e = document.createElement("em");
      e.textContent = "free";
      b.append(e);
    }
    b.onclick = () => pickModel(k.id);
    box.append(b);
  });
}

function moveActive(delta) {
  const rows = comboRows();
  if (!rows.length) return;
  if (comboIndex >= 0 && rows[comboIndex]) rows[comboIndex].classList.remove("active");
  comboIndex = Math.max(0, Math.min(rows.length - 1, comboIndex + delta));
  rows[comboIndex].classList.add("active");
  rows[comboIndex].scrollIntoView({ block: "nearest" });
}

function comboKey(e) {
  if ($("comboList").hidden) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    moveActive(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    moveActive(-1);
  } else if (e.key === "Home") {
    e.preventDefault();
    comboIndex = -1;
    moveActive(1);
  } else if (e.key === "End") {
    e.preventDefault();
    comboIndex = comboRows().length;
    moveActive(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    const rows = comboRows();
    const t = rows[comboIndex] || rows[0];
    if (t) pickModel(t.dataset.id);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCombo();
  }
}

/* ── settings ── */
function openSettings() {
  syncSettingsForm();
  $("scrim").classList.add("on");
  $("drawer").classList.add("on");
  const p = PROVIDERS[cfg.provider];
  if (!modelItems.length && (cfg.key || (p && !p.needsKey))) loadModels(false, true);
}
function closeSettings() {
  $("scrim").classList.remove("on");
  $("drawer").classList.remove("on");
}
function syncSettingsForm() {
  const p = PROVIDERS[cfg.provider];
  $("selProvider").value = cfg.provider;
  $("inpModel").value = cfg.model || (p ? p.defaultModel : "");
  $("inpKey").value = cfg.key;
  $("inpBase").value = cfg.base || "";
  $("fieldBase").hidden = cfg.provider !== "custom";
  $("hintProvider").textContent = p ? p.hint : "";
  $("hintModel").textContent = p ? p.hintModel : "";
  $("selSens").value = cfg.sensitivity;  $("selDetail").value = String(cfg.detail);
  $("chkNotify").checked = cfg.notify;
  $("chkAutoCopy").checked = cfg.autoCopy;
  $("chkKeep").checked = cfg.keep;
  $("chkOcr").checked = cfg.ocrMode;
  $("testOut").textContent = "";
  renderPicks();
  regionInputs();
}
function readForm() {
  const prov = $("selProvider").value;
  return {
    provider: prov,
    model: $("inpModel").value.trim() || (PROVIDERS[prov] ? PROVIDERS[prov].defaultModel : ""),
    key: $("inpKey").value.trim(),
    base: $("inpBase").value.trim(),
    sensitivity: $("selSens").value,
    detail: Number($("selDetail").value) || 2000,
    notify: $("chkNotify").checked,
    autoCopy: $("chkAutoCopy").checked,
    keep: $("chkKeep").checked,
    ocrMode: $("chkOcr").checked,
    region: clampRegion({
      x: Number($("regX").value) / 100,
      y: Number($("regY").value) / 100,
      w: Number($("regW").value) / 100,
      h: Number($("regH").value) / 100,
    }),
  };
}
function applySettings() {
  cfg = { ...cfg, ...readForm() };
  saveCfg();
  setModelPill();
  regionInputs();
  paintRegion();
  keepAwake(running);
  lastHash = "";
  missStreak = 0;
  closeSettings();
  toast("Saved · " + (cfg.model || "no model"));
  checkModelVision();
}

function testSheetB64() {
  const c = document.createElement("canvas");
  c.width = 420;
  c.height = 240;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 420, 240);
  ctx.fillStyle = "#000";
  ctx.font = "20px Arial";
  ctx.fillText("1. What is 2 + 2 ?", 24, 60);
  ctx.fillText("A) 3", 44, 105);
  ctx.fillText("B) 4", 44, 145);
  ctx.fillText("C) 5", 44, 185);
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
}

async function testKey() {
  const out = $("testOut");
  const form = readForm();
  out.textContent = "testing…";
  const t0 = performance.now();
  try {
    const { result } = await solveFrame({
      provider: form.provider,
      model: form.model,
      key: form.key,
      base: form.base,
      image: testSheetB64(),
      mime: "image/jpeg",
      sensitivity: "balanced",
    });
    const ms = Math.round(performance.now() - t0);
    if (result.found && result.answer) {
      const { letter } = resolveAnswer(result);
      out.textContent = `Works ✓ ${ms} ms · test sheet read as “${letter}” (should be B)`;
      out.className = "hint test-out ok";
    } else if (result._badJson) {
      out.textContent = `Replied but not in JSON (${ms} ms). Try another model.`;
      out.className = "hint test-out fail";
    } else {
      out.textContent = `Reachable ✓ ${ms} ms, but it did not see the test question. Try Sharp/Ultra frame detail.`;
      out.className = "hint test-out fail";
    }
  } catch (e) {
    out.textContent = "Failed: " + shortErr((e && e.message) || String(e));
    out.className = "hint test-out fail";
  }
}

/* ── diagnose: explain why nothing is being answered ── */
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

function openReport(text) {
  $("reportPre").textContent = text;
  $("report").hidden = false;
}
function closeReport() {
  $("report").hidden = true;
}

async function diagnose() {
  openReport("Running checks — this takes a few seconds…");
  const L = [];
  const add = (k, v) => L.push(String(k).padEnd(17) + v);
  const conn = { provider: cfg.provider, model: cfg.model, key: cfg.key, base: cfg.base };

  add("provider", cfg.provider);
  add("model", cfg.model || "(none)");
  add("api key", cfg.key ? "yes, " + cfg.key.length + " chars" : "MISSING");
  const cap = await supportsImage(conn).catch(() => null);
  add("reads images", cap === null ? "unknown" : String(cap));
  add("settings", cfg.detail + "px · every " + cfg.interval + "s · detection " + cfg.sensitivity);
  add(
    "capture",
    !running
      ? "OFF — no screen is being watched"
      : captureInfo.w
        ? "sharing " + captureInfo.surface + " " + captureInfo.w + "×" + captureInfo.h + " · " + frames + " frames"
        : "starting… · " + frames + " frames"
  );
  add("last frame", lastFrameUrl ? lastFrameSize.w + "×" + lastFrameSize.h + "px" : "none captured yet");
  L.push("");

  let sheetOk = null;
  let screenOk = null;
  let ocrText = "";

  try {
    const t0 = performance.now();
    const { result, raw } = await solveFrame({ ...conn, image: testSheetB64(), mime: "image/jpeg", sensitivity: "balanced" });
    sheetOk = !!(result.found && result.answer);
    add("[1] test sheet", `${Math.round(performance.now() - t0)} ms → found=${result.found} answer=${result.answer || "-"} conf=${result.confidence}`);
    add("    reply", clip(raw, 320));
  } catch (e) {
    add("[1] test sheet", "FAILED → " + e.message);
  }
  L.push("");

  if (lastFrameUrl) {
    add("[2] your screen", `${lastFrameSize.w}×${lastFrameSize.h}px · brightness ${Math.round(lastLum)} · ${Math.round(lastFrameUrl.length / 1400)}KB`);
    try {
      const t0 = performance.now();
      const { result } = await solveFrame({ ...conn, image: lastFrameUrl.split(",")[1], mime: mimeOf(lastFrameUrl), sensitivity: "eager" });
      screenOk = !!result.found;
      add("    answer", `${Math.round(performance.now() - t0)} ms → found=${result.found}${result.answer ? " answer=" + result.answer : ""}`);
    } catch (e) {
      add("    answer", "FAILED → " + e.message);
    }
    L.push("");
    try {
      ocrText = await transcribeFrame({ ...conn, image: lastFrameUrl.split(",")[1], mime: mimeOf(lastFrameUrl) });
      add("[3] reads text", ocrText ? clip(ocrText, 300) : "returned NOTHING");
    } catch (e) {
      add("[3] reads text", "FAILED → " + e.message);
    }
  } else {
    add("[2] your screen", "no frame captured yet — press Start watching or the camera button");
    add("[3] reads text", "skipped — there is no screen frame to read");
  }

  L.push("");
  L.push("WHAT THIS MEANS");
  const p = PROVIDERS[cfg.provider];
  if (!cfg.key && p && p.needsKey) L.push("· No API key saved — open Settings and paste one.");
  if (!lastFrameUrl && !running)
    L.push(
      "· THE ACTUAL PROBLEM: Answerly is not watching anything, so there is nothing to solve. Your key and model are fine (check [1] passed)." +
        "\n  Fix: press Start watching, pick the window or the WHOLE screen that shows the quiz, then run Diagnose again."
    );
  if (!lastFrameUrl && running)
    L.push(
      "· A session is running but no frame arrived. Share your ENTIRE screen (not one window) and keep the quiz visible — protected windows come through black."
    );
  if (running && captureInfo.surface === "window")
    L.push("· You are sharing a single window. Screen-share of one window fails on protected/GPU windows — share the whole screen.");
  const thin = lastFrameSize.h && lastFrameSize.h < 240;
  if (thin)
    L.push(
      "· Your scan area is only " +
        lastFrameSize.w +
        "×" +
        lastFrameSize.h +
        " px. The options are outside it, so you get a formula instead of A/B/C/D. Press “Use full screen” in the banner."
    );
  if (lastLum && lastLum < 12) L.push("· Your frames are almost black: share the WHOLE screen, not a single window.");
  if (sheetOk === false) L.push("· It cannot solve even a clean test sheet → wrong model for this job. Settings → free picks, or Eager detection.");
  if (sheetOk && screenOk === false && ocrText)
    L.push("· It reads your screen but won't structure an answer → Answerly now solves from the transcribed text automatically after 3 misses (watch the next scan).");
  if (sheetOk && !ocrText && lastFrameUrl)
    L.push("· It cannot read your screen at all → capture/quality problem. Try Frame detail Ultra, or drag a box around just the question.");
  if (screenOk === true && !thin) L.push("· Working: the model found a question inside your own frame. If you still see nothing, the answer panel is being cleared or the frame was already answered.");
  if (sheetOk === null && lastFrameUrl === "") L.push("· Start a capture first, then run Diagnose again for screen-specific results.");
  if (L[L.length - 1] === "WHAT THIS MEANS")
    L.push("· Nothing conclusive yet — run Diagnose again right after a scan (the tape should show at least one “scan …” line).");

  openReport(L.join("\n"));
}

/* ── wiring ── */
function wire() {
  $("btnStart").onclick = start;
  $("btnPip").onclick = togglePip;
  $("btnSettings").onclick = openSettings;
  $("btnCloseSettings").onclick = closeSettings;
  $("scrim").onclick = closeSettings;
  $("btnSave").onclick = applySettings;
  $("btnTest").onclick = testKey;
  $("btnDiagnose").onclick = diagnose;
  $("btnFrame").onclick = () => {
    if (!lastFrameUrl) return toast("No frame captured yet", "bad");
    const a = document.createElement("a");
    a.href = lastFrameUrl;
    a.download = "answerly-frame.jpg";
    a.click();
    toast("Saved the exact image the model sees");
  };
  $("reportClose").onclick = closeReport;
  $("reportCopy").onclick = () => copyText($("reportPre").textContent);
  $("report").onclick = (e) => {
    if (e.target === $("report")) closeReport();
  };
  $("alertBar").addEventListener("click", (e) => {
    const act = e.target && e.target.dataset ? e.target.dataset.act : null;
    if (act === "fullscreen") resetRegion();
    if (act === "boost") applyBoost();
    if (act === "start") {
      hideAlert();
      start();
    }
  });
  $("btnSnap").onclick = forceScan;
  $("btnCopy").onclick = copyCurrent;
  $("btnShot").onclick = () => {
    ensureNotify();
    $("fileInput").click();
  };
  $("fileInput").onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) solveFile(f);
    e.target.value = "";
  };
  $("btnDiag").onclick = () => {
    const d = $("diag");
    d.hidden = !d.hidden;
    $("btnDiag").classList.toggle("on", !d.hidden);
    paintDiag();
  };
  $("btnClear").onclick = () => {
    lastRec = null;
    lastQKey = "";
    lastRaw = "";
    $("answerBody").hidden = true;
    $("answerEmpty").hidden = false;
    paintDiag();
    toast("Panel cleared");
  };
  $("btnRegion").onclick = () => resetRegion();
  $("rngInterval").oninput = (e) => {
    cfg.interval = Number(e.target.value);
    $("lblInterval").textContent = cfg.interval.toFixed(1) + "s";
    saveCfg();
  };
  $("chkAuto").onchange = (e) => {
    cfg.auto = e.target.checked;
    saveCfg();
  };
  $("chkSound").onchange = (e) => {
    cfg.sound = e.target.checked;
    saveCfg();
  };
  $("chkOcr").onchange = (e) => {
    cfg.ocrMode = e.target.checked;
    saveCfg();
    toast(cfg.ocrMode ? "Text-first mode on" : "Text-first mode off");
  };
  $("mbStart").onclick = start;
  $("mbScan").onclick = forceScan;
  $("mbShot").onclick = () => {
    ensureNotify();
    $("fileInput").click();
  };
  $("mbPip") && ($("mbPip").onclick = togglePip);
  $("mbSet") && ($("mbSet").onclick = openSettings);
  $("mShot") &&
    ($("mShot").onclick = () => {
      ensureNotify();
      const touch = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
      (touch ? $("fileInputCam") : $("fileInput")).click();
    });
  $("mEmptyShot") && ($("mEmptyShot").onclick = () => $("mShot").click());
  $("mPaste") && ($("mPaste").onclick = () => pasteFromClipboard());
  $("btnCtls") &&
    ($("btnCtls").onclick = () => {
      const on = $("controls").classList.toggle("open");
      $("btnCtls").setAttribute("aria-expanded", String(on));
    });
  $("btnEye").onclick = () => {
    const i = $("inpKey");
    i.type = i.type === "password" ? "text" : "password";
    $("btnEye").textContent = i.type === "password" ? "show" : "hide";
  };
  $("selProvider").onchange = (e) => {
    const p = PROVIDERS[e.target.value];
    $("inpModel").value = p ? p.defaultModel : "";
    $("hintProvider").textContent = p ? p.hint : "";
    $("hintModel").textContent = p ? p.hintModel : "";
    $("fieldBase").hidden = e.target.value !== "custom";
    modelItems = [];
    closeCombo();
    renderPicks();
    $("modelStatus").textContent = "Paste a key — models load automatically.";
    $("modelStatus").className = "hint model-status";
    if ($("inpKey").value.trim() || e.target.value === "custom") loadModels(true);
  };

  $("btnModels").onclick = () => loadModels(true);
  $("inpKey").oninput = debounce(() => {
    if ($("inpKey").value.trim().length > 8) loadModels();
  }, 800);
  $("inpKey").onpaste = () => setTimeout(() => loadModels(), 150);
  $("inpModel").onfocus = () => {
    if (modelItems.length) {
      renderModelList($("comboSearch").value || "");
      openCombo();
    }
  };
  $("inpModel").oninput = (e) => {
    if (modelItems.length) {
      $("comboSearch").value = e.target.value;
      renderModelList(e.target.value);
      showCombo();
    }
  };
  $("inpModel").onkeydown = comboKey;
  $("inpModel").onclick = () => {
    if (modelItems.length) {
      renderModelList($("comboSearch").value || "");
      openCombo();
    }
  };
  $("comboSearch").oninput = (e) => {
    renderModelList(e.target.value);
    showCombo();
  };
  $("comboSearch").onkeydown = comboKey;

  $("fab").onclick = () => toggleFabSheet();
  $("fabScreen").onclick = () => {
    toggleFabSheet(false);
    captureOnce();
  };
  $("fabPhoto").onclick = () => {
    toggleFabSheet(false);
    ensureNotify();
    const touch = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    (touch ? $("fileInputCam") : $("fileInput")).click();
  };
  $("fabPaste").onclick = () => {
    toggleFabSheet(false);
    pasteFromClipboard();
  };
  $("fileInputCam").onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) solveFile(f);
    e.target.value = "";
  };
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".combo")) closeCombo();
    if (!e.target.closest("#fabSheet") && !e.target.closest("#fab")) toggleFabSheet(false);
  });
  $("btnOnboardGo").onclick = () => {
    $("onboard").classList.add("off");
    openSettings();
  };
  $("btnOnboardSkip").onclick = () => $("onboard").classList.add("off");

  window.addEventListener("resize", paintRegion);
  video.addEventListener("loadedmetadata", paintRegion);

  document.addEventListener("paste", (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (const it of items) {
      if (it.type && it.type.startsWith("image/")) {
        const f = it.getAsFile();
        if (f) {
          solveFile(f);
          e.preventDefault();
          break;
        }
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") return;
    if (e.key === "Escape") closeSettings();
    if (e.key.toLowerCase() === "c") copyCurrent();
    if (e.key.toLowerCase() === "s") {
      e.preventDefault();
      start();
    }
    if (e.key.toLowerCase() === "o") togglePip();
  });
}

/* ── boot ── */
/** Screen capture only works on a secure origin: http://127.0.0.1 or https, never file://. */
function openedWrong() {
  if (location.protocol === "file:") {
    showAlert(
      "<b>You opened the HTML file directly.</b> The browser blocks screen capture on <code>file://</code>. " +
        "Double-click <b>start.cmd</b> in this folder, then open <b>http://127.0.0.1:8123/</b>."
    );
    logTape("opened from file:// — the browser blocks screen capture here", "bad");
    return true;
  }
  if (!window.isSecureContext) {
    showAlert(
      "<b>This page is not on a secure origin.</b> Screen capture needs <b>http://127.0.0.1:8123/</b> (or https)."
    );
    logTape("not a secure origin — screen capture is blocked", "bad");
    return true;
  }
  return false;
}

function boot() {
  wire();
  setModelPill();
  regionInputs();
  $("rngInterval").value = cfg.interval;
  $("lblInterval").textContent = Number(cfg.interval).toFixed(1) + "s";
  $("chkAuto").checked = cfg.auto;
  $("chkSound").checked = cfg.sound;
  if (!cfg.key && cfg.provider !== "custom") $("onboard").classList.remove("off");
  else $("onboard").classList.add("off");
  if (new URLSearchParams(location.search).has("skip")) $("onboard").classList.add("off");
  setStatus("standby");
  updateStartUI();
  renderTape();
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  openedWrong();
}
boot();
