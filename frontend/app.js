/* Karaoke – interfaz. Reproduce las 4 pistas con Web Audio, pinta la letra y puntúa con el micrófono. */
const $ = (s) => document.querySelector(s);
const STEMS = ["vocals", "drums", "bass", "other"];
const STEM_NAMES = { vocals: "Voz", drums: "Batería", bass: "Bajo", other: "Otros" };
const HOP = 0.05;          // paso (s) del contorno de afinación de la voz original
const MIC_LATENCY = 0.15;  // compensación aproximada de latencia de micrófono (s)

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const api = async (url, opt) => {
  const r = await fetch(url, opt);
  if (!r.ok) {
    let m = r.statusText;
    try { m = (await r.json()).detail || m; } catch {}
    throw new Error(m);
  }
  return r.json();
};
const post = (url, body) => api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const fmt = (s) => { s = Math.max(0, s | 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function toast(msg) {
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 5000);
}

/* ------------------------------------------------------------------ estado */
let songs = [];
let queue = store.get("kq", []);
let cur = null;            // tema cargado (con letra)
let curId = null;
let buffers = {};
let dur = 0;
let ctx, master, micGain;
const gains = {};
let sources = [], playing = false, pos = 0, startCtx = 0, playTok = 0, loadTok = 0;
let mix = store.get("kmix", { vocals: 0, drums: 1, bass: 1, other: 1 });
let muted = {};
let masterVol = 1;
let pendingLyrics = null;

function ensureCtx() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  master = ctx.createGain();
  master.connect(ctx.destination);
  micGain = ctx.createGain();
  STEMS.forEach((s) => { gains[s] = ctx.createGain(); gains[s].connect(master); });
  applyGains();
}
function applyGains() {
  if (!ctx) return;
  STEMS.forEach((s) => gains[s].gain.setTargetAtTime(muted[s] ? 0 : mix[s], ctx.currentTime, 0.02));
  master.gain.setTargetAtTime(masterVol, ctx.currentTime, 0.02);
}

/* ------------------------------------------------------------------ reproducción */
const now = () => (playing ? Math.max(0, ctx.currentTime - startCtx) : pos);

function stopSources() {
  sources.forEach((s) => { s.onended = null; try { s.stop(); } catch {} });
  sources = [];
}
function play(from = pos) {
  if (!cur) return;
  ensureCtx();
  ctx.resume();
  stopSources();
  const t0 = ctx.currentTime + 0.05;
  sources = STEMS.map((st) => {
    const s = ctx.createBufferSource();
    s.buffer = buffers[st];
    s.connect(gains[st]);
    s.start(t0, from);
    return s;
  });
  startCtx = t0 - from;
  playing = true;
  const my = ++playTok;
  sources[0].onended = () => { if (my === playTok && playing && now() >= dur - 0.4) ended(); };
  $("#playBtn").textContent = "⏸";
  $("#result").hidden = true;
}
function pause() {
  if (!playing) return;
  pos = now(); playing = false; playTok++;
  stopSources();
  $("#playBtn").textContent = "▶";
}
function toggle() { if (!cur) return; playing ? pause() : play(pos >= dur - 0.5 ? 0 : pos); }
function seek(t) {
  pos = clamp(t, 0, Math.max(0, dur - 0.1));
  if (playing) play(pos);
}
function ended() {
  playing = false; playTok++; stopSources(); pos = 0;
  $("#playBtn").textContent = "▶";
  showResult();
  setTimeout(next, score.total > 0 ? 4500 : 800);
}

