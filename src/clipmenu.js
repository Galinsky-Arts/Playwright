// The studio's clip menu (right-click a clip): everything that can be done to one clip
// without re-running the production.
//  - Spoken lines: re-record; re-record with new words or direction; give this one line
//    another voice; give the character a voice from the library or character bank (all its
//    lines in this production are re-recorded); or design new candidate voices from a
//    corrected description, audition them, and pick one.
//  - Music and sound effects: swap in one of the alternatives found in the public-domain
//    library (kept with each cue when it is made), search the library in your own words,
//    or make the cue with any connected generator.
import express from 'express';
import { q, one, many } from './db.js';
import { ingest } from './audio.js';
import { regenerate, soundArgs } from './pipeline/clips.js';
import { layout } from './pipeline/layout.js';
import * as gen from './providers/gen.js';
import * as library from './providers/library.js';
import { VOICE_PROVIDERS, available as voiceAvailable } from './providers/voices.js';
import { MUSIC_PROVIDERS, SFX_PROVIDERS, musicAvailable } from './providers/soundscape.js';
import { save as saveBlob } from './storage.js';
import { isGpu, queueAudition, specFromSample, GPU_ENGINES, status as gpuStatus } from './gpuvoices.js';

export const clipMenu = express.Router();
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error(req.method, req.path, e);
  res.status(e.status || 500).json({ error: e.message });
});
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const num = (v) => { const n = Number(v); if (!Number.isInteger(n)) throw bad('bad id'); return n; };

async function clipAndProject(clipId) {
  const clip = await one('SELECT * FROM clips WHERE id=$1', [clipId]);
  if (!clip) throw bad('no such clip');
  const project = await one('SELECT * FROM projects WHERE id=$1', [clip.project_id]);
  return { clip, project };
}
// Which clips an action applies to: 'line' (this clip), 'scene' (this character's lines in
// this scene), 'character' (all this character's lines in the production), or for music and
// effects 'same' (every cue in the production with the same description and kind).
async function scoped(clip, scope) {
  if (clip.track === 'voice' && scope === 'scene') return (await many(`SELECT * FROM clips WHERE project_id=$1 AND character_id=$2 AND scene=$3 AND track='voice' ORDER BY seq`, [clip.project_id, clip.character_id, clip.scene]));
  if (clip.track === 'voice' && scope === 'character') return (await many(`SELECT * FROM clips WHERE project_id=$1 AND character_id=$2 AND track='voice' ORDER BY seq`, [clip.project_id, clip.character_id]));
  if (clip.track !== 'voice' && scope === 'same') return (await many(`SELECT * FROM clips WHERE project_id=$1 AND track=$2 AND kind=$3 AND text=$4 ORDER BY seq`, [clip.project_id, clip.track, clip.kind, clip.text]));
  return [clip];
}

const libraryArgs = (clip, project) => {
  const a = soundArgs(clip, project);
  return { ...a, seconds: a.kind === 'music' ? Math.max(5, a.seconds) : Math.max(1, a.seconds) };
};

