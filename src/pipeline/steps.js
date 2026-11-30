// The production steps. Each step's run() does the work for one project.
import { q, one, many } from '../db.js';
import { config } from '../config.js';
import * as gen from '../providers/gen.js';
import { available as voiceAvailable } from '../providers/voices.js';
import { searchAll, fetchText, chunk, fetchResearchSource, parseSourceList } from '../sources.js';
import { enqueueClips } from './clips.js';
import { layout } from './layout.js';
import { mixProject, masterProject } from './mix.js';
import { deliver } from './deliver.js';
import * as P from './prompts.js';
import { writeWork } from '../methods.js';

export const STEP_DEFS = {
  brief: { label: 'Understand the request', help: 'Reads your instructions: which work, what to cut or change, how dramatic, music and effects.' },
  write: { label: 'Write it', help: 'Writes the new play or book by following the chosen playwright\'s method from the Method Archive: its planning stages in order, an outline, each scene or chapter drafted, then revised against the method\'s checklist.' },
  source: { label: 'Find the text', help: 'Searches Project Gutenberg, Wikisource and the Internet Archive and downloads the best edition. You can paste or upload your own text.' },
  research: { label: 'Research', help: 'Researches the work, its period, its characters, how each should sound, and period-correct music and sound.' },
  adapt: { label: 'Adapt the script', help: 'Turns the text into a performance script with lines, delivery notes, sound effects and music cues, and applies your edits.' },
  cast: { label: 'Cast the voices', help: 'Reuses voices from your character bank, or designs a new voice for each character and saves it to the bank.' },
  perform: { label: 'Record the performance', help: 'Generates every spoken line with its assigned voice and direction.', tracks: ['voice'] },
  sfx: { label: 'Sound effects', help: 'Generates the sound effects the script calls for.', tracks: ['sfx'] },
  music: { label: 'Music', help: 'Composes the theme, scene transitions and underscore beds.', tracks: ['music'] },
  mix: { label: 'Mix', help: 'Evens out every clip\'s level, crossfades clip edges, puts each scene\'s voices in the same room (shared reverb and echo), places everything on the timeline and ducks the music under speech.' },
  master: { label: 'Master', help: 'Masters the whole mix, music included, like a music release: EQ, compression, a true-peak limiter and loudness normalised to -16 LUFS.' },
  deliver: { label: 'Deliver', help: 'Emails you the finished file and a link to the studio.' },
};

// mode "write": an original work written with a method, instead of finding an existing text.
export const stepsFor = (kind, mode = 'adapt') => {
  const front = mode === 'write' ? ['brief', 'research', 'write'] : ['brief', 'source', 'research'];
  return kind === 'audiobook'
    ? [...front, 'adapt', 'cast', 'perform', 'music', 'mix', 'master', 'deliver']
    : [...front, 'adapt', 'cast', 'perform', 'sfx', 'music', 'mix', 'master', 'deliver'];
};

export function defaultSettings(kind) {
  const voiceProvider = [process.env.DEFAULT_VOICE_PROVIDER, 'minimax', 'fal_elevenlabs', 'elevenlabs', 'fish'].filter(Boolean).find(voiceAvailable) || 'minimax';
  return {
    voiceProvider,
    // First source that is set up: Stable Audio, then fal.ai.
    // Music: Mureka by default (Mozart AI once its API is connected); effects: Stable Audio.
    musicProvider: process.env.DEFAULT_MUSIC_PROVIDER || (process.env.GEMINI_API_KEY ? 'google_lyria' : process.env.MUREKA_API_KEY ? 'mureka_music' : 'fal_elevenlabs_music'),
    sfxProvider: process.env.DEFAULT_SFX_PROVIDER || (process.env.ELEVENLABS_API_KEY ? 'elevenlabs_sfx' : process.env.STABILITY_API_KEY ? 'stability_audio' : 'fal_elevenlabs_sfx'),
    music: kind === 'radio_play',
    sfx: kind === 'radio_play',
    intensity: 'auto',
    reuseBankVoices: true,
    email: config.defaultEmail,
    lineGapMs: kind === 'audiobook' ? 600 : 350,
  };
}

