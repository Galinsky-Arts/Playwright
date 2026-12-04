// Playwright ratings.
//
// Each playwright gets two scores, Historical Impact and Commercial Success (0–100 each,
// or an evidence-supported range), combined into one 1–100 rating:
//   overall = 70% impact + 30% commercial.
// Impact factors:     consequence 40, scale 25, contribution 25, durability 10.
// Commercial factors: paid demand 50, sustained demand 30, demand in new markets 20.
// Where the evidence supports only a range, the rating is provisional: it shows the range,
// and ranks by the middle of it. Ratings are added by the archive's researchers (ChatGPT,
// through the MCP tools or the methods API) and shown beside each method.
import { q, one, many } from './db.js';

export const WEIGHTS = { impact: 0.7, commercial: 0.3 };
export const FACTORS = {
  impact: { consequence: 40, scale: 25, contribution: 25, durability: 10 },
  commercial: { paid_demand: 50, sustained_demand: 30, new_markets: 20 },
};

export const RUBRIC = `Rate the playwright, not one production. Two scores, each 0–100 (or a range [low, high] where the evidence supports only a range), combined into one 1–100 rating: overall = 70% Historical Impact + 30% Commercial Success.
HISTORICAL IMPACT (What changed because this work existed, and how do we know?) — consequence 0–40: documented changes in what people believed, did, organised around or institutionalised; scale 0–25: how widely that change spread across the affected public, communities or institutions; contribution 0–25: how strongly the evidence connects the work to the change (contemporary records of how people encountered and used it, corroborated by independent historical accounts); durability 0–10: how long the effect lasted, or whether later movements and institutions built on it. Anchors: 50 = a documented change within a defined community or institution; 75 = a substantial, sustained effect across a wider public; 90–100 = work that materially changed the course of a major public debate, movement or institution (benchmark 100: Harriet Beecher Stowe — Library of Congress records 300,000+ first-year sales of Uncle Tom's Cabin and credits it with fuelling antislavery sentiment; the Lincoln remark is apocryphal and adds nothing). Influence on other playwrights is a separate note; it counts toward impact only when it demonstrably changed how an institution or artistic field operated.
COMMERCIAL SUCCESS (How much paying demand did the work sustain, in the market where it could actually circulate?) — paid_demand 0–50: verified paid attendance and ticket sales (or gross receipts, licensing revenue, script sales), compared with similar work in the same era, market and production model; sustained_demand 0–30: paid run extensions, return engagements, revivals, licensing over time; new_markets 0–20: ticketed touring, independently licensed productions, paid translations or adaptations. Record raw figures beside the comparison. For historical and subsidised theatre record attendance, capacity, paid engagements and repeat bookings with their funding context. Missing box-office records widen the range; they do not lower the score.
METHOD: start from the works that drove commercial performance and the works that caused documented change (they can differ); credit co-authorship and separate the playwright's contribution from what a production, adaptation or campaign added. Every material claim gets a source, date, geography and explanation; for impact trace work → audience or institution → documented response → consequence. Sales count as commercial evidence; they count toward impact only with evidence of what happened after people encountered the work. Give confidence high, medium or low. summary: two sentences naming the strongest evidence.`;

const num = (x) => (x === null || x === undefined || x === '' ? null : Number(x));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// One component (impact or commercial): its score or range, from what was given.
// A score, a range, or the factor points (each a number or a [low, high] range).
function component(kind, c = {}) {
  const max = FACTORS[kind];
  const factors = {};
  let lo = 0, hi = 0, haveFactors = false;
  for (const [k, m] of Object.entries(max)) {
    const v = c.factors?.[k];
    if (v === undefined || v === null) continue;
    haveFactors = true;
    const [a, b] = Array.isArray(v) ? v.map(Number) : [Number(v), Number(v)];
    if (![a, b].every(Number.isFinite)) throw new Error(`${kind}.factors.${k} must be a number or [low, high]`);
    if (a < 0 || b > m || a > b) throw new Error(`${kind}.factors.${k} must be within 0–${m} (low ≤ high)`);
    factors[k] = a === b ? a : [a, b];
    lo += a; hi += b;
  }
  if (haveFactors && Object.keys(factors).length < Object.keys(max).length) throw new Error(`${kind}.factors needs all of: ${Object.keys(max).join(', ')}`);
  let range = Array.isArray(c.range) && c.range.length === 2 ? c.range.map(Number) : null;
  const score = num(c.score);
  if (range && !(range.every(Number.isFinite) && range[0] <= range[1])) throw new Error(`${kind}.range must be [low, high]`);
  if (!range && score === null && !haveFactors) throw new Error(`${kind} needs a score, a range or its factor points`);
  if (!range) range = score !== null ? [score, score] : [lo, hi];
  range = range.map((x) => clamp(Math.round(x), 0, 100));
  return {
    score: range[0] === range[1] ? range[0] : null,
    range,
    mid: (range[0] + range[1]) / 2,
    ...(haveFactors ? { factors } : {}),
    ...(c.raw_figures ? { raw_figures: String(c.raw_figures).slice(0, 4000) } : {}),
    ...(c.notes ? { notes: String(c.notes).slice(0, 4000) } : {}),
  };
}

