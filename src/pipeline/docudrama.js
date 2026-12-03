// Docudramas: radio documentaries dramatised from the public record.
//
//   brief      what to make, and what to search PAM for
//   find       PAM search -> the matching record(s) -> the primary documents they cite;
//              plus the links and files the user supplied (and, if PAM has nothing,
//              the primary documents found on the web)
//   digest     reads every page of every document (a 550-page report in ~80,000-character
//              parts): facts with page numbers, exact quotations (each checked word for
//              word against the document; any that is not found is dropped), people and
//              dramatisable moments; then the story bible: chronology, people, and an
//              outline sized to the programme's length
//   research   web research for context and for how each real person sounds
//   script     the cue list, part by part from the outline; every spoken cue says whether
//              it states the record, quotes it verbatim, or reconstructs a scene from it,
//              and cites its facts
//   factcheck  every verbatim cue checked against the documents' own text; every spoken
//              cue checked against the facts by a fact-checker; failures corrected or
//              cut, then the script is written to the timeline
// Then the radio-play steps: cast, voice check, perform, effects, music, mix, deliver.
import { q, one } from '../db.js';
import * as gen from '../providers/gen.js';
import { searchPam, readPamRecord, pamEvidence } from '../pam.js';
import { fetchDocument, textOf, addDocument, documentsWithText, listDocuments, parts, findQuote } from '../documents.js';
import { parseSourceList } from '../sources.js';
import * as D from './docuprompts.js';
import * as P from './prompts.js';

const saveBrief = (id, patch) => q(`UPDATE projects SET plan = plan || $2, updated_at=now() WHERE id=$1`, [id, patch]);
const docMode = (p) => p.settings?.mode === 'docudrama';
export { docMode as isDocudrama };

// ------------------------------------------------------------------ brief
export async function docuBrief({ project }) {
  const docs = await listDocuments(project.id);
  const b = await gen.structured({
    system: D.DOCU_BRIEF_SYSTEM, prompt: D.docuBriefPrompt(project, docs), schema: D.DOCU_BRIEF_SCHEMA,
    fake: () => ({ title: project.title !== 'Untitled' ? project.title : 'Test Docudrama', summary: 'Test docudrama', focus: 'the test case', pam_queries: ['test case'], web_queries: [], target_minutes: 10, intensity: 'dramatic', music: true, sfx: true, style_notes: '' }),
  });
  const s = { ...project.settings };
  if (s.intensity === 'auto') s.intensity = b.intensity;
  if (s.musicFromBrief !== false) s.music = b.music;
  if (s.sfxFromBrief !== false) s.sfx = b.sfx;
  if (!s.targetMinutes) s.targetMinutes = Math.max(5, Math.min(120, b.target_minutes || 30));
  const brief = { ...b, author: '', request: project.prompt };
  await q(`UPDATE projects SET plan = plan || $2, settings=$3, title = CASE WHEN title IN ('','Untitled') THEN $4 ELSE title END, updated_at=now() WHERE id=$1`,
    [project.id, { brief }, s, b.title || 'Untitled']);
  return { message: `${b.title}: ${b.focus}; ${s.targetMinutes} minutes; ${b.pam_queries.length ? `PAM search: ${b.pam_queries.map((x) => `"${x}"`).join(', ')}` : 'no PAM search'}` };
}

