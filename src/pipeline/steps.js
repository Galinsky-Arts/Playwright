// The production steps. Each step's run() does the work for one project.
import { q, one, many } from '../db.js';
import { config } from '../config.js';
import * as gen from '../providers/gen.js';
import { available as voiceAvailable } from '../providers/voices.js';
import { isFree } from '../providers/freevoices.js';
import * as tier from '../freetier.js';
import { searchAll, fetchText, chunk, fetchResearchSource, parseSourceList } from '../sources.js';
import { enqueueClips } from './clips.js';
import { layout } from './layout.js';
import { mixProject, masterProject } from './mix.js';
import { deliver } from './deliver.js';
import * as P from './prompts.js';
import { writeWork } from '../methods.js';
import { runDialect, accentFor } from './dialect.js';
import * as Docu from './docudrama.js';
import { withFrame, isAnnouncer, ANNOUNCER, ANNOUNCER_BRIEF, ANNOUNCER_ACCENT, DEFAULT_COMPANY, DEFAULT_SPONSORS } from './broadcast.js';

export const STEP_DEFS = {
  brief: { label: 'Understand the request', help: 'Reads your instructions: which work, what to cut or change, how dramatic, music and effects.' },
  write: { label: 'Write it', help: 'Writes the new play or book by following the chosen playwright\'s method from the Method Archive: its planning stages in order, an outline, each scene or chapter drafted, then revised against the method\'s checklist. A moral from the Moral Bank is drawn on only if one genuinely fits the work.' },
  source: { label: 'Find the text', help: 'Searches Project Gutenberg, Wikisource and the Internet Archive and downloads the best edition. You can paste or upload your own text.' },
  research: { label: 'Research', help: 'Researches the work, its period, its characters, how each should sound, and period-correct music and sound.' },
  dialect: { label: 'Speech & dialect', help: 'Research sub-step, before casting: identifies the real person behind each character (birthplace, schooling, age, time in England, class), writes a pronunciation specification argued from period evidence (the play\'s own rhymes, period grammarians, misspellings, pronouncing dictionaries, dialect atlases), annotates every affected word in IPA, and decides how the accent is voiced: coached guide recordings converted by speech-to-speech, phoneme-tagged speech, or, when no engine can follow the specification, the closest living accent of the same community and region, described to the engine and identical for everyone in a speech tier.' },
  adapt: { label: 'Adapt the script', help: 'Turns the text into a performance script with lines, delivery notes, sound effects and music cues, and applies your edits.' },
  cast: { label: 'Cast the voices', help: 'Reuses voices from your character bank, or designs a new voice for each character and saves it to the bank.' },
  voicecheck: { label: 'Check the voices', help: 'Listens to every voice just cast and compares it with who the character really is: sex, age, accent and temperament (so a bold young soldier never comes out as a child). A wrong voice is redesigned with the correction stated; one still wrong after two redesigns is flagged for you.' },
  perform: { label: 'Record the performance', help: 'Generates every spoken line with its assigned voice and direction.', tracks: ['voice'] },
  sfx: { label: 'Sound effects', help: 'Generates the sound effects the script calls for.', tracks: ['sfx'] },
  music: { label: 'Music', help: 'Composes the theme, scene transitions and underscore beds.', tracks: ['music'] },
  mix: { label: 'Mix', help: 'Places every clip on the timeline exactly as generated, each at its studio row\'s pan and volume. No post-processing.' },
  master: { label: 'Export', help: 'Encodes the finished file. No mastering or other post-processing.' },
  deliver: { label: 'Deliver', help: 'Emails you the finished file and a link to the studio.' },
  // Docudramas (mode "docudrama"): radio documentaries dramatised from the public record.
  find: { label: 'Find the record', help: 'Searches PAM for the case you described, chooses the matching record, and downloads the primary documents it cites (reports, declassified cables, court filings), with any links and files you add. Scanned PDF pages are transcribed. If PAM has nothing, it looks for the primary documents on the web.' },
  digest: { label: 'Read the documents', help: 'Reads every page of every document (a 550-page report in parts) and extracts the record: facts with page numbers, exact quotations (each checked word for word against the document), the people, and the moments described closely enough to dramatise. Then builds the story bible: chronology, people, and a scene outline sized to the programme\'s length.' },
  script: { label: 'Write the docudrama', help: 'Writes the programme scene by scene: a narrator carrying the facts, the documents read aloud in their own words, and dramatised scenes reconstructed only from what the record says happened, with music and sound effects. Every spoken line cites the facts it rests on.' },
  factcheck: { label: 'Check every fact', help: 'Checks every quotation word for word against the documents, and every spoken line against the extracted facts; anything the record does not support is corrected or cut. The checked script then goes to the timeline.' },
};

// mode "write": an original work written with a method, instead of finding an existing text.
export const stepsFor = (kind, mode = 'adapt') => {
  if (mode === 'docudrama') return ['brief', 'find', 'digest', 'research', 'script', 'factcheck', 'cast', 'voicecheck', 'perform', 'sfx', 'music', 'mix', 'master', 'deliver'];
  const front = mode === 'write' ? ['brief', 'research', 'write'] : ['brief', 'source', 'research'];
  return kind === 'audiobook'
    ? [...front, 'adapt', 'cast', 'voicecheck', 'perform', 'music', 'mix', 'master', 'deliver']
    : [...front, 'adapt', 'dialect', 'cast', 'voicecheck', 'perform', 'sfx', 'music', 'mix', 'master', 'deliver'];
};

export function defaultSettings(kind) {
  // ElevenLabs is the default: characters are cast from its voice library (real voices of the
  // right sex, age and accent; see providers/elevenlibrary.js). DEFAULT_VOICE_PROVIDER overrides.
  const voiceProvider = [process.env.DEFAULT_VOICE_PROVIDER, 'elevenlabs', 'fish', 'chatterbox', 'free_pool', 'minimax', 'fal_elevenlabs'].filter(Boolean).find(voiceAvailable) || 'elevenlabs';
  return {
    voiceProvider,
    // Blended casting: the engine for a character no blend can be made for (Fish Audio Drama 3).
    blendFallback: process.env.BLEND_FALLBACK_PROVIDER || 'fish',
    // Music and effects come from the public-domain library by default (no cost). The
    // generators stay available on the production form, and as the fallback below.
    // Mozart AI once its key is set; otherwise the public-domain library.
    musicProvider: process.env.DEFAULT_MUSIC_PROVIDER || (process.env.MOZART_API_KEY ? 'mozart_music' : 'commons'),
    sfxProvider: process.env.DEFAULT_SFX_PROVIDER || 'commons',
    // When the library has nothing that fits a cue: '' leaves the cue silent (free);
    // a generator's key makes that cue with the generator instead (paid).
    musicFallback: process.env.DEFAULT_MUSIC_FALLBACK || '',
    sfxFallback: process.env.DEFAULT_SFX_FALLBACK || '',
    music: kind === 'radio_play',
    sfx: kind === 'radio_play',
    intensity: 'auto',
    reuseBankVoices: true,
    email: config.defaultEmail,
    lineGapMs: kind === 'audiobook' ? 600 : 350,
    // How the period accent is voiced (see src/pipeline/dialect.js): auto picks the most
    // accurate method the voice engine supports, else the closest living accent of the same community, described.
    accentMethod: 'auto',
    // Who does the writing and research: 'anthropic' (paid per call, runs straight through)
    // or 'chatgpt' (your ChatGPT Business agent, through the MCP endpoint; see src/mcp.js).
    llmProvider: process.env.DEFAULT_LLM_PROVIDER === 'chatgpt' ? 'chatgpt' : 'anthropic',
    // No post-processing: clips are mixed exactly as generated (each studio row panned).
    // Voices are clean by default ('none'); an old-time radio sound can be designed into
    // the announcer's voice ('announcer') or every voice ('all'), but it sounds like a poor
    // recording, so it is off unless asked for.
    postProcessing: false,
    radioVoice: 'none',
    // The broadcast frame: the announcer opens and closes with the company and sponsors.
    company: DEFAULT_COMPANY,
    sponsors: DEFAULT_SPONSORS,
  };
}

