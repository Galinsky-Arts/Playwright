// Free-tier ledger and casting from the pool of free speech providers.
//
// Every line spoken with a free provider is recorded in `costs` (characters, $0). A
// provider's usage this period is summed from there; a provider that refuses a request
// for quota or credit is marked used up until its allowance renews. Casting gives each
// character ONE provider and voice for the whole production (a voice never changes
// mid-play), choosing the best-ranked provider whose remaining allowance covers that
// character's whole part, with a safety margin so a free tier is never overrun.
import { q, one, many } from './db.js';
import * as FV from './providers/freevoices.js';

const MARGIN = Number(process.env.FREE_SAFETY_MARGIN || 0.9); // use at most 90% of each allowance
const HEADROOM = 1.25; // a part is reserved at 125% of its length (retakes, voice-check samples)

// When the current allowance period began, and when it renews, as SQL. Periods: 'month'
// (calendar month, UTC), 'day' (UTC midnight), 'day_pt' (midnight Pacific, as Google's
// daily quotas reset), 'once' (a one-time credit, never renews).
const ZONE = { month: 'UTC', day: 'UTC', day_pt: 'America/Los_Angeles' };
const UNIT = { month: 'month', day: 'day', day_pt: 'day' };
const periodStart = (period) => (ZONE[period] ? `(date_trunc('${UNIT[period]}', now() AT TIME ZONE '${ZONE[period]}') AT TIME ZONE '${ZONE[period]}')` : `'-infinity'::timestamptz`);
const periodEnd = (period) => (ZONE[period] ? `(date_trunc('${UNIT[period]}', now() AT TIME ZONE '${ZONE[period]}') + interval '1 ${UNIT[period]}') AT TIME ZONE '${ZONE[period]}'` : `'infinity'::timestamptz`);

export async function used(provider) {
  const { period } = FV.allowanceOf(provider);
  const r = await one(`SELECT COALESCE(sum(units),0)::float AS n FROM costs
                       WHERE provider=$1 AND unit='characters' AND created_at >= ${periodStart(period)}`, [provider]);
  return r.n;
}

async function exhaustedUntil(provider) {
  const r = await one(`SELECT until FROM free_tier_state WHERE provider=$1 AND until > now()`, [provider]).catch(() => null);
  return r?.until || null;
}

export async function markExhausted(provider, reason) {
  const { period } = FV.allowanceOf(provider);
  await q(`INSERT INTO free_tier_state (provider, until, reason, at) VALUES ($1, ${periodEnd(period)}, $2, now())
           ON CONFLICT (provider) DO UPDATE SET until=EXCLUDED.until, reason=EXCLUDED.reason, at=now()`, [provider, String(reason).slice(0, 500)]);
}

// Characters a provider may still be given (after the safety margin), or 0.
export async function remaining(provider) {
  if (!FV.hasKey(provider) || await exhaustedUntil(provider)) return 0;
  const { limit } = FV.allowanceOf(provider);
  return Math.max(0, Math.floor(limit * MARGIN - await used(provider)));
}

// Every free provider with its key status, allowance, use and what is left (for the status page).
export async function status() {
  const out = [];
  for (const p of Object.keys(FV.FREE_VOICE_PROVIDERS).sort((a, b) => FV.rankOf(a) - FV.rankOf(b))) {
    const d = FV.FREE_VOICE_PROVIDERS[p]; const a = FV.allowanceOf(p);
    const left = await remaining(p);
    // JSON has no Infinity: an unlimited provider is sent as null ("unlimited").
    out.push({ provider: p, label: d.label, key: [d.key, ...(d.needsAlso || [])].join(' + '), hasKey: FV.hasKey(p), verified: d.verified,
      limit: Number.isFinite(a.limit) ? a.limit : null, period: a.period,
      used: FV.hasKey(p) ? await used(p) : 0, remaining: Number.isFinite(left) ? left : null, exhaustedUntil: await exhaustedUntil(p) });
  }
  return out;
}

// Characters of speech this character still has to say in this production.
export async function partLength(projectId, characterId) {
  const r = await one(`SELECT COALESCE(sum(length(text)),0)::int AS n FROM clips
                       WHERE project_id=$1 AND character_id=$2 AND track='voice' AND (status <> 'ready' OR audio_path IS NULL)`, [projectId, characterId]);
  return r.n;
}

// Providers in order of preference that can carry `need` more characters, given what
// this casting session has already promised (`planned`: provider -> characters).
export async function candidates(need, planned = {}) {
  const ranked = Object.keys(FV.FREE_VOICE_PROVIDERS).filter(FV.hasKey).sort((a, b) => FV.rankOf(a) - FV.rankOf(b));
  const out = [];
  for (const p of ranked) {
    const left = (await remaining(p)) - (planned[p] || 0);
    if (left >= need * HEADROOM) out.push({ provider: p, left });
  }
  return out;
}

