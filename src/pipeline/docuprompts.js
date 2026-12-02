// Prompts and schemas for docudramas: audio documentaries that dramatise the public
// record (a narrator, readings of the documents in their exact words, and scenes
// reconstructed only from what the record says happened).
import { SPACE_ENUM, intensityNote, directionGuide } from './prompts.js';

export const WORDS_PER_MINUTE = 140; // spoken documentary pace, with pauses, music and effects

const TRUTH = `Absolute rule: everything is true to the record. Nothing is invented: no event, person, date, place, number, motive, thought or word that the documents do not support. Where the record is silent, the narration says so ("the cables do not say what he was told") rather than filling the gap. Where sources disagree, the narration says who says what.`;

// ------------------------------------------------------------------ brief
export const DOCU_BRIEF_SYSTEM = `You are the executive producer of an audio documentary company that turns long, dry official records (government reports, declassified cables, court filings, human-rights case files) into gripping radio docudramas: a narrator, readings of the documents in their own words, and dramatised scenes reconstructed strictly from the record, with music and sound effects. You read a client's request and turn it into a precise production brief. ${TRUTH}`;

export const docuBriefPrompt = (p, docs = []) => `Client request:
"""${p.prompt}"""
${docs.length ? `\nThe client has already supplied these documents:\n${docs.map((d) => `- ${d.title || d.url || 'untitled'} (${d.origin}${d.pages ? `, ${d.pages} pages` : ''}${d.note ? `; note: ${d.note}` : ''})`).join('\n')}\n` : ''}
${(p.settings?.researchSources || []).length ? `Links the client gave: ${(p.settings.researchSources).map((s) => `${s.url}${s.note ? ` (${s.note})` : ''}`).join('; ')}\n` : ''}
PAM is the client's Public Accountability Machine: a database of documented abuses of power (victims, perpetrators, incidents, with their source documents). If the client asks to search PAM ("Search PAM for …"), or describes a case without giving the documents, write pam_queries: two to four short searches that would find the matching record (names if given; otherwise the distinctive facts, e.g. "musician executed Iran protests", "hunger strike force-feeding Guantanamo"). Leave pam_queries empty only if the client supplied the documents and did not ask for PAM.
focus: exactly whose story and which events the programme tells, in the client's terms (e.g. "the four newly revealed waterboarding victims in the FBI release"), so a reader of a 500-page document knows what to look for.
target_minutes: the length the client asked for; if they did not say, 30.
Choose intensity from the client's words (default "dramatic").`;

export const DOCU_BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Working title of the programme' },
    summary: { type: 'string', description: 'One sentence: what we are making' },
    focus: { type: 'string' },
    pam_queries: { type: 'array', items: { type: 'string' } },
    web_queries: { type: 'array', items: { type: 'string' }, description: 'Searches for public sources that corroborate or give context (news reports, court rulings, the official documents themselves)' },
    target_minutes: { type: 'integer' },
    intensity: { type: 'string', enum: ['restrained', 'natural', 'dramatic', 'over the top'] },
    music: { type: 'boolean' },
    sfx: { type: 'boolean' },
    style_notes: { type: 'string', description: 'Any other wishes about tone, voices or treatment' },
  },
  required: ['title', 'summary', 'focus', 'pam_queries', 'web_queries', 'target_minutes', 'intensity', 'music', 'sfx', 'style_notes'],
};

// ------------------------------------------------------------------ choose records
export const PICK_RECORDS_SCHEMA = {
  type: 'object',
  properties: {
    chosen: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, why: { type: 'string' } }, required: ['index', 'why'] } },
    note: { type: 'string', description: 'If nothing matches, say what was found instead' },
  },
  required: ['chosen', 'note'],
};
export const pickRecordsPrompt = (brief, cands) => `We are making a documentary about: ${brief.focus || brief.summary}
Client's request: ${brief.request}
Search results from PAM:
${cands.map((c, i) => `[${i}] ${c.title}${c.summary ? ` — ${c.summary.slice(0, 400)}` : ''}`).join('\n')}

Choose the record(s) that are the story the client asked for (usually one; several only if the client asked about several people or one story spans several records). Choose none that do not match.`;

