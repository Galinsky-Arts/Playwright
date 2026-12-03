// Speech & dialect: a research sub-step that runs after the script is adapted and
// before any voice is cast. It reconstructs how the play was spoken, in three parts:
//
//  1. Cast key: who each character really was (most period satires mock real
//     people under invented names), with the facts that decide an accent:
//     birthplace, schooling, age at the play's date, time abroad, class. Each
//     person is placed in a speech tier.
//  2. Pronunciation specification, argued from period evidence: the play's own
//     rhymes first (the strongest evidence, from the author's own ear), then
//     period orthoepists, collections of misspellings, pronouncing dictionaries
//     and dialect atlases. Every feature records its decision, which tiers it
//     applies to, IPA, and the evidence, so one document can be reviewed by a
//     historical linguist and corrected in one place.
//  3. Annotated script: every word in every line that a chosen feature affects,
//     with its IPA, for engines that obey phoneme tags.
//
// Then it decides how the accent is realised, best method first:
//   coached_sts    a coached human guide recording per line, converted to each
//                  character's voice with speech-to-speech (keeps the pronunciation);
//   phoneme_tts    text-to-speech that obeys IPA phoneme tags (the annotated words);
//   described_fallback  no engine available can follow the reconstruction, so every tier
//                  is described to the voice engine as the closest LIVING accent of the
//                  same community and region (e.g. older rural Black speakers of central
//                  Alabama for a Black family in 1924 Alabama), identical for every
//                  character in the tier. Never an accent of another country or another
//                  community: an earlier version substituted "the closest British accent",
//                  which turned a Black Southern family in 1924 into West Midlands English.
//                  ('british_fallback' in older productions and settings means this.)
import { q, one, many } from '../db.js';
import * as gen from '../providers/gen.js';
import { chunk } from '../sources.js';
import { phonemeSupport } from '../providers/voices.js';
import { narratorName } from './prompts.js';
import { isAnnouncer, ANNOUNCER_BRIEF, ANNOUNCER_ACCENT } from './broadcast.js';

export const METHODS = {
  coached_sts: 'Coached human performance converted with speech-to-speech (most accurate)',
  phoneme_tts: 'Text-to-speech driven by IPA phoneme tags',
  described_fallback: 'Closest living accent of the same community and region, described to the voice engine (no engine can follow the reconstruction)',
  british_fallback: 'Closest living accent of the same community and region, described to the voice engine (no engine can follow the reconstruction)',
};

const SYSTEM = `You are a historical linguist and dialect coach preparing a stage production. You reconstruct how a play was spoken in its own time and place from written evidence, the way David Crystal reconstructed Shakespeare's Original Pronunciation: every feature chosen is argued from evidence, written down, and applied to every line consistently. No recordings exist from before the 1870s, so every reconstruction is an argument from written evidence; say how strong each argument is. Use web search to check facts and cite what you rely on. Be careful about uncertain identifications: say when they are uncertain.`;

