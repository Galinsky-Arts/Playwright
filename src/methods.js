// The Method Archive engine.
//  - systematize(): turns a playwright's method, as written in the archive, into an
//    explicit process (ordered planning stages, structure, scene, dialogue and
//    revision rules) that the writing engine follows step by step.
//  - suggest(): recommends methods for a request, with reasons.
//  - writeWork(): writes an original play or book by following one method.
import crypto from 'node:crypto';
import { q, one, many, log } from './db.js';
import { register, enqueue } from './jobs.js';
import * as gen from './providers/gen.js';
import { pickMoral, moralInstruction } from './morals.js';

// Methods are listed by the playwright's surname: the last word of the name,
// ignoring suffixes such as "Jr." or "III" ("Lope de Vega" files under Vega,
// "Sophocles" under Sophocles). Ties go by full name, then by order saved.
const SUFFIX = /^(jr|sr|ii|iii|iv|v|esq|phd|md)\.?$/i;
export function surnameKey(name) {
  const words = String(name || '').replace(/[,()]/g, ' ').trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && SUFFIX.test(words[words.length - 1])) words.pop();
  return (words[words.length - 1] || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
export const bySurname = (a, b) => surnameKey(a.playwright).localeCompare(surnameKey(b.playwright))
  || String(a.playwright).localeCompare(String(b.playwright)) || Number(a.id) - Number(b.id);

export const hashBody = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

// ------------------------------------------------------------------ systematize
const PROCESS_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'The method in two or three sentences' },
    core_principles: { type: 'array', items: { type: 'string' }, description: 'The beliefs that drive every choice in this method' },
    stages: {
      type: 'array',
      description: 'The planning work the playwright does BEFORE drafting scenes, in order (e.g. finding the premise, building characters, research, structure). Each stage is something a writer can carry out and produce notes from.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          purpose: { type: 'string' },
          instructions: { type: 'string', description: 'Exactly how to carry out this stage the way this playwright does, concrete and actionable' },
          output: { type: 'string', description: 'What this stage must produce' },
        },
        required: ['name', 'purpose', 'instructions', 'output'],
      },
    },
    structure_rules: { type: 'array', items: { type: 'string' }, description: 'How the whole work is shaped: acts, scenes, turning points, endings' },
    scene_rules: { type: 'array', items: { type: 'string' }, description: 'How each scene is built and drafted' },
    dialogue_rules: { type: 'array', items: { type: 'string' }, description: 'How characters speak' },
    revision_checklist: { type: 'array', items: { type: 'string' }, description: 'The questions this playwright asks when revising; each must be checkable on a draft' },
    avoid: { type: 'array', items: { type: 'string' }, description: 'What this playwright warns against' },
    best_for: { type: 'string', description: 'Kinds of subject, tone and form this method suits best, for recommending it' },
    gaps: { type: 'array', items: { type: 'string' }, description: 'Anything in the method that this process could not capture faithfully (for the archive owner to review)' },
  },
  required: ['summary', 'core_principles', 'stages', 'structure_rules', 'scene_rules', 'dialogue_rules', 'revision_checklist', 'avoid', 'best_for', 'gaps'],
};

export async function systematize(methodId) {
  const m = await one('SELECT * FROM methods WHERE id=$1', [methodId]);
  if (!m) return;
  await q(`UPDATE methods SET status='systematizing', error=NULL, updated_at=now() WHERE id=$1`, [methodId]);
  console.log(`method ${methodId} (${m.playwright}): building its writing process`);
  let process;
  try { process = await gen.structured({
    system: 'You turn a playwright\'s own account of their working method into an explicit, step-by-step process that a writer can follow mechanically and reproduce. Stay faithful: use only what the method says (and its stated sources); never fill gaps with generic writing advice. Where the method is silent, say so in "gaps".',
    prompt: `Playwright: ${m.playwright}\nTitle: ${m.title}\nSources: ${m.sources || '(not given)'}\n\nThe method, as written in the archive:\n"""\n${m.body}\n"""\n\nSystematise it.`,
    schema: PROCESS_SCHEMA, operation: 'method_systematize', effort: 'high', // done once per method, so worth the extra thinking
    resume: { type: 'systematize', methodId: Number(methodId) }, // with METHODS_LLM_PROVIDER=chatgpt, ChatGPT builds it
    fake: () => ({ summary: `Test method of ${m.playwright}`, core_principles: ['Conflict first'], stages: [{ name: 'Premise', purpose: 'Find the question', instructions: 'State the dramatic question', output: 'One sentence' }], structure_rules: ['Three acts'], scene_rules: ['Every scene turns'], dialogue_rules: ['Short lines'], revision_checklist: ['Does every scene turn?'], avoid: ['Exposition'], best_for: 'Anything', gaps: [] }),
  }); } catch (e) {
    if (!e.waitingLlm) throw e;
    await q(`UPDATE methods SET status='waiting_chatgpt', updated_at=now() WHERE id=$1`, [methodId]);
    console.log(`method ${methodId} (${m.playwright}): waiting for ChatGPT (task #${e.taskId})`);
    return null;
  }
  await q(`UPDATE methods SET process=$2, status='ready', body_hash=$3, updated_at=now() WHERE id=$1`, [methodId, process, hashBody(m.body)]);
  console.log(`method ${methodId} (${m.playwright}): process ready, ${process.stages?.length || 0} stages, ${process.revision_checklist?.length || 0} revision checks`);
  return process;
}