// A full rating from what a researcher submitted; throws with a clear message if it is not usable.
export function buildRating(input = {}) {
  const impact = component('impact', input.impact);
  const commercial = component('commercial', input.commercial);
  const lo = Math.max(1, Math.round(WEIGHTS.impact * impact.range[0] + WEIGHTS.commercial * commercial.range[0]));
  const hi = Math.max(1, Math.round(WEIGHTS.impact * impact.range[1] + WEIGHTS.commercial * commercial.range[1]));
  const confidence = String(input.confidence || '').toLowerCase();
  if (!['high', 'medium', 'low'].includes(confidence)) throw new Error('confidence must be high, medium or low');
  const evidence = (Array.isArray(input.evidence) ? input.evidence : []).slice(0, 40).map((e) => ({
    kind: ['impact', 'commercial'].includes(e?.kind) ? e.kind : 'impact',
    claim: String(e?.claim || '').slice(0, 1000), source: String(e?.source || '').slice(0, 1000),
    date: String(e?.date || '').slice(0, 100), geography: String(e?.geography || '').slice(0, 200),
    explanation: String(e?.explanation || '').slice(0, 1500),
  })).filter((e) => e.claim);
  return {
    overall: lo === hi ? lo : null,
    overall_range: [lo, hi],
    overall_mid: (lo + hi) / 2,
    provisional: lo !== hi,
    impact, commercial, confidence,
    summary: String(input.summary || '').slice(0, 1500),
    key_works: (Array.isArray(input.key_works) ? input.key_works : []).slice(0, 20).map((w) => String(w).slice(0, 300)),
    influence_note: String(input.influence_note || '').slice(0, 2000),
    evidence,
    reviewer: String(input.reviewer || input.worker || '').slice(0, 100),
    second_review: !!input.second_review,
  };
}

// The display line, e.g. "Overall 89/100 · Impact 95 · Commercial 75 · High confidence".
export const ratingLine = (r) => {
  if (!r) return 'Not rated yet';
  const show = (c) => (c.score !== null ? `${c.score}` : `${c.range[0]}–${c.range[1]}`);
  return `Overall ${r.overall !== null ? r.overall : `${r.overall_range[0]}–${r.overall_range[1]} (provisional)`}/100 · Impact ${show(r.impact)} · Commercial ${show(r.commercial)} · ${r.confidence[0].toUpperCase()}${r.confidence.slice(1)} confidence`;
};

// Save a rating on every method of the playwright (by method id or by the playwright's name).
export async function saveRating({ method_id, playwright, ...input }) {
  let name = playwright ? String(playwright).trim() : '';
  if (method_id) {
    const m = await one('SELECT playwright FROM methods WHERE id=$1', [Number(method_id)]);
    if (!m) throw new Error(`No method #${method_id} in the archive.`);
    name = m.playwright;
  }
  if (!name) throw new Error('Give method_id or playwright.');
  const r = buildRating(input);
  r.rated_at = new Date().toISOString();
  const rows = await many(`UPDATE methods SET rating=$2, rating_overall=$3, rated_at=now(), updated_at=now() WHERE lower(playwright)=lower($1) RETURNING id`, [name, r, r.overall_mid]);
  if (!rows.length) throw new Error(`"${name}" is not in the Method Archive. Use the exact name list_playwrights_to_rate gives.`);
  return { ok: true, playwright: name, methods: rows.map((x) => Number(x.id)), line: ratingLine(r) };
}

// ------------------------------------------------------------------ ranking and filtering
// Rated playwrights ranked by their overall rating (the middle of a provisional range),
// with each one's place: "top 3%" means 3% of rated playwrights are at or above it.
export async function rankings() {
  const rows = await many(`SELECT lower(playwright) AS k, max(rating_overall)::float AS s FROM methods WHERE rating_overall IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`);
  const n = rows.length; const out = new Map();
  rows.forEach((r, i) => {
    // Ties share the better place.
    const rank = rows.findIndex((x) => x.s === r.s) + 1;
    out.set(r.k, { rank, of: n, top_percent: Math.max(1, Math.ceil((rank / n) * 100)) });
  });
  return out;
}

// The filter: { topPercent, minScore }; empty means every playwright.
export const DEFAULT_FILTER = { topPercent: null, minScore: null };
export const filterActive = (f) => !!(f && (Number(f.topPercent) > 0 || Number(f.minScore) > 0));
export function passes(f, rating, place) {
  if (!filterActive(f)) return true;
  if (!rating || !place) return false; // a filter by rating leaves out the unrated
  if (Number(f.topPercent) > 0 && place.top_percent > Number(f.topPercent)) return false;
  if (Number(f.minScore) > 0 && rating.overall_mid < Number(f.minScore)) return false;
  return true;
}
export const cleanFilter = (f = {}) => ({
  topPercent: Number(f.topPercent) > 0 ? clamp(Math.round(Number(f.topPercent)), 1, 100) : null,
  minScore: Number(f.minScore) > 0 ? clamp(Math.round(Number(f.minScore)), 1, 100) : null,
});

export async function getSetting(key, fallback) {
  const r = await one('SELECT value FROM app_settings WHERE key=$1', [key]).catch(() => null);
  return r ? r.value : fallback;
}
export const setSetting = (key, value) => q(`INSERT INTO app_settings (key, value) VALUES ($1,$2)
  ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, JSON.stringify(value)]);
export const methodFilter = async () => cleanFilter(await getSetting('methodFilter', DEFAULT_FILTER));