const save = (id, col, val) => q(`UPDATE projects SET ${col}=$2, updated_at=now() WHERE id=$1`, [id, val]);
const reload = (id) => one('SELECT * FROM projects WHERE id=$1', [id]);

// ---------------------------------------------------------------- brief
STEP_DEFS.brief.run = async ({ project }) => {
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
    if (speech(c) && speech(prev) && prev.type === c.type && (prev.character || '') === (c.character || '') && !c.overlap_prev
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

async function writeCues(project, rawCues) {
  // No music under dialogue unless the production asks for underscore.
  const cues = mergeSpeeches(rawCues).filter((c) => !(c.type === 'music' && c.role === 'bed' && !project.settings?.musicBeds));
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
      character_name: c.type === 'narration' && (!c.character || /^(narrator|announcer)$/i.test(c.character)) ? narrator : c.character || null,
      role: c.role, seconds: c.seconds, placement: c.placement, nonverbal: c.nonverbal,
      pause_before_ms: c.pause_before_ms, pause_after_ms: c.pause_after_ms, speed: c.speed, pitch: c.pitch, overlap_prev: c.overlap_prev,
      // Acoustic space: the scene's room, unless this voice is somewhere else (a god above, a voice below).
      space: sceneSpace || undefined, space_override: c.type !== 'scene' && c.space && c.space !== sceneSpace ? c.space : undefined,
    };
    await q(`INSERT INTO clips (project_id, seq, scene, scene_title, track, kind, text, direction, emotion, params)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [project.id, i, scene, sceneTitle, track, kind, (track === 'voice' ? c.text : c.prompt || c.text) || '', c.direction || '', c.emotion || null, params]);
  }
}

// ---------------------------------------------------------------- cast
STEP_DEFS.cast.run = async ({ project, progress, log }) => {
  const work = project.plan.brief?.title || project.title;
  const s = project.settings;
  const research = project.research || {};
  const speakers = await many(`SELECT params->>'character_name' AS name, count(*)::int AS n FROM clips
                               WHERE project_id=$1 AND track='voice' GROUP BY 1 ORDER BY 2 DESC`, [project.id]);
  const profiles = new Map((research.characters || []).map((c) => [c.name.toLowerCase(), c]));
  // A character already in the bank keeps its voice (e.g. a second version of the same
  // play reuses the first one's cast); only characters without a voice are designed.
  const existing = new Map();
  for (const x of speakers) {
    const ch = await one(`SELECT c.*, v.description AS voice_description FROM characters c LEFT JOIN voices v ON v.id=c.voice_id
                          WHERE lower(c.work)=lower($1) AND lower(c.name)=lower($2)`, [work, x.name || 'Narrator']);
    if (ch) existing.set(String(x.name || 'Narrator').toLowerCase(), ch);
  }
  const needVoice = speakers.filter((x) => !existing.get(String(x.name || 'Narrator').toLowerCase())?.voice_id || s.recastVoices === true);
  // Cast the new voices together, against the voices already cast, so every voice is
  // unmistakably different, each with its own detailed accent.
  if (project.kind !== 'audiobook' && needVoice.length) {
    await progress(0.01, 'Planning a cast of clearly different voices');
    const plan = await gen.structured({
      system: 'You are the casting director and dialect coach of a radio drama company. A listener has only the voice to tell characters apart, so every voice must be unmistakably different from every other: sex where the text allows it, age, pitch register (bass, baritone, tenor, alto, soprano), timbre (gravelly, reedy, velvety, nasal, breathy, bright), pace and rhythm, and above all accent. Accents are researched and specific to each person: where they were born and raised, their class, schooling, travels and politics, and how those shaped their speech in their own time. Never fall back on a modern General American or a generic "posh British" sound unless that is truly right for the person.',
      prompt: `Work: "${work}". Period and place: ${research.period || ''}. What research says about the speech of the period: ${research.era_accent || 'as the work requires'}.\n` +
        `Characters who need a voice now:\n${needVoice.map((x) => { const pr = profiles.get(String(x.name || '').toLowerCase()) || {}; return `- ${x.name} (${x.n} speeches): ${[pr.description, pr.gender, pr.age, pr.represents && `represents ${pr.represents}`, pr.real_voice && `real voice: ${pr.real_voice}`, pr.voice_brief].filter(Boolean).join('; ')}`; }).join('\n')}\n` +
        `${existing.size ? `Voices already cast in this play (stay clearly different from these):\n${[...existing.values()].filter((c) => c.voice_id).map((c) => `- ${c.name}: ${(c.voice_brief || c.voice_description || '').slice(0, 300)}`).join('\n')}\n` : ''}` +
        `For each character who needs a voice give:\n` +
        `- voice_brief: 3–4 sentences for a voice designer: sex, age, register, timbre, pace, rhythm, and how the voice carries emotion.\n` +
        `- accent_detail: 120–200 words, the precise accent of this person in this period: region and community, class and schooling, rhoticity, the quality of key vowels (for example the vowels in "bath", "lot", "thought", "face", "goat"), consonants, intonation and rhythm, characteristic idioms of pronunciation, and any personal quirks. Say what it should NOT sound like (for example "not modern American, not modern Received Pronunciation"). Make it distinct from every other character's.\n` +
        `- accent_tag: the same accent in at most 12 words, to repeat with every line (for example "1770s Boston merchant-class English, rhotic, clipped, no modern American vowels").`,
      schema: { type: 'object', properties: { voices: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, voice_brief: { type: 'string' }, accent_detail: { type: 'string' }, accent_tag: { type: 'string' } }, required: ['name', 'voice_brief', 'accent_detail', 'accent_tag'] } } }, required: ['voices'] },
      operation: 'cast_plan', maxTokens: 32000,
      fake: () => ({ voices: needVoice.map((x, k) => ({ name: x.name, voice_brief: `Test voice ${k}`, accent_detail: 'Test accent', accent_tag: 'test accent' })) }),
    }).catch((e) => { log(`Casting plan skipped: ${e.message}`); return { voices: [] }; });
    for (const v of plan.voices || []) {
      const key = String(v.name).toLowerCase();
      profiles.set(key, { ...(profiles.get(key) || { name: v.name }), voice_brief: `${v.voice_brief}\nAccent: ${v.accent_detail}`, accent_tag: v.accent_tag });
    }
  }
  let reused = 0, designed = 0;
  for (let i = 0; i < speakers.length; i++) {
    const name = speakers[i].name || 'Narrator';
    await progress(i / speakers.length, `Casting ${name}`);
    const isNarrator = /^(narrator|announcer)$/i.test(name) || name.toLowerCase() === P.narratorName(project).toLowerCase();
    const prof = profiles.get(name.toLowerCase()) || [...profiles.values()].find((p) => (p.aliases || []).some((a) => a.toLowerCase() === name.toLowerCase())) || {};
    let ch = await one('SELECT * FROM characters WHERE lower(work)=lower($1) AND lower(name)=lower($2)', [work, name]);
    if (!ch) {
      ch = await one(`INSERT INTO characters (name, work, description, voice_brief) VALUES ($1,$2,$3,$4) RETURNING *`,
        [name, work, prof.description || (isNarrator ? `Narrator of ${work}` : ''), prof.voice_brief || (isNarrator ? research.narrator_brief || '' : '')]);
    }
    await q('INSERT INTO project_cast (project_id, character_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [project.id, ch.id]);
    await q(`UPDATE clips SET character_id=$3 WHERE project_id=$1 AND params->>'character_name' = $2`, [project.id, speakers[i].name, ch.id]);
    // A character in the bank keeps its voice: one voice per character, never a new one
    // each time (unless this production asks to recast with settings.recastVoices).
    if (ch.voice_id && s.recastVoices !== true) { reused++; continue; }
    const newBrief = prof.voice_brief || (isNarrator ? research.narrator_brief : '') || ch.voice_brief || '';
    await q(`UPDATE characters SET voice_brief=$2, description=COALESCE(NULLIF($3, ''), description),
               performance = COALESCE(performance, '{}'::jsonb) || jsonb_build_object('accent_tag', $4::text), updated_at=now() WHERE id=$1`,
      [ch.id, newBrief, prof.description || '', prof.accent_tag || ch.performance?.accent_tag || '']);
    const brief = P.voiceDesignBrief({ name, work, prof: { ...prof, voice_brief: newBrief }, intensity: s.intensity, isNarrator, research, kind: project.kind });
    // About three minutes of reference speech, written for this character, so the
    // provider learns the voice and accent thoroughly.
    await progress(i / speakers.length, `Writing a three-minute reference reading for ${name}`);
    const ref = await gen.structured({
      system: 'You write reference readings for voice actors: passages that let a voice and its accent be heard fully.',
      prompt: `Write a passage of 430–470 words (about three minutes read aloud) for ${name} in "${work}" to read in their own voice.
Who they are: ${prof.description || ''}
Their voice and accent: ${newBrief}
` +
        `It should be in their own idiom and period, use plenty of words that show off the accent's key sounds, and move through a natural range (calm explanation, a story, a question, warmth, firmness, one moment of strong feeling) without shouting. Plain prose for speaking; no stage directions, no brackets, no headings.`,
      schema: { type: 'object', properties: { passage: { type: 'string' } }, required: ['passage'] },
      operation: 'voice_reference_text', maxTokens: 8000,
      fake: () => ({ passage: P.previewLine(name, research, project) }),
    }).catch(() => ({ passage: P.previewLine(name, research, project) }));
    try {
      const d = await designWithFallbacks(s.voiceProvider, { name, work, brief, prof, isNarrator, previewText: ref.passage, log });
      const { save: saveBlob } = await import('../storage.js');
      const sample = d.sample ? await saveBlob('voices', d.sampleExt || 'mp3', d.sample) : null;
      const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, gender, age, sample_path, origin, tags)
                           VALUES ($1,$2,$3,$4,$5,$6,$7,$9,$8) RETURNING id`,
        [`${name} — ${work}`.slice(0, 120), s.voiceProvider, d.providerVoiceId, brief, prof.gender || null, prof.age || null, sample, [work, project.kind].filter(Boolean), d.stock ? 'stock' : 'designed']);
      await q('UPDATE characters SET voice_id=$2, updated_at=now() WHERE id=$1', [ch.id, v.id]);
      designed++;
    } catch (e) {
      await log(`Could not get a voice for ${name}: ${e.message}`, 'warn');
      throw e;
    }
  }
  return { message: `${speakers.length} roles: ${reused} voices reused from the bank, ${designed} newly designed` };
};

// ---------------------------------------------------------------- perform / sfx / music
STEP_DEFS.perform.run = async ({ project }) => ({ fanout: await enqueueClips(project.id, 'perform', ['voice']), message: await alreadyMade(project.id, 'voice', 'lines') });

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

// Voice design can be refused by a provider's content filter (a villain's description,
// for example). Retry with a plain description of only the sound, then use a stock voice.
const STOCK = { male: ['George', 'Brian', 'Daniel', 'Roger', 'Bill', 'Callum', 'Eric', 'Chris', 'Will', 'Liam', 'Charlie'], female: ['Charlotte', 'Alice', 'Matilda', 'Sarah', 'Laura', 'Lily', 'Jessica', 'Aria', 'Rachel'] };
async function designWithFallbacks(provider, { name, work, brief, prof, isNarrator, previewText, log }) {
  const label = `${name} (${work})`.slice(0, 80);
  try { return await gen.designVoice(provider, { name: label, description: brief, previewText }); }
  catch (e) {
    if (!/content|policy|flagged|moderat|422|400/i.test(e.message)) throw e;
    await log(`The voice description for ${name} was refused by the provider's content filter; retrying with a plain description.`, 'warn');
  }
  const plain = `A ${prof.age || 'mature'} ${prof.gender || ''} voice, clear and expressive, with a theatrical, resonant delivery suited to classic radio drama. ${isNarrator ? 'Authoritative announcer.' : ''}`.replace(/\s+/g, ' ');
  try { return await gen.designVoice(provider, { name: label, description: plain, previewText: 'Good evening. Listen closely, for I have a great deal to tell you.' }); }
  catch (e) { await log(`Plain description for ${name} failed too (${e.message.slice(0, 120)}); using a stock voice.`, 'warn'); }
  if (provider !== 'fal_elevenlabs') throw new Error(`no voice could be designed for ${name}`);
  const pool = /female|woman|lady|girl/i.test(`${prof.gender} ${name}`) ? STOCK.female : STOCK.male;
  const pick = pool[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % pool.length];
  return { providerVoiceId: pick, sample: null, sampleExt: 'mp3', stock: true };
}
