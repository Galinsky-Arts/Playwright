// Voice providers: design a voice from a description, clone from samples,
// list stock/library voices, and speak a line with a given voice.
import { config } from '../config.js';
import { fetchJson, fetchBuffer } from './http.js';
import { runFal, audioUrl } from './fal.js';
import { GPU_ENGINES, isGpu, workerEnabled, referenceProvider, WaitingWorker, ORPHEUS_VOICES } from '../gpuvoices.js';
import * as FV from './freevoices.js';

export const VOICE_PROVIDERS = {
  minimax: { label: 'MiniMax Speech', design: true, clone: true, stock: true, needs: 'MINIMAX_API_KEY' },
  fish: { label: 'Fish Audio', design: true, clone: true, stock: true, needs: 'FISH_AUDIO_API_KEY' },
  elevenlabs: { label: 'ElevenLabs', design: true, clone: true, stock: true, needs: 'ELEVENLABS_API_KEY' },
  fal_elevenlabs: { label: 'ElevenLabs via fal.ai', design: true, clone: false, stock: true, needs: 'FAL_KEY' },
  // You generate the lines yourself in the Fish Audio app (on your plan credits) and upload the audio.
  fish_app: { label: 'Fish Audio app (your plan credits; you generate and upload)', design: true, clone: false, stock: false, manual: true, needs: '' },
  // Open models on your own GPU worker (src/gpuvoices.js): free and unlimited once the worker runs.
  ...Object.fromEntries(Object.entries(GPU_ENGINES).map(([k, v]) => [k, { label: v.label, design: true, clone: false, stock: k === 'orpheus', gpu: true, needs: v.reference ? 'TTS_WORKER_TOKEN and a design provider for the reference voice' : 'TTS_WORKER_TOKEN' }])),
  // Every free provider below, used until their free allowances run out (src/freetier.js).
  free_pool: { label: 'Free voices (every free allowance, best first)', design: true, clone: false, stock: false, free: true, needs: 'a key for at least one free provider' },
  ...Object.fromEntries(Object.entries(FV.FREE_VOICE_PROVIDERS).map(([k, d]) => [k, { label: d.label, design: false, clone: false, stock: true, free: true, needs: [d.key, ...(d.needsAlso || [])].join(' + ') }])),
};
export const isManual = (provider) => !!VOICE_PROVIDERS[provider]?.manual;

export function available(provider) {
  if (config.fakeProviders || provider === 'fish_app') return true;
  if (isGpu(provider)) return workerEnabled() && (!GPU_ENGINES[provider].reference || !!referenceProvider(available));
  if (provider === 'free_pool') return Object.keys(FV.FREE_VOICE_PROVIDERS).some(FV.hasKey);
  if (FV.isFree(provider)) return FV.hasKey(provider);
  return { minimax: !!config.minimaxKey, fish: !!config.fishKey, elevenlabs: !!config.elevenKey, fal_elevenlabs: !!config.falKey }[provider] || false;
}

const MM_MODEL = process.env.MINIMAX_TTS_MODEL || 'speech-2.8-hd';
const mmHeaders = () => ({ Authorization: `Bearer ${config.minimaxKey}`, 'Content-Type': 'application/json' });
function mmCheck(j, label) {
  const code = j?.base_resp?.status_code;
  if (code && code !== 0) {
    const e = new Error(`${label}: ${j.base_resp.status_msg} (${code})`);
    if ([1004, 1008, 2013, 2049].includes(code)) e.permanent = true; // auth, balance, bad params
    throw e;
  }
  return j;
}

const MM_EMOTIONS = new Set(['happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised', 'neutral']);
const FAL_STOCK = ['Rachel', 'Aria', 'Roger', 'Sarah', 'Laura', 'Charlie', 'George', 'Callum', 'River', 'Liam', 'Charlotte', 'Alice', 'Matilda', 'Will', 'Jessica', 'Eric', 'Chris', 'Brian', 'Daniel', 'Lily', 'Bill'];

