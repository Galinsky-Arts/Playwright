-- Free speech providers whose allowance (or one-time credit) a provider has reported used up.
-- `until` is when it renews: the start of next month for monthly allowances, 'infinity' for one-time credits.
CREATE TABLE IF NOT EXISTS free_tier_state (
  provider  TEXT PRIMARY KEY,
  until     TIMESTAMPTZ NOT NULL,
  reason    TEXT NOT NULL DEFAULT '',
  at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS costs_provider_unit ON costs (provider, unit, created_at);
