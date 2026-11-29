import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

// Everything runs in one transaction under a transaction-level advisory lock.
// The database is reached through Neon's pooler (transaction pooling), where a
// session lock can be taken on one backend and "released" on another, and then
// stays held for ever; a transaction lock is released at COMMIT or ROLLBACK.
export async function migrate() {
  const c = await pool.connect();
  try {
    // Lock 7342001 was the old session lock; one left held by the pooler blocks nobody now,
    // but its holder is ended so it does not linger.
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_locks
                   WHERE locktype='advisory' AND objid=7342001 AND granted AND pid <> pg_backend_pid()`).catch(() => {});
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock(7342002)');
      await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      const done = new Set((await c.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
      const applied = [];
      for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
        if (done.has(f)) continue;
        await c.query(fs.readFileSync(path.join(dir, f), 'utf8'));
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        applied.push(f);
      }
      await c.query('COMMIT');
      for (const f of applied) console.log('migrated', f);
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  } finally {
    c.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate().then(() => pool.end()).catch((e) => { console.error(e); process.exit(1); });
}
