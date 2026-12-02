// The public-domain audio library: sound effects and music drawn from free archives
// instead of being generated, so a production pays nothing for them.
//
// Sources searched for each cue (each one keeps only public-domain or CC0 audio):
//  - Openverse (api.openverse.org): indexes Freesound (about 590,000 sounds, a large
//    share of them CC0) and Wikimedia Commons, filtered to CC0 and the Public Domain Mark.
//  - Wikimedia Commons, searched directly (its own search finds titles Openverse misses).
//  - Internet Archive: items marked public domain or CC0, plus early commercial
//    recordings from the 78rpm collection (Great 78 Project, the Library of Congress
//    National Jukebox mirror) published before the US public-domain cutoff for sound
//    recordings (1925 as of 2026; it moves forward one year every 1 January).
//
// The language model writes search queries for the cue, the sources are searched, and
// the model picks the recording that fits best. The file is then downloaded, trimmed to
// length (or looped, for an ambience bed), and its credit line is kept for the credits.
//
// Settings (environment variables, all optional):
//  - OPENVERSE_CLIENT_ID / OPENVERSE_CLIENT_SECRET: a registered Openverse app raises the
//    anonymous limit of 100 searches a minute and 1,000 a day.
//  - LIBRARY_ALLOW_ATTRIBUTION=1: also accept CC BY and CC BY-SA (credit required).
//  - LIBRARY_US_PUBLIC_DOMAIN=0: leave out recordings that are public domain only in the
//    United States (the dated 78rpm records), for worldwide distribution.
//  - LIBRARY_SOURCES: a comma-separated subset of openverse,commons,archive.
import { fetchJson, fetchBuffer, sleep } from './http.js';

const UA = { 'User-Agent': 'PlaywrightStudio/0.3 (https://github.com/Galinsky-Arts/Playwright; audio drama production)' };
const allowAttribution = () => process.env.LIBRARY_ALLOW_ATTRIBUTION === '1';
const usPublicDomain = () => process.env.LIBRARY_US_PUBLIC_DOMAIN !== '0';
// US sound recordings published more than 100 years ago, counted in whole years, are in the public domain.
export const usRecordingCutoff = (now = new Date()) => now.getUTCFullYear() - 101;
const sourcesFor = (kind) => {
  const all = kind === 'music' ? ['openverse', 'archive', 'commons'] : ['openverse', 'commons'];
  const only = (process.env.LIBRARY_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return only.length ? all.filter((s) => only.includes(s)) : all;
};

// One request at a time per source, spaced out, so no archive sees a burst from us.
function gate(minGapMs) {
  let chain = Promise.resolve(); let last = 0;
  return (fn) => {
    const run = chain.then(async () => {
      const wait = last + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      return fn();
    });
    chain = run.catch(() => {});
    return run;
  };
}
const gates = { openverse: gate(700), commons: gate(1200), archive: gate(500) };
// A source that says "too many requests" is rested for a while; the others carry on.
const restingUntil = {};
const resting = (src) => (restingUntil[src] || 0) > Date.now();
function rest(src, e) {
  const m = /available in (\d+) seconds/i.exec(e.message);
  restingUntil[src] = Date.now() + Math.min(15 * 60e3, Math.max(60e3, (m ? Number(m[1]) : 60) * 1000));
  console.log(`library: ${src} is rate-limiting us; resting it until ${new Date(restingUntil[src]).toISOString()}`);
}

// ------------------------------------------------------------------ licences
const PD = /(public ?domain|^pd\b|^pd-|cc0|cc-zero|publicdomain)/i;
const ATTRIBUTION = /(cc[- ]by(-sa)?[- ]?\d|cc[- ]by(-sa)?$|attribution)/i;
const RESTRICTED = /(\bnc\b|-nc\b|\bnd\b|-nd\b|non-?commercial|no-?deriv|sampling)/i;
export function licenceOk(text) {
  const t = String(text || '');
  if (!t || RESTRICTED.test(t)) return false;
  return PD.test(t) || (allowAttribution() && ATTRIBUTION.test(t));
}

// ------------------------------------------------------------------ Openverse
const OPENVERSE = 'https://api.openverse.org/v1';
let ovToken = null;
async function openverseAuth() {
  const id = process.env.OPENVERSE_CLIENT_ID, secret = process.env.OPENVERSE_CLIENT_SECRET;
  if (!id || !secret) return {};
  if (!ovToken || ovToken.expires < Date.now() + 60e3) {
    const j = await fetchJson(`${OPENVERSE}/auth_tokens/token/`, {
      method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }).toString(),
    }, 'Openverse token');
    ovToken = { value: j.access_token, expires: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  }
  return { Authorization: `Bearer ${ovToken.value}` };
}
const OV_LICENCE = { cc0: 'CC0 1.0', pdm: 'Public Domain Mark 1.0', by: 'CC BY', 'by-sa': 'CC BY-SA' };
async function openverseSearch(query) {
  const licences = allowAttribution() ? 'cc0,pdm,by,by-sa' : 'cc0,pdm';
  const u = `${OPENVERSE}/audio/?q=${encodeURIComponent(query.slice(0, 200))}&license=${licences}&page_size=20&filter_dead=true`;
  const j = await gates.openverse(async () => fetchJson(u, { headers: { ...UA, ...(await openverseAuth()) } }, 'Openverse search'));
  return (j.results || []).filter((r) => r.url && r.source !== 'jamendo').map((r) => ({
    source: r.source === 'wikimedia_audio' ? 'Wikimedia Commons (via Openverse)' : r.source === 'freesound' ? 'Freesound (via Openverse)' : `${r.source} (via Openverse)`,
    title: String(r.title || '').slice(0, 140), url: r.url, page: r.foreign_landing_url || r.url,
    duration: r.duration ? r.duration / 1000 : null, artist: String(r.creator || '').slice(0, 120),
    license: `${OV_LICENCE[r.license] || r.license}${r.license === 'by' || r.license === 'by-sa' ? ` ${r.license_version || ''}`.trimEnd() : ''}`,
    description: (r.tags || []).map((t) => t.name).slice(0, 12).join(', '),
  }));
}

