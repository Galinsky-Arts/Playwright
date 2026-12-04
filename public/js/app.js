import { api, esc, toast, fmtTime, media, ago, act, meta } from './lib.js';
import { renderStudio } from './studio.js';
import * as charts from './charts.js';

const app = document.getElementById('app');
let pollTimer = null;
const stopPoll = () => { clearInterval(pollTimer); pollTimer = null; };

// ------------------------------------------------------------------ drafts
// Text typed into any box is kept in this browser until it is saved, so a refresh, a
// page redraw or leaving the page never loses it. A draft is dropped once the page
// shows the same text from the server (it was saved), or when it is emptied.
const DRAFT = 'pw-draft:';
const draftable = (el) => el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ['text', 'search', 'email', 'url', 'number', ''].includes(el.type)))
  && (el.id || el.name) && !(location.hash || '').startsWith('#/studio') && !el.closest('[data-nodraft]');
const draftKey = (el) => `${DRAFT}${(location.hash || '#/').split('?')[0]}:${el.id || el.name}`;
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* full or blocked */ } }, del: (k) => { try { localStorage.removeItem(k); } catch { /* blocked */ } } };
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!draftable(el) || el.dataset.restoring) return;
  el.dataset.dirty = '1';
  el.value ? store.set(draftKey(el), el.value) : store.del(draftKey(el));
});
function restoreDrafts(root = app) {
  root.querySelectorAll('textarea, input').forEach((el) => {
    if (!draftable(el)) return;
    const v = store.get(draftKey(el));
    if (v == null) return;
    if (v === el.value) { store.del(draftKey(el)); return; } // the server already has it
    el.value = v; el.dataset.dirty = '1'; el.classList.add('restored');
    el.dataset.restoring = '1'; el.dispatchEvent(new Event('input', { bubbles: true })); delete el.dataset.restoring;
  });
}
function clearDrafts(hash) {
  const pre = `${DRAFT}${hash}:`;
  try { Object.keys(localStorage).filter((k) => k.startsWith(pre)).forEach((k) => localStorage.removeItem(k)); } catch { /* blocked */ }
}
window.addEventListener('pw:saved', () => document.querySelectorAll('[data-dirty]').forEach((el) => { delete el.dataset.dirty; }));
// Any page that draws itself restores its drafts right after.
new MutationObserver(() => { clearTimeout(restoreDrafts.t); restoreDrafts.t = setTimeout(() => restoreDrafts(app), 30); }).observe(app, { childList: true, subtree: true });

async function route() {
  stopPoll();
  window.__studioCleanup?.();
  app.classList.remove('wide');
  const [, page, id] = (location.hash || '#/').slice(1).split('/');
  const s = await api('/session').catch(() => ({ authed: false }));
  if (!s.authed) return renderLogin();
  try {
    if (page === 'project') return await renderProject(Number(id));
    if (page === 'studio') { app.classList.add('wide'); return await renderStudio(app, Number(id)); }
    if (page === 'voices') return await renderVoices();
    if (page === 'characters') return await renderCharacters();
    if (page === 'methods') return await renderMethods(id ? Number(id) : null);
    if (page === 'morals') return await renderMorals();
    if (page === 'licences') return await renderLicences();
    if (page === 'costs') return await renderCosts();
    if (page === 'chatgpt' || page === 'monitor') return await renderChatGPT();
    if (page === 'logins') return await renderLogins();
    return await renderHome();
  } catch (e) { app.innerHTML = `<div class="card error">${esc(e.message)}</div>`; }
}
window.addEventListener('hashchange', route);
route();

// ------------------------------------------------------------------ login
// Playwrights are listed by surname ("Ibsen, Henrik"); suffixes like "Jr." stay with the first names.
const NAME_SUFFIX = /^(jr|sr|ii|iii|iv|v|esq|phd|md)\.?$/i;
function surnameFirst(name) {
  const w = String(name || '').trim().split(/\s+/).filter(Boolean);
  const suf = [];
  while (w.length > 1 && NAME_SUFFIX.test(w[w.length - 1])) suf.unshift(w.pop());
  if (w.length < 2) return [...w, ...suf].join(' ');
  return `${w[w.length - 1]}, ${[...w.slice(0, -1), ...suf].join(' ')}`;
}
const surnameLetter = (name) => (surnameFirst(name).normalize('NFD').replace(/[̀-ͯ]/g, '')[0] || '#').toUpperCase();

function renderLogin() {
  app.innerHTML = `<div class="card" style="max-width:380px;margin:60px auto">
    <h2>Sign in</h2><form id="lf"><label>Password</label><input type="password" name="password" autofocus>
    <div style="margin-top:12px"><button class="primary">Enter</button></div></form></div>`;
  app.querySelector('#lf').onsubmit = async (e) => {
    e.preventDefault();
    await act(null, () => api('/login', { body: { password: e.target.password.value } }));
    location.hash = '#/'; route();
  };
}