/* ------------------------------------------------------------------ carga de un tema */
async function loadSong(id, autoplay = true) {
  const myTok = ++loadTok;
  pause();
  let s;
  try { s = await api(`/api/songs/${id}`); } catch (e) { toast(e.message); return; }
  if (s.status !== "ready" && s.status !== "lyrics") { toast("Ese tema todavía se está procesando"); return; }
  ensureCtx();
  $("#title").textContent = "Cargando…";
  $("#artist").textContent = s.artist ? `${s.artist} · ${s.title}` : s.title;
  let bufs;
  try {
    bufs = await Promise.all(STEMS.map(async (st) => {
      const r = await fetch(`/media/${id}/${st}.mp3`);
      if (!r.ok) throw new Error("No encuentro la pista " + st);
      return ctx.decodeAudioData(await r.arrayBuffer());
    }));
  } catch (e) { toast(e.message); return; }
  if (myTok !== loadTok) return;
  buffers = Object.fromEntries(STEMS.map((st, i) => [st, bufs[i]]));
  dur = Math.max(...bufs.map((b) => b.duration));
  cur = s; curId = id; pos = 0; contour = null; voiceRange = null;
  resetScore();
  renderSong();
  renderLists();
  computeContour(myTok);
  if (autoplay) play(0);
}

function renderSong() {
  $("#title").textContent = cur.title;
  $("#artist").textContent = cur.artist || "";
  $("#tDur").textContent = fmt(dur);
  const chips = [];
  if (cur.bpm) chips.push(["BPM", cur.bpm]);
  if (cur.key) chips.push(["Tono", cur.key]);
  if (voiceRange) chips.push(["Rango de voz", voiceRange]);
  if (cur.lyrics_source) chips.push(["Letra", cur.lyrics_source]);
  $("#chips").innerHTML = chips.map(([k, v]) => `<span class="chip"><em>${k}</em>${esc(v)}</span>`).join("");
  $("#dlOrig").href = `/api/songs/${curId}/download/original`;
  $("#dlInst").href = `/api/songs/${curId}/download/instrumental`;
  $("#dlVoc").href = `/api/songs/${curId}/download/vocals`;
  ["dlOrig", "dlInst", "dlVoc"].forEach((i) => $("#" + i).classList.remove("disabled"));
  $("#offVal").textContent = (cur.offset || 0).toFixed(1) + "s";
  $("#lyricsNote").textContent = cur.lyrics_note || "";
  renderLyrics();
}

/* ------------------------------------------------------------------ letra */
let lineEls = [], wordEls = [], curIdx = -2, lastP = [];
function padLyrics() {
  const box = $("#lyrics");
  const pad = Math.max(60, box.clientHeight / 2 - 30);
  box.style.paddingTop = pad + "px";
  box.style.paddingBottom = pad + "px";
}
function renderLyrics() {
  const box = $("#lyrics");
  box.innerHTML = "";
  box.style.scrollBehavior = "auto";
  padLyrics();
  const L = cur?.lyrics?.lines;
  lineEls = []; wordEls = []; curIdx = -2;
  if (!L || !L.length) {
    box.innerHTML = '<p class="empty">Este tema no tiene letra todavía.<br>Usá “Letra…” para buscarla o transcribirla.</p>';
    return;
  }
  L.forEach((ln, i) => {
    const p = document.createElement("p");
    p.className = "line"; p.dataset.i = i;
    const ws = ln.words.map((w) => {
      const sp = document.createElement("span");
      sp.className = "w"; sp.textContent = w.t;
      p.append(sp, " ");
      return sp;
    });
    box.append(p);
    lineEls.push(p); wordEls.push(ws);
  });
  box.scrollTop = 0;
  requestAnimationFrame(() => (box.style.scrollBehavior = "smooth"));
}
$("#lyrics").addEventListener("click", (e) => {
  const p = e.target.closest(".line");
  if (p && cur?.lyrics) seek(cur.lyrics.lines[+p.dataset.i].start + (cur.offset || 0) - 0.3);
});

