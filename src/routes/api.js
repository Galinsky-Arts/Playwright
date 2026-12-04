import express from 'express';
import multer from 'multer';
import { q, one, many, log } from '../db.js';
import { config, providerStatus } from '../config.js';
import { enqueue, register } from '../jobs.js';
import { initSteps, advance, approve, rerunFrom } from '../pipeline/runner.js';
import { STEP_DEFS, stepsFor, defaultSettings } from '../pipeline/steps.js';
import { regenerate } from '../pipeline/clips.js';
import { layout } from '../pipeline/layout.js';
import { mixProject, masterProject } from '../pipeline/mix.js';
import { SPACES } from '../pipeline/spaces.js';
import { deliver } from '../pipeline/deliver.js';
import { peaks } from '../audio.js';
import * as gen from '../providers/gen.js';
import { VOICE_PROVIDERS, available as voiceAvailable } from '../providers/voices.js';
import { MUSIC_PROVIDERS, SFX_PROVIDERS, musicAvailable } from '../providers/soundscape.js';
import { LICENCES, LICENCES_CHECKED } from '../licences.js';
import { save as saveBlob } from '../storage.js';
import { searchAll, fetchText, fetchResearchSource, parseSourceList } from '../sources.js';
import { listLogins, saveLogin, deleteLogin } from '../sitelogins.js';
import { clipMenu } from '../clipmenu.js';
import { copies } from '../copies.js';
import { monitor } from '../monitor.js';
import fs from 'node:fs';
import os from 'node:os';
import * as hiring from '../hiring.js';
import { textOf, fetchDocument, addDocument, listDocuments, removeDocument } from '../documents.js';

export const api = express.Router();
// The Monitor page's timelines and statistics (src/monitor.js).
api.use(monitor);
// The studio's right-click clip menu (src/clipmenu.js).
api.use(clipMenu);
// Copies of a production, one per casting method (src/copies.js).
api.use(copies);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 10 } });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(req.method, req.path, e);
  res.status(e.status || 500).json({ error: e.message });
});
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const id = (req, k = 'id') => { const n = Number(req.params[k]); if (!Number.isInteger(n)) throw bad('bad id'); return n; };

// ------------------------------------------------------------ meta
api.get('/meta', wrap(async (req, res) => {
  res.json({
    providers: providerStatus(),
    voiceProviders: Object.entries(VOICE_PROVIDERS).map(([k, v]) => ({ key: k, ...v, available: voiceAvailable(k) })),
    musicProviders: Object.entries(MUSIC_PROVIDERS).map(([k, v]) => ({ key: k, ...v, available: musicAvailable(k) })),
    sfxProviders: Object.entries(SFX_PROVIDERS).map(([k, v]) => ({ key: k, ...v, available: musicAvailable(k) })),
    spaces: Object.entries(SPACES).map(([key, v]) => ({ key, label: v.label })),
    steps: Object.fromEntries(Object.entries(STEP_DEFS).map(([k, v]) => [k, { label: v.label, help: v.help }])),
    stepOrder: { radio_play: stepsFor('radio_play'), audiobook: stepsFor('audiobook') },
    stepOrderWrite: { radio_play: stepsFor('radio_play', 'write'), audiobook: stepsFor('audiobook', 'write') },
    stepOrderDocudrama: { radio_play: stepsFor('radio_play', 'docudrama'), audiobook: stepsFor('radio_play', 'docudrama') },
    defaults: { radio_play: defaultSettings('radio_play'), audiobook: defaultSettings('audiobook') },
  });
}));

// ------------------------------------------------------------ licences
api.get('/licences', (req, res) => res.json({ checked: LICENCES_CHECKED, licences: LICENCES }));

// ------------------------------------------------------------ projects
api.get('/projects', wrap(async (req, res) => {
  res.json(await many(`SELECT p.id, p.title, p.kind, p.settings->>'mode' AS mode, p.status, p.updated_at, p.created_at,
      (SELECT key FROM steps s WHERE s.project_id=p.id AND s.status NOT IN ('done','skipped') ORDER BY ord LIMIT 1) AS current_step,
      (SELECT duration_ms FROM renders r WHERE r.project_id=p.id ORDER BY id DESC LIMIT 1) AS duration_ms
    FROM projects p ORDER BY updated_at DESC LIMIT 200`));
}));