const save = (id, col, val) => q(`UPDATE projects SET ${col}=$2, updated_at=now() WHERE id=$1`, [id, val]);
const reload = (id) => one('SELECT * FROM projects WHERE id=$1', [id]);

// ---------------------------------------------------------------- brief
STEP_DEFS.brief.run = async ({ project, ...ctx }) => {
  if (Docu.isDocudrama(project)) return Docu.docuBrief({ project, ...ctx });
  const brief = await gen.structured({
    system: P.BRIEF_SYSTEM,
    prompt: P.briefPrompt(project),
    schema: P.BRIEF_SCHEMA,
    fake: () => ({ title: project.title || 'Test Work', author: 'Test Author', search_query: project.title || 'test', edit_instructions: [], intensity: 'dramatic', music: project.kind === 'radio_play', sfx: project.kind === 'radio_play', style_notes: '', genre: 'drama', summary: 'Test brief' }),
  });
  const s = { ...project.settings };
  if (s.intensity === 'auto') s.intensity = brief.intensity;
  if (s.musicFromBrief !== false && brief.music != null) s.music = brief.music;
  if (s.sfxFromBrief !== false && brief.sfx != null && project.kind === 'radio_play') s.sfx = brief.sfx;
  await q(`UPDATE projects SET plan = plan || $2, settings=$3, title = CASE WHEN title IN ('','Untitled') THEN $4 ELSE title END, updated_at=now() WHERE id=$1`,
    [project.id, { brief }, s, brief.title || 'Untitled']);
  return { message: `${brief.title}${brief.author ? ` by ${brief.author}` : ''}; ${brief.edit_instructions.length} edit instruction(s); delivery: ${s.intensity}` };
};

// ---------------------------------------------------------------- write
STEP_DEFS.write.run = (ctx) => writeWork(ctx);

// ---------------------------------------------------------------- source
STEP_DEFS.source.run = async ({ project, progress, log }) => {
  if (project.source?.text?.length > 200) return { message: `Using the text you provided (${project.source.text.length.toLocaleString()} characters)` };
  const brief = project.plan.brief || {};
  if (config.fakeProviders) {
    const text = P.FAKE_PLAY;
    await save(project.id, 'source', { origin: 'test', title: brief.title, author: brief.author, text });
    return { message: 'Loaded test text' };
  }
  const queries = [brief.search_query, [brief.title, brief.author].filter(Boolean).join(' '), brief.title].filter(Boolean);
  let cands = [];
  for (const qy of [...new Set(queries)]) { cands = await searchAll(qy); if (cands.length) break; }
  // Gutenberg's search can refuse cloud servers; try the ebook number the brief suggested.
  if (brief.gutenberg_id > 0 && !cands.some((c) => c.origin === 'gutenberg' && c.id === brief.gutenberg_id)) {
    cands.unshift({ origin: 'gutenberg', id: brief.gutenberg_id, title: `${brief.title} (Project Gutenberg #${brief.gutenberg_id}, number suggested from memory; check the text)`, author: brief.author || '', url: `https://www.gutenberg.org/ebooks/${brief.gutenberg_id}` });
  }
  if (!cands.length) throw Object.assign(new Error(`No public-domain text found for "${queries[0]}". Paste or upload the text on the project page, then run this step again.`), { permanent: true });
  await progress(0.3, `Found ${cands.length} candidate editions`);
  const pick = await gen.structured({
    system: 'You choose the best public-domain edition of a literary work for a performance.',
    prompt: P.pickPrompt(brief, cands),
    schema: { type: 'object', properties: { ranking: { type: 'array', items: { type: 'integer' }, description: 'candidate indexes, best first; only plausible matches' }, reason: { type: 'string' } }, required: ['ranking', 'reason'] },
  });
  for (const idx of pick.ranking.slice(0, 4)) {
    const c = cands[idx]; if (!c) continue;
    try {
      const text = await fetchText(c);
      if (text.length < 1500) { await log(`${c.title} (${c.origin}) was too short; trying the next one.`, 'warn'); continue; }
      const key = (brief.title || '').toLowerCase().replace(/^(the|a|an)\s+/, '').split(/\W+/).filter((w) => w.length > 2);
      if (key.length && !key.some((w) => text.slice(0, 6000).toLowerCase().includes(w))) { await log(`${c.title} (${c.origin}) does not look like "${brief.title}"; trying the next one.`, 'warn'); continue; }
      await save(project.id, 'source', { ...c, text, candidates: cands, reason: pick.reason });
      return { message: `${c.title} — ${c.origin} (${text.length.toLocaleString()} characters)` };
    } catch (e) { await log(`Could not download ${c.title} from ${c.origin}: ${e.message}`, 'warn'); }
  }
  throw new Error('None of the matching editions could be downloaded. Paste or upload the text, then run this step again.');
};

// ---------------------------------------------------------------- research
STEP_DEFS.research.run = async ({ project, progress, log }) => {
  if (Docu.isDocudrama(project)) return Docu.docuResearch({ project, progress, log });
  // The user's own research sources (PAM records, articles) are read first and lead the research.
  const supplied = [], problems = [];
  const list = parseSourceList(project.settings?.researchSources);
  let budget = 90000;
  for (const [i, src] of list.entries()) {
    await progress(0.02 + (i / Math.max(1, list.length)) * 0.15, `Reading your source ${i + 1} of ${list.length}`);
    try {
      const r = await fetchResearchSource(src.url);
      const text = r.text.slice(0, Math.max(2000, Math.min(25000, budget)));
      budget -= text.length;
      if (r.text.length < 200) problems.push(`${src.url}: the page had almost no readable text (${r.text.length} characters). If it is an app page, link the record's API or printable address, or paste the text as a note.`);
      supplied.push({ ...src, title: r.title || src.note || src.url, text });
      await log(`Read your source ${src.url} (${r.text.length.toLocaleString()} characters).`);
    } catch (e) {
      problems.push(`${src.url}: ${e.message}`);
      supplied.push({ ...src, title: src.note || src.url, text: '', error: e.message });
      await log(`Could not read your source ${src.url}: ${e.message}`, 'warn');
    }
  }
  const notes = await gen.research({ system: P.RESEARCH_SYSTEM, prompt: P.researchPrompt(project, supplied) });
  await progress(0.6, 'Organising research');
  const r = await gen.structured({
    system: 'You turn research notes into a structured production bible for an audio production.',
    prompt: P.researchExtractPrompt(project, notes.text),
    schema: P.RESEARCH_SCHEMA,
    fake: () => ({ summary: 'Test research', period: '1775, Boston', era_accent: '1770s Massachusetts Bay, educated colonial New England speech', characters: [{ name: 'Hateall', description: 'A tory', gender: 'male', age: 'middle-aged', voice_brief: 'gruff, booming baritone' }, { name: 'Sylla', description: 'A general', gender: 'male', age: 'older', voice_brief: 'weary bass' }], narrator_brief: 'Warm, clear narrator', music: { palette: 'fife and drum, harpsichord', avoid: 'synths', cues: ['opening theme'] }, soundscape: 'candlelit parlour', notes_for_user: [] }),
  });
  const mine = supplied.map((x) => ({ title: x.title, url: x.url, note: x.note, provided: true, ...(x.error ? { error: x.error } : {}) }));
  const sources = [...mine, ...notes.sources.filter((x) => !mine.some((m) => m.url === x.url))];
  const provided_text = supplied.filter((x) => x.text).map((x) => `[${x.title}] ${x.url}${x.note ? ` (${x.note})` : ''}\n${x.text}`).join('\n\n---\n\n').slice(0, 60000);
  await save(project.id, 'research', { ...r, notes_for_user: [...problems, ...(r.notes_for_user || [])], raw: notes.text, sources, provided_text });
  return { message: `${r.characters.length} characters profiled; ${notes.sources.length} sources found${list.length ? `; ${supplied.filter((x) => !x.error).length} of ${list.length} of your sources read` : ''}` };
};