const PREVIEW = 'I have waited long enough for this moment, and now, at last, you will hear what I have to say.';

// ---------- design ----------
// Returns { providerVoiceId, sample: Buffer, sampleExt }
export async function design(provider, { name, description, previewText = PREVIEW }) {
  // The voice is chosen or designed by you inside the Fish app; we keep its description.
  if (provider === 'fish_app') return { providerVoiceId: '', sample: null, sampleExt: 'mp3' };
  if (provider === 'minimax') {
    const j = mmCheck(await fetchJson(`${config.minimaxBase}/v1/voice_design`, {
      method: 'POST', headers: mmHeaders(),
      body: JSON.stringify({ prompt: description.slice(0, 2000), preview_text: previewText.slice(0, 200) }),
    }, 'MiniMax voice design'), 'MiniMax voice design');
    const voiceId = j.voice_id || j.data?.voice_id;
    if (!voiceId) throw new Error('MiniMax voice design returned no voice_id');
    // A designed voice is deleted after 7 days unless used in real synthesis,
    // so speak the preview through t2a_v2 right away; that keeps it permanently.
    const sample = await speak({ provider, provider_voice_id: voiceId }, { text: previewText });
    return { providerVoiceId: voiceId, sample: sample.buffer, sampleExt: sample.ext };
  }
  if (provider === 'fish') return fishDesignLong(name, description, previewText);
  if (provider === 'elevenlabs') {
    const h = { 'xi-api-key': config.elevenKey, 'Content-Type': 'application/json' };
    const d = await fetchJson('https://api.elevenlabs.io/v1/text-to-voice/design', {
      method: 'POST', headers: h,
      body: JSON.stringify({ voice_description: description.slice(0, 1000).padEnd(20, '.'), model_id: 'eleven_ttv_v3', auto_generate_text: true }),
    }, 'ElevenLabs voice design');
    const p = d.previews?.[0];
    if (!p) throw new Error('ElevenLabs returned no previews');
    const c = await fetchJson('https://api.elevenlabs.io/v1/text-to-voice', {
      method: 'POST', headers: h,
      body: JSON.stringify({ voice_name: name.slice(0, 100), voice_description: description.slice(0, 1000).padEnd(20, '.'), generated_voice_id: p.generated_voice_id }),
    }, 'ElevenLabs save voice');
    return { providerVoiceId: c.voice_id, sample: Buffer.from(p.audio_base_64, 'base64'), sampleExt: 'mp3' };
  }
  if (provider === 'fal_elevenlabs') {
    const out = await runFal('fal-ai/elevenlabs/text-to-voice/design/eleven-v3', { prompt: description.slice(0, 1000) });
    const id = out.generated_voice_id || out.voice_id || out.previews?.[0]?.generated_voice_id;
    const url = audioUrl(out) || out.previews?.[0]?.audio?.url;
    if (!id) throw new Error('fal voice design returned no voice id');
    return { providerVoiceId: id, sample: url ? await fetchBuffer(url) : null, sampleExt: 'mp3' };
  }
  throw new Error(`unknown voice provider ${provider}`);
}