function updateLyrics(t) {
  const L = cur?.lyrics?.lines;
  if (!L?.length || !lineEls.length) return;
  const tm = t - (cur.offset || 0);
  let idx = -1;
  for (let i = 0; i < L.length; i++) { if (L[i].start - 0.25 <= tm) idx = i; else break; }
  if (idx !== curIdx) {
    if (curIdx >= 0 && wordEls[curIdx]) wordEls[curIdx].forEach((w) => w.style.removeProperty("--p"));
    lineEls.forEach((el, i) => {
      el.classList.toggle("done", i < idx);
      el.classList.toggle("active", i === idx);
    });
    curIdx = idx; lastP = [];
    const box = $("#lyrics");
    const el = lineEls[Math.max(idx, 0)];
    box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2 });
  }
  if (idx >= 0) {
    const ws = L[idx].words;
    ws.forEach((w, j) => {
      const p = clamp((tm - w.s) / Math.max(w.e - w.s, 0.08), 0, 1);
      const r = Math.round(p * 100) / 100;
      if (lastP[j] !== r) { wordEls[idx][j].style.setProperty("--p", r); lastP[j] = r; }
    });
  }
  // cuenta regresiva antes de entrar
  const nxt = L[idx + 1] || (idx < 0 ? L[0] : null);
  const endCur = idx >= 0 ? L[idx].end : -1;
  let n = 0;
  if (nxt && tm > endCur - 0.01) { const left = nxt.start - tm; if (left > 0 && left <= 3.2) n = Math.ceil(left); }
  const cd = $("#countdown");
  if (n) {
    cd.hidden = false;
    cd.innerHTML = [3, 2, 1].map((k) => `<span class="${k <= n ? "on" : ""}"></span>`).join("");
  } else cd.hidden = true;
}

/* ------------------------------------------------------------------ bucle de animación */
function frame() {
  requestAnimationFrame(frame);
  if (!cur) return;
  const t = now();
  if (playing && t >= dur) return;
  $("#tNow").textContent = fmt(t);
  if (!seeking) $("#seek").value = dur ? (t / dur) * 1000 : 0;
  updateLyrics(t);
}
let seeking = false;
$("#seek").addEventListener("input", (e) => { seeking = true; $("#tNow").textContent = fmt((e.target.value / 1000) * dur); });
$("#seek").addEventListener("change", (e) => { seeking = false; seek((e.target.value / 1000) * dur); });

/* ------------------------------------------------------------------ mezclador */
function buildStrips() {
  $("#strips").innerHTML = STEMS.map((s) => `
    <div class="strip"><span>${STEM_NAMES[s]}</span>
      <input type="range" min="0" max="1.5" step="0.01" value="${mix[s]}" data-stem="${s}">
      <button data-mute="${s}" title="Silenciar">M</button></div>`).join("");
  $("#strips").addEventListener("input", (e) => {
    const s = e.target.dataset.stem; if (!s) return;
    mix[s] = +e.target.value; muted[s] = false; store.set("kmix", mix); syncStrips(); applyGains();
  });
  $("#strips").addEventListener("click", (e) => {
    const s = e.target.dataset.mute; if (!s) return;
    muted[s] = !muted[s]; syncStrips(); applyGains();
  });
  syncStrips();
}
function syncStrips() {
  STEMS.forEach((s) => {
    document.querySelector(`[data-mute="${s}"]`).classList.toggle("muted", !!muted[s]);
    document.querySelector(`[data-stem="${s}"]`).value = mix[s];
  });
}
const PRESETS = {
  karaoke: { vocals: 0, drums: 1, bass: 1, other: 1 },
  guide: { vocals: 0.3, drums: 1, bass: 1, other: 1 },
  all: { vocals: 1, drums: 1, bass: 1, other: 1 },
  vocals: { vocals: 1, drums: 0, bass: 0, other: 0 },
};
document.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
  mix = { ...PRESETS[b.dataset.preset] }; muted = {}; store.set("kmix", mix); syncStrips(); applyGains();
}));
$("#masterVol").addEventListener("input", (e) => { masterVol = +e.target.value; applyGains(); });

