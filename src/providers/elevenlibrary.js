// Casting from the ElevenLabs Voice Library: real, commercially licensed voices whose owners
// label their sex, age and accent. A designed voice follows a written description loosely
// (Black characters came out with white voices, women with men's voices, Southerners with
// New England accents); a library voice is a real speaker of that sex, age and accent.
//
// For each character: search the library by sex, age and accent label, rank the voices by
// what their owners say about them, then have the best few read one of the character's own
// lines and check each reading (pitch for sex; and, with a Gemini key, a listener for sex,
// age, accent and community). The first voice that passes is cast.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { run } from '../audio.js';

const API = 'https://api.elevenlabs.io/v1';
const EXAMPLES = JSON.parse(fs.readFileSync(new URL('./casting_examples.json', import.meta.url), 'utf8'));

// --------------------------------------------------------------- the target
const DEEP_SOUTH = /\b(drawl|twang|country|deep south|georgia|alabama|mississippi|louisiana|carolina|tennessee|arkansas|texas|kentucky|lowcountry|bayou|appalachian|virginia|florida panhandle)\b/i;
// Softening words count only where they describe the accent ("subtle charm" is fine; "subtle Southern accent" is not).
const SOFTENED = /\b(subtle|slight|slightly|light|mild|refined|soft|hint of an?|touch of an?|tinge of)\s+(?:[a-z-]+\s+){0,3}?(accent|drawl|twang|southern|dialect|influence|roots)\b|\bneutral (accent|american)|without (a )?twang|accent-?neutral/i;
const BLACK = /african.?american|\bblack\b/i;
const SOUTH = /\b(south|southern|dixie|alabama|georgia|mississippi|louisiana|carolina|tennessee|arkansas|texas|kentucky|virginia|florida)\b/i;

// Accent labels the library uses, by the accent a character needs.
export function accentGroup(text) {
  const t = String(text || '');
  if (BLACK.test(t)) return { key: 'black', labels: ['african american'], alsoSouthernLabelled: SOUTH.test(t), region: SOUTH.test(t) };
  if (SOUTH.test(t)) return { key: 'southern', labels: ['us southern', 'southern'], region: true };
  if (/\b(cockney)\b/i.test(t)) return { key: 'cockney', labels: ['cockney', 'british'] };
  if (/\b(received pronunciation|\bRP\b|english|british|london|england)\b/i.test(t)) return { key: 'british', labels: ['british', 'received pronunciation'] };
  if (/\birish|ireland\b/i.test(t)) return { key: 'irish', labels: ['irish'] };
  if (/\bscottish|scotland\b/i.test(t)) return { key: 'scottish', labels: ['scottish'] };
  if (/\bnew york\b/i.test(t)) return { key: 'newyork', labels: ['new york'] };
  if (/\bnew england|boston|massachusetts\b/i.test(t)) return { key: 'newengland', labels: ['us northeast', 'american'] };
  return { key: 'american', labels: ['american', 'standard'] };
}
const ageBands = (age) => (age == null ? ['young', 'middle_aged', 'old'] : age < 13 ? [] : age <= 30 ? ['young'] : age <= 52 ? ['middle_aged', 'young'] : age <= 60 ? ['middle_aged', 'old'] : ['old', 'middle_aged']);
export function parseAge(...texts) {
  for (const t of texts) {
    const m = String(t || '').match(/\b(?:about|around|aged?|of)\s+(\d{1,2})\b|\b(\d{1,2})[- ]year[- ]old\b|^\s*(\d{1,2})\s*$/i);
    if (m) return Number(m[1] || m[2] || m[3]);
  }
  return null;
}

