// Generating the audio for one clip: a spoken line, a sound effect or a music cue.
import { q, one, many, log } from '../db.js';
import { enqueue, register } from '../jobs.js';
import * as gen from '../providers/gen.js';
import { ingest } from '../audio.js';
import { settleFanout } from './runner.js';
import { layout } from './layout.js';

const INTENSITY_SPEED = { restrained: 0.97, natural: 1, dramatic: 0.97, 'over the top': 0.94 };

// Music and effects come from the chosen source. When that is the public-domain library and it
// has nothing that fits, the production's fallback generator (if one is set) makes the cue;
// with no fallback the cue is left silent, which costs nothing.
async function soundFor(kind, provider, fallback, args, project, clip) {
  try {
    return await gen[kind](provider, args);
  } catch (e) {
    if (!(provider === 'commons' && e.skippable && fallback && fallback !== 'commons')) throw e;
    await log(project.id, `${e.message}. Made "${clip.text.slice(0, 80)}" with the fallback generator instead.`, 'warn');
    return gen[kind](fallback, args);
  }
}

export async function enqueueClips(projectId, stepKey, tracks) {
  // Start from a clean slate: anything not recorded yet is pending (a line that was
  // waiting for an app upload goes back to pending if its voice has since changed).
  await q(`UPDATE clips SET status='pending', error=NULL WHERE project_id=$1 AND track = ANY($2)
           AND (status <> 'ready' OR audio_path IS NULL) AND text <> ''`, [projectId, tracks]);
  // Lines whose voice lives in the Fish Audio app are recorded by you there and uploaded.
  await q(`UPDATE clips k SET status='awaiting_upload', error=NULL FROM characters c JOIN voices v ON v.id=c.voice_id
           WHERE k.project_id=$1 AND k.track = ANY($2) AND k.character_id=c.id AND v.provider='fish_app'
             AND (k.status <> 'ready' OR k.audio_path IS NULL) AND k.text <> ''`, [projectId, tracks]);
  const rows = await many(`UPDATE clips SET status='pending', error=NULL
                           WHERE project_id=$1 AND track = ANY($2) AND (status <> 'ready' OR audio_path IS NULL) AND status <> 'awaiting_upload' AND text <> ''
                           RETURNING id`, [projectId, tracks]);
  for (const r of rows) await enqueue('clip', { clipId: r.id, stepKey, maxAttempts: 4 }, { projectId });
  // A clip with no words or prompt is a script problem: flag it rather than hiding it.
  await q(`UPDATE clips SET status='failed', error='This clip has no words or prompt. Type them in, then re-record.'
           WHERE project_id=$1 AND track = ANY($2) AND text = '' AND audio_path IS NULL`, [projectId, tracks]);
  return rows.length;
}

// Regenerate a single clip from the studio. Returns once queued.
export async function regenerate(clipId) {
  const c = await one(`UPDATE clips SET status='pending', error=NULL, updated_at=now() WHERE id=$1 RETURNING project_id`, [clipId]);
  if (!c) throw new Error('no such clip');
  await enqueue('clip', { clipId, stepKey: null, relayout: true, maxAttempts: 3 }, { projectId: c.project_id });
}

// The prompt, length and looping of a music or sound-effect cue, as the pipeline makes it
// (shared with the studio's clip menu, so a swapped-in recording is cut the same way).
export function soundArgs(clip, project) {
  const p = clip.params || {};
  if (clip.track === 'sfx') {
    const seconds = clip.kind === 'ambience' ? Math.max(p.seconds || 15, 10) : p.seconds || 4;
    // Ambience runs under a scene, so it is made as a seamless loop; an effect is short.
    const ambience = clip.kind === 'ambience';
    return { kind: 'sfx', prompt: clip.text, seconds: ambience ? Math.min(seconds, 30) : Math.min(seconds, 8), loop: ambience };
  }
  const seconds = p.target_ms ? Math.ceil(p.target_ms / 1000) : p.seconds || (p.role === 'theme' ? 25 : p.role === 'sting' ? 4 : p.role === 'bed' ? 60 : 10);
  // Every cue carries the production's period palette and the styles it must avoid.
  const pal = project.research?.music || {};
  const prompt = `${clip.text}. Instrumental, acoustic${pal.palette ? `, period instruments only: ${pal.palette}` : ', period instruments only'}. No synthesizers, electronic sounds, drum kit, pop, jazz or bossa nova${pal.avoid ? `; avoid ${pal.avoid}` : ''}.`;
  return { kind: 'music', prompt, seconds: p.role === 'bed' ? seconds : Math.min(seconds, p.role === 'theme' ? 20 : p.role === 'transition' ? 10 : 5), loop: false };
}

