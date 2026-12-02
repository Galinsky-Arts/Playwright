// A small OAuth 2.1 authorization server for the MCP endpoint, so ChatGPT can connect with
// "OAuth" (needed for a workspace agent's shared, agent-owned connection).
//
// How it goes: ChatGPT reads the discovery documents, registers itself (dynamic client
// registration), and sends the person setting it up to /oauth/authorize. They approve with
// the site password (or are already logged in to the site). ChatGPT then exchanges the code
// (with PKCE) for an access token (1 hour) and a refresh token (1 year), and renews the
// access token by itself, so scheduled runs keep working with nobody present.
// Only hashes of codes and tokens are stored. The MCP_SECRET address keeps working too.
import crypto from 'node:crypto';
import express from 'express';
import { one, q } from './db.js';
import { config } from './config.js';
import { isAuthed } from './auth.js';

const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 365;
const SCOPE = 'playwright';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const baseUrl = (req) => config.publicUrl || `${req.protocol}://${req.get('host')}`;
const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Is this bearer token a live access token?
export async function accessTokenOk(t) {
  if (!t) return false;
  const r = await one(`SELECT 1 FROM oauth_tokens WHERE token_hash=$1 AND kind='access' AND NOT revoked AND expires_at > now()`, [sha(t)]).catch(() => null);
  return !!r;
}

export const oauth = express.Router();
// Express 4 does not catch errors in async handlers: report them instead of crashing.
const safe = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('oauth', e); if (!res.headersSent) res.status(500).json({ error: 'server_error' }); });
oauth.use('/oauth', express.urlencoded({ extended: false }));

