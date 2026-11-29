-- Every paid call, so each production's spending can be seen and capped.
CREATE TABLE IF NOT EXISTS costs (
  id          BIGSERIAL PRIMARY KEY,
  project_id  BIGINT REFERENCES projects(id) ON DELETE SET NULL,
  step        TEXT,
  provider    TEXT NOT NULL,       -- anthropic | fish | fal | minimax | elevenlabs | commons
  operation   TEXT NOT NULL,       -- research | script | speech | voice_design | music | sfx ...
  units       DOUBLE PRECISION NOT NULL DEFAULT 0,
  unit        TEXT NOT NULL DEFAULT '',  -- tokens | bytes | seconds | requests
  usd         DOUBLE PRECISION NOT NULL DEFAULT 0,
  estimated   BOOLEAN NOT NULL DEFAULT true,
  detail      JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS costs_project ON costs (project_id, created_at);
