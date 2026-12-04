// The studio: a simple multitrack editor. Click a clip to edit or re-record it,
// drag it to move it, play from anywhere, and export the final mix.
import { api, esc, toast, fmtTime, media, act } from './lib.js';
import { openClipMenu, closeClipMenu, openMade } from './clipmenu.js';

// Rows ("lanes"): one per character, each at its own place left or right, plus any
// extra rows a character needs for another position; one row for effects, one for music.
const LANE_H = { voice: 48, sfx: 40, music: 40 };
// Zoom. Across: 2 to 1,000 pixels per second (at the top, one pixel is a millisecond), on a
// logarithmic slider so every step feels the same. Down: rows 0.4 to 5 times their height.
const X_MIN = 2, X_MAX = 1000, Y_MIN = 0.4, Y_MAX = 5;
const xToSlider = (px) => Math.round((Math.log(px / X_MIN) / Math.log(X_MAX / X_MIN)) * 1000);
const sliderToX = (v) => X_MIN * (X_MAX / X_MIN) ** (Number(v) / 1000);
const clampX = (px) => Math.min(X_MAX, Math.max(X_MIN, px));
const clampY = (y) => Math.min(Y_MAX, Math.max(Y_MIN, y));
// Ruler labels below a second show tenths or thousandths.
const rulerLabel = (sec, step) => (step >= 1 ? fmtTime(sec * 1000) : `${fmtTime(Math.floor(sec) * 1000)}.${String(Math.round((sec % 1) * 1000)).padStart(3, '0').slice(0, step >= 0.1 ? 1 : 3)}`);
const laneOf = (c) => c.params?.lane || (c.track === 'voice' ? (c.character_id ? `c${c.character_id}` : 'voice') : c.track);
const panText = (p) => (Math.abs(p) < 0.02 ? 'C' : `${p < 0 ? 'L' : 'R'}${Math.round(Math.abs(p) * 100)}`);
const EMOTIONS = ['', 'neutral', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised'];
const DEF_GAIN = (c) => (c.track === 'voice' ? 0 : c.track === 'sfx' ? (c.kind === 'ambience' ? -17 : -4) : c.params?.role === 'bed' ? -13 : c.params?.role === 'theme' ? 0 : -2);
const est = (c) => c.duration_ms || (c.track === 'voice' ? Math.max(800, c.text.split(/\s+/).length * 380) : (c.params?.seconds || 4) * 1000);
// How long a clip sounds on the timeline: looped ambience fills its scene; music is cut to its role's length.
const span = (c) => (c.track === 'sfx' && c.kind === 'ambience' && c.params?.loop && c.params?.target_ms ? c.params.target_ms
  : c.track === 'music' && c.params?.trim_ms ? Math.min(c.params.trim_ms, est(c)) : est(c));
const hue = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const color = (c) => (c.track === 'voice' ? `hsl(${hue(c.character_name || 'x')} 45% 38%)` : c.track === 'sfx' ? 'hsl(200 35% 32%)' : 'hsl(280 30% 34%)');

export async function renderStudio(root, projectId) {
  const [{ project, cast }, initialClips, m, initialLanes] = await Promise.all([api(`/projects/${projectId}`), api(`/projects/${projectId}/clips`), api('/meta'), api(`/projects/${projectId}/lanes`)]);
  let lanes = initialLanes;
  window.__spaces = m.spaces || [];
  let clips = initialClips;
  let pxPerSec = clampX(Number(localStorage.getItem('pw.zoom') || 16));
  let yZoom = clampY(Number(localStorage.getItem('pw.yzoom') || 1));
  let selected = null;
  let playhead = 0;

  root.innerHTML = `<div class="studio">
    <div class="studio-bar">
      <a class="btn sm" href="#/project/${projectId}">← ${esc(project.title)}</a>
      <button id="play" class="primary">▶ Play</button>
      <input class="time" id="time" value="0:00" inputmode="decimal" spellcheck="false" title="Type a time (e.g. 1:05, 1:02:30 or 75.5) and press Enter to move the playhead there" aria-label="Playhead time">
      <span class="muted small" title="Ctrl or ⌘ + scroll (or pinch) zooms across, around the pointer">Zoom</span><input type="range" id="zoom" min="0" max="1000" value="${xToSlider(pxPerSec)}" style="width:140px">
      <button class="sm" id="fit" title="Fit the whole play in the window">Fit</button>
      <span class="muted small" title="Alt + scroll changes the height of the rows">Height</span><input type="range" id="yzoom" min="${Y_MIN}" max="${Y_MAX}" step="0.1" value="${yZoom}" style="width:100px">
      <span class="grow"></span>
      <span class="small muted" id="status"></span>
      <button id="exp">Export mix</button>
      <button id="expmail" class="primary">Export &amp; email</button>
    </div>
    <div class="studio-body">
      <div class="tl-wrap">
        <div class="timeline" id="tl"><div class="tl-inner" id="inner"></div></div>
        <div></div>
        <div class="script-pane" id="script"></div>
      </div>
      <div class="inspector" id="insp"><p class="muted small">Click any clip on the timeline or any line in the script to edit it. Re-record a line with new wording or direction, swap a sound effect, or drag clips to move them.</p>
        <p class="muted small">Space bar plays and pauses. Click the ruler to move the playhead.</p></div>
    </div></div>`;
  const $ = (s) => root.querySelector(s);
  const tl = $('#tl'), inner = $('#inner');

  // ------------------------------------------------------------ playback
  // iPhone and iPad mute Web Audio when the ring/silent switch is on. Mark this page's
  // audio as media playback (iOS 17+), and on older iOS start a silent <audio> element on
  // the first press of Play, which moves the page into the same playback category.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* not supported */ }
  let unlocked = false;
  const unlockIOS = () => {
    if (unlocked) return; unlocked = true;
    const a = new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=');
    a.setAttribute('playsinline', ''); a.loop = true; a.volume = 0.01;
    a.play().catch(() => {});
  };
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  // Each row has its own volume, pan, mute and solo; every clip plays through its row
  // (the final mix uses the same pan and volume).
  const trackState = { muted: new Set(), solo: new Set() };
  try { const saved = JSON.parse(sessionStorage.getItem(`pw-lanes-${projectId}`) || '{}'); trackState.muted = new Set(saved.muted || []); trackState.solo = new Set(saved.solo || []); } catch { /* none */ }
  const laneNodes = new Map();
  const nodeFor = (laneId) => {
    if (!laneNodes.has(laneId)) {
      const g = ctx.createGain(); const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
      if (p) g.connect(p).connect(ctx.destination); else g.connect(ctx.destination);
      laneNodes.set(laneId, { g, p });
    }
    return laneNodes.get(laneId);
  };
  const audible = (key) => (trackState.solo.size ? trackState.solo.has(key) : !trackState.muted.has(key));
  const applyTracks = () => {
    for (const l of lanes) {
      const n = nodeFor(l.id);
      n.g.gain.setTargetAtTime(audible(l.id) ? 10 ** ((Number(l.gain_db) || 0) / 20) : 0, ctx.currentTime, 0.02);
      if (n.p) n.p.pan.setTargetAtTime(Number(l.pan) || 0, ctx.currentTime, 0.02);
    }
    try { sessionStorage.setItem(`pw-lanes-${projectId}`, JSON.stringify({ muted: [...trackState.muted], solo: [...trackState.solo] })); } catch { /* private mode */ }
  };
  applyTracks();
  const buffers = new Map();
  let playing = null; // { t0, from, sources, scheduled:Set, timer }
  const loadBuf = (c) => {
    const k = c.audio_path;
    if (!buffers.has(k)) buffers.set(k, fetch(media(k)).then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b)).catch(() => null));
    return buffers.get(k);
  };
  const pos = () => (playing ? playing.from + (ctx.currentTime - playing.t0) * 1000 : playhead);
  async function schedule(untilMs) {
    const p = playing; if (!p) return;
    const want = clips.filter((c) => c.status === 'ready' && c.audio_path && c.start_ms != null && !p.scheduled.has(c.id) && c.start_ms < untilMs && c.start_ms + span(c) > p.from);
    for (const c of want) p.scheduled.add(c.id);
    await Promise.all(want.map(async (c) => {
      const buf = await loadBuf(c); if (!buf || playing !== p) return;
      const src = ctx.createBufferSource(); src.buffer = buf;
      const g = ctx.createGain(); g.gain.value = 10 ** ((DEF_GAIN(c) + (c.gain_db || 0)) / 20);
      src.connect(g).connect(nodeFor(lanes.some((l) => l.id === laneOf(c)) ? laneOf(c) : (c.track === 'voice' ? `c${c.character_id}` : c.track)).g);
      let when = p.t0 + (c.start_ms - p.from) / 1000, offset = 0;
      const total = span(c) / 1000;
      if (c.track === 'sfx' && c.kind === 'ambience' && c.params?.loop && c.params?.target_ms > buf.duration * 1000) src.loop = true;
      if (when < ctx.currentTime) { offset = ctx.currentTime - when; when = ctx.currentTime; }
      if (offset >= total) return;
      src.start(when, src.loop ? offset % buf.duration : offset);
      src.stop(when + (total - offset));
      p.sources.push(src);
    }));
  }
  async function play() {
    unlockIOS();
    if (ctx.state === 'suspended') await ctx.resume();
    playing = { t0: ctx.currentTime + 0.25, from: playhead, sources: [], scheduled: new Set() };
    $('#play').textContent = '❚❚ Pause';
    await schedule(playhead + 20000);
    playing.timer = setInterval(() => { schedule(pos() + 20000); tick(); }, 500);
  }
  function stop() {
    if (!playing) return;
    playhead = pos();
    clearInterval(playing.timer);
    playing.sources.forEach((s) => { try { s.stop(); } catch { /* already stopped */ } });
    playing = null;
    $('#play').textContent = '▶ Play';
    tick();
  }
  const seek = (ms) => { const was = !!playing; stop(); playhead = Math.max(0, ms); tick(); if (was) play(); };
  function tick() {
    const ms = pos();
    const te = $('#time'); if (document.activeElement !== te) te.value = fmtTime(ms);
    const ph = inner.querySelector('.playhead'); if (ph) ph.style.left = `${(ms / 1000) * pxPerSec}px`;
    if (playing) {
      const x = (ms / 1000) * pxPerSec;
      if (x > tl.scrollLeft + tl.clientWidth - 60) tl.scrollLeft = x - 60;
      if (ms > totalMs() + 1000) stop();
    }
  }
  const totalMs = () => Math.max(10000, ...clips.map((c) => (c.start_ms || 0) + span(c)));
  $('#play').onclick = () => (playing ? stop() : play());
  // Type a time into the clock to move the playhead: "1:05", "1:02:30", "75" or "75.5" (seconds).
  const parseTime = (t) => {
    const parts = String(t).trim().replace(',', '.').split(':');
    if (!parts.length || parts.length > 3 || parts.some((x) => x.trim() === '' || !/^\d+(\.\d+)?$/.test(x.trim()))) return null;
    return Math.round(parts.reduce((acc, x) => acc * 60 + Number(x), 0) * 1000);
  };
  const timeEl = $('#time');
  timeEl.onfocus = () => timeEl.select();
  timeEl.onkeydown = (e) => {
    e.stopPropagation(); // typing a space or digits must not play/pause
    if (e.key === 'Enter') {
      const ms = parseTime(timeEl.value);
      if (ms === null) { toast('Type a time like 1:05, 1:02:30 or 75'); return; }
      seek(Math.min(ms, totalMs())); timeEl.blur(); scrollToPlayhead();
    } else if (e.key === 'Escape') { timeEl.blur(); tick(); }
  };
  timeEl.onblur = () => tick();
  const scrollToPlayhead = () => { const x = (pos() / 1000) * pxPerSec; if (x < tl.scrollLeft || x > tl.scrollLeft + tl.clientWidth - 60) tl.scrollLeft = Math.max(0, x - 80); };
  const onKey = (e) => { if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) { e.preventDefault(); playing ? stop() : play(); } };
  document.addEventListener('keydown', onKey);

  // ------------------------------------------------------------ timeline
  function drawTimeline() {
    const W = (totalMs() / 1000 + 30) * pxPerSec;
    const stepSec = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => s * pxPerSec >= 70) || 900;
    let ruler = '';
    for (let i = 0; i * stepSec * pxPerSec < W; i++) { const sec = i * stepSec; ruler += `<span style="left:${sec * pxPerSec}px">${rulerLabel(sec, stepSec)}</span>`; }
    let html = `<div class="ruler" id="ruler" style="width:${W}px">${ruler}</div>`;
    const known = new Set(lanes.map((l) => l.id));
    for (const l of lanes) {
      const h = Math.round((LANE_H[l.track] || 44) * yZoom);
      html += `<div class="track ${l.primary ? '' : 'extra'} ${audible(l.id) ? '' : 'silenced'}" style="height:${h + 24}px;width:${W}px"><div class="track-label"><div class="track-head">`
        + `<b title="${esc(l.name)}">${esc(l.name)}</b>`
        + `<button class="tb ${trackState.muted.has(l.id) ? 'on' : ''}" data-mute="${l.id}" title="Mute this row">M</button>`
        + `<button class="tb solo ${trackState.solo.has(l.id) ? 'on' : ''}" data-solo="${l.id}" title="Solo this row (hear only it)">S</button>`
        + `<span class="tiny" title="Pan: where this voice stands, left to right">Pan</span><input type="range" class="lr" data-pan="${l.id}" min="-100" max="100" step="1" value="${Math.round((Number(l.pan) || 0) * 100)}"><span class="tiny pv">${panText(Number(l.pan) || 0)}</span>`
        + `<span class="tiny" title="Volume of this row in dB">Vol</span><input type="range" class="lr" data-vol="${l.id}" min="-30" max="12" step="1" value="${Number(l.gain_db) || 0}"><span class="tiny vv">${Number(l.gain_db) || 0} dB</span>`
        + (l.track === 'voice' && l.character_id ? (l.primary ? `<button class="tb" data-addlane="${l.character_id}" data-name="${esc(l.name)}" title="Add another row for this character, at a different place on the stage">+ row</button>` : `<button class="tb" data-dellane="${l.id}" title="Remove this row (its lines go back to the character's first row)">×</button>`) : '')
        + `</div></div>`;
      for (const c of clips.filter((x) => x.start_ms != null && (known.has(laneOf(x)) ? laneOf(x) : (x.track === 'voice' ? `c${x.character_id}` : x.track)) === l.id)) {
        const w = Math.max(4, (span(c) / 1000) * pxPerSec);
        const label = c.track === 'voice' ? `${c.character_name || ''}: ${c.text}` : c.text;
        html += `<div class="clip ${c.status} ${c.locked ? 'locked' : ''} ${selected === c.id ? 'sel' : ''}" data-id="${c.id}" title="${esc(label.slice(0, 300))}"
          style="left:${(c.start_ms / 1000) * pxPerSec}px;width:${w}px;height:${h}px;top:22px;background:${color(c)}">
          ${c.audio_path && w > 24 ? `<canvas data-peaks="${c.id}"></canvas>` : ''}<div class="lbl">${esc(label.slice(0, 120))}</div></div>`;
      }
      html += '</div>';
    }
    html += `<div class="playhead" style="left:${(pos() / 1000) * pxPerSec}px"></div>`;
    inner.innerHTML = html;
    inner.style.width = `${W}px`;
    observePeaks();
    $('#ruler').onclick = (e) => seek(((e.clientX - $('#ruler').getBoundingClientRect().left) / pxPerSec) * 1000);
    const toggle = (set, key) => { set.has(key) ? set.delete(key) : set.add(key); applyTracks(); drawTimeline(); };
    inner.querySelectorAll('[data-mute]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); toggle(trackState.muted, b.dataset.mute); }));
    inner.querySelectorAll('[data-solo]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); toggle(trackState.solo, b.dataset.solo); }));
    // Pan and volume: heard at once while dragging, saved when released (the mix uses them too).
    const laneSet = (laneId, field, value, label) => {
      const l = lanes.find((x) => x.id === laneId); if (!l) return;
      l[field] = value; applyTracks(); if (label) label.textContent = field === 'pan' ? panText(value) : `${value} dB`;
    };
    const saveLane = (laneId, body) => act(null, () => api(`/projects/${projectId}/lanes/${laneId}`, { method: 'PATCH', body }));
    inner.querySelectorAll('[data-pan]').forEach((r) => {
      r.onpointerdown = (e) => e.stopPropagation();
      r.oninput = () => laneSet(r.dataset.pan, 'pan', Number(r.value) / 100, r.nextElementSibling);
      r.onchange = () => saveLane(r.dataset.pan, { pan: Number(r.value) / 100 });
    });
    inner.querySelectorAll('[data-vol]').forEach((r) => {
      r.onpointerdown = (e) => e.stopPropagation();
      r.oninput = () => laneSet(r.dataset.vol, 'gain_db', Number(r.value), r.nextElementSibling);
      r.onchange = () => saveLane(r.dataset.vol, { gain_db: Number(r.value) });
    });
    inner.querySelectorAll('[data-addlane]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); const name = prompt('Name the new row (e.g. where the character stands in that scene):', `${b.dataset.name}: far left`); if (!name) return; act(null, async () => { await api(`/projects/${projectId}/lanes`, { body: { character_id: Number(b.dataset.addlane), name } }); await reloadLanes(); }, 'Row added: select a line and choose this row under "Row (position)"'); }));
    inner.querySelectorAll('[data-dellane]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); if (!confirm('Remove this row? Its lines go back to the character\'s first row.')) return; act(null, async () => { await api(`/projects/${projectId}/lanes/${b.dataset.dellane}`, { method: 'DELETE' }); await reloadLanes(); await reloadClips(); }); }));
  }
  async function reloadLanes() { lanes = await api(`/projects/${projectId}/lanes`); applyTracks(); drawTimeline(); }

  // Waveforms, drawn lazily for clips that scroll into view.
  const peakCache = new Map();
  const io = new IntersectionObserver((entries) => entries.forEach(async (en) => {
    if (!en.isIntersecting) return;
    const cv = en.target; io.unobserve(cv);
    const c = clips.find((x) => String(x.id) === cv.dataset.peaks); if (!c) return;
    // More waveform detail when zoomed in (peaks per second follow the zoom, 40 to 400).
    const ps = Math.min(400, Math.max(40, 2 ** Math.ceil(Math.log2(Math.max(1, pxPerSec)))));
    const key = `${c.id}:${c.audio_path}:${ps}`;
    if (!peakCache.has(key)) peakCache.set(key, api(`/clips/${c.id}/peaks?ps=${ps}`).catch(() => []));
    const pk = await peakCache.get(key);
    // A canvas cannot be wider than about 32,000 pixels; very wide clips are drawn at most 16,384 wide and stretched.
    const r = cv.getBoundingClientRect(); cv.width = Math.min(16384, Math.max(1, Math.round(r.width))); cv.height = Math.max(1, Math.round(r.height));
    const g = cv.getContext('2d'); g.fillStyle = '#fff';
    const n = pk.length; if (!n) return;
    const srcW = c.duration_ms ? Math.max(1, (c.duration_ms / span(c)) * cv.width) : cv.width;
    for (let x = 0; x < cv.width; x++) {
      const v = pk[Math.floor(((x % srcW) / srcW) * n)] || 0;
      const h = v * cv.height * 0.9; g.fillRect(x, (cv.height - h) / 2, 1, h);
    }
  }), { root: tl });
  const observePeaks = () => inner.querySelectorAll('canvas[data-peaks]').forEach((c) => io.observe(c));

  // Select and drag clips.
  inner.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.clip'); if (!el) return;
    const c = clips.find((x) => String(x.id) === el.dataset.id);
    const x0 = e.clientX, left0 = parseFloat(el.style.left); let moved = false;
    el.setPointerCapture(e.pointerId);
    const move = (ev) => { const dx = ev.clientX - x0; if (Math.abs(dx) > 3) moved = true; if (moved) el.style.left = `${Math.max(0, left0 + dx)}px`; };
    const up = async () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up);
      if (!moved) return select(c.id, true);
      const start = Math.round((parseFloat(el.style.left) / pxPerSec) * 1000);
      await act(null, () => api(`/clips/${c.id}`, { method: 'PATCH', body: { start_ms: start, locked: true } }));
      await reloadClips(); select(c.id);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });

  // Right-click a clip (on the timeline or in the script) for every way to redo it.
  const menuAt = (e, idStr) => {
    e.preventDefault();
    const id = Number(idStr); select(id);
    openClipMenu({ clipId: id, x: e.clientX, y: e.clientY, projectId, onChange: async () => { await reloadClips(); select(id); } });
  };
  inner.addEventListener('contextmenu', (e) => { const el = e.target.closest('.clip'); if (el) menuAt(e, el.dataset.id); });
  $('#script').addEventListener('contextmenu', (e) => { const el = e.target.closest('[data-sid]'); if (el) menuAt(e, el.dataset.sid); });

  // Zoom across, keeping the moment under `anchorPx` (a point in the window) where it is.
  const zoomX = (px, anchorPx = tl.clientWidth / 2) => {
    const atMs = ((tl.scrollLeft + anchorPx) / pxPerSec) * 1000;
    pxPerSec = clampX(px); localStorage.setItem('pw.zoom', pxPerSec);
    $('#zoom').value = xToSlider(pxPerSec);
    drawTimeline(); tl.scrollLeft = (atMs / 1000) * pxPerSec - anchorPx;
  };
  const zoomY = (y) => {
    const top = tl.scrollTop / yZoom;
    yZoom = clampY(Math.round(y * 10) / 10); localStorage.setItem('pw.yzoom', yZoom);
    $('#yzoom').value = yZoom;
    drawTimeline(); tl.scrollTop = top * yZoom;
  };
  $('#zoom').oninput = (e) => zoomX(sliderToX(e.target.value));
  $('#yzoom').oninput = (e) => zoomY(Number(e.target.value));
  $('#fit').onclick = () => { zoomX((tl.clientWidth - 40) / (totalMs() / 1000 + 30)); tl.scrollLeft = 0; };
  // Ctrl/⌘ + scroll (and trackpad pinch) zooms across around the pointer; Alt + scroll zooms the height.
  tl.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomX(pxPerSec * Math.exp(-e.deltaY * 0.0025), e.clientX - tl.getBoundingClientRect().left); }
    else if (e.altKey) { e.preventDefault(); zoomY(yZoom * Math.exp(-(e.deltaY || e.deltaX) * 0.002)); }
  }, { passive: false });

  // ------------------------------------------------------------ script pane
  function drawScript() {
    let lastScene = null;
    $('#script').innerHTML = clips.map((c) => {
      const head = c.scene !== lastScene && c.scene_title ? `<h3 style="margin:12px 0 4px">${esc(c.scene_title)}</h3>` : '';
      lastScene = c.scene;
      if (c.track === 'voice') return `${head}<div class="script-line ${selected === c.id ? 'sel' : ''}" data-sid="${c.id}"><span class="who">${esc(c.character_name || '?')}</span> <span class="dir">${esc(c.direction)}</span><div>${esc(c.text)} ${c.status !== 'ready' ? `<span class="pill ${c.status}">${c.status}</span>` : ''}</div></div>`;
      return `${head}<div class="script-line ${c.track}" data-sid="${c.id}">${c.track === 'sfx' ? '🔊' : '🎵'} <i>${esc(c.text)}</i> ${c.status !== 'ready' ? `<span class="pill ${c.status}">${c.status}</span>` : ''}</div>`;
    }).join('') || '<p class="muted">No script yet. Run the "Adapt the script" step first.</p>';
    $('#script').querySelectorAll('[data-sid]').forEach((d) => (d.onclick = () => select(Number(d.dataset.sid), false, true)));
  }

  // ------------------------------------------------------------ inspector
  function select(id, fromTimeline, scrollTo) {
    selected = id;
    inner.querySelectorAll('.clip.sel').forEach((x) => x.classList.remove('sel'));
    inner.querySelector(`.clip[data-id="${id}"]`)?.classList.add('sel');
    const c = clips.find((x) => x.id === id); if (!c) return;
    if (scrollTo && c.start_ms != null) { tl.scrollLeft = (c.start_ms / 1000) * pxPerSec - 80; playhead = c.start_ms; tick(); }
    if (fromTimeline) $('#script').querySelector(`[data-sid="${id}"]`)?.scrollIntoView({ block: 'nearest' });
    drawInspector(c);
  }

  function drawInspector(c) {
    const p = c.params || {};
    const isVoice = c.track === 'voice';
    $('#insp').innerHTML = `
      <div class="row"><h3 class="grow" style="margin:0">${isVoice ? 'Spoken line' : c.track === 'sfx' ? 'Sound effect' : 'Music cue'}</h3><span class="pill ${c.status}">${c.status}</span></div>
      <div class="tiny muted">${esc(c.scene_title)} · at ${fmtTime(c.start_ms)} · ${fmtTime(c.duration_ms)}</div>
      ${c.error ? `<div class="error" style="margin-top:6px">${esc(c.error)}</div>` : ''}
      ${isVoice ? `<label>Character</label><select id="i_char">${cast.map((x) => `<option value="${x.id}" ${x.id === c.character_id ? 'selected' : ''}>${esc(x.name)}${x.voice_name ? '' : ' (no voice)'}</option>`).join('')}</select>` : ''}
      <label>${isVoice ? 'Words' : 'Describe the sound'}</label><textarea id="i_text" style="min-height:${isVoice ? 110 : 70}px">${esc(c.text)}</textarea>
      ${isVoice ? `<label>Direction (how to say it)</label><input id="i_dir" value="${esc(c.direction)}" placeholder="e.g. a furious whisper, then rising to a shout">
        <div class="grid2"><div><label>Emotion</label><select id="i_emo">${EMOTIONS.map((x) => `<option ${x === (c.emotion || '') ? 'selected' : ''} value="${x}">${x || '(none)'}</option>`).join('')}</select></div>
        <div><label>Speed <span id="spv">${p.speed ?? 1}</span></label><input type="range" id="i_speed" min="0.6" max="1.5" step="0.02" value="${p.speed ?? 1}"></div></div>
        <label>Pitch <span id="ptv">${p.pitch ?? 0}</span> (MiniMax voices)</label><input type="range" id="i_pitch" min="-6" max="6" step="1" value="${p.pitch ?? 0}">`
    : `<div class="grid2"><div><label>Length (seconds)</label><input id="i_sec" type="number" min="1" max="600" value="${p.seconds || Math.round((c.duration_ms || 4000) / 1000)}"></div>
        ${c.track === 'music' ? `<div><label>Role</label><select id="i_role">${['theme', 'transition', 'bed', 'sting'].map((r) => `<option ${r === p.role ? 'selected' : ''}>${r}</option>`).join('')}</select></div>`
        : `<div><label>Placement</label><select id="i_place"><option value="foreground" ${c.kind !== 'ambience' ? 'selected' : ''}>foreground</option><option value="background" ${c.kind === 'ambience' ? 'selected' : ''}>background ambience</option></select></div>`}</div>`}
      ${isVoice ? `<label>Row (position on the stage)</label><div class="row"><select id="i_lane" class="grow">${lanes.filter((l) => l.track === 'voice' && l.character_id === c.character_id).map((l) => `<option value="${l.primary ? '' : l.id}" ${laneOf(c) === l.id ? 'selected' : ''}>${esc(l.name)} (${panText(Number(l.pan) || 0)})</option>`).join('')}</select>
        <label class="tiny" style="margin:0"><input type="checkbox" id="i_lanescene" style="width:auto"> all of ${esc(c.character_name || 'this character')}'s lines in this scene</label></div>` : ''}
      ${isVoice ? `<label>Room (this scene: ${esc(p.space || 'small_room')})</label><select id="i_space"><option value="">Same room as the scene</option>${(window.__spaces || []).map((x) => `<option value="${x.key}" ${p.space_override === x.key ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select>` : ''}
      <label>Volume <span id="gv">${c.gain_db || 0}</span> dB</label><input type="range" id="i_gain" min="-24" max="12" step="1" value="${c.gain_db || 0}">
      <div class="row" style="margin-top:12px">
        <button class="primary" id="regen">${isVoice ? 'Re-record' : 'Regenerate'}</button>
        <button id="save">Save</button>
        <button id="hear" ${c.audio_path ? '' : 'disabled'}>▶ Hear</button>
        <label class="btn" style="margin:0">Upload audio<input type="file" id="upl" accept="audio/*" style="display:none"></label>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="sm" id="lock">${c.locked ? 'Unpin position' : 'Pin position'}</button>
        <button class="sm" id="addline">+ Line after</button><button class="sm" id="addsfx">+ Sound after</button><button class="sm" id="addmus">+ Music after</button>
        <button class="sm danger" id="del">Delete</button>
        <button class="sm" id="more" title="Or right-click the clip">More options…</button>
        <button class="sm" id="made" title="Engine, voice, description, accent and settings used for this clip">How this was made</button>
      </div>
      ${(c.takes || []).length ? `<label>Earlier takes</label><div class="takes">${c.takes.map((t, i) => `<div><button class="sm" data-tplay="${i}">▶</button><span class="grow">${new Date(t.at).toLocaleString()} · ${fmtTime(t.duration_ms)}</span><button class="sm" data-trestore="${i}">Use this take</button></div>`).join('')}</div>` : ''}`;
    const v = (s) => $(`#insp ${s}`);
    if (isVoice) {
      v('#i_speed').oninput = (e) => (v('#spv').textContent = e.target.value);
      v('#i_pitch').oninput = (e) => (v('#ptv').textContent = e.target.value);
    }
    v('#i_gain').oninput = (e) => (v('#gv').textContent = e.target.value);
    if (isVoice && v('#i_lane')) v('#i_lane').onchange = (e) => act(null, async () => { await api(`/clips/${c.id}/lane`, { body: { lane: e.target.value || null, scene: v('#i_lanescene').checked } }); await reloadClips(); select(c.id); }, 'Moved; the mix uses this row\'s pan and volume');
    const body = () => {
      const b = { text: v('#i_text').value, gain_db: Number(v('#i_gain').value) };
      if (isVoice) Object.assign(b, { direction: v('#i_dir').value, emotion: v('#i_emo').value || null, character_id: Number(v('#i_char').value), params: { speed: Number(v('#i_speed').value), pitch: Number(v('#i_pitch').value), space_override: v('#i_space').value || null } });
      else b.params = { seconds: Number(v('#i_sec').value), ...(v('#i_role') ? { role: v('#i_role').value } : {}), ...(v('#i_place') ? { placement: v('#i_place').value } : {}) };
      return b;
    };
    v('#save').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}`, { method: 'PATCH', body: { ...body(), relayout: true } }); await reloadClips(); select(c.id); }, 'Saved (the audio is unchanged until you re-record)');
    v('#regen').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}`, { method: 'PATCH', body: { ...body(), regenerate: true } }); await reloadClips(); select(c.id); }, 'Re-recording… it will appear on the timeline in a moment');
    v('#upl').onchange = (e) => act(null, async () => {
      const fd = new FormData(); fd.append('file', e.target.files[0]);
      await api(`/clips/${c.id}/upload`, { body: fd }); await reloadClips(); select(c.id);
    }, 'Uploaded; this take replaces the clip (the old one is kept under earlier takes)');
    v('#hear').onclick = async () => { const b = await loadBuf(c); if (!b) return; if (ctx.state === 'suspended') await ctx.resume(); const s = ctx.createBufferSource(); s.buffer = b; s.connect(ctx.destination); s.start(); };
    v('#lock').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}`, { method: 'PATCH', body: { locked: !c.locked, relayout: true } }); await reloadClips(); select(c.id); });
    v('#del').onclick = (e) => confirm('Delete this clip?') && act(e.target, async () => { await api(`/clips/${c.id}`, { method: 'DELETE' }); selected = null; await reloadClips(); $('#insp').innerHTML = ''; });
    const add = (track) => act(null, async () => {
      const text = prompt(track === 'voice' ? 'Words for the new line:' : track === 'sfx' ? 'Describe the sound effect:' : 'Describe the music:');
      if (!text) return;
      const r = await api(`/projects/${projectId}/clips`, { body: { after_seq: c.seq, track, text, character_id: track === 'voice' ? c.character_id : null, params: track === 'voice' ? {} : { seconds: track === 'sfx' ? 3 : 10, role: track === 'music' ? 'sting' : undefined } } });
      await reloadClips(); select(r.id);
    }, 'Added; generating audio');
    v('#made').onclick = (e) => { const r = e.target.getBoundingClientRect(); openMade({ clipId: c.id, x: r.left - 580, y: r.top - 200 }); };
    v('#more').onclick = (e) => { const r = e.target.getBoundingClientRect(); openClipMenu({ clipId: c.id, x: r.left - 470, y: r.top, projectId, onChange: async () => { await reloadClips(); select(c.id); } }); };
    v('#addline').onclick = () => add('voice'); v('#addsfx').onclick = () => add('sfx'); v('#addmus').onclick = () => add('music');
    $('#insp').querySelectorAll('[data-tplay]').forEach((b) => (b.onclick = () => new Audio(media(c.takes[b.dataset.tplay].audio_path)).play()));
    $('#insp').querySelectorAll('[data-trestore]').forEach((b) => (b.onclick = () => act(b, async () => { await api(`/clips/${c.id}/takes/${b.dataset.trestore}/restore`, { body: {} }); await reloadClips(); select(c.id); })));
  }

  // ------------------------------------------------------------ data refresh
  async function reloadClips() {
    clips = await api(`/projects/${projectId}/clips`);
    drawTimeline(); drawScript();
    const busy = clips.filter((c) => ['pending', 'generating', 'waiting_worker'].includes(c.status)).length;
    const failed = clips.filter((c) => c.status === 'failed').length;
    $('#status').textContent = `${clips.length} clips${busy ? ` · ${busy} generating` : ''}${failed ? ` · ${failed} failed` : ''}`;
  }
  let lastBusySig = '';
  const poll = setInterval(async () => {
    const sig = clips.filter((c) => ['pending', 'generating', 'waiting_worker'].includes(c.status)).map((c) => c.id).join(',');
    if (!sig && !lastBusySig) return;
    lastBusySig = sig;
    const fresh = await api(`/projects/${projectId}/clips`).catch(() => null);
    if (!fresh) return;
    const changed = JSON.stringify(fresh.map((c) => [c.id, c.status, c.audio_path, c.start_ms])) !== JSON.stringify(clips.map((c) => [c.id, c.status, c.audio_path, c.start_ms]));
    if (changed) {
      const scroll = tl.scrollLeft; const focusInInsp = $('#insp').contains(document.activeElement);
      clips = fresh; drawTimeline(); drawScript(); tl.scrollLeft = scroll;
      if (selected && !focusInInsp) { const c = clips.find((x) => x.id === selected); if (c) drawInspector(c); }
      lastBusySig = clips.filter((c) => ['pending', 'generating', 'waiting_worker'].includes(c.status)).map((c) => c.id).join(',');
    }
  }, 3000);

  const doExport = (email) => act(null, async () => { await api(`/projects/${projectId}/export`, { body: { email } }); }, email ? `Mixing; it will be emailed to ${email}` : 'Mixing; the new file will appear on the production page');
  $('#exp').onclick = () => doExport(null);
  $('#expmail').onclick = () => { const e = prompt('Email the finished mix to:', project.settings.email || ''); if (e) doExport(e.trim()); };

  window.__studioCleanup = () => { closeClipMenu(); stop(); clearInterval(poll); io.disconnect(); document.removeEventListener('keydown', onKey); ctx.close(); window.__studioCleanup = null; };
  await reloadClips();
}