// ---------------------------------------------------------------- docudrama
STEP_DEFS.find.run = (ctx) => Docu.find(ctx);
STEP_DEFS.digest.run = (ctx) => Docu.digest(ctx);
STEP_DEFS.script.run = (ctx) => Docu.script(ctx);
STEP_DEFS.factcheck.run = (ctx) => Docu.factcheck(ctx, writeCues);

// ---------------------------------------------------------------- dialect
STEP_DEFS.dialect.run = (ctx) => runDialect(ctx);

// ---------------------------------------------------------------- adapt
STEP_DEFS.adapt.run = async (ctx) => (ctx.project.kind === 'audiobook' ? adaptAudiobook(ctx) : adaptRadioPlay(ctx));

async function adaptRadioPlay({ project, progress, log }) {
  const text = project.source.text || '';
  const pieces = chunk(text, 12000);
  const cues = []; const edits = []; const flags = [];
  for (let i = 0; i < pieces.length; i++) {
    await progress(i / pieces.length, `Adapting part ${i + 1} of ${pieces.length}`);
    // Check each part before accepting it: every spoken cue needs words, every sound a prompt.
    let out, bad = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      out = await gen.structured({
        system: P.ADAPT_SYSTEM,
        prompt: P.adaptPrompt(project, pieces[i], i, pieces.length, cues.slice(-6)),
        schema: P.ADAPT_SCHEMA,
        fake: () => P.fakeAdapt(i, pieces.length),
      });
      bad = out.cues.filter((c) => (['line', 'narration'].includes(c.type) && !c.text?.trim()) || (['sfx', 'music'].includes(c.type) && !(c.prompt || c.text)?.trim()));
      const spoken = out.cues.filter((c) => ['line', 'narration'].includes(c.type)).length;
      if (spoken > 0 && !bad.length) break;
      await log(`Part ${i + 1}: ${bad.length} of ${out.cues.length} cues came back without words or prompts${spoken ? '' : ' (and no spoken lines at all)'}; asking again (attempt ${attempt}).`, 'warn');
      if (attempt === 3) throw new Error(`Part ${i + 1} of the script kept coming back incomplete (${bad.length} empty cues). Run this step again.`);
    }
    cues.push(...out.cues); edits.push(...(out.edits || [])); flags.push(...(out.flags || []));
  }
  await writeCues(project, cues);
  await q(`UPDATE projects SET plan = plan || $2, updated_at=now() WHERE id=$1`, [project.id, { edits, flags }]);
  for (const f of flags) await log(`Note for you: ${f}`, 'warn');
  const lines = cues.filter((c) => c.type === 'line' || c.type === 'narration').length;
  return { message: `${lines} spoken lines, ${cues.filter((c) => c.type === 'sfx').length} sound effects, ${cues.filter((c) => c.type === 'music').length} music cues; ${edits.length} edits made` };
}

async function adaptAudiobook({ project, progress, log }) {
  let text = project.source.text || '';
  const brief = project.plan.brief || {};
  const edits = [];
  // Find where the work itself starts (skip editor's front matter, contents etc).
  const start = await gen.structured({
    system: 'You find where the body of a book begins in a plain-text edition.',
    prompt: `Below is the beginning of a plain-text edition. Quote, exactly, the first 6-12 words of the first line that should be read aloud in an audiobook (title page and author are fine to keep; skip transcriber notes, tables of contents, lists of illustrations, publisher ads).\n\n${text.slice(0, 12000)}`,
    schema: { type: 'object', properties: { first_words: { type: 'string' } }, required: ['first_words'] },
    fake: () => ({ first_words: '' }),
  });
  const at = start.first_words ? text.indexOf(start.first_words) : -1;
  if (at > 0) text = text.slice(at);
  if ((brief.edit_instructions || []).length) {
    const parts = chunk(text, 30000);
    for (let i = 0; i < parts.length; i++) {
      await progress(i / parts.length, `Applying your edits, part ${i + 1} of ${parts.length}`);
      const r = await gen.structured({ system: P.EDIT_SYSTEM, prompt: P.editPrompt(brief, parts[i]), schema: P.EDIT_SCHEMA, fake: () => ({ replacements: [] }) });
      for (const e of r.replacements) {
        if (e.find && parts[i].includes(e.find)) { parts[i] = parts[i].split(e.find).join(e.replace); edits.push({ original: e.find, replacement: e.replace, reason: e.reason }); }
      }
    }
    text = parts.join('\n\n');
  }
  // Chapters and paragraphs become narration clips of up to ~1,200 characters.
  const cues = [];
  const chapterRe = /^\s*(chapter|book|part|act|scene|letter|canto)\b[^\n]{0,80}$/i;
  let scene = 0, sceneTitle = brief.title || '';
  cues.push({ type: 'narration', character: 'Narrator', text: `${brief.title || project.title}${brief.author ? `, by ${brief.author}` : ''}.`, scene_title: sceneTitle, pause_after_ms: 1500 });
  let buf = '';
  const flush = () => { if (buf.trim()) cues.push({ type: 'narration', character: 'Narrator', text: tidy(buf), scene, scene_title: sceneTitle }); buf = ''; };
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.replace(/\s*\n\s*/g, ' ').trim();
    if (!p || /^[\s*_=-]+$/.test(p)) continue;
    if (chapterRe.test(p) && p.length < 90) {
      flush(); scene++; sceneTitle = p;
      cues.push({ type: 'narration', character: 'Narrator', text: tidy(p), scene, scene_title: sceneTitle, pause_after_ms: 1200, pause_before_ms: 1800 });
      continue;
    }
    if (buf.length + p.length > 1200) flush();
    buf += (buf ? '\n\n' : '') + p;
    if (buf.length > 1800) flush();
  }
  flush();
  cues.push({ type: 'narration', character: 'Narrator', text: 'The end.', scene, scene_title: sceneTitle, pause_before_ms: 1500 });
  if (project.settings.music) {
    const pal = project.research?.music?.palette || 'gentle, unobtrusive';
    cues.unshift({ type: 'music', role: 'theme', prompt: `Short opening theme for an audiobook of ${brief.title}. ${pal}. Instrumental.`, seconds: 20 });
    cues.push({ type: 'music', role: 'theme', prompt: `Closing theme for an audiobook of ${brief.title}. ${pal}. Instrumental, ends cleanly.`, seconds: 20 });
  }
  await writeCues(project, cues);
  await q(`UPDATE projects SET plan = plan || $2, updated_at=now() WHERE id=$1`, [project.id, { edits }]);
  if (edits.length) await log(`${edits.length} edits applied to the text.`);
  return { message: `${cues.length} narration segments in ${scene + 1} sections; ${edits.length} edits` };
}
const tidy = (s) => s.replace(/_([^_]+)_/g, '$1').replace(/\[(Illustration|Footnote)[^\]]*\]/gi, '').replace(/[ \t]+/g, ' ').trim();

