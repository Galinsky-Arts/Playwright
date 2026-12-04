// Quick live check of every configured provider. Run: node scripts/smoke.js
// Uses tiny requests so it costs almost nothing.
import { config } from '../src/config.js';
import * as llm from '../src/providers/anthropic.js';
import * as voices from '../src/providers/voices.js';
import * as scape from '../src/providers/soundscape.js';
import { searchGutenberg, fetchText } from '../src/sources.js';

const results = [];
async function check(name, fn) {
  const t = Date.now();
  try { const info = await fn(); results.push(`OK   ${name} (${Date.now() - t} ms) ${info || ''}`); }
  catch (e) { results.push(`FAIL ${name}: ${e.message.slice(0, 400)}`); }
}

// Free voice providers: one short line each with its first English voice (about 13 characters of allowance).
// Run only these with: node scripts/smoke.js --free
{
  const FV = await import('../src/providers/freevoices.js');
  for (const p of Object.keys(FV.FREE_VOICE_PROVIDERS).filter(FV.hasKey)) {
    await check(`free voice: ${p}`, async () => {
      const vs = await FV.voices(p);
      if (!vs.length) throw new Error('no English voices listed');
      const r = await FV.speak(p, vs[0].id, { text: 'Good evening.', params: {} });
      return `${vs.length} voices; "${vs[0].name}" spoke ${r.buffer.length} bytes`;
    });
  }
  if (process.argv.includes('--free')) { console.log(results.join('\n')); process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0); }
}
await check('wikisource search', async () => { const r = await (await import('../src/sources.js')).searchWikisource('The Group Warren'); return r.slice(0, 3).map((x) => x.title).join(' | '); });
await check('gutenberg mirrors: download #29224', async () => { const t = await fetchText({ origin: 'gutenberg', id: 29224 }); return `${t.length} chars; has "N----": ${t.includes('N----')}`; });
await check('internet archive search', async () => { const r = await (await import('../src/sources.js')).searchArchive('The Group Mercy Otis Warren'); return `${r.length} results: ${r.slice(0, 2).map((x) => x.title).join(' | ')}`; });
await check('wikisource fetch "The Group (Warren)"', async () => { const t = await fetchText({ origin: 'wikisource', title: 'The Group (Warren)', url: 'https://en.wikisource.org/wiki/The_Group_(Warren)' }); return `${t.length} chars; sample: ${t.slice(200, 320).replace(/\s+/g, ' ')}`; });
await check('gutenberg search + fetch "The Group"', async () => {
  const c = (await searchGutenberg('The Group Warren'))[0];
  const t = await fetchText(c);
  return `#${c.id} ${c.title} ${t.length} chars; has "N----": ${t.includes('N----')}`;
});
if (config.anthropicKey) {
  await check(`anthropic structured (${config.llmModel})`, async () => JSON.stringify(await llm.structured({ system: 'Test.', prompt: 'List two characters from Hamlet with an emotion each.', schema: { type: 'object', properties: { cues: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, emotion: { type: 'string', enum: ['happy', 'sad', 'angry'] } }, required: ['name'] } } }, required: ['cues'] }, maxTokens: 4000, effort: 'low' })));
  await check(`anthropic web research (${config.researchModel})`, async () => { const r = await llm.research({ system: 'Be brief.', prompt: 'In one sentence: who was Mercy Otis Warren?', maxUses: 1 }); return `${r.text.slice(0, 80)}… sources=${r.sources.length}`; });
}
if (config.minimaxKey) {
  let sys;
  await check('minimax list voices', async () => { const l = await voices.listStock('minimax'); sys = l[0]?.id; return `${l.length} voices, first ${sys}`; });
  if (sys) await check('minimax speak (emotion angry)', async () => `${(await voices.speak({ provider: 'minimax', provider_voice_id: sys }, { text: 'Then let them die!', emotion: 'angry' })).buffer.length} bytes`);
  if (process.argv.includes('--design')) await check('minimax voice design', async () => { const d = await voices.design('minimax', { name: 'Smoke test', description: 'An old, gravelly, booming male voice, theatrical.' }); return `${d.providerVoiceId} sample ${d.sample?.length} bytes`; });
}
if (config.falKey) {
  await check('fal sound effect (2 s)', async () => `${(await scape.sfx('fal_elevenlabs_sfx', { prompt: 'a heavy wooden door slams', seconds: 2 })).buffer.length} bytes`);
  await check('fal ElevenLabs voice design', async () => { const d = await voices.design('fal_elevenlabs', { name: 'Smoke', description: 'A booming, theatrical old man with a gravelly voice and an English accent.' }); const s = await voices.speak({ provider: 'fal_elevenlabs', provider_voice_id: d.providerVoiceId }, { text: 'Then let them die!', direction: 'furious' }); return `id ${d.providerVoiceId}; speak with designed voice ${s.buffer.length} bytes`; });
  await check('fal ElevenLabs TTS', async () => `${(await voices.speak({ provider: 'fal_elevenlabs', provider_voice_id: 'Brian' }, { text: 'Good evening.' })).buffer.length} bytes`);
  if (process.argv.includes('--music')) await check('fal music (8 s)', async () => `${(await scape.music('fal_elevenlabs_music', { prompt: 'fife and drum march, 1770s', seconds: 8 })).buffer.length} bytes`);
}
console.log(`\n==== SMOKE RESULTS ====\n${results.join('\n')}\n=======================`);
process.exit(0);