export const PICK_LINKS_SCHEMA = {
  type: 'object',
  properties: { chosen: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, why: { type: 'string' } }, required: ['index', 'why'] } } },
  required: ['chosen'],
};
export const pickLinksPrompt = (brief, record, links) => `Documentary focus: ${brief.focus || brief.summary}
This record was found: "${record.title}". It links to:
${links.map((l, i) => `[${i}] ${l.label || '(no label)'} <${l.url}>`).join('\n')}

Choose the links that are primary sources about this story (the official reports, declassified documents, court filings, testimony, contemporaneous news reports) and worth reading in full. Leave out navigation, social media, donation and unrelated pages. At most 8.`;

// ------------------------------------------------------------------ digest (map)
export const DIGEST_SYSTEM = `You are a meticulous researcher for an investigative documentary, reading primary documents and extracting the factual record. You extract; you never infer, embellish or summarise beyond what the text states. Quotations are copied character for character from the text in front of you (keep the document's spelling, capitals and punctuation; mark omitted words with "..."), never paraphrased. Page numbers come from the "[[page N]]" markers.`;

export const digestPrompt = (brief, doc, part, i, n) => `Documentary focus: ${brief.focus || brief.summary}
Document: "${doc.title}"${doc.url ? ` <${doc.url}>` : ''}${n > 1 ? `, part ${i + 1} of ${n}` : ''}${part.firstPage ? ` (pages ${part.firstPage}–${part.lastPage})` : ''}.

Extract everything in this part that bears on the focus (and nothing that does not):
- facts: each one statement of what the document says happened, to whom, by whom, when and where, with page. Concrete and specific: methods, durations, numbers, what was said, what officials wrote, what was approved and by whom, what was later found or denied. Note the document's own attribution ("according to CIA cables", "the detainee later stated").
- quotes: the passages most powerful read aloud word for word (a cable, an order, a victim's testimony, an official's denial, a finding). Exact text only. Up to 15 in this part, best first.
- people: everyone who matters, with role as the document describes it, nationality/origin and age if stated, and the name or pseudonym the document uses.
- scenes: moments described in enough concrete detail to be dramatised (what was physically done, what was said, by whom, the setting), with page.
If nothing in this part bears on the focus, return empty lists.

"""
${part.text}
"""`;

export const DIGEST_SCHEMA = {
  type: 'object',
  properties: {
    facts: { type: 'array', items: { type: 'object', properties: {
      statement: { type: 'string' }, date: { type: 'string' }, place: { type: 'string' }, people: { type: 'array', items: { type: 'string' } },
      page: { type: 'integer', description: '0 if unknown' }, attribution: { type: 'string', description: 'Whose account this is, per the document' },
      weight: { type: 'integer', description: '1 (minor) to 5 (central to the story)' },
    }, required: ['statement', 'date', 'place', 'people', 'page', 'attribution', 'weight'] } },
    quotes: { type: 'array', items: { type: 'object', properties: {
      text: { type: 'string', description: 'Exact words from the document' }, speaker: { type: 'string', description: 'Who wrote or said it (person, office or document)' },
      page: { type: 'integer' }, context: { type: 'string' },
    }, required: ['text', 'speaker', 'page', 'context'] } },
    people: { type: 'array', items: { type: 'object', properties: {
      name: { type: 'string' }, role: { type: 'string' }, origin: { type: 'string', description: 'Nationality, home country or region, native language if stated' }, age: { type: 'string' }, gender: { type: 'string' },
    }, required: ['name', 'role', 'origin', 'age', 'gender'] } },
    scenes: { type: 'array', items: { type: 'object', properties: {
      title: { type: 'string' }, description: { type: 'string', description: 'What the record says happened, concretely' }, people: { type: 'array', items: { type: 'string' } }, place: { type: 'string' }, date: { type: 'string' }, page: { type: 'integer' },
    }, required: ['title', 'description', 'people', 'place', 'date', 'page'] } },
  },
  required: ['facts', 'quotes', 'people', 'scenes'],
};

// ------------------------------------------------------------------ digest (reduce)
export const BIBLE_SYSTEM = `You are the story editor of an investigative audio documentary. From the facts researchers extracted from the documents, you build the story bible: the chronology, the people, and the story the programme will tell. ${TRUTH} You cite facts by their ids (F12) and quotes by theirs (Q4); you never add a fact that is not in the list.`;

