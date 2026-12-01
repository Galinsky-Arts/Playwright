// Finding and fetching public-domain texts.
import { fetchJson } from './providers/http.js';
import { fetchWithLogin } from './sitelogins.js';

const UA = { 'User-Agent': 'PlaywrightStudio/0.1 (audio drama tool)' };

// Gutenberg API (gutenbergapi.com, served through RapidAPI) is the primary route for
// Project Gutenberg books: search, then cleaned text by ebook number. It needs
// GUTENBERG_API_KEY (a RapidAPI key). Without a key, or if it fails, the older route
// is used: Gutendex, then gutenberg.org's search page, then the official mirrors.
const GAPI_HOST = () => process.env.GUTENBERG_API_HOST || 'project-gutenberg-free-books-api1.p.rapidapi.com';
const GAPI_BASE = () => (process.env.GUTENBERG_API_BASE || `https://${GAPI_HOST()}/api`).replace(/\/$/, '');
export const hasGutenbergApi = () => !!process.env.GUTENBERG_API_KEY;
const gapiHeaders = () => ({ ...UA, 'X-RapidAPI-Key': process.env.GUTENBERG_API_KEY, 'X-RapidAPI-Host': GAPI_HOST() });

// Searches by title (and the author's surname when known), which this API matches
// more precisely than a free-text query.
export async function searchGutenbergApi(query, hint = {}) {
  const params = new URLSearchParams({ title: hint.title || query, page_size: '10' });
  const surname = (hint.author || '').trim().split(/\s+/).pop();
  if (hint.title && surname) params.set('author', surname);
  const j = await fetchJson(`${GAPI_BASE()}/books?${params}`, { headers: gapiHeaders(), signal: AbortSignal.timeout(30000) }, 'Gutenberg API search');
  return (j.results || j.books || j.data || []).slice(0, 10).map((b) => ({
    origin: 'gutenberg', id: b.id, title: b.title,
    author: b.author || (b.authors || []).map((a) => a.name).join('; '),
    url: `https://www.gutenberg.org/ebooks/${b.id}`,
    downloads: b.download_count,
  }));
}

export async function fetchGutenbergApiText(id) {
  const j = await fetchJson(`${GAPI_BASE()}/books/${encodeURIComponent(id)}/text?cleaning_mode=simple`, { headers: gapiHeaders(), signal: AbortSignal.timeout(60000) }, 'Gutenberg API text');
  const text = j.text || j.content;
  if (!text || text.length < 200) throw new Error(`Gutenberg API returned no text for #${id}`);
  return stripGutenberg(text);
}

export async function searchGutenberg(query, hint) {
  if (hasGutenbergApi()) {
    try { return await searchGutenbergApi(query, hint); }
    catch (e) { console.warn('Gutenberg API search failed, using the fallback route:', e.message.slice(0, 120)); }
  }
  try { return await searchGutendex(query); }
  catch (e) { console.warn('Gutendex failed, using gutenberg.org search:', e.message.slice(0, 80)); return searchGutenbergSite(query); }
}

async function searchGutenbergSite(query) {
  const r = await fetch(`https://www.gutenberg.org/ebooks/search/?query=${encodeURIComponent(query)}`, { headers: UA });
  if (!r.ok) throw new Error(`gutenberg.org search ${r.status}`);
  const html = await r.text();
  const out = [];
  for (const m of html.matchAll(/<li class="booklink">([\s\S]*?)<\/li>/g)) {
    const id = m[1].match(/href="\/ebooks\/(\d+)"/)?.[1];
    if (!id) continue;
    const title = (m[1].match(/<span class="title">([\s\S]*?)<\/span>/)?.[1] || '').replace(/<[^>]+>/g, '').trim();
    const author = (m[1].match(/<span class="subtitle">([\s\S]*?)<\/span>/)?.[1] || '').replace(/<[^>]+>/g, '').trim();
    out.push({ origin: 'gutenberg', id: Number(id), title: htmlToText(title), author: htmlToText(author), url: `https://www.gutenberg.org/ebooks/${id}`, textUrl: `https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt` });
  }
  return out.slice(0, 10);
}

