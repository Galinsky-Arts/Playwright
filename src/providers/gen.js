// One façade over every outside service, with synthetic stand-ins when
// FAKE_PROVIDERS=1 so the whole pipeline can run in tests without keys.
import { config } from '../config.js';
import * as llm from './anthropic.js';
import * as chatgpt from './chatgpt.js';
import * as voices from './voices.js';
import * as scape from './soundscape.js';
import { run } from '../audio.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { record, guard, PRICES } from '../costs.js';
import { isFree, isQuotaError } from './freevoices.js';

const fake = () => config.fakeProviders;

// A production (or the Method Archive) set to use ChatGPT hands its language-model work to
// ChatGPT through the MCP endpoint and waits for it; see ./chatgpt.js. Everything else goes
// to Anthropic.
export { passWaiting } from './chatgpt.js';
export async function structured(opts) {
  if (!fake() || process.env.FAKE_CHATGPT === '1') { const r = await chatgpt.viaChatGPT('structured', opts); if (r) return r.value; }
  if (fake()) { if (!opts.fake) throw new Error('no fake for this call'); return opts.fake(); }
  return llm.structured(opts);
}
export async function research(opts) {
  if (!fake() || process.env.FAKE_CHATGPT === '1') { const r = await chatgpt.viaChatGPT('research', opts); if (r) return r.value; }
  if (fake()) return { text: `Research notes (test mode) for: ${opts.prompt.slice(0, 200)}`, sources: [] };
  return llm.research(opts);
}

async function fakeAudio(seconds, freq) {
  const f = path.join(os.tmpdir(), `fake-${process.pid}-${Math.random().toString(36).slice(2)}.mp3`);
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, '-af', 'volume=0.25', '-ar', '44100', '-ac', '1', f]);
  const b = await fs.promises.readFile(f); fs.promises.unlink(f).catch(() => {});
  return { buffer: b, ext: 'mp3' };
}

// Estimated price of each kind of call, used for the budget check and the cost log.
const designPrice = (p) => ({ fish: PRICES.fish.voiceDesign, fal_elevenlabs: PRICES.fal.voiceDesign, minimax: PRICES.minimax.voiceDesign, elevenlabs: PRICES.elevenlabs.voiceDesign }[p] || 0);
function speechPrice(provider, text, model) {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (provider === 'fish') return { usd: (bytes / 1e6) * (PRICES.fish.perMillionBytes[model] ?? PRICES.fish.perMillionBytes.default), units: bytes, unit: 'bytes' };
  const per1k = { fal_elevenlabs: PRICES.fal.tts, minimax: PRICES.minimax.ttsPer1kChars, elevenlabs: PRICES.elevenlabs.ttsPer1kChars }[provider] || 0;
  return { usd: (text.length / 1000) * per1k, units: text.length, unit: 'characters' };
}
const soundPrice = (provider, seconds, kind) => {
  if (provider === 'commons') return 0;
  if (provider === 'stability_audio') return PRICES.stability.perGeneration;
  if (provider === 'google_lyria') return PRICES.google.lyriaPerGeneration;
  if (provider === 'elevenlabs_sfx') return (seconds || 4) * PRICES.elevenlabs.sfxPerSecond;
  if (provider === 'mureka_music') return PRICES.mureka.perInstrumental;
  if (provider === 'mozart_music') return PRICES.mozart.perCall;
  if (provider === 'minimax_music') return PRICES.minimax.musicPerRequest;
  return (seconds || 10) * (kind === 'music' ? PRICES.fal.musicPerSecond : PRICES.fal.sfxPerSecond);
};
const providerName = (p) => (p.startsWith('fal') ? 'fal' : p.startsWith('minimax') ? 'minimax' : p.startsWith('stability') ? 'stability' : p.startsWith('mureka') ? 'mureka' : p.startsWith('elevenlabs') ? 'elevenlabs' : p.startsWith('google') ? 'google' : p);

