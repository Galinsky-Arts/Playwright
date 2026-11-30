import pg from 'pg';
import { config } from './config.js';

pg.types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (ids stay well under 2^53)

const ssl = config.databaseUrl && /neon\.tech|sslmode=require/.test(config.databaseUrl)
  ? { rejectUnauthorized: false } : undefined;
export const pool = new pg.Pool({ connectionString: config.databaseUrl, ssl, max: 10 });
// A dropped idle connection (database restart, pooler recycling, quota stop) must not
// crash the server: the pool replaces it, and queries in flight report their own error.
pool.on('error', (e) => console.error('database connection dropped:', e.message));

export const q = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
export const many = async (text, params) => (await pool.query(text, params)).rows;

export async function log(projectId, message, level = 'info') {
  console.log(`[project ${projectId ?? '-'}] ${level}: ${message}`);
  try { await q('INSERT INTO events (project_id, level, message) VALUES ($1,$2,$3)', [projectId, level, String(message).slice(0, 4000)]); }
  catch (e) { console.error('event log failed', e.message); }
}
