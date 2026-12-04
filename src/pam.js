// PAM (the Public Accountability Machine): find the record a docudrama is about, read
// its dossier, and download the primary documents PAM holds as evidence.
//
// PAM has two locks, and Playwright needs a key to each (set on the Render service):
//   PAM_SITE_KEY             the site key PAM's owner issued to Playwright (sent as the
//                            x-site-key header; it only opens the site's password page).
//                            Without it, the PAM password saved under Site logins is used.
//   PAM_LOGIN, PAM_PASSWORD  a read-only PAM user account. Playwright signs in, keeps the
//                            refresh token in memory, and asks for short-lived access
//                            tokens per purpose, as PAM's own web app does.
// Optional: PAM_URL (default https://pam-em80.onrender.com) and PAM_PURPOSES, a JSON map
// from API prefix to purpose, if PAM's screens change the purposes they use.
//
// PAM's API (read-only use only; PAM writes only inside its own research runs):
//   GET  /api/app/v1/catalogue                          every record: {fields, records:[{id, ref, values, notes}]}
//   GET  /api/e/workspace/v1/search-all?q=&limit=20     keyword search across PAM's engines
//   GET  /api/app/v1/catalogue/records/<id>/dossier     everything behind one record, with captures (url, evidenceRef)
//   GET  /api/e/evidence/v1/evidence/describe?ref=      an evidence item's metadata and state
//   GET  /api/e/evidence/v1/evidence/content?ref=       its original bytes (only when released)
import { fetchWithLogin } from './sitelogins.js';
import { config } from './config.js';

const env = process.env;
export const pamUrl = () => (env.PAM_URL || 'https://pam-em80.onrender.com').replace(/\/$/, '');
export const pamConfigured = () => !!(env.PAM_LOGIN && env.PAM_PASSWORD);
const UA = 'PlaywrightStudio/0.1 (docudrama research)';

// ------------------------------------------------------------------ sign-in
const auth = { refresh: null, tenantId: null, projectId: null, purposes: [], tokens: new Map() };

async function raw(method, path, { body, token, binary = false } = {}) {
  const h = { 'User-Agent': UA, Accept: binary ? '*/*' : 'application/json' };
  if (env.PAM_SITE_KEY) h['x-site-key'] = env.PAM_SITE_KEY;
  if (token) h.Authorization = `Bearer ${token}`;
  const url = pamUrl() + path;
  if (method === 'GET' && !env.PAM_SITE_KEY) {
    // No site key: get past the password page with the Site logins password.
    const r = await fetchWithLogin(url, { headers: h, timeout: 180000 });
    return { status: r.status, type: r.type, buffer: r.buffer, json: () => JSON.parse(r.body) };
  }
  if (body) h['Content-Type'] = 'application/json';
  const r = await fetch(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(180000) });
  const buffer = Buffer.from(await r.arrayBuffer());
  if (r.status === 401 || r.status === 403) {
    const text = buffer.toString('utf8').slice(0, 300);
    if (/site_locked/.test(text)) throw Object.assign(new Error('PAM\'s site lock refused Playwright. Set PAM_SITE_KEY on the Render service (a key issued by PAM\'s owner), or save PAM\'s password under Site logins.'), { needsLogin: new URL(pamUrl()).host, status: r.status });
    throw Object.assign(new Error(`PAM refused ${path} (${r.status}): ${text}`), { status: r.status });
  }
  if (!r.ok) throw Object.assign(new Error(`PAM answered ${r.status} for ${path}: ${buffer.toString('utf8').slice(0, 300)}`), { status: r.status });
  return { status: r.status, type: r.headers.get('content-type') || '', buffer, json: () => JSON.parse(buffer.toString('utf8')) };
}

const find = (o, keys) => { for (const k of keys) { const v = k.split('.').reduce((a, x) => a?.[x], o); if (v != null && v !== '') return v; } return undefined; };