api.post('/projects', wrap(async (req, res) => {
  const { prompt = '', title = '', modes = {}, settings = {}, sourceText, start = true, methodIds = [] } = req.body || {};
  const mode = ['write', 'docudrama'].includes(settings.mode) ? settings.mode : 'adapt';
  const kind = mode === 'docudrama' ? 'radio_play' : req.body?.kind; // a docudrama is a full-cast radio production
  if (!['audiobook', 'radio_play'].includes(kind)) throw bad('kind must be audiobook or radio_play');
  if (!prompt.trim() && !sourceText) throw bad('Describe what to make, or paste the text.');
  if (mode === 'docudrama') settings.narrator ||= 'Narrator';
  // Writing: one production per chosen method (none chosen = the house method).
  const runs = mode === 'write' ? (methodIds.length ? methodIds.map(Number) : [null]) : [undefined];
  const ids = [];
  for (const methodId of runs) {
    const m = methodId ? await one('SELECT playwright FROM methods WHERE id=$1', [methodId]) : null;
    if (methodId && !m) throw bad(`No method ${methodId} in the archive`);
    const s = { ...defaultSettings(kind), ...settings, mode, researchSources: parseSourceList(settings.researchSources), ...(mode === 'write' ? { methodId } : {}) };
    delete s.targetMinutes; // length follows the script as written
    const t = mode === 'write' && m && runs.length > 1 ? `${title || 'Untitled'} (${m.playwright} method)` : title || 'Untitled';
    const p = await one(`INSERT INTO projects (kind, prompt, title, settings, source) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [kind, prompt, t, s, sourceText && mode === 'adapt' ? { origin: 'pasted', text: sourceText } : {}]);
    await initSteps(p.id, kind, modes, mode);
    await log(p.id, `Project created (${mode === 'docudrama' ? 'docudrama from the public record' : kind === 'audiobook' ? 'audiobook' : 'radio play'}${mode === 'write' ? `, written with ${m ? `${m.playwright}'s method` : 'the house method'}` : ''}).`);
    if (start) await advance(p.id);
    ids.push(p.id);
  }
  res.json({ id: ids[0], ids });
}));

api.get('/projects/:id', wrap(async (req, res) => {
  const pid = id(req);
  const p = await one('SELECT * FROM projects WHERE id=$1', [pid]);
  if (!p) return res.status(404).json({ error: 'not found' });
  const sourceLen = p.source?.text?.length || 0;
  p.source = { ...p.source, text: undefined, preview: p.source?.text?.slice(0, 4000), length: sourceLen };
  if (p.research?.raw) p.research.raw = p.research.raw.slice(0, 20000);
  if (p.research) delete p.research.provided_text;
  if (p.plan?.factbase) { // large: the counts are enough for the page; the full lists have their own address
    const fb = p.plan.factbase;
    p.plan.factbase = { facts: fb.facts.length, quotes: fb.quotes.length, people: fb.people, sample: { facts: fb.facts.filter((f) => f.weight >= 5).slice(0, 40), quotes: fb.quotes.slice(0, 20) } };
  }
  if (p.plan?.script) p.plan.script = { cues: p.plan.script.length };
  const [steps, cast, counts, events, renders, documents] = await Promise.all([
    many('SELECT * FROM steps WHERE project_id=$1 ORDER BY ord', [pid]),
    many(`SELECT c.*, v.name AS voice_name, v.provider AS voice_provider, v.sample_path AS voice_sample,
            (SELECT count(*)::int FROM clips k WHERE k.project_id=$1 AND k.character_id=c.id) AS lines,
            (SELECT count(*)::int FROM clips k WHERE k.project_id=$1 AND k.character_id=c.id AND k.status IN ('awaiting_upload','failed') AND k.track='voice') AS waiting
          FROM project_cast pc JOIN characters c ON c.id=pc.character_id LEFT JOIN voices v ON v.id=c.voice_id
          WHERE pc.project_id=$1 ORDER BY lines DESC`, [pid]),
    many(`SELECT track, status, count(*)::int AS n FROM clips WHERE project_id=$1 GROUP BY 1,2`, [pid]),
    many('SELECT * FROM events WHERE project_id=$1 ORDER BY id DESC LIMIT 80', [pid]),
    many('SELECT id, duration_ms, bytes, emailed_to, created_at FROM renders WHERE project_id=$1 ORDER BY id DESC', [pid]),
    listDocuments(pid),
  ]);
  res.json({ project: p, steps, cast, counts, events, renders, documents });
}));

api.patch('/projects/:id', wrap(async (req, res) => {
  const pid = id(req);
  const { title, settings, brief, research, prompt } = req.body || {};
  if (title != null) await q('UPDATE projects SET title=$2 WHERE id=$1', [pid, title]);
  if (prompt != null) await q('UPDATE projects SET prompt=$2 WHERE id=$1', [pid, prompt]);
  if (settings) await q('UPDATE projects SET settings = settings || $2 WHERE id=$1', [pid, settings.researchSources !== undefined ? { ...settings, researchSources: parseSourceList(settings.researchSources) } : settings]);
  if (brief) await q(`UPDATE projects SET plan = jsonb_set(plan, '{brief}', COALESCE(plan->'brief','{}') || $2) WHERE id=$1`, [pid, brief]);
  if (research) await q('UPDATE projects SET research = research || $2 WHERE id=$1', [pid, research]);
  await q('UPDATE projects SET updated_at=now() WHERE id=$1', [pid]);
  res.json({ ok: true });
}));

api.delete('/projects/:id', wrap(async (req, res) => {
  const pid = id(req);
  await q(`DELETE FROM blobs WHERE key LIKE $1`, [`projects/${pid}/%`]);
  await q('DELETE FROM projects WHERE id=$1', [pid]);
  res.json({ ok: true });
}));

api.post('/projects/:id/:action(start|pause|resume)', wrap(async (req, res) => {
  const pid = id(req);
  if (req.params.action === 'pause') await q(`UPDATE projects SET status='paused' WHERE id=$1`, [pid]);
  else {
    await q(`UPDATE projects SET status='running' WHERE id=$1`, [pid]);
    // Resume interrupted fan-out steps by re-queuing their unfinished clips.
    const running = await many(`SELECT key FROM steps WHERE project_id=$1 AND status IN ('running','queued','failed')`, [pid]);
    for (const s of running) await q(`UPDATE steps SET status='pending' WHERE project_id=$1 AND key=$2`, [pid, s.key]);
    await advance(pid);
  }
  res.json({ ok: true });
}));

api.patch('/projects/:id/steps/:key', wrap(async (req, res) => {
  const { mode } = req.body || {};
  if (!['auto', 'manual'].includes(mode)) throw bad('mode must be auto or manual');
  await q('UPDATE steps SET mode=$3 WHERE project_id=$1 AND key=$2', [id(req), req.params.key, mode]);
  res.json({ ok: true });
}));
api.post('/projects/:id/steps/:key/approve', wrap(async (req, res) => { await approve(id(req), req.params.key); res.json({ ok: true }); }));
api.post('/projects/:id/steps/:key/rerun', wrap(async (req, res) => { await rerunFrom(id(req), req.params.key); res.json({ ok: true }); }));
api.post('/projects/:id/steps/:key/skip', wrap(async (req, res) => {
  const pid = id(req);
  await q(`UPDATE steps SET status='skipped', message='Skipped' WHERE project_id=$1 AND key=$2`, [pid, req.params.key]);
  await advance(pid); res.json({ ok: true });
}));

// ------------------------------------------------------------ source text
api.post('/projects/:id/source/search', wrap(async (req, res) => res.json(await searchAll(String(req.body?.query || '')))));
api.post('/projects/:id/source/select', wrap(async (req, res) => {
  const pid = id(req); const c = req.body?.candidate;
  if (!c?.origin) throw bad('candidate required');
  const text = await fetchText(c);
  await q('UPDATE projects SET source=$2 WHERE id=$1', [pid, { ...c, text }]);
  res.json({ ok: true, length: text.length });
}));
api.post('/projects/:id/source/text', upload.single('file'), wrap(async (req, res) => {
  const pid = id(req);
  const text = req.file ? req.file.buffer.toString('utf8') : String(req.body?.text || '');
  if (text.length < 50) throw bad('That text is too short.');
  await q('UPDATE projects SET source=$2 WHERE id=$1', [pid, { origin: req.file ? 'upload' : 'pasted', title: req.file?.originalname, text }]);
  res.json({ ok: true, length: text.length });
}));
// ------------------------------------------------------------ docudrama documents
// Large files (a 550-page report) go to disk, not memory.
const docUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 300 * 1024 * 1024, files: 20 } });
api.get('/projects/:id/documents', wrap(async (req, res) => res.json(await listDocuments(id(req)))));
api.get('/projects/:id/documents/:doc/text', wrap(async (req, res) => {
  const d = await one('SELECT text FROM project_documents WHERE project_id=$1 AND id=$2', [id(req), Number(req.params.doc)]);
  res.type('text/plain').send(d?.text || '');
}));
api.post('/projects/:id/documents', docUpload.array('files', 20), wrap(async (req, res) => {
  const pid = id(req);
  const added = [];
  try {
    for (const f of req.files || []) {
      const t = await textOf(await fs.promises.readFile(f.path), { name: f.originalname, type: f.mimetype, log: (m, l) => log(pid, m, l) });
      if ((t.text || '').length < 50) throw bad(`${f.originalname}: no readable text.`);
      added.push(await addDocument(pid, { origin: 'upload', title: f.originalname.replace(/\.[a-z0-9]+$/i, ''), note: String(req.body?.note || ''), text: t.text, pages: t.pages || null }));
      await log(pid, `Document added: ${f.originalname} (${t.text.length.toLocaleString()} characters${t.pages ? `, ${t.pages} pages` : ''}).`);
    }
    if (req.body?.text && String(req.body.text).length >= 50) {
      added.push(await addDocument(pid, { origin: 'upload', title: String(req.body.title || 'Pasted text'), text: String(req.body.text) }));
    }
    for (const s of parseSourceList(req.body?.links || '')) {
      const d = await fetchDocument(s.url, { log: (m, l) => log(pid, m, l) });
      added.push(await addDocument(pid, { origin: 'link', title: d.title || s.note || s.url, url: d.url, note: s.note, text: d.text, pages: d.pages || null }));
    }
  } finally { for (const f of req.files || []) fs.promises.unlink(f.path).catch(() => {}); }
  res.json({ ok: true, added });
}));
api.delete('/projects/:id/documents/:doc', wrap(async (req, res) => { await removeDocument(id(req), Number(req.params.doc)); res.json({ ok: true }); }));
// The extracted record and the fact-check report, for review.
api.get('/projects/:id/record', wrap(async (req, res) => {
  const p = await one(`SELECT plan->'factbase' AS factbase, plan->'bible' AS bible, plan->'factcheck' AS factcheck, plan->'findNotes' AS find_notes FROM projects WHERE id=$1`, [id(req)]);
  res.json(p || {});
}));

