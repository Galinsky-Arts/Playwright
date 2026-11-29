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
  if (config.fakeProviders) return true;
  return p.startsWith('fal_') ? !!config.falKey : p === 'minimax_music' ? !!config.minimaxKey : false;
}

// Returns { buffer, ext }
export async function music(provider, { prompt, seconds }) {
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

export async function sfx(provider, { prompt, seconds }) {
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