// Replace the project's script with a new list of cues.
// Consecutive speech cues by the same character with nothing between them become
// one cue: the actor performs the whole speech in one take, with one direction.
export function mergeSpeeches(cues) {
  const out = [];
  for (const c of cues) {
    const prev = out[out.length - 1];
    const speech = (x) => x && (x.type === 'line' || x.type === 'narration') && x.text;
    if (speech(c) && speech(prev) && prev.type === c.type && (prev.character || '') === (c.character || '') && !!prev.announcer === !!c.announcer && !c.overlap_prev
        && (prev.text.length + c.text.length) < 3000) {
      prev.text = `${prev.text.trim()} ${c.text.trim()}`;
      if (!prev.direction && c.direction) prev.direction = c.direction;
      if (!prev.emotion && c.emotion) prev.emotion = c.emotion;
      prev.pause_after_ms = c.pause_after_ms;
      continue;
    }
    out.push({ ...c });
  }
  return out;
}

export async function writeCues(project, rawCues) {
  // No music under dialogue unless the production asks for underscore.
  const cues = mergeSpeeches(withFrame(rawCues, project)).filter((c) => !(c.type === 'music' && c.role === 'bed' && !project.settings?.musicBeds));
  const narrator = P.narratorName(project);
  await q('DELETE FROM clips WHERE project_id=$1', [project.id]);
  let scene = 0, sceneTitle = '', sceneSpace = '';
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    // Structured output fills unused fields with "" or 0: treat those as "not set".
    for (const k of ['role', 'placement', 'nonverbal', 'emotion', 'character', 'prompt', 'direction']) if (c[k] === '') delete c[k];
    for (const k of ['seconds', 'pause_after_ms', 'pause_before_ms', 'scene']) if (!c[k]) delete c[k];
    if (c.overlap_prev === false) delete c.overlap_prev;
    if (c.type === 'scene') { scene = c.scene ?? scene + 1; sceneTitle = c.scene_title || c.text || ''; sceneSpace = c.space || sceneSpace; continue; }
    if (c.scene != null) scene = c.scene;
    if (c.scene_title) sceneTitle = c.scene_title;
    const track = c.type === 'sfx' ? 'sfx' : c.type === 'music' ? 'music' : 'voice';
    const kind = c.type === 'music' ? 'music' : c.type === 'sfx' ? (c.placement === 'background' ? 'ambience' : 'sfx') : c.type;
    const params = {
      character_name: c.announcer ? ANNOUNCER : c.type === 'narration' && (!c.character || /^(narrator|announcer)$/i.test(c.character)) ? narrator : c.character || null,
      role: c.role, seconds: c.seconds, placement: c.placement, nonverbal: c.nonverbal,
      pause_before_ms: c.pause_before_ms, pause_after_ms: c.pause_after_ms, speed: c.speed, pitch: c.pitch, overlap_prev: c.overlap_prev,
      // Acoustic space: the scene's room, unless this voice is somewhere else (a god above, a voice below).
      space: sceneSpace || undefined, space_override: c.type !== 'scene' && c.space && c.space !== sceneSpace ? c.space : undefined,
      // Docudramas: what each spoken line rests on (the record, a verbatim quotation, a reconstruction).
      basis: c.basis || undefined, facts: c.facts?.length ? c.facts : undefined, citation: c.citation || undefined,
    };
    await q(`INSERT INTO clips (project_id, seq, scene, scene_title, track, kind, text, direction, emotion, params)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [project.id, i, scene, sceneTitle, track, kind, (track === 'voice' ? c.text : c.prompt || c.text) || '', c.direction || '', c.emotion || null, params]);
  }
}

// ---------------------------------------------------------------- cast
STEP_DEFS.cast.run = async ({ project, progress, log }) => {
  // A copy made to compare casting methods keeps its own characters (settings.castSet):
  // characters are shared by every production of a work, so without it recasting one copy
  // would recast them all.
  const work = `${project.plan.brief?.title || project.title}${project.settings?.castSet ? ` (${project.settings.castSet} cast)` : ''}`;
  const s = project.settings;
  const research = project.research || {};
  // Casting from the ElevenLabs voice library stops for your review by default: one line per
  // character on a cast sheet, a few minutes to listen, then recording runs (settings.reviewCast: false skips it).
  const fromLibrary = libraryCasting(s);
  if (fromLibrary && s.reviewCast !== false) await q(`UPDATE steps SET mode='manual' WHERE project_id=$1 AND key='cast'`, [project.id]);
  const flags = [];
  const speakers = await many(`SELECT params->>'character_name' AS name, count(*)::int AS n FROM clips
                               WHERE project_id=$1 AND track='voice' GROUP BY 1 ORDER BY 2 DESC`, [project.id]);
  const profiles = new Map((research.characters || []).map((c) => [c.name.toLowerCase(), c]));
  // A character already in the bank keeps its voice (e.g. a second version of the same
  // play reuses the first one's cast); only characters without a voice are designed.
  const existing = new Map();
  for (const x of speakers) {
    const ch = await one(`SELECT c.*, v.description AS voice_description, v.provider AS voice_provider FROM characters c LEFT JOIN voices v ON v.id=c.voice_id
                          WHERE lower(c.work)=lower($1) AND lower(c.name)=lower($2)`, [work, x.name || 'Narrator']);
    if (ch) existing.set(String(x.name || 'Narrator').toLowerCase(), ch);
  }
  // With free voices, a banked voice from a paid provider is not reused (it would cost money).
  const keepsVoice = (c) => !!c?.voice_id && s.recastVoices !== true && (s.voiceProvider !== 'free_pool' || isFree(c.voice_provider));
  const needVoice = speakers.filter((x) => !keepsVoice(existing.get(String(x.name || 'Narrator').toLowerCase())));
  // Cast the new voices together, against the voices already cast, so every voice is
  // unmistakably different. Accents are NOT a way of telling characters apart: each
  // character's accent comes from the Speech & dialect specification (one accent per
  // speech tier, identical word for word), so the cast sounds like one time and place.
  const dialect = research.dialect;
  const planned = needVoice.filter((x) => !isAnnouncer(x.name));
  if (project.kind !== 'audiobook' && planned.length) {
    await progress(0.01, 'Planning a cast of clearly different voices');
    const plan = await gen.structured({
      system: 'You are the casting director of a radio drama company. A listener has only the voice to tell characters apart, so every voice must be unmistakably different from every other by its VOICE: sex where the text allows it, age, pitch register (bass, baritone, tenor, alto, soprano), timbre (gravelly, reedy, velvety, nasal, breathy, bright), weight and pace. Never use accent to tell characters apart: the accent of each character is fixed by the production\'s dialect specification and is given to you; do not change or embellish it. Never describe a rhythm, metre, cadence or pitch pattern (no "measured", "lilting", "sing-song", "rising and falling"): the speech melody must follow the sense of the words like a fine stage actor\'s.',
      prompt: `Work: "${work}". Period and place: ${research.period || ''}.\n` +
        `Characters who need a voice now (each with who they are and the accent the specification fixes):\n${planned.map((x) => { const pr = profiles.get(String(x.name || '').toLowerCase()) || {}; const a = accentFor(dialect, x.name); const who = a?.identity || (pr.identity && !/not established/i.test(pr.identity) ? pr.identity : ''); return `- ${x.name} (${x.n} speeches): ${[who && `WHO: ${who}`, pr.description, a?.person?.real_person && `really ${a.person.real_person}, age ${a.person.age_at_date}`, (a?.sex && a.sex !== 'unknown' ? a.sex : pr.gender), pr.age, pr.dramatic_voice && `temperament: ${pr.dramatic_voice}`].filter(Boolean).join('; ')}. ACCENT (fixed): ${a?.description || research.era_accent || 'as the period requires'}`; }).join('\n')}\n` +
        `${existing.size ? `Voices already cast in this play (stay clearly different from these):\n${[...existing.values()].filter((c) => c.voice_id).map((c) => `- ${c.name}: ${(c.voice_brief || c.voice_description || '').slice(0, 300)}`).join('\n')}\n` : ''}` +
        `For each character who needs a voice give voice_brief: 3–4 sentences for a voice designer, beginning with who they are, their sex and their age in years, e.g. "An African American woman of about 70 from rural Alabama", "A white Southern man of about 46", "An adult man of about 50" (or "A boy of about N" only if the character truly is a child). State the racial or ethnic identity and community whenever WHO gives it: a voice designer that is not told defaults to a voice that is wrong for the character. Leave it out only where WHO is not given. Never use "young", "youthful" or "boyish" alone: a voice designer hears a child; write "a man of about 24, full adult voice". Then register, timbre, weight, pace, and how the voice carries emotion (it must be able to act: anger, contempt, fear, grief, triumph). Do not mention accent or rhythm in it.\nEach voice_brief is read ALONE by a voice designer that knows nothing of the play or the other characters: it must stand entirely on its own. Never mention another character or compare with one (no "Sue's friend", "lighter than Sue's", "the same community", "like her sister", "than the others"); state every quality outright ("a soft, velvety alto", not "less grain than Sue's"). Do not describe the plot or what the character does in the play, only who they are and how the voice sounds.`,
      schema: { type: 'object', properties: { voices: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, voice_brief: { type: 'string' } }, required: ['name', 'voice_brief'] } } }, required: ['voices'] },
      operation: 'cast_plan', maxTokens: 32000,
      fake: () => ({ voices: planned.map((x, k) => ({ name: x.name, voice_brief: `Test voice ${k}` })) }),
    }).catch((e) => { gen.passWaiting(e); log(`Casting plan skipped: ${e.message}`); return { voices: [] }; });
    for (const v of plan.voices || []) {
      const key = String(v.name).toLowerCase();
      const a = accentFor(dialect, v.name);
      const prev = profiles.get(key) || { name: v.name };
      profiles.set(key, { ...prev, identity: a?.identity || prev.identity || '', voice_brief: `${v.voice_brief}\nAccent: ${a?.description || research.era_accent || ''}`, accent_tag: a?.tag || '' });
    }
  }
  let reused = 0, designed = 0;
  // Free voices: what this casting has promised each provider, and voices already taken.
  const pool = s.voiceProvider === 'free_pool' ? { planned: {}, usedVoices: await tier.voicesInUse(project.id) } : null;
  for (let i = 0; i < speakers.length; i++) {
    const name = speakers[i].name || 'Narrator';
    await progress(i / speakers.length, `Casting ${name}`);
    const isNarrator = /^(narrator|announcer)$/i.test(name) || name.toLowerCase() === P.narratorName(project).toLowerCase();
    // The announcer stands outside the play: a golden-age network radio voice, always.
    const prof = isAnnouncer(name) ? { name, gender: 'male', description: 'The golden-age radio announcer who opens and closes the broadcast', voice_brief: ANNOUNCER_BRIEF, accent_tag: ANNOUNCER_ACCENT, announcer: true }
      : profiles.get(name.toLowerCase()) || [...profiles.values()].find((p) => (p.aliases || []).some((a) => a.toLowerCase() === name.toLowerCase())) || {};
    let ch = await one('SELECT * FROM characters WHERE lower(work)=lower($1) AND lower(name)=lower($2)', [work, name]);
    if (!ch) {
      ch = await one(`INSERT INTO characters (name, work, description, voice_brief) VALUES ($1,$2,$3,$4) RETURNING *`,
        [name, work, prof.description || (isNarrator ? `Narrator of ${work}` : ''), prof.voice_brief || (isNarrator ? research.narrator_brief || '' : '')]);
    }
    await q('INSERT INTO project_cast (project_id, character_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [project.id, ch.id]);
    await q(`UPDATE clips SET character_id=$3 WHERE project_id=$1 AND params->>'character_name' = $2`, [project.id, speakers[i].name, ch.id]);
    // A character in the bank keeps its voice: one voice per character, never a new one
    // each time (unless this production asks to recast with settings.recastVoices).
    if (keepsVoice({ ...ch, voice_provider: existing.get(name.toLowerCase())?.voice_provider ?? (await one('SELECT provider FROM voices WHERE id=$1', [ch.voice_id]))?.provider })) { reused++; continue; }
    const newBrief = prof.voice_brief || (isNarrator ? research.narrator_brief : '') || ch.voice_brief || '';
    await q(`UPDATE characters SET voice_brief=$2, description=COALESCE(NULLIF($3, ''), description),
               performance = COALESCE(performance, '{}'::jsonb) || jsonb_build_object('accent_tag', $4::text), updated_at=now() WHERE id=$1`,
      [ch.id, newBrief, prof.description || '', prof.accent_tag || accentFor(dialect, name)?.tag || '']);
    await designCharacterVoice({ project, ch, name, prof: { ...prof, voice_brief: newBrief }, isNarrator, log, pool, flags, progress: (m) => progress(i / speakers.length, m) });
    designed++;
  }
  const flagged = flags.length ? ` Check these first: ${flags.join('; ')}.` : '';
  return { message: `${speakers.length} roles: ${reused} voices reused from the bank, ${designed} newly ${fromLibrary ? 'cast' : 'designed'}.${flagged}` };
};

// Design one character's voice from its brief (with a three-minute reference reading)
// and give it to the character. Used by casting and by the voice check's redesigns.
async function designCharacterVoice({ project, ch, name, prof, isNarrator, log, progress, pool, flags = [] }) {
  const s = project.settings; const research = project.research || {};
  const work = project.plan.brief?.title || project.title;
  const brief = P.voiceDesignBrief({ name, work, prof, intensity: s.intensity, isNarrator, research: { ...research, radioVoice: s.radioVoice }, kind: project.kind });
  // One house announcer for every production (an ElevenLabs voice id in HOUSE_ANNOUNCER_VOICE).
  if (s.voiceProvider === 'elevenlabs' && isAnnouncer(name) && process.env.HOUSE_ANNOUNCER_VOICE) {
    return saveVoice({ project, ch, name, work, brief, prof, d: { providerVoiceId: process.env.HOUSE_ANNOUNCER_VOICE, sample: null, sampleExt: 'mp3', stock: true }, provider: 'elevenlabs' });
  }
  if (libraryCasting(s) && !isAnnouncer(name)) {
    await progress(`Auditioning library voices for ${name}`);
    const d = await castFromVoiceLibrary({ project, ch, name, prof, brief, log, flags });
    if (d) return saveVoice({ project, ch, name, work, brief, prof, d, provider: 'elevenlabs' });
  }
  // Free voices are stock voices: no reference reading is needed, only a short sample.
  if (s.voiceProvider === 'free_pool') {
    await progress(`Choosing a free voice for ${name}`);
    const p = pool || { planned: {}, usedVoices: await tier.voicesInUse(project.id) };
    const need = Math.max(200, await tier.partLength(project.id, ch.id));
    const d = await tier.castFree({ name, prof, brief, previewText: P.previewLine(name, research, project), need, planned: p.planned, usedVoices: p.usedVoices, log });
    return saveVoice({ project, ch, name, work, brief, prof, d, provider: d.provider });
  }
  // About three minutes of reference speech, written for this character, so the
  // provider learns the voice and accent thoroughly.
  await progress(`Writing a three-minute reference reading for ${name}`);
  const ref = await gen.structured({
    system: 'You write reference readings for voice actors: passages that let a voice and its accent be heard fully.',
    prompt: `Write a passage of 430–470 words (about three minutes read aloud) for ${name} in "${work}" to read in their own voice.
Who they are: ${prof.description || ''}
Their voice and accent: ${prof.voice_brief || ''}
` +
      `It should be in their own idiom and period, use plenty of words that show off the accent's key sounds, and move through a natural range (calm explanation, a story, a question, warmth, firmness, one moment of strong feeling) without shouting. Plain prose for speaking, never verse; no stage directions, no brackets, no headings.`,
    schema: { type: 'object', properties: { passage: { type: 'string' } }, required: ['passage'] },
    operation: 'voice_reference_text', maxTokens: 8000,
    fake: () => ({ passage: P.previewLine(name, research, project) }),
  }).catch((e) => { gen.passWaiting(e); return { passage: P.previewLine(name, research, project) }; });
  try {
    await progress(`Designing the voice for ${name}`);
    const d = await designWithFallbacks(s.voiceProvider, { name, work, brief, prof, isNarrator, previewText: ref.passage, log });
    // A blended cast can fall back to another engine for a character (d.provider says which).
    return saveVoice({ project, ch, name, work, brief, prof, d, provider: d.provider || s.voiceProvider });
  } catch (e) {
    await log(`Could not get a voice for ${name}: ${e.message}`, 'warn');
    throw e;
  }
}

