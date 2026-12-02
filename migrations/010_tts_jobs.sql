-- Speech made by your own GPU worker (Chatterbox, Dia, Orpheus): the app queues a job and
-- the worker (a Kaggle or Colab notebook, or any machine with a GPU) claims it, speaks it and
-- sends the audio back. See src/gpuvoices.js and workers/.
CREATE TABLE IF NOT EXISTS tts_jobs (
  id          BIGSERIAL PRIMARY KEY,
  engine      TEXT NOT NULL,                 -- chatterbox | dia | orpheus
  kind        TEXT NOT NULL DEFAULT 'clip',  -- clip | audition
  clip_id     BIGINT REFERENCES clips(id) ON DELETE CASCADE,
  voice_id    BIGINT REFERENCES voices(id) ON DELETE SET NULL,
  step_key    TEXT,
  relayout    BOOLEAN NOT NULL DEFAULT false,
  voice       JSONB NOT NULL DEFAULT '{}',   -- what the worker needs: reference, transcript, or stock name
  line        JSONB NOT NULL DEFAULT '{}',   -- text, direction, emotion, params
  status      TEXT NOT NULL DEFAULT 'queued', -- queued | claimed | done | failed
  worker      TEXT,
  claimed_at  TIMESTAMPTZ,
  attempts    INT NOT NULL DEFAULT 0,
  result_path TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tts_jobs_open ON tts_jobs (status, created_at) WHERE status IN ('queued', 'claimed');
CREATE UNIQUE INDEX IF NOT EXISTS tts_jobs_one_per_clip ON tts_jobs (clip_id) WHERE status IN ('queued', 'claimed') AND clip_id IS NOT NULL;
