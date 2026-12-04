// ChatGPT as the language model, through the MCP endpoint (src/mcp.js).
//
// Playwright cannot call ChatGPT: ChatGPT calls Playwright. So a production that uses
// ChatGPT parks each language-model request as a task and its step waits. A ChatGPT
// workspace agent (run on a schedule, or by hand) lists the waiting tasks, does each
// one and submits the result. The step then runs again from its start; every request
// it already made is answered from the stored results, so it carries on to the next
// one, and so on until the step finishes. Requests are matched by a fingerprint of
// their exact text, so steps must ask the same thing in the same words each time.
//
// Which work goes to ChatGPT:
//  - a production whose settings say llmProvider: 'chatgpt' (chosen on the new-production
//    form; DEFAULT_LLM_PROVIDER=chatgpt makes it the default), for the writing steps
//    listed in CHATGPT_STEPS. The audio steps keep their few small calls on Anthropic,
//    because they run many clip jobs at once and could not wait.
//  - the Method Archive's one-off "build this method's process" work when
//    METHODS_LLM_PROVIDER=chatgpt.
import crypto from 'node:crypto';
import { q, one, log } from '../db.js';
import { current } from '../costs.js';
import { conform } from './conform.js';
import { stepEvent } from '../pipeline/stepevents.js';

export const CHATGPT_STEPS = new Set(['brief', 'source', 'research', 'dialect', 'adapt', 'cast', 'write', 'find', 'digest', 'script', 'factcheck']);

export class WaitingForChatGPT extends Error {
  constructor(task) {
    super(`Waiting for ChatGPT to do task #${task.id} (${task.operation || task.kind})`);
    this.waitingLlm = true; this.permanent = true; this.taskId = task.id;
  }
}
// For code that catches errors around a model call and carries on with a fallback:
// the wait must reach the step runner, not be swallowed.
export const passWaiting = (e) => { if (e?.waitingLlm) throw e; };

async function route(opts) {
  if (opts.resume?.type === 'systematize') return process.env.METHODS_LLM_PROVIDER === 'chatgpt' ? opts.resume : null;
  const { projectId, step } = current();
  if (!projectId || !CHATGPT_STEPS.has(step)) return null;
  const p = await one(`SELECT settings->>'llmProvider' AS llm FROM projects WHERE id=$1`, [projectId]);
  return p?.llm === 'chatgpt' ? { type: 'step', projectId: Number(projectId), key: step } : null;
}

const fingerprint = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

// Returns { value } when ChatGPT has answered this request, or null when it goes to
// Anthropic. Otherwise parks the request as a task and throws WaitingForChatGPT.
export async function viaChatGPT(kind, opts) {
  const resume = await route(opts);
  if (!resume) return null;
  const projectId = resume.type === 'step' ? resume.projectId : null;
  const step = resume.type === 'step' ? resume.key : 'systematize';
  const base = fingerprint({ kind, projectId, step, resume, system: opts.system || '', prompt: opts.prompt, schema: opts.schema || null });
  // The same request made again within one run of a step means the step rejected the
  // answer (its own checks) and is asking again: that is a new task, not the stored answer.
  const store = current();
  const seen = (store.llmSeen ||= {});
  const retry = seen[base] = (seen[base] ?? -1) + 1;
  const hash = retry ? fingerprint({ base, retry }) : base;
  if (retry) opts = { ...opts, prompt: `${opts.prompt}\n\n(Playwright's checks rejected your previous answer to this request ${retry === 1 ? 'once' : `${retry} times`}, for example for missing spoken lines or empty cues. Answer it again, complete and careful.)` };
  let t = await one('SELECT * FROM llm_tasks WHERE hash=$1', [hash]);
  if (t?.status === 'done') return { value: t.result };
  if (t?.status === 'released') return null; // handed back: Anthropic does this one
  if (!t || t.status === 'stale') {
    t = await one(`INSERT INTO llm_tasks (hash, project_id, step, kind, operation, system, prompt, schema, resume)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                   ON CONFLICT (hash) DO UPDATE SET status='waiting', draft='', claimed_by=NULL, claimed_until=NULL, updated_at=now() RETURNING *`,
    [hash, projectId, step, kind, opts.operation || (kind === 'research' ? 'research' : 'writing'), opts.system || '', opts.prompt, opts.schema ? JSON.stringify(opts.schema) : null, JSON.stringify(resume)]);
  }
  store.waitingLlm = t.id; // seen by the step runner even if a caller swallows the error
  throw new WaitingForChatGPT(t);
}