async function signIn() {
  if (!pamConfigured()) throw Object.assign(new Error('Playwright has no PAM account. Ask PAM\'s owner for a read-only PAM user, then set PAM_LOGIN and PAM_PASSWORD (and PAM_SITE_KEY) on the Render service.'), { permanent: true });
  const s = (await raw('POST', '/api/e/identity/v1/sessions', { body: { login: env.PAM_LOGIN, password: env.PAM_PASSWORD } })).json();
  auth.refresh = find(s, ['refreshToken', 'refresh_token', 'session.refreshToken', 'data.refreshToken']);
  if (!auth.refresh) throw new Error(`PAM sign-in returned no refresh token${s.needsCode || s.mfa ? ' (the account asks for a one-time code; Playwright needs an account without one)' : ''}.`);
  await directory();
}
// {organizations:[{organization:{id}, projects:[{id}], purposes:["research","workspace",...]}]}
// As PAM's own client does: the first organization and its first project.
async function directory() {
  const d = (await raw('POST', '/api/e/identity/v1/sessions/directory', { body: { refreshToken: auth.refresh } })).json();
  const org = (d.organizations || []).find((o) => o.organization?.id && o.projects?.length);
  if (!org) throw new Error(`PAM's directory lists no project for this account: ${JSON.stringify(d).slice(0, 300)}`);
  Object.assign(auth, { tenantId: org.organization.id, projectId: org.projects[0].id, purposes: org.purposes || [] });
}
// Each PAM screen asks for a token with one purpose: the catalogue, dossiers and evidence
// use "research"; the search across engines uses "workspace".
const PURPOSES = [['/api/e/workspace', 'workspace'], ['/api/app', 'research'], ['/api/e/evidence', 'research']];
function purposeFor(path) {
  try { const map = JSON.parse(env.PAM_PURPOSES || '{}'); for (const [pre, p] of Object.entries(map)) if (path.startsWith(pre)) return p; } catch { /* ignore a bad map */ }
  return PURPOSES.find(([pre]) => path.startsWith(pre))?.[1] || 'research';
}
async function tokenFor(path) {
  if (!auth.refresh) await signIn();
  const purpose = purposeFor(path);
  const t = auth.tokens.get(purpose);
  if (t && t.until > Date.now()) return t.token;
  let r;
  try { r = (await raw('POST', '/api/e/identity/v1/tokens', { body: { refreshToken: auth.refresh, tenantId: auth.tenantId, projectId: auth.projectId, purpose } })).json(); }
  catch (e) { if (e.status !== 401) throw e; auth.refresh = null; await signIn(); return tokenFor(path); }
  // {token, expiresAt}: kept until 15 s before it expires, and at most 10 minutes (60 s if no expiry).
  const exp = Date.parse(r.expiresAt || '') || Date.now() + 60000;
  auth.tokens.set(purpose, { token: r.token, until: Math.min(exp - 15000, Date.now() + 10 * 60000) });
  return r.token;
}
// An authenticated GET; one retry with a fresh token after a 401.
async function get(path, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await raw('GET', path, { ...opts, token: await tokenFor(path) }); }
    catch (e) { if (e.status === 401 && attempt === 0) { auth.tokens.clear(); continue; } throw e; }
  }
}

// ------------------------------------------------------------------ search
let catalogueCache = null;
async function catalogue() {
  if (catalogueCache && catalogueCache.at > Date.now() - 10 * 60000) return catalogueCache.data;
  const j = (await get('/api/app/v1/catalogue')).json();
  catalogueCache = { at: Date.now(), data: j };
  return j;
}
const flat = (v) => (v == null ? '' : typeof v === 'object' ? Object.values(v).map(flat).join(' ') : String(v));
const words = (s) => String(s).toLowerCase().split(/[^a-z0-9À-ɏ]+/).filter((w) => w.length > 2);
function recordTitle(rec, fields = []) {
  const v = rec.values || {};
  const key = fields.find((f) => /name|title|victim|subject|person/i.test(`${f.key} ${f.label}`) && v[f.key])?.key;
  return String(key ? flat(v[key]) : rec.ref || `Record ${rec.id}`).slice(0, 160);
}
function recordText(rec, fields = []) {
  const label = new Map(fields.map((f) => [f.key, f.label || f.key]));
  return Object.entries(rec.values || {}).map(([k, v]) => `${label.get(k) || k}: ${flat(v)}${rec.notes?.[k] ? ` (note: ${rec.notes[k]})` : ''}`).join('\n');
}