const METHOD_GUIDE = `Method (follow it):
STEP 1 — Who each character really was. If the work satirises or portrays real people under invented names, identify each from the standard scholarship (name the article or edition, e.g. for Mercy Otis Warren's "The Group": Worthington C. Ford, "Mrs. Warren's 'The Group'", Massachusetts Historical Society Proceedings 62 (1928–29): 15–22; John Adams's 1814 letter to Warren recognised only Hateall, Tromphs, Dupe and Spendall). Mark each identification certain, probable, uncertain or "type" (a character standing for a kind of person). For each real person record birthplace, schooling (e.g. Harvard or not), age at the play's date, time spent in England or abroad, occupation and class. These facts decide the accent: a college-educated provincial grandee avoided the broad rural pronunciations of his servants; a man with London connections might copy London fashions; a tavern keeper carries the broad common speech. Include the narrator (if the author narrates, the author is a real person too). For a play set in another country or antiquity, the speech to reconstruct is the speech of the author's own stage and time (what the author heard in her head), not the setting's.
Record each character's community: racial or ethnic identity, region and class, as the text, the stage directions, the cast list, the author's own statements or the historical setting establish them (for example Georgia Douglas Johnson's "A Sunday Morning in the South", 1925: Sue, Tom, Bossie, Liza and Matilda are a Black family and their neighbours in the 1924 South; the officers and the "White Girl" are white Southerners). Say "not established" rather than guess. Community decides speech as much as class does: Black and white Southerners of the same town spoke differently, and a play about them must be voiced as they spoke.
STEP 2 — Pronunciation specification from period evidence. Sources, strongest first:
 - The work's own rhymes (given below): if two words rhymed for the author, they rhymed in the author's pronunciation. Spelling in the edition used may preserve period forms.
 - Period orthoepists and grammarians of that place (for 18th-century New England: Noah Webster, Dissertations on the English Language, 1789, including the pronunciations he disapproved of, which show what people actually said).
 - Collections of period misspellings (for colonial America: George Philip Krapp, The English Language in America, 1925, vol. 2: town records and letters).
 - Pronouncing dictionaries of the prestige model (for London: John Walker, Critical Pronouncing Dictionary, 1791), for any character who copied it.
 - Dialect atlases recording conservative older speakers (for New England: Hans Kurath, Linguistic Atlas of New England, 1939–43).
Check each candidate feature against those sources before adopting it. For 1770s Massachusetts the candidates include (check each, do not assume): the TRAP vowel in bath/half/can't/past (flat [æ], the broad [ɑː] came later); post-vocalic r in hard/never (decide one treatment, e.g. weakened but present, apply it to every character the same way, and say why); which/witch kept apart ([ʍ] in which); -ing as [ɪn] (common in the 18th century even among the English upper classes, so not low-class); oi as the vowel of line (join = jine, point = pint; Pope rhymed join/line; check the author's own rhymes); er as ar (certain = sartin, servant = sarvant; educated speakers were giving it up by then: common speech only).
Decide tiers: a small number of speech tiers (usually 2–3, e.g. educated provincial gentry; London-affected; broad common speech; or, where the characters come from different communities, one per community and class), each with its exact features. Every character in a tier speaks identically; characters are told apart by voice (sex, age, register, timbre, pace), never by giving each a different accent.
STEP 3 (done later, word by word) uses your feature list, so each feature needs a precise rule for which words it affects.
Delivery: describe the period's theatrical delivery for this kind of text (e.g. 18th-century declamation: formal and rhetorical, verse phrased by its sense, emotion truthful and sustained, never sing-song).`;

const RHYME_SCHEMA = { type: 'object', properties: { rhymes: { type: 'array', items: { type: 'object', properties: {
  a: { type: 'string' }, b: { type: 'string' }, context: { type: 'string', description: 'the two line endings, quoted briefly' },
  modern_rhyme: { type: 'boolean', description: 'true if the pair still rhymes in modern standard English' },
  implies: { type: 'string', description: 'if not a modern rhyme: what period pronunciation would make it rhyme (or "eye-rhyme/licence")' },
}, required: ['a', 'b', 'context', 'modern_rhyme', 'implies'] } } }, required: ['rhymes'] };