async function saveVoice({ project, ch, name, work, brief, prof, d, provider }) {
  const { save: saveBlob } = await import('../storage.js');
  const sample = d.sample ? await saveBlob('voices', d.sampleExt || 'mp3', d.sample) : null;
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, gender, age, sample_path, origin, tags)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$9,$8) RETURNING id`,
    [`${name} — ${work}`.slice(0, 120), provider, d.providerVoiceId, brief, prof.gender || null, prof.age || null, sample, [work, project.kind].filter(Boolean), d.stock ? 'stock' : 'designed']);
  await q('UPDATE characters SET voice_id=$2, updated_at=now() WHERE id=$1', [ch.id, v.id]);
  return v.id;
}

// ---------------------------------------------------------------- voice check
// Listen to every voice cast in this production and compare it with who the character
// is meant to be (sex, age, accent, temperament). A wrong voice (for example a child's
// voice for a bold young soldier, because "young" was read as "child") is replaced with
// a redesign that states the correction; after VOICE_CHECK_RETRIES tries it is flagged.
STEP_DEFS.voicecheck.run = async ({ project, progress, log }) => {
  const { canListen, judgeVoice } = await import('../providers/listen.js');
  const { ensureLocal } = await import('../storage.js');
  const { deleteProviderVoice } = await import('../providers/voices.js');
  const fs = await import('node:fs');
  if (!canListen() && !config.fakeProviders) return { message: 'Skipped: no Gemini API key, so the voices could not be listened to' };
  const research = project.research || {};
  const cast = await many(`SELECT c.*, v.sample_path, v.provider, v.provider_voice_id, v.id AS vid FROM project_cast pc JOIN characters c ON c.id=pc.character_id
                           LEFT JOIN voices v ON v.id=c.voice_id WHERE pc.project_id=$1 ORDER BY c.name`, [project.id]);
  const retries = Number(process.env.VOICE_CHECK_RETRIES || 2);
  let ok = 0, fixed = 0; const flagged = [], unchecked = [];
  for (const [i, ch] of cast.entries()) {
    await progress(i / cast.length, `Listening to ${ch.name}`);
    const isNarrator = ch.name.toLowerCase() === P.narratorName(project).toLowerCase() || /^(narrator|announcer)$/i.test(ch.name);
    const prof = (research.characters || []).find((c) => c.name.toLowerCase() === ch.name.toLowerCase()) || {};
    const a = accentFor(research.dialect, ch.name);
    let voiceId = ch.vid, samplePath = ch.sample_path, brief = ch.voice_brief || '';
    // A voice that already passed for this exact voice is not listened to again.
    if (ch.performance?.voice_check?.voice_id === voiceId && ch.performance.voice_check.matches) { ok++; continue; }
    for (let attempt = 0; ; attempt++) {
      if (!samplePath) { unchecked.push(ch.name); break; }
      const identity = a?.identity || (prof.identity && !/not established/i.test(prof.identity) ? prof.identity : '');
      const intended = [`Name: ${ch.name}${isNarrator ? ' (narrator)' : ''}`, `Who: ${ch.description || prof.description || ''}`,
        identity ? `Identity and community: ${identity}` : '', a?.description ? `Accent intended (the real one, for this community and region): ${a.description}` : '',
        a?.person ? `Really: ${a.person.real_person}, age ${a.person.age_at_date}, ${a.person.sex}` : '', `Sex: ${a?.sex || prof.gender || 'as the description implies'}; age: ${prof.age || a?.person?.age_at_date || 'as the description implies'}`,
        `Voice and accent wanted: ${brief}`].filter(Boolean).join('\n');
      let verdict;
      try {
        const audio = config.fakeProviders ? Buffer.alloc(0) : await fs.promises.readFile(await ensureLocal(samplePath));
        verdict = config.fakeProviders ? { matches: true, perceived_sex: 'male', perceived_age_years: 40, sounds_like_child: false, accent_heard: '', timbre_and_delivery: '', problems: [], correction: '' }
          : await judgeVoice({ audio, mime: /\.wav$/i.test(samplePath) ? 'audio/wav' : 'audio/mpeg', intended });
      } catch (e) { await log(`Voice check could not listen to ${ch.name}: ${e.message}`, 'warn'); unchecked.push(ch.name); break; }
      await q(`UPDATE characters SET performance = COALESCE(performance, '{}'::jsonb) || jsonb_build_object('voice_check', $2::jsonb) WHERE id=$1`,
        [ch.id, JSON.stringify({ ...verdict, voice_id: voiceId, attempt, at: new Date().toISOString() })]);
      if (verdict.matches) { attempt ? fixed++ : ok++; if (attempt) await log(`Voice check: ${ch.name}'s redesigned voice now fits (${verdict.perceived_sex}, about ${verdict.perceived_age_years}).`); break; }
      await log(`Voice check: ${ch.name} sounds wrong (heard ${verdict.perceived_sex}, about ${verdict.perceived_age_years}${verdict.sounds_like_child ? ', a child' : ''}; ${verdict.problems.join('; ')}).${attempt < retries ? ' Redesigning it.' : ''}`, 'warn');
      if (attempt >= retries) { flagged.push(`${ch.name}: ${verdict.problems.join('; ')}`); break; }
      // Redesign with the correction stated plainly, and retire the wrong voice.
      brief = `${brief}\nCORRECTION: ${verdict.correction}`.slice(0, 3000);
      await q('UPDATE characters SET voice_brief=$2 WHERE id=$1', [ch.id, brief]);
      const old = voiceId;
      voiceId = await designCharacterVoice({ project, ch, name: ch.name, prof: { ...prof, voice_brief: brief, gender: a?.sex || prof.gender }, isNarrator, log, progress: (m) => progress(i / cast.length, m) });
      samplePath = (await one('SELECT sample_path FROM voices WHERE id=$1', [voiceId]))?.sample_path;
      const ov = await one('SELECT provider, provider_voice_id FROM voices WHERE id=$1', [old]);
      if (ov) { await deleteProviderVoice(ov.provider, ov.provider_voice_id).catch(() => {}); await q('DELETE FROM voices WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM characters WHERE voice_id=$1)', [old]); }
      // Lines already recorded with the wrong voice are recorded again.
      await q(`UPDATE clips SET status='pending', audio_path=NULL, duration_ms=NULL WHERE project_id=$1 AND character_id=$2 AND track='voice'`, [project.id, ch.id]);
    }
  }
  for (const f of flagged) await log(`Note for you: the voice for ${f} still does not fit after ${retries} redesigns. Choose or design one in the cast list.`, 'warn');
  return { message: `${ok} voices fit their characters${fixed ? `, ${fixed} redesigned after a mismatch` : ''}${flagged.length ? `, ${flagged.length} still wrong (see notes)` : ''}${unchecked.length ? `, ${unchecked.length} not checked (${unchecked.join(', ')})` : ''}` };
};

