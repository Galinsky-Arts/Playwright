// Drives a project through its steps. Each step is "auto" (runs and moves on)
// or "manual" (runs a draft, then waits for you to review, edit and approve).
import { q, one, many, log } from '../db.js';
import { enqueue, register } from '../jobs.js';
import { STEP_DEFS, stepsFor } from './steps.js';
import { current } from '../costs.js';
import { parkStep, forgetAnswers } from '../providers/chatgpt.js';
import { stepEvent } from './stepevents.js';

export async function initSteps(projectId, kind, modes = {}, mode = 'adapt') {
  const keys = stepsFor(kind, mode);
  for (let i = 0; i < keys.length; i++) {
    await q(`INSERT INTO steps (project_id, key, ord, mode) VALUES ($1,$2,$3,$4)
             ON CONFLICT (project_id, key) DO UPDATE SET ord=EXCLUDED.ord`, [projectId, keys[i], i, modes[keys[i]] || 'auto']);
  }
}

export async function advance(projectId) {
  const p = await one('SELECT status FROM projects WHERE id=$1', [projectId]);
  if (!p || p.status === 'paused') return;
  const steps = await many('SELECT * FROM steps WHERE project_id=$1 ORDER BY ord', [projectId]);
  const next = steps.find((s) => !['done', 'skipped'].includes(s.status));
  if (!next) {
    await q(`UPDATE projects SET status='done', updated_at=now() WHERE id=$1`, [projectId]);
    return log(projectId, 'All steps finished.');
  }
  if (next.status === 'pending') {
    await q(`UPDATE steps SET status='queued', error=NULL, message='Queued', progress=0 WHERE project_id=$1 AND key=$2`, [projectId, next.key]);
    await q(`UPDATE projects SET status='running', updated_at=now() WHERE id=$1`, [projectId]);
    await enqueue('step', { projectId, key: next.key, maxAttempts: 2 }, { projectId });
  } else if (next.status === 'review' || next.status === 'waiting_llm') {
    await q(`UPDATE projects SET status='waiting', updated_at=now() WHERE id=$1`, [projectId]);
  } else if (next.status === 'failed') {
    await q(`UPDATE projects SET status='failed', updated_at=now() WHERE id=$1`, [projectId]);
  }
}

export async function setStep(projectId, key, fields) {
  const cols = Object.keys(fields);
  await q(`UPDATE steps SET ${cols.map((c, i) => `${c}=$${i + 3}`).join(', ')} WHERE project_id=$1 AND key=$2`,
    [projectId, key, ...cols.map((c) => fields[c])]);
}

export async function completeStep(projectId, key, message = 'Done') {
  const s = await one('SELECT mode, status FROM steps WHERE project_id=$1 AND key=$2', [projectId, key]);
  if (!s || !['running', 'queued'].includes(s.status)) return;
  if (s.mode === 'manual') {
    await setStep(projectId, key, { status: 'review', progress: 1, message: `${message} — waiting for your review`, finished_at: new Date() });
    await stepEvent(projectId, key, 'review');
    await q(`UPDATE projects SET status='waiting', updated_at=now() WHERE id=$1`, [projectId]);
    await log(projectId, `${STEP_DEFS[key].label}: ready for your review.`);
  } else {
    await setStep(projectId, key, { status: 'done', progress: 1, message, finished_at: new Date() });
    await stepEvent(projectId, key, 'done');
    await log(projectId, `${STEP_DEFS[key].label}: ${message}`);
    await advance(projectId);
  }
}

export async function failStep(projectId, key, err) {
  await setStep(projectId, key, { status: 'failed', error: String(err.message || err).slice(0, 2000), message: 'Failed' });
  await stepEvent(projectId, key, 'failed');
  await q(`UPDATE projects SET status='failed', updated_at=now() WHERE id=$1`, [projectId]);
  await log(projectId, `${STEP_DEFS[key]?.label || key} failed: ${err.message || err}`, 'error');
}

export async function approve(projectId, key) {
  const s = await one('SELECT status FROM steps WHERE project_id=$1 AND key=$2', [projectId, key]);
  if (s?.status !== 'review') throw new Error('that step is not waiting for review');
  await setStep(projectId, key, { status: 'done', message: 'Approved' });
  await stepEvent(projectId, key, 'done');
  await advance(projectId);
}

// Run a step again, and everything after it.
export async function rerunFrom(projectId, key) {
  // Productions made before a step was added (e.g. Speech & dialect) get it now, in order.
  const p = await one('SELECT kind, settings FROM projects WHERE id=$1', [projectId]);
  if (p) await initSteps(projectId, p.kind, {}, p.settings?.mode || 'adapt');
  const s = await one('SELECT ord FROM steps WHERE project_id=$1 AND key=$2', [projectId, key]);
  if (!s) throw new Error('no such step');
  const redo = await many(`UPDATE steps SET status='pending', progress=0, message='', error=NULL WHERE project_id=$1 AND ord >= $2 RETURNING key`, [projectId, s.ord]);
  await forgetAnswers(projectId, redo.map((r) => r.key)); // a redo asks ChatGPT afresh
  await q(`UPDATE projects SET status='running' WHERE id=$1`, [projectId]);
  await advance(projectId);
}