// ------------------------------------------------------------------ find
export async function find({ project, progress, log }) {
  const brief = project.plan.brief || {};
  const found = [];
  const problems = [];
  const read = async (url, origin, note, extra = {}) => {
    try {
      const d = await fetchDocument(url, { log: (m, l) => log(m, l) });
      if ((d.text || '').length < 200) { problems.push(`${url}: almost no readable text.`); return null; }
      const id = await addDocument(project.id, { origin, title: d.title || note || url, url: d.url || url, note, text: d.text, pages: d.pages || null, meta: extra });
      found.push(`${d.title || url}${d.pages ? ` (${d.pages} pages)` : ''}`);
      await log(`Read ${d.title || url} (${d.text.length.toLocaleString()} characters${d.pages ? `, ${d.pages} pages` : ''}).`);
      return { id, ...d };
    } catch (e) {
      problems.push(`${url}: ${e.message}`);
      await log(`Could not read ${url}: ${e.message}`, 'warn');
      if (e.needsLogin) throw Object.assign(new Error(`${e.message} (Site logins page: add the password for ${e.needsLogin}, then Redo this step.)`), { permanent: true });
      return null;
    }
  };

  // 1. PAM
  const records = [];
  if ((brief.pam_queries || []).length) {
    const seen = new Map();
    for (const [i, qy] of brief.pam_queries.entries()) {
      await progress(0.05 + 0.1 * (i / brief.pam_queries.length), `Searching PAM: "${qy}"`);
      try { for (const r of await searchPam(qy)) { const k = r.id || r.url || r.title; if (!seen.has(k)) seen.set(k, r); } }
      catch (e) {
        if (e.needsLogin) throw Object.assign(new Error(`${e.message} Add PAM's site password on the Site logins page, then Redo this step.`), { permanent: true });
        problems.push(`PAM search "${qy}": ${e.message}`); await log(`PAM search "${qy}" failed: ${e.message}`, 'warn');
      }
    }
    const cands = [...seen.values()];
    await log(`PAM found ${cands.length} record(s) for ${brief.pam_queries.map((x) => `"${x}"`).join(', ')}.`);
    if (cands.length) {
      const pick = await gen.structured({
        system: 'You choose which records in a case database are the story a documentary producer asked for.',
        prompt: D.pickRecordsPrompt(brief, cands), schema: D.PICK_RECORDS_SCHEMA,
        fake: () => ({ chosen: [{ index: 0, why: 'test' }], note: '' }),
      });
      if (!pick.chosen.length) problems.push(`PAM had no record matching the request. ${pick.note}`);
      for (const c of pick.chosen.slice(0, 4)) {
        const rec = cands[c.index]; if (!rec) continue;
        await progress(0.2, `Reading PAM record: ${rec.title}`);
        try {
          const full = await readPamRecord(rec);
          const id = await addDocument(project.id, { origin: 'pam', title: `PAM: ${full.title}`, url: full.url, note: c.why, text: full.text, meta: { pamId: rec.id } });
          records.push({ ...full, docId: id });
          found.push(`PAM: ${full.title}`);
          await log(`PAM record chosen: ${full.title} (${c.why}).`);
        } catch (e) { problems.push(e.message); await log(e.message, 'warn'); }
      }
    }
  }

  // 2. The primary documents behind each PAM record: the files PAM captured as evidence,
  //    and the source pages it cites by address.
  for (const rec of records) {
    const caps = (rec.captures || []).slice(0, 80);
    if (!caps.length) continue;
    const pick = await gen.structured({
      system: 'You choose which sources behind a case record are primary sources worth reading in full.',
      prompt: D.pickLinksPrompt(brief, rec, caps.map((c) => ({ url: c.url || `PAM evidence ${c.evidenceRef}`, label: c.label }))), schema: D.PICK_LINKS_SCHEMA,
      fake: () => ({ chosen: [] }),
    });
    for (const c of pick.chosen.slice(0, 8)) {
      const cap = caps[c.index]; if (!cap) continue;
      await progress(0.35, `Reading source: ${cap.label}`);
      if (cap.evidenceRef) {
        try {
          const ev = await pamEvidence(cap.evidenceRef);
          if (ev.buffer) {
            const t = await textOf(ev.buffer, { type: ev.type, name: ev.name, log: (m, l) => log(m, l) });
            if ((t.text || '').length >= 200) {
              await addDocument(project.id, { origin: 'pam-evidence', title: cap.label || ev.name, url: cap.url || `pam:evidence:${cap.evidenceRef}`, note: c.why, text: t.text, pages: t.pages || null, meta: { evidenceRef: cap.evidenceRef, fromRecord: rec.title } });
              found.push(cap.label || ev.name);
              await log(`Read PAM evidence: ${cap.label || ev.name} (${t.text.length.toLocaleString()} characters${t.pages ? `, ${t.pages} pages` : ''}).`);
              continue;
            }
          } else problems.push(`PAM evidence "${cap.label}" is not released (${ev.state}).`);
        } catch (e) { problems.push(`PAM evidence "${cap.label}": ${e.message}`); await log(`Could not read PAM evidence ${cap.label}: ${e.message}`, 'warn'); }
      }
      if (cap.url) await read(cap.url, 'pam-source', cap.label || c.why, { fromRecord: rec.title });
    }
  }

  // 3. The links the user gave.
  const mine = parseSourceList(project.settings?.researchSources);
  for (const [i, s] of mine.entries()) {
    await progress(0.5 + 0.2 * (i / mine.length), `Reading your source ${i + 1} of ${mine.length}`);
    await read(s.url, 'link', s.note);
  }

  // 4. Nothing yet? Find the primary documents on the web.
  let docs = await listDocuments(project.id);
  if (!docs.length && (brief.web_queries || []).length) {
    await progress(0.75, 'Looking for the primary documents on the web');
    const r = await gen.research({
      system: 'You find primary sources for an investigative documentary: the official documents themselves (reports, declassified releases, court filings) and the most reliable reporting on them. Give direct links (PDFs where they exist).',
      prompt: `Find the primary documents and the best reporting for this story: ${brief.focus || brief.summary}\nClient's request: ${project.prompt}\nSearches to try: ${brief.web_queries.join('; ')}\nList each source with its exact URL and what it is.`,
    });
    const links = r.sources.map((x) => ({ url: x.url, label: x.title || '' }));
    if (links.length) {
      const pick = await gen.structured({
        system: 'You choose which links are primary sources worth reading in full.',
        prompt: D.pickLinksPrompt(brief, { title: 'web search' }, links), schema: D.PICK_LINKS_SCHEMA, fake: () => ({ chosen: [] }),
      });
      for (const c of pick.chosen.slice(0, 8)) { const l = links[c.index]; if (l) await read(l.url, 'web', l.label || c.why); }
    }
    docs = await listDocuments(project.id);
  }

  await saveBrief(project.id, { findNotes: problems });
  if (!docs.length) {
    throw Object.assign(new Error(`No documents to work from. ${problems.join(' ')} Add links or upload the documents on this step, then Redo it.`), { permanent: true });
  }
  const pages = docs.reduce((a, d) => a + (d.pages || 0), 0);
  return { message: `${docs.length} document(s)${pages ? `, ${pages.toLocaleString()} pages` : ''}: ${docs.map((d) => d.title).slice(0, 6).join('; ')}${docs.length > 6 ? '…' : ''}${problems.length ? ` (${problems.length} could not be read)` : ''}` };
}

