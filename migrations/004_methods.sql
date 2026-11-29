-- The Method Archive: playwrights' writing methods, and the systematised process
-- the app derives from each one to write new plays and books.
CREATE TABLE IF NOT EXISTS methods (
  id          BIGSERIAL PRIMARY KEY,
  playwright  TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL,                 -- the method as written in the archive
  sources     TEXT NOT NULL DEFAULT '',      -- where the playwright explained it
  process     JSONB,                         -- the systematised process (see src/methods.js)
  status      TEXT NOT NULL DEFAULT 'new',   -- new | systematizing | ready | failed
  error       TEXT,
  body_hash   TEXT,                          -- body the process was built from
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS methods_playwright ON methods (lower(playwright));