async function produce(clip, project) {
  const s = project.settings || {};
  const p = clip.params || {};
  if (clip.track === 'voice') {
    // A line can be given its own voice from the studio (params.voice_override), for this line only.
    const voice = p.voice_override ? await one('SELECT * FROM voices WHERE id=$1', [p.voice_override])
      : await one(`SELECT v.* FROM characters c JOIN voices v ON v.id = c.voice_id WHERE c.id=$1`, [clip.character_id]);
    if (!voice) throw Object.assign(new Error(`No voice is assigned to ${p.character_name || 'this character'}. Assign one in the cast list.`), { permanent: true });
    const ch = await one('SELECT performance FROM characters WHERE id=$1', [clip.character_id]);
    const text = clip.text;
    const params = {
      speed: p.speed ?? ch?.performance?.speed ?? INTENSITY_SPEED[s.intensity] ?? 1,
      pitch: p.pitch ?? ch?.performance?.pitch,
    };
    const method = project.research?.dialect?.realization?.method;
    // Most accurate method: a coached guide recording of this line, converted into the
    // character's voice (the pronunciation comes from the coached speaker).
    if (p.guide_path) {
      const { ensureLocal } = await import('../storage.js');
      const fs = await import('node:fs');
      const guide = await fs.promises.readFile(await ensureLocal(p.guide_path));
      const out = await gen.convertSpeech(voice, guide);
      return ingest(out.buffer, out.ext, `projects/${project.id}/voice`, { speech: true });
    }
    if (method === 'coached_sts') throw Object.assign(new Error('This production is voiced from coached guide recordings: upload the guide recording for this line, then it is converted into the character\'s voice.'), { permanent: true });
    const line = { text, direction: clip.direction, emotion: clip.emotion, pronMode: method, params: { ...params, nonverbal: p.nonverbal, pron: p.pron, accent_tag: ch?.performance?.accent_tag } };
    const out = await gen.speak(voice, line);
    // What made this take, for the studio's "How this was made".
    const { textSentTo, speechModel } = await import('../providers/voices.js');
    const made = { at: new Date().toISOString(), track: 'voice', provider: voice.provider, model: out.model || speechModel(voice.provider), voice_id: voice.id, voice_name: voice.name,
      line_voice: !!p.voice_override, direction: clip.direction || '', emotion: clip.emotion || '', speed: params.speed, pitch: params.pitch ?? null,
      accent_tag: ch?.performance?.accent_tag || '', accent_method: method || '', sent_text: textSentTo(voice, line) };
    return { ...(await ingest(out.buffer, out.ext, `projects/${project.id}/voice`, { speech: true })), made };
  }
  if (clip.track === 'sfx' || clip.track === 'music') {
    const a = soundArgs(clip, project);
    // A cue can be given its own source from the studio (params.provider_override): a generator, or the library.
    const provider = p.provider_override || (a.kind === 'sfx' ? s.sfxProvider : s.musicProvider) || 'commons';
    const out = await soundFor(a.kind, provider, a.kind === 'sfx' ? s.sfxFallback : s.musicFallback, { prompt: a.prompt, seconds: a.seconds, loop: a.loop }, project, clip);
    if (out.rewrittenPrompt) await log(project.id, `The sound generator's content filter refused "${clip.text.slice(0, 80)}"; made it from a reworded prompt: "${out.rewrittenPrompt.slice(0, 120)}"`, 'warn');
    const made = { at: new Date().toISOString(), track: a.kind, provider, prompt: a.prompt, seconds: a.seconds, loop: a.loop, rewritten_prompt: out.rewrittenPrompt || '', chosen: out.chosen || null };
    return { ...(await ingest(out.buffer, out.ext, `projects/${project.id}/${a.kind}`)), credit: out.credit, alternatives: out.alternatives, chosen: out.chosen, made };
  }
  throw new Error(`unknown track ${clip.track}`);
}

register('clip', async ({ clipId, stepKey, relayout }) => {
  const clip = await one('SELECT * FROM clips WHERE id=$1', [clipId]);
  if (!clip) return;
  const project = await one('SELECT * FROM projects WHERE id=$1', [clip.project_id]);
  if (project.status === 'paused' && stepKey) return;
  // A step's fan-out never replaces audio a clip already has (only Re-record in the studio does).
  if (stepKey && !relayout && clip.status === 'ready' && clip.audio_path) return settleFanout(clip.project_id, stepKey);
  await q(`UPDATE clips SET status='generating' WHERE id=$1`, [clipId]);
  let res;
  try { res = await produce(clip, project); } catch (e) {
    if (!e.waitingWorker) throw e;
    // A GPU voice: the line waits for your worker, which finishes the clip (src/gpuvoices.js).
    const { queueClip } = await import('../gpuvoices.js');
    await queueClip({ clip, voice: e.voice, line: e.line, stepKey, relayout });
    if (stepKey) await settleFanout(clip.project_id, stepKey);
    return;
  }
  const takes = clip.audio_path ? [...(clip.takes || []), { audio_path: clip.audio_path, duration_ms: clip.duration_ms, at: new Date() }].slice(-5) : clip.takes;
  await q(`UPDATE clips SET audio_path=$2, duration_ms=$3, status='ready', error=NULL, takes=$4, updated_at=now(),
             params = CASE WHEN $5::jsonb IS NULL THEN params - 'credit' ELSE params || jsonb_build_object('credit', $5::jsonb) END WHERE id=$1`,
    [clipId, res.path, res.durationMs, JSON.stringify(takes), res.credit ? JSON.stringify(res.credit) : null]);
  // A library pick keeps its runners-up, so the studio can swap one in at once.
  if (res.made) await q(`UPDATE clips SET params = params || jsonb_build_object('made', $2::jsonb) WHERE id=$1`, [clipId, JSON.stringify(res.made)]);
  if (res.alternatives) await q(`UPDATE clips SET params = params || jsonb_build_object('alternatives', $2::jsonb, 'chosen', $3::jsonb) WHERE id=$1`, [clipId, JSON.stringify(res.alternatives), JSON.stringify(res.chosen || null)]);
  if (relayout) await layout(clip.project_id);
  if (stepKey) await settleFanout(clip.project_id, stepKey);
});

register('clip:failed', async ({ clipId, stepKey }, err) => {
  // A library cue with no fitting recording is skipped (left silent), not a failure.
  const c = await one(`UPDATE clips SET status=$3, error=$2 WHERE id=$1 RETURNING project_id`, [clipId, String(err.message).slice(0, 1000), err.skippable ? 'skipped' : 'failed']);
  if (c && stepKey) await settleFanout(c.project_id, stepKey);
});