async function searchGutendex(query) {
  const j = await fetchJson(`https://gutendex.com/books?search=${encodeURIComponent(query)}`, { headers: UA }, 'Gutendex');
  return (j.results || []).slice(0, 10).map((b) => ({
    origin: 'gutenberg', id: b.id, title: b.title,
    author: (b.authors || []).map((a) => a.name).join('; '),
    url: `https://www.gutenberg.org/ebooks/${b.id}`,
    textUrl: pickText(b.formats) || `https://www.gutenberg.org/cache/epub/${b.id}/pg${b.id}.txt`,
    downloads: b.download_count,
  }));
}
const pickText = (f = {}) => Object.entries(f).find(([k, v]) => k.startsWith('text/plain') && !v.endsWith('.zip'))?.[1];

export async function searchWikisource(query) {
  const u = `https://en.wikisource.org/w/api.php?action=query&list=search&format=json&srlimit=8&srsearch=${encodeURIComponent(query)}`;
  const j = await fetchJson(u, { headers: UA }, 'Wikisource search');
  return (j.query?.search || []).map((r) => ({ origin: 'wikisource', title: r.title, author: '', url: `https://en.wikisource.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`, snippet: r.snippet?.replace(/<[^>]+>/g, '') }));
}

export async function searchArchive(query) {
  const u = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${query}) AND mediatype:texts`)}&fl[]=identifier&fl[]=title&fl[]=creator&rows=8&output=json`;
  const j = await fetchJson(u, { headers: UA }, 'Internet Archive search');
  return (j.response?.docs || []).map((d) => ({ origin: 'archive', id: d.identifier, title: d.title, author: [].concat(d.creator || []).join('; '), url: `https://archive.org/details/${d.identifier}` }));
}

export async function searchAll(query, hint) {
  const settle = await Promise.allSettled([searchGutenberg(query, hint), searchWikisource(query), searchArchive(query)]);
  return settle.flatMap((s) => (s.status === 'fulfilled' ? s.value : []));
}

export async function fetchText(cand) {
  if (cand.origin === 'gutenberg') {
    const id = String(cand.id);
    if (hasGutenbergApi()) {
      try { return await fetchGutenbergApiText(id); }
      catch (e) { console.warn(`Gutenberg API text for #${id} failed, using the mirrors:`, e.message.slice(0, 120)); }
    }
    const nested = id.length > 1 ? `${id.slice(0, -1).split('').join('/')}/${id}` : `0/${id}`;
    // gutenberg.org can refuse cloud servers, so fall back to official mirrors.
    const urls = [cand.textUrl, `https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`,
      `https://aleph.pglaf.org/cache/epub/${id}/pg${id}.txt`, `https://gutenberg.pglaf.org/cache/epub/${id}/pg${id}.txt`,
      `https://aleph.pglaf.org/${nested}/${id}.txt`, `https://aleph.pglaf.org/${nested}/${id}-0.txt`,
      `https://mirrors.xmission.com/gutenberg/${nested}/${id}.txt`, `https://mirrors.xmission.com/gutenberg/${nested}/${id}-0.txt`].filter(Boolean);
    for (const u of [...new Set(urls)]) {
      try {
        const r = await fetch(u, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(30000) });
        if (r.ok) { const t = await r.text(); if (!/<html/i.test(t.slice(0, 500))) return stripGutenberg(t); }
      } catch { /* try the next mirror */ }
    }
    throw new Error(`could not download Gutenberg #${cand.id}`);
  }
  if (cand.origin === 'wikisource') {
    const title = decodeURIComponent(cand.url.split('/wiki/')[1] || cand.title);
    return wikisourceText(title);
  }
  if (cand.origin === 'archive') {
    const meta = await fetchJson(`https://archive.org/metadata/${cand.id}`, { headers: UA }, 'Archive metadata');
    const f = (meta.files || []).find((x) => x.name.endsWith('_djvu.txt')) || (meta.files || []).find((x) => x.name.endsWith('.txt'));
    if (!f) throw new Error('no plain text in that Internet Archive item');
    const r = await fetch(`https://archive.org/download/${cand.id}/${encodeURIComponent(f.name)}`, { headers: UA });
    if (!r.ok) throw new Error(`Archive download ${r.status}`);
    return (await r.text()).replace(/\r/g, '');
  }
  if (cand.origin === 'url') {
    const { body: t } = await fetchWithLogin(cand.url);
    return /<html|<body/i.test(t.slice(0, 2000)) ? htmlToText(t) : stripGutenberg(t);
  }
  throw new Error(`unknown source ${cand.origin}`);
}

