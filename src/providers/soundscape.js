// Music and sound-effect generation.
import { config } from '../config.js';
import { fetchJson, fetchBuffer } from './http.js';
import { runFal, audioUrl } from './fal.js';

// The public-domain library comes first: it is the default and costs nothing.
const LIBRARY = { label: 'Public-domain library: Freesound, Wikimedia Commons, Internet Archive (free; credits kept)', needs: '', free: true };
export const MUSIC_PROVIDERS = {
  commons: { ...LIBRARY, maxSec: 600 },
  fal_elevenlabs_music: { label: 'ElevenLabs Music (fal.ai)', needs: 'FAL_KEY', maxSec: 600 },
  fal_stable_audio: { label: 'Stable Audio 2.5 (fal.ai)', needs: 'FAL_KEY', maxSec: 190 },
  minimax_music: { label: 'MiniMax Music', needs: 'MINIMAX_API_KEY', maxSec: 240 },
  // Mozart AI (Hans 2.0), through its REST API (api.mozartai.com/v1); see mozartMusic() below.
  mozart_music: { label: 'Mozart AI (Hans 2.0)', needs: 'MOZART_API_KEY', maxSec: 300 },
};
export const SFX_PROVIDERS = {
  commons: { ...LIBRARY, maxSec: 120 },
  fal_elevenlabs_sfx: { label: 'ElevenLabs Sound Effects (fal.ai)', needs: 'FAL_KEY', maxSec: 22 },
  fal_stable_audio: { label: 'Stable Audio 2.5 (fal.ai)', needs: 'FAL_KEY', maxSec: 190 },
};

export function musicAvailable(p) {
  if (MUSIC_PROVIDERS[p]?.awaiting) return false;
  if (config.fakeProviders || p === 'commons') return true;
  if (p === 'stability_audio') return !!process.env.STABILITY_API_KEY;
  if (p === 'mureka_music') return !!process.env.MUREKA_API_KEY;
  if (p === 'mozart_music') return !!process.env.MOZART_API_KEY;
  return p.startsWith('fal_') ? !!config.falKey : p === 'minimax_music' ? !!config.minimaxKey : false;
}

