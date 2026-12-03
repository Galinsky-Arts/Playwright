// The clip menu: right-click any clip on the studio timeline (or any line in the script)
// for everything that can be done to it without re-running the production.
//   Spoken line: re-record; new words or direction; fix the character's voice by designing
//   candidates from a corrected description; choose a voice from the library or character
//   bank (for every line of the character, or this line only); earlier takes; upload.
//   Music and effects: swap in an alternative recording kept with the cue; pick again from
//   the public-domain library; search it in your own words; make it with a generator;
//   change the description or length; earlier takes; upload.
import { api, esc, toast, fmtTime, media, act } from './lib.js';

const EMOTIONS = ['', 'neutral', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised'];
// Quick corrections for a voice that came out wrong (each is added to the correction text).
const FIXES = ['A grown adult, not a child', 'Older', 'A younger adult (still a full adult voice)', 'Deeper and heavier', 'Lighter and higher', 'More heroic and commanding', 'More menacing', 'Warmer and gentler', 'Less theatrical, more natural', 'More theatrical and grand', 'Clearly male', 'Clearly female'];

let player = null;
function play(url) { if (player) player.pause(); if (!url) return; player = new Audio(url); player.play().catch((e) => toast(`Could not play: ${e.message}`)); }

function style() {
  if (document.getElementById('cm-style')) return;
  const s = document.createElement('style'); s.id = 'cm-style';
  s.textContent = `.cm { position: fixed; z-index: 60; width: 460px; max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); overflow: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 40px #000a; padding: 14px; }
  .cm h3 { margin: 0; } .cm details { border-top: 1px solid var(--line); padding: 8px 0; } .cm summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
  .cm .opt { display: flex; gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px solid #ffffff0d; } .cm .opt .grow { min-width: 0; }
  .cm .opt .t { overflow-wrap: anywhere; } .cm .opt .tiny.t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .cm .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
  .cm .chips button { font-size: 12px; padding: 4px 8px; } .cm .x { position: absolute; top: 8px; right: 10px; } .cm-back { position: fixed; inset: 0; z-index: 59; }`;
  document.head.appendChild(s);
}

export function closeClipMenu() { document.querySelector('.cm')?.remove(); document.querySelector('.cm-back')?.remove(); if (player) player.pause(); }

// opts: { clipId, x, y, projectId, onChange(clipId) }
export async function openClipMenu({ clipId, x, y, projectId, onChange }) {
  style(); closeClipMenu();
  const back = document.createElement('div'); back.className = 'cm-back'; back.onclick = closeClipMenu;
  const el = document.createElement('div'); el.className = 'cm'; el.innerHTML = '<p class="muted small">Loading options…</p>';
  document.body.append(back, el);
  const place = () => {
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(12, Math.min(x, innerWidth - r.width - 12))}px`;
    el.style.top = `${Math.max(12, Math.min(y, innerHeight - r.height - 12))}px`;
  };
  place();
  // Opening a section or loading results makes the menu taller: keep it on screen.
  const ro = new ResizeObserver(place); ro.observe(el);
  const esc_ = (e) => { if (e.key === 'Escape') { closeClipMenu(); document.removeEventListener('keydown', esc_); } };
  document.addEventListener('keydown', esc_);
  let d;
  try { d = await api(`/clips/${clipId}/menu`); } catch (e) { el.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const done = async (msg) => { if (msg) toast(msg); closeClipMenu(); await onChange?.(clipId); };
  if (d.clip.track === 'voice') voiceMenu(el, d, { projectId, done });
  else soundMenu(el, d, { done });
  el.querySelector('#cm_made').onclick = (e) => { e.preventDefault(); const r = el.getBoundingClientRect(); openMade({ clipId, x: r.left, y: r.top }); };
  place();
}

// ------------------------------------------------------------------ spoken lines
function voiceMenu(el, d, { projectId, done }) {
  const c = d.clip; const ch = d.character || {}; const name = ch.name || 'this character';
  const vc = ch.voice_check;
  const voiceRow = (v, { line = false } = {}) => `<div class="opt" data-v="${v.id}">
      <button class="sm" data-play="${esc(v.sample_path || '')}" ${v.sample_path ? '' : 'disabled'} title="Hear this voice's sample">▶</button>
      <div class="grow"><div class="t">${esc(v.name)}</div><div class="tiny muted t">${esc(v.provider)}${v.used_by?.length ? ` · used by ${esc(v.used_by.slice(0, 3).join(', '))}` : ''}${v.in_cast ? ' · in this cast' : ''}</div></div>
      <button class="sm" data-aud="${v.id}" title="Hear this voice say this line (costs one short line)">Say it</button>
      <button class="sm primary" data-useall="${v.id}" title="All of ${esc(name)}'s lines in this production are recorded again">For ${esc(name)}</button>
      ${line ? '' : `<button class="sm" data-useline="${v.id}" title="This line only">This line</button>${d.sceneLines > 1 ? `<button class="sm" data-usescene="${v.id}" title="${esc(name)}'s ${d.sceneLines} lines in this scene">This scene</button>` : ''}`}</div>`;
  el.innerHTML = `<button class="sm x" id="cm_x">✕</button>
    <h3>${esc(name)}</h3>
    <div class="tiny muted">Spoken line · voice: ${esc(d.voice?.name || 'none')} (${esc(d.voice?.provider || '')}) · ${d.lines} lines in this production · <a href="#" id="cm_made">How this was made</a></div>
    ${d.lineVoice ? `<div class="small" style="margin-top:6px">This line has its own voice: <b>${esc(d.lineVoice.name)}</b> <button class="sm" id="cm_clearline">Back to ${esc(name)}'s voice</button></div>` : ''}
    ${vc && vc.matches === false ? `<div class="small" style="margin-top:6px;color:var(--gold2)">Voice check heard: ${esc(vc.perceived_sex || '')}, about ${esc(vc.perceived_age_years ?? '?')}${vc.sounds_like_child ? ', a child' : ''}. ${esc((vc.problems || []).join('; '))}</div>` : ''}
    <div class="small" style="margin:10px 0 4px">Re-record in the same voice:</div>
    <div class="row" style="margin:0 0 10px">
      <button class="primary" data-rerec="line">Just this line</button>
      ${d.sceneLines > 1 ? `<button data-rerec="scene">${esc(name)}'s ${d.sceneLines} lines in this scene</button>` : ''}
      <button data-rerec="character">All ${d.lines} of ${esc(name)}'s lines</button>
    </div>
    <div class="row" style="margin:0 0 10px">
      <button id="cm_hear" ${d.voice?.sample_path ? '' : 'disabled'}>▶ Voice sample</button>
      <label class="btn" style="margin:0">Upload audio<input type="file" id="cm_upl" accept="audio/*" style="display:none"></label>
    </div>
    <details><summary>Change the words or direction</summary>
      <label>Words</label><textarea id="cm_text" style="min-height:80px">${esc(c.text)}</textarea>
      <label>Direction (how to say it)</label><input id="cm_dir" value="${esc(c.direction || '')}" placeholder="e.g. quiet fury, then breaking into a shout">
      <div class="row"><div class="grow"><label>Emotion</label><select id="cm_emo">${EMOTIONS.map((x) => `<option ${x === (c.emotion || '') ? 'selected' : ''} value="${x}">${x || '(none)'}</option>`).join('')}</select></div>
      <div class="grow"><label>Speed <span id="cm_spv">${c.params.speed ?? 1}</span></label><input type="range" id="cm_speed" min="0.6" max="1.5" step="0.02" value="${c.params.speed ?? 1}"></div></div>
      <button class="primary" id="cm_rerec2" style="margin-top:8px">Re-record with these changes</button>
    </details>
    <details ${vc && vc.matches === false ? 'open' : ''}><summary>Fix ${esc(name)}'s voice (design new options)</summary>
      <p class="tiny muted">Say what is wrong; new voices are designed from the description plus your correction, and you choose one after hearing them. Nothing changes until you choose. Each design costs a little with paid providers.</p>
      <div class="chips">${FIXES.map((f) => `<button data-fix="${esc(f)}">${esc(f)}</button>`).join('')}</div>
      <label>Correction</label><textarea id="cm_corr" style="min-height:54px" placeholder="e.g. A grown man of about 25, a young hero: a full adult baritone, never a child">${esc(vc && vc.matches === false ? vc.correction || '' : '')}</textarea>
      <details><summary class="small">The voice description (edit if you like)</summary><textarea id="cm_brief" style="min-height:90px">${esc(ch.voice_brief || ch.description || '')}</textarea></details>
      <div class="row"><div class="grow"><label>Design with</label><select id="cm_prov">${d.designProviders.map((p) => `<option value="${p.key}" ${p.available ? '' : 'disabled'} ${p.key === d.defaultDesign ? 'selected' : ''}>${esc(p.label)}${p.available ? '' : ` (needs ${esc(p.needs)})`}</option>`).join('')}</select></div>
      <div><label>Options</label><select id="cm_n"><option>1</option><option>2</option><option selected>3</option></select></div></div>
      <button class="primary" id="cm_design" style="margin-top:8px">Design voices to choose from</button>
      <div id="cm_cands"></div>
    </details>
    ${d.voice?.sample_path && d.gpuEngines?.length ? `<details><summary>Perform ${esc(name)}'s voice on your GPU worker (free)</summary>
      <p class="tiny muted">The current voice's sample becomes the reference: Chatterbox or Dia speaks every line in that voice, free and unlimited, once your worker runs (Kaggle, Colab or your own GPU). ${d.gpu?.enabled ? `Worker: ${d.gpu.lastSeen ? `last seen ${new Date(d.gpu.lastSeen).toLocaleTimeString()}` : 'not seen since the server started'}; ${d.gpu.queued} lines queued.` : 'The worker is not enabled yet (TTS_WORKER_TOKEN).'}</p>
      <div class="row">${d.gpuEngines.map((g) => `<button class="sm" data-gpu="${g.key}" ${g.available ? '' : 'disabled'}>Make a ${esc(g.key === 'dia' ? 'Dia' : 'Chatterbox')} version</button>`).join('')}</div>
      <div id="cm_gpu"></div></details>` : ''}
    <details><summary>Choose a voice from the library or character bank</summary>
      <input id="cm_vf" placeholder="Filter by name, provider or character" style="margin:6px 0">
      <div id="cm_vlist"></div>
    </details>
    ${c.takes.length ? `<details><summary>Earlier takes (${c.takes.length})</summary>${c.takes.map((t, i) => `<div class="opt"><button class="sm" data-play="${esc(t.audio_path)}">▶</button><span class="grow small">${new Date(t.at).toLocaleString()} · ${fmtTime(t.duration_ms)}</span><button class="sm" data-take="${i}">Use this take</button></div>`).join('')}</details>` : ''}`;
  const $ = (s) => el.querySelector(s);
  const list = () => {
    const f = $('#cm_vf').value.toLowerCase();
    const vs = d.voices.filter((v) => !f || `${v.name} ${v.provider} ${(v.used_by || []).join(' ')} ${v.description || ''}`.toLowerCase().includes(f)).slice(0, 60);
    $('#cm_vlist').innerHTML = vs.map((v) => voiceRow(v)).join('') || '<p class="muted small">No voices match.</p>';
  };
  list(); $('#cm_vf').oninput = list;
  $('#cm_x').onclick = closeClipMenu;
  $('#cm_speed').oninput = (e) => ($('#cm_spv').textContent = e.target.value);
  $('#cm_hear').onclick = () => play(media(d.voice?.sample_path));
  el.querySelectorAll('[data-rerec]').forEach((b) => (b.onclick = () => {
    const scope = b.dataset.rerec; const n = scope === 'scene' ? d.sceneLines : scope === 'character' ? d.lines : 1;
    if (n > 1 && !confirm(`Re-record ${n} lines in the same voice? Each line's current audio is kept as an earlier take.`)) return;
    act(b, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { scope } }); await done(n > 1 ? `Re-recording ${n} lines` : 'Re-recording this line'); });
  }));
  $('#cm_rerec2').onclick = (e) => act(e.target, async () => {
    await api(`/clips/${c.id}/regenerate-with`, { body: { text: $('#cm_text').value, direction: $('#cm_dir').value, emotion: $('#cm_emo').value || null, speed: Number($('#cm_speed').value) } });
    await done('Re-recording with your changes');
  });
  if ($('#cm_clearline')) $('#cm_clearline').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { voice_id: null } }); await done(`Re-recording in ${name}'s voice`); });
  $('#cm_upl').onchange = (e) => act(null, async () => { const fd = new FormData(); fd.append('file', e.target.files[0]); await api(`/clips/${c.id}/upload`, { body: fd }); await done('Uploaded; the old audio is kept under earlier takes'); });
  el.querySelectorAll('[data-fix]').forEach((b) => (b.onclick = () => { const t = $('#cm_corr'); t.value = [t.value.trim(), b.dataset.fix].filter(Boolean).join('; '); }));
  $('#cm_design').onclick = (e) => act(e.target, async () => {
    $('#cm_cands').innerHTML = '<p class="small muted">Designing… this can take a minute per voice.</p>';
    const r = await api(`/characters/${ch.id}/voice-candidates`, { body: { provider: $('#cm_prov').value, brief: $('#cm_brief').value, correction: $('#cm_corr').value, count: Number($('#cm_n').value) } });
    d.voices.unshift(...r.voices);
    $('#cm_cands').innerHTML = `<p class="small" style="margin:8px 0 0">Hear each, then choose one:</p>${r.voices.map((v) => voiceRow(v)).join('')}${r.errors.length ? `<p class="tiny muted">${r.errors.length} could not be designed: ${esc(r.errors[0])}</p>` : ''}`;
  });
  // One handler for every voice row, wherever it is.
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.play !== undefined && b.dataset.play) return play(media(b.dataset.play));
    if (b.dataset.aud) return act(b, async () => {
      const r = await api(`/voices/${b.dataset.aud}/audition`, { body: { text: c.text, direction: c.direction, emotion: c.emotion } });
      if (r.sample_path) return play(media(r.sample_path));
      // A GPU voice: wait for the worker (up to five minutes).
      toast('Queued for your GPU worker; it plays as soon as it is spoken');
      for (let i = 0; i < 100; i++) {
        await new Promise((ok) => setTimeout(ok, 3000));
        const j = await api(`/tts-jobs/${r.job}`);
        if (j.status === 'done') return play(media(j.result_path));
        if (j.status === 'failed') throw new Error(j.error || 'the worker could not speak it');
      }
      throw new Error('The GPU worker has not answered: is it running?');
    });
    if (b.dataset.gpu) return act(b, async () => {
      const v = await api(`/characters/${ch.id}/gpu-voice`, { body: { engine: b.dataset.gpu } });
      d.voices.unshift(v);
      $('#cm_gpu').innerHTML = `<p class="small" style="margin:8px 0 0">Made. Hear it say this line, then choose:</p>${voiceRow(v)}`;
    });
    if (b.dataset.useall) {
      if (!confirm(`Use this voice for ${name}? All ${d.lines} of ${name}'s lines in this production will be recorded again.`)) return;
      return act(b, async () => { const r = await api(`/characters/${ch.id}/use-voice`, { body: { voice_id: Number(b.dataset.useall), project_id: projectId } }); await done(`New voice for ${name}; re-recording ${r.rerecording} lines`); });
    }
    if (b.dataset.useline) return act(b, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { voice_id: Number(b.dataset.useline) } }); await done('Re-recording this line in that voice'); });
    if (b.dataset.usescene) return act(b, async () => { const r = await api(`/clips/${c.id}/regenerate-with`, { body: { voice_id: Number(b.dataset.usescene), scope: 'scene' } }); await done(`Re-recording ${r.count} lines of this scene in that voice`); });
    if (b.dataset.take) return act(b, async () => { await api(`/clips/${c.id}/takes/${b.dataset.take}/restore`, { body: {} }); await done('Earlier take restored'); });
  });
}