export async function designVoice(provider, args) {
  if (provider === 'fish_app') return voices.design(provider, args);
  // GPU voices: Chatterbox and Dia speak in the voice of a reference recording, designed once
  // here with a design provider (paid once per voice; every line after is free). Orpheus has
  // built-in voices only.
  const gpu = await import('../gpuvoices.js');
  if (gpu.isGpu(provider)) {
    if (provider === 'blended') {
      // When no blend can be made for this character (too few fitting voices left, or no blend
      // gets every source to 50% or below), the production's fallback engine designs the voice
      // instead (settings.blendFallback: 'fish' (Fish Audio Drama 3, the default), 'chatterbox',
      // 'dia' or 'orpheus'). Casting never stops for it.
      try { return await blendedVoice(gpu, args); } catch (e) {
        chatgpt.passWaiting(e);
        const { current } = await import('../costs.js');
        const { one, log } = await import('../db.js');
        const pid = current().projectId;
        const set = pid ? (await one(`SELECT settings->>'blendFallback' AS fb FROM projects WHERE id=$1`, [pid]))?.fb : null;
        const fb = [set, process.env.BLEND_FALLBACK_PROVIDER, 'fish', 'chatterbox', 'minimax'].filter(Boolean).find((p) => p !== 'blended' && voices.available(p));
        if (!fb) throw e;
        if (pid) await log(pid, `${String(args.name || 'A character').split(' (')[0]}: no blended voice (${e.message.slice(0, 220)}). Voiced with ${voices.VOICE_PROVIDERS[fb]?.label || fb} instead.`, 'warn');
        const d = await designVoice(fb, args);
        return { ...d, provider: fb, fellBackFrom: 'blended', fallbackReason: e.message.slice(0, 500) };
      }
    }
    if (provider === 'orpheus') {
      // Eight built-in voices: each character gets the one of its sex least used in this production.
      const { current } = await import('../costs.js');
      const { many } = await import('../db.js');
      const pid = current().projectId;
      const used = pid ? (await many(`SELECT v.provider_voice_id FROM project_cast pc JOIN characters c ON c.id=pc.character_id JOIN voices v ON v.id=c.voice_id
                                      WHERE pc.project_id=$1 AND v.provider='orpheus'`, [pid])).map((r) => gpu.voiceSpec({ provider_voice_id: r.provider_voice_id }).name) : [];
      return { providerVoiceId: gpu.makeSpec({ name: gpu.orpheusVoice(args.description, used) }), sample: null, sampleExt: 'wav', stock: true };
    }
    const refProvider = gpu.referenceProvider(voices.available);
    if (!refProvider) throw Object.assign(new Error(`${provider} needs a reference voice, and no design provider (ElevenLabs, MiniMax, fal.ai or Fish Audio) has a key`), { permanent: true });
    const d = await designVoice(refProvider, args);
    if (!d.sample) throw new Error(`${refProvider} returned no sample to use as the reference voice`);
    const { save } = await import('../storage.js');
    const ref = await save('voices', d.sampleExt || 'mp3', d.sample);
    // The words of the sample are known for MiniMax (its preview text) and Fish (the reading); Dia needs them, the worker transcribes otherwise.
    const text = refProvider === 'minimax' ? String(args.previewText || '').slice(0, 200) : refProvider === 'fish' ? args.previewText : '';
    return { providerVoiceId: gpu.makeSpec({ ref, ...(text ? { text } : {}), from: refProvider }), sample: d.sample, sampleExt: d.sampleExt || 'mp3' };
  }
  if (fake()) { const a = await fakeAudio(2, 300); return { providerVoiceId: `fake-${Date.now()}`, sample: a.buffer, sampleExt: 'mp3' }; }
  const usd = designPrice(provider);
  await guard(usd);
  const r = await voices.design(provider, args);
  await record({ provider: providerName(provider), operation: 'voice_design', units: 1, unit: 'requests', usd, detail: { name: args.name } });
  if (r.sampleCost) await record({ provider: providerName(provider), operation: 'speech', ...r.sampleCost });
  return r;
}
export async function speak(voice, line) {
  // GPU voices always go to your worker, test mode included (the worker is local and free).
  if (fake() && !voices.VOICE_PROVIDERS[voice.provider]?.gpu) return fakeAudio(Math.min(8, 0.6 + line.text.split(/\s+/).length * 0.33), 180 + (Number(voice.id || 1) * 37) % 300);
  // Free providers: no money, but every character counts against the free allowance.
  if (isFree(voice.provider)) {
    const tier = await import('../freetier.js');
    try {
      const r = await voices.speak(voice, line);
      await tier.recordUse(voice.provider, r.chars, 'speech', { voice: voice.name });
      return r;
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      await tier.markExhausted(voice.provider, e.message);
      throw Object.assign(new Error(`The free allowance for ${voice.provider} is used up (${e.message.slice(0, 160)}). Run the Perform step again: characters on it are recast with another free provider.`), { permanent: true });
    }
  }
  const sentText = voices.textSentTo(voice, line);
  const price = speechPrice(voice.provider, sentText, voices.speechModel(voice.provider));
  await guard(price.usd);
  const r = await voices.speak(voice, line);
  await record({ provider: providerName(voice.provider), operation: 'speech', ...price, detail: { model: r.model || voices.speechModel(voice.provider), voice: voice.name } });
  return r;
}
export async function convertSpeech(voice, guide) {
  if (fake()) return fakeAudio(2, 220);
  const usd = (guide.length / 16000 / 60) * (PRICES.elevenlabs.ttsPer1kChars || 0) * 1; // about one minute = 1k characters
  await guard(usd);
  const r = await voices.convertSpeech(voice, guide);
  await record({ provider: 'elevenlabs', operation: 'speech_to_speech', units: 1, unit: 'requests', usd, estimated: true, detail: { voice: voice.name } });
  return r;
}
// Sound generators refuse prompts that read as violent ("the slaughter of the
// citizens"). When that happens the platform keeps trying new wordings until one
// is accepted: each new variation is written knowing every wording already
// refused, and gets plainer as the refusals go on (refused requests are not
// charged; each rewrite costs a fraction of a cent). As a last resort it falls
// back to a bare list of the sound sources, which the filter has no reason to refuse.
// A safety cap (SOUND_REWRITE_MAX, default 12) stops a runaway loop.
const SAFE_SCHEMA = { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] };
const STRATEGIES = [
  'Describe the same sound in neutral acoustic terms: sources, textures, rhythm, distance, room. Drop words about violence, injury, death or victims.',
  'Describe only the physical sound sources and how they sound (materials striking, voices as a crowd, footsteps, fire crackle), with no story or intent at all.',
  'Use a completely different, everyday framing for the same audio (e.g. a blacksmith, a busy market, a theatre rehearsal, a festival crowd) that would produce a very similar sound.',
  'Write a short, plain list of sound sources and textures only, as a sound library tag line. No people doing anything to other people.',
];
async function withSafePrompt(args, kind, call) {
  const max = Number(process.env.SOUND_REWRITE_MAX || 12);
  const refused = [];
  let a = args;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await call(a);
      if (a !== args) Object.assign(r, { rewrittenPrompt: a.prompt, rewriteAttempts: attempt });
      return r;
    } catch (e) {
      if (!e.moderated || attempt >= max) throw e;
      refused.push(a.prompt);
      const strategy = STRATEGIES[Math.min(Math.floor(attempt / 2), STRATEGIES.length - 1)];
      let prompt;
      try {
        ({ prompt } = await structured({
          system: 'You write prompts for an AI sound generator whose content filter refused earlier wordings. Your job is to get the same audible result accepted. Every new wording must be clearly different from all the refused ones.',
          prompt: `What the ${kind === 'music' ? 'music' : 'sound effect'} should sound like (the original request):\n<original>${args.prompt}</original>\n\n` +
            `Wordings already refused by the filter (${refused.length}):\n${refused.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n` +
            `Approach for this attempt: ${strategy}\nKeep it under 300 characters.`,
          schema: SAFE_SCHEMA, operation: 'sound_prompt_rewrite',
        }));
      } catch (err) {
        console.error('sound prompt rewrite failed:', err.message);
      }
      // Last resort, or if the rewriter itself failed: only the plain nouns of the sound.
      if (!prompt || attempt >= max - 2 || refused.includes(prompt)) {
        prompt = kind === 'music' ? 'Orchestral instrumental, dramatic, strings and brass, theatrical' :
          `Ambient sound: ${String(args.prompt).toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => /^(metal|iron|steel|stone|marble|wood|wooden|fire|crackl\w*|wind|rain|thunder|crowd|footsteps|horses?|hooves|bells?|drums?|trumpets?|horns?|chains?|doors?|gates?|carts?|wheels?|water|waves|birds|shouts?|voices|clang\w*|clash\w*|ring\w*|rumbl\w*|crash\w*)$/.test(w)).slice(0, 8).join(', ') || 'distant city crowd and wind'}`;
      }
      console.log(`sound prompt refused by the content filter (attempt ${attempt + 1}); trying: ${prompt.slice(0, 160)}`);
      a = { ...a, prompt };
    }
  }
}