// Wikisource works are often split into subpages; gather them in order.
async function wikisourceText(title, depth = 0) {
  const j = await fetchJson(`https://en.wikisource.org/w/api.php?action=parse&format=json&redirects=1&prop=text|links&page=${encodeURIComponent(title)}`, { headers: UA }, 'Wikisource');
  const real = j.parse?.title || title; // the page's actual title (after any redirect)
  const html = j.parse?.text?.['*'] || '';
  let text = htmlToText(html);
  // Many works keep only a contents page at the top and each act or chapter on its own
  // subpage ("Title/Act I"): always gather those, in the order the page lists them.
  if (depth === 0) {
    const linked = new Set((j.parse?.links || []).map((l) => l['*']).filter((t) => t.startsWith(`${real}/`) || t.startsWith(`${title}/`)));
    console.log(`Wikisource "${real}": ${linked.size} subpages`, [...linked].slice(0, 12));
    const ordered = [];
    for (const m of html.matchAll(/href="\/wiki\/([^"#?]+)"/g)) {
      const t = decodeURIComponent(m[1]).replace(/_/g, ' ');
      if (linked.has(t) && !ordered.includes(t)) ordered.push(t);
    }
    for (const t of linked) if (!ordered.includes(t)) ordered.push(t);
    for (const s of ordered.slice(0, 120)) text += `\n\n${await wikisourceText(s, 1)}`;
  }
  return text;
}

export function stripGutenberg(t) {
  t = t.replace(/\r/g, '');
  const s = t.search(/\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
  if (s >= 0) t = t.slice(t.indexOf('\n', s) + 1);
  const e = t.search(/\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (e >= 0) t = t.slice(0, e);
  return t.trim();
}

export function htmlToText(h) {
  return h.replace(/<(script|style|sup class="reference")[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr|dd|dt)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Split text into chunks of roughly `size` characters at paragraph breaks.
export function chunk(text, size = 14000) {
  const paras = text.split(/\n\s*\n/);
  const out = []; let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length > size) { out.push(cur); cur = ''; }
    cur += (cur ? '\n\n' : '') + p;
    while (cur.length > size * 1.5) { out.push(cur.slice(0, size)); cur = cur.slice(size); }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// A research source the user supplied (a PAM record, an article, a court opinion).
// Signs in to password-protected sites with the saved Site login.
export async function fetchResearchSource(url) {
  const r = await fetchWithLogin(url);
  let title = '', text;
  if (/json/i.test(r.type) || /^\s*[[{]/.test(r.body.slice(0, 5))) {
    try { const j = JSON.parse(r.body); title = j.title || j.name || j.case?.title || ''; text = JSON.stringify(j, null, 1); } catch { text = r.body; }
  } else if (/<html|<body/i.test(r.body.slice(0, 3000))) {
    title = htmlToText(r.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
    text = htmlToText(r.body.replace(/<head[\s>][\s\S]*?<\/head>/i, '').replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, ''));
  } else text = r.body;
  return { title: title.trim(), text: text.trim(), url: r.url };
}

// "https://... optional note" per line -> [{ url, note }]
export function parseSourceList(v) {
  if (Array.isArray(v)) return v.filter((x) => x && /^https?:\/\//i.test(x.url)).map((x) => ({ url: x.url.trim(), note: String(x.note || '').trim() }));
  return String(v || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/(https?:\/\/\S+)/i);
    return m ? { url: m[1].replace(/[),.;]+$/, ''), note: l.replace(m[0], '').replace(/^[\s:—-]+|[\s:—-]+$/g, '') } : null;
  }).filter(Boolean);
}