// ------------------------------------------------------------------ home
// The generator options shown with each step on the new-production page.
function stepOptions(k, kind, m, d) {
  const sel = (id, list, cur) => `<select id="${id}" style="width:auto;max-width:100%">${list.map((p) => `<option value="${p.key}" ${p.key === cur ? 'selected' : ''} ${p.available === false ? 'disabled' : ''}>${esc(p.label)}${p.available === false ? ` (needs ${esc(p.needs || 'a key')})` : ''}${p.key === cur ? ' — default' : ''}</option>`).join('')}</select>`;
  const wrap = (html) => `<div class="step-opts">${html}</div>`;
  if (k === 'dialect') return wrap(`<label class="inline">Accent method</label>${sel('accentMethod', [
    { key: 'auto', label: 'Most accurate the voice engine supports (else closest British accent)' },
    { key: 'described_fallback', label: 'Closest living accent of the same community, described per speech tier' },
    { key: 'phoneme_tts', label: 'IPA phoneme tags (needs an engine that obeys them)' },
    { key: 'coached_sts', label: 'Coached guide recordings + speech-to-speech (you upload a guide per line)' }], d.accentMethod || 'auto')}
    <label class="inline"><input type="checkbox" id="dialectReview"> Pause for a linguist's review of the specification</label>`);
  if (k === 'cast') return wrap(`<label class="inline">Voice generator</label>${sel('voiceProvider', m.voiceProviders, d.voiceProvider)}
    <label class="inline" title="Used for a character when no blend can be made (too few fitting library voices left)">If a blend can't be made</label><select id="blendFallback" style="width:auto">${[['fish', 'Fish Audio Drama 3 — default'], ['chatterbox', 'Chatterbox'], ['dia', 'Dia'], ['orpheus', 'Orpheus']].map(([k2, l]) => `<option value="${k2}" ${k2 === (d.blendFallback || 'fish') ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <label class="inline">Old-time radio sound in the voice</label><select id="radioVoice" style="width:auto"><option value="none" selected>None: clean voices — default</option><option value="announcer">Announcer only</option><option value="all">Every character</option></select>
    <label class="inline"><input type="checkbox" id="reuse" checked> Reuse voices already in the character bank</label>`);
  if (k === 'voicecheck') return wrap('<span class="tiny muted">Listener: Google Gemini (hears each voice sample)</span>');
  if (k === 'perform') return wrap(`<label class="inline">Performance</label><select id="intensity" style="width:auto">${['auto', 'restrained', 'natural', 'dramatic', 'over the top'].map((x) => `<option ${x === 'auto' ? 'selected' : ''} value="${x}">${x === 'auto' ? 'From my description' : x}</option>`).join('')}</select>`);
  // If the public-domain library has nothing that fits a cue: leave it silent (free) or make it with a generator (paid).
  const fallback = (id, list, cur) => sel(id, [{ key: '', label: 'Leave the cue silent (free)' }, ...list.filter((p) => p.key !== 'commons')], cur || '');
  if (k === 'sfx') return wrap(`<label class="inline">Sound effects from</label>${sel('sfxProvider', m.sfxProviders, d.sfxProvider)}
    <label class="inline">If the library has nothing that fits</label>${fallback('sfxFallback', m.sfxProviders, d.sfxFallback)}
    <label class="inline"><input type="checkbox" id="sfx" ${d.sfx ? 'checked' : ''}> Include sound effects</label>`);
  if (k === 'music') return wrap(`<label class="inline">Music from</label>${sel('musicProvider', m.musicProviders, d.musicProvider)}
    <label class="inline">If the library has nothing that fits</label>${fallback('musicFallback', m.musicProviders, d.musicFallback)}
    <label class="inline"><input type="checkbox" id="music" ${d.music ? 'checked' : ''}> Include music</label>`);
  if (k === 'mix' || k === 'master') return wrap('<span class="tiny muted">No post-processing: every clip goes into the file exactly as generated.</span>');
  return '';
}

async function renderHome() {
  const [m, projects] = await Promise.all([meta(), api('/projects')]);
  let kind = localStorage.getItem('pw.kind') || 'radio_play';
  let mode = localStorage.getItem('pw.mode') || 'adapt';
  let suggestions = null; // method recommendations for the current request
  let chosen = []; // method ids picked for a written work (none = the house method)
  let auto = new Set(); // ids chosen by the suggester, replaced when the description changes
  let suggestTimer = null, suggestedFor = '', suggesting = false;
  // Once the description is written (and again when it changes a lot), suggest the playwrights
  // whose own plays are most like it. Picks the user made by hand stay.
  const autoSuggest = async (force) => {
    const pv = app.querySelector('#prompt')?.value.trim() || '';
    if (mode !== 'write' || pv.length < 30 || (pv === suggestedFor && !force) || !methods.some((x) => x.status === 'ready')) return;
    suggestedFor = pv; suggesting = true; renderMethodRow();
    try {
      const r = await api('/methods/suggest', { body: { prompt: pv, kind, filter: filt } });
      if (suggestedFor !== pv) return; // a newer description is on its way
      suggestions = r;
      chosen = chosen.filter((x) => !auto.has(x));
      auto = new Set(r.recommendations.map((x) => x.method_id).filter((x) => !chosen.includes(x)));
      chosen = [...auto, ...chosen];
    } catch (e) { suggestions = { recommendations: [], note: `Could not suggest methods: ${e.message}` }; }
    suggesting = false; renderMethodRow();
  };
  // The playwright filter: starts from the saved default; changing it here applies to this
  // production's suggestions (and to the browse list when "apply here too" is ticked).
  let filt = await api('/settings/method-filter').catch(() => ({ topPercent: null, minScore: null }));
  let browse = false, bq = '', bsort = localStorage.getItem('pw.bsort') || 'overall', bApply = localStorage.getItem('pw.bapply') === '1';
  const renderMethodRow = () => {
    const row = app.querySelector('#mrow'); if (!row) return;
    const ready = methods.filter((x) => x.status === 'ready');
    const byId = new Map(ready.map((x) => [Number(x.id), x]));
    const whyOf = (mid) => suggestions?.recommendations.find((r) => r.method_id === mid)?.why;
    const pool = ready.filter((x) => passesFilter(x, filt)).length;
    row.innerHTML = `<div class="row" style="gap:8px;width:100%"><label class="inline">Method</label>
      ${chosen.length ? chosen.map((mid) => { const x = byId.get(mid); const why = whyOf(mid); return x ? `<span class="chip" title="${esc(why || x.summary || '')}">${auto.has(mid) ? '★ ' : ''}${scoreBadge(x)} ${esc(x.playwright)}<button data-unpick="${mid}" aria-label="Remove">×</button></span>` : ''; }).join('') : '<span class="chip muted">House method</span>'}
      ${ready.length ? `<button class="sm" id="mbrowse">${browse ? 'Close the list' : chosen.length ? '+ Compare with…' : '+ Choose a playwright…'}</button>` : ''}</div>
      <div class="row tiny" style="gap:8px;width:100%">
        <span class="muted">Suggest from</span>${filterControls(filt, 'nf_')}
        <span class="muted">${filterOn(filt) ? `${pool} of ${ready.length} playwrights` : ''}</span>
        <a href="#" id="nfsave" class="tiny">save as default</a></div>
      <div class="tiny muted" style="width:100%">${suggesting ? 'Finding playwrights whose plays are like this…'
        : !ready.length ? 'The <a href="#/methods">Method Archive</a> is empty, so the house method is used.'
        : suggestions && !suggestions.recommendations.length ? esc(suggestions.note || 'No close match in the archive; the house method will be used.')
        : auto.size ? '★ suggested from your description (hover for why). The number is the playwright\'s 1–100 rating.' : chosen.length ? '' : 'Suggestions appear once you describe the play.'}
        ${chosen.length > 1 ? ` · ${chosen.length} productions, one per method` : ''}</div>
      ${browse ? `<div class="mbrowse">
        <div class="row" style="gap:8px"><input id="bq" type="search" placeholder="Search playwrights, works, styles…" value="${esc(bq)}" style="flex:1;min-width:160px">
          <select id="bsort" style="width:auto">${Object.entries(SORTS).map(([k, v]) => `<option value="${k}" ${bsort === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
          <label class="tiny" style="margin:0"><input type="checkbox" id="bapply" ${bApply ? 'checked' : ''} style="width:auto"> apply the filter here too</label></div>
        <div class="mlist short" id="blist"></div></div>` : ''}`;
    const drawList = () => {
      const el = row.querySelector('#blist'); if (!el) return;
      const xs = sortMethods(ready.filter((x) => !chosen.includes(Number(x.id)) && matches(x, bq) && (!bApply || passesFilter(x, filt))), bsort);
      el.innerHTML = xs.length ? xs.map((x) => `<div class="mrow" data-pick="${x.id}" role="button" tabindex="0">${scoreBadge(x)}
          <span class="mname"><b>${esc(surnameFirst(x.playwright))}</b>${x.title ? `<span class="muted"> — ${esc(x.title)}</span>` : ''}<span class="tiny muted mbest">${esc(x.best_for || x.summary || '')}</span></span>
          <span class="mcomp tiny">${x.rating ? `<span>Impact <b>${rNum(x.rating.impact)}</b></span><span>Commercial <b>${rNum(x.rating.commercial)}</b></span>` : '<span class="muted">not rated</span>'}</span>
          <span class="btn sm">Add</span></div>`).join('') : '<p class="tiny muted">No playwright matches.</p>';
      el.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => { chosen.push(Number(b.dataset.pick)); renderMethodRow(); }));
    };
    const mb = row.querySelector('#mbrowse');
    if (mb) mb.onclick = (e) => { e.preventDefault(); browse = !browse; renderMethodRow(); if (browse) row.querySelector('#bq')?.focus(); };
    const bqi = row.querySelector('#bq'); if (bqi) bqi.oninput = () => { bq = bqi.value; drawList(); };
    const bs = row.querySelector('#bsort'); if (bs) bs.onchange = () => { bsort = bs.value; localStorage.setItem('pw.bsort', bsort); drawList(); };
    const ba = row.querySelector('#bapply'); if (ba) ba.onchange = () => { bApply = ba.checked; localStorage.setItem('pw.bapply', bApply ? '1' : '0'); drawList(); };
    const onFilter = () => { filt = readFilter(row, 'nf_'); renderMethodRow(); autoSuggest(true); };
    row.querySelector('#nf_top').onchange = onFilter; row.querySelector('#nf_min').onchange = onFilter;
    row.querySelector('#nfsave').onclick = (e) => { e.preventDefault(); act(null, () => api('/settings/method-filter', { method: 'PUT', body: filt }), `Default saved: suggestions draw from ${filterText(filt)}`); };
    row.querySelectorAll('[data-unpick]').forEach((b) => (b.onclick = () => { const mid = Number(b.dataset.unpick); chosen = chosen.filter((x) => x !== mid); auto.delete(mid); renderMethodRow(); }));
    drawList();
  };
  const methods = await api('/methods').catch(() => []);
  const draw = () => {
    const order = (mode === 'write' ? m.stepOrderWrite : m.stepOrder)[kind], d = m.defaults[kind];
    const ready = methods.filter((x) => x.status === 'ready');
    app.innerHTML = `
    <div class="card">
      <h1>New production</h1>
      <label>Title (optional — ${mode === 'write' ? 'one is chosen while writing' : 'found automatically'})</label><input id="title">
      <div class="kind-pick" style="margin-top:10px">
        <button data-kind="radio_play" class="${kind === 'radio_play' ? 'on' : ''}"><b>Radio play</b><span class="small muted">Full cast, dramatic performance, music and sound effects, like the golden age of radio.</span></button>
        <button data-kind="audiobook" class="${kind === 'audiobook' ? 'on' : ''}"><b>Audiobook</b><span class="small muted">A narrator whose voice suits the book's genre, read chapter by chapter.</span></button>
      </div>
      <div class="seg" style="margin-bottom:10px"><button data-mode="adapt" class="${mode === 'adapt' ? 'on' : ''}">Adapt an existing work</button><button data-mode="write" class="${mode === 'write' ? 'on' : ''}">Write something new</button></div>
      <label>${mode === 'write' ? `What should we write? Describe the ${kind === 'audiobook' ? 'book' : 'play'}: subject, characters, period, tone.` : 'What should we make? Say what to change and how it should feel.'}</label>
      <textarea id="prompt" class="prompt" placeholder="${mode === 'write' ? 'e.g. A radio play about Mercy Otis Warren writing The Group by candlelight while British soldiers patrol Plymouth, 1775. Furious, funny, defiant.' : kind === 'radio_play'
        ? 'e.g. Make Mercy Otis Warren\'s \'The Group\' into a radio play. Replace N---- with Lord North. Make it super dramatic.'
        : 'e.g. Make an audiobook of Pride and Prejudice with a warm, witty English narrator.'}"></textarea>
      ${mode === 'write' ? '<div class="method-row" id="mrow"></div>' : ''}
      <label>Research sources (optional): one link per line, such as PAM records, articles or court documents. Text after a link on the same line is kept as a note.</label>
      <textarea id="rsources" style="min-height:70px" placeholder="https://pam-em80.onrender.com/... the case this play is about"></textarea>
      <p class="tiny muted" style="margin:4px 0 0">Research reads these first and treats them as the primary record. For password-protected sites like PAM, save the password under <a href="#/logins">Site logins</a> so the server can get in.</p>
      <label>Email the finished file to</label><input id="email" type="email" value="${esc(d.email || localStorage.getItem('pw.email') || '')}">
      <label>Writing and research done by</label>
      <select id="llmProvider" style="width:auto;max-width:100%">
        <option value="anthropic" ${d.llmProvider !== 'chatgpt' ? 'selected' : ''}>Anthropic (Claude): runs straight through, paid per call</option>
        <option value="chatgpt" ${d.llmProvider === 'chatgpt' ? 'selected' : ''}>ChatGPT Business, through the Playwright app: no per-call cost; each writing step waits for your ChatGPT agent</option>
      </select>
      <div class="card sponsor-box" style="margin-top:14px">
        <h2 style="margin:0 0 4px">Sponsorship</h2>
        <p class="tiny muted" style="margin:0 0 6px">The announcer opens the broadcast with the production company, the title and these sponsors, and thanks them at the close.</p>
        <label>Production company</label><input id="company" value="${esc(d.company ?? 'The Columbia Players')}">
        <label>Sponsors: one advertisement per line, read by the announcer</label>
        <textarea id="sponsors" style="min-height:90px">${esc((d.sponsors || []).join('\n'))}</textarea>
      </div>
      <h2 style="margin-top:18px">Steps</h2>
      <p class="tiny muted" style="margin:0 0 6px">Every step runs automatically. Set one to Manual to pause there so you can review and edit. The generator each step uses is set to the best one available; change it from its menu.</p>
      <div class="row"><button class="sm" data-all="auto">All automatic</button><button class="sm" data-all="manual">All manual</button></div>
      <div class="modes steps-first">${order.map((k) => `<div class="m"><span class="grow"><b class="small">${esc(m.steps[k].label)}</b><br><span class="tiny muted">${esc(m.steps[k].help)}</span>${stepOptions(k, kind, m, d)}</span>
        <span class="seg" data-step="${k}"><button data-v="auto" class="on">Auto</button><button data-v="manual">Manual</button></span></div>`).join('')}</div>
      ${mode === 'adapt' ? `<details style="margin-top:10px"><summary>Use my own text instead of searching the libraries</summary>
        <textarea id="sourceText" placeholder="Paste the full text here" style="min-height:120px"></textarea>
      </details>` : ''}
      <div style="margin-top:16px"><button class="primary" id="go">Start production</button></div>
    </div>
    <div class="card"><h2>Productions</h2><div class="list">
      ${projects.length ? projects.map((p) => `<div class="item"><span class="pill ${p.status}">${esc(p.status)}</span>
        <a class="title grow" href="#/project/${p.id}">${esc(p.title)}</a>
        <span class="small muted">${p.kind === 'audiobook' ? 'Audiobook' : 'Radio play'}${p.duration_ms ? ` · ${fmtTime(p.duration_ms)}` : ''}${p.current_step ? ` · ${esc(m.steps[p.current_step]?.label)}` : ''} · ${ago(p.updated_at)}</span>
        <a class="btn sm" href="#/studio/${p.id}">Studio</a></div>`).join('') : '<p class="muted">Nothing yet.</p>'}
    </div></div>`;

    const keepPrompt = (fn) => () => { const pv = app.querySelector('#prompt')?.value, sv = app.querySelector('#rsources')?.value; fn(); draw(); if (pv) app.querySelector('#prompt').value = pv; if (sv) app.querySelector('#rsources').value = sv; };
    app.querySelectorAll('[data-kind]').forEach((b) => (b.onclick = keepPrompt(() => { kind = b.dataset.kind; localStorage.setItem('pw.kind', kind); suggestedFor = ''; })));
    app.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = keepPrompt(() => { mode = b.dataset.mode; localStorage.setItem('pw.mode', mode); suggestions = null; chosen = []; auto = new Set(); suggestedFor = ''; })));
    renderMethodRow();
    const promptEl = app.querySelector('#prompt');
    if (mode === 'write') promptEl.oninput = () => { clearTimeout(suggestTimer); suggestTimer = setTimeout(autoSuggest, 1500); };
    if (mode === 'write') setTimeout(autoSuggest, 0); // a description already typed before switching to Write
    const setSeg = (seg, v) => seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === v));
    app.querySelectorAll('.seg[data-step]').forEach((seg) => seg.querySelectorAll('button').forEach((b) => (b.onclick = () => setSeg(seg, b.dataset.v))));
    app.querySelectorAll('[data-all]').forEach((b) => (b.onclick = () => app.querySelectorAll('.seg[data-step]').forEach((s) => setSeg(s, b.dataset.all))));
    app.querySelector('#go').onclick = (e) => act(e.target, async () => {
      const modes = {};
      app.querySelectorAll('.seg[data-step]').forEach((s) => { modes[s.dataset.step] = s.querySelector('.on').dataset.v; });
      const v = (id) => app.querySelector(`#${id}`);
      const email = v('email').value.trim(); localStorage.setItem('pw.email', email);
      const settings = {
        voiceProvider: v('voiceProvider').value, blendFallback: v('blendFallback')?.value || 'fish', intensity: v('intensity').value, llmProvider: v('llmProvider')?.value || d.llmProvider || 'anthropic',
        musicProvider: v('musicProvider')?.value || d.musicProvider, musicFallback: v('musicFallback') ? v('musicFallback').value : (d.musicFallback || ''),
        music: v('music') ? v('music').checked : d.music, musicFromBrief: false,
        reuseBankVoices: v('reuse').checked, email,
        ...(v('accentMethod') ? { accentMethod: v('accentMethod').value, dialectReview: v('dialectReview').checked } : {}),
        radioVoice: v('radioVoice')?.value || 'none', company: v('company').value.trim(),
        sponsors: v('sponsors').value.split('\n').map((x) => x.trim()).filter(Boolean),
      };
      if (v('sfx')) { settings.sfx = v('sfx').checked; settings.sfxFromBrief = false; settings.sfxProvider = v('sfxProvider').value; settings.sfxFallback = v('sfxFallback').value; }
      // If the user left the music/sfx boxes at their defaults, let their written request decide.
      if (settings.music === d.music) delete settings.musicFromBrief;
      if (v('sfx') && settings.sfx === d.sfx) delete settings.sfxFromBrief;
      if (mode === 'write') settings.mode = 'write';
      settings.researchSources = v('rsources').value;
      const methodIds = mode === 'write' ? chosen : [];
      const r = await api('/projects', { body: { kind, prompt: v('prompt').value, title: v('title').value, modes, settings, methodIds, sourceText: v('sourceText')?.value.trim() || undefined } });
      clearDrafts('#/');
      if (r.ids?.length > 1) { toast(`${r.ids.length} productions started, one per method`); location.hash = '#/'; route(); } else location.hash = `#/project/${r.id}`;
    });
  };
  draw();
}