// ---------------------------------------------------------------- perform / sfx / music
STEP_DEFS.perform.run = async ({ project, progress, log }) => {
  const recast = await recastExhaustedFreeVoices({ project, progress, log });
  const made = await alreadyMade(project.id, 'voice', 'lines');
  return { fanout: await enqueueClips(project.id, 'perform', ['voice']), message: recast ? `${made}; ${recast} recast to another free provider` : made };
};

// A character on a free provider keeps that voice for the whole play. If the provider's
// allowance can no longer carry what the character still has to say, the character is
// recast with another free provider before any line is spoken, and every line already
// recorded in the old voice is recorded again, so the voice never changes mid-play.
async function recastExhaustedFreeVoices({ project, progress, log }) {
  const cast = await many(`SELECT c.*, v.provider FROM project_cast pc JOIN characters c ON c.id=pc.character_id
                           JOIN voices v ON v.id=c.voice_id WHERE pc.project_id=$1`, [project.id]);
  const free = cast.filter((c) => isFree(c.provider));
  if (!free.length) return 0;
  // What each provider still has to carry for this production.
  const owed = {};
  for (const c of free) owed[c.provider] = (owed[c.provider] || 0) + await tier.partLength(project.id, c.id);
  let n = 0;
  const pool = { planned: {}, usedVoices: await tier.voicesInUse(project.id) };
  const research = project.research || {};
  for (const c of free) {
    const part = await tier.partLength(project.id, c.id);
    if (!part || (await tier.remaining(c.provider)) >= owed[c.provider]) continue;
    owed[c.provider] -= part;
    await progress?.(0, `Recasting ${c.name}: ${c.provider}'s free allowance cannot carry the rest of the part`);
    const prof = (research.characters || []).find((x) => x.name.toLowerCase() === c.name.toLowerCase()) || {};
    await q(`UPDATE clips SET status='pending', audio_path=NULL, duration_ms=NULL WHERE project_id=$1 AND character_id=$2 AND track='voice'`, [project.id, c.id]);
    const need = await tier.partLength(project.id, c.id);
    const d = await tier.castFree({ name: c.name, prof, brief: c.voice_brief || '', previewText: P.previewLine(c.name, research, project), need, planned: pool.planned, usedVoices: pool.usedVoices, log });
    await saveVoice({ project, ch: c, name: c.name, work: project.plan?.brief?.title || project.title, brief: c.voice_brief || '', prof, d, provider: d.provider });
    await log(`${c.name} recast with ${d.provider} (the previous free allowance could not carry the rest of the part); their lines will be recorded again in the new voice.`, 'warn');
    n++;
  }
  return n;
}