export const biblePrompt = (brief, facts, quotes, people, scenes, minutes) => `Documentary focus: ${brief.focus || brief.summary}
Client's request: ${brief.request}
Target length: about ${minutes} minutes (about ${minutes * WORDS_PER_MINUTE} spoken words).

FACTS (id | weight | date | place | statement | attribution | source):
${facts.map((f) => `${f.id} | ${f.weight} | ${f.date || '?'} | ${f.place || '?'} | ${f.statement} | ${f.attribution || ''} | ${f.source}`).join('\n')}

QUOTES (verified word for word against the documents):
${quotes.map((x) => `${x.id} | ${x.speaker} | ${x.source} | "${x.text}"`).join('\n')}

PEOPLE (as the documents name them):
${people.map((x) => `- ${x.name}: ${x.role}${x.origin ? `; ${x.origin}` : ''}${x.age ? `; age ${x.age}` : ''}${x.gender ? `; ${x.gender}` : ''}`).join('\n')}

DRAMATISABLE MOMENTS:
${scenes.map((s) => `- ${s.title} (${s.source}): ${s.description}`).join('\n')}

Build the story bible:
- logline: the programme in one sentence.
- chronology: the events in order, each citing its fact ids.
- people: the people the programme needs (merge spellings of the same person; keep the documents' names or pseudonyms), each with who they are and what the record says they did or suffered.
- outline: the programme's scenes, in order, sized to the target length (minutes add up to it). Mix the three modes: narration that carries the facts; readings of documents in their exact words (cite quote ids); dramatised scenes reconstructed from the record (cite the facts that describe them). Open with a hook drawn from the record, build to the worst of what was documented, then the aftermath: what officials said, what was found, and where the people are now if the record says. Each scene lists the fact and quote ids it uses.
- gaps: what the record does not say that a listener might assume (so the script never fills it in).
- notes_for_user: anything the client should know (facts the documents contradict, uncertain identities, redactions, distressing content).`;

export const BIBLE_SCHEMA = {
  type: 'object',
  properties: {
    logline: { type: 'string' },
    chronology: { type: 'array', items: { type: 'object', properties: { when: { type: 'string' }, event: { type: 'string' }, facts: { type: 'array', items: { type: 'string' } } }, required: ['when', 'event', 'facts'] } },
    people: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, who: { type: 'string' }, facts: { type: 'array', items: { type: 'string' } } }, required: ['name', 'who', 'facts'] } },
    outline: { type: 'array', items: { type: 'object', properties: {
      title: { type: 'string' }, minutes: { type: 'number' }, purpose: { type: 'string', description: 'What this scene does for the listener' },
      treatment: { type: 'string', description: 'How it is told: narration, document readings, dramatised scene (what happens, who speaks), sound and music' },
      setting: { type: 'string' }, facts: { type: 'array', items: { type: 'string' } }, quotes: { type: 'array', items: { type: 'string' } },
    }, required: ['title', 'minutes', 'purpose', 'treatment', 'setting', 'facts', 'quotes'] } },
    gaps: { type: 'array', items: { type: 'string' } },
    notes_for_user: { type: 'array', items: { type: 'string' } },
  },
  required: ['logline', 'chronology', 'people', 'outline', 'gaps', 'notes_for_user'],
};

// ------------------------------------------------------------------ research
export const docuResearchPrompt = (p, bible) => `We are making a radio docudrama from the documentary record, about:
${p.plan.brief?.focus || p.plan.brief?.summary}
Logline: ${bible.logline}
People in it:
${(bible.people || []).map((x) => `- ${x.name}: ${x.who}`).join('\n')}
Settings: ${[...new Set((bible.outline || []).map((s) => s.setting).filter(Boolean))].join('; ')}

Research, with sources:
1. Context a listener needs, from reliable public sources (official reports, court records, major news organisations), and whether anything public contradicts the documents.
2. For every person: what is publicly known that bears on how they would sound speaking English in this programme: home country and region, native language, age at the time, education, profession. (Victims and officials who are known only by pseudonyms: say so and use what the documents say about them.) How would a dramatic but truthful actor voice them: an accent true to their origin, never a caricature.
3. The narrator: the voice for a serious investigative documentary about this subject.
4. Soundscape: the real places (cells, interrogation rooms, prisons, courtrooms, streets) and the sounds the record mentions.
5. Music: what score suits this story and its places (instruments, styles, and real public-domain recordings or traditional music of the region where fitting); what would be tasteless or anachronistic.`;

