-- OAuth 2.1 for the MCP endpoint (src/oauth.js): ChatGPT registers itself as a client,
-- the site owner approves it once with the site password, and ChatGPT then holds a
-- long-lived refresh token and short-lived access tokens. Only hashes of codes and
-- tokens are stored.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id            TEXT PRIMARY KEY,
  secret_hash   TEXT,                               -- NULL for public clients (PKCE only)
  name          TEXT NOT NULL DEFAULT '',
  redirect_uris JSONB NOT NULL DEFAULT '[]',
  auth_method   TEXT NOT NULL DEFAULT 'none',       -- none | client_secret_post | client_secret_basic
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash    TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  challenge    TEXT NOT NULL,
  scope        TEXT NOT NULL DEFAULT '',
  expires_at   TIMESTAMPTZ NOT NULL,
  used         BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,                        -- access | refresh
  client_id   TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  scope       TEXT NOT NULL DEFAULT '',
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens (client_id);
