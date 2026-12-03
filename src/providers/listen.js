// Listening to audio: the voice check sends a designed voice's sample to Gemini (which
// accepts audio input) and asks who it sounds like, against who the character is meant
// to be. Claude's API takes no audio, so this is the one place another model listens.
import { record } from '../costs.js';

const MODEL = () => process.env.VOICE_CHECK_MODEL || 'gemini-2.5-flash';
const SCHEMA = {
  type: 'OBJECT',
  properties: {
    perceived_sex: { type: 'STRING', enum: ['male', 'female', 'unclear'] },
    perceived_age_years: { type: 'INTEGER' },
    sounds_like_child: { type: 'BOOLEAN' },
    accent_heard: { type: 'STRING' },
    timbre_and_delivery: { type: 'STRING' },
    accent_region_heard: { type: 'STRING', description: 'Country and region the accent sounds like, e.g. "American South", "English West Midlands", "General American"' },
    accent_fits: { type: 'BOOLEAN', description: 'false if the accent belongs to another country, region or community than the one intended' },
    matches: { type: 'BOOLEAN', description: 'true only if sex, age, accent and character all fit the intended profile' },
    problems: { type: 'ARRAY', items: { type: 'STRING' } },
    correction: { type: 'STRING', description: 'If it does not match: one or two sentences to add to the voice description so a redesign comes out right (state sex and age in years explicitly)' },
  },
  required: ['perceived_sex', 'perceived_age_years', 'sounds_like_child', 'accent_heard', 'accent_region_heard', 'accent_fits', 'timbre_and_delivery', 'matches', 'problems', 'correction'],
};

export const canListen = () => !!process.env.GEMINI_API_KEY;

export async function judgeVoice({ audio, mime = 'audio/mpeg', intended }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw Object.assign(new Error('No Gemini API key is set (GEMINI_API_KEY), so voices cannot be listened to'), { permanent: true });
  const clip = audio.length > 15e6 ? audio.subarray(0, 15e6) : audio;
  const body = {
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: mime, data: clip.toString('base64') } },
      { text: `You are a casting director listening to a voice recorded for a radio drama. Describe the speaker you actually HEAR (sex, age in years, whether it is a child's voice, accent, timbre and delivery), then judge whether it fits the character it was made for. Be strict about sex and age: a child's or teenager's voice for an adult, or the wrong sex, never matches. Accent: say what you hear and which country and region it belongs to. An accent from another country, region or community than the one intended never matches (for example an English accent for a character from the American South, or a General American accent for an older rural Southern speaker). When the identity and community are given, say whether the voice is plausible for a speaker from that community; describe speech, never guess anyone's appearance.\n\nIntended character:\n${intended}` },
    ] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.2 },
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL()}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`Gemini voice check ${r.status}: ${t.slice(0, 300)}`);
  const j = JSON.parse(t);
  const out = j.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  const u = j.usageMetadata || {};
  await record({ provider: 'google', operation: 'voice_check', units: u.totalTokenCount || 0, unit: 'tokens', usd: ((u.promptTokenCount || 0) * 1 + (u.candidatesTokenCount || 0) * 2.5) / 1e6, detail: { model: MODEL() } }).catch(() => {});
  return JSON.parse(out);
}
