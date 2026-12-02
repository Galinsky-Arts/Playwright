-- Every change in a production step's state, with its time, for the Monitor page's
-- timelines: running (Playwright working), waiting_llm (waiting for ChatGPT; task_id says
-- which task), review (waiting for you), done, failed. Productions made before this
-- table existed are rebuilt from their activity log instead.
CREATE TABLE IF NOT EXISTS step_events (
  id          BIGSERIAL PRIMARY KEY,
  project_id  BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  step        TEXT NOT NULL,
  state       TEXT NOT NULL,
  task_id     BIGINT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS step_events_project ON step_events (project_id, at);
