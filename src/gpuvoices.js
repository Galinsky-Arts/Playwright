// Open voice models run on your own GPU: Chatterbox (the default), Dia and Orpheus.
//
// The app cannot reach a Kaggle or Colab notebook, so the work is pulled, not pushed: a line
// spoken with one of these voices becomes a job here, the clip waits ('waiting_worker'), and
// a worker (workers/tts_worker.py, run in a notebook or on any machine with a GPU) claims the
// job, speaks it and posts the audio back. The step then finishes by itself, as it does for
// any other clip. The worker signs in with TTS_WORKER_TOKEN, never the site password.
//
// Voices:
//  - Chatterbox and Dia speak in the voice of a reference recording. Casting designs the
//    character's voice once with a design provider (GPU_REFERENCE_PROVIDER, or the first of
//    ElevenLabs, MiniMax, ElevenLabs via fal, Fish with a key) and keeps that sample as the
//    reference; every line after that is free. Any voice in the library can also be turned
//    into one of these voices from its sample (the clip menu does this).
//  - Orpheus has eight built-in voices.
import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { q, one, many, log } from './db.js';
import { ingest } from './audio.js';
import { ensureLocal, save as saveBlob } from './storage.js';

export const GPU_ENGINES = {
  // Blended: each character's voice is blended from several library voices that fit them until
  // no source is recognisable above 50%, then spoken by Chatterbox (see blendVoice below).
  blended: { label: 'Blended on your GPU worker (library voices that fit each character, mixed until none is recognisable; free)', reference: true, blend: true },
  chatterbox: { label: 'Chatterbox on your GPU worker (free, unlimited; the default)', reference: true },
  dia: { label: 'Dia on your GPU worker (free, unlimited; dialogue)', reference: true },
  orpheus: { label: 'Orpheus on your GPU worker (free, unlimited; 8 built-in voices)', reference: false },
};
export const ORPHEUS_VOICES = [['tara', 'female'], ['leah', 'female'], ['jess', 'female'], ['mia', 'female'], ['zoe', 'female'], ['leo', 'male'], ['dan', 'male'], ['zac', 'male']];
export const isGpu = (p) => Object.hasOwn(GPU_ENGINES, p);
const token = () => process.env.TTS_WORKER_TOKEN || '';
export const workerEnabled = () => token().length >= 24;
const CLAIM_MINUTES = Number(process.env.TTS_CLAIM_MINUTES || 15);
// Workers older than this get no work (they would fail on what newer ones handle): 2 = loads
// Dia's reference itself, checks each take by ear, prefers its loaded engine; 3 = gives Whisper
// decoded audio (its file reader fails on Kaggle's PyAV).
const MIN_PROTOCOL = 4; // 4 = makes blended voices

// A voice's provider_voice_id holds what the worker needs, as JSON:
// { ref: <blob key of the reference recording>, text: <its words, if known> } or { name: <stock voice> }.
export const voiceSpec = (v) => { try { return JSON.parse(v.provider_voice_id); } catch { return { ref: v.provider_voice_id }; } };
export const makeSpec = (spec) => JSON.stringify(spec);

// Thrown by speak(): the line has to wait for the worker.
export class WaitingWorker extends Error {
  constructor(voice, line) { super(`Waiting for the GPU voice worker (${voice.provider})`); this.waitingWorker = true; this.voice = voice; this.line = line; }
}

// The words and delivery the worker gets for a line.
function lineFor(line) {
  const p = line.params || {};
  return { text: String(line.text || '').replace(/\s*\n\s*/g, ' ').trim(), direction: line.direction || '', emotion: line.emotion || '', speed: p.speed ?? 1, nonverbal: p.nonverbal || '' };
}

// Queue a clip's line (one open job per clip). Returns the job id.
export async function queueClip({ clip, voice, line, stepKey, relayout }) {
  const spec = voiceSpec(voice);
  const r = await one(`INSERT INTO tts_jobs (engine, kind, clip_id, voice_id, step_key, relayout, voice, line) VALUES ($1,'clip',$2,$3,$4,$5,$6,$7)
                       ON CONFLICT (clip_id) WHERE status IN ('queued','claimed') AND clip_id IS NOT NULL
                       DO UPDATE SET voice=EXCLUDED.voice, line=EXCLUDED.line, voice_id=EXCLUDED.voice_id, step_key=EXCLUDED.step_key, relayout=EXCLUDED.relayout, updated_at=now()
                       RETURNING id`, [voice.provider === 'blended' ? 'chatterbox' : voice.provider, clip.id, voice.id || null, stepKey || null, !!relayout, spec, lineFor(line)]);
  await q(`UPDATE clips SET status='waiting_worker', error=NULL, updated_at=now() WHERE id=$1`, [clip.id]);
  return r.id;
}