// Everything the menu shows for one clip.
clipMenu.get('/clips/:id/menu', wrap(async (req, res) => {
  const { clip, project } = await clipAndProject(num(req.params.id));
  const p = clip.params || {};
  const out = { clip: { id: clip.id, track: clip.track, kind: clip.kind, text: clip.text, direction: clip.direction, emotion: clip.emotion, character_id: clip.character_id, params: p, takes: clip.takes || [], status: clip.status } };
  if (clip.track === 'voice') {
    out.character = await one(`SELECT c.id, c.name, c.work, c.description, c.voice_brief, c.voice_id, c.performance->'voice_check' AS voice_check FROM characters c WHERE c.id=$1`, [clip.character_id]);
    out.voice = out.character?.voice_id ? await one('SELECT id, name, provider, description, sample_path FROM voices WHERE id=$1', [out.character.voice_id]) : null;
    out.lineVoice = p.voice_override ? await one('SELECT id, name, provider, sample_path FROM voices WHERE id=$1', [p.voice_override]) : null;
    out.lines = (await scoped(clip, 'character')).length;
    out.sceneLines = (await scoped(clip, 'scene')).length;
    // Every voice, with who uses it, the cast's voices first.
    out.voices = await many(`SELECT v.id, v.name, v.provider, v.description, v.sample_path, v.gender, v.age, v.origin,
        (SELECT array_agg(c.name || CASE WHEN c.work <> '' THEN ' (' || c.work || ')' ELSE '' END) FROM characters c WHERE c.voice_id=v.id) AS used_by,
        EXISTS (SELECT 1 FROM project_cast pc JOIN characters c ON c.id=pc.character_id WHERE pc.project_id=$1 AND c.voice_id=v.id) AS in_cast
      FROM voices v ORDER BY in_cast DESC, v.updated_at DESC`, [clip.project_id]);
    out.designProviders = Object.entries(VOICE_PROVIDERS).filter(([, v]) => v.design && !v.manual).map(([k, v]) => ({ key: k, label: v.label, available: voiceAvailable(k), needs: v.needs }));
    out.defaultDesign = project.settings?.voiceProvider;
    out.gpu = await gpuStatus();
    out.gpuEngines = Object.entries(GPU_ENGINES).filter(([k, v]) => v.reference).map(([k, v]) => ({ key: k, label: v.label, available: voiceAvailable(k) }));
  } else {
    const table = clip.track === 'music' ? MUSIC_PROVIDERS : SFX_PROVIDERS;
    out.generators = Object.entries(table).filter(([k, v]) => k !== 'commons' && !v.awaiting).map(([k, v]) => ({ key: k, label: v.label, available: musicAvailable(k), needs: v.needs, maxSec: v.maxSec }));
    out.alternatives = p.alternatives || [];
    out.chosen = p.chosen || null;
    out.credit = p.credit || null;
    out.source = p.provider_override || (clip.track === 'music' ? project.settings?.musicProvider : project.settings?.sfxProvider) || 'commons';
    out.seconds = libraryArgs(clip, project).seconds;
    out.sameCues = (await scoped(clip, 'same')).length;
  }
  res.json(out);
}));

// Re-record or regenerate with changes: new words, direction, emotion or speed; a voice for
// this line only (or back to the character's); a different generator or the library.
clipMenu.post('/clips/:id/regenerate-with', wrap(async (req, res) => {
  const cid = num(req.params.id); const b = req.body || {};
  const { clip } = await clipAndProject(cid);
  const targets = await scoped(clip, b.scope);
  const sets = []; const vals = [null];
  for (const f of ['text', 'direction', 'emotion']) if (typeof b[f] === 'string') { vals.push(b[f]); sets.push(`${f}=$${vals.length}`); }
  const params = {};
  if (b.speed != null) params.speed = Math.min(1.5, Math.max(0.6, Number(b.speed)));
  if (b.seconds != null) params.seconds = Math.min(600, Math.max(1, Number(b.seconds)));
  const drop = [];
  if (clip.track === 'voice' && 'voice_id' in b) { if (b.voice_id) params.voice_override = num(b.voice_id); else drop.push('voice_override'); }
  if (clip.track !== 'voice' && 'provider' in b) { if (b.provider) params.provider_override = String(b.provider); else drop.push('provider_override'); }
  if (Object.keys(params).length || drop.length) {
    vals.push(JSON.stringify(params)); const pi = vals.length; vals.push(drop);
    sets.push(`params = (params - $${vals.length}::text[]) || $${pi}::jsonb`);
  }
  // New words belong to this clip alone; a voice, speed, generator or length applies to the whole scope.
  for (const t of targets) {
    const own = t.id === cid || clip.track !== 'voice' ? sets : sets.filter((x) => !/^(text|direction|emotion)=/.test(x));
    if (own.length) await q(`UPDATE clips SET ${own.join(', ')}, updated_at=now() WHERE id=$1`, [t.id, ...vals.slice(1)]);
  }
  if ('text' in b || 'seconds' in b) await layout(clip.project_id);
  for (const t of targets) await regenerate(t.id);
  res.json({ ok: true, count: targets.length });
}));

