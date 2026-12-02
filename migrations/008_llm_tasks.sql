-- Language-model work handed to ChatGPT through the MCP endpoint (src/mcp.js) instead of
-- being sent to Anthropic. A production (or the Method Archive) that uses ChatGPT parks a
-- task here and waits; ChatGPT reads it, does the work and submits the result; the waiting
-- step then runs again and finds its answer here. See src/providers/chatgpt.js.
CREATE TABLE IF NOT EXISTS llm_tasks (
  id          BIGSERIAL PRIMARY KEY,
  hash        TEXT NOT NULL UNIQUE,          -- the request's fingerprint: same request, same task
  project_id  BIGINT REFERENCES projects(id) ON DELETE CASCADE,
  step        TEXT,                          -- the production step (or 'systematize')
  kind        TEXT NOT NULL,                 -- structured | research
  operation   TEXT NOT NULL DEFAULT '',
  system      TEXT NOT NULL DEFAULT '',
  prompt      TEXT NOT NULL,
  schema      JSONB,                         -- the JSON schema a structured result must match
  resume      JSONB NOT NULL DEFAULT '{}',   -- what to run again once answered
  status      TEXT NOT NULL DEFAULT 'waiting', -- waiting | done | released | stale
  result      JSONB,
  draft       TEXT NOT NULL DEFAULT '',      -- a long answer sent in parts, joined here
  note        TEXT NOT NULL DEFAULT '',
  -- Several ChatGPT accounts can work the queue: a task is claimed by one of them for a
  -- while, so no two do the same work (see claimTask in src/providers/chatgpt.js).
  claimed_by    TEXT,
  claimed_until TIMESTAMPTZ,
  done_by       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_tasks_waiting ON llm_tasks (status, id);
CREATE INDEX IF NOT EXISTS llm_tasks_project ON llm_tasks (project_id, step);
