import { config } from '../config.js';

const API = 'https://api.anthropic.com/v1/messages';

// Streams a Messages API call and returns the final content blocks.
// Streaming keeps long generations (whole scripts) from hitting HTTP timeouts.
async function call(body) {
  if (!config.anthropicKey) throw Object.assign(new Error('ANTHROPIC_API_KEY is not set'), { permanent: true });
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 800)}`);
  const blocks = []; let stop = null; let buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = ev.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      const d = JSON.parse(line.slice(6));
      if (d.type === 'content_block_start') blocks[d.index] = { ...d.content_block, _json: '' };
      else if (d.type === 'content_block_delta') {
        const b = blocks[d.index];
        if (d.delta.type === 'text_delta') b.text = (b.text || '') + d.delta.text;
        else if (d.delta.type === 'input_json_delta') b._json += d.delta.partial_json;
      } else if (d.type === 'content_block_stop') {
        const b = blocks[d.index];
        if (b._json) b.input = JSON.parse(b._json);
        delete b._json;
      } else if (d.type === 'message_delta') stop = d.delta.stop_reason;
      else if (d.type === 'error') throw new Error(`Anthropic stream error: ${JSON.stringify(d.error)}`);
    }
  }
  return { blocks: blocks.filter(Boolean), stop };
}

// Ask for structured output by forcing a single tool call that matches `schema`.
export async function structured({ system, prompt, schema, model = config.llmModel, maxTokens = 32000 }) {
  const { blocks, stop } = await call({
    model, max_tokens: maxTokens, system,
    messages: [{ role: 'user', content: prompt }],
    tools: [{ name: 'submit', description: 'Submit the result.', input_schema: schema }],
    tool_choice: { type: 'tool', name: 'submit' },
  });
  const t = blocks.find((b) => b.type === 'tool_use');
  if (!t) throw new Error(`model returned no structured result (stop: ${stop})`);
  if (stop === 'max_tokens') throw new Error('model output was cut off (max_tokens); the text chunk is too large');
  return t.input;
}

// Free-form research with Anthropic's server-side web search. Returns prose with sources.
export async function research({ system, prompt, model = config.researchModel, maxUses = 8 }) {
  const { blocks } = await call({
    model, max_tokens: 16000, system,
    messages: [{ role: 'user', content: prompt }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
  });
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const sources = [];
  for (const b of blocks) if (b.type === 'web_search_tool_result' && Array.isArray(b.content))
    for (const r of b.content) if (r.url) sources.push({ title: r.title, url: r.url });
  return { text, sources: dedupe(sources) };
}

const dedupe = (a) => [...new Map(a.map((x) => [x.url, x])).values()];
