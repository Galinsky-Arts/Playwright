// Audio storage. Render's free plan has no persistent disk, so every file is
// stored in Postgres (table `blobs`) and cached on local disk under DATA_DIR.
// Paths kept in the DB are storage keys like "projects/12/voice/abc.mp3".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { q, one } from './db.js';

export function abs(rel) {
  const p = path.resolve(config.dataDir, rel);
  if (!p.startsWith(path.resolve(config.dataDir) + path.sep)) throw new Error('bad storage path');
  return p;
}

// A fresh local path for a tool (ffmpeg) to write into; call persist() after.
export function newPath(folder, ext) {
  const rel = path.posix.join(folder, `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  return rel;
}

const MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', json: 'application/json', txt: 'text/plain' };
export const mimeOf = (rel) => MIME[path.extname(rel).slice(1)] || 'application/octet-stream';

// Copy a locally written file into the database.
export async function persist(rel) {
  const buf = await fs.promises.readFile(abs(rel));
  await q(`INSERT INTO blobs (key, mime, bytes, data) VALUES ($1,$2,$3,$4)
           ON CONFLICT (key) DO UPDATE SET data=EXCLUDED.data, bytes=EXCLUDED.bytes`, [rel, mimeOf(rel), buf.length, buf]);
  return rel;
}

export async function save(folder, ext, buf) {
  const rel = newPath(folder, ext);
  await fs.promises.writeFile(abs(rel), buf);
  return persist(rel);
}

// Make sure the file is on local disk (restores it from the DB after a restart).
export async function ensureLocal(rel) {
  const p = abs(rel);
  if (fs.existsSync(p)) return p;
  const row = await one('SELECT data FROM blobs WHERE key=$1', [rel]);
  if (!row) throw new Error(`missing audio file ${rel}`);
  await fs.promises.mkdir(path.dirname(p), { recursive: true });
  await fs.promises.writeFile(p, row.data);
  return p;
}

export async function remove(rel) {
  if (!rel) return;
  await q('DELETE FROM blobs WHERE key=$1', [rel]);
  fs.promises.unlink(abs(rel)).catch(() => {});
}
