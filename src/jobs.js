import { q, one, log } from './db.js';
import { config } from './config.js';
import { ctx } from './costs.js';

// A small Postgres-backed job queue. Jobs survive restarts; a job stuck in
// "running" for 20 minutes (process died) is picked up again.
const handlers = new Map();
export const register = (type, fn) => handlers.set(type, fn);

export async function enqueue(type, payload = {}, { projectId = null, delayMs = 0 } = {}) {
  return one(
    `INSERT INTO jobs (type, project_id, payload, run_after) VALUES ($1,$2,$3, now() + ($4 || ' milliseconds')::interval) RETURNING id`,
    [type, projectId, payload, String(delayMs)]);
}

async function claim() {
  return one(`
    UPDATE jobs SET status='running', locked_at=now(), attempts=attempts+1, updated_at=now()
    WHERE id = (
      SELECT id FROM jobs
      WHERE (status='queued' AND run_after <= now())
         OR (status='running' AND locked_at < now() - interval '5 minutes')
      ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING *`);
}

let active = 0, stopped = false;
async function tick() {
  while (!stopped && active < config.jobConcurrency) {
    const job = await claim().catch((e) => { console.error('claim failed', e.message); return null; });
    if (!job) break;
    active++;
    run(job).finally(() => { active--; setImmediate(tick); });
  }
}

async function run(job) {
  const fn = handlers.get(job.type);
  try {
    if (!fn) throw new Error(`no handler for job type ${job.type}`);
    // Heartbeat: a long job (a 30-minute mix) keeps its lock fresh, so it is never
    // mistaken for a dead one and started a second time.
    const beat = setInterval(() => { q('UPDATE jobs SET locked_at=now() WHERE id=$1', [job.id]).catch(() => {}); }, 60000);
    // Costs incurred by this job are charged to its production and step.
    try { await ctx.run({ projectId: job.project_id, step: job.payload.stepKey || job.payload.key || job.type }, () => fn(job.payload, job)); } finally { clearInterval(beat); }
    await q(`UPDATE jobs SET status='done', error=NULL, updated_at=now() WHERE id=$1`, [job.id]);
  } catch (e) {
    const retryable = !e.permanent && job.attempts < (job.payload.maxAttempts || 3);
    console.error(`job ${job.id} ${job.type} failed (attempt ${job.attempts}):`, e.stack || e.message);
    await q(`UPDATE jobs SET status=$2, error=$3, run_after=now() + ($4 || ' seconds')::interval, updated_at=now() WHERE id=$1`,
      [job.id, retryable ? 'queued' : 'failed', String(e.message).slice(0, 2000), String(15 * job.attempts ** 2)]);
    if (!retryable && job.payload.onFail !== false) {
      const h = handlers.get(`${job.type}:failed`);
      if (h) await h(job.payload, e).catch((x) => console.error('fail handler', x));
      else if (job.project_id) await log(job.project_id, `${job.type} failed: ${e.message}`, 'error');
    }
  }
}

export async function startWorker() {
  // Single server: anything still marked running was cut off by a restart, so run it again now.
  await q(`UPDATE jobs SET status='queued', run_after=now() WHERE status='running'`).catch(() => {});
  const timer = setInterval(tick, 1500);
  tick();
  return () => { stopped = true; clearInterval(timer); };
}

export class PermanentError extends Error { constructor(m) { super(m); this.permanent = true; } }