// Shown when a re-run finds every clip of a track already made.
async function alreadyMade(projectId, track, noun) {
  const r = await one(`SELECT count(*) FILTER (WHERE status='ready')::int AS ready, count(*) FILTER (WHERE status='failed')::int AS failed FROM clips WHERE project_id=$1 AND track=$2`, [projectId, track]);
  return `All ${r.ready} ${noun} were already made${r.failed ? `; ${r.failed} still failed (fix them in the studio)` : ''}`;
}

STEP_DEFS.sfx.run = async ({ project }) => {
  if (!project.settings.sfx) { await q(`UPDATE clips SET status='ready', audio_path=NULL WHERE project_id=$1 AND track='sfx' AND status <> 'ready'`, [project.id]); return { fanout: 0, message: 'Sound effects turned off' }; }
  return { fanout: await enqueueClips(project.id, 'sfx', ['sfx']), message: await alreadyMade(project.id, 'sfx', 'sound effects') };
};

STEP_DEFS.music.run = async ({ project }) => {
  if (!project.settings.music) return { fanout: 0, message: 'Music turned off' };
  // Size underscore beds to their scenes, now that the speech lengths are known.
  await layout(project.id);
  return { fanout: await enqueueClips(project.id, 'music', ['music']), message: await alreadyMade(project.id, 'music', 'music cues') };
};

// ---------------------------------------------------------------- mix / deliver
STEP_DEFS.mix.run = async ({ project, progress }) => {
  await layout(project.id);
  const r = await mixProject(project.id, (f, m) => progress(f, m));
  return { message: `Mixed ${fmt(r.durationMs)}; ready for mastering` };
};

