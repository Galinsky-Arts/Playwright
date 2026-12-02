// Records each change in a production step's state for the Monitor page's timelines
// (table step_events). A state equal to the step's last recorded one is not repeated.
// States: running (Playwright working), waiting_llm (waiting for ChatGPT), worker (its
// remaining clips wait for your GPU voice worker), review (waiting for you), done, failed.
import { q } from '../db.js';

export async function stepEvent(projectId, step, state, taskId = null) {
  try {
    await q(`INSERT INTO step_events (project_id, step, state, task_id)
             SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
               SELECT 1 FROM (SELECT state, task_id FROM step_events WHERE project_id=$1 AND step=$2 ORDER BY id DESC LIMIT 1) last
               WHERE last.state=$3 AND last.task_id IS NOT DISTINCT FROM $4::bigint)`, [projectId, step, state, taskId]);
  } catch (e) { console.error('step event', e.message); }
}