/* ------------------------------------------------------------------ afinación (pitch) */
function detectPitch(x, sr, gate = 0.01) {
  const f = Math.max(1, Math.round(sr / 11025));
  const n = (x.length / f) | 0;
  const y = new Float32Array(n);
  let e = 0;
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < f; k++) s += x[i * f + k]; y[i] = s / f; e += y[i] * y[i]; }
  if (Math.sqrt(e / n) < gate) return 0;
  const sr2 = sr / f;
  const minL = Math.max(2, Math.floor(sr2 / 800));
  const maxL = Math.min(n - 2, Math.floor(sr2 / 80));
  const nsdf = new Float32Array(maxL + 2);
  for (let l = minL; l <= maxL + 1; l++) {
    let acf = 0, m = 0;
    for (let i = 0; i < n - l; i++) { acf += y[i] * y[i + l]; m += y[i] * y[i] + y[i + l] * y[i + l]; }
    nsdf[l] = m > 0 ? (2 * acf) / m : 0;
  }
  let l0 = minL;
  while (l0 < maxL && nsdf[l0] > 0) l0++;   // saltar el primer lóbulo (evita errores de octava)
  let best = 0;
  for (let l = l0; l <= maxL; l++) if (nsdf[l] > best) best = nsdf[l];
  if (best < 0.55) return 0;
  for (let l = Math.max(l0, minL + 1); l < maxL; l++) {
    if (nsdf[l] >= 0.9 * best && nsdf[l] >= nsdf[l - 1] && nsdf[l] >= nsdf[l + 1]) {
      const a = nsdf[l - 1], b = nsdf[l], c = nsdf[l + 1], d = a - 2 * b + c;
      return sr2 / (l + (d !== 0 ? (0.5 * (a - c)) / d : 0));
    }
  }
  return 0;
}
const NOTE_ES = ["Do", "Do#", "Re", "Re#", "Mi", "Fa", "Fa#", "Sol", "Sol#", "La", "La#", "Si"];
function noteName(f) {
  const m = Math.round(69 + 12 * Math.log2(f / 440));
  return NOTE_ES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

let contour = null, voiceRange = null;
async function computeContour(tok) {
  const b = buffers.vocals;
  const x = b.getChannelData(0), sr = b.sampleRate, win = 2048;
  const N = Math.floor(b.duration / HOP);
  const c = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const st = Math.floor(i * HOP * sr - win / 2);
    c[i] = st < 0 || st + win > x.length ? 0 : detectPitch(x.subarray(st, st + win), sr, 0.006);
    if (i % 120 === 0) { await new Promise((r) => setTimeout(r)); if (tok !== loadTok) return; }
  }
  contour = c;
  const v = Array.from(c).filter((f) => f > 0).sort((a, b) => a - b);
  if (v.length > 50) {
    voiceRange = `${noteName(v[Math.floor(v.length * 0.05)])}–${noteName(v[Math.floor(v.length * 0.95)])}`;
    renderSong();
  }
}

/* ------------------------------------------------------------------ micrófono + puntaje */
let micOn = false, micStream, micSrc, analyser, micTimer;
let score = { pts: 0, total: 0 };
function resetScore() {
  score = { pts: 0, total: 0 };
  $("#scoreVal").textContent = "0"; $("#scoreAcc").textContent = ""; $("#fb").textContent = "";
}
async function toggleMic() {
  if (micOn) return stopMic();
  ensureCtx();
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) { toast("No pude usar el micrófono: " + e.message); return; }
  await ctx.resume();
  micSrc = ctx.createMediaStreamSource(micStream);
  analyser = ctx.createAnalyser(); analyser.fftSize = 2048;
  micSrc.connect(analyser); micSrc.connect(micGain);
  micGain.gain.value = +$("#micVol").value;
  setMonitor();
  micOn = true;
  $("#micBtn").textContent = "Desactivar micrófono"; $("#micBtn").classList.add("on");
  $("#hud").hidden = false;
  const buf = new Float32Array(analyser.fftSize);
  micTimer = setInterval(() => micTick(buf), HOP * 1000);
}
function stopMic() {
  clearInterval(micTimer);
  micStream?.getTracks().forEach((t) => t.stop());
  try { micGain.disconnect(); micSrc.disconnect(); } catch {}
  micOn = false;
  $("#micBtn").textContent = "Activar micrófono"; $("#micBtn").classList.remove("on");
  $("#hud").hidden = true;
}
function setMonitor() {
  if (!ctx) return;
  try { micGain.disconnect(); } catch {}
  if ($("#monitor").checked) micGain.connect(ctx.destination);
}
$("#monitor").addEventListener("change", setMonitor);
$("#micVol").addEventListener("input", (e) => { if (micGain) micGain.gain.value = +e.target.value; });
$("#micBtn").addEventListener("click", toggleMic);