// ---------- clone from uploaded samples ----------
export async function clone(provider, { name, description, files }) {
  if (provider === 'fish') return fishCreateModel(name, description, files);
  if (provider === 'minimax') {
    const fd = new FormData();
    fd.append('purpose', 'voice_clone');
    fd.append('file', new Blob([files[0].buffer]), files[0].filename);
    const up = mmCheck(await fetchJson(`${config.minimaxBase}/v1/files/upload`, { method: 'POST', headers: { Authorization: `Bearer ${config.minimaxKey}` }, body: fd }, 'MiniMax upload'), 'MiniMax upload');
    const voiceId = `pw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    mmCheck(await fetchJson(`${config.minimaxBase}/v1/voice_clone`, {
      method: 'POST', headers: mmHeaders(), body: JSON.stringify({ file_id: up.file?.file_id, voice_id: voiceId }),
    }, 'MiniMax voice clone'), 'MiniMax voice clone');
    return voiceId;
  }
  if (provider === 'elevenlabs') {
    // Instant voice clone from the recordings (ElevenLabs asks for one to three minutes of clean speech).
    const fd = new FormData();
    fd.append('name', String(name).slice(0, 100));
    if (description) fd.append('description', String(description).slice(0, 500));
    fd.append('remove_background_noise', 'true');
    for (const f of files) fd.append('files', new Blob([f.buffer]), f.filename);
    const j = await fetchJson('https://api.elevenlabs.io/v1/voices/add', { method: 'POST', headers: { 'xi-api-key': config.elevenKey }, body: fd }, 'ElevenLabs voice clone');
    if (!j.voice_id) throw new Error('ElevenLabs voice clone returned no voice id');
    return j.voice_id;
  }
  throw new Error(`${provider} cloning is not supported here; use ElevenLabs, Fish Audio or MiniMax`);
}

// A Fish voice is cloned from its reference recording, and a few seconds of audio is
// too little for the model to hold on to: lines then drift in timbre and accent. So
// each voice is built from a long reference (about three minutes) read in the
// character's own voice and accent.
async function fishDesignOnce(description, text) {
  const j = await fetchJson('https://api.fish.audio/v1/voice-design', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.fishKey}`, 'Content-Type': 'application/json', model: 'voice-design-1' },
    body: JSON.stringify({ instruction: description.slice(0, 2000), reference_text: text, n: 1 }),
  }, 'Fish voice design');
  const cand = (j.candidates || j.results || j.data || [])[0] || j;
  const b64 = cand.audio || cand.audio_base64 || cand.wav;
  if (!b64) throw new Error('Fish voice design returned no audio');
  return Buffer.from(b64, 'base64');
}
const splitPassage = (text, max = 600) => {
  const out = []; let cur = '';
  for (const sentence of String(text).match(/[^.!?;]+[.!?;]+["')\]]*\s*|[^.!?;]+$/g) || [text]) {
    if ((cur + sentence).length > max && cur) { out.push(cur.trim()); cur = ''; }
    cur += sentence;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
};
// Fish voice design reads at most 150 characters (longer text is refused with HTTP 422
// "string_too_long"), so the voice is designed on an opening of 150 characters or less,
// cut at a sentence or phrase boundary; that voice then reads the rest of the passage.
const DESIGN_MAX = 150;
export function designOpening(text, max = DESIGN_MAX) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return [t, ''];
  const head = t.slice(0, max + 1);
  // Prefer the end of a sentence, then a clause, then a word, as late as possible but at least a third in.
  for (const re of [/[.!?]["')\]]*\s/g, /[,;:\u2014-]\s/g, /\s/g]) {
    let cut = -1; let m;
    while ((m = re.exec(head))) if (m.index + m[0].length - 1 <= max) cut = m.index + m[0].length;
    if (cut >= max / 3) return [t.slice(0, cut).trim(), t.slice(cut).trim()];
  }
  return [t.slice(0, max).trim(), t.slice(max).trim()];
}
async function fishDesignLong(name, description, passage) {
  const [opening, rest] = designOpening(passage);
  if (!rest) {
    const wav = await fishDesignOnce(description, opening);
    const id = await fishCreateModel(name, description, [{ buffer: wav, filename: 'reference.wav' }], opening);
    return { providerVoiceId: id, sample: wav, sampleExt: 'wav' };
  }
  // Design the voice on the opening, then have that voice read the rest at low variation,
  // and build the final voice from the whole recording.
  const parts = [opening, ...splitPassage(rest)];
  const first = await fishDesignOnce(description, parts[0]);
  const seedId = await fishCreateModel(`${name} (seed)`, description, [{ buffer: first, filename: 'seed.wav' }], parts[0]);
  const { run } = await import('../audio.js');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'voice-'));
  try {
    const files = [path.join(dir, 'p0.wav')];
    await fs.promises.writeFile(files[0], first);
    for (const [k, t] of parts.slice(1).entries()) {
      const r = await speak({ provider: 'fish', provider_voice_id: seedId, settings: { temperature: 0.4, top_p: 0.5 } }, { text: t });
      const f = path.join(dir, `p${k + 1}.${r.ext}`); await fs.promises.writeFile(f, r.buffer); files.push(f);
    }
    const list = path.join(dir, 'list.txt');
    const out = path.join(dir, 'reference.wav');
    const inputs = files.flatMap((f) => ['-i', f]);
    await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', `${files.map((_, i) => `[${i}:a]aformat=sample_rates=44100:channel_layouts=mono[a${i}]`).join(';')};${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1[o]`, '-map', '[o]', out]);
    const wav = await fs.promises.readFile(out);
    const id = await fishCreateModel(name, description, [{ buffer: wav, filename: 'reference.wav' }], passage);
    await fetchJson(`https://api.fish.audio/model/${seedId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${config.fishKey}` } }, 'Fish delete seed').catch(() => {});
    void list;
    return { providerVoiceId: id, sample: wav, sampleExt: 'wav' };
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function deleteProviderVoice(provider, providerVoiceId) {
  if (provider === 'fish' && providerVoiceId) {
    // Fish answers a successful delete with an empty body; 404 means it is already gone.
    const r = await fetch(`https://api.fish.audio/model/${providerVoiceId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${config.fishKey}` } });
    if (!r.ok && r.status !== 404) throw new Error(`Fish delete model ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

async function fishCreateModel(name, description, files, text) {
  const fd = new FormData();
  fd.append('type', 'tts'); fd.append('title', name.slice(0, 100)); fd.append('train_mode', 'fast');
  fd.append('visibility', 'private'); fd.append('description', description.slice(0, 1000));
  for (const f of files) fd.append('voices', new Blob([f.buffer]), f.filename);
  if (text) fd.append('texts', text);
  const j = await fetchJson('https://api.fish.audio/model', { method: 'POST', headers: { Authorization: `Bearer ${config.fishKey}` }, body: fd }, 'Fish create model');
  const id = j._id || j.id;
  for (let i = 0; i < 30 && j.state && j.state !== 'trained'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const m = await fetchJson(`https://api.fish.audio/model/${id}`, { headers: { Authorization: `Bearer ${config.fishKey}` } }, 'Fish model status').catch(() => null);
    if (!m || m.state === 'trained') break;
    if (m.state === 'failed') throw new Error('Fish could not build a voice from the designed sample');
  }
  return id;
}

// ---------- stock / library voices ----------
export async function listStock(provider, query = '') {
  if (provider === 'orpheus') return ORPHEUS_VOICES.map(([n, g]) => ({ id: JSON.stringify({ name: n }), name: n, description: `${g} built-in Orpheus voice` })).filter((v) => !query || `${v.name} ${v.description}`.includes(query.toLowerCase()));
  if (FV.isFree(provider)) {
    return (await FV.voices(provider)).map((v) => ({ id: v.id, name: v.name, description: [v.gender, v.accent, v.description].filter(Boolean).join(', ') }))
      .filter((v) => !query || `${v.name} ${v.description}`.toLowerCase().includes(query.toLowerCase()));
  }
  if (provider === 'minimax') {
    const j = mmCheck(await fetchJson(`${config.minimaxBase}/v1/get_voice`, { method: 'POST', headers: mmHeaders(), body: JSON.stringify({ voice_type: 'all' }) }, 'MiniMax voices'), 'MiniMax voices');
    const all = [...(j.system_voice || []), ...(j.voice_generation || []), ...(j.voice_cloning || [])];
    return all.map((v) => ({ id: v.voice_id, name: v.voice_name || v.voice_id, description: [].concat(v.description || []).join(' ') }))
      .filter((v) => !query || `${v.name} ${v.description}`.toLowerCase().includes(query.toLowerCase()));
  }
  if (provider === 'fish') {
    const u = new URL('https://api.fish.audio/model');
    u.searchParams.set('page_size', '30'); u.searchParams.set('sort_by', 'task_count');
    if (query) u.searchParams.set('title', query);
    const j = await fetchJson(u, { headers: { Authorization: `Bearer ${config.fishKey}` } }, 'Fish models');
    return (j.items || []).map((m) => ({ id: m._id, name: m.title, description: m.description || '', sample: m.samples?.[0]?.audio }));
  }
  if (provider === 'elevenlabs') {
    const j = await fetchJson('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': config.elevenKey } }, 'ElevenLabs voices');
    return (j.voices || []).map((v) => ({ id: v.voice_id, name: v.name, description: v.description || Object.values(v.labels || {}).join(', '), sample: v.preview_url }));
  }
  if (provider === 'fal_elevenlabs') return FAL_STOCK.map((n) => ({ id: n, name: n, description: 'ElevenLabs preset voice' }));
  return [];
}

