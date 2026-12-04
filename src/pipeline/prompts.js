import { RADIO_TONE } from './broadcast.js';
// Prompts and output schemas for the language-model steps.

// Every level is acted by expert stage actors reciting a play: a sustained, truthful
// performance in which feeling holds or grows naturally through a speech and a scene.
const ACTORS = 'Performed by brilliant classical stage actors reciting a play for radio: a true, sustained performance with complete commitment, excellent diction and natural breathing. Emotion holds or grows steadily through a speech and across a scene; it never jumps from one state to another without a reason in the words, and no line starts at a peak it has not earned. Verse is spoken for its sense, as the great tragedians of the period declaimed it: formal, rhetorical and full-voiced, phrased by the thought and run on through the ends of verse lines, with the stress where the meaning puts it. Never a sing-song, never a beat on every other syllable, never a pitch that rises and falls by the metre.';
const INTENSITY = {
  restrained: `${ACTORS} Understated and intimate.`,
  natural: `${ACTORS} Engaged and clearly characterised.`,
  dramatic: `${ACTORS} Big, theatrical golden-age radio drama: relish in the language, vivid contrasts between characters, and strong peaks at the climaxes of scenes.`,
  'over the top': `${ACTORS} Heightened to the scale of grand opera (its intensity, not its sound): passions are enormous and fully committed. The extremes (a cry, a sob, a roar) are kept for the true climaxes of a scene and are reached by building to them, so the performance stays believable; between climaxes the actors hold a strong, sustained intensity rather than shouting.`,
};

// How the written direction for a speech is shaped. One direction covers the whole
// speech, so the actor plays one continuous arc instead of re-starting each sentence.
const DIRECTION_GUIDE = {
  restrained: 'Each speech has one short direction (at most 8 words) for its sustained delivery.',
  natural: 'Each speech has one short direction (at most 8 words) for its sustained delivery.',
  dramatic: 'Each speech has one short direction (at most 10 words) naming its sustained feeling and, if it builds, where it ends up (e.g. "quiet contempt, hardening to open threat").',
  'over the top': 'Each speech has one short direction (at most 10 words) naming its sustained feeling and, if it builds, where it ends up (e.g. "trembling grief, swelling to a howl at the end"). Reserve the most extreme words (shriek, roar, howl) for a scene\'s climax.',
};
export const directionGuide = (i) => DIRECTION_GUIDE[i] || DIRECTION_GUIDE.natural;
export const intensityNote = (i) => INTENSITY[i] || INTENSITY.natural;

// ------------------------------------------------------------------ brief
export const BRIEF_SYSTEM = `You are the producer of an audio production company that makes audiobooks and full-cast radio plays in the style of golden-age radio drama. You read a client's request and turn it into a precise production brief. Be literal about what the client asked for; never invent edits they did not ask for.`;

export const briefPrompt = (p) => `Production type: ${p.kind === 'audiobook' ? 'AUDIOBOOK (single narrator voice suited to the genre)' : 'RADIO PLAY (full cast, dramatic performance, optional music and sound effects)'}
${p.settings?.mode === 'write' ? 'This is an ORIGINAL work that we will WRITE (nothing to find in a library): give a working title, author "original", search_query "", and no edit_instructions.' : ''}
Project title so far: ${p.title || '(none)'}
${p.source?.text ? `The client supplied their own text; it begins:\n"""${p.source.text.slice(0, 1500)}"""\n` : ''}
Client request:
"""${p.prompt}"""

Write the brief. edit_instructions must capture every change the client asked for to the text (removals, replacements, name expansions such as turning a censored "N——" into a full name), each as one clear, self-contained instruction, keeping the client's intent and any exact wording they gave. If they said to change something "as minimally as possible", say so in the instruction. Choose intensity from the client's words (default "natural" for audiobooks, "dramatic" for radio plays unless they said otherwise).`;

