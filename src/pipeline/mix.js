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
import { resolveLanes, laneOf } from './lanes.js';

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

// Free hosting gives the server 2 GB of disk in all, so every intermediate is
// 16-bit FLAC (6 dB of headroom is taken on each clip, before anything is summed,
// so nothing clips), processed clips are deleted as soon as their batch is
// rendered, and there is no separate premix file: the master step sums the
// three layers itself.
const FMT = ['-ar', '44100', '-c:a', 'flac', '-sample_fmt', 's16'];
const HEADROOM_DB = -6;
const rmq = (f) => fs.promises.rm(f, { force: true }).catch(() => {});

// items: [{ file, start, gain, fadeIn, fadeOut, loopTo, temp }]; writes `out` (flac).
// Temporary inputs (temp: true) are deleted once they have been rendered.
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
      merged.push({ file: f, start: off, gain: 0, fadeIn: 0, fadeOut: 0, temp: true });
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
  await run('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', '[out]', ...FMT, out]);
  await Promise.all(items.filter((it) => it.temp).map((it) => rmq(it.file)));
  return true;
}

// ---------------------------------------------------------------------------
// Per-clip processing, before anything is summed:
//  1. leveling ("clip mastering"): low-cut, gentle compression and loudness
//     normalisation, so every line sits at the same level whatever the provider
//     or the actor's dynamics;
//  2. micro crossfades at both ends, so clip edges never click;
//  3. the scene's acoustic space (shared reverb + echo), so the cast is in one room.
// The result is a temporary file, deleted once its batch is rendered.
const MICRO_FADE_IN = 0.012, MICRO_FADE_OUT = 0.03;

// Each clip is panned and leveled by its studio lane (see lanes.js): every character
// stands at its own place left or right of centre, narration in the middle.
const panFilter = (p) => {
  if (!p) return '';
  const l = p <= 0 ? 1 : 1 - p, r = p >= 0 ? 1 : 1 + p;
  return `,pan=stereo|c0=${l.toFixed(3)}*c0|c1=${r.toFixed(3)}*c1`;
};

// Without post-processing a clip goes into the mix exactly as generated: only made
// stereo, placed left or right, and turned down 3 dB so summed clips do not clip.
async function rawClip(c, file, tmpDir, pan) {
  const out = path.join(tmpDir, `c${c.id}-${Math.random().toString(36).slice(2, 8)}.flac`);
  await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-af', `aformat=sample_rates=44100:channel_layouts=stereo${panFilter(pan)},volume=-3dB`, ...FMT, out]);
  return out;
}

async function processClip(c, file, tmpDir, pan = 0) {
  const voice = c.track === 'voice';
  const space = c.params?.space_override || c.params?.space || (voice ? DEFAULT_SPACE : 'dry');
  const inRoom = voice || (c.track === 'sfx' && c.kind !== 'ambience');
  const out = path.join(tmpDir, `c${c.id}-${Math.random().toString(36).slice(2, 8)}.flac`);
  const dur = (c.duration_ms || 1000) / 1000;
  const fades = `afade=t=in:d=${MICRO_FADE_IN},afade=t=out:st=${Math.max(0, dur - MICRO_FADE_OUT).toFixed(3)}:d=${MICRO_FADE_OUT}`;
  const level = voice
    ? 'highpass=f=70,acompressor=threshold=-22dB:ratio=2.5:attack=8:release=150:makeup=2,loudnorm=I=-20:TP=-3:LRA=11,aresample=44100,'
    : '';
  const pre = `${level}${fades}${panFilter(pan).replace(/^,/, ',aformat=channel_layouts=stereo,')}`;
  if (inRoom && space !== 'dry') {
    const g = roomGraph(space, { wetScale: voice ? 1 : 0.6 });
    const ir = g.needsIR ? await impulseFor(space) : null;
    const graph = g.graph.replace('[0:a]', `[0:a]${pre},`).replace('[out]', '[wet]') + `;[wet]volume=${HEADROOM_DB}dB[out]`;
    await run('ffmpeg', ['-y', '-v', 'error', '-i', file, ...(ir ? ['-i', ir] : []), '-filter_complex', graph, '-map', '[out]', ...FMT, out]);
  } else {
    await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-af', `${pre},volume=${HEADROOM_DB}dB,aformat=sample_rates=44100:channel_layouts=stereo`, ...FMT, out]);
  }
  return out;
}