// Find (or find again) recordings in the public-domain library for a music or effect cue:
// from the cue's own description, or from your own search words.
clipMenu.post('/clips/:id/alternatives', wrap(async (req, res) => {
  const { clip, project } = await clipAndProject(num(req.params.id));
  if (clip.track === 'voice') throw bad('spoken lines have no library alternatives');
  const a = libraryArgs(clip, project);
  const words = String(req.body?.query || '').trim();
  let list;
  if (words) {
    const { candidates } = await library.gather(a.kind, [words], { want: 16, perSource: 8 });
    list = candidates.map(library.describe);
  } else {
    const c = await library.pick(a.kind, a.prompt, a.seconds);
    list = [library.describe(c), ...(c.alternatives || [])];
  }
  // Your own search shows its results without replacing the cue's saved alternatives.
  if (!words) await q(`UPDATE clips SET params = params || jsonb_build_object('alternatives', $2::jsonb) WHERE id=$1`, [clip.id, JSON.stringify(list)]);
  res.json(list);
}));

// A playable address for previewing a candidate in the browser.
clipMenu.post('/library/preview-url', wrap(async (req, res) => {
  const c = req.body?.candidate;
  if (!c || (!c.url && !c.archiveId)) throw bad('candidate required');
  res.json({ url: await library.resolveUrl({ ...c }) });
}));

// Swap a candidate in: fetched, fitted to the cue's length now, and the old audio kept as a take.
clipMenu.post('/clips/:id/use-recording', wrap(async (req, res) => {
  const { clip, project } = await clipAndProject(num(req.params.id));
  const cand = req.body?.candidate;
  if (clip.track === 'voice' || !cand) throw bad('a music or effect clip and a candidate are required');
  const a = libraryArgs(clip, project);
  const out = await library.fromCandidate(a.kind, cand, { seconds: a.seconds, loop: a.loop });
  const r = await ingest(out.buffer, out.ext, `projects/${project.id}/${a.kind}`);
  const targets = await scoped(clip, req.body?.scope);
  for (const t of targets) await swapIn(t, r, out, cand);
  await layout(project.id);
  res.json({ ok: true, credit: out.credit, count: targets.length });
}));

async function swapIn(clip, r, out, cand) {
  const p = clip.params || {};
  // The recording replaced goes back into the list, so the swap can be undone from it too.
  const alts = [...(p.chosen ? [p.chosen] : []), ...(p.alternatives || [])].filter((x) => x.url !== cand.url || x.archiveId !== cand.archiveId);
  const takes = clip.audio_path ? [...(clip.takes || []), { audio_path: clip.audio_path, duration_ms: clip.duration_ms, at: new Date(), credit: p.credit || null }].slice(-5) : clip.takes;
  await q(`UPDATE clips SET audio_path=$2, duration_ms=$3, status='ready', error=NULL, takes=$4, updated_at=now(),
           params = (params - 'provider_override') || jsonb_build_object('credit', $5::jsonb, 'chosen', $6::jsonb, 'alternatives', $7::jsonb, 'made', $8::jsonb) WHERE id=$1`,
    [clip.id, r.path, r.durationMs, JSON.stringify(takes), JSON.stringify(out.credit), JSON.stringify(out.chosen), JSON.stringify(alts.slice(0, 16)),
      JSON.stringify({ at: new Date().toISOString(), track: clip.track, provider: 'commons', chosen_in_studio: true, chosen: out.chosen, prompt: clip.text })]);
}

