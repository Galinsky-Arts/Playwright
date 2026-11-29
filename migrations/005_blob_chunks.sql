-- Large files are stored as separate 4 MB rows. Appending to one bytea value
-- rewrote the whole value on every chunk, leaving hundreds of MB of dead copies.
CREATE TABLE IF NOT EXISTS blob_chunks (
  key   TEXT NOT NULL REFERENCES blobs(key) ON DELETE CASCADE,
  seq   INT NOT NULL,
  data  BYTEA NOT NULL,
  PRIMARY KEY (key, seq)
);