// ------------------------------------------------------------------ digest
export async function digest({ project, progress, log }) {
  const brief = project.plan.brief || {};
  const docs = await documentsWithText(project.id);
  if (!docs.length) throw Object.assign(new Error('No documents yet: run "Find the record" first, or add documents.'), { permanent: true });
  const jobs = docs.flatMap((d) => { const ps = parts(d.text); return ps.map((part, i) => ({ d, part, i, n: ps.length })); });
  const facts = [], quotes = [], people = [], scenes = [];
  let dropped = 0;
  const label = (d, page) => `${d.title.replace(/^PAM: /, 'PAM record: ')}${page ? `, p. ${page}` : ''}`;
  const one1 = async ({ d, part, i, n }) => gen.structured({
    system: D.DIGEST_SYSTEM, prompt: D.digestPrompt(brief, d, part, i, n), schema: D.DIGEST_SCHEMA, operation: 'document_digest',
    fake: () => ({ facts: [{ statement: `Test fact from ${d.title}`, date: '2002', place: 'Test site', people: ['Test Victim'], page: part.firstPage || 0, attribution: '', weight: 5 }], quotes: [{ text: d.text.replace(/\[\[page \d+\]\]/g, '').trim().split(/\s+/).slice(0, 6).join(' '), speaker: 'Test document', page: part.firstPage || 0, context: 'test' }], people: [{ name: 'Test Victim', role: 'detainee', origin: 'Yemen', age: '30', gender: 'male' }], scenes: [{ title: 'Test scene', description: 'What happened', people: ['Test Victim'], place: 'cell', date: '2002', page: 1 }] }),
  });
  // ChatGPT answers one task at a time; Anthropic can read three parts at once.
  const width = project.settings?.llmProvider === 'chatgpt' ? 1 : 3;
  const results = new Array(jobs.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => {
    while (next < jobs.length) {
      const k = next++;
      results[k] = await one1(jobs[k]);
      done++;
      await progress(0.05 + 0.75 * (done / jobs.length), `Read ${done} of ${jobs.length} part(s) of ${docs.length} document(s)`);
    }
  }));
  for (const [k, r] of results.entries()) {
    const { d } = jobs[k];
    for (const f of r.facts) facts.push({ ...f, id: `F${facts.length + 1}`, doc: d.id, source: label(d, f.page) });
    for (const x of r.quotes) {
      const at = findQuote(x.text, [d]);
      if (!at) { dropped++; continue; }
      quotes.push({ ...x, id: `Q${quotes.length + 1}`, doc: d.id, page: at.page || x.page, source: label(d, at.page || x.page) });
    }
    people.push(...r.people);
    for (const s of r.scenes) scenes.push({ ...s, source: label(d, s.page) });
  }
  if (dropped) await log(`${dropped} quotation(s) were not found word for word in the documents and were dropped.`, 'warn');
  if (!facts.length) throw Object.assign(new Error(`The documents say nothing about "${brief.focus}". Check the documents found, or reword the request.`), { permanent: true });
  // People: one entry per name.
  const byName = new Map();
  for (const x of people) { const k = x.name.toLowerCase().trim(); const o = byName.get(k); byName.set(k, o ? { ...o, role: o.role.length >= x.role.length ? o.role : x.role, origin: o.origin || x.origin, age: o.age || x.age, gender: o.gender || x.gender } : x); }
  // A very long record: keep the facts that matter most for the story bible.
  const ranked = facts.length > 1200 ? [...facts].sort((a, b) => b.weight - a.weight).slice(0, 1200).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))) : facts;
  const minutes = project.settings?.targetMinutes || brief.target_minutes || 30;
  await progress(0.85, 'Building the story bible');
  const bible = await gen.structured({
    system: D.BIBLE_SYSTEM, prompt: D.biblePrompt(brief, ranked, quotes.slice(0, 400), [...byName.values()], scenes.slice(0, 200), minutes), schema: D.BIBLE_SCHEMA, effort: 'high', operation: 'story_bible',
    fake: () => ({ logline: 'Test logline', chronology: [{ when: '2002', event: 'Test', facts: ['F1'] }], people: [{ name: 'Test Victim', who: 'A detainee', facts: ['F1'] }], outline: [{ title: 'Opening', minutes, purpose: 'Hook', treatment: 'Narration and a reading', setting: 'cell', facts: ['F1'], quotes: quotes[0] ? [quotes[0].id] : [] }], gaps: [], notes_for_user: [] }),
  });
  await saveBrief(project.id, { factbase: { facts, quotes, people: [...byName.values()], scenes }, bible, flags: bible.notes_for_user || [] });
  return { message: `${facts.length} facts, ${quotes.length} verified quotations, ${byName.size} people from ${jobs.length} part(s) of ${docs.length} document(s); ${bible.outline.length} scenes planned for ${minutes} minutes` };
}

