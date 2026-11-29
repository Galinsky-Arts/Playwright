// Storage clean-up. Audio lives in the database (table `blobs`), and the free
// database plan holds 1 GB in all, so audio nothing points at any more is removed:
// takes that dropped off a clip's take history, superseded renders, abandoned uploads.
import { q, one, many } from './db.js';

const REFS = `
  SELECT audio_path AS key FROM clips WHERE audio_path IS NOT NULL
  UNION SELECT t->>'audio_path' FROM clips, jsonb_array_elements(takes) t WHERE t->>'audio_path' IS NOT NULL
  UNION SELECT sample_path FROM voices WHERE sample_path IS NOT NULL
  UNION SELECT path FROM renders`;

export async function storageReport() {
  return one(`WITH refs AS (${REFS})
    SELECT pg_size_pretty(pg_database_size(current_database())) AS database,
           pg_size_pretty(pg_total_relation_size('blobs') + pg_total_relation_size('blob_chunks')) AS audio_tables,
           count(*)::int AS blobs,
           (sum(b.bytes) / 1048576)::int AS mb,
           (sum(b.bytes) FILTER (WHERE b.key NOT IN (SELECT key FROM refs)) / 1048576)::int AS orphan_mb,
           (sum(b.bytes) FILTER (WHERE b.key IN (SELECT t->>'audio_path' FROM clips, jsonb_array_elements(takes) t)) / 1048576)::int AS takes_mb,
           (sum(b.bytes) FILTER (WHERE b.key IN (SELECT path FROM renders)) / 1048576)::int AS renders_mb
    FROM blobs b`);
}

// Removes blobs nothing refers to. Blobs younger than an hour are left alone, as
// a clip being generated right now writes its audio before pointing at it.
export async function collectGarbage() {
  const before = await storageReport();
  const r = await q(`WITH refs AS (${REFS})
    DELETE FROM blobs WHERE created_at < now() - interval '1 hour' AND key NOT IN (SELECT key FROM refs WHERE key IS NOT NULL)`);
  // Plain VACUUM makes dead space (old rewrites, deleted files) reusable.
  await q('VACUUM blobs, blob_chunks').catch((e) => console.error('vacuum failed:', e.message));
  const after = await storageReport();
  console.log(`storage gc: removed ${r.rowCount} unused audio file(s); before ${JSON.stringify(before)}; after ${JSON.stringify(after)}`);
  return { removed: r.rowCount, before, after };
}

export function startGc() {
  const tick = () => collectGarbage().catch((e) => console.error('storage gc failed:', e.message));
  tick();
  setInterval(tick, 3 * 3600e3).unref();
}
