// Music and sound-effect generation.
import { config } from '../config.js';
import { fetchJson, fetchBuffer } from './http.js';
import { runFal, audioUrl } from './fal.js';

export const MUSIC_PROVIDERS = {
  fal_elevenlabs_music: { label: 'ElevenLabs Music (fal.ai)', needs: 'FAL_KEY', maxSec: 600 },
  fal_stable_audio: { label: 'Stable Audio 2.5 (fal.ai)', needs: 'FAL_KEY', maxSec: 190 },
  minimax_music: { label: 'MiniMax Music', needs: 'MINIMAX_API_KEY', maxSec: 240 },
  // Mozart AI's API is in early access (keys emailed after applying at mozartai.com/api) and its
  // reference isn't public, so it stays switched off until the call is written from that reference.
  mozart_music: { label: 'Mozart AI (API early access: not connected yet)', needs: 'MOZART_API_KEY', maxSec: 300, awaiting: true },
};
export const SFX_PROVIDERS = {
  fal_elevenlabs_sfx: { label: 'ElevenLabs Sound Effects (fal.ai)', needs: 'FAL_KEY', maxSec: 22 },
  fal_stable_audio: { label: 'Stable Audio 2.5 (fal.ai)', needs: 'FAL_KEY', maxSec: 190 },
};

export function musicAvailable(p) {
  if (MUSIC_PROVIDERS[p]?.awaiting) return false;
  if (config.fakeProviders || p === 'commons') return true;
  if (p === 'stability_audio') return !!process.env.STABILITY_API_KEY;
  if (p === 'mureka_music') return !!process.env.MUREKA_API_KEY;
  return p.startsWith('fal_') ? !!config.falKey : p === 'minimax_music' ? !!config.minimaxKey : false;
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
  if (provider === 'mozart_music') throw new Error('Mozart AI: its API is in early access and its reference is not public yet, so it is not connected. Apply at mozartai.com/api; it is wired up once the key and API reference arrive.');
  throw new Error(`unknown music provider ${provider}`);
}

