-- Voice actors hired through freelance marketplaces (Freelancer.com first) to record a
-- reference reading for a character, under a licence to build AI voices from it.
CREATE TABLE IF NOT EXISTS voice_hires (
  id             SERIAL PRIMARY KEY,
  platform       TEXT NOT NULL DEFAULT 'freelancer',
  project_id     INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  character_id   INTEGER REFERENCES characters(id) ON DELETE SET NULL,
  role           TEXT NOT NULL,              -- e.g. "African American woman, about 60, rural central Alabama"
  sex            TEXT,
  age            INTEGER,
  accent         TEXT,
  title          TEXT NOT NULL,
  description    TEXT NOT NULL,              -- the job post, licence included
  script         TEXT NOT NULL,              -- what the actor reads (about three minutes)
  licence        TEXT NOT NULL,              -- the exact licence the actor agrees to
  budget_min     NUMERIC NOT NULL DEFAULT 40,
  budget_max     NUMERIC NOT NULL DEFAULT 120,
  currency       TEXT NOT NULL DEFAULT 'USD',
  status         TEXT NOT NULL DEFAULT 'draft', -- draft, posted, awarded, delivered, voiced, paid, cancelled
  platform_project_id BIGINT,
  url            TEXT,
  bids           JSONB NOT NULL DEFAULT '[]',
  awarded_bid    JSONB,
  milestone_id   BIGINT,
  deliveries     JSONB NOT NULL DEFAULT '[]', -- [{path, filename, received_at}]
  voice_id       INTEGER REFERENCES voices(id) ON DELETE SET NULL,
  actor_name     TEXT,                        -- the actor's full name, for the credits
  log            JSONB NOT NULL DEFAULT '[]',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_hires_status ON voice_hires (status);