function micTick(buf) {
  analyser.getFloatTimeDomainData(buf);
  let e = 0; for (let i = 0; i < buf.length; i++) e += buf[i] * buf[i];
  $("#micBar").style.setProperty("--lvl", Math.min(100, Math.sqrt(e / buf.length) * 500) + "%");
  const f = detectPitch(buf, ctx.sampleRate, 0.012);
  $("#micNote").textContent = f ? noteName(f) : "–";
  if (!playing || !contour) return;
  const rf = contour[Math.round((now() - MIC_LATENCY) / HOP)];
  if (!(rf > 0)) return;   // la voz original no canta en este instante
  score.total++;
  let fb = "¡Cantá!", cls = "bad";
  if (f > 0) {
    let d = 12 * Math.log2(f / rf);
    d = ((((d + 6) % 12) + 12) % 12) - 6;   // ignora diferencias de octava
    const a = Math.abs(d);
    if (a <= 1) { score.pts += 1; fb = "¡Perfecto!"; cls = "ok"; }
    else if (a <= 2) { score.pts += 0.5; fb = "Bien"; cls = "mid"; }
    else { fb = d > 0 ? "Muy agudo" : "Muy grave"; }
  }
  const el = $("#fb"); el.textContent = fb; el.className = "fb " + cls;
  $("#scoreVal").textContent = Math.round(score.pts * 10);
  $("#scoreAcc").textContent = Math.round((score.pts / score.total) * 100) + "% de afinación";
}
function showResult() {
  if (!micOn || score.total < 40) return;
  const acc = score.pts / score.total;
  const stars = acc >= 0.85 ? 5 : acc >= 0.7 ? 4 : acc >= 0.55 ? 3 : acc >= 0.4 ? 2 : 1;
  const r = $("#result");
  r.innerHTML = `<div class="stars">${"★".repeat(stars)}${"☆".repeat(5 - stars)}</div><b>${Math.round(score.pts * 10)} puntos</b><span>${Math.round(acc * 100)}% de afinación</span>`;
  r.hidden = false;
  setTimeout(() => (r.hidden = true), 4300);
}