// The step runner calls this when a step stops to wait.
export async function parkStep(projectId, key, taskId) {
  // Anything else this step was waiting on came from an earlier run that asked differently.
  await q(`UPDATE llm_tasks SET status='stale', updated_at=now() WHERE project_id=$1 AND step=$2 AND status='waiting' AND id<>$3`, [projectId, key, taskId]);
  const t = await one('SELECT operation, kind FROM llm_tasks WHERE id=$1', [taskId]);
  await stepEvent(projectId, key, 'waiting_llm', taskId);
  await q(`UPDATE steps SET status='waiting_llm', message=$3 WHERE project_id=$1 AND key=$2`,
    [projectId, key, `Waiting for ChatGPT: task #${taskId} (${t?.operation || t?.kind || 'writing'})`]);
  await q(`UPDATE projects SET status='waiting', updated_at=now() WHERE id=$1 AND status <> 'paused'`, [projectId]);
  await log(projectId, `Waiting for ChatGPT to do task #${taskId} (${t?.operation || t?.kind}). Your ChatGPT agent picks it up through the Playwright app.`);
}

// "Redo" on a step: ChatGPT's stored answers for it and the steps after it are not reused.
export async function forgetAnswers(projectId, keys) {
  await q(`UPDATE llm_tasks SET status='stale', updated_at=now() WHERE project_id=$1 AND step = ANY($2) AND status IN ('done','waiting')`, [projectId, keys]);
}

// After a task is answered or handed back: run its step (or method) again.
async function resume(task) {
  const r = task.resume || {};
  if (r.type === 'step') {
    const s = await one(`UPDATE steps SET status='pending', message='ChatGPT answered; continuing', error=NULL
                         WHERE project_id=$1 AND key=$2 AND status='waiting_llm' RETURNING key`, [r.projectId, r.key]);
    if (!s) return;
    await q(`UPDATE projects SET status='running', updated_at=now() WHERE id=$1 AND status='waiting'`, [r.projectId]);
    const { advance } = await import('../pipeline/runner.js');
    await advance(r.projectId);
  } else if (r.type === 'systematize') {
    const m = await one(`UPDATE methods SET status='new', updated_at=now() WHERE id=$1 AND status='waiting_chatgpt' RETURNING id`, [r.methodId]);
    if (m) { const { queueSystematize } = await import('../methods.js'); await queueSystematize(r.methodId); }
  }
}

// ------------------------------------------------------------------ what the MCP tools do
export async function listTasks(limit = 20) {
  const { many } = await import('../db.js');
  return many(`SELECT t.id, t.kind, t.operation, t.step, t.project_id, p.title AS production, length(t.system) + length(t.prompt) AS characters, t.created_at,
                      CASE WHEN t.claimed_until > now() THEN t.claimed_by END AS claimed_by
               FROM llm_tasks t LEFT JOIN projects p ON p.id=t.project_id WHERE t.status='waiting' ORDER BY t.id LIMIT $1`, [limit]);
}