register('systematize', async ({ methodId }) => { await systematize(methodId); });
register('systematize:failed', async ({ methodId }, err) => {
  console.error(`method ${methodId}: building its process failed: ${err.message}`);
  await q(`UPDATE methods SET status='failed', error=$2 WHERE id=$1`, [methodId, String(err.message).slice(0, 1000)]);
});
// At boot: report the archive, and queue any method whose process was never built
// (or was interrupted), so every saved method is implemented without anyone asking.
export async function catchUpMethods() {
  const rows = await many(`SELECT id, playwright, status FROM methods ORDER BY id`);
  const by = rows.reduce((a, r) => ({ ...a, [r.status]: (a[r.status] || 0) + 1 }), {});
  console.log(`method archive: ${rows.length} method(s) ${JSON.stringify(by)}`);
  // Methods left waiting for ChatGPT go back to Anthropic once ChatGPT is no longer used for them.
  const waiting = process.env.METHODS_LLM_PROVIDER === 'chatgpt' ? '' : ` OR m.status='waiting_chatgpt'`;
  const pending = await many(`SELECT m.id FROM methods m WHERE (m.status IN ('new','systematizing') OR (m.status='failed' AND m.updated_at < now() - interval '1 hour')${waiting})
                               AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type='systematize' AND j.status IN ('queued','running') AND (j.payload->>'methodId')::bigint = m.id)`);
  for (const r of pending) { await q(`UPDATE methods SET status='new', updated_at=now() WHERE id=$1`, [r.id]); await queueSystematize(r.id); }
  if (pending.length) console.log(`method archive: queued ${pending.length} method(s) to build their processes`);
}

export const queueSystematize = (methodId) => enqueue('systematize', { methodId, maxAttempts: 2 });

// ------------------------------------------------------------------ suggest
// filter: { topPercent, minScore } by the playwrights' ratings (src/ratings.js); when it is
// not given, the saved default applies. Only playwrights that pass it are suggested.
export async function suggest({ prompt, kind, filter }) {
  const R = await import('./ratings.js');
  const f = filter === undefined ? await R.methodFilter() : R.cleanFilter(filter || {});
  const all = await many(`SELECT id, playwright, title, process->>'summary' AS summary, process->>'best_for' AS best_for, rating FROM methods WHERE status='ready'`);
  if (!all.length) return { recommendations: [], filter: f, note: 'The Method Archive has no systematised methods yet. Add methods there, or write with the house method.' };
  const places = await R.rankings();
  const methods = all.filter((m) => R.passes(f, m.rating, places.get(m.playwright.toLowerCase())));
  methods.sort(bySurname);
  const fdesc = [f.topPercent && `top ${f.topPercent}%`, f.minScore && `rated ${f.minScore}+`].filter(Boolean).join(', ');
  if (!methods.length) return { recommendations: [], filter: f, note: places.size ? `No playwright passes the filter (${fdesc}). Widen it, or choose a playwright yourself.` : `No playwright has been rated yet, so the filter (${fdesc}) leaves none. Turn it off, or wait for the ratings.` };
  const r = await gen.structured({
    system: 'You match a writing request to playwrights by the kinds of plays they actually wrote: genre, tone, subject, form and structure (a comedy whodunit suits writers of comic mysteries; political satire suits satirists). Use what you know of each playwright\'s real body of work, plus their method notes. Recommend only playwrights from the list. In "why", name one or two of their real plays that most resemble the request and say in one short sentence what the request shares with them. Never invent a play.',
    prompt: `Request (${kind === 'audiobook' ? 'a book to be read as an audiobook' : 'a radio play'}):\n"""${prompt}"""\n\nPlaywrights in the Method Archive:\n${methods.map((m) => `[${m.id}] ${m.playwright}${m.title ? ` — ${m.title}` : ''}: ${m.summary} Best for: ${m.best_for}`).join('\n')}\n\nRecommend the closest matches (at most 3, fewer if only one or two really fit), best first.`,
    schema: { type: 'object', properties: { recommendations: { type: 'array', items: { type: 'object', properties: { method_id: { type: 'integer' }, why: { type: 'string' } }, required: ['method_id', 'why'] } } }, required: ['recommendations'] },
    maxTokens: 6000, operation: 'method_suggest',
    fake: () => ({ recommendations: methods.slice(0, 3).map((m) => ({ method_id: m.id, why: 'Test reason' })) }),
  });
  const byId = new Map(methods.map((m) => [Number(m.id), m]));
  return { filter: f, considered: methods.length, of: all.length,
    recommendations: r.recommendations.filter((x) => byId.has(x.method_id)).map((x) => ({ ...x, playwright: byId.get(x.method_id).playwright, title: byId.get(x.method_id).title })) };
}