// Fish limits how many requests may run at once, so calls to it queue here.
const FISH_MAX = Number(process.env.FISH_CONCURRENCY || 2);
let fishActive = 0; const fishWaiting = [];
async function withFishSlot(fn) {
  if (fishActive >= FISH_MAX) await new Promise((r) => fishWaiting.push(r));
  fishActive++;
  try { return await fn(); } finally { fishActive--; fishWaiting.shift()?.(); }
}
// Wait and retry when Fish says "too many requests" (concurrency or rate limit).
async function fishCall(fn) {
  for (let i = 0; ; i++) {
    try { return await withFishSlot(fn); } catch (e) {
      if (!/\b429\b/.test(e.message) || i >= 8) throw e;
      await new Promise((r) => setTimeout(r, Math.min(60000, 3000 * 2 ** i) + Math.random() * 1000));
    }
  }
}

// ---------- speak ----------
// Fish model names: Drama 3 first (its API name has appeared as both of these), then S2 Pro.
let workingFishModel = null;
const fishModels = () => [...new Set([workingFishModel, process.env.FISH_TTS_MODEL, 'drama-3', 'drama-3-preview', 's2-pro'].filter(Boolean))];
export const speechModel = (provider) => (provider === 'fish' ? fishModels()[0] : provider === 'minimax' ? MM_MODEL : provider === 'fal_elevenlabs' ? (process.env.FAL_TTS_MODEL || 'eleven-v3') : provider);
// Which engines can follow a pronunciation specification word by word (IPA phoneme
// tags). Only what each provider documents is listed; anything else is treated as
// unable, so the dialect step falls back rather than trusting a description.
const ELEVEN_IPA_MODELS = ['eleven_flash_v2', 'eleven_turbo_v2', 'eleven_monolingual_v1'];
export function phonemeSupport(provider) {
  if (provider === 'elevenlabs') {
    const model = process.env.ELEVENLABS_TTS_MODEL || 'eleven_v3';
    return ELEVEN_IPA_MODELS.includes(model)
      ? { label: `ElevenLabs (${model})`, ipa: true, note: 'SSML <phoneme alphabet="ipa"> tags' }
      : { label: `ElevenLabs (${model})`, ipa: false, note: `phoneme tags are documented only for ${ELEVEN_IPA_MODELS.join(', ')}, which act far less expressively; set ELEVENLABS_TTS_MODEL to one of them to use phonemes` };
  }
  if (provider === 'fish') return { label: 'Fish Audio Drama 3', ipa: false, note: 'no documented IPA or phoneme input for English' };
  if (provider === 'minimax') return { label: 'MiniMax Speech', ipa: false, note: 'no documented IPA input for English' };
  if (provider === 'fal_elevenlabs') return { label: 'ElevenLabs v3 via fal.ai', ipa: false, note: 'eleven_v3 has no phoneme tags' };
  if (FV.isFree(provider) && FV.FREE_VOICE_PROVIDERS[provider].ssml) return { label: FV.FREE_VOICE_PROVIDERS[provider].label.split(' (')[0], ipa: true, note: 'SSML <phoneme alphabet="ipa"> tags' };
  return { label: provider || 'this engine', ipa: false, note: 'no phoneme input' };
}