export const BRIEF_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Title of the work' },
    author: { type: 'string' },
    search_query: { type: 'string', description: 'Short query to find the text in public-domain libraries, e.g. "The Group Warren"' },
    gutenberg_id: { type: 'integer', description: 'Project Gutenberg ebook number of this work if you know it confidently, else 0' },
    genre: { type: 'string' },
    summary: { type: 'string', description: 'One sentence: what we are making' },
    edit_instructions: { type: 'array', items: { type: 'string' } },
    intensity: { type: 'string', enum: ['restrained', 'natural', 'dramatic', 'over the top'] },
    music: { type: 'boolean', description: 'Whether to include a music score' },
    sfx: { type: 'boolean', description: 'Whether to include sound effects (radio plays)' },
    style_notes: { type: 'string', description: 'Any other performance or production wishes' },
  },
  required: ['title', 'author', 'search_query', 'edit_instructions', 'intensity', 'music', 'sfx', 'summary'],
};

export const pickPrompt = (brief, cands) => `We want the complete text of "${brief.title}" by ${brief.author || 'unknown author'}.
Candidates:
${cands.map((c, i) => `[${i}] ${c.origin}: "${c.title}" — ${c.author || '?'} ${c.snippet ? `(${c.snippet.slice(0, 120)})` : ''}`).join('\n')}

Rank the candidates that are this exact work (prefer complete texts; Project Gutenberg first, then Wikisource, then Internet Archive). Leave out anything that is a different work, a study about it, or an anthology unless nothing else matches.`;

// ------------------------------------------------------------------ research
export const RESEARCH_SYSTEM = `You are a dramaturg and sound designer researching a literary work for an audio production. Use web search to check facts. Be specific and historically careful; cite what you rely on.`;

const suppliedText = (supplied = []) => {
  const ok = supplied.filter((x) => x.text);
  if (!ok.length) return '';
  return `\n\nThe client supplied these research sources. Treat them as the primary record: build on them first, keep their facts, names and dates exactly, and cite them by their address. Use web search to check and extend them, and say clearly where other sources disagree.\n\n${ok.map((x, i) => `SOURCE ${i + 1}: ${x.title} <${x.url}>${x.note ? `\nClient's note: ${x.note}` : ''}\n"""${x.text}"""`).join('\n\n')}`;
};

export const researchPrompt = (p, supplied = []) => `${researchPromptBase(p)}${suppliedText(supplied)}`;

const researchPromptBase = (p) => {
  const b = p.plan.brief || {};
  const t = p.source?.text || '';
  if (p.settings?.mode === 'write') {
    return `We are about to WRITE an original ${p.kind === 'audiobook' ? 'book (for an audiobook)' : 'full-cast radio play'} on this request:
"""${p.prompt}"""

Research what the writer needs: the real history, people, places and period involved (with dates and sources), how people of that time and place actually spoke (accent, idiom, rhetoric) so the cast sounds like ONE era, the soundscape, and period-correct music (and what would be anachronistic). Be specific and cite sources.`;
  }
  return `Research "${b.title}" by ${b.author || 'unknown'} for ${p.kind === 'audiobook' ? 'an audiobook' : 'a full-cast radio play'}.
Client brief: ${b.summary || ''}. Edits requested: ${(b.edit_instructions || []).join(' | ') || 'none'}. Style: ${b.style_notes || ''}

Opening of the text we will use:
"""${t.slice(0, 9000)}"""

Cover:
1. The work: date, setting, plot, tone, historical context.
2. ${p.kind === 'audiobook' ? 'Genre and what kind of narrator voice suits it (age, gender, accent, timbre, pace), plus any recurring characters whose dialogue the narrator should colour.' : `The sound of the period: how people of this time and place actually spoke (regional and class accents, pronunciation, pace, rhetoric), so the whole cast sounds like ONE era and place, never a mix of modern and period accents.
   Then every speaking character, in two steps:
   (a) Who they represent, literally or symbolically: the real person they portray or satirise (name them, with the evidence), or the real kind of person they stand for. How would THAT real person have sounded: birthplace, upbringing, class, education, age, regional accent of the period, timbre, habits of speech?
   (b) Then: what would an incredibly dramatic version of that real person sound like? Keep the same accent and era, and heighten the timbre, range and temperament.`}
3. Music: what music is right for this period and place (instruments, forms, specific public-domain tunes or composers), and what would be anachronistic.
4. Soundscape: places, ambient sounds and effects the scenes need.
5. Anything in the client's edit instructions that the scholarship bears on — e.g. who censored or abbreviated names (like "N——" or "G——") actually refer to in this text, and where the offensive passages are. If the client's assumption differs from the scholarly consensus, say so clearly.`;
};