// ------------------------------------------------------------------ script
export const SCRIPT_SYSTEM = `You write radio docudramas from the documentary record: the gripping power of golden-age radio drama with the truthfulness of an investigative documentary. ${TRUTH}
The programme mixes three modes, and every spoken cue says which it is in "basis":
- "record": narration (or a character) stating facts from the record, in your words. Attribute contested or one-sided accounts ("according to the CIA's own cables", "he later told the Red Cross"). Cite the fact ids in "facts".
- "verbatim": the exact words of a document or a person, read aloud: a cable, an order, testimony, a finding, an official's statement. "text" must be copied word for word from the quote list (you may leave out words with "..." but never change one). Cite the quote id in "quote". The narrator introduces who wrote or said it, or the line is spoken by that person's voice (or by a "Reader" voice for a document, e.g. "Reader (CIA cable)").
- "reconstructed": a line in a dramatised scene. Only what the record says happened is dramatised, and characters say only what the record says was said or what the record's description directly implies (an interrogator the record says threatened a prisoner's family may say that threat in plain words; nobody gains thoughts, motives, backstory or speeches the record does not give them). Cite the facts the scene rests on.
Dramatised scenes are where the listener feels what was done: the sounds of what the record describes (water, restraints, a cell door, breathing, gasping, screams where the record says the person screamed), short sharp lines, silence. Never sanitise what the record documents; never add horror it does not document.
Music and effects:
- Music cues ("music" type): an opening "theme" of 12–20 s, "transition" cues of 4–10 s between scenes, "sting" cues of 2–4 s at revelations. A "bed" (under narration) only where the request asks for underscore. The score is serious and restrained, suited to the story's places and people (acoustic instruments; e.g. low strings, piano, frame drum, oud or ney where the story is set in the Middle East, solo voice), never triumphant, cute or trailer-like.
- Sound effects ("sfx"): recognisable sounds that matter, written as the sound itself, short and concrete ("metal cell door slams in a concrete corridor"), with "seconds" (1–8 for an effect; 15–30 for background ambience looped under a scene) and "placement" (foreground or background).
- Every scene cue names its acoustic "space".
Format rules:
- A speaker's whole speech is ONE cue. Narration is spoken by "Narrator". Use the exact character names from the cast list.
- Do not write a broadcast announcement (company, "presents", sponsors): it is added automatically.
- Every "line" and "narration" cue has its words in "text"; every "sfx" and "music" cue its prompt in "prompt".
- Numbers, dates and abbreviations are written as they should be spoken ("two thousand and two", "the C-I-A" only if the record's people say it that way; normally "the CIA").`;

export const scriptPrompt = (p, bible, research, scenesHere, factsHere, quotesHere, i, n, prev, minutesHere) => {
  const s = p.settings || {};
  return `Programme: "${p.plan.brief?.title}". ${bible.logline}
Delivery intensity: ${s.intensity} — ${intensityNote(s.intensity)}
${directionGuide(s.intensity)}
Client's wishes: ${p.plan.brief?.style_notes || 'none'}. Music: ${s.music ? 'yes' : 'no music cues'}. Sound effects: ${s.sfx ? 'yes' : 'no sfx cues'}.
Cast: Narrator; ${(research.characters || []).map((c) => c.name).join(', ')}${(research.characters || []).length ? '' : '(name characters as the documents do)'}. A document read aloud is voiced by its author when the author is in the cast, otherwise by "Reader".
Soundscape notes: ${research.soundscape || ''}. Music palette: ${research.music?.palette || ''}. Avoid: ${research.music?.avoid || ''}.
What the record does NOT say (never fill these in): ${(bible.gaps || []).join(' | ') || 'none listed'}

This is part ${i + 1} of ${n}: write the scenes below, about ${Math.round(minutesHere * WORDS_PER_MINUTE)} spoken words in all.${i === 0 ? ' Open with the theme, then the Narrator\'s hook, then a short statement that every event in this programme is drawn from the public record, that words read as quotation are the documents\' own, and that dramatised scenes are reconstructed from what the documents describe.' : ''}${i === n - 1 ? ' End with the aftermath, a closing Narrator line naming the main sources (the documents by name), and a closing theme.' : ' Do not conclude the programme; it continues in the next part.'}
${prev.length ? `The previous part ended with (do not repeat):\n${JSON.stringify(prev)}` : ''}

SCENES TO WRITE:
${scenesHere.map((x, k) => `${k + 1}. ${x.title} (~${x.minutes} min; setting: ${x.setting})\n   Purpose: ${x.purpose}\n   Treatment: ${x.treatment}\n   Facts: ${x.facts.join(', ')}; quotes: ${x.quotes.join(', ') || 'none'}`).join('\n')}

FACTS (the only facts you may state):
${factsHere.map((f) => `${f.id}: ${f.statement}${f.date ? ` [${f.date}]` : ''}${f.place ? ` [${f.place}]` : ''}${f.attribution ? ` (${f.attribution})` : ''}`).join('\n')}

QUOTES (verbatim cues must copy these exactly):
${quotesHere.map((x) => `${x.id} (${x.speaker}, ${x.source}): "${x.text}"`).join('\n') || 'none'}`;
};