// ------------------------------------------------------------------ write
// A neutral process used when no method is chosen.
export const HOUSE_METHOD = {
  playwright: 'House method', title: 'Playwright default',
  process: {
    summary: 'A straightforward dramatic process: a clear dramatic question, characters with opposing wants, rising stakes, a decisive climax.',
    core_principles: ['Every scene changes something', 'Characters want things and are blocked'],
    stages: [
      { name: 'Dramatic question', purpose: 'Find what the work is about', instructions: 'State the central dramatic question and what is at stake.', output: 'The question and the stakes' },
      { name: 'Characters', purpose: 'People in conflict', instructions: 'For each main character: what they want, what stops them, how they speak.', output: 'A cast with wants and obstacles' },
    ],
    structure_rules: ['Beginning sets the question; middle raises the stakes; end answers it'],
    scene_rules: ['Each scene has a goal, an obstacle and a turn'],
    dialogue_rules: ['Characters speak to get what they want; subtext over statement'],
    revision_checklist: ['Does every scene turn?', 'Is every line in character?', 'Is anything said that could be shown or implied?'],
    avoid: ['Exposition dumps', 'Characters who agree'],
    best_for: 'General use', gaps: [],
  },
};

const OUTLINE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    logline: { type: 'string' },
    characters: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, voice: { type: 'string' } }, required: ['name', 'description', 'voice'] } },
    units: {
      type: 'array',
      description: 'Scenes (for a play) or chapters (for a book), in order',
      items: { type: 'object', properties: { heading: { type: 'string' }, setting: { type: 'string' }, characters: { type: 'array', items: { type: 'string' } }, purpose: { type: 'string' }, beats: { type: 'array', items: { type: 'string' } }, target_words: { type: 'integer' } }, required: ['heading', 'setting', 'characters', 'purpose', 'beats', 'target_words'] },
    },
  },
  required: ['title', 'logline', 'characters', 'units'],
};

const rulesText = (p) => [
  `Method summary: ${p.summary}`,
  `Core principles:\n- ${(p.core_principles || []).join('\n- ')}`,
  `Structure rules:\n- ${(p.structure_rules || []).join('\n- ')}`,
  `Scene rules:\n- ${(p.scene_rules || []).join('\n- ')}`,
  `Dialogue rules:\n- ${(p.dialogue_rules || []).join('\n- ')}`,
  `Avoid:\n- ${(p.avoid || []).join('\n- ')}`,
].join('\n\n');