export const researchExtractPrompt = (p, notes) => `Research notes:
"""${notes}"""

Production type: ${p.kind}. Turn these notes into the production bible. era_accent is the one shared baseline for how everyone in this production speaks (period, place, accent family); every voice must fit it. For each character: identity = their racial or ethnic identity and community (region, class) as the text, cast list, stage directions or historical setting establishes it, or "not established" (never guess; never leave it out when the text makes it plain, e.g. a Black family and white officers in Georgia Douglas Johnson's "A Sunday Morning in the South"); represents = the real person or type they stand for; real_voice = how that real person sounded; dramatic_voice = the heightened version; voice_brief = a vivid casting description combining the two for a voice designer (gender, age, timbre, pitch, pace, accent within era_accent, attitude). notes_for_user lists anything the client should know before approving (factual corrections to their instructions, sensitive content, doubts about the edition).`;

export const RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    period: { type: 'string' },
    era_accent: { type: 'string', description: 'Shared accent/era baseline every voice in the production must fit' },
    characters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Name as it appears in speech headings' },
          aliases: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
          gender: { type: 'string' },
          age: { type: 'string' },
          identity: { type: 'string', description: 'Racial or ethnic identity and community as the text or setting establishes it, e.g. "African American, rural Alabama"; or "not established"' },
          represents: { type: 'string', description: 'Real person (or real type) this character portrays or satirises, with evidence' },
          real_voice: { type: 'string', description: 'How that real person would have sounded' },
          dramatic_voice: { type: 'string', description: 'The heightened, dramatic version of that voice' },
          voice_brief: { type: 'string' },
        },
        required: ['name', 'description', 'represents', 'real_voice', 'dramatic_voice', 'voice_brief'],
      },
    },
    narrator_brief: { type: 'string', description: 'Voice for the narrator/announcer' },
    music: {
      type: 'object',
      properties: { palette: { type: 'string' }, avoid: { type: 'string' }, cues: { type: 'array', items: { type: 'string' } } },
      required: ['palette', 'avoid'],
    },
    soundscape: { type: 'string' },
    notes_for_user: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'era_accent', 'characters', 'narrator_brief', 'music', 'soundscape', 'notes_for_user'],
};

// ------------------------------------------------------------------ adapt (radio play)
export const ADAPT_SYSTEM = `You are an adapter of stage plays and prose into golden-age radio drama scripts (think Mercury Theatre On the Air). You produce a cue list: spoken lines, brief announcer narration, sound effects and music cues.
Rules:
- Keep the author's dialogue verbatim, in order, except where the client's edit instructions require a change. Make each required change as minimally as the client asked, and record every change in "edits".
- A character's whole speech is ONE "line" cue, however many sentences it has, so the actor performs it in one take with one continuous arc. Never split a speech into several cues. Only a speech longer than about 2,500 characters may be divided, at a paragraph break.
- Verse: write each speech's "text" as continuous lines of words with the author's punctuation, without the verse line breaks (the actors speak verse for its sense, not its metre). Keep the author's words and spelling.
- Stage directions become sound effects, a short narrator line, or delivery notes — never read stage directions aloud verbatim. Use the narrator sparingly: an opening introduction, scene settings, and only what a listener cannot infer.
- Give every speech ONE short "direction" for the whole speech, and an "emotion", following the delivery guidance in the request. Keep each character's feeling continuous from their previous speech unless the scene gives a reason to change it. Never put a different direction on part of a speech.
- Every "scene" cue names the acoustic "space" the scene happens in (where the characters physically are). All voices in a scene share it. Only a voice that is genuinely somewhere else (a god speaking from the heavens, a voice from below, a voice through a door, a letter read in the mind) gets its own "space" on that line; otherwise leave the line's space "".
- Do not write the broadcast announcement (production company, "presents", sponsors): the Announcer's opening and closing are added automatically right after the opening theme and before the closing theme. The narrator's own introduction follows the announcer.
- Use the cast-list name for every character on it (match exactly). A speaking character missing from the cast list keeps their own name from the speech heading (never reassign their lines to someone else). All narration is spoken by the narrator named in the request, as a "narration" cue with that exact name.
- Music is brief and tied to the story: an opening "theme" of 10–15 s (the narrator starts speaking over its end), "transition" cues of 4–8 s between scenes, and "sting" cues of 2–4 s at real turning points. Do not write "bed" cues (no music under dialogue) unless the client asked for underscore. Each music prompt describes what is happening in the story at that moment and the feeling it needs, and names only instruments that existed in the work's period and place (for example harpsichord, string quartet, fife and drum, church organ, lute), played acoustically. Never call for electronic sounds, synthesizers, drum kits, pop, jazz, bossa nova, lounge, ambient or film-trailer styles.
- Sound effects only where a listener will recognise the sound at once and it matters to the scene (a door slammed, a sword drawn, rain on a window, a crowd roaring). Skip subtle sounds that cannot be told apart in audio (a page turned in a quiet room, a dry cough). Write the prompt as the sound itself, short and concrete ("heavy oak door slams shut in a stone hall"), with its length in "seconds" (1–6 for an effect). "placement": foreground for an effect that plays between lines; background only for continuous ambience that sets a place (rain, wind, a crowd, a battlefield), 15–30 s, which is looped under the scene.
- Every "line" and "narration" cue must contain the spoken words in "text", and every "sfx" and "music" cue its generator prompt in "prompt". A cue without them is useless.
- Put anything the client should know (e.g. an instruction that conflicts with the scholarship) in "flags".`;