// Verse arrives with a line break at every verse line; engines read each break as the
// end of a phrase, which gives the sing-song beat on every line. Speak by the sense.
export const prose = (t) => String(t || '').replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

// Annotated words (from the pronunciation specification) as IPA phoneme tags.
export function withPhonemes(text, pron = []) {
  let out = text;
  for (const w of pron) {
    if (!w.word || !w.ipa) continue;
    const esc = w.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![\\w>])${esc}(?![\\w<])`), `<phoneme alphabet="ipa" ph="${w.ipa.replace(/"/g, '')}">${w.word}</phoneme>`);
  }
  return out;
}

// The exact text a provider is sent (direction as a bracket cue where supported).
export function textSentTo(voice, line) {
  if (FV.isFree(voice.provider)) return FV.sentText(voice.provider, line);
  const words = prose(line.text);
  if (isGpu(voice.provider)) return words;
  if (voice.provider === 'minimax') return line.params?.nonverbal ? `(${line.params.nonverbal}) ${words}` : words;
  if (voice.provider === 'elevenlabs' && line.pronMode === 'phoneme_tts' && line.params?.pron?.length && phonemeSupport('elevenlabs').ipa) {
    return withPhonemes(words, line.params.pron); // older ElevenLabs models do not take bracket directions
  }
  // The character's accent (identical for everyone in a speech tier) goes into every
  // line's direction, so no line slips into another accent.
  const accent = line.params?.accent_tag || voice.settings?.accent_tag;
  const dir = [line.direction, accent].filter(Boolean).join('; ');
  return dir ? `[${dir}] ${words}` : words;
}