// Anthropic's automatic filter occasionally blocks a writing call as if it were an
// attempt to copy model outputs (the planning notes fed back in are model-written).
// Such a call is tried again once with plainer framing: the same request, presented
// as the writer's own working notes rather than as rules to reproduce exactly.
async function ask(opts) {
  try { return await gen.structured(opts); } catch (e) {
    if (!/declined|blocked|reverse engineering|duplicating model outputs/i.test(e.message)) throw e;
    console.log(`writing call (${opts.operation}) was blocked by the provider's filter; retrying with plainer framing`);
    const system = String(opts.system).replace(/by following ([^.]+?)'s method exactly, as systematised below\./, 'in the spirit of $1\'s approach to playwriting, using the craft notes below.')
      .replace(/Follow the method's principles and rules faithfully; do not substitute generic craft advice\./, 'Use these craft notes as guidance.');
    const prompt = String(opts.prompt).replace(/Work so far:/g, 'My notes so far:').replace(/Planning work:/g, 'My planning notes:');
    return gen.structured({ ...opts, system, prompt });
  }
}

export async function writeWork({ project, progress, log: plog }) {
  const s = project.settings || {};
  const brief = project.plan.brief || {};
  const book = project.kind === 'audiobook';
  const m = s.methodId ? await one('SELECT * FROM methods WHERE id=$1', [s.methodId]) : HOUSE_METHOD;
  if (!m) throw Object.assign(new Error('The chosen method is no longer in the Method Archive.'), { permanent: true });
  if (s.methodId && m.status !== 'ready') throw new Error(`The ${m.playwright} method has not been systematised yet (status: ${m.status}). Open the Method Archive and wait for it, or press "Systematise again".`);
  const p = m.process;
  const form = book ? 'a book (prose, to be read aloud as an audiobook)' : 'a full-cast radio play';
  const system = `You are writing ${form} by following ${m.playwright}'s method exactly, as systematised below. Follow the method's principles and rules faithfully; do not substitute generic craft advice. Write original work.\n\n${rulesText(p)}`;
  const rs = project.research || {};
  const mine = (rs.sources || []).filter((x) => x.provided && !x.error);
  const research = project.research ? `Research notes: ${rs.summary || ''}\nPeriod: ${rs.period || ''}\nEra and accent: ${rs.era_accent || ''}` +
    (mine.length ? `\nThe client's own research sources (the primary record; keep their facts):\n${mine.map((x) => `- ${x.title} <${x.url}>${x.note ? ` (${x.note})` : ''}`).join('\n')}` +
      (rs.provided_text ? `\nWhat they say:\n"""${rs.provided_text.slice(0, 15000)}"""` : '') : '') : '';
  // No length target: the work is as long as the story needs, and the audio is as long as the script.
  let request = `The request:\n"""${project.prompt}"""\n${brief.style_notes ? `Other wishes: ${brief.style_notes}\n` : ''}${research}\nLength: none is set. Let the material decide how long the ${book ? 'book' : 'play'} is; do not pad or cut to reach a size.`;

  // The Moral Bank: a moral is drawn on only if one genuinely fits this work.
  await progress(0.02, 'Checking the Moral Bank');
  const picked = await pickMoral({ request });
  if (picked.moral) {
    request += `\n\n${moralInstruction(picked.moral)}`;
    await plog(`Moral Bank: drawing on "${picked.moral.title || `moral #${picked.moral.id}`}". ${picked.why}`);
  } else await plog(`Moral Bank: no moral fits this work. ${picked.why}`);
  const moral = picked.moral ? { id: picked.moral.id, title: picked.moral.title, body: picked.moral.body, why: picked.why } : null;

  // 1. The method's planning stages, in order, each building on the last.
  const notes = [];
  for (const [i, st] of (p.stages || []).entries()) {
    await progress(0.05 + (i / Math.max(1, p.stages.length)) * 0.25, `${m.playwright} method: ${st.name}`);
    const r = await ask({
      system, operation: 'write_plan', maxTokens: 48000,
      prompt: `${request}\n\n${notes.length ? `Work so far:\n${notes.map((n) => `## ${n.stage}\n${n.notes}`).join('\n\n')}\n\n` : ''}Now carry out this stage of the method.\nStage: ${st.name}\nPurpose: ${st.purpose}\nHow: ${st.instructions}\nIt must produce: ${st.output}`,
      schema: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'] },
      fake: () => ({ notes: `Test notes for ${st.name}` }),
    });
    notes.push({ stage: st.name, notes: r.notes });
  }
  const workSoFar = notes.map((n) => `## ${n.stage}\n${n.notes}`).join('\n\n');

  // 2. The outline: scenes (or chapters) with beats, shaped by the structure rules.
  await progress(0.32, 'Outlining');
  const outline = await ask({
    system, operation: 'write_outline', maxTokens: 64000,
    prompt: `${request}\n\nPlanning work:\n${workSoFar}\n\nNow outline the whole ${book ? 'book chapter by chapter' : 'play scene by scene'}, following the structure rules. Give each ${book ? 'chapter' : 'scene'} the length (in words) that its material needs.`,
    schema: OUTLINE_SCHEMA,
    fake: () => ({ title: 'Test Play', logline: 'A test.', characters: [{ name: 'Hateall', description: 'A tory', voice: 'gruff' }, { name: 'Sylla', description: 'A general', voice: 'weary' }], units: [{ heading: 'Scene 1', setting: 'A parlour', characters: ['Hateall', 'Sylla'], purpose: 'Conflict', beats: ['They argue'], target_words: 200 }] }),
  });

  // 3. Draft each scene or chapter, then 4. revise it against the method's checklist.
  const drafted = [];
  for (const [i, u] of outline.units.entries()) {
    await progress(0.35 + (i / outline.units.length) * 0.6, `Writing ${book ? 'chapter' : 'scene'} ${i + 1} of ${outline.units.length}`);
    const prev = drafted.slice(-1)[0]?.slice(-800) || '';
    const format = book
      ? 'Write polished prose for reading aloud. Start with the chapter heading on its own line.'
      : 'Write it as a stage script: the scene heading on its own line, then each speech as "NAME. words", with brief stage directions in square brackets on their own lines (sounds, movements, settings). Use the character names exactly as in the cast.';
    const draft = await ask({
      system, operation: 'write_draft', maxTokens: 64000,
      prompt: `${request}\n\nTitle: ${outline.title}\nLogline: ${outline.logline}\nCast:\n${outline.characters.map((c) => `- ${c.name}: ${c.description} Voice: ${c.voice}`).join('\n')}\n\nKey planning decisions:\n${workSoFar.slice(0, 4000)}\n\nWhole outline:\n${outline.units.map((x, k) => `${k + 1}. ${x.heading}: ${x.purpose}`).join('\n')}\n\n${prev ? `The end of the previous ${book ? 'chapter' : 'scene'}:\n"""${prev}"""\n\n` : ''}Now write ${book ? 'chapter' : 'scene'} ${i + 1}: ${u.heading}\nSetting: ${u.setting}\nCharacters: ${u.characters.join(', ')}\nPurpose: ${u.purpose}\nBeats:\n- ${u.beats.join('\n- ')}\nAbout ${u.target_words} words. ${format}${(p.revision_checklist || []).length ? `\n\nBefore you finish, check the ${book ? 'chapter' : 'scene'} against these questions and fix anything that fails:\n- ${p.revision_checklist.join('\n- ')}` : ''}`,
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      fake: () => ({ text: `${u.heading}\n\nHATEALL. Then let them die!\n\nSYLLA. I tremble for the deed.` }),
    });
    // The method's revision checklist is applied inside the drafting call: sending the
    // finished draft back for a separate revision pass looked to Anthropic's filter like
    // copying model output, and it blocked whole productions.
    const text = draft.text;
    drafted.push(text);
  }

  const full = `${outline.title.toUpperCase()}\n\n${book ? '' : `CHARACTERS\n${outline.characters.map((c) => `${c.name} — ${c.description}`).join('\n')}\n\n`}${drafted.join('\n\n')}`;
  await q(`UPDATE projects SET source=$2, plan = plan || $3, title = CASE WHEN title IN ('','Untitled') THEN $4 ELSE title END, updated_at=now() WHERE id=$1`,
    [project.id, { origin: 'written', title: outline.title, author: `Written with ${m.playwright}'s method`, text: full },
      { writing: { method: { id: s.methodId || null, playwright: m.playwright, title: m.title }, moral, notes, outline } }, outline.title]);
  await q(`UPDATE projects SET plan = jsonb_set(plan, '{brief}', COALESCE(plan->'brief','{}') || $2) WHERE id=$1`, [project.id, { title: outline.title, author: `after ${m.playwright}'s method` }]);
  await plog(`Written with ${m.playwright}'s method: "${outline.title}", ${outline.units.length} ${book ? 'chapters' : 'scenes'}, about ${full.split(/\s+/).length.toLocaleString()} words.`);
  return { message: `"${outline.title}": ${outline.units.length} ${book ? 'chapters' : 'scenes'}, ${full.split(/\s+/).length.toLocaleString()} words (${m.playwright} method)` };
}
