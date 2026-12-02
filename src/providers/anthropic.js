import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { record, guard, PRICES } from '../costs.js';

let client;
const api = () => {
  if (!config.anthropicKey) throw Object.assign(new Error('ANTHROPIC_API_KEY is not set'), { permanent: true });
  return (client ||= new Anthropic({ apiKey: config.anthropicKey, maxRetries: 4 }));
};

// Structured outputs need additionalProperties:false on every object.
function strictify(s) {
  if (Array.isArray(s)) return s.map(strictify);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'].includes(k)) continue;
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strictify(pv)])) : strictify(v);
  }
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

// Common request settings: server-side fallback if a request is declined.
// Haiku has no server-side fallback, so it is sent without one.
const common = (model) => (String(model).startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });

async function charge(msg, model, operation) {
  const u = msg.usage || {};
  const p = PRICES.anthropic[model] || PRICES.anthropic['claude-opus-5-5'];
  const searches = u.server_tool_use?.web_search_requests || 0;
  const usd = ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out + (u.cache_read_input_tokens || 0) * p.cacheRead + (u.cache_creation_input_tokens || 0) * p.cacheWrite) / 1e6
    + searches * PRICES.anthropic.webSearch;
  await record({ provider: 'anthropic', operation, units: (u.input_tokens || 0) + (u.output_tokens || 0), unit: 'tokens', usd, estimated: false,
    detail: { model, input: u.input_tokens, output: u.output_tokens, searches } });
}

function check(msg) {
  if (msg.stop_reason === 'refusal') {
    const e = new Error(`The model declined this request${msg.stop_details?.explanation ? `: ${msg.stop_details.explanation}` : ''}`);
    e.permanent = true; throw e;
  }
  if (msg.stop_reason === 'max_tokens') throw new Error('The model ran out of room for its answer (max_tokens); try a smaller section of text.');
}

// JSON that matches `schema`, guaranteed by structured outputs.
export async function structured({ system, prompt, schema, model = config.llmModel, maxTokens = 64000, effort = 'medium', operation = 'writing' }) {
  await guard(0.05);
  const msg = await api().beta.messages.stream({
    ...common(model), model, max_tokens: maxTokens, system,
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort, format: { type: 'json_schema', schema: strictify(schema) } },
  }).finalMessage();
  await charge(msg, model, operation);
  check(msg);
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); } catch { throw new Error(`model returned invalid JSON: ${text.slice(0, 200)}`); }
}

// Free-form research with Anthropic's server-side web search. Returns prose plus sources.
export async function research({ system, prompt, model = config.researchModel, maxUses = 8, effort = 'medium' }) {
  const messages = [{ role: 'user', content: prompt }];
  const blocks = [];
  for (let turn = 0; turn < 5; turn++) {
    await guard(0.2);
    const msg = await api().beta.messages.stream({
      ...common(model), model, max_tokens: 32000, system, messages,
      output_config: { effort },
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: maxUses }],
    }).finalMessage();
    await charge(msg, model, 'research');
    check(msg);
    blocks.push(...msg.content);
    if (msg.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: msg.content }); // let a long search continue
  }
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const sources = [];
  for (const b of blocks) {
    if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r.url) sources.push({ title: r.title, url: r.url });
    if (b.type === 'text') for (const c of b.citations || []) if (c.url) sources.push({ title: c.title, url: c.url });
  }
  return { text, sources: [...new Map(sources.map((x) => [x.url, x])).values()] };
}

// Transcribe a scanned PDF (pages that hold images, not text) word for word. The PDF
// goes to the model as a document; it writes each page's text after a "[[page N]]"
// marker, numbering from firstPage, and marks redactions as [REDACTED].
export async function transcribePdf({ pdf, firstPage = 1, model = process.env.OCR_MODEL || config.llmModel, operation = 'document_transcription' }) {
  await guard(0.2);
  const msg = await api().beta.messages.stream({
    ...common(model), model, max_tokens: 64000,
    system: 'You transcribe scanned government and court documents exactly, for a fact-checked documentary. Never summarise, correct, paraphrase or guess.',
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } },
      { type: 'text', text: `Transcribe every page of this document verbatim, in order. Start each page with a line "[[page N]]", numbering the first page ${firstPage}. Keep the original wording, spelling and line order; write blacked-out or redacted text as [REDACTED]; write illegible words as [illegible]. Skip nothing. Output only the transcription.` },
    ] }],
    output_config: { effort: 'low' },
  }).finalMessage();
  await charge(msg, model, operation);
  check(msg);
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}
