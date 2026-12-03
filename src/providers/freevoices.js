// Free-tier speech providers. Each entry knows its key, how to list its stock voices,
// how to speak a line, the longest text it takes in one request, and its free
// allowance. src/freetier.js keeps the ledger and decides which one a character gets.
//
// API shapes were written from each provider's documentation; entries marked
// `verified: false` have not yet been checked against the live API with a key.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fetchJson, fetchBuffer } from './http.js';
import { run } from '../audio.js';

const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const prose = (t) => String(t || '').replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v)));
const gender = (g) => (/^f|female|woman/i.test(String(g || '')) ? 'female' : /^m|male|man/i.test(String(g || '')) ? 'male' : '');
const english = (code) => /^en\b|^en[-_]/i.test(String(code || ''));

// Annotated words as SSML IPA phoneme tags, in text already escaped for XML.
function ssmlWithPhonemes(text, pron = []) {
  let out = xml(text);
  for (const w of pron || []) {
    if (!w.word || !w.ipa) continue;
    const word = xml(w.word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![\\w>])${word}(?![\\w<])`), `<phoneme alphabet="ipa" ph="${xml(w.ipa)}">${xml(w.word)}</phoneme>`);
  }
  return out;
}
const wantsPhonemes = (line) => line.pronMode === 'phoneme_tts' && line.params?.pron?.length;

// 16-bit mono PCM (as Gemini returns it) wrapped as a WAV file.
function pcmToWav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// A free Hugging Face Space sleeps when idle and answers 502/503 while it wakes (a minute or two).
async function patient(fn, label) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (!/\b(502|503|504)\b|fetch failed|ECONNRESET/.test(e.message) || i >= 12) throw e;
      if (i === 0) console.log(`${label}: waiting for the server to wake up`);
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
}

// ---------------------------------------------------------------- AWS Signature V4 (Polly)
function sigv4({ method, host, path: p, query = '', body = '', region, service }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const headers = { host, 'x-amz-date': amzDate };
  if (env.AWS_SESSION_TOKEN) headers['x-amz-security-token'] = env.AWS_SESSION_TOKEN;
  const names = Object.keys(headers).sort();
  const canonical = [method, p, query, ...names.map((n) => `${n}:${headers[n]}`), '', names.join(';'), hash(body)].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hash(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${env.AWS_SECRET_ACCESS_KEY}`, date), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  delete headers.host;
  return { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}
const pollyRegion = () => env.AWS_REGION || 'us-east-1';

// ---------------------------------------------------------------- Google Cloud Text-to-Speech
// One key, three separately counted free allowances (WaveNet, Neural2, Chirp 3 HD).
const googleFamily = (family, match) => ({
  key: 'GOOGLE_TTS_API_KEY',
  ssml: family !== 'Chirp3-HD', // Chirp 3 HD voices do not take SSML
  maxChars: 4500,
  async voices() {
    const j = await fetchJson(`https://texttospeech.googleapis.com/v1/voices?languageCode=en&key=${encodeURIComponent(env.GOOGLE_TTS_API_KEY)}`, {}, 'Google voices');
    return (j.voices || []).filter((v) => match.test(v.name) && (v.languageCodes || []).some(english))
      .map((v) => ({ id: v.name, name: v.name, gender: gender(v.ssmlGender), accent: v.languageCodes[0], description: `${family} ${v.languageCodes[0]}` }));
  },
  async speak(voiceId, line) {
    const lang = voiceId.split('-').slice(0, 2).join('-');
    const input = this.ssml && wantsPhonemes(line) ? { ssml: `<speak>${ssmlWithPhonemes(prose(line.text), line.params.pron)}</speak>` } : { text: prose(line.text) };
    const j = await fetchJson(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(env.GOOGLE_TTS_API_KEY)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, voice: { languageCode: lang, name: voiceId }, audioConfig: { audioEncoding: 'MP3', speakingRate: clamp(line.params?.speed ?? 1, 0.25, 4) } }),
    }, `Google TTS (${family})`);
    return { buffer: Buffer.from(j.audioContent, 'base64'), ext: 'mp3' };
  },
});

