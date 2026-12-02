// Free voice pool: text splitting, what each provider is sent, joining audio, the
// allowance ledger and casting across providers. Needs DATABASE_URL (a scratch
// database: it is migrated and its free-tier tables are cleared) and ffmpeg.
// Run: DATABASE_URL=postgres://... node --test test/
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

process.env.FAKE_PROVIDERS = '1'; // only the language-model voice pick is faked
const skipDb = !process.env.DATABASE_URL;

const FV = await import('../src/providers/freevoices.js');

function tone(ext, seconds = 0.3) {
  const f = path.join(os.tmpdir(), `t-${process.pid}-${Math.random()}.${ext}`);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-ar', '16000', f]);
  const b = fs.readFileSync(f); fs.unlinkSync(f); return b;
}

// Two stand-in providers; tests set and clear their keys.
const calls = [];
let failA = null;
function fakeProvider(id, { rank, limit, period = 'month', ext = 'mp3', voices }) {
  FV.FREE_VOICE_PROVIDERS[id] = {
    label: `Test ${id}`, allowance: { limit, period }, rank, verified: true, key: `${id.toUpperCase()}_KEY`, maxChars: 40,
    voices: async () => voices,
    speak: async (voiceId, line) => { calls.push([id, voiceId, line.text]); if (id === 'test_a' && failA) throw failA; return { buffer: tone(ext), ext }; },
  };
}
fakeProvider('test_a', { rank: -2, limit: 10_000, voices: [{ id: 'a1', name: 'Ann', gender: 'female' }, { id: 'a2', name: 'Bob', gender: 'male' }] });
fakeProvider('test_b', { rank: -1, limit: 1_000_000, period: 'once', ext: 'wav', voices: [{ id: 'b1', name: 'Cy', gender: 'male' }, { id: 'b2', name: 'Di', gender: 'female' }] });
process.env.TEST_A_KEY = 'x'; process.env.TEST_B_KEY = 'x';

test('long text is split at sentence ends within the limit, losing no words', () => {
  const text = 'One two three. Four five six seven eight! Nine ten? Eleven twelve thirteen fourteen fifteen sixteen seventeen.';
  const parts = FV.splitForLimit(text, 40);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 40, p);
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), text);
});

test('only ElevenLabs is sent bracket directions; the others get the words alone', () => {
  const line = { text: 'Then let\nthem die!', direction: 'furious', params: { accent_tag: 'Boston, 1770s' } };
  assert.equal(FV.sentText('elevenlabs_free', line), '[furious; Boston, 1770s] Then let them die!');
  for (const p of ['google_chirp3', 'azure', 'deepgram', 'polly_standard', 'hume']) assert.equal(FV.sentText(p, line), 'Then let them die!');
});

test('a long line is spoken in pieces and joined into one MP3, WAV included', async () => {
  calls.length = 0;
  const r = await FV.speak('test_b', 'b1', { text: 'A first sentence here. A second sentence follows it. And a third one ends it.', params: {} });
  assert.equal(r.ext, 'mp3');
  assert.ok(calls.length >= 2, 'spoken in more than one request');
  assert.equal(r.buffer.subarray(0, 3).toString() === 'ID3' || (r.buffer[0] === 0xff && (r.buffer[1] & 0xe0) === 0xe0), true);
});

test('quota and credit errors are recognised; bad requests are not', () => {
  assert.ok(FV.isQuotaError(new Error('Cartesia TTS 402: {"error":"out of credits"}')));
  assert.ok(FV.isQuotaError(new Error('Google TTS 429: Quota exceeded for quota metric')));
  assert.ok(!FV.isQuotaError(new Error('Murf TTS 400: invalid voiceId')));
});

let tier, db;
before(async () => {
  if (skipDb) return;
  db = await import('../src/db.js');
  await (await import('../src/migrate.js')).migrate();
  await db.q(`DELETE FROM costs WHERE provider LIKE 'test_%'`);
  await db.q(`DELETE FROM free_tier_state WHERE provider LIKE 'test_%'`);
  tier = await import('../src/freetier.js');
});

test('the ledger counts characters against the allowance, with a 10% margin', { skip: skipDb }, async () => {
  assert.equal(await tier.remaining('test_a'), 9_000);
  await tier.recordUse('test_a', 2_500);
  assert.equal(await tier.used('test_a'), 2_500);
  assert.equal(await tier.remaining('test_a'), 6_500);
  // Last month's use does not count against a monthly allowance; a one-time credit counts it.
  await db.q(`INSERT INTO costs (provider, operation, units, unit, usd, created_at) VALUES ('test_a','speech',4000,'characters',0, now() - interval '40 days'), ('test_b','speech',4000,'characters',0, now() - interval '40 days')`);
  assert.equal(await tier.used('test_a'), 2_500);
  assert.equal(await tier.used('test_b'), 4_000);
});