// Several ChatGPT accounts (workers) can share the queue:
//  - a worker claims one task at a time; the claim lasts CLAIM_MINUTES, and only that worker
//    can answer it meanwhile, so no work is done twice. An abandoned claim simply expires.
//  - production tasks come before the Method Archive's; the next task comes from the production that has waited longest since ChatGPT last
//    did something for it (the Method Archive counts as one production), so many productions
//    are served in turn and every worker gets work while there is any.
//  - MCP_WORKER_HOURLY_LIMIT (optional) caps how many tasks one worker finishes in an hour.
export const CLAIM_MINUTES = Number(process.env.MCP_CLAIM_MINUTES || 50);
const cleanWorker = (w) => String(w || '').trim().slice(0, 60);
export async function claimTask(worker) {
  worker = cleanWorker(worker);
  if (!worker) throw new Error('Say which worker you are (for example "account-3"), the same name on every call.');
  const held = await one(`SELECT id FROM llm_tasks WHERE status='waiting' AND claimed_by=$1 AND claimed_until > now() ORDER BY id LIMIT 1`, [worker]);
  if (held) return { task: await getTask(held.id), note: 'You already hold this task: finish it (or release it) before claiming another.' };
  const cap = Number(process.env.MCP_WORKER_HOURLY_LIMIT || 0);
  if (cap > 0) {
    const d = await one(`SELECT count(*)::int AS n FROM llm_tasks WHERE done_by=$1 AND updated_at > now() - interval '1 hour'`, [worker]);
    if (d.n >= cap) return { task: null, note: `You have finished ${d.n} tasks this hour, the most one worker may; leave the rest to the other workers and stop for now.` };
  }
  const t = await one(`
    UPDATE llm_tasks SET claimed_by=$1, claimed_until=now() + ($2 || ' minutes')::interval, claimed_at=now(), updated_at=now()
    WHERE id = (
      SELECT t.id FROM llm_tasks t
      WHERE t.status='waiting' AND (t.claimed_until IS NULL OR t.claimed_until < now())
      ORDER BY (t.project_id IS NULL), -- productions first; the Method Archive's background work after them
               (SELECT max(d.updated_at) FROM llm_tasks d WHERE d.status='done' AND d.project_id IS NOT DISTINCT FROM t.project_id) ASC NULLS FIRST, t.id
      LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id`, [worker, String(CLAIM_MINUTES)]);
  return t ? { task: await getTask(t.id), note: `Claimed for ${CLAIM_MINUTES} minutes. Read every part, do the work, then submit_task_result with your worker name.` } : { task: null };
}
async function claimCheck(t, worker) {
  worker = cleanWorker(worker);
  if (t.claimed_by && t.claimed_until > new Date() && t.claimed_by !== worker) {
    throw new Error(`Task #${t.id} is claimed by ${t.claimed_by} until ${t.claimed_until.toISOString()}; leave it to them and claim another.`);
  }
  return worker || null;
}
// Is anything about to ask for more work (a step that ChatGPT just answered, now running again)?
export async function workPending() {
  const r = await one(`SELECT
      (SELECT count(*)::int FROM steps s JOIN projects p ON p.id=s.project_id
        WHERE p.settings->>'llmProvider'='chatgpt' AND s.status IN ('queued','running') AND s.key = ANY($1)) AS steps,
      (SELECT count(*)::int FROM methods WHERE status IN ('new','systematizing')) AS methods`, [[...CHATGPT_STEPS]]);
  return r.steps + (process.env.METHODS_LLM_PROVIDER === 'chatgpt' ? r.methods : 0);
}

const PART = 60000;
export async function getTask(id, part = 1) {
  const t = await one(`SELECT t.*, p.title AS production FROM llm_tasks t LEFT JOIN projects p ON p.id=t.project_id WHERE t.id=$1`, [id]);
  if (!t) throw new Error(`There is no task #${id}.`);
  const text = `SYSTEM INSTRUCTIONS:\n${t.system}\n\nREQUEST:\n${t.prompt}`;
  const parts = Math.max(1, Math.ceil(text.length / PART));
  const n = Math.min(Math.max(1, Number(part) || 1), parts);
  return {
    id: Number(t.id), status: t.status, kind: t.kind, operation: t.operation, production: t.production || (t.step === 'systematize' ? 'Method Archive' : null), step: t.step,
    part: n, parts, text: text.slice((n - 1) * PART, n * PART),
    how_to_answer: t.kind === 'research'
      ? 'Research this with web search. Submit result = { "text": your full research notes in prose, "sources": [{ "title": ..., "url": ... }] }.'
      : 'Submit result = a JSON object that matches answer_schema exactly (all required fields; no extra fields). A long answer can be sent in pieces with result_json_part, then finished with final: true.',
    answer_schema: t.kind === 'research' ? RESEARCH_SCHEMA : t.schema,
    ...(parts > 1 ? { note: `This task is long: read all ${parts} parts (part 1 to ${parts}) before answering.` } : {}),
  };
}
const RESEARCH_SCHEMA = { type: 'object', properties: { text: { type: 'string' }, sources: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, url: { type: 'string' } }, required: ['url'] } } }, required: ['text'] };