// ------------------------------------------------------------------ project
async function renderProject(id) {
  const m = await meta();
  let view = null; // step whose details are open
  let last = '';
  const load = async () => {
    const d = await api(`/projects/${id}`);
    const sig = JSON.stringify([d.steps, d.project.status, d.events[0]?.id, d.counts, d.renders.length, d.cast.map((c) => c.voice_id)]);
    if (sig === last) return; last = sig;
    const focus = document.activeElement;
    // Never redraw over edits in progress: while a box has focus or holds unsaved text,
    // wait (and check again on the next poll).
    if ((focus && app.contains(focus) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focus.tagName)) || app.querySelector('[data-dirty]')) { last = ''; return; }
    draw(d);
  };
  const draw = (d) => {
    const p = d.project;
    const current = d.steps.find((s) => !['done', 'skipped'].includes(s.status));
    const shown = view || (current?.status === 'review' ? current.key : null);
    app.innerHTML = `
    <div class="card">
      <div class="row"><div class="grow"><h1 style="margin:0">${esc(p.title)}</h1>
        <div class="small muted">${p.kind === 'audiobook' ? 'Audiobook' : 'Radio play'} · <span class="pill ${p.status}">${esc(p.status)}</span></div></div>
        ${p.status === 'paused' || p.status === 'failed' ? '<button data-a="resume" class="primary">Resume</button>' : p.status === 'running' ? '<button data-a="pause">Pause</button>' : ''}
        <a class="btn primary" href="#/studio/${p.id}">Open studio</a>
        <button data-a="delete" class="danger sm">Delete</button>
      </div>
      ${p.prompt ? `<p class="small muted" style="margin:10px 0 0">“${esc(p.prompt)}”</p>` : ''}
    </div>
    <div class="grid2">
      <div class="card"><h2>Production steps</h2><div class="steps">
        ${d.steps.map((s, i) => `<div class="step ${s.status} ${current?.key === s.key ? 'active' : ''}">
          <span class="num">${s.status === 'done' ? '✓' : s.status === 'failed' ? '!' : i + 1}</span>
          <div><div class="row" style="gap:8px"><b style="cursor:pointer" data-view="${s.key}">${esc(m.steps[s.key].label)}</b><span class="pill ${s.status === 'waiting_llm' ? 'review' : s.status}">${s.status === 'review' ? 'your review' : s.status === 'waiting_llm' ? 'waiting for ChatGPT' : s.status}</span></div>
            <div class="small muted">${esc(s.message || m.steps[s.key].help)}</div>
            ${['running', 'queued'].includes(s.status) ? `<div class="bar"><i style="width:${Math.round((s.progress || 0) * 100)}%"></i></div>` : ''}
            ${s.error ? `<div class="error">${esc(s.error)}</div>` : ''}</div>
          <div class="row" style="gap:6px">
            <span class="seg" data-mode="${s.key}"><button class="${s.mode === 'auto' ? 'on' : ''}" data-v="auto">Auto</button><button class="${s.mode === 'manual' ? 'on' : ''}" data-v="manual">Manual</button></span>
            ${s.status === 'review' ? `<button class="primary sm" data-approve="${s.key}">Approve</button>` : ''}
            ${['done', 'review', 'failed', 'skipped'].includes(s.status) ? `<button class="sm" data-rerun="${s.key}" title="Run this step and the ones after it again">Redo</button>` : ''}
            ${s.status === 'failed' ? `<button class="sm" data-skip="${s.key}">Skip</button>` : ''}
          </div></div>`).join('')}
      </div></div>
      <div>
        <div class="card" id="detail">${shown ? '' : `<p class="muted">Click a step's name to see and edit what it produced.</p>`}</div>
        ${d.renders.length ? `<div class="card"><h3>Finished files</h3>${d.renders.map((r) => `<div class="row" style="margin:6px 0">
          <audio controls preload="none" src="/api/renders/${r.id}/download" style="flex:1"></audio>
          <a class="btn sm" href="/api/renders/${r.id}/download">Download</a><span class="tiny muted">${fmtTime(r.duration_ms)} · ${ago(r.created_at)}${r.emailed_to ? ' · emailed' : ''}</span></div>`).join('')}</div>` : ''}
        <div class="card" id="costs"></div>
        <div class="card"><h3>Activity</h3><div class="log">${d.events.map((e) => `<div class="${e.level}">${new Date(e.created_at).toLocaleTimeString()} — ${esc(e.message)}</div>`).join('')}</div></div>
      </div>
    </div>`;
    if (shown) renderDetail(app.querySelector('#detail'), shown, d, m, () => { last = ''; load(); });
    renderProjectCosts(app.querySelector('#costs'), id).catch(() => {});

    app.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => { view = b.dataset.view; draw(d); }));
    app.querySelectorAll('[data-approve]').forEach((b) => (b.onclick = () => act(b, async () => { await api(`/projects/${id}/steps/${b.dataset.approve}/approve`, { body: {} }); view = null; last = ''; load(); })));
    app.querySelectorAll('[data-rerun]').forEach((b) => (b.onclick = () => {
      if (!confirm(`Run "${m.steps[b.dataset.rerun].label}" again, and every step after it?`)) return;
      act(b, async () => { await api(`/projects/${id}/steps/${b.dataset.rerun}/rerun`, { body: {} }); last = ''; load(); });
    }));
    app.querySelectorAll('[data-skip]').forEach((b) => (b.onclick = () => act(b, async () => { await api(`/projects/${id}/steps/${b.dataset.skip}/skip`, { body: {} }); last = ''; load(); })));
    app.querySelectorAll('.seg[data-mode]').forEach((seg) => seg.querySelectorAll('button').forEach((b) => (b.onclick = () => act(b, async () => {
      await api(`/projects/${id}/steps/${seg.dataset.mode}`, { method: 'PATCH', body: { mode: b.dataset.v } }); last = ''; load();
    }))));
    app.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => act(b, async () => {
      const a = b.dataset.a;
      if (a === 'delete') { if (!confirm('Delete this production and all its audio?')) return; await api(`/projects/${id}`, { method: 'DELETE' }); location.hash = '#/'; return; }
      await api(`/projects/${id}/${a}`, { body: {} }); last = ''; load();
    })));
  };
  await load();
  pollTimer = setInterval(() => load().catch(() => {}), 3000);
}

// Details and editing for each step.
function renderDetail(el, key, d, m, reload) {
  const p = d.project, pid = p.id;
  const title = `<h3>${esc(m.steps[key].label)}</h3>`;
  if (key === 'brief') {
    const b = p.plan.brief || {};
    el.innerHTML = `${title}<div class="grid2"><div><label>Title</label><input id="b_title" value="${esc(b.title)}"></div><div><label>Author</label><input id="b_author" value="${esc(b.author)}"></div></div>
      <label>Search the libraries for</label><input id="b_q" value="${esc(b.search_query)}">
      <label>Edits to make to the text (one per line)</label><textarea id="b_edits" style="min-height:110px">${esc((b.edit_instructions || []).join('\n'))}</textarea>
      <label>Performance</label><select id="b_int">${['restrained', 'natural', 'dramatic', 'over the top'].map((x) => `<option ${p.settings.intensity === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
      <div class="row"><label><input type="checkbox" id="b_music" ${p.settings.music ? 'checked' : ''}> Music</label>${p.kind === 'radio_play' ? `<label><input type="checkbox" id="b_sfx" ${p.settings.sfx ? 'checked' : ''}> Sound effects</label>` : ''}</div>
      <label>Other notes</label><textarea id="b_style">${esc(b.style_notes)}</textarea>
      <label>Production company (announced at the opening)</label><input id="b_company" value="${esc(p.settings.company ?? 'The Columbia Players')}">
      <label>Sponsors: one advertisement per line, read by the announcer (re-run Adapt the script to change the opening)</label><textarea id="b_sponsors">${esc((p.settings.sponsors || []).join('\n'))}</textarea>
      <div style="margin-top:10px"><button class="primary" id="save">Save</button></div>`;
    el.querySelector('#save').onclick = (e) => act(e.target, async () => {
      const v = (i) => el.querySelector(`#${i}`);
      await api(`/projects/${pid}`, { method: 'PATCH', body: {
        title: v('b_title').value,
        brief: { title: v('b_title').value, author: v('b_author').value, search_query: v('b_q').value, edit_instructions: v('b_edits').value.split('\n').map((x) => x.trim()).filter(Boolean), style_notes: v('b_style').value },
        settings: { intensity: v('b_int').value, music: v('b_music').checked, ...(v('b_sfx') ? { sfx: v('b_sfx').checked } : {}), company: v('b_company').value.trim(), sponsors: v('b_sponsors').value.split('\n').map((x) => x.trim()).filter(Boolean) },
      } });
      reload();
    }, 'Saved');
    return;
  }
  if (key === 'write') {
    const w = p.plan.writing;
    if (!w) { el.innerHTML = `${title}<p class="small muted">Not written yet.</p>`; return; }
    el.innerHTML = `${title}<p class="small">Written with <b>${esc(w.method.playwright)}</b>'s method${w.method.id ? ` (<a href="#/methods/${w.method.id}">see the method</a>)` : ''}.</p>
      ${w.moral ? `<p class="small">Moral drawn from the <a href="#/morals">Moral Bank</a>: <b>${esc(w.moral.title || `#${w.moral.id}`)}</b>. <span class="muted">${esc(w.moral.why || '')}</span></p>` : ''}
      <p class="small"><b>${esc(w.outline.title)}</b>: ${esc(w.outline.logline)}</p>
      <details><summary>Outline (${w.outline.units.length})</summary><ol class="small">${w.outline.units.map((u) => `<li><b>${esc(u.heading)}</b>: ${esc(u.purpose)}</li>`).join('')}</ol></details>
      ${w.notes.map((n) => `<details><summary>${esc(n.stage)}</summary><div class="small" style="white-space:pre-wrap">${esc(n.notes)}</div></details>`).join('')}
      <p class="small"><a href="/api/projects/${pid}/source/text" target="_blank">Read the full text</a></p>`;
    return;
  }
  if (key === 'source') {
    const s = p.source || {};
    el.innerHTML = `${title}${s.length ? `<p class="small">${esc(s.title || 'Text')} ${s.author ? `— ${esc(s.author)}` : ''} · ${esc(s.origin || '')} · ${s.length.toLocaleString()} characters ${s.url ? `· <a href="${esc(s.url)}" target="_blank" rel="noopener">source</a>` : ''}</p>
      <textarea readonly style="min-height:160px;font-size:12px">${esc(s.preview)}</textarea>` : '<p class="muted">No text yet.</p>'}
      <label>Search for another edition</label><div class="row"><input id="sq" class="grow" value="${esc(p.plan.brief?.search_query || '')}"><button id="sgo">Search</button></div>
      <div id="cands" class="list small"></div>
      <label>Or paste the text / upload a .txt file</label><textarea id="paste" placeholder="Paste text"></textarea>
      <div class="row" style="margin-top:6px"><button id="psave">Use pasted text</button><input type="file" id="file" accept=".txt,text/plain" style="width:auto"></div>`;
    const cands = s.candidates || [];
    const showC = (list) => { el.querySelector('#cands').innerHTML = list.map((c, i) => `<div class="item"><span class="pill">${esc(c.origin)}</span><span class="grow">${esc(c.title)} <span class="muted">${esc(c.author || '')}</span></span><button class="sm" data-use="${i}">Use this</button></div>`).join('');
      el.querySelectorAll('[data-use]').forEach((b) => (b.onclick = () => act(b, async () => { await api(`/projects/${pid}/source/select`, { body: { candidate: list[b.dataset.use] } }); reload(); }, 'Text loaded'))); };
    if (cands.length) showC(cands);
    el.querySelector('#sgo').onclick = (e) => act(e.target, async () => showC(await api(`/projects/${pid}/source/search`, { body: { query: el.querySelector('#sq').value } })));
    el.querySelector('#psave').onclick = (e) => act(e.target, async () => { await api(`/projects/${pid}/source/text`, { body: { text: el.querySelector('#paste').value } }); reload(); }, 'Text saved');
    el.querySelector('#file').onchange = (e) => act(null, async () => { const fd = new FormData(); fd.append('file', e.target.files[0]); await api(`/projects/${pid}/source/text`, { body: fd }); reload(); }, 'Text uploaded');
    return;
  }
  if (key === 'research') {
    const r = p.research || {};
    el.innerHTML = `${title}<p class="small">${esc(r.summary || 'Not researched yet.')}</p>
      ${(r.notes_for_user || []).length ? `<div class="card" style="background:#2a2216"><b class="small">Notes for you</b><ul class="small">${r.notes_for_user.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}
      <label>Characters and how they should sound</label>
      ${(r.characters || []).map((c, i) => `<div style="margin-bottom:8px"><b class="small">${esc(c.name)}</b> <span class="tiny muted">${esc([c.gender, c.age].filter(Boolean).join(', '))} — ${esc(c.description)}</span>
        <textarea data-vb="${i}" style="min-height:50px">${esc(c.voice_brief)}</textarea></div>`).join('')}
      <label>Narrator / announcer</label><textarea id="nb">${esc(r.narrator_brief)}</textarea>
      <label>Music palette</label><textarea id="mp">${esc(r.music?.palette)}</textarea>
      <label>Avoid (anachronisms)</label><input id="ma" value="${esc(r.music?.avoid)}">
      ${(r.sources || []).length ? `<details><summary>${r.sources.length} sources</summary><ul class="small">${r.sources.map((s) => `<li>${s.provided ? '<b>Yours:</b> ' : ''}<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a>${s.error ? ` <span class="muted">(not read: ${esc(s.error)})</span>` : ''}</li>`).join('')}</ul></details>` : ''}
      <label>Your research sources: one link per line, with an optional note after it</label>
      <textarea id="rs" style="min-height:70px" placeholder="https://pam-em80.onrender.com/...">${esc((p.settings?.researchSources || []).map((x) => `${x.url}${x.note ? ` ${x.note}` : ''}`).join('\n'))}</textarea>
      <p class="tiny muted" style="margin:4px 0 0">After changing these, press Redo on Research so it reads them. Password-protected sites need a <a href="#/logins">Site login</a>.</p>
      <div style="margin-top:10px"><button class="primary" id="save">Save</button></div>`;
    el.querySelector('#save').onclick = (e) => act(e.target, async () => {
      const chars = (r.characters || []).map((c, i) => ({ ...c, voice_brief: el.querySelector(`[data-vb="${i}"]`).value }));
      await api(`/projects/${pid}`, { method: 'PATCH', body: { settings: { researchSources: el.querySelector('#rs').value }, research: { characters: chars, narrator_brief: el.querySelector('#nb').value, music: { ...r.music, palette: el.querySelector('#mp').value, avoid: el.querySelector('#ma').value } } } });
      reload();
    }, 'Saved');
    return;
  }
  if (key === 'adapt') {
    const edits = p.plan.edits || [], flags = p.plan.flags || [];
    el.innerHTML = `${title}
      ${flags.length ? `<div class="card" style="background:#2a2216"><b class="small">Notes for you</b><ul class="small">${flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
      <p class="small">${edits.length} edit(s) made to the text:</p>
      <ul class="small">${edits.map((e) => `<li>“${esc(e.original)}” → “${esc(e.replacement)}” ${e.reason ? `<span class="muted">(${esc(e.reason)})</span>` : ''}</li>`).join('')}</ul>
      <p class="small">Edit any line, direction, sound effect or music cue in the studio. <a href="#/studio/${pid}">Open the script in the studio →</a></p>`;
    return;
  }
  if (key === 'dialect') {
    const x = p.research?.dialect;
    if (!x) { el.innerHTML = `${title}<p class="small muted">Not researched yet. This step identifies the real people behind the characters, writes a pronunciation specification from period evidence, and annotates the script before any voice is cast.</p>`; return; }
    const rv = x.review || {};
    el.innerHTML = `${title}<p class="small">${esc(x.place_and_date)}. ${esc(x.summary)}</p>
      <div class="card"><b class="small">Voiced by:</b> <span class="small">${esc(x.realization?.label || '')}</span><div class="tiny muted">${esc(x.realization?.reason || '')}</div></div>
      <label>Cast key and speech tiers</label>
      <table class="small"><tr><th>Character</th><th>Real person</th><th>Tier</th></tr>${(x.cast_key || []).map((c) => `<tr><td>${esc(c.character)}</td><td>${esc(c.real_person)} <span class="tiny muted">(${esc(c.confidence)})</span></td><td>${esc(c.tier)}</td></tr>`).join('')}</table>
      ${(x.tiers || []).map((t) => `<details><summary>${esc(t.label)}</summary><p class="small"><b>Reconstruction:</b> ${esc(t.reconstruction)}</p><p class="small"><b>Fallback accent:</b> ${esc(t.fallback_living || t.fallback_british)} <span class="muted">${esc(t.fallback_reason)}</span></p></details>`).join('')}
      <details><summary>${(x.features || []).filter((f) => f.decision === 'adopt').length} of ${(x.features || []).length} features adopted</summary><ul class="small">${(x.features || []).map((f) => `<li><b>${esc(f.name)}</b> — ${esc(f.decision)}${f.tiers?.length ? ` (${esc(f.tiers.join(', '))})` : ''}, ${esc(f.confidence)}: /${esc(f.ipa_modern)}/ → [${esc(f.ipa_period)}]</li>`).join('')}</ul></details>
      <p class="small">${x.annotation?.words || 0} words annotated in IPA across ${x.annotation?.lines || 0} of ${x.annotation?.of || 0} speeches. <a href="/api/projects/${pid}/dialect.md" target="_blank">Open the full specification and annotated script</a> (send it to a historical linguist with sample lines).</p>
      <label>Linguist review</label>
      <div class="row"><select id="dv"><option value="unreviewed">Not reviewed</option><option value="approved">Approved</option><option value="changes_needed">Changes needed</option></select><input id="dr" class="grow" placeholder="Reviewer" value="${esc(rv.reviewer || '')}"></div>
      <textarea id="dn" placeholder="Reviewer's notes">${esc(rv.notes || '')}</textarea>
      <div style="margin-top:8px"><button class="primary" id="dsave">Save review</button></div>`;
    el.querySelector('#dv').value = rv.status || 'unreviewed';
    el.querySelector('#dsave').onclick = (e) => act(e.target, async () => { await api(`/projects/${pid}/dialect/review`, { body: { status: el.querySelector('#dv').value, reviewer: el.querySelector('#dr').value, notes: el.querySelector('#dn').value } }); reload(); }, 'Saved');
    return;
  }
  if (key === 'cast') return renderCast(el, title, d, m, reload);
  if (['perform', 'sfx', 'music'].includes(key)) {
    const track = { perform: 'voice', sfx: 'sfx', music: 'music' }[key];
    const c = d.counts.filter((x) => x.track === track);
    el.innerHTML = `${title}<p class="small">${c.map((x) => `${x.n} ${x.status}`).join(' · ') || 'Nothing generated yet.'}</p>
      <p class="small"><a href="#/studio/${pid}">Listen and re-generate individual clips in the studio →</a></p>`;
    return;
  }
  if (key === 'mix' || key === 'deliver') {
    el.innerHTML = `${title}<p class="small">${d.renders.length ? `Latest mix: ${fmtTime(d.renders[0].duration_ms)}.` : 'Not mixed yet.'}</p>
      <label>Email to</label><div class="row"><input id="em" class="grow" value="${esc(p.settings.email || '')}"><button id="send">Re-mix and email now</button></div>`;
    el.querySelector('#send').onclick = (e) => act(e.target, async () => {
      const email = el.querySelector('#em').value.trim();
      await api(`/projects/${pid}`, { method: 'PATCH', body: { settings: { email } } });
      await api(`/projects/${pid}/export`, { body: { email } });
    }, 'Export started; you will get an email when it is done.');
  }
}

async function renderCast(el, title, d, m, reload) {
  const voices = await api('/voices');
  const pid = d.project.id;
  const appVoiced = d.cast.filter((c) => c.voice_provider === 'fish_app');
  el.innerHTML = `${title}<p class="small muted">Pick any saved voice for a character, or design a new one from its description. Changing a voice re-records that character's lines.</p>
    ${appVoiced.length ? `<div class="card" style="background:#1f2a3a"><b class="small">Fish Audio app</b>
      <p class="small">These voices are generated by you in the Fish Audio app on your plan credits. For each character: download the script, paste it into Fish's Text to Speech with a voice that fits, then upload the audio below (one file or several, in order). Playwright cuts it into lines at the pauses.</p>
      <a class="btn sm" href="/api/projects/${pid}/fish-script">Download all scripts</a></div>` : ''}
    ${d.cast.map((c) => `<div class="cast-row" style="grid-template-columns:1fr">
      <div class="row"><b>${esc(c.name)}</b><span class="tiny muted">${c.lines} lines</span>${c.waiting ? `<span class="pill review">${c.waiting} waiting for audio</span>` : ''}
        ${c.voice_sample ? `<audio controls preload="none" src="${media(c.voice_sample)}" style="height:28px;flex:1"></audio>` : ''}</div>
      <textarea data-brief="${c.id}" style="min-height:48px">${esc(c.voice_brief)}</textarea>
      <div class="row"><select data-voice="${c.id}" class="grow"><option value="">— no voice —</option>${voices.map((v) => `<option value="${v.id}" ${v.id === c.voice_id ? 'selected' : ''}>${esc(v.name)} · ${esc(v.provider)}</option>`).join('')}</select>
        <select data-prov="${c.id}" style="width:auto">${m.voiceProviders.filter((p) => p.design).map((p) => `<option value="${p.key}" ${p.key === d.project.settings.voiceProvider ? 'selected' : ''} ${p.available ? '' : 'disabled'}>${esc(p.label)}</option>`).join('')}</select>
        <button class="sm" data-design="${c.id}">Design new voice</button></div>
      ${c.voice_provider === 'fish_app' ? `<div class="row small"><a class="btn sm" href="/api/projects/${pid}/fish-script?character_id=${c.id}">Download ${esc(c.name)}'s script</a>
        <label class="btn sm" style="margin:0">Upload audio<input type="file" multiple accept="audio/*" data-upl="${c.id}" style="display:none"></label>
        <label class="tiny"><input type="checkbox" data-all="${c.id}"> replace all lines (not only the waiting ones)</label></div>` : ''}
    </div>`).join('') || '<p class="muted">No cast yet.</p>'}`;
  el.querySelectorAll('[data-upl]').forEach((inp) => (inp.onchange = () => act(null, async () => {
    const fd = new FormData();
    for (const f of inp.files) fd.append('files', f);
    if (el.querySelector(`[data-all="${inp.dataset.upl}"]`)?.checked) fd.append('which', 'all');
    toast('Uploading and cutting into lines…', 8000);
    const r = await api(`/projects/${pid}/characters/${inp.dataset.upl}/upload-lines`, { body: fd });
    toast(`${r.filled} lines filled${r.remaining ? `; ${r.remaining} still waiting in this production` : '; all lines are in'}`, 6000);
    reload();
  })));
  el.querySelectorAll('[data-voice]').forEach((s) => (s.onchange = () => act(null, async () => {
    await api(`/characters/${s.dataset.voice}`, { method: 'PATCH', body: { voice_id: s.value ? Number(s.value) : null, rerecord: true, project_id: pid } });
    reload();
  }, 'Voice changed; re-recording this character\'s lines')));
  el.querySelectorAll('[data-design]').forEach((b) => (b.onclick = () => act(b, async () => {
    const cid = b.dataset.design;
    await api(`/characters/${cid}/design`, { body: { provider: el.querySelector(`[data-prov="${cid}"]`).value, description: el.querySelector(`[data-brief="${cid}"]`).value } });
    reload();
  }, 'New voice designed. Choose it in the list to use it, or listen first.')));
}

// ------------------------------------------------------------------ voice library
async function renderVoices() {
  const [m, voices] = await Promise.all([meta(), api('/voices')]);
  const provOpts = (f) => m.voiceProviders.filter(f).map((p) => `<option value="${p.key}" ${p.available ? '' : 'disabled'}>${esc(p.label)}${p.available ? '' : ` (needs ${p.needs})`}</option>`).join('');
  app.innerHTML = `
    <div class="card"><h1>Voice library</h1><p class="muted small">Every voice you design, clone or import is saved here and can be given to any character.</p>
      <div class="grid2">
        <div><h3>Design a voice from a description</h3>
          <label>Provider</label><select id="dp">${provOpts((p) => p.design)}</select>
          <label>Name</label><input id="dn" placeholder="e.g. Thundering Tory Judge">
          <label>Description</label><textarea id="dd" placeholder="Booming, gravelly bass, 60s, upper-class 18th-century English, contemptuous and theatrical"></textarea>
          <button class="primary" id="dgo" style="margin-top:8px">Design voice</button></div>
        <div><h3>Clone a voice from recordings</h3>
          <label>Provider</label><select id="cp">${provOpts((p) => p.clone)}</select>
          <label>Name</label><input id="cn">
          <label>Audio samples (clean speech, 10 seconds to a few minutes; only voices you have rights to)</label><input type="file" id="cf" multiple accept="audio/*">
          <button id="cgo" style="margin-top:8px">Clone voice</button>
          <h3 style="margin-top:16px">Import a stock or library voice</h3>
          <div class="row"><select id="sp" style="width:auto">${provOpts((p) => p.stock)}</select><input id="sq" class="grow" placeholder="Search (optional)"><button id="sgo">Search</button></div>
          <div id="stock" class="list small" style="max-height:240px;overflow:auto"></div></div>
      </div></div>
    <div class="grid3">${voices.map((v) => `<div class="voice-card"><div class="row"><b class="grow">${esc(v.name)}</b><span class="pill">${esc(v.provider)}</span></div>
      <div class="tiny muted" style="margin-top:4px">${esc(v.origin)}${v.used_by ? ` · used by ${esc(v.used_by.join(', '))}` : ''}</div>
      <div class="small" style="margin-top:6px">${esc(v.description.slice(0, 220))}</div>
      ${v.sample_path ? `<audio controls preload="none" src="${media(v.sample_path)}"></audio>` : ''}
      <div class="row" style="margin-top:6px"><input data-pt="${v.id}" class="grow" placeholder="Try a line…" style="padding:5px 8px;font-size:12px"><button class="sm" data-prev="${v.id}">Speak</button><button class="sm danger" data-del="${v.id}">Delete</button></div></div>`).join('')}</div>`;
  const v = (i) => app.querySelector(`#${i}`);
  v('dgo').onclick = (e) => act(e.target, async () => { await api('/voices/design', { body: { provider: v('dp').value, name: v('dn').value, description: v('dd').value } }); route(); }, 'Voice designed and saved');
  v('cgo').onclick = (e) => act(e.target, async () => {
    const fd = new FormData(); fd.append('provider', v('cp').value); fd.append('name', v('cn').value);
    for (const f of v('cf').files) fd.append('files', f);
    await api('/voices/clone', { body: fd }); route();
  }, 'Voice cloned and saved');
  v('sgo').onclick = (e) => act(e.target, async () => {
    const list = await api(`/voices/stock?provider=${v('sp').value}&q=${encodeURIComponent(v('sq').value)}`);
    v('stock').innerHTML = list.slice(0, 80).map((x, i) => `<div class="item"><span class="grow"><b>${esc(x.name)}</b> <span class="muted">${esc((x.description || '').slice(0, 100))}</span></span>${x.sample ? `<audio controls preload="none" src="${esc(x.sample)}" style="height:26px;width:140px"></audio>` : ''}<button class="sm" data-imp="${i}">Add</button></div>`).join('') || '<p class="muted">No results.</p>';
    v('stock').querySelectorAll('[data-imp]').forEach((b) => (b.onclick = () => act(b, async () => {
      const x = list[b.dataset.imp];
      await api('/voices/import', { body: { provider: v('sp').value, provider_voice_id: x.id, name: x.name, description: x.description } }); route();
    }, 'Added to your library')));
  });
  app.querySelectorAll('[data-prev]').forEach((b) => (b.onclick = () => act(b, async () => {
    const r = await api(`/voices/${b.dataset.prev}/preview`, { body: { text: app.querySelector(`[data-pt="${b.dataset.prev}"]`).value || undefined } });
    new Audio(media(r.sample_path)).play();
  })));
  app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => confirm('Delete this voice? Characters using it will need a new one.') && act(b, async () => { await api(`/voices/${b.dataset.del}`, { method: 'DELETE' }); route(); })));
}

