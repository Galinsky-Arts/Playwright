// Hiring voice actors on Freelancer.com when no library voice fits a character.
//
// A hire goes: draft (written by the app when casting finds no voice: role, a three-minute
// script in the character's speech, the licence) -> posted (a public job on Freelancer) ->
// awarded (you pick a bid; the app awards it and funds a milestone) -> delivered (the actor's
// recording, fetched from the job's messages or uploaded by you) -> voiced (an ElevenLabs voice
// built from the recording, saved to your voice library with the actor's full name) -> paid
// (you release the milestone).
//
// Posting can be automatic (AUTO_POST_HIRES=1). Anything that spends money (awarding a bid,
// funding and releasing a milestone) only ever happens when you press the button.
import { q, one, many } from './db.js';
import { config } from './config.js';

const BASE = () => (process.env.FREELANCER_SANDBOX === '1' ? 'https://www.freelancer-sandbox.com' : 'https://www.freelancer.com');
const TOKEN = () => process.env.FREELANCER_TOKEN || '';
export const freelancerReady = () => !!TOKEN();
export const CLIENT = () => process.env.HIRING_CLIENT_NAME || 'Galinsky Arts';
const AGREE = 'I AGREE TO THE VOICE LICENCE';

async function fl(path, { method = 'GET', body, form } = {}) {
  if (!TOKEN()) throw Object.assign(new Error('Freelancer.com is not connected: set FREELANCER_TOKEN (an OAuth access token from accounts.freelancer.com, Settings > Developer)'), { permanent: true });
  const headers = { 'freelancer-oauth-v1': TOKEN() };
  let payload;
  if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  const r = await fetch(`${BASE()}${path}`, { method, headers, body: payload });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = null; }
  if (!r.ok || j?.status === 'error') throw new Error(`Freelancer ${method} ${path.split('?')[0]} ${r.status}: ${(j?.message || t).slice(0, 300)}`);
  return j?.result ?? j;
}

// ------------------------------------------------------------------ the licence
// The actor agrees to this, word for word, by starting their bid with AGREE. It is written for
// an owned voice library: unlimited AI use, blending, any commercial use, credited by full name or not at all.
export function licenceText() {
  return `VOICE LICENCE
By bidding with the words "${AGREE}" you confirm that: you are at least 18 years old; the voice in your recordings is your own natural voice, not an imitation of anyone else or a synthetic voice; and you have the right to grant this licence.
On payment for this project you grant ${CLIENT()} and anyone it licenses a perpetual, irrevocable, worldwide, royalty-free, transferable and sublicensable licence to:
1. use your recordings to create synthetic (AI) voice models of your voice, including models that blend your voice with other voices;
2. generate unlimited synthetic speech with those models, in any language, for any purpose, including commercial radio drama, audiobooks, podcasts, broadcast, streaming and advertising, in any medium now known or later developed, with no further payment;
3. keep, copy and edit the recordings and models for those purposes.
${CLIENT()} may credit you by your full legal name, or not at all, at its choice; you will never be credited by a username. ${CLIENT()} will not use your voice to impersonate you, to make you appear to endorse anything, or for unlawful, hateful or sexual content.
The project payment is the full consideration for this licence.`;
}

