// The Monitor page's data: a timeline per production (what ran when, and when nothing ran
// because the production was waiting), and statistics across productions and ChatGPT agents.
//
// A production's timeline is built from its step_events (each change in a step's state);
// productions made before that table existed are rebuilt from their activity log. Time a
// step spends waiting for ChatGPT is split using the task's own times: waiting in the queue
// (created until claimed) and ChatGPT working (claimed until submitted).
import express from 'express';
import { many, one } from './db.js';
import { STEP_DEFS, stepsFor } from './pipeline/steps.js';

// Segment kinds, shown in this order and colour on the page.
export const KINDS = ['playwright', 'chatgpt', 'queue', 'worker', 'you'];
const ACTIVE = new Set(['running', 'waiting_llm', 'worker', 'review']);

// Older productions: the same state changes, read from the activity log.
function eventsFromLog(logRows, tasks) {
  const labels = Object.entries(STEP_DEFS).map(([key, d]) => [key, d.label]).sort((a, b) => b[1].length - a[1].length);
  const taskStep = new Map(tasks.map((t) => [Number(t.id), t.step]));
  const out = [];
  for (const r of logRows) {
    const m = String(r.message);
    const w = /^Waiting for ChatGPT to do task #(\d+)/.exec(m);
    if (w) { const step = taskStep.get(Number(w[1])); if (step) out.push({ step, state: 'waiting_llm', task_id: Number(w[1]), at: r.created_at }); continue; }
    const hit = labels.find(([, label]) => m.startsWith(`${label}:`) || m.startsWith(`${label} failed:`));
    if (!hit) continue;
    const [step, label] = hit;
    const rest = m.slice(label.length);
    const state = rest.startsWith(' failed:') ? 'failed' : rest === ': started.' ? 'running' : rest === ': ready for your review.' ? 'review' : 'done';
    out.push({ step, state, task_id: null, at: r.created_at });
  }
  return out;
}

const T = (d) => new Date(d).getTime();
function push(segs, s) { if (s.end > s.start) segs.push(s); }

// Builds one production's timeline.
export async function timeline(projectId) {
  const project = await one('SELECT id, title, kind, status, settings, created_at, updated_at FROM projects WHERE id=$1', [projectId]);
  if (!project) return null;
  const [stepRows, evRows, tasks] = await Promise.all([
    many('SELECT key, ord, status FROM steps WHERE project_id=$1 ORDER BY ord', [projectId]),
    many('SELECT step, state, task_id, at FROM step_events WHERE project_id=$1 ORDER BY at, id', [projectId]),
    many('SELECT id, step, operation, status, created_at, claimed_at, done_at, done_by, rejections FROM llm_tasks WHERE project_id=$1 ORDER BY id', [projectId]),
  ]);
  // Recorded step events where they exist; the activity log for any time before the first one
  // (productions that were already under way when step events began to be recorded).
  const firstAt = evRows.length ? T(evRows[0].at) : Infinity;
  const fromLog = eventsFromLog(await many('SELECT message, created_at FROM events WHERE project_id=$1 ORDER BY id', [projectId]), tasks)
    .filter((e) => T(e.at) < firstAt);
  const events = [...fromLog, ...evRows];
  const source = !evRows.length ? 'log' : fromLog.length ? 'mixed' : 'events';
  const now = Date.now();
  const taskById = new Map(tasks.map((t) => [Number(t.id), t]));
  const segs = []; const marks = [];
  const byStep = new Map();
  for (const e of events) { if (!byStep.has(e.step)) byStep.set(e.step, []); byStep.get(e.step).push(e); }
  for (const [step, list] of byStep) {
    list.forEach((e, i) => {
      const t0 = T(e.at);
      const t1 = i + 1 < list.length ? T(list[i + 1].at) : ACTIVE.has(e.state) ? now : t0;
      if (e.state === 'failed') { marks.push({ step, kind: 'failed', at: t0 }); return; }
      if (e.state === 'running') return push(segs, { step, kind: 'playwright', start: t0, end: t1 });
      if (e.state === 'worker') return push(segs, { step, kind: 'worker', start: t0, end: t1 });
      if (e.state === 'review') return push(segs, { step, kind: 'you', start: t0, end: t1 });
      if (e.state === 'waiting_llm') {
        const t = taskById.get(Number(e.task_id));
        const claimed = t?.claimed_at ? Math.min(Math.max(T(t.claimed_at), t0), t1) : t1;
        const done = t?.done_at ? Math.min(Math.max(T(t.done_at), claimed), t1) : t1;
        const info = t ? { task: Number(t.id), operation: t.operation, worker: t.done_by || null, rejections: t.rejections } : {};
        push(segs, { step, kind: 'queue', start: t0, end: claimed, ...info });
        push(segs, { step, kind: 'chatgpt', start: claimed, end: done, ...info });
        push(segs, { step, kind: 'playwright', start: done, end: t1, ...info }); // picking the step up again
      }
    });
  }
  segs.sort((a, b) => a.start - b.start);
  const start = segs.length ? Math.min(...segs.map((s) => s.start)) : T(project.created_at);
  const end = segs.length ? Math.max(...segs.map((s) => s.end), ...marks.map((m) => m.at)) : start;
  // Idle: nothing working (neither Playwright nor ChatGPT) between the first and last activity.
  const busy = segs.filter((s) => s.kind === 'playwright' || s.kind === 'chatgpt').map((s) => [s.start, s.end]).sort((a, b) => a[0] - b[0]);
  const idle = []; let cursor = start;
  for (const [a, b] of busy) { if (a > cursor) idle.push({ start: cursor, end: a }); cursor = Math.max(cursor, b); }
  if (end > cursor) idle.push({ start: cursor, end });
  const keys = stepRows.length ? stepRows.map((s) => s.key) : stepsFor(project.kind, project.settings?.mode);
  return {
    project: { id: Number(project.id), title: project.title, status: project.status },
    steps: keys.map((key) => ({ key, label: STEP_DEFS[key]?.label || key, status: stepRows.find((s) => s.key === key)?.status || '' })),
    segments: segs, marks, idle, start, end, now, source,
  };
}