// ------------------------------------------------------------------ character bank
async function renderCharacters() {
  const [chars, voices] = await Promise.all([api('/characters'), api('/voices')]);
  const works = [...new Set(chars.map((c) => c.work))];
  app.innerHTML = `<div class="card"><h1>Character bank</h1><p class="muted small">Characters keep their voice across productions. When a new production has a character with the same name from the same work, its saved voice is reused.</p>
    <div class="row"><input id="nn" placeholder="Name" style="max-width:200px"><input id="nw" placeholder="Work (optional)" style="max-width:240px"><input id="nb" class="grow" placeholder="How they should sound"><button id="add">Add character</button></div></div>
    ${works.map((w) => `<div class="card"><h3>${esc(w || 'General')}</h3>
      ${chars.filter((c) => c.work === w).map((c) => `<div class="cast-row">
        <b>${esc(c.name)}</b>
        <input data-brief="${c.id}" value="${esc(c.voice_brief)}" placeholder="Voice description">
        <select data-voice="${c.id}"><option value="">— no voice —</option>${voices.map((v) => `<option value="${v.id}" ${v.id === c.voice_id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>
        <div class="row" style="gap:6px">${c.voice_sample ? `<button class="sm" data-play="${esc(c.voice_sample)}">▶</button>` : ''}<button class="sm danger" data-del="${c.id}">✕</button></div>
      </div>`).join('')}</div>`).join('')}`;
  const v = (i) => app.querySelector(`#${i}`);
  v('add').onclick = (e) => act(e.target, async () => { await api('/characters', { body: { name: v('nn').value, work: v('nw').value, voice_brief: v('nb').value } }); route(); });
  app.querySelectorAll('[data-voice]').forEach((s) => (s.onchange = () => act(null, () => api(`/characters/${s.dataset.voice}`, { method: 'PATCH', body: { voice_id: s.value ? Number(s.value) : null } }), 'Saved')));
  app.querySelectorAll('[data-brief]').forEach((s) => (s.onchange = () => act(null, () => api(`/characters/${s.dataset.brief}`, { method: 'PATCH', body: { voice_brief: s.value } }), 'Saved')));
  app.querySelectorAll('[data-play]').forEach((b) => (b.onclick = () => new Audio(media(b.dataset.play)).play()));
  app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => confirm('Remove this character from the bank?') && act(b, async () => { await api(`/characters/${b.dataset.del}`, { method: 'DELETE' }); route(); })));
}

