import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { migrate } from './migrate.js';
import { one } from './db.js';
import { startWorker } from './jobs.js';
import { loginHandler, requireAuth, isAuthed, checkSigned } from './auth.js';
import { ensureLocal, mimeOf } from './storage.js';
import { api } from './routes/api.js';
import { mcp } from './mcp.js';
import { gpuWorker } from './gpuvoices.js';
import { oauth } from './oauth.js';
import './pipeline/runner.js';
import './pipeline/clips.js';

// Working directories (on the attached disk when DATA_DIR / TMPDIR point at it).
{
  const fs = await import('node:fs');
  for (const d of [config.dataDir, process.env.TMPDIR].filter(Boolean)) fs.mkdirSync(d, { recursive: true });
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(cookieParser());

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.post('/api/login', loginHandler);
app.get('/api/session', (req, res) => res.json({ authed: isAuthed(req), passwordRequired: !!config.sitePassword }));

// Signed download links (used in emails).
app.get('/dl/render/:id', async (req, res) => {
  if (!checkSigned('render', req.params.id, req.query.exp, req.query.sig)) return res.status(403).send('This link has expired.');
  const r = await one('SELECT r.path, p.title FROM renders r JOIN projects p ON p.id=r.project_id WHERE r.id=$1', [Number(req.params.id)]);
  if (!r) return res.status(404).send('Not found');
  res.download(await ensureLocal(r.path), `${(r.title || 'production').replace(/[^\w\- ]+/g, '')}.mp3`);
});

// ChatGPT's MCP connection (its own secret or OAuth sign-in, not the site password): see
// src/mcp.js and src/oauth.js.
app.use(oauth);
app.use(mcp);
// Your GPU voice worker (Chatterbox, Dia, Orpheus) signs in with TTS_WORKER_TOKEN: see src/gpuvoices.js.
app.use(gpuWorker);

app.use(requireAuth);
app.use('/api', api);

// Audio files for the app (voice samples, clips, renders).
app.get('/media/*', async (req, res) => {
  if (!isAuthed(req)) return res.status(401).end();
  try {
    const key = req.params[0];
    res.type(mimeOf(key)).set('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(await ensureLocal(key));
  } catch { res.status(404).end(); }
});
app.get('/api/renders/:id/download', async (req, res) => {
  const r = await one('SELECT r.path, p.title FROM renders r JOIN projects p ON p.id=r.project_id WHERE r.id=$1', [Number(req.params.id)]);
  if (!r) return res.status(404).end();
  res.download(await ensureLocal(r.path), `${(r.title || 'production').replace(/[^\w\- ]+/g, '')}.mp3`);
});

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
app.use(express.static(pub, { index: 'index.html', maxAge: '5m' }));

// On free hosting the server sleeps when idle. While work is queued, ping our
// own public URL so a long production is not cut off part-way.
function keepAwake() {
  if (!config.publicUrl) return;
  setInterval(async () => {
    try {
      const busy = await one(`SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1`);
      if (busy) await fetch(`${config.publicUrl}/healthz`).catch(() => {});
    } catch { /* ignore */ }
  }, 4 * 60 * 1000);
}

await migrate();

// BOOT_PROJECT='{"kind":"radio_play","prompt":"..."}' starts that production once
// (skipped if a production with the same request already exists).
if (process.env.BOOT_PROJECT) {
  try {
    const b = JSON.parse(process.env.BOOT_PROJECT);
    const exists = await one('SELECT id FROM projects WHERE prompt=$1', [b.prompt]);
    if (!exists) {
      const { defaultSettings } = await import('./pipeline/steps.js');
      const { initSteps, advance } = await import('./pipeline/runner.js');
      const p = await one('INSERT INTO projects (kind, prompt, title, settings) VALUES ($1,$2,$3,$4) RETURNING id',
        [b.kind, b.prompt, b.title || 'Untitled', { ...defaultSettings(b.kind), ...(b.settings || {}) }]);
      await initSteps(p.id, b.kind, b.modes || {});
      await advance(p.id);
      console.log(`Boot production ${p.id} started.`);
    }
  } catch (e) { console.error('BOOT_PROJECT failed:', e.message); }
}

// BOOT_RERUN='{"projectId":1,"step":"adapt","once":"some-token"}' re-runs a step once per token
// (for operators without HTTP access to the app).
// BOOT_PAUSE="1,2" pauses those productions at boot (for operators without HTTP access):
// their queued work is dropped and nothing more is generated until Resume is pressed.
if (process.env.BOOT_PAUSE) {
  const { q: qp, log: lp } = await import('./db.js');
  for (const id of String(process.env.BOOT_PAUSE).split(',').map(Number).filter(Boolean)) {
    await qp(`UPDATE projects SET status='paused', updated_at=now() WHERE id=$1 AND status <> 'paused'`, [id]);
    await qp(`UPDATE jobs SET status='done', updated_at=now() WHERE project_id=$1 AND status IN ('queued','running')`, [id]);
    await qp(`UPDATE steps SET status='pending', message='Paused by request' WHERE project_id=$1 AND status IN ('queued','running')`, [id]);
    await qp(`UPDATE clips SET status='pending' WHERE project_id=$1 AND status='generating'`, [id]);
    await lp(id, 'Paused (stopped by request).', 'warn');
    console.log(`BOOT_PAUSE: project ${id} paused`);
  }
}

// BOOT_PURGE_VOICES_KEEP="2" deletes every voice in the library except those cast in
// the listed productions: from the voice provider (Fish models) and from the database.
// Characters keep their entries in the bank and get a new voice when next cast.
if (process.env.BOOT_PURGE_VOICES_KEEP) {
  const { q: q3, many: m3 } = await import('./db.js');
  const { deleteProviderVoice } = await import('./providers/voices.js');
  const keepProjects = String(process.env.BOOT_PURGE_VOICES_KEEP).split(',').map(Number).filter(Boolean);
  const keep = new Set((await m3(`SELECT DISTINCT c.voice_id FROM project_cast pc JOIN characters c ON c.id = pc.character_id
                                  WHERE pc.project_id = ANY($1) AND c.voice_id IS NOT NULL`, [keepProjects])).map((r) => String(r.voice_id)));
  const all = await m3('SELECT id, name, provider, provider_voice_id FROM voices ORDER BY id');
  let removed = 0, providerFailed = 0;
  for (const v of all) {
    if (keep.has(String(v.id))) continue;
    try { await deleteProviderVoice(v.provider, v.provider_voice_id); } catch (e) { providerFailed++; console.log(`purge: could not delete ${v.provider} voice for "${v.name}": ${e.message.slice(0, 160)}`); }
    await q3('UPDATE characters SET voice_id=NULL, updated_at=now() WHERE voice_id=$1', [v.id]);
    await q3('DELETE FROM voices WHERE id=$1', [v.id]);
    removed++;
  }
  console.log(`BOOT_PURGE_VOICES_KEEP: kept ${keep.size} voice(s) of production(s) ${keepProjects.join(', ')}; removed ${removed} of ${all.length}${providerFailed ? ` (${providerFailed} could not be removed at the provider)` : ''}`);
}

if (process.env.BOOT_RERUN) {
  for (const b of [].concat(JSON.parse(process.env.BOOT_RERUN))) {
  try {
    
    const tag = `Operator re-run (${b.once}) from step "${b.step}".`;
    // "requires": wait (do nothing) until that setting exists, e.g. a provider key you will add.
    const missing = (b.requires || []).filter((k) => !process.env[k]);
    if (missing.length) console.log(`BOOT_RERUN waiting for ${missing.join(', ')}`);
    else if (!(await one('SELECT 1 FROM events WHERE project_id=$1 AND message=$2', [b.projectId, tag]))) {
      const { log } = await import('./db.js');
      const { rerunFrom } = await import('./pipeline/runner.js');
      await log(b.projectId, tag);
      if (b.settings) await (await import('./db.js')).q('UPDATE projects SET settings = settings || $2 WHERE id=$1', [b.projectId, b.settings]);
      // resetSource: fetch the text again (e.g. after a source-fetching fix).
      if (b.resetSource) await (await import('./db.js')).q(`UPDATE projects SET source = '{}'::jsonb WHERE id=$1`, [b.projectId]);
      // recoverMusic: put back music made before a reset (found from the finished clip jobs
      // and the audio stored when each finished); a newer take is kept under earlier takes.
      if (b.recoverMusic) {
        const { many: m2, one: o2, q: q2 } = await import('./db.js');
        const { durationMs } = await import('./audio.js');
        const jobs = await m2(`SELECT (payload->>'clipId')::bigint AS clip_id, updated_at FROM jobs
                               WHERE type='clip' AND status='done' AND project_id=$1 AND payload->>'stepKey'='music'
                                 AND updated_at BETWEEN $2 AND $3 ORDER BY updated_at`, [b.projectId, b.recoverMusic.from, b.recoverMusic.to]);
        const used = new Set(); let restored = 0;
        for (const j of jobs) {
          const blob = await o2(`SELECT key FROM blobs WHERE key LIKE $1 AND created_at <= $2 AND created_at >= $2::timestamptz - interval '3 minutes'
                                 ORDER BY created_at DESC LIMIT 5`, [`projects/${b.projectId}/music/%`, j.updated_at]);
          if (!blob || used.has(blob.key)) continue;
          used.add(blob.key);
          const c = await o2('SELECT audio_path, duration_ms, takes FROM clips WHERE id=$1', [j.clip_id]);
          if (!c) continue;
          const takes = c.audio_path && c.audio_path !== blob.key ? [...(c.takes || []), { audio_path: c.audio_path, duration_ms: c.duration_ms, at: new Date() }].slice(-5) : (c.takes || []);
          await q2(`UPDATE clips SET audio_path=$2, duration_ms=$3, status='ready', error=NULL, takes=$4 WHERE id=$1`, [j.clip_id, blob.key, await durationMs(blob.key), JSON.stringify(takes)]);
          restored++;
        }
        console.log(`recoverMusic: ${jobs.length} finished music jobs found, ${restored} clips restored`);
        await log(b.projectId, `Restored ${restored} music cue(s) made earlier with Mureka.`);
      }
      // resetTracks: throw away these tracks' audio so it is all made again (e.g. a new source).
      if (b.resetTracks) await (await import('./db.js')).q(`UPDATE clips SET status='pending', audio_path=NULL, duration_ms=NULL, error=NULL, params = params - 'credit' WHERE project_id=$1 AND track = ANY($2)`, [b.projectId, b.resetTracks]);
      if (b.step) await rerunFrom(b.projectId, b.step); // without a step: settings change only
    }
  } catch (e) { console.error('BOOT_RERUN failed:', e.message); }
  }
}

// DIAG_COMMONS=1 logs a sample Wikimedia Commons search (to check the free library works from here).
if (process.env.DIAG_COMMONS) {
  const { commonsSearch } = await import('./providers/soundscape.js');
  for (const qy of ['fife', 'Handel Water Music', 'door creak']) {
    try { const r = await commonsSearch(qy); console.log('DIAGC', qy, r.length, JSON.stringify(r.slice(0, 2).map((x) => [x.title, x.license]))); }
    catch (e) { console.log('DIAGC', qy, 'ERROR', e.message.slice(0, 400)); }
  }
}

// DIAG_STABILITY=1 logs each Stability key's credit balance and makes one 2-second test effect.
if (process.env.DIAG_STABILITY) {
  const { stabilityBalance, stableAudio } = await import('./providers/soundscape.js');
  for (const [i, k] of [process.env.STABILITY_API_KEY, process.env.STABILITY_API_KEY_2, process.env.STABILITY_API_KEY_3].entries()) {
    if (!k) continue;
    try { console.log('DIAGS key', i + 1, 'credits', await stabilityBalance(k)); } catch (e) { console.log('DIAGS key', i + 1, 'ERROR', e.message.slice(0, 300)); }
  }
  try { const r = await stableAudio('a heavy wooden door slams shut', 2, 'sfx'); console.log('DIAGS test effect bytes', r.buffer.length); }
  catch (e) { console.log('DIAGS test effect ERROR', e.message.slice(0, 400)); }
}

// DIAG_PROJECT=1 logs the timeline of that project's opening clips.
if (process.env.DIAG_PROJECT) {
  const { many } = await import('./db.js');
  const rows = await many(`SELECT seq, track, kind, status, start_ms, duration_ms, params->>'role' AS role, params->>'target_ms' AS target, params->>'pause_after_ms' AS pause, left(text, 50) AS text
                           FROM clips WHERE project_id=$1 ORDER BY start_ms NULLS LAST, seq LIMIT 25`, [Number(process.env.DIAG_PROJECT)]);
  for (const r of rows) console.log('DIAG', JSON.stringify(r));
  const agg = await many(`SELECT track, (text = '') AS empty, count(*)::int AS n, min(seq) AS first_seq, max(seq) AS last_seq, count(audio_path)::int AS with_audio
                          FROM clips WHERE project_id=$1 GROUP BY 1,2 ORDER BY 1,2`, [Number(process.env.DIAG_PROJECT)]);
  for (const r of agg) console.log('DIAG2', JSON.stringify(r));
  const sample = await many(`SELECT seq, track, kind, params, left(direction, 60) AS dir, emotion, scene_title FROM clips WHERE project_id=$1 AND text = '' ORDER BY seq LIMIT 6`, [Number(process.env.DIAG_PROJECT)]);
  for (const r of sample) console.log('DIAG3', JSON.stringify(r).slice(0, 400));
  const ok = await many(`SELECT seq, track, left(text, 60) AS text FROM clips WHERE project_id=$1 AND text <> '' ORDER BY seq LIMIT 4`, [Number(process.env.DIAG_PROJECT)]);
  for (const r of ok) console.log('DIAG4', JSON.stringify(r));
}

// Productions made before a step was added get the new step (e.g. Master).
{
  const { many } = await import('./db.js');
  const { initSteps } = await import('./pipeline/runner.js');
  for (const p of await many(`SELECT id, kind, settings->>'mode' AS mode FROM projects`)) await initSteps(p.id, p.kind, {}, p.mode || 'adapt');
}

// DIAG_LYRIA=1 makes one short Google Lyria clip at boot and logs what came back (live check).
if (process.env.DIAG_LYRIA) {
  import('./providers/soundscape.js').then(async ({ googleLyria }) => {
    try {
      const r = await googleLyria('A 1770s Boston parlour: harpsichord and string quartet, a tense, elegant minuet phrase.', 10);
      console.log(`DIAG_LYRIA ok: ${r.buffer.length} bytes of ${r.ext} from ${r.model}`);
    } catch (e) { console.log(`DIAG_LYRIA failed: ${e.message.slice(0, 800)}`); }
  });
}
await startWorker();
{ const { startGc } = await import('./gc.js'); startGc(); }
{
  // Builds any method whose process is missing, at boot and then hourly (so methods
  // saved while the Anthropic account was out of credit are built once it is topped up).
  const { catchUpMethods } = await import('./methods.js');
  const tick = () => catchUpMethods().catch((e) => console.error('method catch-up failed:', e.message));
  tick(); setInterval(tick, 3600e3).unref();
}
keepAwake();
app.listen(config.port, () => console.log(`Playwright listening on ${config.port}`));

// SMOKE_ON_BOOT="--design --music" runs the live provider check once; results go to the logs.
if (process.env.SMOKE_ON_BOOT) {
  const { spawn } = await import('node:child_process');
  spawn(process.execPath, ['scripts/smoke.js', ...process.env.SMOKE_ON_BOOT.split(/\s+/).filter(Boolean)], { stdio: 'inherit' });
}
