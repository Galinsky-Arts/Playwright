// Acoustic spaces. Everything is recorded dry; in the mix, every voice in a scene
// is placed in that scene's space with the same reverb (and echo, where the space
// has one), so the cast sounds like it is in one room.
//
// Reverb is convolution with a synthetic impulse response (decaying, filtered
// noise) generated once per space with ffmpeg.
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../audio.js';
import { config } from '../config.js';

// decay: reverb tail (s); wet: reverb level vs dry (0..1); predelay (ms);
// lp: tail low-pass (Hz, darker = softer surfaces); echo: discrete reflections
// (ffmpeg aecho: in_gain:out_gain:delays:decays); eq: extra tone for unreal spaces.
export const SPACES = {
  dry: { label: 'Dry (no room)', decay: 0, wet: 0 },
  intimate: { label: 'Intimate / close', decay: 0.35, wet: 0.08, predelay: 2, lp: 7000 },
  small_room: { label: 'Small room', decay: 0.5, wet: 0.14, predelay: 4, lp: 6500 },
  parlour: { label: 'Parlour (furnished room)', decay: 0.7, wet: 0.16, predelay: 6, lp: 5500 },
  tavern: { label: 'Tavern (wood, crowded)', decay: 0.9, wet: 0.18, predelay: 8, lp: 5000 },
  hall: { label: 'Large hall / council chamber', decay: 1.8, wet: 0.24, predelay: 18, lp: 6000 },
  church: { label: 'Church', decay: 3.2, wet: 0.3, predelay: 30, lp: 5000 },
  chamber_stone: { label: 'Stone chamber', decay: 1.4, wet: 0.26, predelay: 10, lp: 7500, echo: '0.8:0.7:45|90:0.25|0.15' },
  cellar: { label: 'Cellar', decay: 0.8, wet: 0.22, predelay: 5, lp: 3500, echo: '0.8:0.8:30:0.2' },
  outdoors: { label: 'Outdoors (open air)', decay: 0.25, wet: 0.05, predelay: 0, lp: 6000 },
  street: { label: 'Town street', decay: 0.6, wet: 0.1, predelay: 12, lp: 5000, echo: '0.8:0.85:120:0.12' },
  forest: { label: 'Forest', decay: 0.5, wet: 0.08, predelay: 6, lp: 4500 },
  battlefield: { label: 'Open field / battlefield', decay: 0.3, wet: 0.05, predelay: 0, lp: 5000, echo: '0.8:0.85:350:0.1' },
  ship_deck: { label: 'Ship deck', decay: 0.4, wet: 0.07, predelay: 4, lp: 5000 },
  cave: { label: 'Cave', decay: 2.6, wet: 0.32, predelay: 20, lp: 4000, echo: '0.8:0.75:180|360:0.3|0.18' },
  heavens: { label: 'From the heavens (god)', decay: 4.5, wet: 0.4, predelay: 60, lp: 9000, echo: '0.8:0.7:250|500:0.3|0.2', eq: 'equalizer=f=4000:t=q:w=1:g=3' },
  underworld: { label: 'From below (demon)', decay: 3.5, wet: 0.38, predelay: 40, lp: 2500, echo: '0.8:0.75:300|600:0.35|0.2', eq: 'equalizer=f=120:t=q:w=1:g=5,lowpass=f=5000' },
};
export const DEFAULT_SPACE = 'small_room';
export const spaceOf = (key) => SPACES[key] || SPACES[DEFAULT_SPACE];

// Generate (once) the stereo impulse response for a space.
const irDir = () => path.join(config.dataDir, 'ir');
export async function impulseFor(key) {
  const sp = spaceOf(key);
  if (!sp.decay) return null;
  fs.mkdirSync(irDir(), { recursive: true });
  const f = path.join(irDir(), `${key}-v2.wav`);
  if (fs.existsSync(f)) return f;
  const d = sp.decay.toFixed(2), pre = ((sp.predelay || 0) / 1000).toFixed(3);
  // Each channel is rendered to its own file, then the two are joined; older ffmpeg
  // builds cannot negotiate formats when generators feed amerge inside one graph.
  const chan = async (seed, out) => run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `anoisesrc=d=${d}:c=pink:seed=${seed}:a=0.9:r=44100`,
    '-af', `aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono,lowpass=f=${sp.lp || 6000},afade=t=out:st=0:d=${d}:curve=exp,adelay=${Math.round(sp.predelay || 0)},atrim=duration=${(Number(d) + Number(pre)).toFixed(3)}`,
    '-c:a', 'pcm_s16le', out]);
  await chan(11, `${f}.l.wav`); await chan(29, `${f}.r.wav`);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', `${f}.l.wav`, '-i', `${f}.r.wav`, '-filter_complex', '[0:a][1:a]amerge=inputs=2,aformat=sample_fmts=s16:channel_layouts=stereo[ir]',
    '-map', '[ir]', '-ar', '44100', '-c:a', 'pcm_s16le', `${f}.tmp.wav`]);
  fs.rmSync(`${f}.l.wav`, { force: true }); fs.rmSync(`${f}.r.wav`, { force: true });
  fs.renameSync(`${f}.tmp.wav`, f);
  return f;
}

// ffmpeg filtergraph (input [0] = dry clip, [1] = impulse) placing a clip in a space.
// wetScale lets sound effects sit a little drier than voices in the same room.
export function roomGraph(key, { wetScale = 1 } = {}) {
  const sp = spaceOf(key);
  const pre = 'aformat=sample_rates=44100:channel_layouts=stereo';
  const eq = sp.eq ? `,${sp.eq}` : '';
  const echo = sp.echo ? `,aecho=${sp.echo}` : '';
  if (!sp.decay) return { graph: `[0:a]${pre}${eq}${echo}[out]`, needsIR: false };
  const wet = (sp.wet * wetScale).toFixed(3);
  return {
    needsIR: true,
    graph: `[0:a]${pre}${eq},apad=pad_dur=${(sp.decay + 0.2).toFixed(2)},asplit=2[dry][x];` +
      `[x][1:a]afir=dry=1:wet=1[w];[dry][w]amix=inputs=2:weights='1 ${wet}':normalize=0${echo}[out]`,
  };
}
