-- Playwright ratings: Historical Impact (70%) and Commercial Success (30%), combined into
-- one 1–100 rating per playwright (see src/ratings.js). Kept on every method of that
-- playwright; rating_overall is the number used for ranking and filtering.
ALTER TABLE methods ADD COLUMN IF NOT EXISTS rating JSONB;
ALTER TABLE methods ADD COLUMN IF NOT EXISTS rating_overall NUMERIC;
ALTER TABLE methods ADD COLUMN IF NOT EXISTS rated_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS methods_rating_overall ON methods (rating_overall DESC NULLS LAST);

-- App-wide preferences (e.g. the default playwright filter for method suggestions).
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