export async function music(provider, args) {
  if (scape.MUSIC_PROVIDERS[provider]?.awaiting) return scape.music(provider, args);
  if (fake()) return fakeAudio(Math.min(args.seconds || 20, 60), 110);
  const usd = soundPrice(provider, args.seconds, 'music');
  await guard(usd);
  const r = await withSafePrompt(args, 'music', (a) => scape.music(provider, a));
  await record({ provider: providerName(provider), operation: 'music', units: args.seconds || 0, unit: 'seconds', usd, estimated: provider !== 'commons', detail: r.credit ? { credit: r.credit } : {} });
  return r;
}
export async function sfx(provider, args) {
  if (fake()) return fakeAudio(Math.min(args.seconds || 3, 10), 800);
  const usd = soundPrice(provider, args.seconds, 'sfx');
  await guard(usd);
  const r = await withSafePrompt(args, 'sfx', (a) => scape.sfx(provider, a));
  await record({ provider: providerName(provider), operation: 'sfx', units: args.seconds || 0, unit: 'seconds', usd, estimated: provider !== 'commons', detail: r.credit ? { credit: r.credit } : {} });
  return r;
}
export const cloneVoice = voices.clone;
export const listStock = (p, q) => (fake() ? [{ id: 'fake-stock', name: 'Test voice', description: 'test' }] : voices.listStock(p, q));
export { withSafePrompt as _withSafePrompt };