// ------------------------------------------------------------------ research
export async function docuResearch({ project, progress }) {
  const bible = project.plan.bible || {};
  const notes = await gen.research({ system: 'You are the researcher of an investigative audio documentary about real people and real events. Use web search; prefer official records, court documents and major news organisations; be specific and cite what you rely on. Never speculate about what is not on the record.', prompt: D.docuResearchPrompt(project, bible) });
  await progress(0.6, 'Organising research');
  const r = await gen.structured({
    system: 'You turn research notes into a structured production bible for an audio docudrama about real people.',
    prompt: `${P.researchExtractPrompt(project, notes.text)}
This is a documentary about real people, so: "identity" is the person's nationality, ethnicity and community exactly as the documents or reliable sources state them (e.g. "Yemeni, from Taiz"), or "not established" (never guess); "represents" is the real person themself (or, for someone known only by a pseudonym, what the documents say about them); era_accent is the shared baseline only for the narrator and readers (neutral, serious documentary English), and each person keeps the accent of their own origin; narrator_brief is a serious, compelling investigative-documentary narrator. Include as characters every person who speaks in the outline below, plus "Reader": a neutral, measured voice that reads official documents aloud.
Outline: ${(bible.outline || []).map((s) => `${s.title}: ${s.treatment}`).join(' | ')}`,
    schema: P.RESEARCH_SCHEMA,
    fake: () => ({ summary: 'Test research', period: '2002', era_accent: 'neutral documentary English', characters: [{ name: 'Test Victim', description: 'A detainee', identity: 'Yemeni', gender: 'male', age: '30', represents: 'himself', real_voice: 'Yemeni-accented English', dramatic_voice: 'hoarse', voice_brief: 'young man, Yemeni accent, hoarse' }, { name: 'Reader', description: 'Reads documents', gender: 'female', age: '50', represents: 'the documents', real_voice: 'neutral', dramatic_voice: 'measured', voice_brief: 'measured neutral voice' }], narrator_brief: 'Serious documentary narrator', music: { palette: 'low strings', avoid: 'pop' }, soundscape: 'concrete cells', notes_for_user: [] }),
  });
  await q(`UPDATE projects SET research=$2, updated_at=now() WHERE id=$1`, [project.id, { ...r, docudrama: true, raw: notes.text, sources: notes.sources }]);
  return { message: `${r.characters.length} people profiled; ${notes.sources.length} sources found` };
}