export const SCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    cues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['scene', 'line', 'narration', 'sfx', 'music'] },
          scene: { type: 'integer' }, scene_title: { type: 'string' },
          space: { type: 'string', enum: SPACE_ENUM },
          character: { type: 'string' }, text: { type: 'string' },
          direction: { type: 'string' },
          emotion: { type: 'string', enum: ['', 'neutral', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised'] },
          nonverbal: { type: 'string', enum: ['', 'laughs', 'chuckle', 'coughs', 'clear-throat', 'groans', 'breath', 'gasps', 'sighs', 'snorts', 'sniffs'] },
          prompt: { type: 'string' }, seconds: { type: 'number' },
          role: { type: 'string', enum: ['', 'theme', 'transition', 'bed', 'sting'] },
          placement: { type: 'string', enum: ['', 'foreground', 'background'] },
          pause_after_ms: { type: 'integer' }, overlap_prev: { type: 'boolean' },
          basis: { type: 'string', enum: ['', 'record', 'verbatim', 'reconstructed'], description: 'For line/narration cues' },
          facts: { type: 'array', items: { type: 'string' } },
          quote: { type: 'string', description: 'Quote id for a verbatim cue, else ""' },
        },
        required: ['type', 'scene', 'scene_title', 'space', 'character', 'text', 'direction', 'emotion', 'nonverbal', 'prompt', 'seconds', 'role', 'placement', 'pause_after_ms', 'overlap_prev', 'basis', 'facts', 'quote'],
      },
    },
    flags: { type: 'array', items: { type: 'string' } },
  },
  required: ['cues', 'flags'],
};

// ------------------------------------------------------------------ fact check
export const CHECK_SYSTEM = `You are the fact-checker of an investigative documentary, with the documents' extracted facts and quotations in front of you. You check every spoken cue of a script against them, strictly. ${TRUTH}
A cue fails if it states or implies anything the cited facts (or any fact in the list) do not support: a wrong or invented detail, number, date, name, method, duration or quote; an account presented as established when the record attributes it to one side; a thought, motive or speech the record does not give; a "reconstructed" line that goes beyond what the record describes. Dramatic language is fine where the substance is supported. For each failure give the corrected text (the smallest change that makes it true; or "" to cut the cue).`;

export const checkPrompt = (cues, facts, quotes, gaps) => `FACTS:
${facts.map((f) => `${f.id}: ${f.statement}${f.date ? ` [${f.date}]` : ''}${f.attribution ? ` (${f.attribution})` : ''}`).join('\n')}

QUOTES:
${quotes.map((x) => `${x.id} (${x.speaker}): "${x.text}"`).join('\n') || 'none'}

The record does not say: ${gaps.join(' | ') || '(nothing listed)'}

SCRIPT CUES (index | speaker | basis | cited | text):
${cues.map((c) => `${c.i} | ${c.character} | ${c.basis || 'record'} | ${[...(c.facts || []), c.quote].filter(Boolean).join(',')} | ${c.text}`).join('\n')}

List every cue that fails, with the problem and the corrected text. Cues that pass are not listed.`;

export const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    problems: { type: 'array', items: { type: 'object', properties: {
      i: { type: 'integer' }, problem: { type: 'string' }, corrected: { type: 'string' },
    }, required: ['i', 'problem', 'corrected'] } },
  },
  required: ['problems'],
};
