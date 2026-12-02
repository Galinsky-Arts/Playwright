-- The Moral Bank: "moral of the story" texts. A moral is drawn on only when it fits
-- a work that is underway (see src/morals.js); most works will use none.
CREATE TABLE IF NOT EXISTS morals (
  id          BIGSERIAL PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',   -- optional short label
  body        TEXT NOT NULL,              -- the moral, exactly as given
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO morals (title, body) VALUES ('Persecution and the stars',
$moral$A man under constant persecution, not matter his nature, can only be motivated by hatred and fury until his enemies are defeated.  Only after the totally destruction of his enemies and the end of his persecution can he be motivated by his natural motivations to bring flourishing and wellbeing to all.  With liberty and justice restored, by the rightful and authorized imprisonment or death of his enemies, can he lift his eyes from the bowels of hell where his enemies now writhe and look again to the stars above.$moral$);
