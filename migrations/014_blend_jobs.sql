-- Blended voices: a 'blend' job carries several reference recordings; the worker blends them
-- until no source is recognisable above the threshold and returns the new reference plus
-- the record of each round (which sources, their weights and their recognition).
ALTER TABLE tts_jobs ADD COLUMN IF NOT EXISTS result JSONB;
