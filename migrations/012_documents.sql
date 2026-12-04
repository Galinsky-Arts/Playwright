-- Documents a docudrama is made from: PAM records, primary documents they link to
-- (reports, cables, court filings), and files the user uploads. Full text, page-marked.
CREATE TABLE IF NOT EXISTS project_documents (
  id          BIGSERIAL PRIMARY KEY,
  project_id  BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  origin      TEXT NOT NULL DEFAULT 'link',   -- pam | link | upload | web
  title       TEXT NOT NULL DEFAULT '',
  url         TEXT,
  note        TEXT NOT NULL DEFAULT '',
  pages       INT,
  chars       INT NOT NULL DEFAULT 0,
  text        TEXT NOT NULL DEFAULT '',
  meta        JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS project_documents_project ON project_documents (project_id, id);
