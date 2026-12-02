// The Moral Bank: "moral of the story" texts kept for drawing on when, and only when,
// one fits a work that is underway. Most works fit none, and then none is used.
// Today the writing step (src/methods.js writeWork) consults the bank; the texts are
// plain and kept apart from any one medium so other productions can draw on them too.
import { many } from './db.js';
import * as gen from './providers/gen.js';

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    moral_id: { type: 'integer', description: 'The id of the one moral that genuinely fits, or 0 if none does' },
    why: { type: 'string', description: 'One or two sentences: what in the work makes this moral fit (or why none does)' },
  },
  required: ['moral_id', 'why'],
};

// Returns { moral: {id, title, body}, why } when one fits, or { moral: null, why }.
export async function pickMoral({ request, research = '' }) {
  const morals = await many('SELECT id, title, body FROM morals ORDER BY id');
  if (!morals.length) return { moral: null, why: 'The Moral Bank is empty.' };
  const r = await gen.structured({
    system: 'You keep a bank of "moral of the story" texts for a writer. Given a work that is underway, you decide whether ONE of them genuinely fits its subject, situation and arc, so that the story could embody it without being bent out of shape. Be strict: a moral that only loosely or partly matches does not fit. Most works fit none; then answer 0.',
    prompt: `The work underway:\n${request}\n${research ? `\n${research}\n` : ''}\nThe Moral Bank:\n${morals.map((m) => `[${m.id}]${m.title ? ` ${m.title}:` : ''} ${m.body}`).join('\n\n')}\n\nWhich moral fits this work, if any?`,
    schema: PICK_SCHEMA, maxTokens: 4000, operation: 'moral_pick',
    fake: () => ({ moral_id: 0, why: 'Test: none fits.' }),
  });
  const moral = morals.find((m) => Number(m.id) === r.moral_id) || null;
  return { moral, why: r.why };
}

// The instruction added to the writing brief when a moral is chosen.
export const moralInstruction = (m) => `The moral of this story (from the Moral Bank): "${m.body}"\nLet the whole work embody this moral through what its characters do and suffer and how the story resolves. Do not have anyone state it as a lecture.`;