// Design candidate voices for a character from its description plus a correction (for
// example "a grown man of about 25, a heroic baritone, not a child"), to audition before
// choosing one. Nothing changes for the character until one is chosen.
clipMenu.post('/characters/:id/voice-candidates', wrap(async (req, res) => {
  const ch = await one('SELECT * FROM characters WHERE id=$1', [num(req.params.id)]);
  if (!ch) throw bad('no such character');
  const b = req.body || {};
  const provider = String(b.provider || '');
  if (!VOICE_PROVIDERS[provider]?.design || !voiceAvailable(provider)) throw bad(`${provider || 'that provider'} cannot design voices here`);
  const brief = String(b.brief ?? ch.voice_brief ?? ch.description ?? '').trim();
  const correction = String(b.correction || '').trim();
  const description = (correction ? `${brief}\nCORRECTION (this matters most): ${correction}` : brief).slice(0, 3000);
  if (!description) throw bad('Give a description of the voice.');
  const n = Math.min(3, Math.max(1, Number(b.count) || 1));
  const made = []; const errors = [];
  for (let i = 0; i < n; i++) {
    try {
      const d = await gen.designVoice(provider, { name: `${ch.name}${ch.work ? ` (${ch.work})` : ''} option ${i + 1}`.slice(0, 80), description, previewText: b.previewText || undefined });
      const sample = d.sample ? await saveBlob('voices', d.sampleExt || 'mp3', d.sample) : null;
      made.push(await one(`INSERT INTO voices (name, provider, provider_voice_id, description, sample_path, origin, tags) VALUES ($1,$2,$3,$4,$5,'designed',$6) RETURNING id, name, provider, sample_path`,
        [`${ch.name}${ch.work ? ` — ${ch.work}` : ''} (option ${i + 1})`, provider, d.providerVoiceId, description, sample, ['candidate', ch.work].filter(Boolean)]));
    } catch (e) { errors.push(e.message.slice(0, 200)); }
  }
  if (!made.length) throw Object.assign(new Error(`No voice could be designed: ${errors.join('; ')}`), { status: 502 });
  // The corrected description is kept, so a later recast starts from it.
  if (b.saveBrief !== false && correction) await q('UPDATE characters SET voice_brief=$2, updated_at=now() WHERE id=$1', [ch.id, description]);
  res.json({ voices: made, errors });
}));

// Give a character a voice for this production: all its lines here are recorded again.
clipMenu.post('/characters/:id/use-voice', wrap(async (req, res) => {
  const cid = num(req.params.id); const b = req.body || {};
  const v = await one('SELECT id FROM voices WHERE id=$1', [num(b.voice_id)]);
  if (!v) throw bad('no such voice');
  await q('UPDATE characters SET voice_id=$2, updated_at=now() WHERE id=$1', [cid, v.id]);
  // Lines that had a one-line voice of their own keep it.
  const rows = await many(`SELECT id FROM clips WHERE character_id=$1 AND track='voice' AND ($2::bigint IS NULL OR project_id=$2) AND NOT (params ? 'voice_override')`, [cid, b.project_id ? num(b.project_id) : null]);
  for (const r of rows) await regenerate(r.id);
  res.json({ ok: true, rerecording: rows.length });
}));

// Hear a voice say this line before choosing it (not saved to the clip).
clipMenu.post('/voices/:id/audition', wrap(async (req, res) => {
  const v = await one('SELECT * FROM voices WHERE id=$1', [num(req.params.id)]);
  if (!v) throw bad('no such voice');
  const text = String(req.body?.text || '').slice(0, 400) || 'Good evening.';
  // A GPU voice is spoken by your worker: the audition is queued and the menu waits for it.
  if (isGpu(v.provider)) return res.json({ job: await queueAudition(v, { text, direction: req.body?.direction || '', emotion: req.body?.emotion || null, params: {} }) });
  const out = await gen.speak(v, { text, direction: req.body?.direction || '', emotion: req.body?.emotion || null, params: {} });
  const path = await saveBlob('auditions', out.ext, out.buffer);
  res.json({ sample_path: path });
}));

clipMenu.get('/tts-jobs/:id', wrap(async (req, res) => {
  const j = await one('SELECT id, status, result_path, error FROM tts_jobs WHERE id=$1', [num(req.params.id)]);
  if (!j) throw bad('no such job');
  res.json(j);
}));