// Pick a stock voice for a character from one provider's catalogue: same sex, closest
// to the brief and accent, and not already used in this production.
async function chooseVoice(provider, { name, prof, brief, usedVoices }) {
  const sex = /female|woman|lady|girl/i.test(String(prof.gender || '')) ? 'female' : /male|man|boy/i.test(String(prof.gender || '')) ? 'male' : '';
  const all = await FV.voices(provider);
  let pool = all.filter((v) => !usedVoices.has(`${provider}:${v.id}`));
  const sameSex = pool.filter((v) => !sex || !v.gender || v.gender === sex);
  if (sameSex.length) pool = sameSex;
  if (!pool.length) return null;
  if (pool.length === 1) return pool[0];
  const gen = await import('./providers/gen.js');
  const list = pool.slice(0, 80);
  const pick = await gen.structured({
    system: 'You cast stock text-to-speech voices for a radio drama. Pick the voice whose sex, apparent age, accent and character best fit the role. The accent must belong to the character\'s own country, region and community (given in the brief): never pick a voice from another country or community because none fits well; pick the closest one from the right country and say so.',
    prompt: `Role: ${name}\nWho: ${prof.description || ''}${prof.identity && !/not established/i.test(prof.identity) ? `\nIdentity and community: ${prof.identity}` : ''}\nSex: ${sex || 'as the role implies'}; age: ${prof.age || 'as the role implies'}\nVoice wanted: ${String(brief).slice(0, 1200)}\n\nVoices (index: name, sex, accent, notes):\n${list.map((v, i) => `${i}: ${v.name}, ${v.gender || '?'}, ${v.accent || '?'}, ${String(v.description || '').slice(0, 120)}`).join('\n')}`,
    schema: { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string' } }, required: ['index'] },
    operation: 'free_voice_pick', maxTokens: 2000,
    fake: () => ({ index: 0 }),
  }).catch((e) => { gen.passWaiting(e); return { index: 0 }; }); // a ChatGPT production's wait must reach the step
  return list[pick.index] || list[0];
}

// Give a character a free provider and voice. Returns what design() returns, plus `provider`.
export async function castFree({ name, prof, brief, previewText, need, planned, usedVoices, log }) {
  const cands = await candidates(need, planned);
  if (!cands.length) {
    const left = await status();
    throw Object.assign(new Error(`No free voice provider has ${Math.ceil(need * HEADROOM).toLocaleString()} characters left for ${name}. Free allowances left: ${left.filter((s) => s.hasKey).map((s) => `${s.provider} ${s.remaining.toLocaleString()}`).join(', ') || 'no free provider has a key set'}.`), { permanent: true });
  }
  const sampleText = String(previewText || 'Good evening. Listen closely, for I have a great deal to tell you.').slice(0, 220);
  for (const { provider } of cands) {
    const d = FV.FREE_VOICE_PROVIDERS[provider];
    try {
      if (d.designs) {
        const r = await d.design({ name, description: brief, previewText: sampleText });
        await recordUse(provider, r.chars || sampleText.length, 'voice_design');
        planned[provider] = (planned[provider] || 0) + need * HEADROOM;
        usedVoices.add(`${provider}:${r.providerVoiceId}`);
        return { ...r, provider, stock: false };
      }
      const v = await chooseVoice(provider, { name, prof, brief, usedVoices });
      if (!v) continue;
      const s = await FV.speak(provider, v.id, { text: sampleText, params: {} });
      await recordUse(provider, s.chars, 'voice_sample');
      planned[provider] = (planned[provider] || 0) + need * HEADROOM;
      usedVoices.add(`${provider}:${v.id}`);
      await log?.(`${name}: ${d.label.split(' (')[0]} voice "${v.name}" (${need.toLocaleString()} characters to speak; free allowance covers it).`);
      return { provider, providerVoiceId: v.id, sample: s.buffer, sampleExt: s.ext, stock: true };
    } catch (e) {
      if (FV.isQuotaError(e)) await markExhausted(provider, e.message);
      await log?.(`${name}: ${provider} could not provide a voice (${String(e.message).slice(0, 160)}); trying the next free provider.`, 'warn');
    }
  }
  throw Object.assign(new Error(`Every free provider with room for ${name} failed; see the notes above.`), { permanent: true });
}

export async function recordUse(provider, chars, operation = 'speech', detail = {}) {
  const { record } = await import('./costs.js');
  await record({ provider, operation, units: chars, unit: 'characters', usd: 0, estimated: false, detail: { free: true, ...detail } });
}

// Voices of this production's cast already given to someone (so no two share one).
export async function voicesInUse(projectId) {
  const rows = await many(`SELECT v.provider, v.provider_voice_id FROM project_cast pc JOIN characters c ON c.id=pc.character_id
                           JOIN voices v ON v.id=c.voice_id WHERE pc.project_id=$1`, [projectId]);
  return new Set(rows.map((r) => `${r.provider}:${r.provider_voice_id}`));
}