// Called after each clip job. Finishes the step once all of its clips are settled.
export async function settleFanout(projectId, key) {
  const def = STEP_DEFS[key];
  const s = await one('SELECT status FROM steps WHERE project_id=$1 AND key=$2', [projectId, key]);
  if (!s || s.status !== 'running') return;
  const c = await one(`SELECT count(*) FILTER (WHERE status IN ('pending','generating','waiting_worker'))::int AS open,
                              count(*) FILTER (WHERE status='waiting_worker')::int AS worker,
                              count(*) FILTER (WHERE status='awaiting_upload')::int AS awaiting,
                              count(*) FILTER (WHERE status='failed')::int AS failed, count(*)::int AS total
                       FROM clips WHERE project_id=$1 AND track = ANY($2)`, [projectId, def.tracks]);
  await setStep(projectId, key, { progress: c.total ? (c.total - c.open) / c.total : 1, message: `${c.total - c.open} of ${c.total} generated${c.failed ? `, ${c.failed} failed` : ''}${c.worker ? `; ${c.worker} waiting for your GPU voice worker (start it in Kaggle or Colab: see workers/README.md)` : ''}` });
  // Still generating; or, when every remaining clip waits for the GPU voice worker, blocked on it.
  if (c.open > 0) return stepEvent(projectId, key, c.open === c.worker ? 'worker' : 'running');
  if (c.awaiting > 0) {
    await stepEvent(projectId, key, 'review');
    // Everything we can generate is done; the rest comes from the Fish Audio app.
    await setStep(projectId, key, { status: 'review', message: `${c.awaiting} lines are waiting for you: download each character's script, generate it in the Fish Audio app, then upload the audio in the cast list. The step finishes by itself once all are uploaded.` });
    await q(`UPDATE projects SET status='waiting', updated_at=now() WHERE id=$1`, [projectId]);
    return log(projectId, `${c.awaiting} lines are waiting for audio from the Fish Audio app.`);
  }
  // Claim completion once: several clip jobs can finish at the same moment.
  const claimed = await one(`UPDATE steps SET message='finishing' WHERE project_id=$1 AND key=$2 AND status='running' AND message <> 'finishing' RETURNING key`, [projectId, key]);
  if (!claimed) return;
  if (c.failed && c.failed > Math.max(2, c.total * 0.1)) {
    return failStep(projectId, key, new Error(`${c.failed} of ${c.total} clips failed to generate. Open the studio to see why, then retry.`));
  }
  if (c.failed) await log(projectId, `${c.failed} clip(s) failed and are left out until regenerated in the studio.`, 'warn');
  await completeStep(projectId, key, `${c.total - c.failed} clips generated`);
}

register('step', async ({ projectId, key }) => {
  const def = STEP_DEFS[key];
  const project = await one('SELECT * FROM projects WHERE id=$1', [projectId]);
  if (!project || project.status === 'paused') return;
  // A re-run may have reset this step since the job was queued: then this job is stale.
  const cur = await one('SELECT status FROM steps WHERE project_id=$1 AND key=$2', [projectId, key]);
  if (!cur || !['queued', 'running'].includes(cur.status)) return;
  await setStep(projectId, key, { status: 'running', started_at: new Date(), message: 'Working…', error: null });
  await stepEvent(projectId, key, 'running');
  await log(projectId, `${def.label}: started.`);
  const progress = (frac, message) => setStep(projectId, key, { progress: frac, message });
  // A production that uses ChatGPT stops here when a request is waiting for ChatGPT; the
  // step runs again once ChatGPT answers (see src/providers/chatgpt.js). The run's store
  // also records the wait, in case code inside the step caught the error and carried on.
  let result;
  try { result = await def.run({ project, progress, log: (m, l) => log(projectId, m, l) }); } catch (e) {
    const waiting = e.waitingLlm ? e.taskId : current().waitingLlm;
    if (!waiting) throw e;
    return parkStep(projectId, key, waiting);
  }
  if (current().waitingLlm) return parkStep(projectId, key, current().waitingLlm);
  if (result && 'fanout' in result) {
    if (!result.fanout) {
      // Nothing to generate here, but lines may still be waiting for your uploads.
      const w = def.tracks ? await one(`SELECT count(*)::int AS n FROM clips WHERE project_id=$1 AND track = ANY($2) AND status='awaiting_upload'`, [projectId, def.tracks]) : { n: 0 };
      if (w.n) return settleFanout(projectId, key);
      return completeStep(projectId, key, result.message || 'Nothing to generate');
    }
    await setStep(projectId, key, { message: `Generating ${result.fanout} clips…` });
    return settleFanout(projectId, key); // in case every clip was already done
  }
  await completeStep(projectId, key, result?.message || 'Done');
});
register('step:failed', async ({ projectId, key }, err) => failStep(projectId, key, err));