const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    place_and_date: { type: 'string', description: 'Whose speech is reconstructed: place, date, community' },
    summary: { type: 'string' },
    cast_key: { type: 'array', items: { type: 'object', properties: {
      character: { type: 'string', description: 'Speech-heading name exactly as given' },
      real_person: { type: 'string', description: 'Real person (or "type: ...")' },
      confidence: { type: 'string', enum: ['certain', 'probable', 'uncertain', 'type'] },
      evidence: { type: 'string', description: 'Source of the identification' },
      birthplace: { type: 'string' }, schooling: { type: 'string' }, age_at_date: { type: 'string' },
      abroad: { type: 'string', description: 'Time in England or abroad' }, class_occupation: { type: 'string' },
      sex: { type: 'string', enum: ['male', 'female', 'unknown'] },
      identity: { type: 'string', description: 'Racial or ethnic identity and community as the text or history establishes it, e.g. "African American, rural Alabama, born about 1854"; "white Southern, small-town Georgia"; "not established"' },
      tier: { type: 'string', description: 'id of a tier below' }, tier_reason: { type: 'string' },
    }, required: ['character', 'real_person', 'confidence', 'evidence', 'birthplace', 'schooling', 'age_at_date', 'abroad', 'class_occupation', 'sex', 'identity', 'tier', 'tier_reason'] } },
    tiers: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string', description: 'short id, e.g. gentry' }, label: { type: 'string' },
      reconstruction: { type: 'string', description: 'The reconstructed accent of this tier in 80–150 words: its features by name, rhoticity, key vowels, consonants. For a coach or a phoneme engine.' },
      fallback_living: { type: 'string', description: 'For voice engines that cannot follow the reconstruction: the present-day accent of the SAME community and region that is closest to it, described in plain words a voice designer understands (who speaks it, where, how old; its sound), 30–60 words, including what it must not sound like. Never an accent of another country or another community. E.g. for a Black family in 1924 rural Alabama: "the Southern speech of older Black speakers from rural central Alabama today ..."; for 1770s Boston gentry: "a conservative older New England accent ...".' },
      fallback_reason: { type: 'string', description: 'Which features of the reconstruction this living accent shares, and which it loses' },
      fallback_tag: { type: 'string', description: 'At most 8 words naming the fallback accent with its community and region, identical for everyone in the tier, e.g. "older Black rural Alabama Southern accent"' },
    }, required: ['id', 'label', 'reconstruction', 'fallback_living', 'fallback_reason', 'fallback_tag'] } },
    features: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, name: { type: 'string' },
      decision: { type: 'string', enum: ['adopt', 'reject'] },
      tiers: { type: 'array', items: { type: 'string' }, description: 'tier ids it applies to (empty if rejected)' },
      rule: { type: 'string', description: 'Exactly which words it affects (spelling/phonological environment)' },
      ipa_period: { type: 'string' }, ipa_modern: { type: 'string' },
      examples: { type: 'array', items: { type: 'string' }, description: 'word → IPA examples' },
      evidence: { type: 'array', items: { type: 'object', properties: { source: { type: 'string' }, detail: { type: 'string' } }, required: ['source', 'detail'] } },
      confidence: { type: 'string', enum: ['strong', 'moderate', 'weak'] },
      alternatives: { type: 'string', description: 'What was considered instead and why not chosen' },
    }, required: ['id', 'name', 'decision', 'tiers', 'rule', 'ipa_period', 'ipa_modern', 'examples', 'evidence', 'confidence', 'alternatives'] } },
    delivery: { type: 'string', description: 'The period theatrical delivery for this text, for directors and voice prompts' },
    open_questions: { type: 'array', items: { type: 'string' }, description: 'What a historical linguist should check' },
  },
  required: ['place_and_date', 'summary', 'cast_key', 'tiers', 'features', 'delivery', 'open_questions'],
};

const ANNOTATE_SCHEMA = { type: 'object', properties: { lines: { type: 'array', items: { type: 'object', properties: {
  n: { type: 'integer', description: 'line number as given' },
  words: { type: 'array', items: { type: 'object', properties: {
    word: { type: 'string', description: 'the word exactly as written in the line' },
    ipa: { type: 'string', description: 'period pronunciation in IPA, no slashes' },
    respell: { type: 'string', description: 'a plain-English respelling that a reader would pronounce that way (e.g. "sartin")' },
    feature: { type: 'string', description: 'feature id' },
  }, required: ['word', 'ipa', 'respell', 'feature'] } },
}, required: ['n', 'words'] } } }, required: ['lines'] };

// Which method this production uses, given its settings and the voice engine.
export function chooseMethod(settings = {}, spec) {
  const want = settings.accentMethod || 'auto';
  const engine = phonemeSupport(settings.voiceProvider);
  if (want === 'coached_sts') return { method: 'coached_sts', reason: 'Chosen in the production settings: guide recordings by a coached speaker are converted to each character\'s voice.', engine };
  if (want === 'british_fallback' || want === 'described_fallback') return { method: 'described_fallback', reason: 'Chosen in the production settings.', engine };
  if ((want === 'phoneme_tts' || want === 'auto') && engine.ipa && spec?.features?.some((f) => f.decision === 'adopt')) {
    return { method: 'phoneme_tts', reason: `${engine.label} obeys IPA phoneme tags, so the annotated words are sent as phonemes.`, engine };
  }
  return { method: 'described_fallback', reason: `${engine.label} cannot follow a pronunciation specification (${engine.note}), so each tier is described to it as the closest living accent of the same community and region, identical for everyone in the tier, until an engine that obeys phonemes is available or guide recordings are supplied.`, engine };
}