api.get('/projects/:id/source/text', wrap(async (req, res) => {
  const p = await one(`SELECT source->>'text' AS text FROM projects WHERE id=$1`, [id(req)]);
  res.type('text/plain').send(p?.text || '');
}));

// ------------------------------------------------------------ clips (the studio)
api.get('/projects/:id/clips', wrap(async (req, res) => {
  res.json(await many(`SELECT k.*, c.name AS character_name FROM clips k LEFT JOIN characters c ON c.id=k.character_id
                       WHERE k.project_id=$1 ORDER BY k.seq`, [id(req)]));
}));

// Studio lanes (rows): pan and volume per row; extra rows per character.
api.get('/projects/:id/lanes', wrap(async (req, res) => {
  const { resolveLanes } = await import('../pipeline/lanes.js');
  res.json(await resolveLanes(id(req)));
}));
api.patch('/projects/:id/lanes/:lane', wrap(async (req, res) => {
  const pid = id(req); const lane = String(req.params.lane).replace(/[^\w-]/g, '').slice(0, 40);
  const b = req.body || {}; const x = {};
  if ('pan' in b) x.pan = Math.max(-1, Math.min(1, Number(b.pan) || 0));
  if ('gain_db' in b) x.gain_db = Math.max(-30, Math.min(12, Number(b.gain_db) || 0));
  if (typeof b.name === 'string') x.name = b.name.slice(0, 80);
  await q(`UPDATE projects SET settings = jsonb_set(settings, '{lanes}', COALESCE(settings->'lanes', '{}'::jsonb) || jsonb_build_object($2::text, COALESCE(settings->'lanes'->$2, '{}'::jsonb) || $3::jsonb)) WHERE id=$1`, [pid, lane, JSON.stringify(x)]);
  res.json({ ok: true });
}));
api.post('/projects/:id/lanes', wrap(async (req, res) => {
  const pid = id(req); const b = req.body || {};
  const ch = await one('SELECT id, name FROM characters WHERE id=$1', [Number(b.character_id)]);
  if (!ch) throw bad('Choose a character for the new row.');
  const lane = `c${ch.id}-${Date.now().toString(36)}`;
  const x = { track: 'voice', character_id: ch.id, name: (b.name || `${ch.name} (2)`).slice(0, 80), pan: Math.max(-1, Math.min(1, Number(b.pan) || 0)), gain_db: 0 };
  await q(`UPDATE projects SET settings = jsonb_set(settings, '{lanes}', COALESCE(settings->'lanes', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb)) WHERE id=$1`, [pid, lane, JSON.stringify(x)]);
  res.json({ id: lane });
}));
api.delete('/projects/:id/lanes/:lane', wrap(async (req, res) => {
  const pid = id(req); const lane = String(req.params.lane);
  if (!/^c\d+-/.test(lane)) throw bad('Only extra rows can be removed.');
  await q(`UPDATE clips SET params = params - 'lane' WHERE project_id=$1 AND params->>'lane' = $2`, [pid, lane]);
  await q(`UPDATE projects SET settings = jsonb_set(settings, '{lanes}', COALESCE(settings->'lanes', '{}'::jsonb) - $2::text) WHERE id=$1`, [pid, lane]);
  res.json({ ok: true });
}));
// Move a line (or all of its character's lines in that scene) onto a lane.
api.post('/clips/:id/lane', wrap(async (req, res) => {
  const c = await one('SELECT * FROM clips WHERE id=$1', [id(req)]);
  if (!c) throw bad('no such clip');
  const lane = req.body?.lane ? String(req.body.lane).slice(0, 40) : null;
  const set = lane ? `params = params || jsonb_build_object('lane', '${lane.replace(/[^\w-]/g, '')}'::text)` : `params = params - 'lane'`;
  if (req.body?.scene) await q(`UPDATE clips SET ${set} WHERE project_id=$1 AND character_id=$2 AND scene=$3 AND track='voice'`, [c.project_id, c.character_id, c.scene]);
  else await q(`UPDATE clips SET ${set} WHERE id=$1`, [c.id]);
  res.json({ ok: true });
}));