export const adaptPrompt = (p, text, i, n, prev) => {
  const b = p.plan.brief || {};
  const r = p.research || {};
  return `Work: "${b.title}" by ${b.author}. Delivery intensity: ${p.settings.intensity} — ${intensityNote(p.settings.intensity)}
${directionGuide(p.settings.intensity)}
Client's edit instructions (apply all of them wherever they occur in this part):
${(b.edit_instructions || []).map((e) => `- ${e}`).join('\n') || '- none'}
Other wishes: ${b.style_notes || 'none'}
Research notes on names and sensitive passages: ${(r.notes_for_user || []).join(' | ') || 'none'}
Cast: ${(r.characters || []).map((c) => c.name + (c.aliases?.length ? ` (also ${c.aliases.join(', ')})` : '')).join(', ')}
Narrator: ${narratorName(p)} (speaks all narration${narratorName(p) !== 'Announcer' ? `, in their own person, as the author introducing and guiding the listener through their own work` : ''})
Music palette: ${r.music?.palette || ''}. Avoid: ${r.music?.avoid || ''}. Soundscape: ${r.soundscape || ''}
Music: ${p.settings.music ? 'yes' : 'no music cues'}. Sound effects: ${p.settings.sfx ? 'yes' : 'no sfx cues'}.

This is part ${i + 1} of ${n}.${i === 0 ? ' Begin with a short opening theme and the narrator\'s introduction of the play.' : ''}${i === n - 1 ? ' End with a closing narrator line and a short closing theme.' : ' Do not conclude the play; it continues in the next part.'}
${prev.length ? `The previous part ended with these cues (do not repeat them):\n${JSON.stringify(prev)}` : ''}
Use a "scene" cue whenever a new scene starts (scene number + title + space).

Text of this part:
"""
${text}
"""`;
};

// Who narrates: by default the work's own author (e.g. Mercy Otis Warren introduces
// her play); settings.narrator can name someone else, or "Announcer".
export function narratorName(p) {
  const n = p.settings?.narrator;
  if (n && n !== 'author') return n;
  const author = p.plan?.brief?.author;
  return author && !/unknown|anonymous|original|^$/i.test(author) ? author : 'Announcer';
}

// Acoustic spaces the mixer knows (see src/pipeline/spaces.js).
export const SPACE_ENUM = ['', 'small_room', 'parlour', 'tavern', 'hall', 'church', 'chamber_stone', 'outdoors', 'street', 'forest', 'battlefield', 'ship_deck', 'cellar', 'cave', 'heavens', 'underworld', 'intimate', 'dry'];

