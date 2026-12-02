-- Run log for the ChatGPT agents (the ChatGPT page): when each task was claimed and
-- finished, how often its answer was rejected, and every MCP tool call with its timing,
-- so runs and capacity per agent can be measured.
ALTER TABLE llm_tasks ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE llm_tasks ADD COLUMN IF NOT EXISTS done_at TIMESTAMPTZ;
ALTER TABLE llm_tasks ADD COLUMN IF NOT EXISTS rejections INT NOT NULL DEFAULT 0;
ALTER TABLE llm_tasks ADD COLUMN IF NOT EXISTS result_chars INT;

CREATE TABLE IF NOT EXISTS mcp_calls (
  id       BIGSERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  worker   TEXT,                 -- the agent's worker name (account-1 ...), when known
  tool     TEXT NOT NULL,
  task_id  BIGINT,
  ok       BOOLEAN NOT NULL,     -- false: an error, or an answer that was rejected
  ms       INT NOT NULL,         -- time Playwright took to answer the call
  note     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS mcp_calls_worker_at ON mcp_calls (worker, at);
CREATE INDEX IF NOT EXISTS mcp_calls_at ON mcp_calls (at);