// ------------------------------------------------------------------ script
export async function script({ project, progress, log }) {
  const bible = project.plan.bible, fb = project.plan.factbase;
  if (!bible || !fb) throw Object.assign(new Error('Run "Read the documents" first.'), { permanent: true });
  const research = project.research || {};
  const factById = new Map(fb.facts.map((f) => [f.id, f]));
  const quoteById = new Map(fb.quotes.map((x) => [x.id, x]));
  // Parts of about eight minutes each.
  const groups = []; let cur = [], mins = 0;
  for (const s of bible.outline) {
    if (cur.length && mins + (s.minutes || 3) > 8) { groups.push(cur); cur = []; mins = 0; }
    cur.push(s); mins += s.minutes || 3;
  }
  if (cur.length) groups.push(cur);
  const cues = [], flags = [];
  for (const [i, g] of groups.entries()) {
    await progress(i / groups.length, `Writing part ${i + 1} of ${groups.length}: ${g.map((s) => s.title).join(', ')}`);
    const ids = new Set(g.flatMap((s) => s.facts));
    const factsHere = [...ids].map((x) => factById.get(x)).filter(Boolean);
    // Also the central facts of the whole story, so a scene never contradicts them.
    for (const f of fb.facts) if (f.weight >= 5 && !ids.has(f.id) && factsHere.length < 400) factsHere.push(f);
    const quotesHere = [...new Set(g.flatMap((s) => s.quotes))].map((x) => quoteById.get(x)).filter(Boolean);
    const minutesHere = g.reduce((a, s) => a + (s.minutes || 3), 0);
    let out;
    for (let attempt = 1; attempt <= 3; attempt++) {
      out = await gen.structured({
        system: D.SCRIPT_SYSTEM, prompt: D.scriptPrompt(project, bible, research, g, factsHere, quotesHere, i, groups.length, cues.slice(-5), minutesHere), schema: D.SCRIPT_SCHEMA, effort: 'high',
        fake: () => ({ cues: [
          ...(i === 0 ? [{ type: 'music', role: 'theme', prompt: 'low strings, somber', seconds: 15 }] : []),
          { type: 'scene', scene: i + 1, scene_title: g[0].title, space: 'cellar' },
          { type: 'narration', character: 'Narrator', text: factsHere[0]?.statement || 'Test.', basis: 'record', facts: [factsHere[0]?.id].filter(Boolean) },
          { type: 'sfx', prompt: 'metal cell door slams', seconds: 2, placement: 'foreground' },
          ...(quotesHere[0] ? [{ type: 'line', character: 'Reader', text: quotesHere[0].text, basis: 'verbatim', quote: quotesHere[0].id }] : []),
          ...(i === groups.length - 1 ? [{ type: 'music', role: 'theme', prompt: 'closing theme', seconds: 15 }] : []),
        ], flags: [] }),
      });
      const bad = out.cues.filter((c) => (['line', 'narration'].includes(c.type) && !c.text?.trim()) || (['sfx', 'music'].includes(c.type) && !(c.prompt || c.text)?.trim()));
      if (!bad.length && out.cues.some((c) => ['line', 'narration'].includes(c.type))) break;
      await log(`Part ${i + 1}: ${bad.length} cue(s) came back empty; asking again (attempt ${attempt}).`, 'warn');
      if (attempt === 3) throw new Error(`Part ${i + 1} of the script kept coming back incomplete. Run this step again.`);
    }
    cues.push(...out.cues); flags.push(...(out.flags || []));
  }
  await saveBrief(project.id, { script: cues, flags: [...(bible.notes_for_user || []), ...flags] });
  const spoken = cues.filter((c) => ['line', 'narration'].includes(c.type));
  const words = spoken.reduce((a, c) => a + c.text.split(/\s+/).length, 0);
  return { message: `${spoken.length} spoken cues (${spoken.filter((c) => c.basis === 'verbatim').length} read verbatim from the documents), about ${Math.round(words / D.WORDS_PER_MINUTE)} minutes; ${cues.filter((c) => c.type === 'sfx').length} effects, ${cues.filter((c) => c.type === 'music').length} music cues` };
}

