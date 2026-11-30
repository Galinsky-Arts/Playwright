export async function api(path, opts = {}) {
  const init = { method: opts.method || (opts.body ? 'POST' : 'GET'), headers: {} };
  if (opts.body instanceof FormData) init.body = opts.body;
  else if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['content-type'] = 'application/json'; }
  const r = await fetch(`/api${path}`, init);
  if (r.status === 401 && !path.startsWith('/login')) { location.hash = '#/login'; throw new Error('Please log in'); }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.error || `Request failed (${r.status})`);
  // Something was saved: pages may redraw now (drafts still restore anything unsaved).
  if (init.method !== 'GET') window.dispatchEvent(new CustomEvent('pw:saved', { detail: { path } }));
  return data;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function toast(msg, ms = 3000) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), ms);
}

export const fmtTime = (ms) => {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(x).padStart(2, '0')}`;
};
export const media = (key) => (key ? `/media/${key}` : '');
export const ago = (t) => {
  const s = (Date.now() - new Date(t)) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};

// Run an async action from a button, showing errors as a toast.
export async function act(btn, fn, done) {
  if (btn) btn.disabled = true;
  try { const r = await fn(); if (done) toast(done); return r; }
  catch (e) { toast(e.message, 6000); throw e; }
  finally { if (btn) btn.disabled = false; }
}

let metaCache;
export const meta = async () => (metaCache ||= await api('/meta'));
