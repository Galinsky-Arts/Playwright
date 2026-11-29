import crypto from 'node:crypto';
import { config } from './config.js';

const sign = (s) => crypto.createHmac('sha256', config.sessionSecret).update(s).digest('base64url');
const COOKIE = 'pw_session';

export function loginHandler(req, res) {
  const pw = String(req.body?.password || '');
  const ok = config.sitePassword && pw.length === config.sitePassword.length &&
    crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(config.sitePassword));
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  const exp = Date.now() + 30 * 86400e3;
  res.cookie(COOKIE, `${exp}.${sign(`session.${exp}`)}`, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * 86400e3 });
  res.json({ ok: true });
}

// An agent adding methods to the archive uses a key instead of the site password:
// header "Authorization: Bearer <METHODS_API_TOKEN>". It opens /api/methods only.
function methodsKeyOk(req) {
  const tok = process.env.METHODS_API_TOKEN;
  const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return !!tok && got.length === tok.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok))
    && /^\/api\/methods(\/|$)/.test(req.originalUrl.split('?')[0]);
}

export function isAuthed(req) {
  if (methodsKeyOk(req)) return true;
  if (!config.sitePassword) return true; // no password configured (local development)
  const [exp, sig] = String(req.cookies?.[COOKIE] || '').split('.');
  return !!exp && Number(exp) > Date.now() && sig === sign(`session.${exp}`);
}

export function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please log in' });
  next();
}

// Links in emails work without logging in, for 30 days.
export function signedPath(kind, id, days = 30) {
  const exp = Date.now() + days * 86400e3;
  return `/dl/${kind}/${id}?exp=${exp}&sig=${sign(`${kind}.${id}.${exp}`)}`;
}
export const checkSigned = (kind, id, exp, sig) => Number(exp) > Date.now() && sig === sign(`${kind}.${id}.${exp}`);