/* ------------------------------------------------------------------ biblioteca y cola */
let lastKey = "";
async function poll() {
  try {
    songs = await api("/api/songs");
    const key = JSON.stringify([songs, queue, curId]);
    if (key !== lastKey) { lastKey = key; renderLists(); }
    if (pendingLyrics) {
      const s = songs.find((x) => x.id === pendingLyrics);
      if (s && s.status === "ready") {
        const id = pendingLyrics; pendingLyrics = null;
        if (id === curId) {
          const full = await api(`/api/songs/${id}`);
          cur = { ...cur, ...full }; renderSong();
          if (full.lyrics_note) toast(full.lyrics_note);
        }
      }
    }
  } catch {}
}
function renderLists() {
  const byId = Object.fromEntries(songs.map((s) => [s.id, s]));
  const name = (s) => esc(s.title);
  $("#library").innerHTML = songs.length ? songs.map((s) => {
    const busy = !["ready", "error"].includes(s.status);
    const sub = s.status === "error"
      ? `<small class="err">${esc(s.error || "Error")}</small>`
      : busy ? `<small>${esc(s.message)} · ${s.progress}%</small><div class="bar"><i style="width:${s.progress}%"></i></div>`
        : `<small>${esc(s.artist || "")}${s.bpm ? " · " + s.bpm + " BPM" : ""}${s.key ? " · " + esc(s.key) : ""}</small>`;
    const acts = s.status === "ready"
      ? `<button data-act="play" title="Cantar ahora">▶</button><button data-act="q" title="Agregar a la cola">＋</button><button data-act="del" title="Borrar">🗑</button>`
      : s.status === "error" ? `<button data-act="retry" title="Reintentar">↻</button><button data-act="del" title="Borrar">🗑</button>`
        : `<button data-act="del" title="Cancelar y borrar">🗑</button>`;
    return `<li class="item ${s.id === curId ? "now" : ""}" data-id="${s.id}"><div class="t"><b>${name(s)}</b>${sub}</div><div class="acts">${acts}</div></li>`;
  }).join("") : '<li class="emptyList">Todavía no hay temas.</li>';

  const q = queue.filter((id) => byId[id]);
  $("#qCount").textContent = q.length ? `(${q.length})` : "";
  $("#queue").innerHTML = q.length ? q.map((id) => {
    const s = byId[id];
    const st = s.status === "ready" ? esc(s.artist || "") : s.status === "error" ? "Error" : `Procesando ${s.progress}%`;
    return `<li class="item" data-id="${id}"><div class="t"><b>${name(s)}</b><small>${st}</small></div><div class="acts">${s.status === "ready" ? '<button data-act="play" title="Cantar ahora">▶</button>' : ""}<button data-act="unq" title="Quitar de la cola">✕</button></div></li>`;
  }).join("") : '<li class="emptyList">La cola está vacía. Usá ＋ en la biblioteca.</li>';
  const fresh = JSON.stringify(q);
  if (fresh !== JSON.stringify(queue)) { queue = q; store.set("kq", queue); }
}
function addQueue(id) { if (!queue.includes(id) && id !== curId) { queue.push(id); store.set("kq", queue); lastKey = ""; poll(); } }
function next() {
  const byId = Object.fromEntries(songs.map((s) => [s.id, s]));
  while (queue.length) {
    const id = queue[0];
    if (!byId[id]) { queue.shift(); continue; }
    if (byId[id].status === "ready") { queue.shift(); store.set("kq", queue); lastKey = ""; loadSong(id); return; }
    if (byId[id].status === "error") { queue.shift(); continue; }
    toast("El siguiente tema todavía se está procesando…");
    return;
  }
  store.set("kq", queue);
  if (!playing) toast("No hay más temas en la cola");
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const id = b.closest("[data-id]").dataset.id;
  const act = b.dataset.act;
  if (act === "play") { queue = queue.filter((x) => x !== id); loadSong(id); }
  else if (act === "q") { addQueue(id); }
  else if (act === "unq") { queue = queue.filter((x) => x !== id); store.set("kq", queue); lastKey = ""; poll(); }
  else if (act === "retry") { await post(`/api/songs/${id}/retry`, {}); poll(); }
  else if (act === "del") {
    if (!confirm("¿Borrar este tema y sus archivos?")) return;
    if (id === curId) { pause(); cur = null; curId = null; $("#title").textContent = "Elegí un tema"; $("#artist").textContent = ""; $("#chips").innerHTML = ""; $("#lyrics").innerHTML = ""; }
    await api(`/api/songs/${id}`, { method: "DELETE" });
    queue = queue.filter((x) => x !== id); store.set("kq", queue);
    poll();
  }
});

/* ------------------------------------------------------------------ agregar temas */
async function addUrls(text) {
  const urls = (text.match(/https?:\/\/\S+/g) || []);
  if (!urls.length) { toast("Pegá un link que empiece con http…"); return; }
  try {
    const { ids } = await post("/api/songs", { urls });
    if ($("#autoQueue").checked) ids.forEach((id) => { if (!queue.includes(id)) queue.push(id); });
    store.set("kq", queue);
    toast(ids.length > 1 ? `${ids.length} temas en proceso` : "Tema en proceso…");
    $("#urls").value = ""; autoGrow();
    poll();
  } catch (e) { toast(e.message); }
}
function autoGrow() { const t = $("#urls"); t.style.height = "40px"; t.style.height = Math.min(120, t.scrollHeight) + "px"; }
$("#addForm").addEventListener("submit", (e) => { e.preventDefault(); addUrls($("#urls").value); });
$("#urls").addEventListener("input", autoGrow);
$("#urls").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); addUrls($("#urls").value); } });
$("#urls").addEventListener("paste", () => setTimeout(() => { autoGrow(); }, 0));