export async function sfx(provider, { prompt, seconds, loop }) {
  if (provider === 'elevenlabs_sfx') return elevenSfx(prompt, seconds, loop);
  if (provider === 'commons') return librarySfx({ prompt, seconds });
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
// Free library: Wikimedia Commons. Public-domain and openly licensed recordings
// (no "non-commercial" or "no-derivatives" licences), chosen per cue by the
// language model and trimmed to length. Each use keeps its credit line.
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
const UA = { 'User-Agent': 'PlaywrightStudio/0.2 (https://github.com/Galinsky-Arts/Playwright; audio drama production) node-fetch' };

// Wikimedia rate-limits automated clients: send one request at a time, at least
// 1.2 s apart, and wait and retry when told "too many requests".
let commonsChain = Promise.resolve(); let commonsLast = 0;
function commonsGate(fn) {
  const run = commonsChain.then(async () => {
    for (let i = 0; ; i++) {
      const wait = commonsLast + 1200 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      commonsLast = Date.now();
      try { return await fn(); } catch (e) {
        if (!/\b429\b/.test(e.message) || i >= 6) throw e;
        await new Promise((r) => setTimeout(r, Math.min(60000, 5000 * 2 ** i)));
      }
    }
  });
  commonsChain = run.catch(() => {});
  return run;
}
const OK_LICENSE = /(public domain|^pd|cc0|cc[- ]by(-sa)?[- ]?\d|cc[- ]by(-sa)?$|attribution)/i;
const BAD_LICENSE = /(nc|nd|non-?commercial|no-?deriv)/i;

async function commonsSearch(query) {
  const u = `${COMMONS}?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=25&gsrsearch=${encodeURIComponent(`${query} filetype:audio`)}` +
    '&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiextmetadatafilter=LicenseShortName|ImageDescription|Artist|ObjectName';
  const j = await commonsGate(() => fetchJson(u, { headers: UA }, 'Wikimedia Commons search'));
  return Object.values(j.query?.pages || {}).map((p) => {
    const ii = p.imageinfo?.[0] || {}; const m = ii.extmetadata || {};
    const strip = (x) => String(x?.value || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return { title: p.title.replace(/^File:/, ''), url: ii.url, page: ii.descriptionurl, mime: ii.mime, duration: ii.duration || null,
      license: strip(m.LicenseShortName), artist: strip(m.Artist).slice(0, 120), description: strip(m.ImageDescription).slice(0, 240) };
  }).filter((r) => r.url && OK_LICENSE.test(r.license) && !BAD_LICENSE.test(r.license));
}

async function commonsPick(kind, prompt, seconds) {
  const { structured } = await import('./anthropic.js');
  const { queries } = await structured({
    system: 'You find recordings in the Wikimedia Commons audio archive for a radio drama.',
    prompt: kind === 'music'
      ? `Wikimedia Commons holds many public-domain and freely licensed performances of classical and traditional music, but few modern library cues. Write 5 search queries (1-4 words each) for a REAL piece or tradition that suits this music cue: name specific period-appropriate composers and works (e.g. "Handel Water Music", "Boyce symphony", "Billings Chester", "fife drum march", "Yankee Doodle fife"), from the most fitting to the most general.\nCue: "${prompt}"`
      : `Wikimedia Commons sound files are titled simply (e.g. "Door creak.ogg", "Wind.ogg", "Footsteps in snow.ogg", "Horse neigh.ogg"). Write 5 search queries of 1-3 plain words for the main sound in this effect cue, from the most specific to the most general.\nCue: "${prompt}"`,
    schema: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } }, required: ['queries'] },
    maxTokens: 2000, operation: 'library_search',
  });
  const seen = new Map();
  let lastErr = null;
  for (const q of queries.slice(0, 5)) for (const r of await commonsSearch(q).catch((e) => { lastErr = e; return []; })) seen.set(r.url, r);
  if (!seen.size && lastErr) throw new Error(`Wikimedia Commons search failed: ${lastErr.message.slice(0, 300)}`);
  const cands = [...seen.values()].slice(0, 30);
  if (!cands.length) throw Object.assign(new Error(`No free recording found on Wikimedia Commons for "${prompt.slice(0, 80)}"`), { skippable: true, permanent: true });
  const { index, reason } = await structured({
    system: 'You choose recordings for a period radio drama. A reasonable approximation is fine: it only has to suit the moment and not jar. Reject only what is plainly anachronistic (e.g. modern instruments, engines), spoken-word, or unrelated.',
    prompt: `Cue (${kind}, about ${Math.round(seconds)} s): "${prompt}"\n\nCandidates:\n${cands.map((c, i) => `[${i}] ${c.title} | ${c.description} | ${c.duration ? `${Math.round(c.duration)} s` : '?'}`).join('\n')}\n\nGive the index of the best usable recording, or -1 only if every candidate would clearly be wrong.`,
    schema: { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string' } }, required: ['index', 'reason'] },
    maxTokens: 2000, operation: 'library_search',
  });
  if (index < 0 || !cands[index]) throw Object.assign(new Error(`Nothing on Wikimedia Commons fits "${prompt.slice(0, 80)}" (${reason})`), { skippable: true, permanent: true });
  return cands[index];
}

// Download, then trim to the needed length with a fade, so the timeline gets the length it asked for.
async function commonsFetch(kind, prompt, seconds) {
  const c = await commonsPick(kind, prompt, seconds);
  const raw = await commonsGate(() => fetchBuffer(c.url, { headers: UA }, 'Wikimedia Commons download'));
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const { run } = await import('../audio.js');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'commons-'));
  try {
    const src = path.join(dir, `in${path.extname(new URL(c.url).pathname) || '.ogg'}`);
    const out = path.join(dir, 'out.mp3');
    await fs.promises.writeFile(src, raw);
    const len = Math.max(1, seconds);
    await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-af', `atrim=duration=${len},afade=t=out:st=${Math.max(0, len - Math.min(2, len / 4)).toFixed(2)}:d=${Math.min(2, len / 4).toFixed(2)}`, '-ac', '2', '-b:a', '192k', out]);
    return { buffer: await fs.promises.readFile(out), ext: 'mp3', credit: { title: c.title, artist: c.artist, license: c.license, url: c.page } };
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

MUSIC_PROVIDERS.commons = { label: 'Free library: Wikimedia Commons (no cost; credits kept)', needs: '', maxSec: 600 };
SFX_PROVIDERS.commons = { label: 'Free library: Wikimedia Commons (no cost; credits kept)', needs: '', maxSec: 120 };
const _music = music, _sfx = sfx;
export { _music as musicPaid, _sfx as sfxPaid };
export { commonsSearch };
export async function libraryMusic(args) { return commonsFetch('music', args.prompt, Math.max(5, args.seconds || 30)); }
export async function librarySfx(args) { return commonsFetch('sfx', args.prompt, Math.max(1, args.seconds || 4)); }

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