// ------------------------------------------------------------------ fact check
export async function factcheck({ project, progress, log }, writeCues) {
  const fb = project.plan.factbase, bible = project.plan.bible || {};
  const cues = (project.plan.script || []).map((c) => ({ ...c }));
  if (!cues.length) throw Object.assign(new Error('Write the script first.'), { permanent: true });
  const docs = await documentsWithText(project.id);
  const quoteById = new Map(fb.quotes.map((x) => [x.id, x]));
  const report = { verbatimChecked: 0, verbatimFixed: [], corrected: [], cut: [], unresolved: [] };

  // 1. Verbatim cues: the words must be in the documents.
  for (const c of cues) {
    if (!['line', 'narration'].includes(c.type) || c.basis !== 'verbatim') continue;
    report.verbatimChecked++;
    const at = findQuote(c.text, docs);
    if (at) { c.citation = `${at.title}${at.page ? `, p. ${at.page}` : ''}`; continue; }
    const cited = quoteById.get(c.quote);
    if (cited) {
      report.verbatimFixed.push({ was: c.text, now: cited.text, why: `not word for word; replaced with the exact text of ${cited.source}` });
      c.text = cited.text; c.citation = cited.source;
    } else {
      report.verbatimFixed.push({ was: c.text, now: '', why: 'presented as a quotation but not found in the documents; checked as narration instead' });
      c.basis = 'record';
    }
  }

  // 2. Every spoken cue against the facts, in batches.
  const spoken = cues.map((c, i) => ({ ...c, i })).filter((c) => ['line', 'narration'].includes(c.type) && c.basis !== 'verbatim');
  const batches = [];
  for (let k = 0; k < spoken.length; k += 60) batches.push(spoken.slice(k, k + 60));
  const factById = new Map(fb.facts.map((f) => [f.id, f]));
  for (const [bi, batch] of batches.entries()) {
    await progress(0.1 + 0.8 * (bi / batches.length), `Fact-checking cues ${batch[0].i + 1}–${batch[batch.length - 1].i + 1}`);
    const cited = new Set(batch.flatMap((c) => c.facts || []));
    const factsHere = [...cited].map((x) => factById.get(x)).filter(Boolean);
    for (const f of fb.facts) if (!cited.has(f.id) && factsHere.length < 500 && f.weight >= 4) factsHere.push(f);
    const r = await gen.structured({
      system: D.CHECK_SYSTEM, prompt: D.checkPrompt(batch, factsHere, fb.quotes.slice(0, 200), bible.gaps || []), schema: D.CHECK_SCHEMA, effort: 'high', operation: 'fact_check',
      fake: () => ({ problems: [] }),
    });
    for (const pr of r.problems) {
      const c = cues[pr.i]; if (!c || !['line', 'narration'].includes(c.type)) continue;
      if (!pr.corrected.trim()) { report.cut.push({ text: c.text, why: pr.problem }); c.cut = true; continue; }
      report.corrected.push({ was: c.text, now: pr.corrected, why: pr.problem });
      c.text = pr.corrected;
    }
  }
  const final = cues.filter((c) => !c.cut);
  await writeCues(project, final);
  await saveBrief(project.id, { factcheck: report });
  for (const x of report.cut) await log(`Fact check cut: "${x.text.slice(0, 120)}" (${x.why})`, 'warn');
  return { message: `${report.verbatimChecked} quotations checked against the documents (${report.verbatimFixed.length} fixed); ${report.corrected.length} lines corrected and ${report.cut.length} cut by the fact-checker` };
}