// Mixing: every clip on the timeline rendered into three layers (voice, effects,
// music), kept on local disk. The Master step sums them, ducking the music under
// speech, and masters the result.
const layerDir = (projectId) => path.join(config.dataDir, 'premix', `project-${projectId}`);
const layerFiles = (projectId) => ({ voice: path.join(layerDir(projectId), 'voice.flac'), sfx: path.join(layerDir(projectId), 'sfx.flac'), music: path.join(layerDir(projectId), 'music.flac') });

// One mix or master at a time on this server: two at once would not fit in the
// 2 GB of disk (or the CPU), and each mix clears the previous project's layers.
let queue = Promise.resolve();
let busy = 0;
function exclusive(fn, progress) {
  if (busy++) Promise.resolve(progress?.(0.01, 'Waiting for another production to finish mixing')).catch(() => {});
  const next = queue.then(fn, fn).finally(() => { busy--; });
  queue = next.catch(() => {});
  return next;
}

export const mixProject = (projectId, progress = () => {}) => exclusive(() => mixLayers(projectId, progress), progress);

async function mixLayers(projectId, progress = () => {}) {
  const clips = await many(`SELECT * FROM clips WHERE project_id=$1 AND status='ready' AND audio_path IS NOT NULL AND start_ms IS NOT NULL ORDER BY start_ms`, [projectId]);
  if (!clips.some((c) => c.track === 'voice')) throw new Error('There is no recorded speech to mix yet.');
  // Post-processing (leveling, rooms, fades, ducking, mastering) is off unless the production turns it on.
  const post = (await one('SELECT settings FROM projects WHERE id=$1', [projectId]))?.settings?.postProcessing === true;
  const lanes = new Map((await resolveLanes(projectId)).map((l) => [l.id, l]));
  // Only one project's layers are kept on disk at a time.
  await fs.promises.rm(path.join(config.dataDir, 'premix'), { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(path.join(config.dataDir, 'fx'), { recursive: true, force: true }).catch(() => {});
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), `mix-${projectId}-`));
  const dir = layerDir(projectId);
  fs.mkdirSync(dir, { recursive: true });
  const f = layerFiles(projectId);
  const has = {};
  try {
    const tracks = ['voice', 'sfx', 'music'];
    let done = 0;
    for (const [ti, track] of tracks.entries()) {
      const mine = clips.filter((c) => c.track === track);
      const span = 0.9 / tracks.length;
      // Process and render in slices so only one slice of processed clips is on disk at once.
      const parts = [];
      for (let i = 0; i < mine.length; i += BATCH) {
        const slice = mine.slice(i, i + BATCH);
        const items = [];
        for (const c of slice) {
          if (done % 10 === 0) await progress(0.02 + ti * span + (i / Math.max(1, mine.length)) * span, `${track === 'voice' ? 'Voices' : track === 'sfx' ? 'Effects' : 'Music'}: ${post ? 'leveling clips and placing them in their rooms' : 'placing clips'} (${done} of ${clips.length})`);
          done++;
          const lane = lanes.get(laneOf(c)) || {};
          const pan = Math.max(-1, Math.min(1, Number(lane.pan) || 0));
          const src = await ensureLocal(c.audio_path);
          const file = post ? await processClip(c, src, tmp, pan) : await rawClip(c, src, tmp, pan);
          // Only true ambience is ever looped (crossfaded into a loop by the generator's length);
          // a short effect or a music cue plays once, as made.
          const loopable = c.track === 'sfx' && c.kind === 'ambience' && c.params?.loop && c.params?.target_ms;
          const trimTo = loopable ? c.params.target_ms : (c.track === 'music' && c.params?.trim_ms < (c.duration_ms || 0) ? c.params.trim_ms : 0);
          const [fi, fo] = post ? DEFAULT_FADES(c) : (trimTo ? [loopable ? 800 : 0, 1500] : [0, 0]);
          items.push({
            file, temp: true, start: c.start_ms, dur: await probeMs(file),
            gain: DEFAULT_GAIN(c) + (c.gain_db || 0) + (Number(lane.gain_db) || 0), fadeIn: c.fade_in_ms || fi, fadeOut: c.fade_out_ms || fo,
            trimTo, loop: !!(loopable && c.params.target_ms > (c.duration_ms || 0) + 500),
          });
        }
        const off = Math.min(...items.map((x) => x.start));
        const part = path.join(tmp, `${track}-${i}.flac`);
        await renderLayer(items.map((x) => ({ ...x, start: x.start - off })), part, tmp);
        parts.push({ file: part, start: off, gain: 0, fadeIn: 0, fadeOut: 0, temp: true });
      }
      has[track] = await renderLayer(parts, `${f[track]}.tmp.flac`, tmp);
      if (has[track]) fs.renameSync(`${f[track]}.tmp.flac`, f[track]);
    }
    const durationMs = Math.max(...await Promise.all(tracks.filter((t) => has[t]).map((t) => probeMs(f[t]))));
    fs.writeFileSync(path.join(dir, 'layers.json'), JSON.stringify({ has, durationMs, post, at: new Date().toISOString() }));
    return { durationMs, path: dir };
  } finally {
    fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// The ffmpeg inputs and filter graph that sum the layers into [final], music
// ducked under speech.
function sumGraph(projectId) {
  const f = layerFiles(projectId);
  const { has, durationMs, post } = JSON.parse(fs.readFileSync(path.join(layerDir(projectId), 'layers.json'), 'utf8'));
  const inputs = ['-i', f.voice]; let chain;
  if (has.sfx) inputs.push('-i', f.sfx);
  if (has.music) inputs.push('-i', f.music);
  const mi = has.sfx ? 2 : 1;
  if (has.music && post) {
    // The sidechain copy of the voice is padded to the full length, or the ducker
    // would stop (and cut the closing music) at the last spoken line.
    chain = `[0:a]asplit=2[v1][v2];[v1]apad=whole_dur=${((durationMs || 0) / 1000 + 1).toFixed(3)}[vp];[${mi}:a][vp]sidechaincompress=threshold=0.01:ratio=8:attack=15:release=450:makeup=1[m];` +
      `[v2]${has.sfx ? '[1:a]' : ''}[m]amix=inputs=${has.sfx ? 3 : 2}:duration=longest:normalize=0[final]`;
  } else if (has.sfx || has.music) chain = `[0:a]${has.sfx ? '[1:a]' : ''}${has.music ? `[${mi}:a]` : ''}amix=inputs=${1 + !!has.sfx + !!has.music}:duration=longest:normalize=0[final]`;
  else chain = '[0:a]anull[final]';
  return { inputs, chain, post };
}
const layersReady = (projectId) => fs.existsSync(path.join(layerDir(projectId), 'layers.json'));

// Mastering, as for a music release, on the full mix (after music is in):
// clean low end, tame mud, add presence and air, glue compression, a true-peak
// limiter, then two-pass loudness normalisation to -16 LUFS (spoken-word standard).
const MASTER_CHAIN = 'highpass=f=30,equalizer=f=250:t=q:w=1.2:g=-1.5,equalizer=f=3500:t=q:w=1.4:g=1.5,' +
  'highshelf=f=10000:g=1.5,acompressor=threshold=-20dB:ratio=2:attack=25:release=300:knee=4:makeup=1,' +
  'alimiter=limit=0.9:attack=5:release=60:level=false';

// Golden-age radio colour (settings.radioStyle = "golden_age"): the warm, slightly
// narrowed band of a 1940s broadcast heard on a family radio set, with a little
// valve-style saturation and broadcast compression. Gentle enough to stay clear for a
// whole play; no added hiss or crackle.
export const GOLDEN_AGE_CHAIN = 'highpass=f=85:p=2,lowpass=f=8500:p=2,' +
  'equalizer=f=160:t=q:w=1.0:g=2,equalizer=f=1800:t=q:w=1.2:g=2.5,equalizer=f=5500:t=q:w=1.5:g=-2,' +
  'acompressor=threshold=-24dB:ratio=3:attack=10:release=250:knee=6:makeup=2,' +
  'volume=-3dB,asoftclip=type=tanh:threshold=0.85,volume=3dB';

export const masterProject = (projectId, progress = () => {}) => exclusive(() => masterLayers(projectId, progress), progress);

async function masterLayers(projectId, progress = () => {}) {
  if (!layersReady(projectId)) {
    // The server restarted since mixing (free hosting keeps no disk): mix again.
    await progress(0.02, 'Mix layers not on this server any more; mixing again first');
    await mixLayers(projectId, (f, m) => progress(0.02 + f * 0.5, m));
  }
  const { inputs, chain, post } = sumGraph(projectId);
  const style = (await one('SELECT settings FROM projects WHERE id=$1', [projectId]))?.settings?.radioStyle;
  const MASTER = style === 'golden_age' ? `${GOLDEN_AGE_CHAIN},${MASTER_CHAIN}` : MASTER_CHAIN;
  if (!post) {
    // No mastering: the summed tracks are only encoded to MP3.
    await progress(0.6, 'Encoding the mix (no mastering)');
    const out = newPath(`projects/${projectId}/renders`, 'mp3');
    await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', chain, '-map', '[final]', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '192k', abs(out)]);
    return saveRender(projectId, out, progress, null);
  }
  await progress(0.55, 'Mastering: measuring loudness');
  const measure = await runStderr(['-hide_banner', ...inputs, '-filter_complex', `${chain};[final]${MASTER},loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json[o]`, '-map', '[o]', '-f', 'null', '-']);
  const m = JSON.parse(measure.slice(measure.lastIndexOf('{'), measure.lastIndexOf('}') + 1));
  await progress(0.75, 'Mastering: EQ, compression, limiting, loudness');
  const out = newPath(`projects/${projectId}/renders`, 'mp3');
  const ln = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', `${chain};[final]${MASTER},${ln},aresample=44100[o]`, '-map', '[o]', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', abs(out)]);
  return { ...(await saveRender(projectId, out, progress, Number(m.input_i))), style };
}

async function saveRender(projectId, out, progress, measuredLufs) {
  await progress(0.95, 'Saving');
  await persist(out);
  const durationMs = await probeMs(abs(out));
  const bytes = fs.statSync(abs(out)).size;
  const r = await one('INSERT INTO renders (project_id, path, duration_ms, bytes) VALUES ($1,$2,$3,$4) RETURNING *', [projectId, out, durationMs, bytes]);
  // Keep only the two newest renders in the database (free storage is small).
  const old = await many('SELECT id, path FROM renders WHERE project_id=$1 ORDER BY id DESC OFFSET 2', [projectId]);
  for (const o of old) { await q('DELETE FROM blobs WHERE key=$1', [o.path]); await q('DELETE FROM renders WHERE id=$1', [o.id]); }
  return { ...r, durationMs, bytes, measuredLufs, mastered: measuredLufs != null };
}

function runStderr(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; if (err.length > 400000) err = err.slice(-200000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-800)}`))));
  });
}
