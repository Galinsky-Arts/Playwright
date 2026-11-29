// Renders the timeline to a finished, mastered MP3 with ffmpeg.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, one, many } from '../db.js';
import { spawn } from 'node:child_process';
import { run, probeMs } from '../audio.js';
import { config } from '../config.js';
import { roomGraph, impulseFor, DEFAULT_SPACE } from './spaces.js';
import { ensureLocal, newPath, abs, persist } from '../storage.js';

const BATCH = 40;

const DEFAULT_GAIN = (c) => {
  if (c.track === 'voice') return 0;
  if (c.track === 'sfx') return c.kind === 'ambience' ? -17 : -4;
  const role = c.params?.role;
  return role === 'bed' ? -13 : role === 'sting' ? -3 : role === 'transition' ? -2 : 0;
};
const DEFAULT_FADES = (c) => {
  if (c.track === 'music') return c.params?.role === 'bed' ? [1500, 2500] : c.params?.role === 'theme' ? [300, 2500] : [100, 800];
  if (c.kind === 'ambience') return [1200, 1500];
  return [0, 0];
};

// items: [{ file, start, gain, fadeIn, fadeOut, loopTo }]; writes `out` (flac).
async function renderLayer(items, out, tmp, onBatch) {
  if (!items.length) return false;
  items.sort((a, b) => a.start - b.start);
  if (items.length > BATCH) {
    const groups = [];
    for (let i = 0; i < items.length; i += BATCH) groups.push(items.slice(i, i + BATCH));
    const merged = [];
    for (const [gi, g] of groups.entries()) {
      const off = g[0].start;
      const f = path.join(tmp, `g${Date.now()}-${gi}-${Math.random().toString(36).slice(2, 6)}.flac`);
      await renderLayer(g.map((x) => ({ ...x, start: x.start - off })), f, tmp);
      merged.push({ file: f, start: off, gain: 0, fadeIn: 0, fadeOut: 0 });
      onBatch?.((gi + 1) / groups.length);
    }
    return renderLayer(merged, out, tmp);
  }
  const args = ['-y', '-v', 'error'];
  const filters = [];
  items.forEach((it, i) => {
    if (it.loop) args.push('-stream_loop', '-1');
    args.push('-i', it.file);
    const f = [`aformat=sample_rates=44100:channel_layouts=stereo`];
    let len = it.dur;
    if (it.trimTo) { f.push(`atrim=duration=${(it.trimTo / 1000).toFixed(3)}`); len = it.loop ? it.trimTo : Math.min(it.trimTo, it.dur || it.trimTo); }
    if (it.gain) f.push(`volume=${it.gain}dB`);
    if (it.fadeIn) f.push(`afade=t=in:d=${(it.fadeIn / 1000).toFixed(3)}`);
    if (it.fadeOut && len) f.push(`afade=t=out:st=${Math.max(0, (len - it.fadeOut) / 1000).toFixed(3)}:d=${(it.fadeOut / 1000).toFixed(3)}`);
    if (it.start > 0) f.push(`adelay=delays=${Math.round(it.start)}:all=1`);
    filters.push(`[${i}:a]${f.join(',')}[a${i}]`);
  });
  filters.push(`${items.map((_, i) => `[a${i}]`).join('')}amix=inputs=${items.length}:duration=longest:dropout_transition=0:normalize=0[out]`);
  await run('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's32', out]);
  return true;
}

// ---------------------------------------------------------------------------
// Per-clip processing, before anything is summed:
//  1. leveling ("clip mastering"): low-cut, gentle compression and loudness
//     normalisation, so every line sits at the same level whatever the provider
//     or the actor's dynamics;
//  2. micro crossfades at both ends, so clip edges never click;
//  3. the scene's acoustic space (shared reverb + echo), so the cast is in one room.
// Results are cached on local disk per clip, take and space.
const CLIP_FX_VERSION = 'v1';
const MICRO_FADE_IN = 0.012, MICRO_FADE_OUT = 0.03;

async function processClip(c, file, tmpDir) {
  const voice = c.track === 'voice';
  const space = c.params?.space_override || c.params?.space || (voice ? DEFAULT_SPACE : 'dry');
  const inRoom = voice || (c.track === 'sfx' && c.kind !== 'ambience');
  const key = `${c.id}-${path.basename(c.audio_path, path.extname(c.audio_path))}-${inRoom ? space : 'none'}-${CLIP_FX_VERSION}`;
  const out = path.join(config.dataDir, 'fx', `${key}.flac`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const dur = (c.duration_ms || 1000) / 1000;
  const fades = `afade=t=in:d=${MICRO_FADE_IN},afade=t=out:st=${Math.max(0, dur - MICRO_FADE_OUT).toFixed(3)}:d=${MICRO_FADE_OUT}`;
  const level = voice
    ? 'highpass=f=70,acompressor=threshold=-22dB:ratio=2.5:attack=8:release=150:makeup=2,loudnorm=I=-20:TP=-3:LRA=11,aresample=44100,'
    : '';
  const pre = `${level}${fades}`;
  const tmp = path.join(tmpDir, `${key}.flac`);
  if (inRoom && space !== 'dry') {
    const g = roomGraph(space, { wetScale: voice ? 1 : 0.6 });
    const ir = g.needsIR ? await impulseFor(space) : null;
    const graph = g.graph.replace('[0:a]', `[0:a]${pre},`);
    await run('ffmpeg', ['-y', '-v', 'error', '-i', file, ...(ir ? ['-i', ir] : []), '-filter_complex', graph, '-map', '[out]', '-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's32', tmp]);
  } else {
    await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-af', `${pre},aformat=sample_rates=44100:channel_layouts=stereo`, '-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's32', tmp]);
  }
  fs.renameSync(tmp, out);
  return out;
}

// Mixing: every clip on the timeline, music ducked under speech. The result is an
// unmastered premix kept on local disk; the Master step turns it into the final file.
export const premixPath = (projectId) => path.join(config.dataDir, 'premix', `project-${projectId}.flac`);

export async function mixProject(projectId, progress = () => {}) {
  const clips = await many(`SELECT * FROM clips WHERE project_id=$1 AND status='ready' AND audio_path IS NOT NULL AND start_ms IS NOT NULL ORDER BY start_ms`, [projectId]);
  if (!clips.some((c) => c.track === 'voice')) throw new Error('There is no recorded speech to mix yet.');
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), `mix-${projectId}-`));
  try {
    const layers = { voice: [], sfx: [], music: [] };
    for (const [i, c] of clips.entries()) {
      if (i % 10 === 0) await progress(0.02 + (i / clips.length) * 0.4, `Leveling clips and placing them in their rooms (${i} of ${clips.length})`);
      const [fi, fo] = DEFAULT_FADES(c);
      const file = await processClip(c, await ensureLocal(c.audio_path), tmp);
      const processedDur = await probeMs(file);
      layers[c.track].push({
        file, start: c.start_ms, dur: processedDur,
        gain: DEFAULT_GAIN(c) + (c.gain_db || 0), fadeIn: c.fade_in_ms || fi, fadeOut: c.fade_out_ms || fo,
        // Beds and ambience are fitted to their scene: trimmed, or looped if too short.
        trimTo: c.params?.loop && c.params?.target_ms ? c.params.target_ms : 0,
        loop: !!(c.params?.loop && c.params?.target_ms > (c.duration_ms || 0) + 500),
      });
    }
    const f = { voice: path.join(tmp, 'voice.flac'), sfx: path.join(tmp, 'sfx.flac'), music: path.join(tmp, 'music.flac') };
    await progress(0.45, 'Rendering the voice track');
    await renderLayer(layers.voice, f.voice, tmp, (x) => progress(0.45 + x * 0.3, 'Rendering the voice track'));
    await progress(0.75, 'Rendering effects');
    const hasSfx = await renderLayer(layers.sfx, f.sfx, tmp);
    await progress(0.82, 'Rendering music');
    const hasMusic = await renderLayer(layers.music, f.music, tmp);
    await progress(0.9, 'Ducking music under speech');

    const inputs = ['-i', f.voice]; let chain;
    if (hasSfx) inputs.push('-i', f.sfx);
    if (hasMusic) inputs.push('-i', f.music);
    const mi = hasSfx ? 2 : 1;
    if (hasMusic) {
      chain = `[0:a]asplit=2[v1][v2];[${mi}:a][v1]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=450:makeup=1[m];` +
        `[v2]${hasSfx ? '[1:a]' : ''}[m]amix=inputs=${hasSfx ? 3 : 2}:duration=longest:normalize=0[mx]`;
    } else if (hasSfx) chain = '[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[mx]';
    else chain = '[0:a]anull[mx]';
    // 6 dB of headroom so summed layers never clip before mastering.
    chain += ';[mx]volume=-6dB[final]';
    const out = premixPath(projectId);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', chain, '-map', '[final]', '-ac', '2', '-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's32', `${out}.tmp.flac`]);
    fs.renameSync(`${out}.tmp.flac`, out);
    return { durationMs: await probeMs(out), path: out };
  } finally {
    fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// Mastering, as for a music release, on the full mix (after music is in):
// clean low end, tame mud, add presence and air, glue compression, a true-peak
// limiter, then two-pass loudness normalisation to -16 LUFS (spoken-word standard).
const MASTER_CHAIN = 'highpass=f=30,equalizer=f=250:t=q:w=1.2:g=-1.5,equalizer=f=3500:t=q:w=1.4:g=1.5,' +
  'equalizer=f=11000:t=h:w=0.7:g=1.5,acompressor=threshold=-20dB:ratio=2:attack=25:release=300:knee=4:makeup=1,' +
  'alimiter=limit=0.9:attack=5:release=60:level=false';

export async function masterProject(projectId, progress = () => {}) {
  let src = premixPath(projectId);
  if (!fs.existsSync(src)) {
    // The server restarted since mixing (free hosting keeps no disk): mix again.
    await progress(0.02, 'Premix not on this server any more; mixing again first');
    await mixProject(projectId, (f, m) => progress(0.02 + f * 0.5, m));
  }
  src = premixPath(projectId);
  await progress(0.55, 'Mastering: measuring loudness');
  const measure = await runStderr(['-hide_banner', '-i', src, '-af', `${MASTER_CHAIN},loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`, '-f', 'null', '-']);
  const m = JSON.parse(measure.slice(measure.lastIndexOf('{'), measure.lastIndexOf('}') + 1));
  await progress(0.75, 'Mastering: EQ, compression, limiting, loudness');
  const out = newPath(`projects/${projectId}/renders`, 'mp3');
  const ln = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  await run('ffmpeg', ['-y', '-v', 'error', '-i', src, '-af', `${MASTER_CHAIN},${ln},aresample=44100`, '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', abs(out)]);
  await progress(0.95, 'Saving');
  await persist(out);
  const durationMs = await probeMs(abs(out));
  const bytes = fs.statSync(abs(out)).size;
  const r = await one('INSERT INTO renders (project_id, path, duration_ms, bytes) VALUES ($1,$2,$3,$4) RETURNING *', [projectId, out, durationMs, bytes]);
  // Keep only the two newest renders in the database (free storage is small).
  const old = await many('SELECT id, path FROM renders WHERE project_id=$1 ORDER BY id DESC OFFSET 2', [projectId]);
  for (const o of old) { await q('DELETE FROM blobs WHERE key=$1', [o.path]); await q('DELETE FROM renders WHERE id=$1', [o.id]); }
  return { ...r, durationMs, bytes, measuredLufs: Number(m.input_i) };
}

function runStderr(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; if (err.length > 400000) err = err.slice(-200000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-800)}`))));
  });
}