// ------------------------------------------------------------------ music and sound effects
function soundMenu(el, d, { done }) {
  const c = d.clip; const isMusic = c.track === 'music';
  const what = isMusic ? 'music cue' : c.kind === 'ambience' ? 'background ambience' : 'sound effect';
  const rec = (r, i, tag) => `<div class="opt"><button class="sm" data-prev="${tag}:${i}" title="Preview the original recording">▶</button>
      <div class="grow"><div class="t">${esc(r.title || 'Untitled')}</div><div class="tiny muted t">${esc(r.source || '')}${r.year ? `, ${esc(r.year)}` : ''}${r.duration ? ` · ${Math.round(r.duration)} s` : ''} · ${esc(r.license || '')}${r.artist ? ` · ${esc(r.artist)}` : ''}</div></div>
      <button class="sm primary" data-use="${tag}:${i}" title="Cut to ${Math.round(d.seconds)} s and swap in now">Use</button></div>`;
  const lists = { alt: d.alternatives || [], search: [] };
  el.innerHTML = `<button class="sm x" id="cm_x">✕</button>
    <h3>${isMusic ? 'Music' : 'Sound'}: ${esc(c.text.slice(0, 60))}${c.text.length > 60 ? '…' : ''}</h3>
    <div class="tiny muted">${esc(what)} · ${Math.round(d.seconds)} s · source: ${esc(d.source === 'commons' ? 'public-domain library' : (d.generators.find((g) => g.key === d.source)?.label || d.source))} · <a href="#" id="cm_made">How this was made</a></div>
    ${d.credit ? `<div class="small" style="margin-top:6px">Now: <b>${esc(d.credit.title || '')}</b> <span class="muted">${esc(d.credit.source || '')} · ${esc(d.credit.license || '')}</span>${d.credit.url ? ` <a href="${esc(d.credit.url)}" target="_blank" rel="noopener">page</a>` : ''}</div>` : ''}
    ${d.sameCues > 1 ? `<div class="small" style="margin-top:8px">Apply changes to: <select id="cm_scope" style="width:auto;display:inline-block;padding:4px 8px"><option value="line">just this cue</option><option value="same">all ${d.sameCues} cues with this description</option></select></div>` : ''}
    <div class="row" style="margin:10px 0">
      <button class="primary" id="cm_again">${d.source === 'commons' ? 'Pick again from the library' : 'Generate again'}</button>
      ${d.source !== 'commons' ? '<button id="cm_lib">Use the library instead</button>' : ''}
      <label class="btn" style="margin:0">Upload audio<input type="file" id="cm_upl" accept="audio/*" style="display:none"></label>
    </div>
    <details open><summary>Alternatives ready to swap in (${lists.alt.length})</summary>
      <div id="cm_alts">${lists.alt.length ? lists.alt.map((r, i) => rec(r, i, 'alt')).join('') : '<p class="small muted">None kept with this cue yet (it was made before alternatives were saved, or by a generator).</p>'}</div>
      <button class="sm" id="cm_find" style="margin-top:6px">Find ${lists.alt.length ? 'fresh' : ''} alternatives in the library</button>
    </details>
    <details><summary>Search the library in your own words</summary>
      <div class="row" style="margin:6px 0"><input id="cm_q" class="grow" placeholder="${isMusic ? 'e.g. Handel overture, fife and drum, harpsichord minuet' : 'e.g. sword clash, crowd riot, sea waves'}"><button id="cm_go">Search</button></div>
      <div id="cm_res"></div>
    </details>
    <details><summary>Make it with a generator</summary>
      <label>Generator</label><select id="cm_gen">${d.generators.map((g) => `<option value="${g.key}" ${g.available ? '' : 'disabled'} ${g.key === d.source ? 'selected' : ''}>${esc(g.label)}${g.available ? '' : ` (needs ${esc(g.needs)})`}</option>`).join('') || '<option disabled>No generator is connected</option>'}</select>
      <label>Description</label><textarea id="cm_desc" style="min-height:70px">${esc(c.text)}</textarea>
      <label>Length (seconds)</label><input id="cm_sec" type="number" min="1" max="600" value="${c.params.seconds || Math.round(d.seconds)}">
      <p class="tiny muted">Generators are paid; the library is free.</p>
      <button class="primary" id="cm_make">Generate</button>
    </details>
    <details><summary>Change the description or length (same source)</summary>
      <label>Description</label><textarea id="cm_desc2" style="min-height:70px">${esc(c.text)}</textarea>
      <label>Length (seconds)</label><input id="cm_sec2" type="number" min="1" max="600" value="${c.params.seconds || Math.round(d.seconds)}">
      <button class="primary" id="cm_redo" style="margin-top:8px">${d.source === 'commons' ? 'Find a new recording' : 'Generate again'}</button>
    </details>
    ${c.takes.length ? `<details><summary>Earlier versions (${c.takes.length})</summary>${c.takes.map((t, i) => `<div class="opt"><button class="sm" data-play="${esc(t.audio_path)}">▶</button><span class="grow small">${esc(t.credit?.title || new Date(t.at).toLocaleString())} · ${fmtTime(t.duration_ms)}</span><button class="sm" data-take="${i}">Use</button></div>`).join('')}</details>` : ''}`;
  const $ = (s) => el.querySelector(s);
  $('#cm_x').onclick = closeClipMenu;
  const get = (key) => { const [tag, i] = key.split(':'); return lists[tag][Number(i)]; };
  const scope = () => $('#cm_scope')?.value || 'line';
  $('#cm_again').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { scope: scope() } }); await done(d.source === 'commons' ? 'Choosing another recording' : 'Generating again'); });
  if ($('#cm_lib')) $('#cm_lib').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { provider: null, scope: scope() } }); await done('Finding a recording in the library'); });
  $('#cm_upl').onchange = (e) => act(null, async () => { const fd = new FormData(); fd.append('file', e.target.files[0]); await api(`/clips/${c.id}/upload`, { body: fd }); await done('Uploaded; the old audio is kept under earlier versions'); });
  $('#cm_find').onclick = (e) => act(e.target, async () => {
    $('#cm_alts').innerHTML = '<p class="small muted">Searching the archives…</p>';
    lists.alt = await api(`/clips/${c.id}/alternatives`, { body: {} });
    $('#cm_alts').innerHTML = lists.alt.map((r, i) => rec(r, i, 'alt')).join('') || '<p class="small muted">Nothing found.</p>';
  });
  const search = (e) => act(e?.target, async () => {
    const qv = $('#cm_q').value.trim(); if (!qv) return;
    $('#cm_res').innerHTML = '<p class="small muted">Searching…</p>';
    lists.search = await api(`/clips/${c.id}/alternatives`, { body: { query: qv } });
    $('#cm_res').innerHTML = lists.search.map((r, i) => rec(r, i, 'search')).join('') || '<p class="small muted">Nothing found; try plainer words.</p>';
  });
  $('#cm_go').onclick = search; $('#cm_q').onkeydown = (e) => { if (e.key === 'Enter') search(); };
  $('#cm_make').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { provider: $('#cm_gen').value, text: $('#cm_desc').value, seconds: Number($('#cm_sec').value), scope: scope() } }); await done('Generating'); });
  $('#cm_redo').onclick = (e) => act(e.target, async () => { await api(`/clips/${c.id}/regenerate-with`, { body: { text: $('#cm_desc2').value, seconds: Number($('#cm_sec2').value), scope: scope() } }); await done('Working on it'); });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.play) return play(media(b.dataset.play));
    if (b.dataset.prev) return act(b, async () => { const r = get(b.dataset.prev); play(r.url || (await api('/library/preview-url', { body: { candidate: r } })).url); });
    if (b.dataset.use) return act(b, async () => { await api(`/clips/${c.id}/use-recording`, { body: { candidate: get(b.dataset.use), scope: scope() } }); await done('Swapped in; the previous recording is kept under earlier versions'); });
    if (b.dataset.take) return act(b, async () => { await api(`/clips/${c.id}/takes/${b.dataset.take}/restore`, { body: {} }); await done('Earlier version restored'); });
  });
}