async function uploadFile(file) {
  const fd = new FormData(); fd.append("file", file);
  toast("Subiendo " + file.name + "…");
  try {
    const { id } = await api("/api/upload", { method: "POST", body: fd });
    if ($("#autoQueue").checked) queue.push(id);
    store.set("kq", queue); poll();
  } catch (e) { toast(e.message); }
}
$("#pickFile").addEventListener("click", () => $("#fileInput").click());
$("#fileInput").addEventListener("change", (e) => { [...e.target.files].forEach(uploadFile); e.target.value = ""; });
let dragN = 0;
addEventListener("dragenter", (e) => { e.preventDefault(); dragN++; $("#drop").hidden = false; });
addEventListener("dragleave", () => { if (--dragN <= 0) { dragN = 0; $("#drop").hidden = true; } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault(); dragN = 0; $("#drop").hidden = true;
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) files.forEach(uploadFile);
  else addUrls(e.dataTransfer?.getData("text") || "");
});

/* ------------------------------------------------------------------ letra: diálogo y ajuste */
let offTimer;
function nudge(d) {
  if (!cur) return;
  cur.offset = Math.round(((cur.offset || 0) + d) * 10) / 10;
  $("#offVal").textContent = cur.offset.toFixed(1) + "s";
  clearTimeout(offTimer);
  const id = curId, off = cur.offset;
  offTimer = setTimeout(() => api(`/api/songs/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ offset: off }) }).catch(() => {}), 400);
}
$("#offM").addEventListener("click", () => nudge(-0.1));
$("#offP").addEventListener("click", () => nudge(0.1));
$("#lyricsBtn").addEventListener("click", () => {
  if (!cur) { toast("Primero elegí un tema"); return; }
  $("#dTitle").value = cur.title; $("#dArtist").value = cur.artist || "";
  $("#lyricsDlg").showModal();
});
async function lyricsJob(body, msg) {
  try {
    await post(`/api/songs/${curId}/lyrics`, body);
    pendingLyrics = curId;
    $("#lyricsDlg").close();
    toast(msg);
    poll();
  } catch (e) { toast(e.message); }
}
$("#dSearch").addEventListener("click", () => lyricsJob({ mode: "search", title: $("#dTitle").value.trim(), artist: $("#dArtist").value.trim() }, "Buscando letra…"));
$("#dWhisper").addEventListener("click", () => lyricsJob({ mode: "whisper" }, "Transcribiendo la voz… puede tardar un par de minutos"));
$("#dLrcBtn").addEventListener("click", () => lyricsJob({ mode: "text", text: $("#dLrc").value }, "Aplicando letra…"));

/* ------------------------------------------------------------------ varios */
$("#playBtn").addEventListener("click", toggle);
$("#nextBtn").addEventListener("click", next);
$("#fsBtn").addEventListener("click", toggleFs);
function toggleFs() {
  if (document.fullscreenElement) document.exitFullscreen(); else $("#stage").requestFullscreen?.();
}
document.addEventListener("fullscreenchange", () => setTimeout(() => { padLyrics(); curIdx = -2; }, 100));
addEventListener("resize", padLyrics);
document.addEventListener("keydown", (e) => {
  if (/INPUT|TEXTAREA/.test(e.target.tagName) && e.target.type !== "range") return;
  if (e.target.tagName === "DIALOG" || $("#lyricsDlg").open) return;
  if (e.code === "Space") { e.preventDefault(); toggle(); }
  else if (e.key === "ArrowRight") seek(now() + 5);
  else if (e.key === "ArrowLeft") seek(now() - 5);
  else if (e.key.toLowerCase() === "f") toggleFs();
  else if (e.key.toLowerCase() === "n") next();
});

(async function init() {
  buildStrips();
  try {
    const h = await api("/api/health");
    if (!h.ffmpeg) { const w = $("#warn"); w.hidden = false; w.textContent = "Falta ffmpeg en esta computadora: instalalo (ver README) para poder descargar y separar audio."; }
  } catch {}
  await poll();
  setInterval(poll, 1500);
  requestAnimationFrame(frame);
})();
