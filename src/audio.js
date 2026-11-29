import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abs, newPath, persist, ensureLocal } from './storage.js';

export function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; if (err.length > 200000) err = err.slice(-100000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-1500)}`))));
  });
}

export async function probeMs(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  return Math.round(parseFloat(out) * 1000) || 0;
}
export const durationMs = async (rel) => probeMs(await ensureLocal(rel));

// Convert provider output to a standard mp3, store it, and return { path, durationMs }.
// Speech is mono with leading/trailing silence trimmed; music/sfx stay stereo.
export async function ingest(buffer, ext, folder, { speech = false } = {}) {
  const tmp = path.join(os.tmpdir(), `in-${process.pid}-${Math.random().toString(36).slice(2)}.${ext || 'bin'}`);
  await fs.promises.writeFile(tmp, buffer);
  const out = newPath(folder, 'mp3');
  const af = speech
    ? ['-af', 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.08,areverse']
    : [];
  try {
    await run('ffmpeg', ['-y', '-v', 'error', '-i', tmp, ...af, '-ar', '44100', '-ac', speech ? '1' : '2', '-b:a', speech ? '128k' : '192k', abs(out)]);
  } finally { fs.promises.unlink(tmp).catch(() => {}); }
  await persist(out);
  return { path: out, durationMs: await probeMs(abs(out)) };
}

// Peaks for drawing waveforms in the studio (about 40 points per second).
export async function peaks(rel, perSecond = 40) {
  const file = await ensureLocal(rel);
  const rate = 4000;
  const raw = await new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-']);
    const chunks = []; p.stdout.on('data', (c) => chunks.push(c)); p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error('peaks failed'))));
  });
  const step = Math.floor(rate / perSecond), n = Math.floor(raw.length / 2), res = [];
  for (let i = 0; i < n; i += step) {
    let m = 0;
    for (let j = i; j < Math.min(i + step, n); j++) m = Math.max(m, Math.abs(raw.readInt16LE(j * 2)));
    res.push(Math.round((m / 32768) * 100) / 100);
  }
  return res;
}

// Join uploaded recordings (in order) and cut them into `n` lines at the n-1
// longest pauses. Used for lines generated outside the app (e.g. in the Fish
// Audio app), where one take may hold many lines. Returns local WAV paths.
export async function splitIntoLines(files, n, tmpDir) {
  const joined = path.join(tmpDir, 'joined.wav');
  const chains = files.map((_, i) => `[${i}:a]aformat=sample_rates=44100:channel_layouts=mono,apad=pad_dur=1.2[a${i}]`);
  await run('ffmpeg', ['-y', '-v', 'error', ...files.flatMap((f) => ['-i', f]), '-filter_complex',
    `${chains.join(';')};${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1[out]`, '-map', '[out]', joined]);
  const total = (await probeMs(joined)) / 1000;
  if (n === 1) return [joined];
  const log = await new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-i', joined, '-af', 'silencedetect=noise=-38dB:d=0.3', '-f', 'null', '-']);
    let err = ''; p.stderr.on('data', (d) => { err += d; }); p.on('error', reject);
    p.on('close', () => resolve(err));
  });
  const starts = [...log.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const gaps = starts.map((s, i) => ({ s, e: ends[i] ?? total })).filter((g) => g.s > 0.05 && g.e < total - 0.05);
  if (gaps.length < n - 1) throw Object.assign(new Error(`The audio has ${gaps.length + 1} separate passages but there are ${n} lines to fill. Upload one file per line, or leave a clear pause between lines.`), { status: 400 });
  const cuts = gaps.sort((a, b) => (b.e - b.s) - (a.e - a.s)).slice(0, n - 1).map((g) => (g.s + g.e) / 2).sort((a, b) => a - b);
  const bounds = [0, ...cuts, total];
  const out = [];
  for (let i = 0; i < n; i++) {
    const f = path.join(tmpDir, `line-${i}.wav`);
    await run('ffmpeg', ['-y', '-v', 'error', '-i', joined, '-af', `atrim=start=${bounds[i].toFixed(3)}:end=${bounds[i + 1].toFixed(3)}`, f]);
    out.push(f);
  }
  return out;
}
