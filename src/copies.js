// Copies of a production, one per casting method, to compare voices side by side.
//
// A copy keeps the original's script, research, music and sound effects (the same recordings,
// so only the voices differ) and gets its own cast: settings.castSet keeps its characters apart
// from the original's and the other copies' (characters are otherwise shared by every
// production of the same work, so recasting one copy would recast them all). Its voice lines
// are recorded again from scratch with its casting method.
//
// POST /api/projects/:id/copies { methods: ['chatterbox', 'fish', ...], fromStep: 'dialect' | 'cast',
//                                  researchFrom: <production id>, start: true }
//   fromStep: the first step run again (default 'cast'; 'dialect' redoes the speech research too).
//   researchFrom: take the research (and its speech & dialect specification) from that
//   production instead, e.g. a copy whose dialect step has just been redone.
import express from 'express';
import { q, one, many, log } from './db.js';
import { VOICE_PROVIDERS } from './providers/voices.js';
import { rerunFrom } from './pipeline/runner.js';

export const copies = express.Router();
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(req.method, req.path, e); res.status(e.status || 500).json({ error: e.message }); });
const bad = (m) => Object.assign(new Error(m), { status: 400 });

export async function copyProduction(id, { method, fromStep = 'cast', researchFrom = null, start = true }) {
  const p = await one('SELECT * FROM projects WHERE id=$1', [id]);
  if (!p) throw bad('no such production');
  if (!VOICE_PROVIDERS[method]) throw bad(`unknown casting method ${method}`);
  const from = await one('SELECT ord FROM steps WHERE project_id=$1 AND key=$2', [id, fromStep]);
  if (!from) throw bad(`this production has no ${fromStep} step`);
  const research = researchFrom ? (await one('SELECT research FROM projects WHERE id=$1', [researchFrom]))?.research : p.research;
  if (!research) throw bad('no such production to take the research from');
  const label = VOICE_PROVIDERS[method].label.split(' (')[0];
  const settings = { ...p.settings, voiceProvider: method, castSet: method, recastVoices: false, copiedFrom: p.id };
  delete settings.lanes; // studio rows belong to the original's characters
  const c = await one(`INSERT INTO projects (kind, prompt, title, status, settings, source, research, plan) VALUES ($1,$2,$3,'paused',$4,$5,$6,$7) RETURNING id`,
    [p.kind, p.prompt, `${p.title} — ${label}`, settings, p.source, research, p.plan]);
  await q(`INSERT INTO steps (project_id, key, ord, mode, status, progress, message)
           SELECT $1, key, ord, mode, CASE WHEN ord >= $3 THEN 'pending' ELSE status END, CASE WHEN ord >= $3 THEN 0 ELSE progress END, CASE WHEN ord >= $3 THEN '' ELSE message END
           FROM steps WHERE project_id=$2`, [c.id, p.id, from.ord]);
  // Music and effects keep their recordings; voice lines are recorded again with the new cast.
  await q(`INSERT INTO clips (project_id, seq, scene, scene_title, track, kind, character_id, text, direction, emotion, params, audio_path, duration_ms, start_ms, gain_db, status)
           SELECT $1, seq, scene, scene_title, track, kind, NULL, text, direction, emotion,
                  CASE WHEN track='voice' THEN params - 'made' - 'voice_override' - 'lane' - 'guide_path' ELSE params END,
                  CASE WHEN track='voice' THEN NULL ELSE audio_path END, CASE WHEN track='voice' THEN NULL ELSE duration_ms END,
                  CASE WHEN track='voice' THEN NULL ELSE start_ms END, gain_db,
                  CASE WHEN track='voice' THEN 'pending' ELSE status END
           FROM clips WHERE project_id=$2 ORDER BY seq`, [c.id, p.id]);
  await log(c.id, `Copy of "${p.title}" (#${p.id}) to compare casting methods: voices by ${VOICE_PROVIDERS[method].label}; its own cast; music and effects as in the original; from the ${fromStep} step${researchFrom ? `, with the research of #${researchFrom}` : ''}.`);
  if (start) await rerunFrom(c.id, fromStep);
  return c.id;
}

copies.post('/projects/:id/copies', wrap(async (req, res) => {
  const id = Number(req.params.id); const b = req.body || {};
  const methods = [].concat(b.methods || []).map(String);
  if (!methods.length) throw bad('methods required');
  const made = [];
  for (const m of methods) made.push({ method: m, id: await copyProduction(id, { method: m, fromStep: b.fromStep || 'cast', researchFrom: b.researchFrom ? Number(b.researchFrom) : null, start: b.start !== false }) });
  res.json({ copies: made });
}));

copies.get('/projects/:id/copies', wrap(async (req, res) => {
  res.json(await many(`SELECT id, title, status, settings->>'voiceProvider' AS method, updated_at FROM projects WHERE (settings->>'copiedFrom')::bigint=$1 ORDER BY id`, [Number(req.params.id)]));
}));
