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

export async function designVoice(provider, args) {
  if (provider === 'fish_app') return voices.design(provider, args);
  if (fake()) { const a = await fakeAudio(2, 300); return { providerVoiceId: `fake-${Date.now()}`, sample: a.buffer, sampleExt: 'mp3' }; }
  return voices.design(provider, args);
}
export async function speak(voice, line) {
  if (fake()) return fakeAudio(Math.min(8, 0.6 + line.text.split(/\s+/).length * 0.33), 180 + (Number(voice.id || 1) * 37) % 300);
  return voices.speak(voice, line);
}
export async function music(provider, args) {
  if (scape.MUSIC_PROVIDERS[provider]?.awaiting) return scape.music(provider, args);
  if (fake()) return fakeAudio(Math.min(args.seconds || 20, 60), 110);
  return scape.music(provider, args);
}
export async function sfx(provider, args) {
  if (fake()) return fakeAudio(Math.min(args.seconds || 3, 10), 800);
  return scape.sfx(provider, args);
}
export const cloneVoice = voices.clone;
export const listStock = (p, q) => (fake() ? [{ id: 'fake-stock', name: 'Test voice', description: 'test' }] : voices.listStock(p, q));