// ---------------------------------------------------------------------------
// Mozart AI (api.mozartai.com/v1, key in MOZART_API_KEY, sent as a bearer token).
// One call to POST /v1/songs makes two songs (25 credits); we start an instrumental of the
// cue, wait for the job with POST /v1/jobs/wait, download the first song as mp3 with
// POST /v1/songs/{id}/download, and fit it to the cue's exact length with a fade.
const MOZART = 'https://api.mozartai.com/v1';
async function mozartCall(path, body, method = 'POST') {
  const { randomUUID } = await import('node:crypto');
  const res = await fetch(`${MOZART}${path}`, {
    // Every POST carries a fresh idempotency key (Mozart requires one on calls that start a job).
    method, headers: { Authorization: `Bearer ${process.env.MOZART_API_KEY}`, 'Content-Type': 'application/json', ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const code = j?.error?.code || j?.code || '';
    const e = new Error(`Mozart AI ${res.status}${code ? ` ${code}` : ''}: ${(j?.error?.message || j?.message || text).slice(0, 400)}`);
    e.code = code;
    if ([400, 401, 402, 403, 404, 422].includes(res.status) && !/RATE_LIMIT/.test(code)) e.permanent = true;
    throw e;
  }
  return j;
}
async function mozartMusic(prompt, seconds) {
  if (!process.env.MOZART_API_KEY) throw Object.assign(new Error('MOZART_API_KEY is not set'), { permanent: true });
  const len = Math.max(5, Math.min(300, Math.round(seconds || 30)));
  // Hans 2.0 picks its own length (its max_duration_seconds is null and it refuses
  // duration_seconds), so the length goes in the prompt and the song is trimmed to fit.
  const want = `Instrumental cue of about ${len} seconds, complete in itself. `;
  const start = await mozartCall('/songs', { prompt: (want + String(prompt)).slice(0, 1000), instrumental: true });
  const jobId = start?.job?.id;
  if (!jobId) throw new Error('Mozart AI did not return a job');
  let job = null;
  for (let i = 0; i < 48; i++) { // up to about 20 minutes
    const w = await mozartCall('/jobs/wait', { job_ids: [jobId], wait_seconds: 25, until: 'complete' });
    job = w.jobs?.[0];
    if (job?.status === 'succeeded') break;
    if (job && ['failed', 'cancelled'].includes(job.status)) {
      throw Object.assign(new Error(`Mozart AI job ${job.status}: ${job.error?.message || job.error?.code || 'no reason given'}`), { permanent: true });
    }
  }
  if (job?.status !== 'succeeded' || !job.song_ids?.length) throw new Error('Mozart AI did not finish in 20 minutes');
  const dl = await mozartCall(`/songs/${encodeURIComponent(job.song_ids[0])}/download`, { format: 'mp3' });
  const raw = await fetchBuffer(dl.url, {}, 'Mozart AI download');
  const { fit } = await import('./library.js');
  return { buffer: await fit(raw, '.mp3', len), ext: 'mp3', credit: { title: 'Mozart AI (Hans 2.0)', source: 'Mozart AI', job: jobId } };
}

// Returns { buffer, ext }
export async function music(provider, { prompt, seconds }) {
  if (provider === 'commons') return libraryMusic({ prompt, seconds });
  if (provider === 'stability_audio') return stableAudio(prompt, Math.max(5, seconds || 30), 'music');
  if (provider === 'mureka_music') return murekaMusic({ prompt, seconds });
  if (provider === 'google_lyria') {
    // Until the Google account has credit, music falls back to Stable Audio (and says so).
    try { return await googleLyria(prompt, seconds); } catch (e) {
      if (!/\b402\b|credits are depleted|billing/i.test(e.message) || !process.env.STABILITY_API_KEY) throw e;
      console.log('Google Lyria has no credit; using Stable Audio for this cue');
      return { ...(await stableAudio(prompt, Math.max(5, seconds || 30), 'music')), fellBackFrom: 'google_lyria' };
    }
  }
  const sec = Math.max(5, Math.min(seconds || 30, MUSIC_PROVIDERS[provider]?.maxSec || 120));
  if (provider === 'fal_elevenlabs_music') {
    const out = await runFal(process.env.FAL_MUSIC_MODEL || 'fal-ai/elevenlabs/music', { prompt, music_length_ms: Math.round(sec * 1000), force_instrumental: true });
    return { buffer: await fetchBuffer(audioUrl(out)), ext: 'mp3' };
  }
  if (provider === 'fal_stable_audio') {
    const out = await runFal('fal-ai/stable-audio-25/text-to-audio', { prompt, seconds_total: Math.round(sec) });
    return { buffer: await fetchBuffer(audioUrl(out)), ext: 'wav' };
  }
  if (provider === 'minimax_music') {
    const j = await fetchJson(`${config.minimaxBase}/v1/music_generation`, {
      method: 'POST', headers: { Authorization: `Bearer ${config.minimaxKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.MINIMAX_MUSIC_MODEL || 'music-2.6', prompt: `${prompt}. Instrumental, about ${Math.round(sec)} seconds.`, is_instrumental: true, output_format: 'hex', audio_setting: { sample_rate: 44100, bitrate: 192000, format: 'mp3' } }),
    }, 'MiniMax music');
    if (j?.base_resp?.status_code) throw new Error(`MiniMax music: ${j.base_resp.status_msg}`);
    if (!j.data?.audio) throw new Error('MiniMax music returned no audio');
    return { buffer: Buffer.from(j.data.audio, 'hex'), ext: 'mp3' };
  }
  if (provider === 'mozart_music') return mozartMusic(prompt, sec);
  throw new Error(`unknown music provider ${provider}`);
}

export async function sfx(provider, { prompt, seconds, loop }) {
  if (provider === 'elevenlabs_sfx') return elevenSfx(prompt, seconds, loop);
  if (provider === 'commons') return librarySfx({ prompt, seconds, loop });
  if (provider === 'stability_audio') return stableAudio(prompt, Math.max(1, seconds || 4), 'sfx');
  if (provider === 'fal_elevenlabs_sfx') {
    const out = await runFal('fal-ai/elevenlabs/sound-effects/v2', { text: prompt.slice(0, 450), duration_seconds: Math.max(0.5, Math.min(seconds || 4, 22)), prompt_influence: 0.4 });
    return { buffer: await fetchBuffer(audioUrl(out)), ext: 'mp3' };
  }
  if (provider === 'fal_stable_audio') {
    const out = await runFal('fal-ai/stable-audio-25/text-to-audio', { prompt: `Sound effect: ${prompt}`, seconds_total: Math.max(1, Math.round(seconds || 4)) });
    return { buffer: await fetchBuffer(audioUrl(out)), ext: 'wav' };
  }
  throw new Error(`unknown sfx provider ${provider}`);
}

// ---------------------------------------------------------------------------
// The public-domain library (provider key "commons", kept for existing productions):
// Freesound and Wikimedia Commons through Openverse, Wikimedia Commons directly, and the
// Internet Archive's public-domain recordings. No cost; each use keeps its credit line.
// See ./library.js.
import { fromLibrary, commonsSearch } from './library.js';
const _music = music, _sfx = sfx;
export { _music as musicPaid, _sfx as sfxPaid };
export { commonsSearch };
export async function libraryMusic(args) { return fromLibrary('music', { prompt: args.prompt, seconds: Math.max(5, args.seconds || 30) }); }
export async function librarySfx(args) { return fromLibrary('sfx', { prompt: args.prompt, seconds: Math.max(1, args.seconds || 4), loop: !!args.loop }); }

// ---------------------------------------------------------------------------
// Stability AI, Stable Audio 2.5: generates sound effects and music from a
// description. Several keys may be configured (STABILITY_API_KEY, _2, _3); the
// next is used when one runs out of credit.
const stabilityKeys = () => [process.env.STABILITY_API_KEY, process.env.STABILITY_API_KEY_2, process.env.STABILITY_API_KEY_3].filter(Boolean);
let stabilityKeyIndex = 0;
export async function stabilityBalance(key) {
  const j = await fetchJson('https://api.stability.ai/v1/user/balance', { headers: { Authorization: `Bearer ${key}` } }, 'Stability balance');
  return Number(j.credits);
}
async function stableAudio(prompt, seconds, kind) {
  const keys = stabilityKeys();
  if (!keys.length) throw Object.assign(new Error('No Stability AI key is set (STABILITY_API_KEY)'), { permanent: true });
  let lastErr;
  for (let n = 0; n < keys.length; n++) {
    const key = keys[(stabilityKeyIndex + n) % keys.length];
    const fd = new FormData();
    fd.append('prompt', kind === 'music' ? `${prompt}. Instrumental.` : `Sound effect, isolated, no music: ${prompt}`);
    fd.append('duration', String(Math.max(1, Math.min(190, Math.round(seconds)))));
    fd.append('output_format', 'mp3');
    fd.append('model', process.env.STABILITY_AUDIO_MODEL || 'stable-audio-2.5');
    try {
      const buf = await fetchBuffer('https://api.stability.ai/v2beta/audio/stable-audio-2/text-to-audio',
        { method: 'POST', headers: { Authorization: `Bearer ${key}`, Accept: 'audio/*' }, body: fd }, 'Stable Audio');
      stabilityKeyIndex = (stabilityKeyIndex + n) % keys.length;
      return { buffer: buf, ext: 'mp3' };
    } catch (e) {
      lastErr = e;
      if (/content_moderation|flagged/i.test(e.message)) throw Object.assign(e, { moderated: true }); // another key won't change the verdict
      if (!/\b(402|401|403)\b|credit|balance/i.test(e.message)) throw e; // only switch keys when this one is out of credit
    }
  }
  throw lastErr;
}
MUSIC_PROVIDERS.stability_audio = { label: 'Stable Audio 2.5 (Stability AI)', needs: 'STABILITY_API_KEY', maxSec: 190 };
SFX_PROVIDERS.stability_audio = { label: 'Stable Audio 2.5 (Stability AI)', needs: 'STABILITY_API_KEY', maxSec: 190 };
export { stableAudio };

// ---------------------------------------------------------------------------
// Mureka instrumentals (same API calls as Instrument Omega's server/mureka.js).
// Mureka writes whole pieces; short cues are cut from the start with a fade.
const MUREKA = (process.env.MUREKA_BASE_URL || 'https://api.mureka.ai').replace(/\/$/, '');
async function murekaRequest(method, urlPath, json) {
  const res = await fetch(MUREKA + urlPath, {
    method, headers: { Authorization: `Bearer ${process.env.MUREKA_API_KEY}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(120000),
  });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const e = new Error(`Mureka ${res.status}: ${(data.error && data.error.message) || data.message || text.slice(0, 300)}`);
    if (res.status >= 400 && res.status < 500 && res.status !== 429) e.permanent = true;
    // Out of credit is not a busy signal: stop instead of retrying.
    if (/quota|billing|insufficient|balance/i.test(e.message)) { e.permanent = true; e.outOfCredit = true; }
    throw e;
  }
  return data;
}
async function trimWithFade(buffer, ext, seconds) {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const { run } = await import('../audio.js');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'trim-'));
  try {
    const src = path.join(dir, `in.${ext}`); const out = path.join(dir, 'out.mp3');
    await fs.promises.writeFile(src, buffer);
    const len = Math.max(1, seconds), fade = Math.min(3, len / 4);
    await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-af', `atrim=duration=${len},afade=t=out:st=${(len - fade).toFixed(2)}:d=${fade.toFixed(2)}`, '-ac', '2', '-b:a', '192k', out]);
    return await fs.promises.readFile(out);
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
// Mureka allows one request at a time per key: cues queue here, and a 429 waits and retries.
let murekaChain = Promise.resolve();
export function murekaMusic(args) {
  const run = murekaChain.then(async () => {
    for (let i = 0; ; i++) {
      try { return await murekaMusicOnce(args); } catch (e) {
        if (e.outOfCredit || !/\b429\b/.test(e.message) || i >= 8) throw e;
        await new Promise((r) => setTimeout(r, Math.min(90000, 10000 * 2 ** i)));
      }
    }
  });
  murekaChain = run.catch(() => {});
  return run;
}
async function murekaMusicOnce({ prompt, seconds }) {
  if (!process.env.MUREKA_API_KEY) throw Object.assign(new Error('MUREKA_API_KEY is not set'), { permanent: true });
  const task = await murekaRequest('POST', '/v1/instrumental/generate', { model: process.env.MUREKA_MODEL || 'auto', prompt: prompt.slice(0, 1024) });
  const id = task.id || task.task_id;
  if (!id) throw new Error(`Mureka returned no task id: ${JSON.stringify(task).slice(0, 200)}`);
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const t = await murekaRequest('GET', `/v1/instrumental/query/${encodeURIComponent(id)}`);
    if (t.status === 'succeeded') {
      const url = t.choices?.[0]?.url || t.choices?.[0]?.mp3_url;
      if (!url) throw new Error('Mureka finished but returned no audio');
      const raw = await fetchBuffer(url, {}, 'Mureka download');
      const full = !seconds || seconds >= 600;
      return { buffer: full ? raw : await trimWithFade(raw, 'mp3', seconds), ext: 'mp3' };
    }
    if (['failed', 'timeouted', 'cancelled'].includes(t.status)) throw new Error(`Mureka could not make this cue: ${t.failed_reason || t.status}`);
    if (Date.now() - t0 > 15 * 60 * 1000) throw new Error('Mureka took longer than 15 minutes');
  }
}
MUSIC_PROVIDERS.mureka_music = { label: 'Mureka (instrumental)', needs: 'MUREKA_API_KEY', maxSec: 300 };

// ---------------------------------------------------------------------------
// ElevenLabs sound effects (direct API). Made for short, specific sounds; ambience
// is requested as a seamless loop so it can run under a whole scene.
async function elevenSfx(prompt, seconds, loop) {
  if (!process.env.ELEVENLABS_API_KEY) throw Object.assign(new Error('No ElevenLabs key is set (ELEVENLABS_API_KEY)'), { permanent: true });
  const body = {
    text: String(prompt).slice(0, 450),
    duration_seconds: Math.max(0.5, Math.min(Number(seconds) || 4, 30)),
    prompt_influence: 0.6,
    model_id: process.env.ELEVENLABS_SFX_MODEL || 'eleven_text_to_sound_v2',
    ...(loop ? { loop: true } : {}),
  };
  try {
    const buf = await fetchBuffer('https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128',
      { method: 'POST', headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' }, body: JSON.stringify(body) }, 'ElevenLabs sound effects');
    return { buffer: buf, ext: 'mp3' };
  } catch (e) {
    if (/moderation|content|policy|flagged/i.test(e.message) && /\b(400|403|422)\b/.test(e.message)) e.moderated = true;
    throw e;
  }
}
SFX_PROVIDERS.elevenlabs_sfx = { label: 'ElevenLabs Sound Effects', needs: 'ELEVENLABS_API_KEY', maxSec: 30 };

// ---------------------------------------------------------------------------
// Google Lyria 3 (Gemini API, generateContent). The Clip model makes up to 30 s,
// which suits short theme, transition and sting cues; longer cues use the Pro model.
// The key is the Gemini API key (GEMINI_API_KEY), sent as x-goog-api-key.
const LYRIA_CLIP = process.env.GOOGLE_MUSIC_MODEL || 'lyria-3-clip-preview';
const LYRIA_LONG = process.env.GOOGLE_MUSIC_LONG_MODEL || 'lyria-3-pro-preview';
async function googleLyria(prompt, seconds) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Object.assign(new Error('No Gemini API key is set (GEMINI_API_KEY)'), { permanent: true });
  const model = (seconds || 20) > 30 ? LYRIA_LONG : LYRIA_CLIP;
  const text = `${prompt} Instrumental only: no vocals, no singing, no lyrics. About ${Math.round(seconds || 20)} seconds long.`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const call = (generationConfig) => fetchJson(url, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }], ...(generationConfig ? { generationConfig } : {}) }),
  }, `Google Lyria (${model})`);
  let j;
  try { j = await call({ responseModalities: ['AUDIO', 'TEXT'] }); }
  catch (e) {
    // If this model does not take the modalities option, ask again without it.
    if (!/\b400\b/.test(e.message) || !/modalit|generation_?config|Invalid/i.test(e.message)) throw e;
    j = await call(null);
  }
  const parts = (j.candidates || []).flatMap((c) => c.content?.parts || []);
  const audio = parts.find((p) => (p.inlineData || p.inline_data)?.data);
  if (!audio) {
    const why = j.promptFeedback?.blockReason || j.candidates?.[0]?.finishReason || 'no audio in the response';
    const e = new Error(`Google Lyria returned no audio (${why})`);
    if (/SAFETY|BLOCK|PROHIBITED|RECITATION/i.test(why)) e.moderated = true;
    throw e;
  }
  const d = audio.inlineData || audio.inline_data;
  const mime = d.mimeType || d.mime_type || 'audio/mpeg';
  const ext = /wav/.test(mime) ? 'wav' : /ogg/.test(mime) ? 'ogg' : /flac/.test(mime) ? 'flac' : 'mp3';
  return { buffer: Buffer.from(d.data, 'base64'), ext, model };
}
MUSIC_PROVIDERS.google_lyria = { label: 'Google Lyria 3 (Gemini API)', needs: 'GEMINI_API_KEY', maxSec: 180 };
export { googleLyria };