// Queue a short audition (a voice saying a line, not saved to any clip).
export async function queueAudition(voice, line) {
  const r = await one(`INSERT INTO tts_jobs (engine, kind, voice_id, voice, line) VALUES ($1,'audition',$2,$3,$4) RETURNING id`, [voice.provider, voice.id || null, voiceSpec(voice), lineFor(line)]);
  return r.id;
}

// What is waiting, and when a worker last asked for work (for the studio and step messages).
let lastSeen = null; let lastWorker = '';
export async function status() {
  const r = await one(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued, count(*) FILTER (WHERE status='claimed')::int AS working,
                              count(*) FILTER (WHERE status='done' AND updated_at > now() - interval '1 hour')::int AS done_last_hour
                       FROM tts_jobs`);
  return { enabled: workerEnabled(), ...r, lastSeen, lastWorker };
}

// ------------------------------------------------------------------ worker API
export const gpuWorker = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60 * 1024 * 1024, files: 1 } });
const authed = (req, res, next) => {
  const h = String(req.headers.authorization || '');
  const given = h.startsWith('Bearer ') ? h.slice(7) : '';
  const want = token();
  const ok = workerEnabled() && given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: workerEnabled() ? 'bad worker token' : 'the GPU worker is not enabled: set TTS_WORKER_TOKEN (at least 24 characters) on the server' });
  next();
};
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error('worker', req.path, e); res.status(500).json({ error: e.message }); });

// Claim the oldest job for an engine the worker runs. Claims older than TTS_CLAIM_MINUTES are
// taken back (the worker stopped), and a job tried 3 times fails.
gpuWorker.post('/worker/claim', authed, wrap(async (req, res) => {
  const engines = [].concat(req.body?.engines || Object.keys(GPU_ENGINES)).filter(isGpu);
  const worker = String(req.body?.worker || 'worker').slice(0, 60);
  lastSeen = new Date(); lastWorker = worker;
  // An out-of-date worker is refused outright: every version exits on a 401, which ends its
  // notebook run and frees the GPU (Kaggle allows two GPU sessions and counts their hours).
  if (!(Number(req.body?.protocol) >= MIN_PROTOCOL)) return res.status(401).json({ error: 'This worker is out of date and has stopped: restart it so it fetches the latest workers/tts_worker.py.' });
  await q(`UPDATE tts_jobs SET status='queued', worker=NULL, updated_at=now() WHERE status='claimed' AND claimed_at < now() - ($1 || ' minutes')::interval AND attempts < 3`, [String(CLAIM_MINUTES)]);
  const stale = await many(`UPDATE tts_jobs SET status='failed', error='The worker stopped three times on this line', updated_at=now() WHERE status='claimed' AND claimed_at < now() - ($1 || ' minutes')::interval RETURNING id`, [String(CLAIM_MINUTES)]);
  for (const s of stale) await failed(s.id, 'The worker stopped three times on this line');
  // Studio requests (no step) and auditions come before a production's bulk lines. Within each,
  // lines for the engine the worker already has loaded (`prefer`) come first, so a worker with
  // room for one model at a time does not reload a model for every line when productions using
  // different engines are queued together.
  const prefer = isGpu(req.body?.prefer) ? req.body.prefer : '';
  const j = await one(`UPDATE tts_jobs SET status='claimed', worker=$2, claimed_at=now(), attempts=attempts+1, updated_at=now()
                       WHERE id = (SELECT id FROM tts_jobs WHERE status='queued' AND engine = ANY($1)
                                   ORDER BY (kind='audition') DESC, (step_key IS NULL) DESC, (engine=$3) DESC, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
                       RETURNING id, engine, kind, voice, line`, [engines, worker, prefer]);
  if (!j) return res.json({ job: null });
  // The reference recording is fetched through the worker API (the media route needs the site password).
  if (j.voice.ref) j.voice.ref_url = `/worker/reference?key=${encodeURIComponent(j.voice.ref)}`;
  for (const s of [...(j.voice.sources || []), ...(j.voice.avoid || [])]) s.ref_url = `/worker/reference?key=${encodeURIComponent(s.ref)}`;
  res.json({ job: j });
}));

gpuWorker.get('/worker/reference', authed, wrap(async (req, res) => {
  const key = String(req.query.key || '');
  if (!/^[\w/.-]+$/.test(key) || key.includes('..')) return res.status(400).end();
  const known = await one(`SELECT 1 FROM tts_jobs WHERE (voice->>'ref'=$1 OR voice->'sources' @> jsonb_build_array(jsonb_build_object('ref', $1::text)) OR voice->'avoid' @> jsonb_build_array(jsonb_build_object('ref', $1::text))) AND status IN ('queued','claimed') LIMIT 1`, [key]);
  if (!known) return res.status(404).end();
  res.sendFile(await ensureLocal(key));
}));

gpuWorker.post('/worker/jobs/:id/result', authed, upload.single('audio'), wrap(async (req, res) => {
  const j = await one(`SELECT * FROM tts_jobs WHERE id=$1 AND status='claimed'`, [Number(req.params.id)]);
  if (!j) return res.status(409).json({ error: 'no such claimed job (it may have been taken back after a long wait)' });
  if (!req.file?.buffer?.length) return res.status(400).json({ error: 'audio file required' });
  const ext = (req.file.originalname.split('.').pop() || 'wav').toLowerCase().replace(/[^a-z0-9]/g, '') || 'wav';
  if (j.kind === 'audition' || j.kind === 'blend') {
    const path = await saveBlob(j.kind === 'blend' ? 'voices' : 'auditions', ext, req.file.buffer);
    let result = null; try { result = req.body?.result ? JSON.parse(req.body.result) : null; } catch { /* no record */ }
    await q(`UPDATE tts_jobs SET status='done', result_path=$2, result=$3, updated_at=now() WHERE id=$1`, [j.id, path, result]);
    return res.json({ ok: true });
  }
  const clip = await one('SELECT * FROM clips WHERE id=$1', [j.clip_id]);
  if (!clip) { await q(`UPDATE tts_jobs SET status='done', error='clip deleted', updated_at=now() WHERE id=$1`, [j.id]); return res.json({ ok: true }); }
  const r = await ingest(req.file.buffer, ext, `projects/${clip.project_id}/voice`, { speech: true });
  const takes = clip.audio_path ? [...(clip.takes || []), { audio_path: clip.audio_path, duration_ms: clip.duration_ms, at: new Date() }].slice(-5) : clip.takes;
  const v = j.voice_id ? await one('SELECT id, name, provider FROM voices WHERE id=$1', [j.voice_id]) : null;
  const made = { at: new Date().toISOString(), track: 'voice', provider: j.engine, model: j.engine, voice_id: v?.id || null, voice_name: v?.name || '', worker: j.worker, attempts: j.attempts,
    reference: j.voice?.ref || '', reference_from: j.voice?.from || '', stock_voice: j.voice?.name || '', direction: j.line?.direction || '', emotion: j.line?.emotion || '', speed: j.line?.speed ?? 1, sent_text: j.line?.text || '' };
  await q(`UPDATE clips SET audio_path=$2, duration_ms=$3, status='ready', error=NULL, takes=$4, updated_at=now(), params = params || jsonb_build_object('made', $5::jsonb) WHERE id=$1`, [clip.id, r.path, r.durationMs, JSON.stringify(takes), JSON.stringify(made)]);
  await q(`UPDATE tts_jobs SET status='done', result_path=$2, updated_at=now() WHERE id=$1`, [j.id, r.path]);
  const { layout } = await import('./pipeline/layout.js');
  const { settleFanout } = await import('./pipeline/runner.js');
  if (j.relayout) await layout(clip.project_id);
  if (j.step_key) await settleFanout(clip.project_id, j.step_key);
  res.json({ ok: true });
}));

gpuWorker.post('/worker/jobs/:id/fail', authed, wrap(async (req, res) => {
  const msg = String(req.body?.error || 'the worker could not speak this line').slice(0, 1000);
  // A line is tried up to three times (by any worker) before its clip fails.
  const j = await one(`UPDATE tts_jobs SET status=CASE WHEN attempts < 3 AND $3 THEN 'queued' ELSE 'failed' END, error=$2, updated_at=now()
                       WHERE id=$1 AND status='claimed' RETURNING id, status`, [Number(req.params.id), msg, req.body?.retry !== false]);
  if (j?.status === 'failed') await failed(j.id, msg);
  res.json({ ok: true });
}));

// A job that will not be retried: its clip fails (and the step learns of it).
async function failed(id, msg) {
  const j = await one('SELECT * FROM tts_jobs WHERE id=$1', [id]);
  if (!j?.clip_id) return;
  const c = await one(`UPDATE clips SET status='failed', error=$2 WHERE id=$1 RETURNING project_id`, [j.clip_id, `GPU worker (${j.engine}): ${msg}`.slice(0, 1000)]);
  if (c) await log(c.project_id, `The GPU worker could not speak a line: ${msg.slice(0, 200)}`, 'warn');
  if (c && j.step_key) { const { settleFanout } = await import('./pipeline/runner.js'); await settleFanout(c.project_id, j.step_key); }
}

// ------------------------------------------------------------------ voices for these engines
// Which design provider makes the reference recordings.
export function referenceProvider(available) {
  return [process.env.GPU_REFERENCE_PROVIDER, 'elevenlabs', 'minimax', 'fal_elevenlabs', 'fish'].filter(Boolean).find((p) => available(p));
}

// A Chatterbox or Dia voice from a recording already saved (a library voice's sample, say).
export const specFromSample = (samplePath, text) => makeSpec({ ref: samplePath, ...(text ? { text } : {}) });

// Orpheus: a built-in voice of the right sex (read from the voice description), the least used
// in this production first (`used`: the names already given, repeats included).
export function orpheusVoice(description, used = []) {
  const d = String(description || '');
  const want = /\b(female|woman|girl|lady|she)\b/i.test(d) ? 'female' : /\b(male|man|boy|he|gentleman)\b/i.test(d) ? 'male' : '';
  const pool = ORPHEUS_VOICES.filter(([, g]) => !want || g === want).map(([n]) => n);
  const count = (n) => used.filter((u) => u === n).length;
  return pool.reduce((best, n) => (count(n) < count(best) ? n : best), pool[0]);
}

// ------------------------------------------------------------------ blended voices
// The worker blends the sources until none is recognisable above `threshold` (0.5): each
// round averages the sources' speaker fingerprints, weighting a source less the more it is
// still recognised, speaks a passage, and speaks the next round from that passage's own
// sound; another source is added while any is still recognisable. Returns the job's result
// once the worker has finished (casting waits for it).
export async function blendVoice({ sources, avoid = [], seed = 0, threshold = 0.5, passage, waitMinutes = 30 }) {
  if (!workerEnabled()) throw Object.assign(new Error('Blended voices are made by the GPU worker: set TTS_WORKER_TOKEN and start it'), { permanent: true });
  if (sources.length < 2) throw Object.assign(new Error('A blend needs at least two library voices that fit the character'), { permanent: true });
  const j = await one(`INSERT INTO tts_jobs (engine, kind, voice, line) VALUES ('chatterbox','blend',$1,$2) RETURNING id`,
    // `avoid`: other characters' blended voices in this production; the new voice must not be
    // recognisable as any of them either, so no two characters share a voice.
    [{ sources: sources.map((s) => ({ ref: s.ref, voice_id: s.voice_id, name: s.name })), avoid: avoid.map((a) => ({ ref: a.ref, name: a.name })), seed, threshold }, { text: passage || 'The town was quiet that morning. I remember the bells, the long walk to church, and the smell of bread from every kitchen on the road.' }]);
  const until = Date.now() + waitMinutes * 60_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 5000));
    const r = await one('SELECT status, result_path, result, error FROM tts_jobs WHERE id=$1', [j.id]);
    if (r.status === 'done') return { ref: r.result_path, result: r.result || {}, jobId: j.id };
    if (r.status === 'failed') throw new Error(`The worker could not blend this voice: ${r.error}`);
  }
  throw new Error(`The GPU worker did not blend this voice within ${waitMinutes} minutes: is it running?`);
}
