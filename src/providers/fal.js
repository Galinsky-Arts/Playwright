import { config } from '../config.js';
import { fetchJson, sleep } from './http.js';

// Runs a fal.ai model through the queue and returns its output JSON.
export async function runFal(model, input, { timeoutMs = 15 * 60 * 1000 } = {}) {
  if (!config.falKey) throw Object.assign(new Error('FAL_KEY is not set'), { permanent: true });
  const headers = { Authorization: `Key ${config.falKey}`, 'Content-Type': 'application/json' };
  const sub = await fetchJson(`https://queue.fal.run/${model}`, { method: 'POST', headers, body: JSON.stringify(input) }, `fal ${model}`);
  const t0 = Date.now();
  for (;;) {
    await sleep(2000);
    const st = await fetchJson(sub.status_url, { headers }, `fal status ${model}`);
    if (st.status === 'COMPLETED') break;
    if (Date.now() - t0 > timeoutMs) throw new Error(`fal ${model} timed out`);
  }
  const out = await fetchJson(sub.response_url, { headers }, `fal result ${model}`);
  if (out.detail && !out.audio) throw new Error(`fal ${model}: ${JSON.stringify(out.detail).slice(0, 500)}`);
  return out;
}

export const audioUrl = (out) => out?.audio?.url || out?.audio_file?.url || out?.output?.url || (Array.isArray(out?.audios) && out.audios[0]?.url);
