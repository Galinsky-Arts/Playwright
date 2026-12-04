// The MCP endpoint ChatGPT connects to (Streamable HTTP transport, answering each POST
// with JSON). It lets a ChatGPT workspace agent do Playwright's language-model work:
// list the waiting tasks, read one, submit the result, or hand it back to Anthropic.
//
// Address: https://<site>/mcp/<MCP_SECRET>   (for ChatGPT's "No authentication" option)
//      or: https://<site>/mcp with the header  Authorization: Bearer <MCP_SECRET>
// The endpoint is switched off until MCP_SECRET is set (at least 24 characters).
import crypto from 'node:crypto';
import express from 'express';
import { many, one, q } from './db.js';
import { listTasks, getTask, submitTask, releaseTask, workPending, claimTask } from './providers/chatgpt.js';
import { accessTokenOk, baseUrl } from './oauth.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `Playwright turns texts into radio plays and audiobooks. Productions set to use ChatGPT wait for ChatGPT to do their writing work. Several ChatGPT accounts may share this work, so always use your worker name (given in your instructions, e.g. "account-3") and work one claimed task at a time.
Work loop: call claim_next_task with your worker name. If it returns a task: read every part (get_task with part 2, 3... when parts > 1), do exactly what it asks (for a research task, use web search), then call submit_task_result with your worker name and a result matching answer_schema. If the result is rejected, fix the listed errors and submit again. Then claim the next task. Stop when claim_next_task returns no task, or when you have finished the number of tasks your instructions allow for one run. If you cannot do a task, call release_task and Anthropic will do it.
Rating playwrights: read get_rating_rubric, page through list_playwrights_to_rate, research each playwright (web search; cite every material claim) and save each with rate_playwright.`;

const TOOLS = [
  {
    name: 'claim_next_task',
    title: 'Claim the next task',
    description: 'Claims the next waiting task for you (one at a time; the claim lasts 50 minutes and no other worker can take it) and returns it, with its request and the schema the answer must match. Tasks are shared fairly: it comes from the production that has waited longest. If nothing is waiting but a production is about to ask, it waits up to wait_seconds.',
    inputSchema: { type: 'object', properties: { worker: { type: 'string', description: 'Your worker name, e.g. "account-3"; use the same one on every call.' }, wait_seconds: { type: 'integer', description: 'How long to wait for new work when none is waiting yet (0-25, default 20).' } }, required: ['worker'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_waiting_tasks',
    title: 'List waiting tasks',
    description: 'Lists the waiting tasks, oldest first, and which worker has claimed each (for an overview; to take work, use claim_next_task). If none are waiting but a production is about to ask for more, it waits up to wait_seconds.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'At most this many (default 20).' }, wait_seconds: { type: 'integer', description: 'How long to wait for new work when none is waiting yet (0-25, default 20).' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_task',
    title: 'Read a task',
    description: 'Returns a task\'s instructions and request, the JSON schema the answer must match, and how to answer. Long tasks come in parts: read every part.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'integer' }, part: { type: 'integer', description: 'Which part to read (default 1).' } }, required: ['task_id'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'submit_task_result',
    title: 'Submit a task\'s result',
    description: 'Submits the answer to a task. Send result as a JSON object matching the task\'s answer_schema. For a very long answer, send the JSON text in pieces with result_json_part and final: false, and the last piece with final: true. A rejected answer comes back with the errors to fix.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'integer' },
        worker: { type: 'string', description: 'Your worker name (the one you claimed the task with).' },
        result: { type: 'object', description: 'The answer, matching answer_schema.' },
        result_json_part: { type: 'string', description: 'A piece of the answer\'s JSON text, for answers too long to send at once.' },
        final: { type: 'boolean', description: 'With result_json_part: true on the last piece (default true).' },
      },
      required: ['task_id'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'release_task',
    title: 'Hand a task back',
    description: 'Hands a task you cannot do back to Playwright, which then has Anthropic do it (at a cost). Say why.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'integer' }, reason: { type: 'string' }, worker: { type: 'string', description: 'Your worker name.' } }, required: ['task_id', 'reason'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_playwrights_to_rate',
    title: 'List playwrights to rate',
    description: 'Lists the playwrights in the Method Archive with their current rating, if any (Historical Impact, Commercial Success and the overall 1–100 rating). Use the exact names it gives when you call rate_playwright. Read get_rating_rubric first.',
    inputSchema: { type: 'object', properties: {
      unrated_only: { type: 'boolean', description: 'Only playwrights with no rating yet (default true).' },
      limit: { type: 'integer', description: 'At most this many (default 50, at most 500).' },
      offset: { type: 'integer', description: 'Skip this many (for paging).' },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_rating_rubric',
    title: 'Get the rating rubric',
    description: 'The rubric for rating playwrights: Historical Impact (70%) and Commercial Success (30%), their factors and anchors, and what evidence to record.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'rate_playwright',
    title: 'Rate a playwright',
    description: 'Saves (or replaces) one playwright\'s rating, following get_rating_rubric. Give each component as a single score, a range [low, high] where the evidence supports only a range, or its factor points (each a number or [low, high]). Playwright computes the overall rating (70% impact + 30% commercial) and returns the published line, e.g. "Overall 89/100 · Impact 95 · Commercial 75 · High confidence".',
    inputSchema: { type: 'object', properties: {
      playwright: { type: 'string', description: 'Exact name as list_playwrights_to_rate gives it.' },
      impact: { type: 'object', description: 'Historical Impact, 0–100.', properties: {
        score: { type: 'number' }, range: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        factors: { type: 'object', description: 'consequence 0–40, scale 0–25, contribution 0–25, durability 0–10; each a number or [low, high].', properties: { consequence: {}, scale: {}, contribution: {}, durability: {} } },
        notes: { type: 'string' } } },
      commercial: { type: 'object', description: 'Commercial Success, 0–100.', properties: {
        score: { type: 'number' }, range: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        factors: { type: 'object', description: 'paid_demand 0–50, sustained_demand 0–30, new_markets 0–20; each a number or [low, high].', properties: { paid_demand: {}, sustained_demand: {}, new_markets: {} } },
        raw_figures: { type: 'string', description: 'Attendance, grosses, runs, licences, with market and funding context.' },
        notes: { type: 'string' } } },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      summary: { type: 'string', description: 'Two sentences naming the strongest evidence.' },
      key_works: { type: 'array', items: { type: 'string' }, description: 'The works that drove the commercial performance and the works that caused documented change.' },
      influence_note: { type: 'string', description: 'Influence on other playwrights (kept separate from the impact score unless it changed how an institution or field operated).' },
      evidence: { type: 'array', items: { type: 'object', properties: {
        kind: { type: 'string', enum: ['impact', 'commercial'] }, claim: { type: 'string' }, source: { type: 'string' },
        date: { type: 'string' }, geography: { type: 'string' }, explanation: { type: 'string' } }, required: ['kind', 'claim', 'source'] } },
      worker: { type: 'string', description: 'Your worker name.' },
      second_review: { type: 'boolean', description: 'True when this is a second reviewer\'s rating replacing the first.' },
    }, required: ['playwright', 'impact', 'commercial', 'confidence', 'summary', 'evidence'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_productions',
    title: 'List productions',
    description: 'Lists the productions: their status, which language model they use, the step they are on, and how many tasks are waiting.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callTool(name, a = {}) {
  switch (name) {
    case 'list_waiting_tasks': {
      const limit = Math.min(100, Math.max(1, Number(a.limit) || 20));
      const wait = Math.min(25, Math.max(0, a.wait_seconds === undefined ? 20 : Number(a.wait_seconds) || 0));
      const until = Date.now() + wait * 1000;
      let tasks = await listTasks(limit);
      let coming = await workPending();
      while (!tasks.length && coming && Date.now() < until) {
        await sleep(2000);
        tasks = await listTasks(limit);
        coming = await workPending();
      }
      return {
        tasks: tasks.map((t) => ({ task_id: Number(t.id), kind: t.kind, operation: t.operation, production: t.production || (t.step === 'systematize' ? 'Method Archive' : null), step: t.step, characters: Number(t.characters), waiting_since: t.created_at, claimed_by: t.claimed_by || null })),
        more_work_coming: !tasks.length && coming > 0,
        next: tasks.length ? 'Call get_task for each task, oldest first.' : coming ? 'A production is still working; call list_waiting_tasks again.' : 'Nothing is waiting. You are done for now.',
      };
    }
    case 'claim_next_task': {
      const wait = Math.min(25, Math.max(0, a.wait_seconds === undefined ? 20 : Number(a.wait_seconds) || 0));
      const until = Date.now() + wait * 1000;
      let r = await claimTask(a.worker);
      while (!r.task && !r.note && Date.now() < until && await workPending()) { await sleep(2000); r = await claimTask(a.worker); }
      if (r.task) return r;
      const coming = !r.note && await workPending() > 0;
      return { task: null, more_work_coming: coming, note: r.note || (coming ? 'A production is still working; call claim_next_task again.' : 'Nothing is waiting for you. You are done for now.') };
    }
    case 'get_task': return getTask(Number(a.task_id), a.part);
    case 'submit_task_result': {
      if (a.result === undefined && a.result_json_part === undefined) throw new Error('Send result (a JSON object) or result_json_part.');
      return submitTask(Number(a.task_id), { result: a.result, result_json_part: a.result_json_part, final: a.final !== false, worker: a.worker });
    }
    case 'release_task': return releaseTask(Number(a.task_id), a.reason, a.worker);
    case 'get_rating_rubric': { const R = await import('./ratings.js'); return { rubric: R.RUBRIC, weights: R.WEIGHTS, factors: R.FACTORS }; }
    case 'list_playwrights_to_rate': {
      const R = await import('./ratings.js');
      const limit = Math.min(500, Math.max(1, Number(a.limit) || 50)), offset = Math.max(0, Number(a.offset) || 0);
      const unrated = a.unrated_only !== false;
      const rows = await many(`SELECT playwright, max(rating::text)::jsonb AS rating, count(*)::int AS methods FROM methods
                               GROUP BY playwright ${unrated ? 'HAVING bool_and(rating IS NULL)' : ''} ORDER BY lower(playwright) LIMIT $1 OFFSET $2`, [limit, offset]);
      const left = await one(`SELECT count(*)::int AS n FROM (SELECT 1 FROM methods GROUP BY lower(playwright) HAVING bool_and(rating IS NULL)) x`);
      return { playwrights: rows.map((r) => ({ playwright: r.playwright, rating: r.rating ? R.ratingLine(r.rating) : null })), unrated_left: left.n,
        next: unrated ? (left.n ? 'Rate these, then call again with offset 0 (rated playwrights leave this list).' : 'Every playwright is rated.') : rows.length === limit ? `Call again with offset ${offset + limit}.` : 'That is the end of the list.' };
    }
    case 'rate_playwright': { const { saveRating } = await import('./ratings.js'); return saveRating({ ...a, reviewer: a.worker }); }
    case 'list_productions': {
      const rows = await many(`SELECT p.id, p.title, p.status, COALESCE(p.settings->>'llmProvider','anthropic') AS language_model,
                                 (SELECT s.key || ': ' || s.status || COALESCE(' — ' || NULLIF(s.message,''), '') FROM steps s WHERE s.project_id=p.id AND s.status NOT IN ('done','skipped') ORDER BY s.ord LIMIT 1) AS current_step,
                                 (SELECT count(*)::int FROM llm_tasks t WHERE t.project_id=p.id AND t.status='waiting') AS waiting_tasks
                               FROM projects p ORDER BY p.id DESC LIMIT 50`);
      return { productions: rows.map((r) => ({ ...r, id: Number(r.id) })) };
    }
    default: { const e = new Error(`Unknown tool ${name}`); e.code = -32602; throw e; }
  }
}

// Every tool call goes into the run log (the ChatGPT page). Calls without a worker name
// (get_task) are put down to whoever holds the task's claim.
function logCall(tool, a, out, ok, started, note) {
  const taskId = Number(a.task_id) || Number(out?.task?.id) || null;
  (async () => {
    let worker = a.worker ? String(a.worker).trim().slice(0, 60) : null;
    if (!worker && taskId) worker = (await one('SELECT claimed_by FROM llm_tasks WHERE id=$1', [taskId]))?.claimed_by || null;
    await q(`INSERT INTO mcp_calls (worker, tool, task_id, ok, ms, note) VALUES ($1,$2,$3,$4,$5,$6)`,
      [worker, tool, taskId, ok, Date.now() - started, String(note || '').slice(0, 500)]);
  })().catch((e) => console.error('mcp log', e.message));
}

async function handle(msg) {
  const { id, method, params = {} } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return id === undefined ? null : fail(-32600, 'Invalid request');
  if (id === undefined || id === null) return null; // a notification: nothing to send back
  try {
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'playwright-studio', title: 'Playwright', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        if (!TOOLS.some((t) => t.name === params.name)) return fail(-32602, `Unknown tool: ${params.name}`);
        const started = Date.now(); const a = params.arguments || {};
        try {
          const out = await callTool(params.name, a);
          const isError = out && out.ok === false;
          logCall(params.name, a, out, !isError, started, isError ? (out.errors || []).join('; ') : '');
          return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError });
        } catch (e) {
          logCall(params.name, a, null, false, started, `error: ${e.message}`);
          return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
        }
      }
      case 'resources/list': return reply({ resources: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default: return fail(-32601, `Method not found: ${method}`);
    }
  } catch (e) {
    console.error('mcp', method, e);
    return fail(-32603, 'Internal error');
  }
}

const secretOk = (got) => {
  const want = process.env.MCP_SECRET || '';
  if (want.length < 24 || typeof got !== 'string' || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
};

export const mcp = express.Router();
// Access: the secret address, or a bearer token that is either MCP_SECRET or an OAuth access
// token (src/oauth.js). Without one, the answer points the client to the OAuth sign-in.
async function endpoint(req, res) {
  let ok;
  if (req.params.secret !== undefined) ok = secretOk(req.params.secret);
  else {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    ok = secretOk(bearer) || await accessTokenOk(bearer);
  }
  if (!ok) {
    res.set('WWW-Authenticate', `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource", scope="playwright"`);
    return res.status(401).json({ error: 'unauthorized', error_description: 'Sign in with OAuth (see the WWW-Authenticate header).' });
  }
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').json({ error: 'Use POST' });
  const body = req.body;
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map(handle))).filter(Boolean);
  if (!replies.length) return res.status(202).end();
  res.json(batch ? replies : replies[0]);
}
const safe = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error('mcp', e); if (!res.headersSent) res.status(500).json({ error: 'server_error' }); });
mcp.all('/mcp', safe(endpoint));
mcp.all('/mcp/:secret', safe(endpoint));
