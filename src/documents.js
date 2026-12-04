// Documents a docudrama is made from (PAM records, the primary documents they cite,
// files the user uploads). Every document is kept as full text with "[[page N]]"
// markers, so facts and quotes can be traced back to the page they came from, and
// every quotation in the script can be checked word for word against the original.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from './audio.js';
import { q, one, many } from './db.js';
import { config } from './config.js';
import { fetchWithLogin } from './sitelogins.js';
import { htmlToText } from './sources.js';

const tmpFile = (ext) => path.join(os.tmpdir(), `doc-${process.pid}-${Math.random().toString(36).slice(2)}.${ext}`);

// ------------------------------------------------------------------ text extraction
// A PDF's text with page markers. Pages with (almost) no text layer are scanned images:
// those are transcribed by the language model in batches of pages, unless ocr is false.
export async function pdfText(file, { ocr = true, log = async () => {} } = {}) {
  const out = tmpFile('txt');
  await run('pdftotext', ['-layout', '-enc', 'UTF-8', file, out]);
  const raw = await fs.promises.readFile(out, 'utf8').catch(() => '');
  fs.promises.unlink(out).catch(() => {});
  const pages = raw.split('\f');
  if (pages.length > 1 && !pages[pages.length - 1].trim()) pages.pop();
  const scanned = pages.map((p, i) => (p.replace(/\s+/g, '').length < 80 ? i : -1)).filter((i) => i >= 0);
  if (ocr && scanned.length && !config.fakeProviders && config.anthropicKey) {
    // Transcribe runs of scanned pages, 20 at a time.
    const runs = [];
    for (const i of scanned) {
      const last = runs[runs.length - 1];
      if (last && i === last[1] + 1 && i - last[0] < 20) last[1] = i; else runs.push([i, i]);
    }
    await log(`${scanned.length} of ${pages.length} pages are scanned images; transcribing them (${runs.length} batch${runs.length === 1 ? '' : 'es'}).`);
    const { transcribePdf } = await import('./providers/anthropic.js');
    for (const [a, b] of runs) {
      const part = tmpFile('pdf');
      try {
        await run('qpdf', ['--empty', '--pages', file, `${a + 1}-${b + 1}`, '--', part]);
        const t = await transcribePdf({ pdf: await fs.promises.readFile(part), firstPage: a + 1 });
        const byPage = t.split(/\[\[page (\d+)\]\]/);
        for (let k = 1; k < byPage.length; k += 2) {
          const n = Number(byPage[k]) - 1;
          if (n >= a && n <= b) pages[n] = byPage[k + 1].trim();
        }
      } catch (e) { await log(`Could not transcribe pages ${a + 1}–${b + 1}: ${e.message}`, 'warn'); }
      finally { fs.promises.unlink(part).catch(() => {}); }
    }
  }
  const text = pages.map((p, i) => `[[page ${i + 1}]]\n${p.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()}`).join('\n\n');
  return { text, pages: pages.length };
}