// Speech-to-speech: a coached guide recording converted into a character's voice,
// keeping the guide's vowels, consonants and rhythm (ElevenLabs voices only).
export async function convertSpeech(voice, guideBuffer, filename = 'guide.mp3') {
  if (voice.provider !== 'elevenlabs') throw Object.assign(new Error(`Speech-to-speech needs an ElevenLabs voice for this character (it has a ${voice.provider} voice). Recast it with ElevenLabs, or record the line directly.`), { permanent: true });
  const fd = new FormData();
  fd.append('audio', new Blob([guideBuffer]), filename);
  fd.append('model_id', process.env.ELEVENLABS_STS_MODEL || 'eleven_multilingual_sts_v2');
  fd.append('remove_background_noise', 'false');
  const buf = await fetchBuffer(`https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voice.provider_voice_id)}?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': config.elevenKey }, body: fd,
  }, 'ElevenLabs speech-to-speech');
  return { buffer: buf, ext: 'mp3' };
}
// voice: { provider, provider_voice_id, settings }
// line: { text, direction, emotion, params: { speed, pitch, volume } }
export async function speak(voice, line) {
  // Spoken by your GPU worker: the line is queued and the clip waits (see src/gpuvoices.js).
  if (isGpu(voice.provider)) throw new WaitingWorker(voice, line);
  if (voice.provider === 'fish_app') throw Object.assign(new Error('This voice is generated in the Fish Audio app: download the script, generate it there, then upload the audio.'), { permanent: true });
  if (FV.isFree(voice.provider)) return FV.speak(voice.provider, voice.provider_voice_id, { ...line, params: { ...(voice.settings || {}), ...(line.params || {}) } });
  const s = { ...(voice.settings || {}), ...(line.params || {}) };
  const text = line.text;
  if (voice.provider === 'minimax') {
    const body = (withEmotion) => JSON.stringify({
      model: MM_MODEL, text: textSentTo(voice, line), stream: false, output_format: 'hex',
      voice_setting: {
        voice_id: voice.provider_voice_id, speed: clamp(s.speed ?? 1, 0.5, 2), vol: clamp(s.volume ?? 1, 0.1, 10), pitch: Math.round(clamp(s.pitch ?? 0, -12, 12)),
        ...(withEmotion && MM_EMOTIONS.has(line.emotion) && line.emotion !== 'neutral' ? { emotion: line.emotion } : {}),
      },
      audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3', channel: 1 },
    });
    let j;
    try { j = mmCheck(await fetchJson(`${config.minimaxBase}/v1/t2a_v2`, { method: 'POST', headers: mmHeaders(), body: body(true) }, 'MiniMax TTS'), 'MiniMax TTS'); }
    catch (e) {
      if (!/emotion/i.test(e.message)) throw e;
      j = mmCheck(await fetchJson(`${config.minimaxBase}/v1/t2a_v2`, { method: 'POST', headers: mmHeaders(), body: body(false) }, 'MiniMax TTS'), 'MiniMax TTS');
    }
    if (!j.data?.audio) throw new Error('MiniMax TTS returned no audio');
    return { buffer: Buffer.from(j.data.audio, 'hex'), ext: 'mp3' };
  }
  if (voice.provider === 'fish') {
    // Fish Audio Drama 3: delivery is directed with bracket cues written in the text.
    const tagged = textSentTo(voice, line);
    let lastErr;
    for (const model of fishModels()) {
      try {
        const buf = await fishCall(() => fetchBuffer('https://api.fish.audio/v1/tts', {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.fishKey}`, 'Content-Type': 'application/json', model },
          // Lower variation than Fish's default (0.7) keeps every line in the same voice.
          body: JSON.stringify({ text: tagged, reference_id: voice.provider_voice_id, format: 'mp3', mp3_bitrate: 192, prosody: { speed: clamp(s.speed ?? 1, 0.5, 2) },
            temperature: clamp(s.temperature ?? Number(process.env.FISH_TEMPERATURE || 0.5), 0.1, 1), top_p: clamp(s.top_p ?? Number(process.env.FISH_TOP_P || 0.6), 0.1, 1) }),
        }, `Fish TTS (${model})`));
        workingFishModel = model;
        return { buffer: buf, ext: 'mp3', model };
      } catch (e) {
        lastErr = e;
        // Try the next model name only when this one is not recognised.
        if (!/\b(400|404|422)\b/.test(e.message) || !/model/i.test(e.message)) throw e;
      }
    }
    throw lastErr;
  }
  if (voice.provider === 'elevenlabs') {
    const tagged = textSentTo(voice, line);
    const buf = await fetchBuffer(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice.provider_voice_id)}?output_format=mp3_44100_128`, {
      method: 'POST', headers: { 'xi-api-key': config.elevenKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: tagged, model_id: process.env.ELEVENLABS_TTS_MODEL || 'eleven_v3' }),
    }, 'ElevenLabs TTS');
    return { buffer: buf, ext: 'mp3' };
  }
  if (voice.provider === 'fal_elevenlabs') {
    const model = process.env.FAL_TTS_MODEL || 'fal-ai/elevenlabs/tts/eleven-v3';
    const tagged = textSentTo(voice, line);
    try {
      const out = await runFal(model, { text: tagged, voice: voice.provider_voice_id });
      return { buffer: await fetchBuffer(audioUrl(out)), ext: 'mp3' };
    } catch (e) {
      if (!/content_policy/.test(e.message)) throw e;
      // fal.ai's content filter can refuse period dialogue; the delivery note is often the trigger.
      try {
        const out = await runFal(model, { text: prose(text), voice: voice.provider_voice_id });
        return { buffer: await fetchBuffer(audioUrl(out)), ext: 'mp3' };
      } catch (e2) {
        if (!/content_policy/.test(e2.message)) throw e2;
        const cats = (e2.message.match(/"categories":\[([^\]]*)\]/) || [])[1] || '';
        throw Object.assign(new Error(`fal.ai's content filter refused this line${cats ? ` (${cats.replace(/"/g, '')})` : ''}. Reword it, or give this character a voice from another provider (MiniMax, Fish Audio or ElevenLabs direct), which don't use that filter.`), { permanent: true });
      }
    }
  }
  throw new Error(`unknown voice provider ${voice.provider}`);
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v)));
