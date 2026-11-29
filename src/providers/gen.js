// One façade over every outside service, with synthetic stand-ins when
// FAKE_PROVIDERS=1 so the whole pipeline can run in tests without keys.
import { config } from '../config.js';
import * as llm from './anthropic.js';
import * as voices from './voices.js';
import * as scape from './soundscape.js';
import { run } from '../audio.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { record, guard, PRICES } from '../costs.js';

const fake = () => config.fakeProviders;

export async function structured(opts) {
  if (fake()) { if (!opts.fake) throw new Error('no fake for this call'); return opts.fake(); }
  return llm.structured(opts);
}
export async function research(opts) {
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
  if (provider === 'mureka_music') return PRICES.mureka.perInstrumental;
  if (provider === 'minimax_music') return PRICES.minimax.musicPerRequest;
  return (seconds || 10) * (kind === 'music' ? PRICES.fal.musicPerSecond : PRICES.fal.sfxPerSecond);
};
const providerName = (p) => (p.startsWith('fal') ? 'fal' : p.startsWith('minimax') ? 'minimax' : p.startsWith('stability') ? 'stability' : p.startsWith('mureka') ? 'mureka' : p);

export async function designVoice(provider, args) {
  if (provider === 'fish_app') return voices.design(provider, args);
  if (fake()) { const a = await fakeAudio(2, 300); return { providerVoiceId: `fake-${Date.now()}`, sample: a.buffer, sampleExt: 'mp3' }; }
  const usd = designPrice(provider);
  await guard(usd);
  const r = await voices.design(provider, args);
  await record({ provider: providerName(provider), operation: 'voice_design', units: 1, unit: 'requests', usd, detail: { name: args.name } });
  if (r.sampleCost) await record({ provider: providerName(provider), operation: 'speech', ...r.sampleCost });
  return r;
}
export async function speak(voice, line) {
  if (fake()) return fakeAudio(Math.min(8, 0.6 + line.text.split(/\s+/).length * 0.33), 180 + (Number(voice.id || 1) * 37) % 300);
  const sentText = voices.textSentTo(voice, line);
  const price = speechPrice(voice.provider, sentText, voices.speechModel(voice.provider));
  await guard(price.usd);
  const r = await voices.speak(voice, line);
  await record({ provider: providerName(voice.provider), operation: 'speech', ...price, detail: { model: r.model || voices.speechModel(voice.provider), voice: voice.name } });
  return r;
}
// Sound generators refuse prompts that read as violent ("the slaughter of the
// citizens"). When that happens the prompt is rewritten in purely acoustic terms
// (what is heard, not what is happening) and tried again, up to twice.
const SAFE_SCHEMA = { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] };
async function withSafePrompt(args, kind, call) {
  let a = args;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await call(a);
      if (a !== args) r.rewrittenPrompt = a.prompt;
      return r;
    } catch (e) {
      if (!e.moderated || attempt >= 2) throw e;
      const { prompt } = await structured({
        system: 'You rewrite prompts for an AI sound generator that refused them under its content policy. Describe only the sound itself in neutral acoustic terms: sources, textures, rhythm, distance, room. No violence, injury, death, weapons used on people, or named victims. Keep it about the same length and keep everything audible that is safe to keep.',
        prompt: `The ${kind === 'music' ? 'music' : 'sound effect'} prompt that was refused${attempt ? ' (already rewritten once, and refused again: be blander)' : ''}:\n<prompt>${a.prompt}</prompt>`,
        schema: SAFE_SCHEMA, operation: 'sound_prompt_rewrite',
      });
      console.log(`sound prompt refused by the content filter; retrying as: ${prompt.slice(0, 160)}`);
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
