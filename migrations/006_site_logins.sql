-- Passwords for password-protected sites (such as PAM) that research sources link to.
-- The secret is encrypted with a key derived from SESSION_SECRET and never sent to the browser.
CREATE TABLE IF NOT EXISTS site_logins (
  host        TEXT PRIMARY KEY,          -- e.g. pam-em80.onrender.com
  label       TEXT NOT NULL DEFAULT '',
  secret      TEXT NOT NULL,             -- encrypted JSON { gatePassword, token }
  cookie      TEXT,                      -- the last gate cookie, reused until it stops working
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
