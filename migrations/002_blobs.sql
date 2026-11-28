-- Audio files are stored in the database so they survive restarts on hosts without a disk.
CREATE TABLE IF NOT EXISTS blobs (
  key         TEXT PRIMARY KEY,
  mime        TEXT NOT NULL,
  bytes       INT NOT NULL,
  data        BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