// ------------------------------------------------------------ licences
// Who owns the music each generator makes and whether it can be released, from each company's own
// terms. A service whose API is licensed differently from its app gets one row for each.
const LIGHTS = { green: 'Yours to release', yellow: 'Release with a catch', red: 'Not for release', unknown: 'Not known yet' };
async function renderLicences() {
  const r = await api('/licences');
  const row = (x) => `<div class="card lic">
    <div class="row"><h3 class="grow" style="margin:0">${esc(x.name)}</h3><span class="pill lic-${esc(x.light)}">${esc(LIGHTS[x.light] || x.light)}</span></div>
    ${x.used ? `<p class="small muted" style="margin:4px 0 0">Used here for: ${esc(x.used)}</p>` : ''}
    <dl class="lic-dl">
      <dt>Who owns the output</dt><dd>${esc(x.owner)}</dd>
      <dt>Commercial use</dt><dd>${esc(x.commercial)}</dd>
      <dt>Release to Spotify, Apple Music…</dt><dd>${esc(x.release)}</dd>
      <dt>What you have to do</dt><dd>${esc(x.conditions)}</dd>
      <dt>What the company keeps</dt><dd>${esc(x.keeps)}</dd>
    </dl>
    <p class="small"><b>In short:</b> ${esc(x.why)}</p>
    <p class="small muted">${esc(x.terms)} · ${(x.links || []).map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc((x.docs || [])[i] || new URL(u).hostname)}</a>`).join(' · ')}${x.provisional ? ' · <i>provisional: summarised from search excerpts, confirm before release</i>' : ''}</p>
  </div>`;
  app.innerHTML = `<h2>Music licences</h2>
    <p class="muted">Who owns the music each generator makes and whether you may release it, from each company’s own terms (last read ${esc(r.checked)}). Where a company licenses its API differently from its app, both are listed. Purely AI-generated audio may not be protected by copyright at all, whatever a service’s terms say. A plain-language summary, not legal advice.</p>
    ${r.licences.map(row).join('')}`;
}

// ------------------------------------------------------------------ costs
const usd = (x) => `$${(x || 0).toFixed((x || 0) < 1 ? 3 : 2)}`;
const PROVIDER_NAMES = { anthropic: 'Anthropic (Claude)', fish: 'Fish Audio', fal: 'fal.ai', minimax: 'MiniMax', elevenlabs: 'ElevenLabs', commons: 'Public-domain library (free)', stability: 'Stability AI (Stable Audio)', mureka: 'Mureka' };

async function renderProjectCosts(el, pid) {
  const c = await api(`/projects/${pid}/costs`);
  const pct = c.budget ? Math.min(100, (c.total.usd / c.budget) * 100) : 0;
  el.innerHTML = `<div class="row"><h3 class="grow" style="margin:0">Costs</h3><b style="font-size:20px">${usd(c.total.usd)}</b></div>
    ${c.budget ? `<div class="bar" title="${pct.toFixed(0)}% of budget"><i style="width:${pct}%;${pct >= 90 ? 'background:var(--red)' : ''}"></i></div><div class="tiny muted">${usd(c.total.usd)} of ${usd(c.budget)} budget</div>` : '<div class="tiny muted">No budget set</div>'}
    <div class="row" style="margin-top:8px"><span class="small muted">Budget $</span><input id="budget" type="number" min="0" step="1" value="${c.budget ?? ''}" placeholder="none" style="width:100px"><button class="sm" id="bsave">Set</button>
      <span class="tiny muted">The production pauses when it is reached.</span></div>
    ${c.byProvider.length ? `<table class="small" style="width:100%;margin-top:10px">${c.byProvider.map((r) => `<tr><td>${esc(PROVIDER_NAMES[r.provider] || r.provider)}</td><td class="muted">${r.calls} calls</td><td style="text-align:right">${usd(r.usd)}</td></tr>`).join('')}</table>` : '<p class="small muted">No paid calls yet.</p>'}
    ${c.byStep.length ? `<details><summary>By step</summary><table class="small" style="width:100%">${c.byStep.map((r) => `<tr><td>${esc(r.step)}</td><td class="muted">${r.calls}</td><td style="text-align:right">${usd(r.usd)}</td></tr>`).join('')}</table></details>` : ''}
    ${c.recent.length ? `<details><summary>Recent calls</summary><div class="log">${c.recent.map((r) => `<div>${new Date(r.created_at).toLocaleTimeString()} · ${esc(r.provider)} · ${esc(r.operation)} · ${Math.round(r.units).toLocaleString()} ${esc(r.unit)} · ${usd(r.usd)}${r.estimated ? ' (est.)' : ''}</div>`).join('')}</div></details>` : ''}
    ${c.total.has_estimates ? '<p class="tiny muted">Anthropic costs are exact token counts. Other providers are estimates from their published prices; check each provider\'s billing page for the final figure.</p>' : ''}`;
  el.querySelector('#bsave').onclick = (e) => act(e.target, async () => {
    const v = el.querySelector('#budget').value;
    await api(`/projects/${pid}`, { method: 'PATCH', body: { settings: { budgetUsd: v === '' ? null : Number(v) } } });
    renderProjectCosts(el, pid);
  }, 'Budget saved');
}

async function renderCosts() {
  const c = await api('/costs');
  const total = c.projects.reduce((n, p) => n + p.usd, 0) + c.unassigned;
  app.innerHTML = `<div class="card"><div class="row"><h1 class="grow" style="margin:0">Costs</h1><b style="font-size:26px">${usd(total)}</b></div>
    <p class="small muted">Everything Playwright has spent on outside services. Anthropic figures are exact; the others are estimates from published prices.</p>
    ${c.fishBalance != null ? `<p>Fish Audio API balance: <b>${usd(c.fishBalance)}</b></p>` : ''}
    <div class="grid2"><div><h3>By production</h3><table class="small" style="width:100%">${c.projects.map((p) => `<tr><td><a href="#/project/${p.id}">${esc(p.title)}</a></td><td class="muted">${p.budget ? `budget ${usd(Number(p.budget))}` : ''}</td><td style="text-align:right">${usd(p.usd)}</td></tr>`).join('')}
      ${c.unassigned ? `<tr><td class="muted">Voice library and other</td><td></td><td style="text-align:right">${usd(c.unassigned)}</td></tr>` : ''}</table></div>
    <div><h3>By provider</h3><table class="small" style="width:100%">${c.byProvider.map((r) => `<tr><td>${esc(PROVIDER_NAMES[r.provider] || r.provider)}</td><td class="muted">${r.calls} calls</td><td style="text-align:right">${usd(r.usd)}</td></tr>`).join('')}</table></div></div></div>
    <div class="card"><h2>Free voice allowances</h2>
      <p class="small muted">Characters spoken with each free provider in its current allowance period (calendar month, or ever for one-time credits). Each is used only up to 90% of its allowance, so a free tier is never overrun. Providers without a key are skipped.</p>
      <table class="small" style="width:100%"><tr class="muted"><td>Provider</td><td>Key</td><td style="text-align:right">Used</td><td style="text-align:right">Allowance</td><td style="text-align:right">Left</td></tr>
      ${(await api('/free-tier')).map((f) => `<tr><td>${esc(f.label)}${f.verified ? '' : ' <span class="tiny muted">(not yet tested live)</span>'}</td><td class="muted">${f.hasKey ? 'set' : `needs ${esc(f.key)}`}</td>
        <td style="text-align:right">${f.used.toLocaleString()}</td><td style="text-align:right">${f.limit == null ? 'unlimited' : `${f.limit.toLocaleString()} ${{ month: 'a month', day: 'a day', day_pt: 'a day', once: 'once' }[f.period] || ''}`}</td>
        <td style="text-align:right">${f.exhaustedUntil ? `used up${f.period === 'once' ? '' : ` until ${new Date(f.exhaustedUntil).toLocaleString()}`}` : !f.hasKey ? '—' : f.remaining == null ? 'unlimited' : f.remaining.toLocaleString()}</td></tr>`).join('')}</table></div>`;
}

// ------------------------------------------------------------------ ChatGPT run log
// How the ChatGPT agents are doing the writing work: the queue, each agent's totals and
// runs, and the latest tasks; with a suggested number of tasks per run for each agent.
const mins = (s) => (s == null ? '—' : s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`);
const when = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');
async function renderChatGPT() {
  const days = Number(localStorage.getItem('pw.cgdays') || 7);
  const [d, m] = await Promise.all([api(`/chatgpt/stats?days=${days}`), api(`/monitor?days=${days}`)]);
  const chosen = Number(localStorage.getItem('pw.monproj')) || 0;
  const pid = m.projects.some((p) => p.id === chosen) ? chosen : m.projects[0]?.id;
  const tl = pid ? await api(`/projects/${pid}/timeline`).catch(() => null) : null;
  const W = Math.max(560, Math.min(app.clientWidth, 1400) - 60); // the card's inner width
  const now = m.now;
  const winStart = now - days * 86400000;
  // The period charts start at the first activity in the period (with a little room), not at its start.
  const firstAt = Math.min(now - 3600000, ...m.tasks.map((t) => new Date(t.created_at).getTime()).filter((t) => t >= winStart), ...m.runs.map((r) => new Date(r.started).getTime()));
  const viewStart = Math.max(winStart, firstAt - Math.max(60000, (now - firstAt) * 0.04));
  const KINDS4 = ['playwright', 'chatgpt', 'queue', 'you'];
  const fold = (o) => ({ playwright: o.playwright || 0, chatgpt: o.chatgpt || 0, queue: o.queue || 0, you: (o.you || 0) + (o.worker || 0) });

  // 1-2. The chosen production: master timeline and time per step.
  let prodHtml = '<p class="muted">No production has activity in this period.</p>';
  if (tl) {
    const label = new Map(tl.steps.map((s) => [s.key, s.label]));
    const segs = tl.segments.map((s) => {
      const kind = s.kind === 'worker' ? 'you' : s.kind;
      const extra = s.task ? `<br>Task #${s.task} (${esc(s.operation || '')})${s.worker ? `, ${esc(s.worker)}` : ''}${s.rejections ? `, ${s.rejections} rejected` : ''}` : '';
      const what = s.kind === 'worker' ? 'Waiting for your GPU voice worker' : charts.KIND[kind].label;
      return { row: s.step, kind, start: s.start, end: s.end, tip: `<b>${esc(label.get(s.step) || s.step)}</b><br>${what}: ${charts.dur((s.end - s.start) / 1000)}<br>${new Date(s.start).toLocaleString()} – ${new Date(s.end).toLocaleTimeString()}${extra}` };
    });
    const marks = tl.marks.map((x) => ({ row: x.step, at: x.at, tip: `<b>${esc(label.get(x.step) || x.step)}</b> failed<br>${new Date(x.at).toLocaleString()}` }));
    const rows = tl.steps.filter((s) => tl.segments.some((g) => g.step === s.key) || tl.marks.some((g) => g.step === s.key)).map((s) => ({ key: s.key, label: s.label }));
    const sum = (k) => tl.segments.filter((s) => (k === 'you' ? s.kind === 'you' || s.kind === 'worker' : s.kind === k)).reduce((n, s) => n + (s.end - s.start) / 1000, 0);
    const idleS = tl.idle.reduce((n, g) => n + (g.end - g.start) / 1000, 0);
    const elapsed = (tl.end - tl.start) / 1000;
    const perStep = tl.steps.filter((s) => tl.totals[s.key]).map((s) => ({ label: s.label, values: fold(tl.totals[s.key]) }));
    prodHtml = rows.length ? `
      <div class="stat-row">
        <div><span class="muted tiny">Elapsed so far</span><b>${charts.dur(elapsed)}</b></div>
        <div><span class="muted tiny">Playwright working</span><b>${charts.dur(sum('playwright'))}</b></div>
        <div><span class="muted tiny">ChatGPT working</span><b>${charts.dur(sum('chatgpt'))}</b></div>
        <div><span class="muted tiny">Waiting for ChatGPT</span><b>${charts.dur(sum('queue'))}</b></div>
        <div><span class="muted tiny">Waiting for you</span><b>${charts.dur(sum('you'))}</b></div>
        <div><span class="muted tiny">Nothing running</span><b>${charts.dur(idleS)}</b>${elapsed ? ` <span class="muted tiny">(${Math.round((idleS / elapsed) * 100)}%)</span>` : ''}</div>
      </div>
      <h3>What ran when</h3>
      <p class="tiny muted">Each row is a step; the bottom row shows when nothing was running, because the production was waiting for ChatGPT to pick up its next task or for you. Hover over any bar for details.${tl.source !== 'events' ? ' (Partly rebuilt from the activity log: this production started before step timings were recorded.)' : ''}</p>
      ${charts.timeline({ rows, segs, marks, idle: tl.idle, start: tl.start, end: Math.max(tl.end, tl.start + 60000), width: W })}
      <h3>Time per step</h3>
      ${charts.stackedBars({ rows: perStep, width: W })}` : '<p class="muted">This production has not started any step yet.</p>';
  }

  // 3. Average time per step across productions.
  const avgRows = m.stepAverages.map((s) => ({ label: s.label, values: fold(s), note: `${s.n} production${s.n === 1 ? '' : 's'}` }));
  // 4. ChatGPT tasks by kind: average wait in the queue and average working time per task.
  const ops = {};
  for (const t of m.tasks) {
    if (!t.done_at || !t.claimed_at) continue;
    const k = `${t.step || ''}: ${t.operation}`;
    const o = (ops[k] ||= { n: 0, queue: 0, chatgpt: 0 });
    o.n++; o.queue += (new Date(t.claimed_at) - new Date(t.created_at)) / 1000; o.chatgpt += (new Date(t.done_at) - new Date(t.claimed_at)) / 1000;
  }
  const opRows = Object.entries(ops).sort((a, b) => (b[1].queue + b[1].chatgpt) / b[1].n - (a[1].queue + a[1].chatgpt) / a[1].n)
    .map(([k, o]) => ({ label: k === 'systematize: method_systematize' ? 'Method Archive' : k, values: { queue: o.queue / o.n, chatgpt: o.chatgpt / o.n }, note: `${o.n} task${o.n === 1 ? '' : 's'}` }));
  // 5. Tasks finished per hour (6-hour buckets over 30 days).
  const span = now - viewStart;
  const bMs = days > 7 ? 6 * 3600000 : span > 2 * 86400000 ? 3600000 : span > 6 * 3600000 ? 900000 : span > 2 * 3600000 ? 300000 : 60000;
  const bStart = Math.floor(viewStart / bMs) * bMs;
  const buckets = [];
  for (let t = bStart; t <= now; t += bMs) buckets.push({ t, v: 0 });
  for (const t of m.tasks) {
    if (t.status !== 'done' || !t.done_at) continue;
    const i = Math.floor((new Date(t.done_at) - bStart) / bMs);
    if (buckets[i]) buckets[i].v++;
  }
  buckets.forEach((b) => { b.tip = `${new Date(b.t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} – ${new Date(b.t + bMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: <b>${b.v}</b> task${b.v === 1 ? '' : 's'} finished`; });
  const bLabel = bMs >= 3600000 ? (bMs === 3600000 ? 'hour' : `${bMs / 3600000} hours`) : (bMs === 60000 ? 'minute' : `${bMs / 60000} minutes`);
  // 6. Tasks waiting for ChatGPT over time (waiting = created and not yet claimed).
  const ev = [];
  for (const t of m.tasks) {
    ev.push([new Date(t.created_at).getTime(), 1]);
    const out = t.claimed_at || t.done_at; if (out) ev.push([new Date(out).getTime(), -1]);
  }
  ev.sort((a, b) => a[0] - b[0]);
  let level = 0; const points = [];
  for (const [t, dv] of ev) { level += dv; if (t >= viewStart) points.push({ t, v: Math.max(0, level) }); else points[0] = { t: viewStart, v: Math.max(0, level) }; }
  if (!points.length || points[0].t > viewStart) points.unshift({ t: viewStart, v: 0 });
  // 7. Agent runs over time.
  const workers = [...new Set(m.runs.map((r) => r.worker))].sort();
  const runSegs = m.runs.map((r) => ({ row: r.worker, kind: 'chatgpt', start: new Date(r.started).getTime(), end: Math.max(new Date(r.ended).getTime(), new Date(r.started).getTime() + 30000),
    tip: `<b>${esc(r.worker)}</b><br>${new Date(r.started).toLocaleString()} – ${new Date(r.ended).toLocaleTimeString()}<br>${charts.dur((new Date(r.ended) - new Date(r.started)) / 1000)}, ${r.tasks_done} task${r.tasks_done === 1 ? '' : 's'} finished, ${r.calls} calls` }));

  // The agent tables (unchanged from before).
  const cap = {};
  for (const r of d.runs) {
    if (!r.tasks_done) continue;
    const c = cap[r.worker] ||= { runs: 0, tasks: 0, seconds: 0 };
    c.runs++; c.tasks += r.tasks_done; c.seconds += r.seconds;
  }
  const advice = (w) => {
    const c = cap[w]; if (!c || !c.tasks) return '<span class="muted">no runs yet</span>';
    const per = c.seconds / c.tasks / 60;
    const fits = Math.max(1, Math.min(40, Math.floor(45 / Math.max(per, 0.5))));
    return `${(c.tasks / c.runs).toFixed(1)} tasks per run, ${per.toFixed(1)} min per task → about <b>${fits}</b> tasks fit in a 45-minute run`;
  };
  const q = d.queue;
  app.innerHTML = `<div class="card"><div class="row"><h1 class="grow" style="margin:0">Monitor</h1>
      <select id="cgdays" style="width:auto">${[1, 7, 30].map((n) => `<option value="${n}" ${n === days ? 'selected' : ''}>last ${n === 1 ? 'day' : `${n} days`}</option>`).join('')}</select></div>
    <p class="small muted">How long each step takes, what is slowing productions down, and how the ChatGPT agents are doing. Updates every 30 seconds.</p>
    <div class="stat-row">
      <div><span class="muted tiny">Waiting for ChatGPT now</span><b>${q.waiting}</b>${q.claimed ? ` <span class="muted tiny">(${q.claimed} being worked on)</span>` : ''}</div>
      <div><span class="muted tiny">Oldest waiting since</span><b>${when(q.oldest_waiting)}</b></div>
      <div><span class="muted tiny">Finished in the last hour</span><b>${q.done_last_hour}</b></div>
      <div><span class="muted tiny">Finished in the last day</span><b>${q.done_last_day}</b></div>
    </div></div>
    <div class="card"><div class="row"><h2 class="grow" style="margin:0">Production</h2>
      <select id="monproj" style="width:auto;max-width:60%">${m.projects.map((p) => `<option value="${p.id}" ${p.id === pid ? 'selected' : ''}>${esc(p.title)} (${esc(p.status)})</option>`).join('')}</select></div>
      ${prodHtml}</div>
    <div class="card"><h2>Average time per step, across productions</h2>
      <p class="tiny muted">For each step, the average over the productions that reached it in this period.</p>
      ${avgRows.length ? charts.stackedBars({ rows: avgRows, width: W }) : '<p class="muted">No step timings yet.</p>'}</div>
    <div class="card"><h2>ChatGPT tasks by kind</h2>
      <p class="tiny muted">Average per task: how long it waited before an agent claimed it, and how long the agent then took. Slowest first.</p>
      ${opRows.length ? charts.stackedBars({ rows: opRows, width: W, kinds: ['chatgpt', 'queue'] }) : '<p class="muted">No finished ChatGPT tasks in this period.</p>'}</div>
    <div class="grid2">
      <div class="card"><h2>ChatGPT tasks finished per ${bLabel}</h2>${charts.columns({ buckets, bucketMs: bMs, start: bStart, end: now, width: Math.floor(W / 2) - 20, yLabel: 'Tasks finished' })}</div>
      <div class="card"><h2>Tasks waiting for ChatGPT</h2>${charts.stepLine({ points, start: viewStart, end: now, width: Math.floor(W / 2) - 20, yLabel: 'Tasks waiting' })}</div>
    </div>
    <div class="card"><h2>Agent runs</h2>
      <p class="tiny muted">Each bar is one run of an agent (its calls with no gap over 20 minutes). Gaps between bars are times no agent was working.</p>
      ${workers.length ? charts.timeline({ rows: workers.map((w) => ({ key: w, label: w })), segs: runSegs, start: viewStart, end: now, width: W, kinds: ['chatgpt'] }) : '<p class="muted">No runs yet.</p>'}</div>
    <div class="card"><h2>Agents</h2>
      <p class="tiny muted">The number of tasks per run is set in the agent's instructions; the capacity column is how many fit in a 45-minute run at each agent's measured speed.</p>
      ${d.workers.length ? `<table class="small" style="width:100%">
      <tr class="muted"><td>Agent</td><td>Tasks done</td><td>Handed back</td><td>Rejected answers</td><td>Average task</td><td>Median</td><td>Longest</td><td>Written</td><td>Last finished</td><td>Capacity</td></tr>
      ${d.workers.map((w) => `<tr><td><b>${esc(w.worker)}</b></td><td>${w.done}</td><td>${w.released}</td><td>${w.rejections}</td><td>${mins(w.avg_task_s)}</td><td>${mins(w.median_task_s)}</td><td>${mins(w.max_task_s)}</td><td>${Number(w.chars).toLocaleString()} chars</td><td>${when(w.last_done)}</td><td>${advice(w.worker)}</td></tr>`).join('')}</table>` : '<p class="muted">No tasks finished in this period yet.</p>'}</div>
    <div class="card"><h2>Runs</h2>${d.runs.length ? `<table class="small" style="width:100%">
      <tr class="muted"><td>Agent</td><td>Started</td><td>Length</td><td>Tasks done</td><td>Rejected</td><td>Handed back</td><td>Errors</td><td>Calls</td></tr>
      ${d.runs.map((r) => `<tr><td>${esc(r.worker)}</td><td>${when(r.started)}</td><td>${mins(r.seconds)}</td><td><b>${r.tasks_done}</b></td><td>${r.rejected}</td><td>${r.released}</td><td>${r.errors}</td><td>${r.calls}</td></tr>`).join('')}</table>` : '<p class="muted">No runs yet.</p>'}</div>
    <div class="card"><h2>Latest tasks</h2>${d.tasks.length ? `<table class="small" style="width:100%">
      <tr class="muted"><td>#</td><td>Production</td><td>Step</td><td>Status</td><td>Agent</td><td>Waited</td><td>Took</td><td>Rejected</td><td>Written</td></tr>
      ${d.tasks.map((t) => `<tr><td>${t.id}</td><td>${esc(t.production || (t.step === 'systematize' ? 'Method Archive' : '—'))}</td><td>${esc(t.step || '')}: ${esc(t.operation)}</td><td>${esc(t.status === 'waiting' && t.claimed_by ? `claimed by ${t.claimed_by}` : t.status)}</td><td>${esc(t.done_by || '')}</td>
        <td>${mins(((t.claimed_at ? new Date(t.claimed_at) : new Date()) - new Date(t.created_at)) / 1000)}</td><td>${t.claimed_at && t.done_at ? mins((new Date(t.done_at) - new Date(t.claimed_at)) / 1000) : '—'}</td><td>${t.rejections || ''}</td><td>${t.result_chars ? `${Number(t.result_chars).toLocaleString()} chars` : ''}</td></tr>`).join('')}</table>` : '<p class="muted">No tasks yet.</p>'}</div>`;
  charts.wireTooltips(app);
  app.querySelector('#cgdays').onchange = (e) => { try { localStorage.setItem('pw.cgdays', e.target.value); } catch {} renderChatGPT(); };
  const mp = app.querySelector('#monproj');
  if (mp) mp.onchange = (e) => { try { localStorage.setItem('pw.monproj', e.target.value); } catch {} renderChatGPT(); };
  pollTimer = setTimeout(() => { if (['#/chatgpt', '#/monitor'].includes(location.hash)) renderChatGPT().catch(() => {}); }, 30000);
}