// Text of a file or downloaded body, whatever its kind.
export async function textOf(buffer, { name = '', type = '', ocr = true, log } = {}) {
  const isPdf = /pdf/i.test(type) || /\.pdf$/i.test(name) || buffer.subarray(0, 5).toString('latin1') === '%PDF-';
  if (isPdf) {
    const f = tmpFile('pdf');
    await fs.promises.writeFile(f, buffer);
    try { return await pdfText(f, { ocr, log }); } finally { fs.promises.unlink(f).catch(() => {}); }
  }
  const s = buffer.toString('utf8');
  if (/json/i.test(type) || /^\s*[[{]/.test(s.slice(0, 5))) {
    try { const j = JSON.parse(s); return { text: JSON.stringify(j, null, 1), title: j.title || j.name || j.case?.title || '' }; } catch { /* plain text */ }
  }
  if (/html/i.test(type) || /<html|<body/i.test(s.slice(0, 3000))) {
    return { title: htmlToText(s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim(),
      text: htmlToText(s.replace(/<head[\s>][\s\S]*?<\/head>/i, '').replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, '')) };
  }
  return { text: s };
}

// Download a document (signing in to password-protected sites with the saved login).
export async function fetchDocument(url, opts = {}) {
  const r = await fetchWithLogin(url, { timeout: 180000 });
  const t = await textOf(r.buffer, { type: r.type, name: new URL(r.url).pathname, ...opts });
  return { ...t, url: r.url, type: r.type, links: r.body ? linksIn(r.body, r.url) : [] };
}

// Links on a page that may lead to primary documents (PDFs, document viewers, archives).
export function linksIn(html, base) {
  const out = new Map();
  for (const m of html.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let u; try { u = new URL(m[1], base).toString(); } catch { continue; }
    if (!/^https?:/i.test(u)) continue;
    const label = htmlToText(m[2]).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!out.has(u)) out.set(u, label);
  }
  // JSON records list their sources as plain URLs.
  for (const m of html.matchAll(/"(https?:\/\/[^"\s]+)"/g)) if (!out.has(m[1])) out.set(m[1], '');
  return [...out].map(([url, label]) => ({ url, label }));
}

// ------------------------------------------------------------------ store
export async function addDocument(projectId, { origin = 'link', title = '', url = null, note = '', text = '', pages = null, meta = {} }) {
  const dup = url ? await one('SELECT id FROM project_documents WHERE project_id=$1 AND url=$2', [projectId, url]) : null;
  if (dup) {
    await q('UPDATE project_documents SET title=$2, note=$3, text=$4, chars=$5, pages=$6, meta=$7, origin=$8 WHERE id=$1', [dup.id, title, note, text, text.length, pages, meta, origin]);
    return dup.id;
  }
  const r = await one(`INSERT INTO project_documents (project_id, origin, title, url, note, text, chars, pages, meta)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [projectId, origin, title, url, note, text, text.length, pages, meta]);
  return r.id;
}
export const listDocuments = (projectId) => many(`SELECT id, origin, title, url, note, pages, chars, meta, created_at FROM project_documents WHERE project_id=$1 ORDER BY id`, [projectId]);
export const documentsWithText = (projectId) => many('SELECT * FROM project_documents WHERE project_id=$1 ORDER BY id', [projectId]);
export const removeDocument = (projectId, docId) => q('DELETE FROM project_documents WHERE project_id=$1 AND id=$2', [projectId, docId]);

// ------------------------------------------------------------------ reading in parts
// Split a page-marked text into parts of about `size` characters, at page or paragraph
// breaks. Each part knows the pages it covers.
export function parts(text, size = 80000) {
  const pieces = text.split(/(?=\[\[page \d+\]\])/);
  const out = []; let cur = '';
  const push = () => { if (cur.trim()) out.push(cur); cur = ''; };
  for (const p of pieces) {
    if (cur && cur.length + p.length > size) push();
    if (p.length > size * 1.3) {
      for (const para of p.split(/\n\s*\n/)) { if (cur && cur.length + para.length > size) push(); cur += (cur ? '\n\n' : '') + para; }
    } else cur += p;
  }
  push();
  return out.map((t) => {
    const nums = [...t.matchAll(/\[\[page (\d+)\]\]/g)].map((m) => Number(m[1]));
    return { text: t, firstPage: nums[0] || null, lastPage: nums[nums.length - 1] || null };
  });
}

// ------------------------------------------------------------------ quotations
// Quotations are compared ignoring case, punctuation style, line breaks, hyphenation at
// line ends and page markers, but never the words themselves.
export const norm = (s) => String(s || '')
  .replace(/\[\[page \d+\]\]/g, ' ')
  .replace(/-\s*\n\s*/g, '')
  .replace(/[‘’‚‛`´]/g, "'").replace(/[“”„‟]/g, '"')
  .replace(/[–—−]/g, '-').replace(/…/g, '...')
  .toLowerCase().replace(/[^a-z0-9\[\]]+/g, ' ').trim();

// Where a quotation appears in the documents: { docId, title, page } or null.
// An ellipsis ("...") in the quotation may stand for omitted words: each piece must
// then appear, in order, within a short distance.
export function findQuote(quote, docs) {
  const pieces = String(quote).split(/\.\.\.|…|\[\.\.\.\]/).map(norm).filter((x) => x.length > 0);
  if (!pieces.length) return null;
  for (const d of docs) {
    const hay = d._norm ||= norm(d.text);
    let at = hay.indexOf(pieces[0]);
    while (at >= 0) {
      let pos = at + pieces[0].length, ok = true;
      for (const p of pieces.slice(1)) {
        const nx = hay.indexOf(p, pos);
        if (nx < 0 || nx - pos > 3000) { ok = false; break; }
        pos = nx + p.length;
      }
      if (ok) return { docId: d.id, title: d.title, page: pageAt(d, pieces[0]) };
      at = hay.indexOf(pieces[0], at + 1);
    }
  }
  return null;
}

// The page of a document on which a normalised passage starts.
function pageAt(d, normPiece) {
  if (!/\[\[page \d+\]\]/.test(d.text)) return null;
  for (const m of d.text.split(/(?=\[\[page \d+\]\])/)) {
    if (norm(m).includes(normPiece.slice(0, 60))) return Number(m.match(/\[\[page (\d+)\]\]/)?.[1]) || null;
  }
  return null;
}