test('casting picks the best-ranked provider whose allowance covers the whole part', { skip: skipDb }, async () => {
  const planned = {}; const usedVoices = new Set();
  const small = await tier.castFree({ name: 'Hazelrod', prof: { gender: 'male' }, brief: 'An old man', need: 1_000, planned, usedVoices });
  assert.equal(small.provider, 'test_a');
  assert.equal(small.providerVoiceId, 'a2', 'the male voice');
  // 6,500 left on test_a minus 1,250 promised: a 6,000-character part (7,500 with headroom) goes to test_b.
  const big = await tier.castFree({ name: 'Narrator', prof: { gender: 'male' }, brief: 'Announcer', need: 6_000, planned, usedVoices });
  assert.equal(big.provider, 'test_b');
  // No two characters share a voice.
  const third = await tier.castFree({ name: 'Rapatio', prof: { gender: 'male' }, brief: 'A schemer', need: 500, planned, usedVoices });
  assert.notEqual(`${third.provider}:${third.providerVoiceId}`, 'test_a:a2');
});

test('a provider that reports its allowance used up is skipped until it renews', { skip: skipDb }, async () => {
  failA = new Error('Test TTS 402: quota exceeded');
  const r = await tier.castFree({ name: 'Simple', prof: { gender: 'female' }, brief: 'x', need: 100, planned: {}, usedVoices: new Set() });
  failA = null;
  assert.equal(r.provider, 'test_b');
  assert.equal(await tier.remaining('test_a'), 0);
  const until = (await db.one(`SELECT until FROM free_tier_state WHERE provider='test_a'`)).until;
  assert.equal(until.getUTCDate(), 1, 'renews on the first of next month');
  await db.q(`DELETE FROM free_tier_state WHERE provider='test_a'`);
});

test('with no free allowance left anywhere, casting stops with a clear message', { skip: skipDb }, async () => {
  await assert.rejects(tier.castFree({ name: 'Everyone', prof: {}, brief: 'x', need: 5_000_000, planned: {}, usedVoices: new Set() }), /No free voice provider has/);
});

test('daily allowances count only today; a used-up daily allowance renews tomorrow', { skip: skipDb }, async () => {
  FV.FREE_VOICE_PROVIDERS.test_day = { ...FV.FREE_VOICE_PROVIDERS.test_a, label: 'Test day', allowance: { limit: 1_000, period: 'day' }, key: 'TEST_DAY_KEY' };
  process.env.TEST_DAY_KEY = 'x';
  await db.q(`DELETE FROM costs WHERE provider='test_day'`);
  await db.q(`INSERT INTO costs (provider, operation, units, unit, usd, created_at) VALUES ('test_day','speech',700,'characters',0, now() - interval '2 days')`);
  await tier.recordUse('test_day', 300);
  assert.equal(await tier.used('test_day'), 300);
  await tier.markExhausted('test_day', '429 RESOURCE_EXHAUSTED');
  const until = (await db.one(`SELECT until FROM free_tier_state WHERE provider='test_day'`)).until;
  const hours = (until - Date.now()) / 3.6e6;
  assert.ok(hours > 0 && hours <= 24, `renews within a day (${hours.toFixed(1)} h)`);
  delete process.env.TEST_DAY_KEY;
});

test('an unlimited provider takes any part, after the limited ones, and shows as unlimited', { skip: skipDb }, async () => {
  FV.FREE_VOICE_PROVIDERS.test_unlimited = { ...FV.FREE_VOICE_PROVIDERS.test_b, label: 'Test unlimited', allowance: { limit: Infinity, period: 'month' }, rank: 99, key: 'TEST_UNL_KEY' };
  process.env.TEST_UNL_KEY = 'x';
  const r = await tier.castFree({ name: 'Long narrator', prof: {}, brief: 'x', need: 50_000_000, planned: {}, usedVoices: new Set() });
  assert.equal(r.provider, 'test_unlimited');
  const s = (await tier.status()).find((x) => x.provider === 'test_unlimited');
  assert.equal(s.limit, null); assert.equal(s.remaining, null);
  assert.equal(JSON.parse(JSON.stringify(s)).limit, null);
  delete process.env.TEST_UNL_KEY;
});

test('the Kokoro provider speaks through a running Kokoro server', { skip: !process.env.KOKORO_TEST_URL }, async () => {
  process.env.KOKORO_URL = process.env.KOKORO_TEST_URL;
  const vs = await FV.voices('kokoro');
  assert.ok(vs.some((v) => v.id === 'bm_george' && v.gender === 'male' && v.accent === 'British'));
  const r = await FV.speak('kokoro', 'bm_george', { text: 'Good evening. The play begins.', params: {} });
  assert.equal(r.ext, 'mp3');
  assert.ok(r.buffer.length > 5_000);
  delete process.env.KOKORO_URL;
});

test('close the database', { skip: skipDb }, async () => { await db.pool.end(); });
