// Logins for password-protected sites that research sources point at (PAM and the other
// Galinsky sites sit behind a password page at /__gate). The server signs in for itself.
import crypto from 'node:crypto';
import { config } from './config.js';
import { q, one, many } from './db.js';

const UA = 'PlaywrightStudio/0.1 (research sources)';
const key = () => crypto.createHash('sha256').update(`site-logins:${config.sessionSecret}`).digest();

export function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}
export function unseal(s) {
  const [iv, tag, data] = String(s).split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}

export const hostOf = (s) => {
  const t = String(s || '').trim();
  try { return new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`).host.toLowerCase(); } catch { return ''; }
};

export async function listLogins() {
  const rows = await many('SELECT host, label, secret, updated_at FROM site_logins ORDER BY host');
  return rows.map((r) => {
    let s = {}; try { s = unseal(r.secret); } catch { /* key changed */ }
    return { host: r.host, label: r.label, hasPassword: !!s.gatePassword, hasToken: !!s.token, updated_at: r.updated_at };
  });
}

// Blank fields keep what is already saved, so the password never has to be shown again.
export async function saveLogin({ host, label = '', gatePassword = '', token = '' }) {
  const h = hostOf(host);
  if (!h) throw Object.assign(new Error('Give the site address, e.g. pam-em80.onrender.com'), { status: 400 });
  const old = await one('SELECT secret FROM site_logins WHERE host=$1', [h]);
  let prev = {}; try { prev = old ? unseal(old.secret) : {}; } catch { /* replace */ }
  const s = { gatePassword: gatePassword || prev.gatePassword || '', token: token || prev.token || '' };
  if (!s.gatePassword && !s.token) throw Object.assign(new Error('Enter the site password (or an access key).'), { status: 400 });
  await q(`INSERT INTO site_logins (host, label, secret) VALUES ($1,$2,$3)
           ON CONFLICT (host) DO UPDATE SET label=EXCLUDED.label, secret=EXCLUDED.secret, cookie=NULL, updated_at=now()`, [h, label, seal(s)]);
  return h;
}
export const deleteLogin = (host) => q('DELETE FROM site_logins WHERE host=$1', [hostOf(host)]);

async function getLogin(host) {
  const r = await one('SELECT secret, cookie FROM site_logins WHERE host=$1', [host]);
  if (!r) return null;
  try { return { ...unseal(r.secret), cookie: r.cookie }; } catch { return null; }
}

const cookiesFrom = (res) => (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter(Boolean);
const isGated = (res, body = '') => {
  const loc = res.headers.get('location') || '';
  return (res.status >= 300 && res.status < 400 && /__gate|\/login/i.test(loc))
    || (res.status === 401 && /site_locked|log ?in|password/i.test(body))
    || (res.status === 200 && /action="\/__gate|name="password"/i.test(body.slice(0, 20000)) && body.length < 20000);
};

// Sign in through the site's password page and return the cookie it sets.
async function signIn(origin, path, password) {
  const tries = [
    [`${origin}/__gate`, 'application/x-www-form-urlencoded', new URLSearchParams({ password, next: path }).toString()],
    [`${origin}/__gate`, 'application/json', JSON.stringify({ password, next: path })],
    [`${origin}/api/login`, 'application/json', JSON.stringify({ password })],
  ];
  for (const [url, type, body] of tries) {
    try {
      const r = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': type, 'User-Agent': UA }, body, signal: AbortSignal.timeout(60000) });
      const c = cookiesFrom(r);
      if (c.length && r.status < 400) return c.join('; ');
    } catch { /* next way of signing in */ }
  }
  return null;
}

// Fetch a URL, signing in first if its site has a saved login. Follows redirects itself so
// the cookie goes along. Returns { status, type, body, url }.
export async function fetchWithLogin(url, { timeout = 60000, headers: extra = {} } = {}) {
  const host = hostOf(url);
  const login = host ? await getLogin(host) : null;
  let cookie = login?.cookie || '';
  const get = async (u) => {
    let cur = u;
    for (let hop = 0; hop < 6; hop++) {
      const h = { 'User-Agent': UA, Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5', ...extra };
      if (cookie && hostOf(cur) === host) h.Cookie = cookie;
      if (login?.token && hostOf(cur) === host) h.Authorization = `Bearer ${login.token}`;
      const r = await fetch(cur, { headers: h, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc && !/__gate/i.test(loc)) { cur = new URL(loc, cur).toString(); continue; }
      // Read the bytes once: documents (PDFs) need them as they are, pages need the text.
      const buffer = r.status >= 300 && r.status < 400 ? Buffer.alloc(0) : Buffer.from(await r.arrayBuffer());
      const binary = /pdf|octet-stream|msword|officedocument/i.test(r.headers.get('content-type') || '') || buffer.subarray(0, 5).toString('latin1') === '%PDF-';
      return { res: r, body: binary ? '' : buffer.toString('utf8'), buffer, url: cur };
    }
    throw new Error('too many redirects');
  };
  let { res, body, buffer, url: final } = await get(url);
  if (isGated(res, body)) {
    if (!login?.gatePassword) {
      throw Object.assign(new Error(`${host} is password-protected. Add its password under Site logins, then try again.`), { needsLogin: host });
    }
    const u = new URL(url);
    const c = await signIn(u.origin, u.pathname + u.search, login.gatePassword);
    if (!c) throw Object.assign(new Error(`Could not sign in to ${host} with the saved password. Check it under Site logins.`), { needsLogin: host });
    cookie = c;
    await q('UPDATE site_logins SET cookie=$2 WHERE host=$1', [host, c]);
    ({ res, body, buffer, url: final } = await get(url));
    if (isGated(res, body)) throw Object.assign(new Error(`${host} still asks for a password after signing in. Check the password under Site logins.`), { needsLogin: host });
  }
  if (!res.ok) throw new Error(`${host} answered ${res.status}`);
  return { status: res.status, type: res.headers.get('content-type') || '', body, buffer, url: final };
}