// The accent a character is voiced with, from the spec and the chosen method.
export function accentFor(dialect, name) {
  // The announcer is outside the play and its period: a 1930s–40s radio voice.
  if (isAnnouncer(name)) return { tier: 'announcer', sex: 'male', description: ANNOUNCER_BRIEF, tag: ANNOUNCER_ACCENT };
  if (!dialect?.tiers?.length) return null;
  const key = (dialect.cast_key || []).find((c) => c.character.toLowerCase() === String(name || '').toLowerCase());
  const tier = dialect.tiers.find((t) => t.id === key?.tier) || dialect.tiers[0];
  const fallback = ['described_fallback', 'british_fallback'].includes(dialect.realization?.method);
  return {
    tier: tier.id,
    sex: key?.sex,
    identity: key?.identity && !/not established/i.test(key.identity) ? key.identity : '',
    person: key,
    // Older productions hold a British substitute (fallback_british); it is never used again:
    // without a living-accent description, the reconstruction itself is described.
    description: fallback ? (tier.fallback_living || tier.reconstruction) : tier.reconstruction,
    tag: fallback ? (tier.fallback_living ? tier.fallback_tag : `${tier.label} (period reconstruction)`) : `${tier.label} (period reconstruction)`,
  };
}

export async function runDialect({ project, progress, log }) {
  const r = project.research || {};
  const text = project.source?.text || '';
  const narrator = narratorName(project);
  if (project.settings?.dialectReview) await q(`UPDATE steps SET mode='manual' WHERE project_id=$1 AND key='dialect'`, [project.id]);
  const speakers = await many(`SELECT params->>'character_name' AS name, count(*)::int AS n,
                                      (array_agg(text ORDER BY seq))[1:3] AS sample FROM clips
                               WHERE project_id=$1 AND track='voice' GROUP BY 1 ORDER BY 2 DESC`, [project.id])
    .then((rows) => rows.filter((r) => !isAnnouncer(r.name))); // the announcer is outside the play's period

  // The work's own rhymes: the strongest evidence, read from the whole text.
  await progress(0.03, 'Reading the play\'s own rhymes');
  const rhymes = [];
  for (const [i, part] of chunk(text, 30000).slice(0, 6).entries()) {
    const out = await gen.structured({
      system: 'You are a historical linguist collecting rhyme evidence from a period text.',
      prompt: `List every rhyming pair at the ends of verse lines in this part of "${project.plan?.brief?.title}" by ${project.plan?.brief?.author} (couplets, epigraphs, songs, prologues). Skip identical words. Mark whether each pair still rhymes in modern standard English and, if not, what period pronunciation would make it rhyme.\n\n"""${part}"""`,
      schema: RHYME_SCHEMA, operation: 'dialect_rhymes', maxTokens: 16000,
      fake: () => ({ rhymes: [{ a: 'join', b: 'line', context: 'test', modern_rhyme: false, implies: 'oi as [əɪ]' }] }),
    }).catch((e) => { gen.passWaiting(e); log(`Rhyme scan of part ${i + 1} skipped: ${e.message}`, 'warn'); return { rhymes: [] }; });
    rhymes.push(...out.rhymes);
  }
  const telling = rhymes.filter((x) => !x.modern_rhyme);
  await log(`Speech & dialect: ${rhymes.length} rhymes found in the text, ${telling.length} that do not rhyme today (evidence of period pronunciation).`);

  // Steps 1 and 2: cast key and pronunciation specification, researched with sources.
  await progress(0.15, 'Identifying the real people behind the characters and researching period pronunciation');
  const cast = speakers.map((s) => {
    const prof = (r.characters || []).find((c) => c.name.toLowerCase() === String(s.name || '').toLowerCase()) || {};
    return `- ${s.name}${s.name === narrator ? ' (NARRATOR: speaks the narration in her/his own person)' : ''} — ${s.n} speeches. ${[prof.description, prof.represents && `Research so far: represents ${prof.represents}`].filter(Boolean).join(' ')}`;
  }).join('\n');
  const notes = await gen.research({
    system: SYSTEM, maxUses: 14,
    prompt: `Work: "${project.plan?.brief?.title}" by ${project.plan?.brief?.author}. Period and place: ${r.period || ''}. What earlier research said: ${r.era_accent || ''}\n\n${METHOD_GUIDE}\n\nSpeaking parts (use these exact names):\n${cast}\n\nRhymes in the text that do not rhyme in modern English:\n${telling.slice(0, 80).map((x) => `- ${x.a} / ${x.b} (${x.context}): ${x.implies}`).join('\n') || '- none found'}\nAll rhymes found: ${rhymes.slice(0, 120).map((x) => `${x.a}/${x.b}`).join(', ')}\n\nWrite the cast key and the pronunciation specification with evidence and citations.`,
  });
  await progress(0.45, 'Writing the pronunciation specification');
  const spec = await gen.structured({
    system: 'You turn a historical linguist\'s research notes into a precise, reviewable pronunciation specification for a production.',
    prompt: `Research notes:\n"""${notes.text}"""\n\nSpeaking parts (cast_key must have exactly one entry for each, with these exact names):\n${speakers.map((s) => `- ${s.name}`).join('\n')}\n\nEvery cast_key tier must be the id of a tier you define. Keep the tiers few (2–3). List every candidate feature considered, adopted or rejected, with its evidence.`,
    schema: SPEC_SCHEMA, operation: 'dialect_spec', maxTokens: 48000,
    fake: () => ({ place_and_date: 'Boston, 1775', summary: 'test', cast_key: speakers.map((s) => ({ character: s.name, real_person: 'test', confidence: 'type', evidence: 'test', birthplace: '', schooling: '', age_at_date: '', abroad: '', class_occupation: '', sex: 'male', identity: 'white New England', tier: 'gentry', tier_reason: 'test' })), tiers: [{ id: 'gentry', label: 'Provincial gentry', reconstruction: 'test', fallback_living: 'conservative older New England accent', fallback_reason: 'test', fallback_tag: 'conservative older New England accent' }], features: [{ id: 'oi', name: 'oi as line', decision: 'adopt', tiers: ['gentry'], rule: 'oi/oy spellings', ipa_period: 'əɪ', ipa_modern: 'ɔɪ', examples: ['join → dʒəɪn'], evidence: [{ source: 'test', detail: 'test' }], confidence: 'moderate', alternatives: '' }], delivery: 'declamation', open_questions: [] }),
  });
  const known = new Set(spec.tiers.map((t) => t.id));
  for (const c of spec.cast_key) if (!known.has(c.tier)) c.tier = spec.tiers[0]?.id;
  const realization = chooseMethod(project.settings, spec);

  // Step 3: annotate every spoken line, word by word, with the adopted features.
  const adopted = spec.features.filter((f) => f.decision === 'adopt');
  const tierOf = new Map(spec.cast_key.map((c) => [c.character.toLowerCase(), c.tier]));
  const lines = (await many(`SELECT id, seq, text, params->>'character_name' AS name FROM clips WHERE project_id=$1 AND track='voice' AND text <> '' ORDER BY seq`, [project.id])).filter((l) => !isAnnouncer(l.name));
  let annotatedWords = 0, annotatedLines = 0;
  const BATCH = 25;
  for (let i = 0; i < lines.length; i += BATCH) {
    const batch = lines.slice(i, i + BATCH);
    await progress(0.55 + 0.4 * (i / Math.max(1, lines.length)), `Annotating the script word by word (${i} of ${lines.length} speeches)`);
    const out = await gen.structured({
      system: 'You annotate a script for a dialect coach: every word a pronunciation feature affects, with its IPA. Apply the specification exactly and consistently; never add features it does not adopt.',
      prompt: `Adopted features (apply each only to the tiers listed):\n${adopted.map((f) => `- ${f.id} [${f.tiers.join(', ')}]: ${f.name}. Rule: ${f.rule}. ${f.ipa_modern} → ${f.ipa_period}. e.g. ${f.examples.slice(0, 3).join('; ')}`).join('\n')}\n\nFor each line below, list every word that one of the features applies to for that speaker's tier (a word affected by several features appears once, with all of them in its IPA; feature = the main one). Lines with no affected words: return an empty list.\n\n${batch.map((l, k) => `${k + 1}. [tier: ${tierOf.get(String(l.name).toLowerCase()) || spec.tiers[0]?.id}] ${l.text}`).join('\n')}`,
      schema: ANNOTATE_SCHEMA, operation: 'dialect_annotate', maxTokens: 32000,
      fake: () => ({ lines: batch.map((_, k) => ({ n: k + 1, words: [] })) }),
    }).catch((e) => { gen.passWaiting(e); log(`Annotation of speeches ${i + 1}–${i + batch.length} failed: ${e.message}`, 'warn'); return { lines: [] }; });
    for (const a of out.lines) {
      const l = batch[a.n - 1];
      if (!l) continue;
      const words = a.words.filter((w) => w.word && l.text.includes(w.word));
      await q(`UPDATE clips SET params = params || jsonb_build_object('pron', $2::jsonb) WHERE id=$1`, [l.id, JSON.stringify(words)]);
      if (words.length) { annotatedLines++; annotatedWords += words.length; }
    }
  }

  const dialect = {
    ...spec, rhymes, raw: notes.text, sources: notes.sources,
    realization: { method: realization.method, label: METHODS[realization.method], reason: realization.reason, engine: realization.engine },
    annotation: { lines: annotatedLines, words: annotatedWords, of: lines.length },
    review: project.research?.dialect?.review?.status === 'approved' && project.research?.dialect?.summary === spec.summary ? project.research.dialect.review : { status: 'unreviewed' },
    at: new Date().toISOString(),
  };
  await q(`UPDATE projects SET research = COALESCE(research, '{}'::jsonb) || jsonb_build_object('dialect', $2::jsonb), updated_at=now() WHERE id=$1`, [project.id, JSON.stringify(dialect)]);
  return { message: `${spec.cast_key.length} characters identified in ${spec.tiers.length} speech tiers; ${adopted.length} of ${spec.features.length} features adopted; ${annotatedWords} words annotated in ${annotatedLines} speeches; voiced by: ${METHODS[realization.method]}` };
}