// ------------------------------------------------------------------ drafting
export async function draftHire({ projectId = null, characterId = null, name, sex, age, accent, identity, script, budgetMin, budgetMax }) {
  const role = [identity, sex, age ? `about ${age}` : '', accent].filter(Boolean).join(', ');
  const title = `Voice actor: ${sex === 'female' ? 'woman' : sex === 'male' ? 'man' : 'voice'}${age ? ` around ${age}` : ''}${accent ? `, ${accent.split(/[.;]/)[0].slice(0, 60)}` : ''} (3-minute reading)`.slice(0, 120);
  const description = `We are casting a radio drama and need a voice actor who is, and naturally sounds like: ${role}.
Your native, everyday accent must be the one above; please do not put on an accent.

THE JOB
Read the script below (about three minutes) in your natural voice, as if telling it to a friend, with real feeling where the words call for it.
Deliver: one WAV file (44.1 kHz or 48 kHz, 16-bit or better, mono), recorded in a quiet room with no echo, music or background noise, no processing or effects. Send it in the project's messages.

HOW TO BID
Start your bid with the words "${AGREE}", give your full legal name, your age, and where you grew up, and link a sample of your natural speaking voice. Bids without these cannot be considered.

${licenceText()}

SCRIPT
${script}`;
  return one(`INSERT INTO voice_hires (project_id, character_id, role, sex, age, accent, title, description, script, licence, budget_min, budget_max)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [projectId, characterId, role || name, sex, age, accent, title, description, script, licenceText(), budgetMin ?? Number(process.env.HIRE_BUDGET_MIN || 40), budgetMax ?? Number(process.env.HIRE_BUDGET_MAX || 120)]);
}

async function note(id, text) {
  await q(`UPDATE voice_hires SET log = log || jsonb_build_array(jsonb_build_object('at', now(), 'text', $2::text)), updated_at=now() WHERE id=$1`, [id, text]);
}

// ------------------------------------------------------------------ Freelancer
let jobIds = null;
async function voiceJobIds() {
  if (jobIds) return jobIds;
  const r = await fl(`/api/projects/0.1/jobs/?${['Voice Talent', 'Voice Over', 'Voice Acting', 'Audio Production'].map((n) => `job_names[]=${encodeURIComponent(n)}`).join('&')}`);
  jobIds = (Array.isArray(r) ? r : r?.jobs || []).map((j) => ({ id: j.id })).slice(0, 3);
  return jobIds;
}
async function currencyId(code) {
  const r = await fl(`/api/projects/0.1/currencies/?currency_codes[]=${code}`);
  return (r.currencies || r)[0]?.id || 1;
}

export async function postHire(id) {
  const h = await one('SELECT * FROM voice_hires WHERE id=$1', [id]);
  if (!h) throw new Error('no such hire');
  if (h.status !== 'draft') throw new Error(`this hire is already ${h.status}`);
  const p = await fl('/api/projects/0.1/projects/?compact=', {
    method: 'POST',
    body: { title: h.title, description: h.description.slice(0, 9000), currency: { id: await currencyId(h.currency) }, budget: { minimum: Number(h.budget_min), maximum: Number(h.budget_max) }, jobs: await voiceJobIds() },
  });
  const url = p.seo_url ? `${BASE()}/projects/${p.seo_url}` : `${BASE()}/projects/${p.id}`;
  await q(`UPDATE voice_hires SET status='posted', platform_project_id=$2, url=$3, updated_at=now() WHERE id=$1`, [id, p.id, url]);
  await note(id, `Posted on Freelancer as project ${p.id}.`);
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

// Bids, with whether each accepted the licence; and, once awarded, the actor's messages and files.
export async function refreshHire(id) {
  const h = await one('SELECT * FROM voice_hires WHERE id=$1', [id]);
  if (!h?.platform_project_id) return h;
  const r = await fl(`/api/projects/0.1/bids/?projects[]=${h.platform_project_id}&compact=&user_details=&limit=100`);
  const users = r.users || {};
  const bids = (r.bids || []).map((b) => {
    const u = users[b.bidder_id] || {};
    return {
      id: b.id, bidder_id: b.bidder_id, amount: b.amount, period: b.period, description: b.description || '',
      accepts_licence: String(b.description || '').toUpperCase().includes(AGREE),
      username: u.username, display_name: u.public_name || u.display_name || null, country: u.location?.country?.name || null,
      rating: u.reputation?.entire_history?.overall ?? null, reviews: u.reputation?.entire_history?.reviews ?? null,
      awarded: b.award_status === 'awarded', accepted: b.award_status === 'awarded' && b.frontend_bid_status === 'in_progress',
    };
  }).sort((a, b) => Number(b.accepts_licence) - Number(a.accepts_licence) || (b.rating || 0) - (a.rating || 0));
  await q(`UPDATE voice_hires SET bids=$2, updated_at=now() WHERE id=$1`, [id, JSON.stringify(bids)]);
  if (h.awarded_bid) {
    // Files the actor sent in the project's messages.
    const t = await fl(`/api/messages/0.1/threads/?context_type=project&contexts[]=${h.platform_project_id}&compact=`).catch(() => null);
    const threads = t?.threads || [];
    const got = [];
    for (const th of threads) {
      const m = await fl(`/api/messages/0.1/messages/?threads[]=${th.id}&compact=`).catch(() => null);
      for (const msg of m?.messages || []) for (const a of msg.attachments || []) got.push({ thread: th.id, message: msg.id, filename: a.filename, url: a.url || null, at: msg.time_created });
    }
    if (got.length) await note(id, `Files in the project messages: ${got.map((g) => g.filename).join(', ')}. Download and upload them here, or they are fetched automatically where Freelancer gives a link.`);
  }
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

// Spends money: awards the bid and funds a milestone for its amount. Only from your button press.
export async function awardHire(id, bidId) {
  const h = await refreshHire(id);
  const bid = (h.bids || []).find((b) => String(b.id) === String(bidId));
  if (!bid) throw new Error('no such bid on this job');
  if (!bid.accepts_licence) throw new Error(`This bid does not start with "${AGREE}", so the actor has not agreed to the licence. Ask them to edit the bid first.`);
  await fl(`/api/projects/0.1/bids/${bid.id}/?action=award`, { method: 'PUT' });
  const m = await fl('/api/projects/0.1/milestones/', { method: 'POST', body: { amount: bid.amount, project_id: h.platform_project_id, bidder_id: bid.bidder_id, description: 'Three-minute voice reading and the voice licence in the project description', reason: 'full_payment' } }).catch(async (e) => { await note(id, `The milestone could not be funded yet (${e.message}); it can be created once the actor accepts the award.`); return null; });
  await q(`UPDATE voice_hires SET status='awarded', awarded_bid=$2, milestone_id=$3, actor_name=COALESCE(actor_name, $4), updated_at=now() WHERE id=$1`, [id, JSON.stringify(bid), m?.id || null, null]);
  await note(id, `Awarded to ${bid.username} for ${bid.amount} ${h.currency}${m ? `; milestone ${m.id} funded` : ''}.`);
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

// The actor's recording arrived: build an ElevenLabs voice from it and save it to the library.
export async function deliverHire(id, { files, actorName }) {
  const h = await one('SELECT * FROM voice_hires WHERE id=$1', [id]);
  if (!h) throw new Error('no such hire');
  if (!actorName?.trim()) throw new Error('Give the actor\'s full legal name: it is how they are credited, and the record of who granted the licence.');
  const { save } = await import('./storage.js');
  const saved = [];
  for (const f of files) saved.push({ path: await save('hires', (f.filename.split('.').pop() || 'wav').toLowerCase(), f.buffer), filename: f.filename, received_at: new Date().toISOString() });
  const { cloneVoice } = await import('./providers/gen.js');
  const provider = config.elevenKey ? 'elevenlabs' : 'fish';
  const pvid = await cloneVoice(provider, { name: `${actorName.trim()} (${h.role})`.slice(0, 90), description: `${h.role}. Hired voice actor ${actorName.trim()}; licence in voice_hires ${id}.`, files });
  const v = await one(`INSERT INTO voices (name, provider, provider_voice_id, description, gender, age, accent, sample_path, origin, tags)
                       VALUES ($1,$2,$3,$4,$5,$6,$9,$7,'hired',$8) RETURNING *`,
    [`${actorName.trim()}`.slice(0, 120), provider, pvid, `${h.role}. Hired on ${h.platform}, licence: unlimited AI use (hire ${id}).`, h.sex, h.age ? String(h.age) : null, saved[0].path, ['hired'], h.accent || null]);
  await q(`UPDATE voice_hires SET status='voiced', deliveries = deliveries || $2::jsonb, voice_id=$3, actor_name=$4, updated_at=now() WHERE id=$1`, [id, JSON.stringify(saved), v.id, actorName.trim()]);
  if (h.character_id) await q('UPDATE characters SET voice_id=$2, updated_at=now() WHERE id=$1', [h.character_id, v.id]);
  await note(id, `Recording received; voice "${v.name}" built with ${provider}${h.character_id ? ' and cast for the character' : ''}.`);
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

// Spends money: releases the milestone. Only from your button press, after you have listened.
export async function payHire(id) {
  const h = await one('SELECT * FROM voice_hires WHERE id=$1', [id]);
  if (!h?.milestone_id) throw new Error('There is no funded milestone on this hire to release.');
  await fl(`/api/projects/0.1/milestones/${h.milestone_id}/?action=release`, { method: 'PUT', body: { amount: Number(h.awarded_bid?.amount) } });
  await q(`UPDATE voice_hires SET status='paid', updated_at=now() WHERE id=$1`, [id]);
  await note(id, 'Milestone released: the actor is paid.');
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

export async function cancelHire(id) {
  await q(`UPDATE voice_hires SET status='cancelled', updated_at=now() WHERE id=$1 AND status IN ('draft','posted')`, [id]);
  return one('SELECT * FROM voice_hires WHERE id=$1', [id]);
}

export const listHires = () => many('SELECT * FROM voice_hires ORDER BY updated_at DESC LIMIT 200');

// Called by casting when no library voice fits a character: drafts (and with AUTO_POST_HIRES=1,
// posts) a hire for it. Never fails casting.
export async function draftForCharacter({ project, ch, name, sex, age, accentText, identity, log }) {
  try {
    const open = await one(`SELECT id FROM voice_hires WHERE character_id=$1 AND status NOT IN ('cancelled','paid','voiced')`, [ch.id]);
    if (open) return open;
    const gen = await import('./providers/gen.js');
    const s = await gen.structured({
      system: 'You write reference readings for voice actors: passages that let a voice and its accent be heard fully.',
      prompt: `Write a passage of 380-420 words (about three minutes read aloud) for a voice actor who is: ${[identity, sex, age ? `about ${age}` : '', accentText].filter(Boolean).join(', ')}. ` +
        'Plain modern spelling (the actor supplies their own accent: never spell an accent out), everyday speech they would really use, moving through calm explanation, a short story, a question, warmth, firmness, worry and one moment of strong feeling, without shouting. No stage directions, brackets or headings. Do not mention any play or character.',
      schema: { type: 'object', properties: { passage: { type: 'string' } }, required: ['passage'] },
      operation: 'hire_script', maxTokens: 4000,
      fake: () => ({ passage: 'Test reading.' }),
    });
    const h = await draftHire({ projectId: project.id, characterId: ch.id, name, sex, age, accent: accentText, identity, script: s.passage });
    let posted = '';
    if (process.env.AUTO_POST_HIRES === '1' && freelancerReady()) { await postHire(h.id).catch(async (e) => { posted = ` (posting failed: ${e.message.slice(0, 160)})`; }); posted ||= ' and posted on Freelancer'; }
    await log(`${name}: no library voice fits, so a voice-actor hire was drafted${posted}. See Voice actors.`, 'warn');
    return h;
  } catch (e) {
    await log(`${name}: could not draft a voice-actor hire (${e.message.slice(0, 200)})`, 'warn');
    return null;
  }
}