export const ADAPT_SCHEMA = {
  type: 'object',
  properties: {
    cues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['scene', 'line', 'narration', 'sfx', 'music'] },
          scene: { type: 'integer', description: 'Scene number for "scene" cues; 0 on other cues' },
          scene_title: { type: 'string' },
          space: { type: 'string', enum: SPACE_ENUM, description: 'Acoustic space: on "scene" cues always; on a line only when that voice is somewhere else' },
          character: { type: 'string', description: 'For line/narration' },
          text: { type: 'string', description: 'Spoken words (line/narration)' },
          direction: { type: 'string' },
          emotion: { type: 'string', enum: ['', 'neutral', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised'] },
          nonverbal: { type: 'string', enum: ['', 'laughs', 'chuckle', 'coughs', 'clear-throat', 'groans', 'breath', 'gasps', 'sighs', 'snorts', 'sniffs'], description: 'Optional sound the actor makes before the line' },
          prompt: { type: 'string', description: 'Generator prompt (sfx/music)' },
          seconds: { type: 'number', description: 'Length for sfx/music' },
          role: { type: 'string', enum: ['', 'theme', 'transition', 'bed', 'sting'] },
          placement: { type: 'string', enum: ['', 'foreground', 'background'] },
          pause_after_ms: { type: 'integer', description: 'Extra pause after this cue in ms; 0 for the default' },
          overlap_prev: { type: 'boolean', description: 'Line interrupts the previous one' },
        },
        // Every field is required (structured outputs otherwise lets the model leave out the words).
        // Fields that do not apply to a cue get "" or 0.
        required: ['type', 'scene', 'scene_title', 'space', 'character', 'text', 'direction', 'emotion', 'nonverbal', 'prompt', 'seconds', 'role', 'placement', 'pause_after_ms', 'overlap_prev'],
      },
    },
    edits: { type: 'array', items: { type: 'object', properties: { original: { type: 'string' }, replacement: { type: 'string' }, reason: { type: 'string' } }, required: ['original', 'replacement'] } },
    flags: { type: 'array', items: { type: 'string' } },
  },
  required: ['cues', 'edits'],
};

// ------------------------------------------------------------------ edits (audiobook)
export const EDIT_SYSTEM = 'You apply a client\'s requested edits to a text by proposing exact find/replace pairs. Never paraphrase or modernise anything the client did not ask you to change.';
export const editPrompt = (b, text) => `Edit instructions:\n${b.edit_instructions.map((e) => `- ${e}`).join('\n')}\n\nFor every place in the text below where an instruction applies, give "find" as an exact substring copied from the text (long enough to be unique) and "replace" as the edited version. If nothing applies, return an empty list.\n\n"""${text}"""`;
export const EDIT_SCHEMA = { type: 'object', properties: { replacements: { type: 'array', items: { type: 'object', properties: { find: { type: 'string' }, replace: { type: 'string' }, reason: { type: 'string' } }, required: ['find', 'replace'] } } }, required: ['replacements'] };

