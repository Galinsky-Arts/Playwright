// Renders the timeline to a finished, mastered MP3 with ffmpeg.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, one, many } from '../db.js';
import { run, probeMs } from '../audio.js';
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
  await run('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '44100', '-c:a', 'flac', out]);
  return true;
}

export async function mixProject(projectId, progress = () => {}) {
  const clips = await many(`SELECT * FROM clips WHERE project_id=$1 AND status='ready' AND audio_path IS NOT NULL AND start_ms IS NOT NULL ORDER BY start_ms`, [projectId]);
  if (!clips.some((c) => c.track === 'voice')) throw new Error('There is no recorded speech to mix yet.');
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), `mix-${projectId}-`));
  try {
    const layers = { voice: [], sfx: [], music: [] };
    for (const c of clips) {
      const [fi, fo] = DEFAULT_FADES(c);
      layers[c.track].push({
        file: await ensureLocal(c.audio_path), start: c.start_ms, dur: c.duration_ms,
        gain: DEFAULT_GAIN(c) + (c.gain_db || 0), fadeIn: c.fade_in_ms || fi, fadeOut: c.fade_out_ms || fo,
        // Beds and ambience are fitted to their scene: trimmed, or looped if too short.
        trimTo: c.params?.loop && c.params?.target_ms ? c.params.target_ms : 0,
        loop: !!(c.params?.loop && c.params?.target_ms > (c.duration_ms || 0) + 500),
      });
    }
    const f = { voice: path.join(tmp, 'voice.flac'), sfx: path.join(tmp, 'sfx.flac'), music: path.join(tmp, 'music.flac') };
    await progress(0.05, 'Rendering the voice track');
    await renderLayer(layers.voice, f.voice, tmp, (x) => progress(0.05 + x * 0.45, 'Rendering the voice track'));
    await progress(0.5, 'Rendering effects');
    const hasSfx = await renderLayer(layers.sfx, f.sfx, tmp);
    await progress(0.6, 'Rendering music');
    const hasMusic = await renderLayer(layers.music, f.music, tmp);
    await progress(0.7, 'Ducking music under speech and mastering');

    const out = newPath(`projects/${projectId}/renders`, 'mp3');
    const inputs = ['-i', f.voice]; let chain;
    if (hasSfx) inputs.push('-i', f.sfx);
    if (hasMusic) inputs.push('-i', f.music);
    const mi = hasSfx ? 2 : 1;
    if (hasMusic) {
      chain = `[0:a]asplit=2[v1][v2];[${mi}:a][v1]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=450:makeup=1[m];` +
        `[v2]${hasSfx ? '[1:a]' : ''}[m]amix=inputs=${hasSfx ? 3 : 2}:duration=longest:normalize=0[mx]`;
    } else if (hasSfx) chain = '[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[mx]';
    else chain = '[0:a]anull[mx]';
    chain += ';[mx]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=44100[final]';
    await run('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex', chain, '-map', '[final]', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', abs(out)]);
    await progress(0.95, 'Saving');
    await persist(out);
    const durationMs = await probeMs(abs(out));
    const bytes = fs.statSync(abs(out)).size;
    const r = await one('INSERT INTO renders (project_id, path, duration_ms, bytes) VALUES ($1,$2,$3,$4) RETURNING *', [projectId, out, durationMs, bytes]);
    // Keep only the three newest renders in the database.
    const old = await many('SELECT id, path FROM renders WHERE project_id=$1 ORDER BY id DESC OFFSET 3', [projectId]);
    for (const o of old) { await q('DELETE FROM blobs WHERE key=$1', [o.path]); await q('DELETE FROM renders WHERE id=$1', [o.id]); }
    return r && { ...r, durationMs, bytes };
  } finally {
    fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
