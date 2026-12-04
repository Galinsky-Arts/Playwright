import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAge, pitchFits, accentGroup, score } from '../src/providers/elevenlibrary.js';

test('reads a character\'s age from the profile or brief', () => {
  assert.equal(parseAge(null, 'An African American woman of about 70, grandmother'), 70);
  assert.equal(parseAge('46'), 46);
  assert.equal(parseAge(undefined, 'A 43-year-old Southern woman'), 43);
  assert.equal(parseAge('mature'), null);
});

test('pitch catches a man\'s voice for a woman, not a low older woman', () => {
  assert.equal(pitchFits(109, 'female'), false); // the voice cast for Mercy Otis Warren
  assert.equal(pitchFits(126, 'female'), true); // Empress, a smoky older woman
  assert.equal(pitchFits(78, 'male'), true);
  assert.equal(pitchFits(267, 'male'), false);
});

test('accent groups: Black Southern, white Southern, British', () => {
  assert.equal(accentGroup('African American woman, Black Southern community').key, 'black');
  assert.equal(accentGroup('white Southern man, Alabama police').key, 'southern');
  assert.equal(accentGroup('Received Pronunciation, London').key, 'british');
  assert.equal(accentGroup('a man from Boston, Massachusetts').key, 'newengland');
});

test('softening words count only when they describe the accent', () => {
  const g = accentGroup('Black Southern woman');
  const river = { voice_id: 'x1', name: 'River', description: 'An authentic Georgia Southern drawl, smooth timbre with subtle charm.' };
  const blaire = { voice_id: 'x2', name: 'Blaire', description: 'Warm voice with a subtle US African-American Southern accent.' };
  assert.ok(score(river, g).s >= 3);
  assert.ok(score(blaire, g).s < 0);
});