// ------------------------------------------------------------------ how this was made
const row = (k, v) => (v === undefined || v === null || v === '' ? '' : `<tr><td class="muted" style="vertical-align:top;padding:3px 10px 3px 0;white-space:nowrap">${esc(k)}</td><td style="padding:3px 0">${v}</td></tr>`);
const txt = (v) => esc(String(v ?? ''));
const long = (v) => (v ? `<div style="white-space:pre-wrap;max-height:180px;overflow:auto">${txt(v)}</div>` : '');
export async function openMade({ clipId, x, y }) {
  style(); closeClipMenu();
  const back = document.createElement('div'); back.className = 'cm-back'; back.onclick = closeClipMenu;
  const el = document.createElement('div'); el.className = 'cm'; el.style.width = '560px'; el.innerHTML = '<p class="muted small">Loading…</p>';
  document.body.append(back, el);
  const place = () => { const r = el.getBoundingClientRect(); el.style.left = `${Math.max(12, Math.min(x, innerWidth - r.width - 12))}px`; el.style.top = `${Math.max(12, Math.min(y, innerHeight - r.height - 12))}px`; };
  place(); new ResizeObserver(place).observe(el);
  const onKey = (e) => { if (e.key === 'Escape') { closeClipMenu(); document.removeEventListener('keydown', onKey); } };
  document.addEventListener('keydown', onKey);
  let d; try { d = await api(`/clips/${clipId}/made`); } catch (e) { el.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const m = d.made || {}; const v = d.voice || {}; const spec = v.spec || {}; const a = d.accent || {}; const ch = d.character || {}; const j = d.job; const pr = d.production || {};
  const when = (t) => (t ? new Date(t).toLocaleString() : '');
  el.innerHTML = `<button class="sm x" id="mk_x">✕</button><h3>How this was made</h3>
    <div class="tiny muted">${d.clip.track === 'voice' ? `Spoken line · ${txt(ch.name)}` : d.clip.track === 'music' ? 'Music cue' : 'Sound effect'} · ${txt(d.clip.status)}${d.clip.takes ? ` · ${d.clip.takes} earlier take(s)` : ''}</div>
    ${d.made ? '' : `<p class="small" style="color:var(--gold2)">This clip was made before the app recorded how each clip is made, so this shows the voice its character has now; it may not be the one that recorded it.</p>`}
    ${d.clip.error ? `<div class="error small">${txt(d.clip.error)}</div>` : ''}
    <table class="small" style="width:100%;border-collapse:collapse">
    ${d.clip.track === 'voice' ? `
      ${row('Made', txt(when(m.at)))}
      ${row('Engine', txt(m.provider || v.provider) + (m.model && m.model !== (m.provider || v.provider) ? ` · model ${txt(m.model)}` : ''))}
      ${row('Voice', `${txt(m.voice_name || v.name)}${v.origin ? ` <span class="muted">(${txt(v.origin)}${v.created_at ? `, ${when(v.created_at)}` : ''})</span>` : ''}${v.sample_path ? ` <button class="sm" id="mk_sample">▶ sample</button>` : ''}${m.line_voice ? ' <span class="pill">this line only</span>' : ''}`)}
      ${row('Reference recording', spec.ref ? `${txt(spec.ref)}${spec.from ? ` <span class="muted">(designed with ${txt(spec.from)})</span>` : ''} <button class="sm" id="mk_ref">▶</button>` : '')}
      ${row('Built-in voice', txt(spec.name || m.stock_voice))}
      ${row('Blended from', spec.blend ? `${spec.blend.sources.map((x) => `<b>${txt(x.name)}</b>${x.why ? ` <span class="muted">(${txt(x.why)})</span>` : ''}`).join('<br>')}${(() => { const r = (spec.blend.rounds || []).slice(-1)[0]; const r2 = (spec.blend.rounds || [])[(spec.blend.best_round || spec.blend.rounds.length) - 1] || r; return r2 ? `<br><span class="muted">${spec.blend.rounds.length} rounds; kept round ${spec.blend.best_round || spec.blend.rounds.length}: recognition of each source ${r2.recognition.map((x) => `${Math.round(x * 100)}%`).join(', ')}${(r2.like_other_characters || []).length ? `; like other characters ${r2.like_other_characters.map((x) => `${Math.round(x * 100)}%`).join(', ')}` : ''}</span>${spec.blend.reached === false ? '<br><span style="color:var(--gold2)">Did not get under 50%: too few library voices fit this character.</span>' : ''}` : ''; })()}` : '')}
      ${row('Worker', m.worker ? `${txt(m.worker)}${m.attempts ? `, attempt ${m.attempts}` : ''}` : '')}
      ${row('Text sent', long(m.sent_text))}
      ${row('Direction', txt(m.direction ?? d.clip.direction))}
      ${row('Emotion', txt(m.emotion ?? d.clip.emotion))}
      ${row('Speed', txt(m.speed))}
      ${row('Accent tag', txt(m.accent_tag || ch.accent_tag))}
      ${row('Accent method', txt(m.accent_method || pr.realization?.method || pr.accentMethod))}
      ${row('Who (research)', txt(a.identity))}
      ${row('Accent (research)', long(a.description))}
      ${row('Voice description sent to the designer', long(v.description))}
      ${row('Character voice brief now', v.description === ch.voice_brief ? '' : long(ch.voice_brief))}
      ${row('Voice check', ch.voice_check ? `${ch.voice_check.matches ? '✓ fits' : '✗ did not fit'}: heard ${txt(ch.voice_check.perceived_sex)}, about ${txt(ch.voice_check.perceived_age_years)}${ch.voice_check.accent_heard ? `, ${txt(ch.voice_check.accent_heard)}` : ''}${ch.voice_check.accent_region_heard ? ` (${txt(ch.voice_check.accent_region_heard)})` : ''}${(ch.voice_check.problems || []).length ? `. ${txt(ch.voice_check.problems.join('; '))}` : ''}` : '<span class="muted">not checked</span>')}`
    : `
      ${row('Made', txt(when(m.at)))}
      ${row('Source', txt(m.provider || d.sound?.source) + (m.chosen_in_studio ? ' <span class="pill">chosen in the studio</span>' : ''))}
      ${row('Recording', d.sound?.credit ? `<b>${txt(d.sound.credit.title)}</b> ${txt(d.sound.credit.artist || '')}<br><span class="muted">${txt(d.sound.credit.source)} · ${txt(d.sound.credit.license)}</span>${d.sound.credit.url ? ` · <a href="${txt(d.sound.credit.url)}" target="_blank" rel="noopener">page</a>` : ''}` : '')}
      ${row('Prompt', long(m.prompt || d.clip.text))}
      ${row('Reworded prompt', long(m.rewritten_prompt))}
      ${row('Length', m.seconds ? `${txt(m.seconds)} s${m.loop ? ', looped' : ''}` : '')}`}
      ${row('GPU worker job', j ? `#${j.id} ${txt(j.engine)} · ${txt(j.status)}${j.worker ? ` by ${txt(j.worker)}` : ''} · ${j.attempts} attempt(s)${j.error ? `<br><span class="muted">${txt(j.error)}</span>` : ''}` : '')}
      ${row('Production settings', `voices: ${txt(pr.voiceProvider)} · accent: ${txt(pr.realization?.label || pr.accentMethod)} · acting: ${txt(pr.intensity)} · radio sound: ${txt(pr.radioVoice || 'none')} · writing: ${txt(pr.llmProvider)}`)}
    </table>`;
  el.querySelector('#mk_x').onclick = closeClipMenu;
  if (el.querySelector('#mk_sample')) el.querySelector('#mk_sample').onclick = () => play(media(v.sample_path));
  if (el.querySelector('#mk_ref')) el.querySelector('#mk_ref').onclick = () => play(media(spec.ref));
}