// ------------------------------------------------------------------ Method Archive
// Methods are saved once and locked. When one is saved, the app turns it into a fixed
// step-by-step writing process, used whenever a production is written with it.
const STATUS_TEXT = { new: 'queued', systematizing: 'building its process…', waiting_chatgpt: 'waiting for ChatGPT', ready: 'process ready', failed: 'process failed' };
const list = (title, items) => (items?.length ? `${title ? `<h4 style="margin:12px 0 4px">${title}</h4>` : ''}<ul class="small">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');

// ---------- ratings (Historical Impact 70% + Commercial Success 30%, see src/ratings.js)
const rNum = (c) => (!c ? '—' : c.score !== null && c.score !== undefined ? `${c.score}` : `${c.range[0]}–${c.range[1]}`);
const overallText = (r) => (!r ? '—' : r.overall !== null && r.overall !== undefined ? `${r.overall}` : `${r.overall_range[0]}–${r.overall_range[1]}`);
const band = (r) => (!r ? 'none' : r.overall_mid >= 80 ? 'hi' : r.overall_mid >= 60 ? 'mid' : r.overall_mid >= 40 ? 'lo' : 'min');
const scoreBadge = (x) => `<span class="score s-${band(x.rating)}" title="${x.rating ? `Overall ${overallText(x.rating)}/100 · Impact ${rNum(x.rating.impact)} · Commercial ${rNum(x.rating.commercial)} · ${x.rating.confidence} confidence${x.rating.provisional ? ' · provisional' : ''}${x.place ? ` · #${x.place.rank} of ${x.place.of} rated (top ${x.place.top_percent}%)` : ''}` : 'Not rated yet'}">${overallText(x.rating)}${x.rating?.provisional ? '<sup>p</sup>' : ''}</span>`;
const ratingLine = (r) => (!r ? 'Not rated yet' : `Overall ${overallText(r)}/100${r.provisional ? ' (provisional)' : ''} · Impact ${rNum(r.impact)} · Commercial ${rNum(r.commercial)} · ${r.confidence[0].toUpperCase()}${r.confidence.slice(1)} confidence`);
const filterOn = (f) => !!(f && (f.topPercent || f.minScore));
const passesFilter = (x, f) => !filterOn(f) || (!!x.rating && !!x.place && (!f.topPercent || x.place.top_percent <= f.topPercent) && (!f.minScore || x.rating.overall_mid >= f.minScore));
const filterText = (f) => (!filterOn(f) ? 'all playwrights' : [f.topPercent && `the top ${f.topPercent}%`, f.minScore && `rated ${f.minScore}+`].filter(Boolean).join(', ') + ' by rating');
const TOP_OPTIONS = [5, 10, 15, 20, 25, 33, 50, 75];
// Filter controls: "Top N%" and a minimum rating. ids are prefixed so two sets can share a page.
const filterControls = (f, pre) => `<span class="row" style="gap:6px"><select id="${pre}top" style="width:auto"><option value="">All playwrights</option>${TOP_OPTIONS.map((n) => `<option value="${n}" ${Number(f.topPercent) === n ? 'selected' : ''}>Top ${n}%</option>`).join('')}${f.topPercent && !TOP_OPTIONS.includes(Number(f.topPercent)) ? `<option value="${f.topPercent}" selected>Top ${f.topPercent}%</option>` : ''}</select>
  <label class="tiny muted" style="margin:0">min rating</label><input id="${pre}min" type="number" min="1" max="100" placeholder="any" value="${f.minScore || ''}" style="width:70px"></span>`;
const readFilter = (root, pre) => ({ topPercent: Number(root.querySelector(`#${pre}top`)?.value) || null, minScore: Number(root.querySelector(`#${pre}min`)?.value) || null });
const SORTS = {
  overall: { label: 'Overall rating', fn: (a, b) => (b.rating?.overall_mid ?? -1) - (a.rating?.overall_mid ?? -1) },
  impact: { label: 'Historical impact', fn: (a, b) => (b.rating?.impact.mid ?? -1) - (a.rating?.impact.mid ?? -1) },
  commercial: { label: 'Commercial success', fn: (a, b) => (b.rating?.commercial.mid ?? -1) - (a.rating?.commercial.mid ?? -1) },
  name: { label: 'Name (surname)', fn: () => 0 },
};
const sortMethods = (xs, key) => { const out = [...xs]; return key === 'name' ? out : out.sort((a, b) => SORTS[key].fn(a, b) || 0); }; // stable: ties stay in surname order
const matches = (x, q) => !q || `${x.playwright} ${x.title || ''} ${x.summary || ''} ${x.best_for || ''} ${x.rating?.key_works?.join(' ') || ''}`.toLowerCase().includes(q.toLowerCase());
const ss = { get: (k, d) => { try { return JSON.parse(sessionStorage.getItem(k)) ?? d; } catch { return d; } }, set: (k, v) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };

async function renderMethods(openId) {
  if (openId) return renderMethod(openId);
  const [methods, defFilter] = await Promise.all([api('/methods'), api('/settings/method-filter').catch(() => ({}))]);
  const rated = new Set(methods.filter((x) => x.rating).map((x) => x.playwright.toLowerCase())).size;
  const people = new Set(methods.map((x) => x.playwright.toLowerCase())).size;
  const st = ss.get('pw.methods.view', { q: '', sort: rated ? 'overall' : 'name', f: { topPercent: null, minScore: null }, ratedOnly: false });
  app.innerHTML = `
    <div class="card"><div class="row"><h1 class="grow" style="margin:0">Method Archive</h1><span class="small muted">${methods.length} methods · ${people} playwrights · ${rated} rated</span></div>
      <p class="muted small" style="margin:6px 0 0">The working methods of the great playwrights. Each one is turned into a fixed writing process used when you write a production with it. Playwrights are rated 1–100: <b>70% historical impact</b> (what changed because the work existed) and <b>30% commercial success</b> (paying demand in its own market).</p></div>
    <div class="card">
      <div class="mfilters">
        <input id="mq" type="search" placeholder="Search playwrights, works, styles…" value="${esc(st.q)}">
        <label class="small" style="margin:0">Sort <select id="msort" style="width:auto">${Object.entries(SORTS).map(([k, v]) => `<option value="${k}" ${st.sort === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
        <span class="small">Show ${filterControls(st.f, 'mf_')}</span>
        <label class="small" style="margin:0"><input type="checkbox" id="mrated" ${st.ratedOnly ? 'checked' : ''} style="width:auto"> Rated only</label>
      </div>
      <div class="row small" style="margin-top:8px"><span class="muted grow" id="mdef">Automatic suggestions draw from <b>${esc(filterText(defFilter))}</b>.</span><button class="sm" id="msetdef">Use this filter for suggestions</button></div>
      <div id="mcount" class="tiny muted" style="margin-top:10px"></div>
      <div class="mlist" id="mlist"></div>
    </div>
    <div class="card"><details><summary><b>Add a method</b></summary>
      <div class="grid2" style="margin-top:10px"><div><label>Playwright</label><input id="m_pw" placeholder="e.g. Henrik Ibsen"></div><div><label>Title (optional)</label><input id="m_title" placeholder="e.g. Notes on the modern drama"></div></div>
      <label>Sources (where the playwright explained the method)</label><input id="m_src" placeholder="Books, letters, interviews, with page numbers">
      <label>The method</label><textarea id="m_body" style="min-height:260px" placeholder="The method in full, as it should be followed."></textarea>
      <p class="tiny muted">Once saved, a method can't be edited.</p>
      <button class="primary" id="m_save">Save method</button></details></div>`;
  const v = (i) => app.querySelector(`#${i}`);
  const draw = () => {
    st.q = v('mq').value.trim(); st.sort = v('msort').value; st.f = readFilter(app, 'mf_'); st.ratedOnly = v('mrated').checked;
    ss.set('pw.methods.view', st);
    const shown = sortMethods(methods.filter((x) => matches(x, st.q) && passesFilter(x, st.f) && (!st.ratedOnly || x.rating)), st.sort);
    v('mcount').textContent = `${shown.length} of ${methods.length} shown${filterOn(st.f) ? ` · ${filterText(st.f)} (unrated playwrights are hidden by a rating filter)` : ''}`;
    let letter = '';
    v('mlist').innerHTML = shown.length ? shown.map((x) => {
      const L = st.sort === 'name' ? surnameLetter(x.playwright) : '';
      const head = L && L !== letter ? `<div class="mletter">${esc((letter = L))}</div>` : '';
      return `${head}<a class="mrow" href="#/methods/${x.id}">
        ${scoreBadge(x)}
        <span class="mname"><b>${esc(surnameFirst(x.playwright))}</b>${x.title ? `<span class="muted"> — ${esc(x.title)}</span>` : ''}
          <span class="tiny muted mbest">${esc(x.best_for || x.summary || '')}</span></span>
        <span class="mcomp tiny">${x.rating ? `<span title="Historical impact">Impact <b>${rNum(x.rating.impact)}</b></span><span title="Commercial success">Commercial <b>${rNum(x.rating.commercial)}</b></span><span class="muted">${esc(x.rating.confidence)}${x.place ? ` · #${x.place.rank}` : ''}</span>` : '<span class="muted">not rated yet</span>'}</span>
        ${x.status !== 'ready' ? `<span class="pill ${x.status === 'failed' ? 'failed' : 'running'}">${esc(STATUS_TEXT[x.status] || x.status)}</span>` : ''}
      </a>`;
    }).join('') : '<p class="muted small">No playwright matches.</p>';
  };
  // The search box redraws as you type only: a redraw on its "change" (when it loses focus)
  // would replace the list under the click that moved the focus.
  v('mq').oninput = draw;
  ['msort', 'mrated', 'mf_top', 'mf_min'].forEach((i) => { v(i).onchange = draw; });
  v('mf_min').oninput = draw;
  v('msetdef').onclick = (e) => act(e.target, async () => {
    const f = await api('/settings/method-filter', { method: 'PUT', body: readFilter(app, 'mf_') });
    v('mdef').innerHTML = `Automatic suggestions draw from <b>${esc(filterText(f))}</b>.`;
  }, 'Saved as the default for suggestions');
  v('m_save').onclick = (e) => {
    if (!confirm('Save this method? It will be locked once saved.')) return;
    act(e.target, async () => {
      const r = await api('/methods', { body: { playwright: v('m_pw').value, title: v('m_title').value, sources: v('m_src').value, body: v('m_body').value } });
      location.hash = `#/methods/${r.id}`;
    }, 'Saved. Its writing process is being built now.');
  };
  draw();
}

async function renderMethod(openId) {
  const x = await api(`/methods/${openId}`);
  const p = x.process || {}, r = x.rating;
  const factors = (c, names) => (c?.factors ? `<table class="ftable tiny">${Object.entries(names).map(([k, [label, max]]) => `<tr><td>${label}</td><td><b>${Array.isArray(c.factors[k]) ? c.factors[k].join('–') : c.factors[k] ?? '—'}</b> / ${max}</td></tr>`).join('')}</table>` : '');
  const ev = (kind) => (r?.evidence || []).filter((e) => e.kind === kind);
  const evList = (xs) => (xs.length ? `<ul class="small">${xs.map((e) => `<li>${esc(e.claim)}${e.explanation ? ` <span class="muted">${esc(e.explanation)}</span>` : ''}<br><span class="tiny muted">${[e.source, e.date, e.geography].filter(Boolean).map(esc).join(' · ')}</span></li>`).join('')}</ul>` : '<p class="tiny muted">No evidence listed.</p>');
  app.innerHTML = `<p class="small"><a href="#/methods">← All playwrights</a></p>
    <div class="card"><div class="row"><h1 class="grow" style="margin:0">${esc(x.playwright)}</h1>${scoreBadge(x)}</div>
      ${x.title ? `<p class="muted" style="margin:4px 0 0">${esc(x.title)}</p>` : ''}
      <p class="small" style="margin:10px 0 0"><b>${esc(ratingLine(r))}</b>${x.place ? ` <span class="muted">· #${x.place.rank} of ${x.place.of} rated playwrights (top ${x.place.top_percent}%)</span>` : ''}</p>
      ${r?.summary ? `<p class="small" style="margin:6px 0 0">${esc(r.summary)}</p>` : ''}
      ${p.summary ? `<p class="small muted" style="margin:10px 0 0"><b>Method:</b> ${esc(p.summary)}</p>` : ''}
      ${p.best_for ? `<p class="small muted" style="margin:4px 0 0"><b>Best for:</b> ${esc(p.best_for)}</p>` : ''}
      ${x.status !== 'ready' ? `<p><span class="pill ${x.status === 'failed' ? 'failed' : 'running'}">${esc(STATUS_TEXT[x.status] || x.status)}</span></p>` : ''}
      ${x.error ? `<p class="error">${esc(x.error)}</p><button id="m_retry" class="sm">Build the process again</button>` : ''}
    </div>
    ${r ? `<div class="card"><h2>Rating</h2>
      <div class="grid2">
        <div><h3 style="margin:0 0 4px">Historical impact · ${rNum(r.impact)} <span class="tiny muted">(70%)</span></h3>
          ${factors(r.impact, { consequence: ['Consequence', 40], scale: ['Scale', 25], contribution: ['Contribution', 25], durability: ['Durability', 10] })}
          ${r.impact.notes ? `<p class="small">${esc(r.impact.notes)}</p>` : ''}</div>
        <div><h3 style="margin:0 0 4px">Commercial success · ${rNum(r.commercial)} <span class="tiny muted">(30%)</span></h3>
          ${factors(r.commercial, { paid_demand: ['Paid demand', 50], sustained_demand: ['Sustained demand', 30], new_markets: ['New markets', 20] })}
          ${r.commercial.raw_figures ? `<p class="small"><b>Figures:</b> ${esc(r.commercial.raw_figures)}</p>` : ''}
          ${r.commercial.notes ? `<p class="small">${esc(r.commercial.notes)}</p>` : ''}</div>
      </div>
      ${r.key_works?.length ? `<p class="small"><b>Key works:</b> ${r.key_works.map(esc).join('; ')}</p>` : ''}
      ${r.influence_note ? `<p class="small"><b>Influence on other playwrights:</b> ${esc(r.influence_note)}</p>` : ''}
      <details><summary class="small">Evidence (${(r.evidence || []).length})</summary>
        <h4 style="margin:10px 0 4px">Impact</h4>${evList(ev('impact'))}<h4 style="margin:10px 0 4px">Commercial</h4>${evList(ev('commercial'))}</details>
      <p class="tiny muted">${r.reviewer ? `Rated by ${esc(r.reviewer)}` : 'Rated'}${r.rated_at ? ` on ${new Date(r.rated_at).toLocaleDateString()}` : ''}${r.second_review ? ' · second review' : ''}${r.provisional ? ' · provisional: the evidence supports a range, ranked by its middle' : ''}</p>
    </div>` : ''}
    <div class="card"><h2>The method</h2>
      ${x.sources ? `<p class="small muted">Sources: ${esc(x.sources)}</p>` : ''}
      ${x.process ? `
        <details open><summary><b>Core principles</b></summary>${list('', p.core_principles)}</details>
        ${p.stages?.length ? `<details><summary><b>Stages, in order (${p.stages.length})</b></summary><ol class="small">${p.stages.map((s) => `<li><b>${esc(s.name)}</b>: ${esc(s.purpose)}<br><span class="muted">How:</span> ${esc(s.instructions)}<br><span class="muted">Produces:</span> ${esc(s.output)}</li>`).join('')}</ol></details>` : ''}
        <details><summary><b>Structure, scenes and dialogue</b></summary>${list('Structure', p.structure_rules)}${list('Scenes', p.scene_rules)}${list('Dialogue', p.dialogue_rules)}</details>
        <details><summary><b>Revision checklist and what to avoid</b></summary>${list('Revision checklist', p.revision_checklist)}${list('Avoid', p.avoid)}</details>
        ${p.gaps?.length ? `<details><summary><b>Gaps</b> <span class="tiny muted">(what the process could not capture)</span></summary>${list('', p.gaps)}</details>` : ''}`
      : '<p class="muted small">The process is being built. This page refreshes itself.</p>'}
      <details><summary><b>The method as written</b></summary><div class="small" style="white-space:pre-wrap;margin-top:8px">${esc(x.body)}</div></details>
    </div>`;
  const rt = app.querySelector('#m_retry');
  if (rt) rt.onclick = (e) => act(e.target, async () => { await api(`/methods/${x.id}/systematize`, { body: {} }); renderMethods(x.id); });
  if (!['ready', 'failed'].includes(x.status)) pollTimer = setTimeout(() => { if (location.hash === `#/methods/${openId}`) renderMethods(openId); }, 5000);
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ Moral Bank
// "Moral of the story" texts. A written work draws on one only when it genuinely fits.
async function renderMorals() {
  const rows = await api('/morals');
  app.innerHTML = `<div class="card"><h1>Moral Bank</h1>
      <p class="small muted">"Moral of the story" texts. When a new play or book is written, Playwright checks this bank and draws on a moral only when one genuinely fits the work; most works use none.</p></div>
    <div class="card"><h2>Morals (${rows.length})</h2>${rows.length ? `<div class="list">${rows.map((m) => `<div data-nodraft style="margin-bottom:16px">
      <input data-title="${m.id}" value="${esc(m.title)}" placeholder="Short label (optional)">
      <textarea data-body="${m.id}" style="min-height:110px">${esc(m.body)}</textarea>
      <div class="row"><button class="sm" data-save="${m.id}">Save changes</button><button class="sm" data-del="${m.id}">Remove</button></div></div>`).join('')}</div>` : '<p class="small muted">None yet.</p>'}</div>
    <div class="card"><h2>Add a moral</h2>
      <label>Short label (optional)</label><input id="mo_title">
      <label>The moral</label><textarea id="mo_body" style="min-height:140px"></textarea>
      <button class="primary" id="mo_save">Add to the bank</button></div>`;
  const v = (i) => app.querySelector(`#${i}`);
  v('mo_save').onclick = (e) => act(e.target, async () => { await api('/morals', { body: { title: v('mo_title').value, body: v('mo_body').value } }); clearDrafts('#/morals'); route(); }, 'Added');
  app.querySelectorAll('[data-save]').forEach((b) => (b.onclick = () => act(b, async () => {
    const k = b.dataset.save;
    await api(`/morals/${k}`, { method: 'PATCH', body: { title: app.querySelector(`[data-title="${k}"]`).value, body: app.querySelector(`[data-body="${k}"]`).value } });
  }, 'Saved')));
  app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => confirm('Remove this moral from the bank?') && act(b, async () => { await api(`/morals/${b.dataset.del}`, { method: 'DELETE' }); route(); })));
}

// ------------------------------------------------------------------ site logins
async function renderLogins() {
  const rows = await api('/site-logins');
  app.innerHTML = `<div class="card"><h1>Site logins</h1>
    <p class="small muted">Research sources on password-protected sites (PAM, and the other sites behind a "Private preview" password page) can only be read if the server knows the password. Save it here once per site. It is stored encrypted and never shown again; to change it, save the site again.</p>
    <div class="grid2">
      <div><label>Site address</label><input id="lh" placeholder="pam-em80.onrender.com"></div>
      <div><label>Name (optional)</label><input id="ll" placeholder="PAM"></div>
      <div><label>Site password</label><input id="lp" type="password" autocomplete="new-password"></div>
      <div><label>Access key (optional, sent as a Bearer token)</label><input id="lt" type="password" autocomplete="new-password"></div>
    </div>
    <div style="margin-top:12px"><button class="primary" id="lsave">Save login</button></div></div>
    <div class="card"><h2>Saved</h2>${rows.length ? `<div class="list">${rows.map((r) => `<div class="row"><div class="grow"><b>${esc(r.label || r.host)}</b> <span class="small muted">${esc(r.host)} · ${[r.hasPassword && 'password', r.hasToken && 'access key'].filter(Boolean).join(' + ')} · saved ${esc(ago(r.updated_at))}</span></div>
      <button class="sm" data-del="${esc(r.host)}">Remove</button></div>`).join('')}</div>` : '<p class="small muted">None yet.</p>'}</div>
    <div class="card"><h2>Test a link</h2><p class="small muted">Reads one address the way Research will, and shows what came back.</p>
      <div class="row"><input id="tu" class="grow" placeholder="https://pam-em80.onrender.com/..."><button id="tgo">Test</button></div><div id="tout" class="small" style="margin-top:8px"></div></div>`;
  const v = (id) => app.querySelector(`#${id}`);
  v('lsave').onclick = (e) => act(e.target, async () => {
    await api('/site-logins', { body: { host: v('lh').value, label: v('ll').value, gatePassword: v('lp').value, token: v('lt').value } });
    route();
  }, 'Login saved');
  app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => confirm(`Remove the login for ${b.dataset.del}?`) && act(b, async () => { await api(`/site-logins/${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' }); route(); })));
  v('tgo').onclick = (e) => act(e.target, async () => {
    const r = await api('/site-logins/test', { body: { url: v('tu').value } });
    v('tout').innerHTML = r.ok ? `<b>Read it.</b> ${esc(r.title || '')} (${r.chars.toLocaleString()} characters)<pre style="white-space:pre-wrap">${esc(r.sample)}</pre>`
      : `<span class="error">${esc(r.error)}</span>${r.needsLogin ? ` <a href="#" id="fill">Add a login for ${esc(r.needsLogin)}</a>` : ''}`;
    const f = app.querySelector('#fill'); if (f) f.onclick = (ev) => { ev.preventDefault(); v('lh').value = r.needsLogin; v('lp').focus(); };
  });
}