// The specification as one reviewable document (Markdown), for a historical linguist.
export function specMarkdown(project, clips = []) {
  const d = project.research?.dialect;
  if (!d) return '# No pronunciation specification yet\n\nRun the Speech & dialect step first.\n';
  const b = project.plan?.brief || {};
  const out = [];
  out.push(`# Pronunciation specification: ${b.title || project.title}${b.author ? ` (${b.author})` : ''}`, '');
  out.push(`**Speech reconstructed:** ${d.place_and_date}  `, `**Voiced by:** ${d.realization?.label} — ${d.realization?.reason}  `, `**Review:** ${d.review?.status || 'unreviewed'}${d.review?.reviewer ? ` by ${d.review.reviewer}` : ''}${d.review?.notes ? ` — ${d.review.notes}` : ''}`, '', d.summary, '');
  out.push('## 1. Cast key', '', '| Character | Real person | Confidence | Born | Schooling | Age | Abroad | Class | Tier |', '|---|---|---|---|---|---|---|---|---|');
  for (const c of d.cast_key) out.push(`| ${c.character} | ${c.real_person} | ${c.confidence} | ${c.birthplace} | ${c.schooling} | ${c.age_at_date} | ${c.abroad} | ${c.class_occupation} | ${c.tier} |`);
  out.push('', ...d.cast_key.map((c) => `- **${c.character}:** ${c.evidence} — tier: ${c.tier_reason}`), '');
  out.push('## 2. Speech tiers', '');
  for (const t of d.tiers) out.push(`### ${t.label} (\`${t.id}\`)`, '', `**Reconstruction:** ${t.reconstruction}`, '', `**Fallback accent (living, same community):** ${t.fallback_living || t.fallback_british}`, '', `**Why this fallback:** ${t.fallback_reason}`, '');
  out.push('## 3. Features', '');
  for (const f of d.features) {
    out.push(`### ${f.name} — ${f.decision.toUpperCase()}${f.tiers.length ? ` for ${f.tiers.join(', ')}` : ''} (confidence: ${f.confidence})`, '',
      `- Rule: ${f.rule}`, `- IPA: /${f.ipa_modern}/ → [${f.ipa_period}]`, `- Examples: ${f.examples.join('; ')}`,
      ...f.evidence.map((e) => `- Evidence — ${e.source}: ${e.detail}`), `- Alternatives considered: ${f.alternatives}`, '');
  }
  out.push('## 4. Rhymes in the text', '', ...(d.rhymes || []).map((x) => `- ${x.a} / ${x.b}${x.modern_rhyme ? '' : ` — **not a modern rhyme**: ${x.implies}`} (${x.context})`), '');
  out.push('## 5. Delivery', '', d.delivery, '');
  if (d.open_questions?.length) out.push('## 6. Questions for the reviewing linguist', '', ...d.open_questions.map((x) => `- ${x}`), '');
  if (clips.length) {
    out.push('## 7. Annotated script', '');
    for (const c of clips) {
      const w = c.params?.pron || [];
      out.push(`**${c.params?.character_name || ''}:** ${c.text}`, ...(w.length ? [`  ${w.map((x) => `${x.word} [${x.ipa}] (${x.feature})`).join(' · ')}`] : []), '');
    }
  }
  if (d.sources?.length) out.push('## Sources consulted', '', ...d.sources.map((s) => `- [${s.title || s.url}](${s.url})`), '');
  return out.join('\n');
}