// result: a JSON object; or result_json_part pieces (appended in order) closed with final: true.
export async function submitTask(id, { result, result_json_part, final = true, worker }) {
  const t = await one('SELECT * FROM llm_tasks WHERE id=$1', [id]);
  if (!t) throw new Error(`There is no task #${id}.`);
  if (t.status !== 'waiting') throw new Error(`Task #${id} is ${t.status}, not waiting; nothing to do.`);
  worker = await claimCheck(t, worker);
  let value = result;
  if (result_json_part !== undefined) {
    const draft = t.draft + String(result_json_part);
    if (!final) { await q(`UPDATE llm_tasks SET draft=$2, updated_at=now() WHERE id=$1`, [id, draft]); return { ok: true, received_characters: draft.length, next: 'Send the next piece, then final: true with the last one.' }; }
    try { value = JSON.parse(draft); } catch (e) {
      await q(`UPDATE llm_tasks SET draft='', updated_at=now() WHERE id=$1`, [id]);
      return { ok: false, errors: [`The joined pieces are not valid JSON (${e.message}). The pieces were discarded; send the answer again.`] };
    }
  }
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* checked below */ } }
  if (t.kind === 'research' && typeof value === 'string') value = { text: value, sources: [] };
  const { value: clean, errors } = conform(t.kind === 'research' ? RESEARCH_SCHEMA : t.schema, value);
  if (errors.length) {
    await q(`UPDATE llm_tasks SET draft='', rejections=rejections+1, updated_at=now() WHERE id=$1`, [id]);
    return { ok: false, errors: errors.slice(0, 30), fix: 'Correct these and submit the whole answer again.' };
  }
  if (t.kind === 'research') clean.sources = (clean.sources || []).filter((s) => s.url);
  const won = await one(`UPDATE llm_tasks SET status='done', result=$2, draft='', done_by=$3, claimed_until=NULL, done_at=now(), result_chars=$4, claimed_at=COALESCE(claimed_at, now()), updated_at=now() WHERE id=$1 AND status='waiting' RETURNING id`, [id, JSON.stringify(clean), worker, JSON.stringify(clean).length]);
  if (!won) throw new Error(`Task #${id} was finished by someone else a moment ago; nothing to do.`);
  // Kept in the cost ledger at $0, so the production's costs page shows ChatGPT's work too.
  await q(`INSERT INTO costs (project_id, step, provider, operation, units, unit, usd, estimated, detail) VALUES ($1,$2,'chatgpt',$3,$4,'characters',0,false,$5)`,
    [t.project_id, t.step, t.operation, JSON.stringify(clean).length, JSON.stringify({ task: t.id })]).catch(() => {});
  if (t.project_id) await log(t.project_id, `ChatGPT finished task #${id} (${t.operation}).`);
  await resume(t);
  return { ok: true, message: `Task #${id} accepted. Its step is running again; list the waiting tasks to see what it needs next.` };
}

export async function releaseTask(id, reason = '', worker) {
  const cur = await one('SELECT * FROM llm_tasks WHERE id=$1', [id]);
  if (!cur || cur.status !== 'waiting') throw new Error(`Task #${id} is not waiting.`);
  worker = await claimCheck(cur, worker);
  const t = await one(`UPDATE llm_tasks SET status='released', note=$2, done_by=$3, claimed_until=NULL, done_at=now(), updated_at=now() WHERE id=$1 AND status='waiting' RETURNING *`, [id, String(reason).slice(0, 1000), worker]);
  if (!t) throw new Error(`Task #${id} is not waiting.`);
  if (t.project_id) await log(t.project_id, `ChatGPT handed task #${id} back to Anthropic${reason ? `: ${reason}` : ''}.`, 'warn');
  await resume(t);
  return { ok: true, message: `Task #${id} handed back; Anthropic will do it.` };
}