// ---------------------------------------------------------------- the providers
// allowance: { units: 'characters', limit, period: 'month' | 'once' }. Limits default to
// the published free allowances, converted to characters where the allowance is money
// or minutes (conservatively); FREE_LIMIT_<KEY> overrides one, FREE_PERIOD_<KEY> its period.
export const FREE_VOICE_PROVIDERS = {
  google_chirp3: { label: 'Google Chirp 3 HD (free 1M characters a month)', allowance: { limit: 1_000_000, period: 'month' }, rank: 1, verified: false, ...googleFamily('Chirp3-HD', /Chirp3-HD/) },
  elevenlabs_free: {
    label: 'ElevenLabs (free 10,000 credits a month)', allowance: { limit: 10_000, period: 'month' }, rank: 2, verified: true,
    key: 'ELEVENLABS_API_KEY', maxChars: 4500, directions: true,
    async voices() {
      const j = await fetchJson('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': env.ELEVENLABS_API_KEY } }, 'ElevenLabs voices');
      return (j.voices || []).map((v) => ({ id: v.voice_id, name: v.name, gender: gender(v.labels?.gender), accent: v.labels?.accent || '', description: [v.description, ...Object.values(v.labels || {})].filter(Boolean).join(', ') }));
    },
    async speak(voiceId, line, sent) {
      const buf = await fetchBuffer(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
        method: 'POST', headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: sent, model_id: env.ELEVENLABS_TTS_MODEL || 'eleven_v3' }),
      }, 'ElevenLabs TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  hume: {
    label: 'Hume Octave (free $20 credit, once)', allowance: { limit: 100_000, period: 'once' }, rank: 3, verified: false,
    key: 'HUME_API_KEY', maxChars: 4500, designs: true,
    async voices() {
      const j = await fetchJson('https://api.hume.ai/v0/tts/voices?provider=HUME_AI&page_size=100', { headers: { 'X-Hume-Api-Key': env.HUME_API_KEY } }, 'Hume voices');
      return (j.voices_page || []).map((v) => ({ id: v.id, name: v.name, gender: '', accent: '', description: v.name }));
    },
    // Octave designs a voice from a description; the generation is saved as a voice.
    async design({ name, description, previewText }) {
      const j = await fetchJson('https://api.hume.ai/v0/tts', {
        method: 'POST', headers: { 'X-Hume-Api-Key': env.HUME_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ utterances: [{ text: prose(previewText).slice(0, 600), description: description.slice(0, 1000) }], num_generations: 1, format: { type: 'mp3' } }),
      }, 'Hume voice design');
      const g = j.generations?.[0];
      if (!g?.generation_id) throw new Error('Hume returned no generation');
      const v = await fetchJson('https://api.hume.ai/v0/tts/voices', {
        method: 'POST', headers: { 'X-Hume-Api-Key': env.HUME_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ generation_id: g.generation_id, name: `${name} ${Date.now().toString(36)}`.slice(0, 100) }),
      }, 'Hume save voice');
      return { providerVoiceId: v.id, sample: Buffer.from(g.audio, 'base64'), sampleExt: 'mp3', chars: prose(previewText).slice(0, 600).length };
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer('https://api.hume.ai/v0/tts/file', {
        method: 'POST', headers: { 'X-Hume-Api-Key': env.HUME_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ utterances: [{ text: prose(line.text), voice: { id: voiceId }, ...(line.direction ? { description: String(line.direction).slice(0, 300) } : {}) }], format: { type: 'mp3' } }),
      }, 'Hume TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  cartesia: {
    label: 'Cartesia Sonic (free 20,000 credits a month)', allowance: { limit: 20_000, period: 'month' }, rank: 4, verified: false,
    key: 'CARTESIA_API_KEY', maxChars: 4500,
    headers: () => ({ 'X-API-Key': env.CARTESIA_API_KEY, Authorization: `Bearer ${env.CARTESIA_API_KEY}`, 'Cartesia-Version': env.CARTESIA_VERSION || '2025-04-16' }),
    async voices() {
      const j = await fetchJson('https://api.cartesia.ai/voices?limit=100&language=en', { headers: this.headers() }, 'Cartesia voices');
      return (Array.isArray(j) ? j : j.data || []).filter((v) => !v.language || english(v.language))
        .map((v) => ({ id: v.id, name: v.name, gender: gender(v.gender), accent: '', description: v.description || '' }));
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer('https://api.cartesia.ai/tts/bytes', {
        method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_id: env.CARTESIA_MODEL || 'sonic-2', transcript: prose(line.text), voice: { mode: 'id', id: voiceId }, language: 'en', output_format: { container: 'mp3', sample_rate: 44100, bit_rate: 128000 } }),
      }, 'Cartesia TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  inworld: {
    label: 'Inworld TTS (free 70 minutes)', allowance: { limit: 45_000, period: 'once' }, rank: 5, verified: false,
    key: 'INWORLD_API_KEY', maxChars: 1900,
    async voices() {
      const j = await fetchJson('https://api.inworld.ai/tts/v1/voices?filter=language=en', { headers: { Authorization: `Basic ${env.INWORLD_API_KEY}` } }, 'Inworld voices');
      return (j.voices || []).map((v) => ({ id: v.voiceId, name: v.displayName || v.voiceId, gender: gender((v.tags || []).find((t) => /male|female/i.test(t))), accent: '', description: [v.description, ...(v.tags || [])].filter(Boolean).join(', ') }));
    },
    async speak(voiceId, line) {
      const j = await fetchJson('https://api.inworld.ai/tts/v1/voice', {
        method: 'POST', headers: { Authorization: `Basic ${env.INWORLD_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: prose(line.text), voiceId, modelId: env.INWORLD_MODEL || 'inworld-tts-1.5-max', audioConfig: { audioEncoding: 'MP3' } }),
      }, 'Inworld TTS');
      return { buffer: Buffer.from(j.audioContent, 'base64'), ext: 'mp3' };
    },
  },
  deepgram: {
    label: 'Deepgram Aura-2 (free $200 credit, once)', allowance: { limit: 6_500_000, period: 'once' }, rank: 6, verified: false,
    key: 'DEEPGRAM_API_KEY', maxChars: 1900,
    async voices() {
      try {
        const j = await fetchJson('https://api.deepgram.com/v1/models', { headers: { Authorization: `Token ${env.DEEPGRAM_API_KEY}` } }, 'Deepgram models');
        const list = (j.tts || []).filter((m) => /aura-2/.test(m.canonical_name || '') && (m.languages || []).some(english));
        if (list.length) return list.map((m) => ({ id: m.canonical_name, name: m.name || m.canonical_name, gender: gender(m.metadata?.tags?.find((t) => /masculine|feminine|male|female/i.test(t))?.replace('masculine', 'male').replace('feminine', 'female')), accent: m.metadata?.accent || '', description: [m.metadata?.accent, ...(m.metadata?.tags || [])].filter(Boolean).join(', ') }));
      } catch { /* fall back to the known list */ }
      const F = ['thalia', 'andromeda', 'helena', 'asteria', 'athena', 'aurora', 'callista', 'cora', 'cordelia', 'delia', 'electra', 'harmonia', 'hera', 'iris', 'juno', 'luna', 'minerva', 'ophelia', 'pandora', 'phoebe', 'selene', 'theia', 'vesta'];
      const M = ['apollo', 'arcas', 'aries', 'atlas', 'draco', 'hermes', 'hyperion', 'jupiter', 'mars', 'neptune', 'odysseus', 'orion', 'orpheus', 'pluto', 'saturn', 'zeus'];
      return [...F.map((n) => [n, 'female']), ...M.map((n) => [n, 'male'])].map(([n, g]) => ({ id: `aura-2-${n}-en`, name: n, gender: g, accent: { draco: 'British', pandora: 'British', hyperion: 'Australian', theia: 'Australian' }[n] || 'American', description: '' }));
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer(`https://api.deepgram.com/v1/speak?model=${encodeURIComponent(voiceId)}&encoding=mp3`, {
        method: 'POST', headers: { Authorization: `Token ${env.DEEPGRAM_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: prose(line.text) }),
      }, 'Deepgram TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  rime: {
    label: 'Rime (free $50 credit)', allowance: { limit: 1_000_000, period: 'once' }, rank: 7, verified: false,
    key: 'RIME_API_KEY', maxChars: 480,
    async voices() {
      const j = await fetchJson('https://users.rime.ai/data/voices/voice_details.json', {}, 'Rime voices').catch(() => []);
      const model = env.RIME_MODEL || 'coda';
      const list = (Array.isArray(j) ? j : []).filter((v) => (!v.model_id || v.model_id === model) && (!v.language || /^en|eng/i.test(v.language)));
      return list.map((v) => ({ id: v.speaker, name: v.speaker, gender: gender(v.gender), accent: v.dialect || '', description: [v.age, v.demographic, ...(v.genre || [])].filter(Boolean).join(', ') }));
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer('https://users.rime.ai/v1/rime-tts', {
        method: 'POST', headers: { Authorization: `Bearer ${env.RIME_API_KEY}`, 'Content-Type': 'application/json', Accept: 'audio/mp3' },
        body: JSON.stringify({ speaker: voiceId, text: prose(line.text), modelId: env.RIME_MODEL || 'coda', samplingRate: 24000 }),
      }, 'Rime TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  azure: {
    label: 'Azure Neural Speech (free F0: 500,000 characters a month)', allowance: { limit: 500_000, period: 'month' }, rank: 8, verified: false,
    key: 'AZURE_SPEECH_KEY', maxChars: 4500, ssml: true,
    base: () => `https://${env.AZURE_SPEECH_REGION || 'eastus'}.tts.speech.microsoft.com`,
    async voices() {
      const j = await fetchJson(`${this.base()}/cognitiveservices/voices/list`, { headers: { 'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY } }, 'Azure voices');
      return (j || []).filter((v) => english(v.Locale) && v.VoiceType === 'Neural')
        .map((v) => ({ id: v.ShortName, name: v.DisplayName || v.ShortName, gender: gender(v.Gender), accent: v.Locale, description: [v.LocaleName, ...(v.StyleList || [])].filter(Boolean).join(', ') }));
    },
    async speak(voiceId, line) {
      const lang = voiceId.split('-').slice(0, 2).join('-');
      const words = wantsPhonemes(line) ? ssmlWithPhonemes(prose(line.text), line.params.pron) : xml(prose(line.text));
      const rate = `${Math.round((clamp(line.params?.speed ?? 1, 0.5, 2) - 1) * 100)}%`;
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${xml(voiceId)}"><prosody rate="${rate}">${words}</prosody></voice></speak>`;
      const buf = await fetchBuffer(`${this.base()}/cognitiveservices/v1`, {
        method: 'POST', body: ssml,
        headers: { 'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-96kbitrate-mono-mp3', 'User-Agent': 'PlaywrightStudio' },
      }, 'Azure TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  speechify: {
    label: 'Speechify API (free 500,000 characters a month)', allowance: { limit: 500_000, period: 'month' }, rank: 9, verified: false,
    key: 'SPEECHIFY_API_KEY', maxChars: 1900,
    async voices() {
      const j = await fetchJson('https://api.sws.speechify.com/v1/voices', { headers: { Authorization: `Bearer ${env.SPEECHIFY_API_KEY}` } }, 'Speechify voices');
      return (Array.isArray(j) ? j : j.voices || []).filter((v) => !v.locale || english(v.locale))
        .map((v) => ({ id: v.id, name: v.display_name || v.id, gender: gender(v.gender), accent: v.locale || '', description: (v.tags || []).join(', ') }));
    },
    async speak(voiceId, line) {
      const j = await fetchJson('https://api.sws.speechify.com/v1/audio/speech', {
        method: 'POST', headers: { Authorization: `Bearer ${env.SPEECHIFY_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: prose(line.text), voice_id: voiceId, audio_format: 'mp3', model: env.SPEECHIFY_MODEL || 'simba-english' }),
      }, 'Speechify TTS');
      return { buffer: Buffer.from(j.audio_data, 'base64'), ext: 'mp3' };
    },
  },
  murf: {
    label: 'Murf (free trial: 100,000 characters)', allowance: { limit: 100_000, period: 'once' }, rank: 10, verified: false,
    key: 'MURF_API_KEY', maxChars: 2900,
    async voices() {
      const j = await fetchJson('https://api.murf.ai/v1/speech/voices', { headers: { 'api-key': env.MURF_API_KEY } }, 'Murf voices');
      return (j || []).filter((v) => english(v.locale))
        .map((v) => ({ id: v.voiceId, name: v.displayName || v.voiceId, gender: gender(v.gender), accent: v.accent || v.locale, description: (v.availableStyles || []).join(', ') }));
    },
    async speak(voiceId, line) {
      const j = await fetchJson('https://api.murf.ai/v1/speech/generate', {
        method: 'POST', headers: { 'api-key': env.MURF_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: prose(line.text), voiceId, format: 'MP3', sampleRate: 44100, encodeAsBase64: true }),
      }, 'Murf TTS');
      return { buffer: j.encodedAudio ? Buffer.from(j.encodedAudio, 'base64') : await fetchBuffer(j.audioFile, {}, 'Murf audio'), ext: 'mp3' };
    },
  },
  gradium: {
    label: 'Gradium (free 45,000 credits a month)', allowance: { limit: 45_000, period: 'month' }, rank: 11, verified: false,
    key: 'GRADIUM_API_KEY', maxChars: 1900,
    async voices() {
      // GRADIUM_VOICES = "id:gender:description;id:gender:description" when the list endpoint is unavailable.
      if (env.GRADIUM_VOICES) return env.GRADIUM_VOICES.split(';').map((s) => { const [id, g, d] = s.split(':'); return { id, name: id, gender: gender(g), accent: '', description: d || '' }; });
      const j = await fetchJson('https://api.gradium.ai/api/voices/', { headers: { 'x-api-key': env.GRADIUM_API_KEY } }, 'Gradium voices');
      return (Array.isArray(j) ? j : j.voices || []).filter((v) => !v.language || english(v.language))
        .map((v) => ({ id: v.uid || v.id || v.voice_id, name: v.name || v.uid, gender: gender(v.gender), accent: '', description: v.description || '' }));
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer('https://api.gradium.ai/api/post/speech/tts', {
        method: 'POST', headers: { 'x-api-key': env.GRADIUM_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: prose(line.text), voice_id: voiceId, output_format: 'wav', only_audio: true, model_name: env.GRADIUM_MODEL || 'default' }),
      }, 'Gradium TTS');
      return { buffer: buf, ext: 'wav' };
    },
  },
  google_neural2: { label: 'Google Neural2 (free 1M characters a month)', allowance: { limit: 1_000_000, period: 'month' }, rank: 12, verified: false, ...googleFamily('Neural2', /Neural2/) },
  google_wavenet: { label: 'Google WaveNet (free 1M characters a month; raise with FREE_LIMIT_GOOGLE_WAVENET if your pricing page says 4M)', allowance: { limit: 1_000_000, period: 'month' }, rank: 13, verified: false, ...googleFamily('Wavenet', /Wavenet/) },
  unreal: {
    label: 'Unreal Speech (free 250,000 characters a month)', allowance: { limit: 250_000, period: 'month' }, rank: 14, verified: false,
    key: 'UNREAL_SPEECH_API_KEY', maxChars: 950,
    async voices() {
      // UNREAL_VOICES = "Id:gender;Id:gender" overrides the built-in list.
      const list = env.UNREAL_VOICES || 'Scarlett:female;Liv:female;Amy:female;Dan:male;Will:male';
      return list.split(';').map((s) => { const [id, g] = s.split(':'); return { id, name: id, gender: gender(g), accent: 'American', description: '' }; });
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer('https://api.v8.unrealspeech.com/stream', {
        method: 'POST', headers: { Authorization: `Bearer ${env.UNREAL_SPEECH_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ Text: prose(line.text), VoiceId: voiceId, Bitrate: '192k', Speed: String(clamp((line.params?.speed ?? 1) - 1, -1, 1)), Pitch: '1', Codec: 'libmp3lame' }),
      }, 'Unreal Speech TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  speechmatics: {
    label: 'Speechmatics TTS (free first 1M characters)', allowance: { limit: 1_000_000, period: 'once' }, rank: 15, verified: false,
    key: 'SPEECHMATICS_API_KEY', maxChars: 1900,
    async voices() {
      return [['sarah', 'female', 'British'], ['theo', 'male', 'British'], ['megan', 'female', 'American'], ['jack', 'male', 'American']]
        .map(([id, g, a]) => ({ id, name: id, gender: g, accent: a, description: '16 kHz preview voice' }));
    },
    async speak(voiceId, line) {
      const buf = await fetchBuffer(`https://preview.tts.speechmatics.com/generate/${encodeURIComponent(voiceId)}?output_format=wav_16000`, {
        method: 'POST', headers: { Authorization: `Bearer ${env.SPEECHMATICS_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: prose(line.text) }),
      }, 'Speechmatics TTS');
      return { buffer: buf, ext: 'wav' };
    },
  },
  polly_standard: {
    label: 'Amazon Polly Standard (free 5M characters a month, if your account qualifies)', allowance: { limit: 5_000_000, period: 'month' }, rank: 16, verified: false,
    key: 'AWS_ACCESS_KEY_ID', needsAlso: ['AWS_SECRET_ACCESS_KEY'], maxChars: 2900, ssml: true,
    async voices() {
      const host = `polly.${pollyRegion()}.amazonaws.com`;
      const j = await fetchJson(`https://${host}/v1/voices?Engine=standard`, { headers: sigv4({ method: 'GET', host, path: '/v1/voices', query: 'Engine=standard', region: pollyRegion(), service: 'polly' }) }, 'Polly voices');
      return (j.Voices || []).filter((v) => english(v.LanguageCode)).map((v) => ({ id: v.Id, name: v.Name, gender: gender(v.Gender), accent: v.LanguageCode, description: v.LanguageName || '' }));
    },
    async speak(voiceId, line) {
      const host = `polly.${pollyRegion()}.amazonaws.com`;
      const ssml = wantsPhonemes(line);
      const body = JSON.stringify({ Engine: 'standard', OutputFormat: 'mp3', SampleRate: '22050', VoiceId: voiceId, TextType: ssml ? 'ssml' : 'text', Text: ssml ? `<speak>${ssmlWithPhonemes(prose(line.text), line.params.pron)}</speak>` : prose(line.text) });
      const buf = await fetchBuffer(`https://${host}/v1/speech`, { method: 'POST', body, headers: { ...sigv4({ method: 'POST', host, path: '/v1/speech', body, region: pollyRegion(), service: 'polly' }), 'Content-Type': 'application/json' } }, 'Polly TTS');
      return { buffer: buf, ext: 'mp3' };
    },
  },
  // Gemini's free tier, on a key from a Google project WITHOUT billing (GEMINI_FREE_API_KEY).
  // Never the GEMINI_API_KEY used for music and voice checks: on a billed project every
  // request would be charged. The free daily request limit is not published; the default
  // below is a guess, and a 429 (RESOURCE_EXHAUSTED) marks it used up until midnight Pacific.
  gemini_free: {
    label: 'Gemini TTS (free tier: daily request limit)', allowance: { limit: 3_000, period: 'day_pt' }, rank: 2.5, verified: false,
    key: 'GEMINI_FREE_API_KEY', maxChars: 1900, directions: false,
    async voices() {
      const V = 'Zephyr:f:bright,Puck:m:upbeat,Charon:m:informative,Kore:f:firm,Fenrir:m:excitable,Leda:f:youthful,Orus:m:firm,Aoede:f:breezy,Callirrhoe:f:easy-going,Autonoe:f:bright,Enceladus:m:breathy,Iapetus:m:clear,Umbriel:m:easy-going,Algieba:m:smooth,Despina:f:smooth,Erinome:f:clear,Algenib:m:gravelly,Rasalgethi:m:informative,Laomedeia:f:upbeat,Achernar:f:soft,Alnilam:m:firm,Schedar:m:even,Gacrux:f:mature,Pulcherrima:f:forward,Achird:m:friendly,Zubenelgenubi:m:casual,Vindemiatrix:f:gentle,Sadachbia:m:lively,Sadaltager:m:knowledgeable,Sulafat:f:warm';
      return V.split(',').map((x) => { const [id, g, d] = x.split(':'); return { id, name: id, gender: g === 'f' ? 'female' : 'male', accent: 'takes accent directions', description: d }; });
    },
    async speak(voiceId, line) {
      // Gemini takes delivery and accent as plain-English direction before the words.
      const dir = [line.direction, line.params?.accent_tag && `in a ${line.params.accent_tag} accent`].filter(Boolean).join(', ');
      const text = dir ? `Say this ${dir}: ${prose(line.text)}` : prose(line.text);
      const j = await fetchJson(`https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts'}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': env.GEMINI_FREE_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId } } } } }),
      }, 'Gemini TTS');
      const part = j.candidates?.[0]?.content?.parts?.find((x) => x.inlineData);
      if (!part) throw new Error('Gemini TTS returned no audio');
      const rate = Number((part.inlineData.mimeType || '').match(/rate=(\d+)/)?.[1] || 24000);
      return { buffer: pcmToWav(Buffer.from(part.inlineData.data, 'base64'), rate), ext: 'wav' };
    },
  },
  // Cloudflare Workers AI: 10,000 free "neurons" a day (renewing at 00:00 UTC). MeloTTS costs
  // about 19 neurons a minute of speech, so roughly 9 hours a day; one English voice.
  cloudflare_melotts: {
    label: 'Cloudflare MeloTTS (free daily allowance)', allowance: { limit: 300_000, period: 'day' }, rank: 15.5, verified: false,
    key: 'CLOUDFLARE_API_TOKEN', needsAlso: ['CLOUDFLARE_ACCOUNT_ID'], maxChars: 1500,
    async voices() { return [{ id: 'en', name: 'MeloTTS English', gender: '', accent: 'American', description: 'single English voice' }]; },
    async speak(voiceId, line) {
      const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/myshell-ai/melotts`, {
        method: 'POST', headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: prose(line.text), lang: voiceId }),
      });
      if (!r.ok) { const e = new Error(`Cloudflare MeloTTS ${r.status}: ${(await r.text()).slice(0, 400)}`); if ([400, 401, 402, 403, 404].includes(r.status)) e.permanent = true; throw e; }
      let buf;
      if (/^audio\//.test(r.headers.get('content-type') || '')) buf = Buffer.from(await r.arrayBuffer());
      else { const j = await r.json(); buf = Buffer.from(j.result?.audio || j.audio || '', 'base64'); }
      if (buf.length < 100) throw new Error('Cloudflare MeloTTS returned no audio');
      return { buffer: buf, ext: buf.subarray(0, 4).toString() === 'RIFF' ? 'wav' : 'mp3' };
    },
  },
  // Kokoro on your own free Hugging Face Space (kokoro-server/): no allowance at all, so it
  // comes last and catches whatever the others cannot carry.
  kokoro: {
    label: 'Kokoro on your Hugging Face Space (free, unlimited)', allowance: { limit: Infinity, period: 'month' }, rank: 17, verified: false,
    key: 'KOKORO_URL', maxChars: 1900,
    headers: () => ({ 'Content-Type': 'application/json', ...(env.KOKORO_TOKEN ? { Authorization: `Bearer ${env.KOKORO_TOKEN}` } : {}) }),
    base: () => String(env.KOKORO_URL || '').replace(/\/$/, ''),
    async voices() {
      const list = await patient(() => fetchJson(`${this.base()}/voices`, { headers: this.headers() }, 'Kokoro voices'), 'Kokoro');
      return list.filter((v) => /^en/.test(v.language)).map((v) => ({ id: v.id, name: v.name, gender: gender(v.gender), accent: v.language === 'en-gb' ? 'British' : 'American', description: `quality grade ${v.grade}` }));
    },
    async speak(voiceId, line) {
      const buf = await patient(() => fetchBuffer(`${this.base()}/tts`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ text: prose(line.text), voice: voiceId, speed: clamp(line.params?.speed ?? 1, 0.5, 2) }) }, 'Kokoro TTS'), 'Kokoro');
      return { buffer: buf, ext: 'wav' };
    },
  },
};

export const isFree = (p) => Object.hasOwn(FREE_VOICE_PROVIDERS, p);
export const hasKey = (p) => { const d = FREE_VOICE_PROVIDERS[p]; return !!d && !!env[d.key] && (d.needsAlso || []).every((k) => env[k]); };
export function allowanceOf(p) {
  const d = FREE_VOICE_PROVIDERS[p]; const K = p.toUpperCase();
  return { limit: num(env[`FREE_LIMIT_${K}`], d.allowance.limit), period: env[`FREE_PERIOD_${K}`] || d.allowance.period };
}
export const rankOf = (p) => num(env[`FREE_RANK_${p.toUpperCase()}`], FREE_VOICE_PROVIDERS[p].rank);

// The text a free provider is sent. Only ElevenLabs reads bracket directions; the rest
// would speak them aloud, so they get the words alone (Hume takes the direction separately).
export function sentText(provider, line) {
  const words = prose(line.text);
  if (!FREE_VOICE_PROVIDERS[provider]?.directions) return words;
  const dir = [line.direction, line.params?.accent_tag].filter(Boolean).join('; ');
  return dir ? `[${dir}] ${words}` : words;
}

// Split at sentence ends so no request exceeds the provider's limit.
export function splitForLimit(text, max) {
  if (text.length <= max) return [text];
  const out = []; let cur = '';
  for (const s of text.match(/[^.!?;:]+[.!?;:]+["')\]]*\s*|[^.!?;:]+$/g) || [text]) {
    for (let piece = s; piece.length; ) {
      const room = max - cur.length;
      if (piece.length <= room) { cur += piece; piece = ''; } else if (cur) { out.push(cur.trim()); cur = ''; } else {
        const cut = piece.lastIndexOf(' ', max) > max / 2 ? piece.lastIndexOf(' ', max) : max;
        out.push(piece.slice(0, cut).trim()); piece = piece.slice(cut);
      }
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

// Join pieces (and convert WAV) into one MP3.
async function joinAudio(parts) {
  if (parts.length === 1 && parts[0].ext === 'mp3') return parts[0];
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'freetts-'));
  try {
    const files = [];
    for (const [i, p] of parts.entries()) { const f = path.join(dir, `${i}.${p.ext}`); await fs.promises.writeFile(f, p.buffer); files.push(f); }
    const out = path.join(dir, 'out.mp3');
    const inputs = files.flatMap((f) => ['-i', f]);
    const filter = `${files.map((_, i) => `[${i}:a]aresample=44100,aformat=channel_layouts=mono[a${i}]`).join(';')};${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1[out]`;
    await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', filter, '-map', '[out]', '-b:a', '128k', out]);
    return { buffer: await fs.promises.readFile(out), ext: 'mp3' };
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export async function speak(provider, voiceId, line) {
  const d = FREE_VOICE_PROVIDERS[provider];
  const sent = sentText(provider, line);
  const pieces = splitForLimit(sent, d.maxChars);
  const parts = [];
  for (const piece of pieces) parts.push(await d.speak(voiceId, { ...line, text: piece }, piece));
  return { ...(await joinAudio(parts)), chars: sent.length };
}

// English stock voices, cached for a day per provider.
const cache = new Map();
export async function voices(provider) {
  const c = cache.get(provider);
  if (c && Date.now() - c.at < 86_400_000) return c.list;
  const list = (await FREE_VOICE_PROVIDERS[provider].voices()).filter((v) => v.id);
  cache.set(provider, { at: Date.now(), list });
  return list;
}

// Whether an error means the free allowance (or the account's credit) is used up.
export function isQuotaError(e) {
  return /\b402\b|quota|credit|insufficient|exceed|limit reached|usage limit|payment required|out of characters|billing/i.test(String(e?.message || ''))
    && !/\b(400|404|422)\b/.test(String(e?.message || '').slice(0, 40));
}