// ------------------------------------------------------------------ Wikimedia Commons
const COMMONS = 'https://commons.wikimedia.org/w/api.php';
export async function commonsSearch(query) {
  const u = `${COMMONS}?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=25&gsrsearch=${encodeURIComponent(`${query} filetype:audio`)}` +
    '&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiextmetadatafilter=LicenseShortName|ImageDescription|Artist|ObjectName';
  const j = await gates.commons(() => fetchJson(u, { headers: UA }, 'Wikimedia Commons search'));
  const strip = (x) => String(x?.value || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return Object.values(j.query?.pages || {}).map((p) => {
    const ii = p.imageinfo?.[0] || {}; const m = ii.extmetadata || {};
    return { source: 'Wikimedia Commons', title: p.title.replace(/^File:/, ''), url: ii.url, page: ii.descriptionurl, duration: ii.duration || null,
      license: strip(m.LicenseShortName), artist: strip(m.Artist).slice(0, 120), description: strip(m.ImageDescription).slice(0, 240) };
  }).filter((r) => r.url && licenceOk(r.license));
}

// ------------------------------------------------------------------ Internet Archive
const ARCHIVE = 'https://archive.org';
async function archiveSearch(query) {
  const marked = '(licenseurl:*publicdomain* OR licenseurl:*zero*)';
  const dated = usPublicDomain() ? ` OR (collection:78rpm AND year:[1880 TO ${usRecordingCutoff()}])` : '';
  const q = `(${query}) AND mediatype:audio AND (${marked}${dated})`;
  const u = `${ARCHIVE}/advancedsearch.php?q=${encodeURIComponent(q)}&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=year&fl[]=licenseurl&fl[]=description&rows=15&output=json`;
  const j = await gates.archive(() => fetchJson(u, { headers: UA }, 'Internet Archive search'));
  return (j.response?.docs || []).map((d) => {
    const lic = String(d.licenseurl || '');
    const license = /zero/.test(lic) ? 'CC0 1.0' : /publicdomain/.test(lic) ? 'Public Domain Mark 1.0' : `Public domain in the US (recording published ${d.year})`;
    const one = (x) => (Array.isArray(x) ? x[0] : x) || '';
    return { source: 'Internet Archive', title: String(one(d.title)).slice(0, 140), archiveId: d.identifier, url: null, page: `${ARCHIVE}/details/${d.identifier}`,
      duration: null, artist: String(one(d.creator)).slice(0, 120), license, year: d.year || null,
      description: String(one(d.description)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200) };
  }).filter((r) => licenceOk(r.license) || /^Public domain in the US/.test(r.license));
}
// An archive item holds several files: take its MP3 (or else another audio file).
async function archiveFile(c) {
  const j = await gates.archive(() => fetchJson(`${ARCHIVE}/metadata/${encodeURIComponent(c.archiveId)}`, { headers: UA }, 'Internet Archive item'));
  const files = (j.files || []).filter((f) => /\.(mp3|ogg|flac|wav)$/i.test(f.name) && !/_sample|spectrogram/i.test(f.name));
  const f = files.find((x) => /mp3/i.test(x.format || '')) || files.find((x) => /\.mp3$/i.test(x.name)) || files[0];
  if (!f) throw Object.assign(new Error(`Internet Archive item ${c.archiveId} has no audio file`), { skippable: true });
  return { url: `${ARCHIVE}/download/${encodeURIComponent(c.archiveId)}/${f.name.split('/').map(encodeURIComponent).join('/')}`, duration: f.length ? Number(f.length) : null };
}

// The playable address of a candidate (Internet Archive items get theirs from the item's file list).
export async function resolveUrl(c) {
  if (!c.url && c.archiveId) Object.assign(c, await archiveFile({ ...c }));
  return c.url;
}

const SEARCH = { openverse: openverseSearch, commons: commonsSearch, archive: archiveSearch };

// ------------------------------------------------------------------ choosing a recording
const QUERY_SCHEMA = { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } }, required: ['queries'] };
const PICK_SCHEMA = { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string' }, alternatives: { type: 'array', items: { type: 'integer' }, description: 'up to 8 more usable candidates, best first' } }, required: ['index', 'reason'] };

// Gathers candidates for a cue from every source, using the queries in order until there are enough.
export async function gather(kind, queries, { want = 24, perSource = 12 } = {}) {
  const found = new Map(); const errors = [];
  const per = {};
  for (const q of queries.slice(0, 5)) {
    const srcs = sourcesFor(kind).filter((s) => !resting(s) && (per[s] || 0) < perSource);
    if (!srcs.length) break;
    const results = await Promise.all(srcs.map((s) => SEARCH[s](q).then((r) => [s, r]).catch((e) => {
      if (/\b429\b|throttl/i.test(e.message)) rest(s, e);
      errors.push(`${s}: ${e.message.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)}`);
      return [s, []];
    })));
    for (const [s, list] of results) for (const r of list) {
      const key = r.url || r.archiveId;
      if (found.has(key) || (per[s] || 0) >= perSource) continue;
      found.set(key, r); per[s] = (per[s] || 0) + 1;
    }
    if (found.size >= want) break;
  }
  return { candidates: [...found.values()], errors };
}

// Writing search queries and choosing among candidates are small jobs, so they run on a
// small model (LIBRARY_MODEL, default Claude Haiku 5.5: a few cents per production instead
// of about a dollar). If that model fails, the call is repeated on the main model.
async function structured(opts) {
  const gen = await import('./gen.js');
  const model = process.env.LIBRARY_MODEL || 'claude-haiku-5-5';
  try { return await gen.structured({ ...opts, model, effort: 'low' }); } catch (e) {
    if (e.waitingLlm) throw e;
    console.log(`library: ${model} failed (${e.message.slice(0, 160)}); using the main model for this cue`);
    return gen.structured(opts);
  }
}

export async function pick(kind, prompt, seconds, { queries: given } = {}) {
  const { queries } = given?.length ? { queries: given } : await structured({
    system: 'You find recordings in public-domain audio archives for a radio drama: Freesound and Wikimedia Commons (sound effects, field recordings, modern public-domain music) and the Internet Archive\'s early records (78rpm discs from the 1890s to the 1920s: marches, waltzes, opera, hymns, popular songs, dance bands, classical works).',
    prompt: kind === 'music'
      ? `Write 5 search queries (1-4 words each) for a REAL piece, genre or tradition that suits this music cue. Name specific period-appropriate composers and works where you can (e.g. "Handel Water Music", "Sousa march", "fife and drum", "string quartet", "harpsichord"), from the most fitting to the most general. Plain words only, no quotation marks or operators.\nCue: "${prompt}"`
      : `Sound files are titled simply (e.g. "Door creak", "Wind", "Footsteps snow", "Horse neigh", "Crowd murmur"). Write 5 search queries of 1-3 plain words for the main sound in this effect cue, from the most specific to the most general. Plain words only, no quotation marks or operators.\nCue: "${prompt}"`,
    schema: QUERY_SCHEMA, maxTokens: 2000, operation: 'library_search',
    fake: () => ({ queries: [String(prompt).split(/[.,;]/)[0].split(/\s+/).slice(0, 3).join(' ')] }),
  });
  const clean = (queries || []).map((q) => String(q).replace(/["()]/g, ' ').replace(/\b(AND|OR|NOT)\b/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const { candidates, errors } = await gather(kind, clean);
  if (!candidates.length && errors.length) throw new Error(`The public-domain library could not be searched: ${errors.join('; ').slice(0, 400)}`);
  if (!candidates.length) throw Object.assign(new Error(`No public-domain recording found for "${String(prompt).slice(0, 80)}"`), { skippable: true, permanent: true });
  const { index, reason, alternatives } = await structured({
    system: 'You choose recordings for a period radio drama. A reasonable approximation is fine: it only has to suit the moment and not jar. Reject only what is plainly anachronistic (e.g. modern instruments, engines, synthesizers, for a period piece), spoken-word, or unrelated. Prefer clean recordings of about the needed length.',
    prompt: `Cue (${kind}, about ${Math.round(seconds)} s): "${prompt}"\n\nCandidates:\n${candidates.map((c, i) => `[${i}] ${c.title} | ${c.source}${c.year ? `, ${c.year}` : ''} | ${c.description || ''} | ${c.duration ? `${Math.round(c.duration)} s` : 'length unknown'}`).join('\n')}\n\nGive the index of the best usable recording, or -1 only if every candidate would clearly be wrong. Also list up to 8 other usable candidates, best first, as alternatives someone could swap in.`,
    schema: PICK_SCHEMA, maxTokens: 2000, operation: 'library_search',
    fake: () => ({ index: 0, reason: 'test mode' }),
  });
  if (index < 0 || !candidates[index]) throw Object.assign(new Error(`Nothing in the public-domain library fits "${String(prompt).slice(0, 80)}" (${reason})`), { skippable: true, permanent: true });
  // The runners-up are kept with the cue, so another recording can be swapped in from the studio.
  const ranked = [...new Set((alternatives || []).filter((i) => i !== index && candidates[i]))].map((i) => candidates[i]);
  const rest = candidates.filter((c, i) => i !== index && !ranked.includes(c));
  return Object.assign(candidates[index], { alternatives: [...ranked, ...rest].slice(0, 12).map(describe) });
}

// What the studio needs to show, preview and later fetch a candidate (no audio).
export const describe = (c) => ({ title: c.title, artist: c.artist, license: c.license, url: c.url, page: c.page, source: c.source, year: c.year, duration: c.duration, archiveId: c.archiveId, description: String(c.description || '').slice(0, 200) });

// ------------------------------------------------------------------ fetching and fitting to length
// Files are paced by the host that serves them (all Wikimedia traffic shares one gate), and a
// "too many requests" answer is waited out and retried a few times before the job gives up
// (the job queue then retries the whole cue later).
async function download(c) {
  if (c.archiveId) Object.assign(c, await archiveFile(c));
  const host = new URL(c.url).hostname;
  const g = /wikimedia\.org$/.test(host) ? gates.commons : /archive\.org$/.test(host) ? gates.archive : gates.openverse;
  for (let i = 0; ; i++) {
    try { return await g(() => fetchBuffer(c.url, { headers: UA, redirect: 'follow' }, `${c.source} download`)); } catch (e) {
      if (!/\b(429|503)\b/.test(e.message) || i >= 3) throw new Error(e.message.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 300));
      await sleep(5000 * 3 ** i);
    }
  }
}

// Cuts (or, for an ambience bed, loops) a recording to the length asked for, with a fade.
export async function fit(raw, srcExt, seconds, { loop = false } = {}) {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const { run } = await import('../audio.js');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'library-'));
  try {
    const src = path.join(dir, `in${srcExt || '.mp3'}`);
    const out = path.join(dir, 'out.mp3');
    await fs.promises.writeFile(src, raw);
    const len = Math.max(1, seconds);
    const fade = Math.min(2, len / 4);
    await run('ffmpeg', ['-y', '-v', 'error', ...(loop ? ['-stream_loop', '-1'] : []), '-i', src, '-vn',
      '-af', `atrim=duration=${len},afade=t=in:d=${loop ? Math.min(0.5, len / 8).toFixed(2) : '0.02'},afade=t=out:st=${Math.max(0, len - fade).toFixed(2)}:d=${fade.toFixed(2)}`,
      '-ac', '2', '-b:a', '192k', out]);
    return fs.promises.readFile(out);
  } finally { fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export async function fromLibrary(kind, { prompt, seconds, loop = false }) {
  const c = await pick(kind, prompt, seconds);
  return { ...(await fromCandidate(kind, c, { seconds, loop })), alternatives: c.alternatives || [] };
}

// One particular recording (a candidate from a search), fetched and fitted to length.
export async function fromCandidate(kind, cand, { seconds, loop = false }) {
  const c = { ...cand };
  const raw = await download(c);
  const ext = (/\.(mp3|ogg|oga|flac|wav|opus|webm)$/i.exec(new URL(c.url).pathname) || ['.mp3'])[0];
  const buffer = await fit(raw, ext, seconds, { loop: loop && kind === 'sfx' });
  return { buffer, ext: 'mp3', credit: { title: c.title, artist: c.artist, license: c.license, url: c.page, source: c.source }, chosen: describe(c) };
}