// --------------------------------------------------------------- the library
const cache = new Map();
async function search(filters) {
  const key = JSON.stringify(filters);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.voices;
  const voices = [];
  for (let page = 0; page < 6; page++) {
    const qs = new URLSearchParams({ ...filters, page_size: '100', page: String(page) });
    const r = await fetch(`${API}/shared-voices?${qs}`, { headers: { 'xi-api-key': config.elevenKey } });
    if (!r.ok) throw new Error(`ElevenLabs voice library ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const j = await r.json();
    voices.push(...(j.voices || []));
    if (!j.has_more) break;
  }
  cache.set(key, { at: Date.now(), voices });
  return voices;
}

export function score(v, group) {
  const d = `${v.name} ${v.description || ''}`;
  let s = 0; const why = [];
  if (group.region) {
    if (DEEP_SOUTH.test(d)) { s += 3; why.push('owner names a Deep South place or drawl'); }
    if (SOFTENED.test(d)) { s -= 5; why.push('described as softened or neutral'); }
    if (/\b(west coast|california|midwest|midwestern|caribbean|jamaican|trinidad|nigerian|british|new york)\b/i.test(d)) { s -= 5; why.push('another region named'); }
  } else if (/\b(drawl|twang|southern)\b/i.test(d) && group.key !== 'black') { s -= 3; why.push('regional accent the character does not have'); }
  if (/\b(authentic|natural|real|genuine)\b/i.test(d)) s += 1;
  if (['narrative_story', 'characters_animation', 'entertainment_tv'].includes(v.use_case)) s += 1;
  if (/\b(parody|cartoon|comedy|asmr|whisper|robot)\b/i.test(d)) { s -= 4; why.push('novelty voice'); }
  const ex = EXAMPLES.voices[v.voice_id];
  if (ex?.verdict === 'good') { s += 6; why.push(`approved before: ${ex.role}`); }
  if (ex?.verdict === 'bad') s -= 100;
  return { s, why };
}

// The ranked candidates for a character (best first). Pure lookup: nothing is generated.
export async function candidates({ sex, age, accentText, exclude = new Set() }) {
  const group = accentGroup(accentText);
  const bands = ageBands(age);
  if (!bands.length) return { group, bands, ranked: [], note: 'the library has no children\'s voices' };
  const pool = new Map();
  const by = (accent) => bands.map((age) => ({ accent, age, ...(sex ? { gender: sex } : {}) }));
  for (const accent of group.labels) for (const f of by(accent)) for (const v of await search(f)) pool.set(v.voice_id, v);
  // Black Southern characters: Southern-labelled voices whose owners say they are Black.
  if (group.key === 'black') {
    for (const accent of ['us southern', 'southern', 'american']) for (const f of by(accent)) for (const v of await search(f)) if (BLACK.test(v.description || '')) pool.set(v.voice_id, v);
  }
  // White Southern characters: never a voice described as Black.
  const ranked = [...pool.values()]
    .filter((v) => !exclude.has(v.voice_id) && bands.includes(v.age) && (!sex || v.gender === sex))
    .filter((v) => group.key !== 'southern' || !BLACK.test(v.description || ''))
    .map((v) => ({ v, ...score(v, group), band: bands.indexOf(v.age) }))
    .filter((c) => c.s > -50);
  const order = (a, b) => a.band - b.band || b.s - a.s || Number(b.v.cloned_by_count || 0) - Number(a.v.cloned_by_count || 0);
  // Strict: the owner's own description places the voice (a Deep South place or drawl, for a
  // Southern character), or you approved it. Second tier, used only when no strict voice is left:
  // the right sex, age and accent label, with nothing in the description against it.
  const good = (c) => EXAMPLES.voices[c.v.voice_id]?.verdict === 'good';
  const strict = ranked.filter((c) => c.s >= (group.region ? 3 : 0) || good(c)).sort(order).map((c) => ({ ...c, tier: 'strict' }));
  const second = ranked.filter((c) => !strict.some((x) => x.v.voice_id === c.v.voice_id) && c.s >= 0).sort(order).map((c) => ({ ...c, tier: 'second', why: [...c.why, 'second tier: no voice whose owner names the region was left'] }));
  return { group, bands, ranked: [...strict, ...second] };
}

// --------------------------------------------------------------- the checks
export async function speakWith(voiceId, text) {
  const r = await fetch(`${API}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': config.elevenKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, model_id: process.env.ELEVENLABS_TTS_MODEL || 'eleven_v3', voice_settings: { stability: 0.5 } }),
  });
  if (!r.ok) throw new Error(`ElevenLabs speech ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return Buffer.from(await r.arrayBuffer());
}

// Median speaking pitch in Hz (0 if none found). Adult men speak at roughly 85-165 Hz,
// adult women at roughly 165-255 Hz.
export async function medianPitch(mp3) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pitch-'));
  try {
    const inp = path.join(dir, 'in.mp3'); const raw = path.join(dir, 'out.raw');
    await fs.promises.writeFile(inp, mp3);
    await run('ffmpeg', ['-y', '-v', 'error', '-i', inp, '-ac', '1', '-ar', '16000', '-f', 's16le', raw]);
    const b = await fs.promises.readFile(raw);
    const x = new Float32Array(b.length / 2);
    let peak = 1e-9;
    for (let i = 0; i < x.length; i++) { x[i] = b.readInt16LE(i * 2) / 32768; peak = Math.max(peak, Math.abs(x[i])); }
    const sr = 16000, fr = 640, hop = 320, lo = Math.floor(sr / 400), hi = Math.floor(sr / 70), out = [];
    for (let i = 0; i + fr < x.length; i += hop) {
      let e = 0; for (let k = 0; k < fr; k++) e += x[i + k] * x[i + k];
      if (Math.sqrt(e / fr) < 0.05 * peak) continue;
      let best = 0, bk = 0;
      for (let k = lo; k <= hi; k++) { let s = 0; for (let n = 0; n < fr - k; n++) s += x[i + n] * x[i + n + k]; if (s > best) { best = s; bk = k; } }
      if (bk && best > 0.4 * e) out.push(sr / bk);
    }
    out.sort((a, b) => a - b);
    return out.length ? out[Math.floor(out.length / 2)] : 0;
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
// Only clear mismatches fail: low, smoky older women speak at 130 Hz and more (Empress: 132 Hz), while
// the man's voice cast for Mercy Otis Warren measured 109 Hz.
export const pitchFits = (hz, sex) => !hz || !sex ? true : sex === 'female' ? hz >= 115 : hz <= 190;

// --------------------------------------------------------------- casting
// Returns { providerVoiceId, sample, sampleExt, library } for the first voice that passes, or
// throws with every reason when none does (the caller then designs a voice instead).
export async function castFromLibrary({ name, sex, age, accentText, intended, line, exclude = new Set(), log = async () => {}, tries = 4 }) {
  if (!config.elevenKey) throw Object.assign(new Error('No ElevenLabs key, so the voice library cannot be searched'), { permanent: true });
  const { group, ranked, note } = await candidates({ sex, age, accentText, exclude });
  if (!ranked.length) throw Object.assign(new Error(`No library voice fits ${name}${note ? ` (${note})` : ''}: sex ${sex || 'any'}, age ${age ?? 'any'}, accent ${group.labels.join(' / ')}`), { noFit: true });
  const { canListen, judgeVoice } = await import('./listen.js');
  const reasons = [];
  for (const c of ranked.slice(0, tries)) {
    const v = c.v;
    let audio;
    try { audio = await speakWith(v.voice_id, line); } catch (e) { reasons.push(`${v.name}: ${e.message.slice(0, 120)}`); continue; }
    const hz = await medianPitch(audio).catch(() => 0);
    if (!pitchFits(hz, sex)) { reasons.push(`${v.name}: pitch ${Math.round(hz)} Hz does not fit a ${sex} voice`); continue; }
    let heard = null;
    if (canListen()) {
      heard = await judgeVoice({ audio, intended }).catch((e) => ({ error: e.message }));
      if (heard && !heard.error && !heard.matches) { reasons.push(`${v.name}: ${[...(heard.problems || [])].join('; ') || 'the listener says it does not fit'}`); continue; }
    }
    await log(`${name}: cast "${v.name}" from the ElevenLabs voice library (${v.gender}, ${v.age.replace('_', ' ')}, ${v.accent}; pitch ${Math.round(hz)} Hz${heard && !heard.error ? `; heard as ${heard.perceived_sex}, about ${heard.perceived_age_years}, ${heard.accent_region_heard}` : canListen() ? '' : '; not listened to: no Gemini key or credit'}). ${c.why.join('; ')}`);
    return {
      providerVoiceId: v.voice_id, sample: audio, sampleExt: 'mp3',
      library: { name: v.name, public_owner_id: v.public_owner_id, accent: v.accent, age: v.age, gender: v.gender, notice_period_days: v.notice_period ?? null, description: v.description, pitch_hz: Math.round(hz), heard: heard && !heard.error ? heard : null, score: c.s, why: c.why },
    };
  }
  throw Object.assign(new Error(`No library voice for ${name} passed the checks: ${reasons.join(' | ')}`), { noFit: true });
}
