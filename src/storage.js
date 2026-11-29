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

const CHUNK = 4 * 1024 * 1024;

// Copy a locally written file into the database as 4 MB rows (blob_chunks), so
// large files never sit in memory whole (the free plan has 512 MB) and nothing is
// rewritten. Older files keep their bytes in blobs.data.
export async function persist(rel) {
  const file = abs(rel);
  const size = (await fs.promises.stat(file)).size;
  await q(`INSERT INTO blobs (key, mime, bytes, data) VALUES ($1,$2,$3,'\\x'::bytea)
           ON CONFLICT (key) DO UPDATE SET data='\\x'::bytea, bytes=EXCLUDED.bytes`, [rel, mimeOf(rel), size]);
  await q('DELETE FROM blob_chunks WHERE key=$1', [rel]);
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(CHUNK);
    for (let pos = 0, seq = 0; pos < size; pos += CHUNK, seq++) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      await q('INSERT INTO blob_chunks (key, seq, data) VALUES ($1,$2,$3)', [rel, seq, buf.subarray(0, bytesRead)]);
    }
  } finally { await fh.close(); }
  return rel;
}

export async function save(folder, ext, buf) {
  const rel = newPath(folder, ext);
  await fs.promises.writeFile(abs(rel), buf);
  return persist(rel);
}

// Make sure the file is on local disk (restores it from the DB after a restart),
// reading it back in 4 MB slices.
const restoring = new Map();
export function ensureLocal(rel) {
  const p = abs(rel);
  if (fs.existsSync(p)) return Promise.resolve(p);
  if (!restoring.has(rel)) {
    restoring.set(rel, (async () => {
      const row = await one(`SELECT octet_length(data) AS n, (SELECT count(*)::int FROM blob_chunks c WHERE c.key=b.key) AS chunks
                             FROM blobs b WHERE key=$1`, [rel]);
      if (!row) throw new Error(`missing audio file ${rel}`);
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.part-${process.pid}`;
      const fh = await fs.promises.open(tmp, 'w');
      try {
        if (row.chunks) {
          for (let seq = 0; seq < row.chunks; seq++) {
            const r = await one('SELECT data FROM blob_chunks WHERE key=$1 AND seq=$2', [rel, seq]);
            await fh.write(r.data);
          }
        } else {
          for (let pos = 0; pos < row.n; pos += CHUNK) {
            const r = await one('SELECT substring(data from $2 for $3) AS d FROM blobs WHERE key=$1', [rel, pos + 1, CHUNK]);
            await fh.write(r.d);
          }
        }
      } finally { await fh.close(); }
      await fs.promises.rename(tmp, p);
      return p;
    })().finally(() => restoring.delete(rel)));
  }
  return restoring.get(rel);
}

export async function remove(rel) {
  if (!rel) return;
  await q('DELETE FROM blobs WHERE key=$1', [rel]);
  fs.promises.unlink(abs(rel)).catch(() => {});
}
