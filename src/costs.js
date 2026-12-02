// Cost tracking. Every outside call made while working on a production records
// what it used and an estimated price. A production can have a budget: once its
// spending reaches it, further paid calls stop and the production pauses.
import { AsyncLocalStorage } from 'node:async_hooks';
import { q, one, log } from './db.js';

// Which production (and step) the current work belongs to.
export const ctx = new AsyncLocalStorage();
export const current = () => ctx.getStore() || {};

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const env = process.env;

// Prices in USD. Provider prices change; each can be overridden with an
// environment variable. Values marked "list" come from the provider's
// published price; the rest are estimates.
export const PRICES = {
  anthropic: {
    // per million tokens: input, output; web search per request
    'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, // prompts up to 100K tokens
    webSearch: 0.01,
  },
  fish: {
    perMillionBytes: { 'drama-3': num(env.PRICE_FISH_DRAMA3_PER_M_BYTES, 50), 's2-pro': num(env.PRICE_FISH_S2_PER_M_BYTES, 15), default: 15 },
    voiceDesign: num(env.PRICE_FISH_VOICE_DESIGN, 0.05),
  },
  fal: {
    tts: num(env.PRICE_FAL_TTS_PER_1K_CHARS, 0.1),       // per 1,000 characters
    voiceDesign: num(env.PRICE_FAL_VOICE_DESIGN, 0.1),    // per request
    sfxPerSecond: num(env.PRICE_FAL_SFX_PER_S, 0.002),
    musicPerSecond: num(env.PRICE_FAL_MUSIC_PER_S, 0.01),
  },
  minimax: { ttsPer1kChars: num(env.PRICE_MINIMAX_TTS_PER_1K, 0.1), musicPerRequest: num(env.PRICE_MINIMAX_MUSIC, 0.15), voiceDesign: 0.05 },
  // Stable Audio 2.5: 20 Stability credits ($0.20) per generation (estimate).
  mureka: { perInstrumental: num(env.PRICE_MUREKA_INSTRUMENTAL, 0.1) }, // estimate
  // Mozart AI: 25 credits per call (two songs; we use one). About $0.07 a song is reported; estimate.
  mozart: { perCall: num(env.PRICE_MOZART_CALL, 0.14) },
  stability: { perGeneration: num(env.PRICE_STABLE_AUDIO, 0.2) },
  // Lyria 3 through the Gemini API; reported at about $0.04 a clip and $0.08 a full piece (check Google's pricing page).
  google: { lyriaPerGeneration: num(env.PRICE_GOOGLE_LYRIA, 0.08) },
  // Sound effects: 40 credits a second; about $0.007 a second on the Starter plan.
  elevenlabs: { ttsPer1kChars: num(env.PRICE_ELEVEN_TTS_PER_1K, 0.15), voiceDesign: 0.1, sfxPerSecond: num(env.PRICE_ELEVEN_SFX_PER_SEC, 0.007) },
};

export async function record({ provider, operation, units = 0, unit = '', usd = 0, estimated = true, detail = {} }) {
  const { projectId = null, step = null } = current();
  try {
    await q(`INSERT INTO costs (project_id, step, provider, operation, units, unit, usd, estimated, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [projectId, step, provider, operation, units, unit, Math.round(usd * 1e6) / 1e6, estimated, detail]);
  } catch (e) { console.error('cost record failed', e.message); }
}

export async function spent(projectId) {
  return (await one('SELECT COALESCE(sum(usd),0)::float AS usd FROM costs WHERE project_id=$1', [projectId])).usd;
}

// Call before any paid request. Throws (and pauses the production) once its budget is used up.
export async function guard(estimateUsd = 0) {
  const { projectId } = current();
  if (!projectId) return;
  const p = await one(`SELECT settings->>'budgetUsd' AS budget, status FROM projects WHERE id=$1`, [projectId]);
  const budget = Number(p?.budget);
  if (!budget) return;
  const used = await spent(projectId);
  if (used + estimateUsd > budget) {
    if (p.status !== 'paused') {
      await q(`UPDATE projects SET status='paused', updated_at=now() WHERE id=$1`, [projectId]);
      await log(projectId, `Budget reached: $${used.toFixed(2)} of $${budget.toFixed(2)} spent. Paused. Raise the budget on the production page and press Resume to carry on.`, 'warn');
    }
    throw Object.assign(new Error(`Budget of $${budget.toFixed(2)} reached ($${used.toFixed(2)} spent).`), { permanent: true, budget: true });
  }
}