// ------------------------------------------------------------------ casting
export function voiceDesignBrief({ name, work, prof, intensity, isNarrator, research, kind }) {
  const base = prof.voice_brief || (isNarrator ? research.narrator_brief : '') || `${prof.gender || ''} ${prof.age || ''} voice for ${name}`;
  // With a dialect specification the accent is already in the brief (fixed per speech
  // tier); the older free-text descriptions of each "real voice" are left out because
  // they describe accents of their own and pull the cast apart.
  const spec = !!research.dialect;
  const era = !spec && research.era_accent ? `Accent and era (shared by the whole cast): ${research.era_accent}. ` : '';
  const real = !spec && prof.real_voice ? `Based on the real voice: ${prof.real_voice}. ` : '';
  const authorNarrator = isNarrator && !/^(narrator|announcer)$/i.test(name);
  // Who the character is (racial or ethnic identity and community, where established) comes
  // first if the brief does not already say it: without it a voice designer defaults to
  // whatever voice it thinks typical, and a Black family was voiced as white English speakers.
  const who = prof.identity && !/not established/i.test(prof.identity) && !base.toLowerCase().includes(String(prof.identity).split(/[,;]/)[0].trim().toLowerCase()) ? `Who they are: ${String(prof.identity).replace(/[.\s]+$/, '')}. ` : '';
  // An old-time radio sound designed into a voice comes out as a dull, narrow, noisy
  // recording, so voices are clean by default; settings.radioVoice can still ask for it
  // ('announcer' or 'all').
  const announcer = /^announcer$/i.test(name);
  const radio = (announcer && research.radioVoice === 'announcer') || research.radioVoice === 'all';
  const acting = 'A brilliant classical stage actor with an expressive, flexible voice that carries real emotion (anger, scorn, fear, grief, triumph), speaking naturally by the sense of the words, never sing-song.';
  const style = kind === 'audiobook' ? 'Warm, clear, steady audiobook narration with excellent diction.'
    : authorNarrator ? `${name} in person, the author, introducing and guiding the listener through their own work like the host of a golden-age radio drama: close to the microphone, intimate, warm and poised, with an expert actor's command of the words.`
    : announcer ? ''
    : isNarrator && research.docudrama ? 'The narrator of a serious investigative radio documentary: grave, compelling, close to the microphone, measured and utterly credible, with crisp diction; restrained, never melodramatic, letting the facts carry the horror.'
    : isNarrator ? 'A classic golden-age radio-drama narrator: resonant, warm, intimate, crisp diction.'
    : `${acting}${spec ? '' : ` ${prof.dramatic_voice || intensityNote(intensity)}`}`;
  // The character's own voice and accent come first, so the limit never cuts them.
  const tone = radio ? (base.includes('1930s–1940s network radio') ? 'No reverb or background noise.' : `${RADIO_TONE} No reverb or background noise.`) : 'Dry, clean studio recording with no reverb or background noise.';
  // The sex of the voice is stated first whenever it is known or the brief makes it plain:
  // a narrator brief that said only "an articulate mature reader" gave Mercy Otis Warren a man's voice.
  const sex = voiceSex(prof.gender, base);
  const sexLine = sex && !new RegExp(`\\b${sex === 'female' ? '(woman|female|lady|girl)' : '(man|male|gentleman|boy)'}\\b`, 'i').test(base.slice(0, 160)) ? `A ${sex === 'female' ? "woman's" : "man's"} voice. ` : '';
  return `Character: ${name} in "${work}". ${sexLine}${who}${base.trim()} ${style} ${real}${base.includes('Accent:') || announcer ? '' : era}${tone}`.slice(0, 1990);
}

// "female", "male" or '' from a character's recorded sex, else from a brief that names only one.
export function voiceSex(gender, text = '') {
  if (/^(f|female|woman|girl)$/i.test(String(gender || '').trim())) return 'female';
  if (/^(m|male|man|boy)$/i.test(String(gender || '').trim())) return 'male';
  const f = /\b(woman|female|lady|girl|she|her)\b/i.test(text); const m = /\b(man|male|gentleman|boy|he|his)\b/i.test(text);
  return f && !m ? 'female' : m && !f ? 'male' : '';
}

export function previewLine(name, research, p) {
  if (p.kind === 'audiobook') return 'It was a quiet evening, and the lamps were just being lit along the street when the stranger arrived.';
  return /announcer|narrator/i.test(name) ? `Good evening. Tonight we present ${p.plan.brief?.title || 'our play'}.` : 'You dare to speak to me of honour? Then listen well, for I will not say it twice.';
}

// ------------------------------------------------------------------ test fixtures
export const FAKE_PLAY = `THE GROUP\n\nACT I. SCENE I.\n\nHATEALL. Then let them die!\n\nSYLLA. I tremble for the deed.\n\n${'HATEALL. More words to speak. '.repeat(20)}`;
export function fakeAdapt(i, n) {
  const cues = [];
  if (i === 0) cues.push({ type: 'music', role: 'theme', prompt: 'fife and drum theme', seconds: 10 }, { type: 'narration', character: 'Announcer', text: 'Tonight: The Group.' }, { type: 'scene', scene: 1, scene_title: 'Act I, Scene I', space: 'parlour' });
  cues.push({ type: 'music', role: 'bed', prompt: 'tense harpsichord underscore' },
    { type: 'sfx', prompt: 'door creaks open', seconds: 2, placement: 'foreground' },
    { type: 'line', character: 'Hateall', text: 'Then let them die!', direction: 'savage', emotion: 'angry' },
    { type: 'line', character: 'Sylla', text: 'I tremble for the deed.', direction: 'fearful whisper', emotion: 'fearful' });
  if (i === n - 1) cues.push({ type: 'narration', character: 'Announcer', text: 'The end.' }, { type: 'music', role: 'theme', prompt: 'closing theme', seconds: 10 });
  return { cues, edits: [{ original: 'N----', replacement: 'Lord North', reason: 'client instruction' }], flags: [] };
}
