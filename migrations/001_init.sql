-- Playwright schema v1

CREATE TABLE IF NOT EXISTS voices (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  provider      TEXT NOT NULL,            -- minimax | fish | elevenlabs | fal_elevenlabs
  provider_voice_id TEXT,                 -- provider's id for the voice
  description   TEXT NOT NULL DEFAULT '', -- how it sounds, used for design + matching
  gender        TEXT, age TEXT, accent TEXT,
  tags          TEXT[] NOT NULL DEFAULT '{}',
  settings      JSONB NOT NULL DEFAULT '{}', -- default speed / pitch / emotion etc.
  sample_path   TEXT,                     -- preview audio in storage
  origin        TEXT NOT NULL DEFAULT 'designed', -- designed | cloned | library | stock
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The character bank: characters keep their voice across projects.
CREATE TABLE IF NOT EXISTS characters (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  work          TEXT NOT NULL DEFAULT '',  -- title of the work they come from ('' = generic, e.g. Narrator)
  description   TEXT NOT NULL DEFAULT '',  -- who they are
  voice_brief   TEXT NOT NULL DEFAULT '',  -- what they should sound like
  voice_id      BIGINT REFERENCES voices(id) ON DELETE SET NULL,
  performance   JSONB NOT NULL DEFAULT '{}', -- default delivery: speed, pitch, intensity
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS characters_work_name ON characters (lower(work), lower(name));

CREATE TABLE IF NOT EXISTS projects (
  id            BIGSERIAL PRIMARY KEY,
  title         TEXT NOT NULL DEFAULT 'Untitled',
  kind          TEXT NOT NULL CHECK (kind IN ('audiobook','radio_play')),
  prompt        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'draft', -- draft | running | waiting | done | failed | paused
  settings      JSONB NOT NULL DEFAULT '{}',   -- step modes, providers, intensity, email ...
  source        JSONB NOT NULL DEFAULT '{}',   -- {origin, url, title, author, text}
  research      JSONB NOT NULL DEFAULT '{}',
  plan          JSONB NOT NULL DEFAULT '{}',   -- adaptation notes: edits made, scene list
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS project_cast (
  project_id    BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  character_id  BIGINT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  role_note     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, character_id)
);

CREATE TABLE IF NOT EXISTS steps (
  project_id    BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  ord           INT NOT NULL,
  mode          TEXT NOT NULL DEFAULT 'auto',    -- auto | manual
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | queued | running | review | done | failed | skipped
  progress      REAL NOT NULL DEFAULT 0,
  message       TEXT NOT NULL DEFAULT '',
  error         TEXT,
  started_at    TIMESTAMPTZ, finished_at TIMESTAMPTZ,
  PRIMARY KEY (project_id, key)
);

-- Every piece of audio on the timeline: a spoken line, a sound effect, a music cue.
CREATE TABLE IF NOT EXISTS clips (
  id            BIGSERIAL PRIMARY KEY,
  project_id    BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq           INT NOT NULL,             -- script order
  scene         INT NOT NULL DEFAULT 0,
  scene_title   TEXT NOT NULL DEFAULT '',
  track         TEXT NOT NULL,            -- voice | sfx | music
  kind          TEXT NOT NULL,            -- line | narration | sfx | music | ambience
  character_id  BIGINT REFERENCES characters(id) ON DELETE SET NULL,
  text          TEXT NOT NULL DEFAULT '', -- spoken text, or prompt for sfx/music
  direction     TEXT NOT NULL DEFAULT '', -- delivery note ("in a furious whisper")
  emotion       TEXT,
  params        JSONB NOT NULL DEFAULT '{}', -- speed, pitch, duration, anchor etc.
  audio_path    TEXT,
  duration_ms   INT,
  start_ms      INT,                      -- placement on timeline (null = auto-layout)
  gain_db       REAL NOT NULL DEFAULT 0,
  fade_in_ms    INT NOT NULL DEFAULT 0,
  fade_out_ms   INT NOT NULL DEFAULT 0,
  locked        BOOLEAN NOT NULL DEFAULT false, -- user positioned it by hand
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | generating | ready | failed
  error         TEXT,
  takes         JSONB NOT NULL DEFAULT '[]', -- earlier takes [{audio_path, duration_ms, at}]
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clips_project ON clips (project_id, seq);

CREATE TABLE IF NOT EXISTS renders (
  id            BIGSERIAL PRIMARY KEY,
  project_id    BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path          TEXT NOT NULL,
  duration_ms   INT,
  bytes         BIGINT,
  emailed_to    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS jobs (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL,
  project_id    BIGINT REFERENCES projects(id) ON DELETE CASCADE,
  payload       JSONB NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed
  attempts      INT NOT NULL DEFAULT 0,
  run_after     TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at     TIMESTAMPTZ,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (status, run_after);

CREATE TABLE IF NOT EXISTS events (
  id            BIGSERIAL PRIMARY KEY,
  project_id    BIGINT REFERENCES projects(id) ON DELETE CASCADE,
  level         TEXT NOT NULL DEFAULT 'info',
  message       TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_project ON events (project_id, id);