const CLIP_FIELDS = ['text', 'direction', 'emotion', 'character_id', 'start_ms', 'locked', 'gain_db', 'fade_in_ms', 'fade_out_ms'];
api.patch('/clips/:id', wrap(async (req, res) => {
  const cid = id(req); const b = req.body || {};
  const sets = []; const vals = [cid];
  for (const f of CLIP_FIELDS) if (f in b) { vals.push(b[f]); sets.push(`${f}=$${vals.length}`); }
  if (b.params) { vals.push(b.params); sets.push(`params = params || $${vals.length}`); }
  if (!sets.length) throw bad('nothing to change');
  const c = await one(`UPDATE clips SET ${sets.join(', ')}, updated_at=now() WHERE id=$1 RETURNING project_id`, vals);
  if ('start_ms' in b || 'text' in b || b.relayout) await layout(c.project_id);
  if (b.regenerate) await regenerate(cid);
  res.json({ ok: true });
}));
api.post('/clips/:id/regenerate', wrap(async (req, res) => { await regenerate(id(req)); res.json({ ok: true }); }));
api.post('/clips/:id/takes/:i/restore', wrap(async (req, res) => {
  const cid = id(req); const i = Number(req.params.i);
  const c = await one('SELECT * FROM clips WHERE id=$1', [cid]);
  const t = c?.takes?.[i]; if (!t) throw bad('no such take');
  const takes = [...c.takes]; takes[i] = { audio_path: c.audio_path, duration_ms: c.duration_ms, at: new Date() };
  await q(`UPDATE clips SET audio_path=$2, duration_ms=$3, takes=$4, status='ready' WHERE id=$1`, [cid, t.audio_path, t.duration_ms, JSON.stringify(takes)]);
  await layout(c.project_id);
  res.json({ ok: true });
}));
api.post('/projects/:id/clips', wrap(async (req, res) => {
  const pid = id(req); const b = req.body || {};
  const after = Number(b.after_seq ?? 1e9);
  await q('UPDATE clips SET seq = seq + 1 WHERE project_id=$1 AND seq > $2', [pid, after]);
  const prev = await one('SELECT scene, scene_title FROM clips WHERE project_id=$1 AND seq <= $2 ORDER BY seq DESC LIMIT 1', [pid, after]);
  const track = ['voice', 'sfx', 'music'].includes(b.track) ? b.track : 'voice';
  const kind = track === 'voice' ? 'line' : track === 'music' ? 'music' : (b.kind === 'ambience' ? 'ambience' : 'sfx');
  const c = await one(`INSERT INTO clips (project_id, seq, scene, scene_title, track, kind, text, direction, emotion, character_id, params)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [pid, Math.min(after + 1, 1e9), prev?.scene || 0, prev?.scene_title || '', track, kind, b.text || '', b.direction || '', b.emotion || null, b.character_id || null, b.params || {}]);
  await layout(pid);
  if (b.text) await regenerate(c.id);
  res.json({ id: c.id });
}));
api.delete('/clips/:id', wrap(async (req, res) => {
  const c = await one('DELETE FROM clips WHERE id=$1 RETURNING project_id', [id(req)]);
  if (c) await layout(c.project_id);
  res.json({ ok: true });
}));
api.get('/clips/:id/peaks', wrap(async (req, res) => {
  const c = await one('SELECT audio_path FROM clips WHERE id=$1', [id(req)]);
  if (!c?.audio_path) return res.json([]);
  // Peaks per second (40 by default; up to 400 for a zoomed-in waveform).
  const ps = Math.min(400, Math.max(10, Number(req.query.ps) || 40));
  res.set('Cache-Control', 'private, max-age=86400').json(await peaks(c.audio_path, ps));
}));
api.post('/projects/:id/relayout', wrap(async (req, res) => { res.json({ length_ms: await layout(id(req)) }); }));

// Export from the studio: re-mix, and optionally email.
api.post('/projects/:id/export', wrap(async (req, res) => {
  const pid = id(req);
  await enqueue('export', { projectId: pid, email: req.body?.email ?? null, maxAttempts: 1 }, { projectId: pid });
  await log(pid, 'Export queued.');
  res.json({ ok: true });
}));
register('export', async ({ projectId, email }) => {
  await layout(projectId);
  await mixProject(projectId);
  const r = await masterProject(projectId);
  await log(projectId, `Exported and mastered ${(r.bytes / 1e6).toFixed(1)} MB.`);
  if (email) {
    const p = await one('SELECT * FROM projects WHERE id=$1', [projectId]);
    const d = await deliver(p, email);
    await log(projectId, d.message);
  }
});

// ------------------------------------------------------------ voices
api.get('/voices', wrap(async (req, res) => {
  res.json(await many(`SELECT v.*, (SELECT array_agg(c.name || CASE WHEN c.work <> '' THEN ' (' || c.work || ')' ELSE '' END) FROM characters c WHERE c.voice_id=v.id) AS used_by
                       FROM voices v ORDER BY updated_at DESC`));
}));
api.get('/voices/stock', wrap(async (req, res) => res.json(await gen.listStock(String(req.query.provider), String(req.query.q || '')))));

api.post('/voices/design', wrap(async (req, res) => {
  const { provider, name, description, previewText, tags = [] } = req.body || {};
  if (!provider || !name || !description) throw bad('provider, name and description are required');
  const d = await gen.designVoice(provider, { name, description, previewText });
  const sample = d.sample ? await saveBlob('voices', d.sampleExt || 'mp3', d.sample) : null;
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, sample_path, origin, tags) VALUES ($1,$2,$3,$4,$5,'designed',$6) RETURNING *`,
    [name, provider, d.providerVoiceId, description, sample, tags]);
  res.json(v);
}));
api.post('/voices/clone', upload.array('files', 10), wrap(async (req, res) => {
  const { provider, name, description = '' } = req.body || {};
  if (!req.files?.length) throw bad('Upload at least one audio sample.');
  const files = req.files.map((f) => ({ buffer: f.buffer, filename: f.originalname }));
  const pvid = await gen.cloneVoice(provider, { name, description, files });
  const sample = await saveBlob('voices', (req.files[0].originalname.split('.').pop() || 'mp3').toLowerCase(), req.files[0].buffer);
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, sample_path, origin) VALUES ($1,$2,$3,$4,$5,'cloned') RETURNING *`,
    [name, provider, pvid, description, sample]);
  res.json(v);
}));
api.post('/voices/import', wrap(async (req, res) => {
  const { provider, provider_voice_id, name, description = '' } = req.body || {};
  if (!provider || !provider_voice_id) throw bad('provider and provider_voice_id are required');
  res.json(await one(`INSERT INTO voices (name, provider, provider_voice_id, description, origin) VALUES ($1,$2,$3,$4,'library') RETURNING *`,
    [name || provider_voice_id, provider, provider_voice_id, description]));
}));
api.post('/voices/:id/preview', wrap(async (req, res) => {
  const v = await one('SELECT * FROM voices WHERE id=$1', [id(req)]);
  const text = String(req.body?.text || 'Good evening, ladies and gentlemen. Tonight, a tale of courage and betrayal.');
  const out = await gen.speak(v, { text, direction: req.body?.direction, emotion: req.body?.emotion, params: req.body?.params });
  const p = await saveBlob('voices', out.ext, out.buffer);
  await q('UPDATE voices SET sample_path=$2, updated_at=now() WHERE id=$1', [v.id, p]);
  res.json({ sample_path: p });
}));
api.patch('/voices/:id', wrap(async (req, res) => {
  const { name, description, settings, tags } = req.body || {};
  await q(`UPDATE voices SET name=COALESCE($2,name), description=COALESCE($3,description), settings=COALESCE($4,settings), tags=COALESCE($5,tags), updated_at=now() WHERE id=$1`,
    [id(req), name, description, settings, tags]);
  res.json({ ok: true });
}));
api.delete('/voices/:id', wrap(async (req, res) => { await q('DELETE FROM voices WHERE id=$1', [id(req)]); res.json({ ok: true }); }));

// ------------------------------------------------------------ character bank
api.get('/characters', wrap(async (req, res) => {
  res.json(await many(`SELECT c.*, v.name AS voice_name, v.provider AS voice_provider, v.sample_path AS voice_sample
                       FROM characters c LEFT JOIN voices v ON v.id=c.voice_id ORDER BY lower(c.work), lower(c.name)`));
}));
api.post('/characters', wrap(async (req, res) => {
  const { name, work = '', description = '', voice_brief = '', voice_id = null } = req.body || {};
  if (!name) throw bad('name required');
  res.json(await one(`INSERT INTO characters (name, work, description, voice_brief, voice_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [name, work, description, voice_brief, voice_id]));
}));
api.patch('/characters/:id', wrap(async (req, res) => {
  const cid = id(req); const b = req.body || {};
  await q(`UPDATE characters SET name=COALESCE($2,name), work=COALESCE($3,work), description=COALESCE($4,description),
           voice_brief=COALESCE($5,voice_brief), voice_id=CASE WHEN $6::boolean THEN $7::bigint ELSE voice_id END,
           performance=COALESCE($8,performance), updated_at=now() WHERE id=$1`,
    [cid, b.name, b.work, b.description, b.voice_brief, 'voice_id' in b, b.voice_id ?? null, b.performance]);
  // A new voice means that character's lines need re-recording.
  if ('voice_id' in b && b.rerecord) {
    const rows = await many(`SELECT id FROM clips WHERE character_id=$1 AND ($2::bigint IS NULL OR project_id=$2)`, [cid, b.project_id ?? null]);
    for (const r of rows) await regenerate(r.id);
  }
  res.json({ ok: true });
}));
api.post('/characters/:id/design', wrap(async (req, res) => {
  const ch = await one('SELECT * FROM characters WHERE id=$1', [id(req)]);
  const provider = req.body?.provider || 'minimax';
  const description = req.body?.description || ch.voice_brief || ch.description;
  if (!description) throw bad('Give this character a voice description first.');
  const d = await gen.designVoice(provider, { name: `${ch.name}${ch.work ? ` (${ch.work})` : ''}`, description, previewText: req.body?.previewText });
  const sample = d.sample ? await saveBlob('voices', d.sampleExt || 'mp3', d.sample) : null;
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, sample_path, origin) VALUES ($1,$2,$3,$4,$5,'designed') RETURNING *`,
    [`${ch.name}${ch.work ? ` — ${ch.work}` : ''}`, provider, d.providerVoiceId, description, sample]);
  await q('UPDATE characters SET voice_id=$2, voice_brief=$3, updated_at=now() WHERE id=$1', [ch.id, v.id, description]);
  res.json(v);
}));
api.delete('/characters/:id', wrap(async (req, res) => { await q('DELETE FROM characters WHERE id=$1', [id(req)]); res.json({ ok: true }); }));

// ------------------------------------------------------------ lines recorded outside the app (Fish Audio app)
// Script for one character (or every app-voiced character), ready to paste into the
// Fish Audio app. Delivery directions become Fish's bracket tags.
api.get('/projects/:id/fish-script', wrap(async (req, res) => {
  const pid = id(req);
  const cid = req.query.character_id ? Number(req.query.character_id) : null;
  const p = await one('SELECT title, research FROM projects WHERE id=$1', [pid]);
  const rows = await many(`SELECT k.seq, k.text, k.direction, c.id AS cid, c.name, c.voice_brief
                           FROM clips k JOIN characters c ON c.id=k.character_id JOIN voices v ON v.id=c.voice_id
                           WHERE k.project_id=$1 AND k.track='voice' AND v.provider='fish_app' AND ($2::bigint IS NULL OR c.id=$2)
                           ORDER BY c.name, k.seq`, [pid, cid]);
  const byChar = new Map();
  for (const r of rows) { if (!byChar.has(r.cid)) byChar.set(r.cid, { name: r.name, brief: r.voice_brief, lines: [] }); byChar.get(r.cid).lines.push(r); }
  let out = `${p.title} — lines to generate in the Fish Audio app\n${'='.repeat(60)}\n\nHow to use:\n` +
    `1. In Fish Audio, pick or create a voice that fits the description below (Create Voice can design one from it).\n` +
    `2. Paste the lines into Text to Speech exactly as they are, blank lines included. The [bracketed] tags tell Fish how to deliver each line.\n` +
    `   If the text is too long for one generation, generate it in several pieces, in order.\n` +
    `3. Download the audio and upload it for this character on the production page (Cast the voices). One file or several, in order: Playwright cuts it into lines at the pauses.\n` +
    `   Era and accent for the whole cast: ${p.research?.era_accent || '(see research)'}\n\n`;
  for (const ch of byChar.values()) {
    out += `${'-'.repeat(60)}\n${ch.name.toUpperCase()}  (${ch.lines.length} lines)\nVoice: ${ch.brief}\n${'-'.repeat(60)}\n\n`;
    out += ch.lines.map((l) => `${l.direction ? `[${l.direction}] ` : ''}${l.text}`).join('\n\n') + '\n\n';
  }
  const name = `${(p.title || 'script').replace(/[^\w\- ]+/g, '')}${byChar.size === 1 ? ` - ${[...byChar.values()][0].name}` : ''} - Fish Audio script.txt`;
  res.set('Content-Disposition', `attachment; filename="${name}"`).type('text/plain; charset=utf-8').send(out);
}));

// Fill a character's waiting lines from uploaded audio (one file per line, or a few
// longer files that are cut at the pauses).
const naturalSort = (a, b) => a.originalname.localeCompare(b.originalname, undefined, { numeric: true });
async function fillLines(pid, clips, files) {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const { splitIntoLines, ingest } = await import('../audio.js');
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'upl-'));
  try {
    const paths = [];
    for (const [i, f] of files.sort(naturalSort).entries()) {
      const p = path.join(tmp, `in-${i}${path.extname(f.originalname) || '.mp3'}`);
      await fs.promises.writeFile(p, f.buffer); paths.push(p);
    }
    const pieces = paths.length === clips.length ? paths : await splitIntoLines(paths, clips.length, tmp);
    for (const [i, c] of clips.entries()) {
      const r = await ingest(await fs.promises.readFile(pieces[i]), path.extname(pieces[i]).slice(1), `projects/${pid}/voice`, { speech: true });
      const takes = c.audio_path ? [...(c.takes || []), { audio_path: c.audio_path, duration_ms: c.duration_ms, at: new Date() }].slice(-5) : (c.takes || []);
      await q(`UPDATE clips SET audio_path=$2, duration_ms=$3, status='ready', error=NULL, takes=$4, updated_at=now() WHERE id=$1`, [c.id, r.path, r.durationMs, JSON.stringify(takes)]);
    }
  } finally { fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
  await layout(pid);
  // Once nothing is waiting any more, the recording step finishes and the production carries on.
  const left = await one(`SELECT count(*)::int AS n FROM clips WHERE project_id=$1 AND track='voice' AND status IN ('awaiting_upload','pending','generating')`, [pid]);
  if (!left.n) {
    const st = await one(`SELECT status FROM steps WHERE project_id=$1 AND key='perform'`, [pid]);
    if (st && ['review', 'running'].includes(st.status)) {
      await q(`UPDATE steps SET status='done', progress=1, message='All lines recorded (uploaded from the Fish Audio app)' WHERE project_id=$1 AND key='perform'`, [pid]);
      await log(pid, 'All lines are in; carrying on with the production.');
      await advance(pid);
    }
  }
  return left.n;
}

api.post('/projects/:id/characters/:cid/upload-lines', upload.array('files', 60), wrap(async (req, res) => {
  const pid = id(req); const cid = id(req, 'cid');
  if (!req.files?.length) throw bad('Choose the audio file(s) to upload.');
  const which = req.body?.which === 'all' ? 'all' : 'waiting';
  const clips = await many(`SELECT * FROM clips WHERE project_id=$1 AND character_id=$2 AND track='voice' AND text <> ''
                            ${which === 'waiting' ? "AND status IN ('awaiting_upload','failed')" : ''} ORDER BY seq`, [pid, cid]);
  if (!clips.length) throw bad('This character has no lines waiting for audio. To replace them all, choose "replace all lines".');
  const left = await fillLines(pid, clips, req.files);
  await log(pid, `Uploaded audio for ${clips.length} line(s).`);
  res.json({ filled: clips.length, remaining: left });
}));

api.post('/clips/:id/upload', upload.single('file'), wrap(async (req, res) => {
  const c = await one('SELECT * FROM clips WHERE id=$1', [id(req)]);
  if (!c || !req.file) throw bad('Choose an audio file.');
  const left = await fillLines(c.project_id, [c], [req.file]);
  res.json({ ok: true, remaining: left });
}));

// ------------------------------------------------------------ speech & dialect
// The pronunciation specification as one document, for a historical linguist to review.
api.get('/projects/:id/dialect.md', wrap(async (req, res) => {
  const { specMarkdown } = await import('../pipeline/dialect.js');
  const p = await one('SELECT * FROM projects WHERE id=$1', [id(req)]);
  if (!p) throw bad('no such production');
  const clips = req.query.script === '0' ? [] : await many(`SELECT text, params FROM clips WHERE project_id=$1 AND track='voice' ORDER BY seq`, [p.id]);
  res.type('text/markdown; charset=utf-8').set('Content-Disposition', `inline; filename="pronunciation-spec-${p.id}.md"`).send(specMarkdown(p, clips));
}));
// The reviewer's verdict on the specification: approved, or changes needed (with notes).
api.post('/projects/:id/dialect/review', wrap(async (req, res) => {
  const pid = id(req);
  const { status, reviewer = '', notes = '' } = req.body || {};
  if (!['approved', 'changes_needed', 'unreviewed'].includes(status)) throw bad('status must be approved, changes_needed or unreviewed');
  await q(`UPDATE projects SET research = jsonb_set(research, '{dialect,review}', $2::jsonb), updated_at=now() WHERE id=$1 AND research ? 'dialect'`,
    [pid, JSON.stringify({ status, reviewer: String(reviewer).slice(0, 200), notes: String(notes).slice(0, 4000), at: new Date().toISOString() })]);
  await log(pid, `Pronunciation specification review: ${status}${reviewer ? ` (${reviewer})` : ''}${notes ? `: ${notes.slice(0, 300)}` : ''}`);
  res.json({ ok: true });
}));
// A coached guide recording for one line; it is converted into the character's voice.
api.post('/clips/:id/guide', upload.single('file'), wrap(async (req, res) => {
  const c = await one('SELECT * FROM clips WHERE id=$1', [id(req)]);
  if (!c || !req.file) throw bad('Choose the guide recording.');
  const ext = (req.file.originalname.split('.').pop() || 'mp3').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp3';
  const key = await saveBlob(`projects/${c.project_id}/guides`, ext, req.file.buffer);
  await q(`UPDATE clips SET params = params || jsonb_build_object('guide_path', $2::text) WHERE id=$1`, [c.id, key]);
  await regenerate(c.id);
  res.json({ ok: true });
}));

// ------------------------------------------------------------ costs
api.get('/projects/:id/costs', wrap(async (req, res) => {
  const pid = id(req);
  const [tot, byProvider, byStep, byOp, recent, p] = await Promise.all([
    one(`SELECT COALESCE(sum(usd),0)::float AS usd, count(*)::int AS calls, bool_or(estimated) AS has_estimates FROM costs WHERE project_id=$1`, [pid]),
    many(`SELECT provider, sum(usd)::float AS usd, count(*)::int AS calls FROM costs WHERE project_id=$1 GROUP BY 1 ORDER BY 2 DESC`, [pid]),
    many(`SELECT COALESCE(step,'(other)') AS step, sum(usd)::float AS usd, count(*)::int AS calls FROM costs WHERE project_id=$1 GROUP BY 1 ORDER BY 2 DESC`, [pid]),
    many(`SELECT operation, sum(usd)::float AS usd, count(*)::int AS calls, sum(units)::float AS units, max(unit) AS unit FROM costs WHERE project_id=$1 GROUP BY 1 ORDER BY 2 DESC`, [pid]),
    many(`SELECT created_at, step, provider, operation, units, unit, usd, estimated, detail FROM costs WHERE project_id=$1 ORDER BY id DESC LIMIT 60`, [pid]),
    one(`SELECT settings->>'budgetUsd' AS budget FROM projects WHERE id=$1`, [pid]),
  ]);
  res.json({ total: tot, budget: p?.budget ? Number(p.budget) : null, byProvider, byStep, byOperation: byOp, recent });
}));

// Free speech allowances: what each free provider allows, has used and has left.
api.get('/free-tier', wrap(async (req, res) => {
  const { status } = await import('../freetier.js');
  res.json(await status());
}));

api.get('/costs', wrap(async (req, res) => {
  const [projects, byProvider, unassigned] = await Promise.all([
    many(`SELECT p.id, p.title, p.kind, p.status, (p.settings->>'budgetUsd') AS budget, COALESCE(sum(c.usd),0)::float AS usd, count(c.id)::int AS calls
          FROM projects p LEFT JOIN costs c ON c.project_id=p.id GROUP BY p.id ORDER BY usd DESC`),
    many(`SELECT provider, sum(usd)::float AS usd, count(*)::int AS calls FROM costs GROUP BY 1 ORDER BY 2 DESC`),
    one(`SELECT COALESCE(sum(usd),0)::float AS usd FROM costs WHERE project_id IS NULL`),
  ]);
  // Live Fish Audio API balance, when the key is set (best effort).
  let fishBalance = null;
  if (config.fishKey) {
    for (const u of ['https://api.fish.audio/wallet/self/api-credit', 'https://api.fish.audio/v1/wallet/self/api-credit']) {
      try {
        const r = await fetch(u, { headers: { Authorization: `Bearer ${config.fishKey}` }, signal: AbortSignal.timeout(8000) });
        if (r.ok) { const j = await r.json(); fishBalance = Number(j.credit ?? j.balance ?? j.api_credit); if (!Number.isNaN(fishBalance)) break; fishBalance = null; }
      } catch { /* not available */ }
    }
  }
  res.json({ projects, byProvider, unassigned: unassigned.usd, fishBalance });
}));

api.get('/projects/:id/credits', wrap(async (req, res) => {
  res.json(await many(`SELECT DISTINCT ON (params->'credit'->>'url') params->'credit' AS credit, track FROM clips
                       WHERE project_id=$1 AND params ? 'credit' AND status='ready'`, [id(req)]));
}));

// ------------------------------------------------------------ Method Archive
// Methods are added once and then locked: there is no editing. The process is
// built from each method once, when it is saved, and fixed from then on.
api.get('/methods', wrap(async (req, res) => {
  const { bySurname } = await import('../methods.js');
  res.json((await many(`SELECT id, playwright, title, sources, status, error, created_at, process->>'summary' AS summary, process->>'best_for' AS best_for,
                              jsonb_array_length(COALESCE(process->'stages','[]'::jsonb)) AS stages
                       FROM methods`)).sort(bySurname));
}));
api.get('/methods/:id', wrap(async (req, res) => {
  const m = await one('SELECT * FROM methods WHERE id=$1', [id(req)]);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json(m);
}));
api.post('/methods', wrap(async (req, res) => {
  const { playwright, title = '', body, sources = '' } = req.body || {};
  if (!playwright?.trim() || !body?.trim()) throw bad('A method needs the playwright\'s name and the method itself.');
  const { hashBody, queueSystematize } = await import('../methods.js');
  const dup = await one('SELECT id FROM methods WHERE body_hash IS NOT DISTINCT FROM $1 OR (lower(playwright)=lower($2) AND body=$3)', [hashBody(body), playwright.trim(), body]);
  if (dup) throw bad(`This method is already in the archive (#${dup.id}).`);
  const m = await one(`INSERT INTO methods (playwright, title, body, sources, body_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [playwright.trim(), title.trim(), body, sources, hashBody(body)]);
  await queueSystematize(m.id);
  res.json({ id: m.id, status: 'new' });
}));
// Only a method whose process could not be built may be tried again.
api.post('/methods/:id/systematize', wrap(async (req, res) => {
  const m = await one('SELECT status FROM methods WHERE id=$1', [id(req)]);
  if (!m) throw bad('No such method');
  if (m.status !== 'failed') throw bad('This method\'s process is already built and is fixed.');
  const { queueSystematize } = await import('../methods.js');
  await q(`UPDATE methods SET status='new', error=NULL WHERE id=$1`, [id(req)]);
  await queueSystematize(id(req));
  res.json({ ok: true });
}));
api.post('/methods/suggest', wrap(async (req, res) => {
  const { suggest } = await import('../methods.js');
  res.json(await suggest({ prompt: String(req.body?.prompt || ''), kind: req.body?.kind }));
}));

// ------------------------------------------------------------ Moral Bank
// "Moral of the story" texts, drawn on by the writing step only when one fits the work.
api.get('/morals', wrap(async (req, res) => { res.json(await many('SELECT * FROM morals ORDER BY id')); }));
api.post('/morals', wrap(async (req, res) => {
  const { title = '', body } = req.body || {};
  if (!String(body || '').trim()) throw bad('A moral needs its text.');
  res.json(await one('INSERT INTO morals (title, body) VALUES ($1,$2) RETURNING *', [String(title).trim(), String(body).trim()]));
}));
api.patch('/morals/:id', wrap(async (req, res) => {
  const { title, body } = req.body || {};
  if (body != null && !String(body).trim()) throw bad('A moral needs its text.');
  const m = await one(`UPDATE morals SET title=COALESCE($2,title), body=COALESCE($3,body), updated_at=now() WHERE id=$1 RETURNING *`,
    [id(req), title == null ? null : String(title).trim(), body == null ? null : String(body).trim()]);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json(m);
}));
api.delete('/morals/:id', wrap(async (req, res) => { await q('DELETE FROM morals WHERE id=$1', [id(req)]); res.json({ ok: true }); }));

// ------------------------------------------------------------------ site logins
// Passwords for password-protected sites that research sources link to (PAM and the
// other gated sites). Saved encrypted; the browser only ever sees which sites have one.
api.get('/site-logins', wrap(async (req, res) => { res.json(await listLogins()); }));
api.post('/site-logins', wrap(async (req, res) => {
  const { host, label, gatePassword, token } = req.body || {};
  res.json({ host: await saveLogin({ host, label, gatePassword, token }) });
}));
api.delete('/site-logins/:host', wrap(async (req, res) => { await deleteLogin(req.params.host); res.json({ ok: true }); }));
// Try reading one address the way the research step will, and say what came back.
api.post('/site-logins/test', wrap(async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw bad('Give a full address starting with https://');
  try {
    const r = await fetchResearchSource(url);
    res.json({ ok: true, title: r.title, chars: r.text.length, sample: r.text.slice(0, 400) });
  } catch (e) { res.json({ ok: false, error: e.message, needsLogin: e.needsLogin || null }); }
}));

// ------------------------------------------------------------ ChatGPT run log
// Statistics for the ChatGPT agents doing the writing work (the ChatGPT page): the queue
// now, totals per agent (worker name), each run (one agent's calls with no gap over 20
// minutes), and the latest tasks. Used to find how much one agent can do per run.
api.get('/chatgpt/stats', wrap(async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  const since = `${days} days`;
  const [queue, workers, runs, tasks] = await Promise.all([
    one(`SELECT count(*) FILTER (WHERE status='waiting')::int AS waiting,
                count(*) FILTER (WHERE status='waiting' AND claimed_until > now())::int AS claimed,
                min(created_at) FILTER (WHERE status='waiting') AS oldest_waiting,
                count(*) FILTER (WHERE status='done' AND done_at > now() - interval '1 hour')::int AS done_last_hour,
                count(*) FILTER (WHERE status='done' AND done_at > now() - interval '24 hours')::int AS done_last_day
         FROM llm_tasks`),
    many(`SELECT COALESCE(done_by, '(no name)') AS worker,
                 count(*) FILTER (WHERE status='done')::int AS done,
                 count(*) FILTER (WHERE status='released')::int AS released,
                 COALESCE(sum(rejections), 0)::int AS rejections,
                 avg(extract(epoch FROM done_at - claimed_at)) FILTER (WHERE status='done')::float AS avg_task_s,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM done_at - claimed_at)) FILTER (WHERE status='done')::float AS median_task_s,
                 max(extract(epoch FROM done_at - claimed_at)) FILTER (WHERE status='done')::float AS max_task_s,
                 COALESCE(sum(result_chars), 0)::bigint AS chars, max(done_at) AS last_done
          FROM llm_tasks WHERE done_at > now() - $1::interval GROUP BY 1 ORDER BY 1`, [since]),
    many(`WITH c AS (
            SELECT worker, at, tool, ok, note,
                   CASE WHEN lag(at) OVER w IS NULL OR at - lag(at) OVER w > interval '20 minutes' THEN 1 ELSE 0 END AS brk
            FROM mcp_calls WHERE worker IS NOT NULL AND at > now() - $1::interval WINDOW w AS (PARTITION BY worker ORDER BY at)),
          r AS (SELECT *, sum(brk) OVER (PARTITION BY worker ORDER BY at) AS run FROM c)
          SELECT worker, min(at) AS started, max(at) AS ended, extract(epoch FROM max(at) - min(at))::float AS seconds, count(*)::int AS calls,
                 count(*) FILTER (WHERE tool='submit_task_result' AND ok)::int AS tasks_done,
                 count(*) FILTER (WHERE tool='submit_task_result' AND NOT ok AND note NOT LIKE 'error:%')::int AS rejected,
                 count(*) FILTER (WHERE tool='release_task' AND ok)::int AS released,
                 count(*) FILTER (WHERE NOT ok AND (tool <> 'submit_task_result' OR note LIKE 'error:%'))::int AS errors
          FROM r GROUP BY worker, run ORDER BY started DESC LIMIT 60`, [since]),
    many(`SELECT t.id, p.title AS production, t.step, t.operation, t.status, t.done_by, t.claimed_by, t.created_at, t.claimed_at, t.done_at, t.rejections, t.result_chars
          FROM llm_tasks t LEFT JOIN projects p ON p.id=t.project_id ORDER BY t.id DESC LIMIT 60`),
  ]);
  res.json({ days, queue, workers, runs, tasks });
}));

// ------------------------------------------------------------------ voice actors (Freelancer.com hires)
api.get('/hires', wrap(async (req, res) => res.json({ connected: hiring.freelancerReady(), sandbox: process.env.FREELANCER_SANDBOX === '1', autoPost: process.env.AUTO_POST_HIRES === '1', hires: await hiring.listHires() })));
api.post('/hires', wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.script?.trim()) throw bad('A script for the actor to read is required.');
  res.json(await hiring.draftHire({ name: b.role, identity: b.role, sex: b.sex, age: b.age ? Number(b.age) : null, accent: b.accent, script: b.script, budgetMin: b.budget_min, budgetMax: b.budget_max }));
}));
api.post('/hires/:id/post', wrap(async (req, res) => res.json(await hiring.postHire(id(req)))));
api.post('/hires/:id/refresh', wrap(async (req, res) => res.json(await hiring.refreshHire(id(req)))));
api.post('/hires/:id/award', wrap(async (req, res) => res.json(await hiring.awardHire(id(req), req.body?.bid_id))));
api.post('/hires/:id/deliver', upload.array('files', 10), wrap(async (req, res) => {
  if (!req.files?.length) throw bad('Upload the actor\'s recording.');
  res.json(await hiring.deliverHire(id(req), { actorName: req.body?.actor_name, files: req.files.map((f) => ({ buffer: f.buffer, filename: f.originalname })) }));
}));
api.post('/hires/:id/pay', wrap(async (req, res) => res.json(await hiring.payHire(id(req)))));
api.post('/hires/:id/cancel', wrap(async (req, res) => res.json(await hiring.cancelHire(id(req)))));