// Perform a character's current voice with Chatterbox or Dia on your GPU worker: its sample
// becomes the reference recording (no new design, so no cost). Returns the new voice.
clipMenu.post('/characters/:id/gpu-voice', wrap(async (req, res) => {
  const engine = String(req.body?.engine || 'chatterbox');
  if (!GPU_ENGINES[engine]?.reference) throw bad('engine must be chatterbox or dia');
  const ch = await one('SELECT c.*, v.sample_path, v.name AS vname, v.description AS vdesc FROM characters c LEFT JOIN voices v ON v.id=c.voice_id WHERE c.id=$1', [num(req.params.id)]);
  if (!ch?.sample_path) throw bad(`${ch?.name || 'This character'}'s voice has no sample to use as the reference; design or choose a voice with a sample first`);
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, sample_path, origin, tags) VALUES ($1,$2,$3,$4,$5,'designed',$6) RETURNING id, name, provider, sample_path`,
    [`${ch.vname || ch.name} (${engine})`.slice(0, 120), engine, specFromSample(ch.sample_path), ch.vdesc || ch.voice_brief || '', ch.sample_path, [engine, ch.work].filter(Boolean)]);
  res.json(v);
}));

// How a clip was made: what was recorded when it was generated (params.made), and, for clips
// made before that was recorded, the best reconstruction (the voice the line's character or
// the line itself has now, its full description, the GPU worker's job), marked as such.
clipMenu.get('/clips/:id/made', wrap(async (req, res) => {
  const { clip, project } = await clipAndProject(num(req.params.id));
  const p = clip.params || {};
  const s = project.settings || {};
  const out = { clip: { id: clip.id, track: clip.track, kind: clip.kind, text: clip.text, direction: clip.direction, emotion: clip.emotion, status: clip.status, error: clip.error, duration_ms: clip.duration_ms, updated_at: clip.updated_at, takes: (clip.takes || []).length },
    made: p.made || null,
    production: { title: project.title, voiceProvider: s.voiceProvider, accentMethod: s.accentMethod, realization: project.research?.dialect?.realization || null, intensity: s.intensity, radioVoice: s.radioVoice, llmProvider: s.llmProvider, musicProvider: s.musicProvider, sfxProvider: s.sfxProvider } };
  if (clip.track === 'voice') {
    const ch = await one(`SELECT id, name, work, description, voice_brief, voice_id, performance FROM characters WHERE id=$1`, [clip.character_id]);
    const vid = p.made?.voice_id || p.voice_override || ch?.voice_id;
    const v = vid ? await one('SELECT id, name, provider, provider_voice_id, description, origin, gender, age, sample_path, created_at, settings FROM voices WHERE id=$1', [vid]) : null;
    out.character = ch ? { name: ch.name, description: ch.description, voice_brief: ch.voice_brief, accent_tag: ch.performance?.accent_tag || '', voice_check: ch.performance?.voice_check || null } : null;
    out.voice = v ? { ...v, spec: (() => { try { return JSON.parse(v.provider_voice_id); } catch { return null; } })(), provider_voice_id: undefined } : null;
    out.voice_is_current_guess = !p.made;
    const { accentFor } = await import('./pipeline/dialect.js');
    out.accent = accentFor(project.research?.dialect, ch?.name) || null;
    if (out.accent?.person) out.accent = { tier: out.accent.tier, identity: out.accent.identity, description: out.accent.description, tag: out.accent.tag, real_person: out.accent.person.real_person };
  } else {
    out.sound = { source: p.provider_override || (clip.track === 'music' ? s.musicProvider : s.sfxProvider) || 'commons', credit: p.credit || null, chosen: p.chosen || null, seconds: p.seconds, role: p.role };
  }
  out.job = await one(`SELECT id, engine, status, worker, attempts, error, voice, created_at, updated_at FROM tts_jobs WHERE clip_id=$1 ORDER BY id DESC LIMIT 1`, [clip.id]).catch(() => null);
  res.json(out);
}));