STEP_DEFS.master.run = async ({ project, progress }) => {
  const r = await masterProject(project.id, (f, m) => progress(f, m));
  if (!r.mastered) return { message: `Encoded ${fmt(r.durationMs)} without mastering (${(r.bytes / 1e6).toFixed(1)} MB); post-processing is off for this production` };
  return { message: `Mastered ${fmt(r.durationMs)} at -16 LUFS (${(r.bytes / 1e6).toFixed(1)} MB; the mix measured ${r.measuredLufs.toFixed(1)} LUFS before)` };
};

STEP_DEFS.deliver.run = async ({ project }) => deliver(await reload(project.id));

const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}h ` : ''}${Math.floor((s % 3600) / 60)}m ${s % 60}s`; };

// Library casting: on for ElevenLabs productions unless settings.castFrom is 'design'.
const libraryCasting = (s) => s.voiceProvider === 'elevenlabs' && s.castFrom !== 'design';

// Cast one character from the ElevenLabs voice library (see providers/elevenlibrary.js).
// Returns null when no voice passes, after noting why in flags; the caller then designs one.
async function castFromVoiceLibrary({ project, ch, name, prof, brief, log, flags }) {
  const lib = await import('../providers/elevenlibrary.js');
  const { canListen } = await import('../providers/listen.js');
  const sex = P.voiceSex(prof.gender, `${prof.voice_brief || ''} ${brief}`.slice(0, 400)) || null;
  const age = lib.parseAge(prof.age, prof.voice_brief, brief);
  const firstSentence = String(prof.voice_brief || '').split(/(?<=[.!?])\s/)[0];
  const accentLine = (String(brief).match(/Accent[^:]*:([^\n]*)/) || [])[1] || '';
  const accentText = `${prof.identity && !/not established/i.test(prof.identity) ? prof.identity : ''}. ${firstSentence}. ${accentLine}`;
  // One of the character's own lines, with its direction as an emotion tag.
  const l = await one(`SELECT text, direction FROM clips WHERE project_id=$1 AND track='voice' AND character_id=$2 AND length(text) BETWEEN 60 AND 280
                       ORDER BY length(text) DESC LIMIT 1`, [project.id, ch.id])
    || await one(`SELECT text, direction FROM clips WHERE project_id=$1 AND track='voice' AND character_id=$2 ORDER BY length(text) DESC LIMIT 1`, [project.id, ch.id]);
  const line = l?.text ? `${l.direction ? `[${String(l.direction).replace(/[[\]]/g, '').slice(0, 80)}] ` : ''}${l.text.slice(0, 400)}` : P.previewLine(name, project.research || {}, project);
  const taken = new Set((await many(`SELECT v.provider_voice_id FROM project_cast pc JOIN characters c ON c.id=pc.character_id JOIN voices v ON v.id=c.voice_id
                                      WHERE pc.project_id=$1 AND v.provider='elevenlabs' AND c.id<>$2`, [project.id, ch.id])).map((r) => r.provider_voice_id));
  const intended = [`Name: ${name}`, `Sex: ${sex || 'not stated'}`, `Age: ${age ?? 'not stated'}`, `Who: ${prof.identity || ''} ${prof.description || ''}`, `Voice and accent: ${prof.voice_brief || brief}`].join('\n');
  try {
    const { ranked } = await lib.candidates({ sex, age, accentText, exclude: taken });
    // A second-tier voice (the library had none whose owner names the region) is cast only when
    // a listener can confirm it; otherwise it is left for you.
    const usable = canListen() ? ranked : ranked.filter((c) => c.tier === 'strict');
    if (!usable.length) throw Object.assign(new Error(ranked.length ? 'only second-tier voices are left, and no listener (Gemini) is available to confirm one' : 'no library voice of the right sex, age and accent'), { noFit: true });
    const keep = new Set(usable.map((c) => c.v.voice_id));
    const d = await lib.castFromLibrary({ name, sex, age, accentText, intended, line, exclude: new Set([...taken, ...ranked.filter((c) => !keep.has(c.v.voice_id)).map((c) => c.v.voice_id)]), log });
    const tier = usable.find((c) => c.v.voice_id === d.providerVoiceId)?.tier;
    if (tier === 'second') flags.push(`${name} (second-tier library voice "${d.library.name}")`);
    if (!d.library.heard) flags.push(`${name} (not listened to)`);
    return d;
  } catch (e) {
    if (!e.noFit) throw e;
    flags.push(`${name} (no library voice fit: designed instead; a voice-actor job is drafted under Voice actors)`);
    await log(`${name}: ${e.message}. Designing a voice instead; check it on the cast sheet.`, 'warn');
    const { draftForCharacter } = await import('../hiring.js');
    await draftForCharacter({ project, ch, name, sex, age, accentText: [firstSentence, accentLine].filter(Boolean).join(' ').trim(), identity: prof.identity && !/not established/i.test(prof.identity) ? prof.identity : '', log });
    return null;
  }
}

// Voice design can be refused by a provider's content filter (a villain's description,
// for example). Retry with a plain description of only the sound, then use a stock voice.
const STOCK = { male: ['George', 'Brian', 'Daniel', 'Roger', 'Bill', 'Callum', 'Eric', 'Chris', 'Will', 'Liam', 'Charlie'], female: ['Charlotte', 'Alice', 'Matilda', 'Sarah', 'Laura', 'Lily', 'Jessica', 'Aria', 'Rachel'] };
async function designWithFallbacks(provider, { name, work, brief, prof, isNarrator, previewText, log }) {
  const label = `${name} (${work})`.slice(0, 80);
  try { return await gen.designVoice(provider, { name: label, description: brief, previewText }); }
  catch (e) {
    // Only a real refusal of the description gets the plainer retry. Anything else (a
    // rejected request, a length limit, a network error) is a fault to fix, not a reason to
    // cast a voice with no accent or identity, so it stops casting with the real error.
    if (!/content|policy|flagged|moderat|unsafe|safety|inappropriate/i.test(e.message) || /string_too_long|at most \d+ characters/i.test(e.message)) throw e;
    await log(`The voice description for ${name} was refused by the provider's content filter (${e.message.slice(0, 200)}); retrying with a description of only the sound of the voice.`, 'warn');
  }
  // The retry leaves out the character's deeds but keeps who they are and how they sound:
  // sex, age, identity and community, and the accent.
  const accent = (String(brief).match(/Accent(?: and era[^:]*)?:[^]*?(?:\.\s|$)(?:[^.]*\.){0,2}/) || [''])[0].trim();
  const who = prof.identity && !/not established/i.test(prof.identity) ? `${prof.identity}.` : '';
  const plain = `A ${prof.age || 'mature'} ${prof.gender || ''} voice. ${who} ${accent} ${isNarrator ? 'A warm, authoritative narrator.' : 'Clear and expressive, with real feeling.'} Dry, clean studio recording with no reverb or background noise.`.replace(/\s+/g, ' ').trim();
  try { return await gen.designVoice(provider, { name: label, description: plain, previewText }); }
  catch (e) { await log(`Plain description for ${name} failed too (${e.message.slice(0, 120)}); using a stock voice.`, 'warn'); }
  if (provider !== 'fal_elevenlabs') throw new Error(`no voice could be designed for ${name}`);
  const pool = /female|woman|lady|girl/i.test(`${prof.gender} ${name}`) ? STOCK.female : STOCK.male;
  const pick = pool[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % pool.length];
  return { providerVoiceId: pick, sample: null, sampleExt: 'mp3', stock: true };
}