// Search PAM. Returns [{ id, title, summary, url }], best first.
export async function searchPam(query) {
  if (config.fakeProviders) return [{ id: 'test-1', title: `Test record for ${query}`, summary: 'A test record.', url: `${pamUrl()}/dossier?record=test-1` }];
  const out = new Map();
  // 1. The whole catalogue, matched here (PAM's search is keyword-only; this ranks by overlap).
  try {
    const c = await catalogue();
    const qw = [...new Set(words(query))];
    const scored = (c.records || []).map((r) => {
      const hay = ` ${words(`${r.ref || ''} ${recordText(r, c.fields)}`).join(' ')} `;
      const score = qw.reduce((a, w) => a + (hay.includes(` ${w} `) ? 2 : hay.includes(w.slice(0, Math.max(4, w.length - 2))) ? 1 : 0), 0);
      return { r, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 15);
    for (const { r } of scored) out.set(String(r.id), { id: r.id, title: recordTitle(r, c.fields), summary: recordText(r, c.fields).slice(0, 600), url: `${pamUrl()}/dossier?record=${encodeURIComponent(r.id)}` });
  } catch (e) { if (e.permanent || e.needsLogin) throw e; console.log(`PAM catalogue: ${e.message}`); }
  // 2. PAM's own search across its engines.
  try {
    const j = (await get(`/api/e/workspace/v1/search-all?q=${encodeURIComponent(query)}&limit=20`)).json();
    const hits = Array.isArray(j) ? j : [].concat(find(j, ['results', 'hits', 'items', 'data']) || []);
    for (const h of hits) {
      const id = find(h, ['recordId', 'record.id', 'id']);
      if (id == null || out.has(String(id))) continue;
      out.set(String(id), { id, title: String(find(h, ['title', 'name', 'label', 'ref']) || `Record ${id}`), summary: flat(find(h, ['snippet', 'summary', 'excerpt', 'highlight', 'text']) || '').slice(0, 600), url: `${pamUrl()}/dossier?record=${encodeURIComponent(id)}` });
    }
  } catch (e) { if (e.permanent || e.needsLogin) throw e; console.log(`PAM search-all: ${e.message}`); }
  return [...out.values()];
}

// ------------------------------------------------------------------ one record
// The record's dossier as readable text, and its captured sources:
// { title, text, url, captures: [{ url, evidenceRef, label }] }.
export async function readPamRecord(rec) {
  if (config.fakeProviders) return { title: rec.title, text: `PAM RECORD: ${rec.title}\n\nTest record text describing the case in enough words to be read as a document.`, url: rec.url, captures: [] };
  const d = (await get(`/api/app/v1/catalogue/records/${encodeURIComponent(rec.id)}/dossier`)).json();
  const captures = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    const ref = o.evidenceRef || o.evidence_ref;
    if (ref || (o.url && /capture/i.test(`${o.kind || o.type || ''}`))) captures.push({ url: o.url || null, evidenceRef: ref || null, label: String(o.title || o.label || o.url || ref).slice(0, 160) });
    Object.values(o).forEach(walk);
  };
  walk(d);
  const seen = new Set();
  return {
    title: rec.title, url: rec.url,
    text: `PAM dossier for "${rec.title}" (record ${rec.id})\n\n${JSON.stringify(d, null, 1)}`,
    captures: captures.filter((c) => { const k = c.evidenceRef || c.url; if (seen.has(k)) return false; seen.add(k); return true; }),
  };
}

// The original bytes of a document PAM holds as evidence (null if not released).
export async function pamEvidence(ref) {
  const meta = (await get(`/api/e/evidence/v1/evidence/describe?ref=${encodeURIComponent(ref)}`)).json();
  const state = find(meta, ['state', 'status', 'item.state']);
  if (state && state !== 'released') return { meta, buffer: null, state };
  const r = await get(`/api/e/evidence/v1/evidence/content?ref=${encodeURIComponent(ref)}`, { binary: true });
  return { meta, buffer: r.buffer, type: r.type, name: String(find(meta, ['filename', 'name', 'title']) || ref) };
}
