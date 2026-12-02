// The broadcast frame around every production, as on golden-age network radio: the
// announcer opens with the production company, the title and the sponsors, and closes
// with them. The announcer stands outside the play (outside its period accent) and
// carries the sound of 1930s–40s network radio in the voice itself, the way the
// announcers of "The War of the Worlds" (1938) and "The Day the Earth Stood Still"
// (1951) sounded. There is no post-processing: the radio tone is part of the voice.

export const ANNOUNCER = 'Announcer';
export const DEFAULT_COMPANY = 'The Columbia Players';
export const DEFAULT_SPONSORS = [
  'End To End Everywhere, the encrypted envelope that brings the End To End Everywhere Standard to everything you send, every day, everywhere — get yours free at e2ees.com.',
  'Fireside Chat: full programs straight from members of Congress and presidents of the United States, in their own words, with transcripts you can search.',
];

// How the golden-age radio tone is described to a voice designer.
export const RADIO_TONE = 'The voice itself carries the sound of a 1930s–1940s network radio broadcast heard on a family radio set: warm, rich and close to a ribbon microphone, slightly narrow and mid-forward like an AM broadcast, with the crisp, clipped, confident delivery of the era.';
export const ANNOUNCER_BRIEF = `An adult man of about 40: a golden-age American network radio announcer of the late 1930s and 1940s, like the announcers who opened "The War of the Worlds" (1938) and "The Day the Earth Stood Still" (1951). Deep, resonant, polished baritone with a Mid-Atlantic accent (the cultivated transatlantic broadcast accent of the era: crisp consonants, rounded vowels, no modern American drawl or vocal fry). Brisk, authoritative and warm, with showman's relish for the title and a smile in the sponsor messages. ${RADIO_TONE}`;
export const ANNOUNCER_ACCENT = '1930s–40s Mid-Atlantic radio announcer accent';

export const isAnnouncer = (name) => String(name || '').toLowerCase() === ANNOUNCER.toLowerCase();

export function sponsorsOf(settings = {}) {
  const s = settings.sponsors;
  const list = Array.isArray(s) ? s : typeof s === 'string' ? s.split('\n') : DEFAULT_SPONSORS;
  return list.map((x) => String(x).trim()).filter(Boolean);
}
export const companyOf = (settings = {}) => (settings.company ?? DEFAULT_COMPANY).trim();

// A web address as an announcer says it: "e2ees.com" → "E, 2, E, E, S dot com".
export const spoken = (text) => String(text).replace(/\b([a-z0-9-]+)\.(com|org|net|us|io)\b/gi, (_, name, tld) =>
  `${/\d/.test(name) ? name.toUpperCase().split('').join(', ') : name} dot ${tld}`);

// The announcer's opening and closing for a production.
export function frame(project) {
  const s = project.settings || {};
  const b = project.plan?.brief || {};
  const company = companyOf(s);
  const sponsors = sponsorsOf(s);
  const title = b.title || project.title || 'tonight\'s play';
  const author = b.author && !/unknown|anonymous|original/i.test(b.author) ? b.author : '';
  const by = author ? `, ${project.kind === 'audiobook' ? 'by' : 'a play by'} ${author}` : '';
  const kind = s.mode === 'docudrama' ? ', a documentary drama from the public record' : '';
  const sponsorText = sponsors.length
    ? ` Our program is brought to you by ${sponsors.map((x, i) => `${i ? 'And by ' : ''}${x.replace(/[.!]\s*$/, '')}.`).join(' ')}`
    : '';
  const open = `${company ? `${company} present` : 'We present'} ${title}${by}${kind}.${sponsorText}`;
  const close = `You have been listening to ${title}${by}${company ? `, presented by ${company}` : ''}.${sponsors.length ? ` Our thanks to our sponsors: ${sponsors.map((x) => x.split(/[,:—]/)[0].trim()).join(sponsors.length === 2 ? ' and ' : ', ')}.` : ''} Good night.`;
  return { open: spoken(open), close: spoken(close) };
}

const line = (text, extra = {}) => ({ type: 'narration', character: ANNOUNCER, announcer: true, text, direction: 'golden-age radio announcer, brisk, warm and grand', emotion: '', ...extra });

// Put the announcer's opening right after the opening theme (or first) and the closing
// before the closing theme (or last). Any announcer lines the adapter wrote are replaced.
export function withFrame(cues, project) {
  const { open, close } = frame(project);
  const body = cues.filter((c) => !(c.announcer || (c.type === 'narration' && isAnnouncer(c.character) && /present|brought to you|sponsor/i.test(c.text || ''))));
  const firstTheme = body.findIndex((c) => c.type === 'music' && c.role === 'theme');
  const openAt = firstTheme >= 0 && firstTheme < 3 ? firstTheme + 1 : 0;
  body.splice(openAt, 0, line(open, { pause_after_ms: 900 }));
  let lastTheme = -1;
  for (let i = body.length - 1; i > openAt; i--) if (body[i].type === 'music' && body[i].role === 'theme') { lastTheme = i; break; }
  const closeAt = lastTheme > body.length - 4 ? lastTheme : body.length;
  body.splice(closeAt, 0, line(close, { pause_before_ms: 1200 }));
  return body;
}