// ---------------------------------------------------------------- discovery
function resourceMeta(req, res) {
  const base = baseUrl(req);
  res.json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'Playwright' });
}
function serverMeta(req, res) {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    scopes_supported: [SCOPE, 'offline_access'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  });
}
oauth.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*'], resourceMeta);
oauth.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/*', '/.well-known/openid-configuration', '/.well-known/openid-configuration/*'], serverMeta);

// ---------------------------------------------------------------- client registration
oauth.post('/oauth/register', safe(async (req, res) => {
  const b = req.body || {};
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u) => typeof u === 'string' && /^https:\/\//.test(u)) : [];
  if (!uris.length) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must list at least one https address' });
  const method = ['client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'none';
  const id = `pw_${token().slice(0, 24)}`;
  const secret = method === 'none' ? null : token();
  await q(`INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, auth_method) VALUES ($1,$2,$3,$4,$5)`,
    [id, secret ? sha(secret) : null, String(b.client_name || '').slice(0, 200), JSON.stringify(uris), method]);
  res.status(201).json({
    client_id: id, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}), client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: b.client_name || '', redirect_uris: uris, token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: SCOPE,
  });
}));

// ---------------------------------------------------------------- authorize (the approval page)
async function checkRequest(p) {
  if (p.response_type !== 'code') return 'response_type must be code';
  const c = await one('SELECT * FROM oauth_clients WHERE id=$1', [String(p.client_id || '')]);
  if (!c) return 'unknown client';
  if (!c.redirect_uris.includes(p.redirect_uri)) return 'this redirect address was not registered';
  if (!p.code_challenge || (p.code_challenge_method || 'S256') !== 'S256') return 'PKCE (S256) is required';
  return { client: c };
}
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f6f4ef;color:#222;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{background:#fff;border-radius:14px;box-shadow:0 4px 24px #0002;padding:28px;max-width:420px;width:calc(100% - 32px)}h1{font-size:20px;margin:0 0 10px}
input{width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #bbb;border-radius:8px;margin:8px 0 14px}button{width:100%;padding:11px;font:inherit;font-weight:600;border:0;border-radius:8px;background:#222;color:#fff;cursor:pointer}
.err{color:#b00020}.small{font-size:13px;color:#666}</style></head><body><div class="card">${body}</div></body></html>`;

oauth.get('/oauth/authorize', safe(async (req, res) => {
  const r = await checkRequest(req.query);
  if (typeof r === 'string') return res.status(400).send(page('Playwright', `<h1>Cannot connect</h1><p class="err">${esc(r)}</p>`));
  res.send(approvePage(req.query, r.client, isAuthed(req)));
}));
function approvePage(p, client, loggedIn, error = '') {
  const hidden = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
    .filter((k) => p[k] !== undefined).map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('');
  return page('Connect to Playwright', `<h1>Connect ${esc(client.name || 'this app')} to Playwright?</h1>
<p>It will be able to take Playwright's waiting writing and research tasks and submit their results. It cannot see or change anything else.</p>
<form method="post" action="/oauth/authorize">${hidden}
${loggedIn ? '' : '<label>Playwright site password<input type="password" name="password" autofocus required></label>'}
${error ? `<p class="err">${esc(error)}</p>` : ''}<button type="submit">Allow</button></form>
<p class="small">Only approve a connection you started yourself.</p>`);
}
oauth.post('/oauth/authorize', safe(async (req, res) => {
  const p = req.body || {};
  const r = await checkRequest(p);
  if (typeof r === 'string') return res.status(400).send(page('Playwright', `<h1>Cannot connect</h1><p class="err">${esc(r)}</p>`));
  const loggedIn = isAuthed(req);
  if (!loggedIn && !(config.sitePassword && sameText(String(p.password || ''), config.sitePassword))) {
    return res.status(401).send(approvePage(p, r.client, false, 'That is not the site password.'));
  }
  const code = token();
  await q(`INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, challenge, scope, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '10 minutes')`,
    [sha(code), r.client.id, p.redirect_uri, p.code_challenge, String(p.scope || SCOPE)]);
  const u = new URL(p.redirect_uri);
  u.searchParams.set('code', code);
  if (p.state !== undefined) u.searchParams.set('state', p.state);
  u.searchParams.set('iss', baseUrl(req));
  res.redirect(302, u.toString());
}));

// ---------------------------------------------------------------- tokens
async function clientFrom(req) {
  const b = req.body || {};
  let id = b.client_id, secret = b.client_secret;
  const h = String(req.headers.authorization || '');
  if (/^Basic /i.test(h)) {
    const [u, s] = Buffer.from(h.slice(6), 'base64').toString().split(':');
    id = decodeURIComponent(u || ''); secret = decodeURIComponent(s || '');
  }
  const c = id ? await one('SELECT * FROM oauth_clients WHERE id=$1', [String(id)]) : null;
  if (!c) return null;
  if (c.secret_hash && !(secret && sameText(sha(secret), c.secret_hash))) return null;
  return c;
}
async function issue(clientId, scope, withRefresh) {
  const access = token();
  await q(`INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at) VALUES ($1,'access',$2,$3, now() + ($4 || ' seconds')::interval)`, [sha(access), clientId, scope, String(ACCESS_SECONDS)]);
  const out = { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, scope };
  if (withRefresh) {
    const refresh = token();
    await q(`INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at) VALUES ($1,'refresh',$2,$3, now() + ($4 || ' days')::interval)`, [sha(refresh), clientId, scope, String(REFRESH_DAYS)]);
    out.refresh_token = refresh;
  }
  // Old, expired access tokens are cleared out as new ones are issued.
  q(`DELETE FROM oauth_tokens WHERE kind='access' AND expires_at < now() - interval '1 day'`).catch(() => {});
  return out;
}
oauth.post('/oauth/token', safe(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const b = req.body || {};
  const bad = (error, d, status = 400) => res.status(status).json({ error, error_description: d });
  const c = await clientFrom(req);
  if (!c) return bad('invalid_client', 'unknown client or wrong secret', 401);
  if (b.grant_type === 'authorization_code') {
    const code = await one(`UPDATE oauth_codes SET used=true WHERE code_hash=$1 AND NOT used AND expires_at > now() RETURNING *`, [sha(b.code || '')]);
    if (!code || code.client_id !== c.id) return bad('invalid_grant', 'the code is invalid, used or expired');
    if (b.redirect_uri && b.redirect_uri !== code.redirect_uri) return bad('invalid_grant', 'redirect_uri does not match');
    const check = crypto.createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
    if (!b.code_verifier || check !== code.challenge) return bad('invalid_grant', 'PKCE check failed');
    return res.json(await issue(c.id, code.scope, true));
  }
  if (b.grant_type === 'refresh_token') {
    const r = await one(`SELECT * FROM oauth_tokens WHERE token_hash=$1 AND kind='refresh' AND NOT revoked AND expires_at > now()`, [sha(b.refresh_token || '')]);
    if (!r || r.client_id !== c.id) return bad('invalid_grant', 'the refresh token is invalid or expired');
    // The refresh token stays the same (not rotated), so a retried request never locks the agent out.
    return res.json({ ...(await issue(c.id, r.scope, false)), refresh_token: b.refresh_token });
  }
  return bad('unsupported_grant_type', 'use authorization_code or refresh_token');
}));
oauth.post('/oauth/revoke', safe(async (req, res) => {
  const c = await clientFrom(req);
  if (c) await q(`UPDATE oauth_tokens SET revoked=true WHERE token_hash=$1 AND client_id=$2`, [sha((req.body || {}).token || ''), c.id]);
  res.status(200).json({});
}));