// A blended voice for one character: the library voices (with samples) that fit the character
// are chosen, then the GPU worker blends them until none is recognisable above 50%.
async function blendedVoice(gpu, { name, description }) {
  const { many } = await import('../db.js');
  const { current } = await import('../costs.js');
  const pid = current().projectId;
  const pool = await many(`SELECT v.id, v.name, v.provider, v.description, v.gender, v.age, v.sample_path FROM voices v
                           WHERE v.sample_path IS NOT NULL AND v.provider <> 'blended' AND v.description <> ''
                           ORDER BY v.updated_at DESC LIMIT 200`);
  // A source voice belongs to one character only: voices already used as a blend source, or cast
  // directly, for any other character in this production are left out.
  const taken = new Set();
  if (pid) {
    const cast = await many(`SELECT v.id, v.provider, v.provider_voice_id FROM project_cast pc JOIN characters c ON c.id=pc.character_id
                             JOIN voices v ON v.id=c.voice_id WHERE pc.project_id=$1`, [pid]);
    for (const v of cast) {
      taken.add(Number(v.id));
      if (v.provider === 'blended') for (const s of gpu.voiceSpec({ provider_voice_id: v.provider_voice_id }).blend?.sources || []) taken.add(Number(s.voice_id));
    }
  }
  const free = pool.filter((v) => !taken.has(Number(v.id)));
  if (free.length < 2) throw Object.assign(new Error(`Blended voices are mixed from voices in your library, and fewer than two are left for ${name}: every other voice with a sample is already used as a source, or cast, for another character in this production (a source voice is never shared). Add more voices that fit, then recast ${name}.`), { permanent: true });
  const pick = await structured({
    system: 'You choose source voices for blending a new voice for a radio-drama character. A blend sounds like a mixture of its sources, so every source must fit the character: the same sex, a similar age, and the same racial or ethnic identity, community and accent wherever the character\'s description states them. Never include a voice from another country, community or accent to make up the numbers: fewer good sources are better than one wrong one.',
    prompt: `Character's voice description:\n${String(description).slice(0, 2500)}\n\nLibrary voices (index: name | provider | description):\n${free.map((v, i) => `${i}: ${v.name} | ${v.provider} | ${String(v.description).replace(/\s+/g, ' ').slice(0, 400)}`).join('\n')}\n\nList every voice that fits, up to 8, best first (the blend adds them one at a time until none is recognisable above 50%, and uses only as many as it needs), and say in one sentence why each fits. If fewer than two fit, list only those that do.`,
    schema: { type: 'object', properties: { picks: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, why: { type: 'string' } }, required: ['index', 'why'] } } }, required: ['picks'] },
    operation: 'blend_sources', maxTokens: 4000,
    fake: () => ({ picks: free.slice(0, 8).map((v, i) => ({ index: i, why: 'test' })) }),
  });
  const chosen = [...new Map((pick.picks || []).filter((p) => free[p.index]).map((p) => [p.index, { ...free[p.index], why: p.why }])).values()].slice(0, 8);
  if (chosen.length < 2) throw Object.assign(new Error(`Not enough voices in the library fit ${name} to blend (found ${chosen.length}). Add or design voices that fit this character first, then recast it.`), { permanent: true });
  // Each character starts from a different source and seed, and must not sound like any other
  // blended voice already cast in this production.
  const h = [...String(name)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const ordered = chosen.map((_, i) => chosen[(i + h) % chosen.length]);
  const others = pid ? await many(`SELECT v.name, v.provider_voice_id FROM project_cast pc JOIN characters c ON c.id=pc.character_id JOIN voices v ON v.id=c.voice_id
                                   WHERE pc.project_id=$1 AND v.provider='blended'`, [pid]) : [];
  const avoid = others.map((o) => ({ name: o.name, ref: gpu.voiceSpec({ provider_voice_id: o.provider_voice_id }).ref })).filter((a) => a.ref);
  const b = await gpu.blendVoice({ sources: ordered.map((v) => ({ ref: v.sample_path, voice_id: v.id, name: v.name })), avoid, seed: h % 100000 });
  const { ensureLocal } = await import('../storage.js');
  const sample = await fs.promises.readFile(await ensureLocal(b.ref));
  // A blend must be at most 50% recognisable as every voice it was made from (and as every other
  // character's voice): one that is not is never used.
  if (!b.result?.reached) throw Object.assign(new Error(`${name}'s blend did not get every source voice to 50% recognition or below: the best was ${Math.round((b.result?.worst_recognition || 1) * 100)}% after blending ${b.result?.sources_used || chosen.length} of the ${chosen.length} library voices that fit and are free. Add more voices that fit ${name} (a voice is never shared between characters), then recast.`), { permanent: true });
  // Only the voices the blend actually used are this character's sources; the rest stay free for others.
  const used = ordered.slice(0, b.result.sources_used || ordered.length);
  return { providerVoiceId: gpu.makeSpec({ ref: b.ref, blend: { sources: used.map((v) => ({ voice_id: v.id, name: v.name, why: v.why })), candidates: ordered.length, avoided: avoid.map((a) => a.name), rounds: b.result?.rounds || [], best_round: b.result?.best_round, worst_recognition: b.result?.worst_recognition, reached: b.result?.reached, job: b.jobId } }),
    sample, sampleExt: (b.ref.split('.').pop() || 'wav'), blendedFrom: used.map((v) => v.name) };
}