// Time per step and kind, in seconds.
export function stepTotals(tl) {
  const out = {};
  for (const s of tl.segments) {
    const o = (out[s.step] ||= Object.fromEntries(KINDS.map((k) => [k, 0])));
    o[s.kind] += (s.end - s.start) / 1000;
  }
  return out;
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error('monitor', e); res.status(500).json({ error: e.message }); });
export const monitor = express.Router();

monitor.get('/projects/:id/timeline', wrap(async (req, res) => {
  const tl = await timeline(Number(req.params.id));
  if (!tl) return res.status(404).json({ error: 'No such production' });
  res.json({ ...tl, totals: stepTotals(tl) });
}));

monitor.get('/monitor', wrap(async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  const since = `${days} days`;
  const projects = await many(`SELECT id, title, status, settings->>'llmProvider' AS llm, updated_at FROM projects
                               WHERE updated_at > now() - $1::interval OR id IN (SELECT DISTINCT project_id FROM step_events WHERE at > now() - $1::interval)
                               ORDER BY updated_at DESC LIMIT 40`, [since]);
  // Average time per step across these productions (each production counts once per step it reached).
  const sums = {}; const counts = {};
  for (const p of projects) {
    const tl = await timeline(Number(p.id));
    if (!tl) continue;
    for (const [step, o] of Object.entries(stepTotals(tl))) {
      const s = (sums[step] ||= Object.fromEntries(KINDS.map((k) => [k, 0])));
      for (const k of KINDS) s[k] += o[k];
      counts[step] = (counts[step] || 0) + 1;
    }
  }
  const order = Object.keys(STEP_DEFS);
  const stepAverages = Object.keys(sums).sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((step) => ({
    step, label: STEP_DEFS[step]?.label || step, n: counts[step],
    ...Object.fromEntries(KINDS.map((k) => [k, sums[step][k] / counts[step]])),
  }));
  const [tasks, runs] = await Promise.all([
    many(`SELECT t.id, t.project_id, p.title AS production, t.step, t.operation, t.status, t.created_at, t.claimed_at, t.done_at, t.done_by, t.rejections
          FROM llm_tasks t LEFT JOIN projects p ON p.id=t.project_id
          WHERE t.created_at > now() - $1::interval OR t.status='waiting' ORDER BY t.id`, [since]),
    many(`WITH c AS (
            SELECT worker, at, tool, ok, note,
                   CASE WHEN lag(at) OVER w IS NULL OR at - lag(at) OVER w > interval '20 minutes' THEN 1 ELSE 0 END AS brk
            FROM mcp_calls WHERE worker IS NOT NULL AND at > now() - $1::interval WINDOW w AS (PARTITION BY worker ORDER BY at)),
          r AS (SELECT *, sum(brk) OVER (PARTITION BY worker ORDER BY at) AS run FROM c)
          SELECT worker, min(at) AS started, max(at) AS ended, count(*)::int AS calls,
                 count(*) FILTER (WHERE tool='submit_task_result' AND ok)::int AS tasks_done
          FROM r GROUP BY worker, run ORDER BY started`, [since]),
  ]);
  res.json({ days, projects: projects.map((p) => ({ ...p, id: Number(p.id) })), stepAverages, tasks, runs, now: Date.now() });
}));
