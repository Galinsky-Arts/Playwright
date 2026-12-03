// A small Kokoro text-to-speech server (Apache-2.0 model, runs on CPU), meant for a free
// Hugging Face Space (Docker, CPU basic: 2 vCPU, 16 GB). Playwright calls it as the
// "kokoro" free voice provider: no allowance, so it is the backstop that never runs out.
//   GET  /voices            -> [{ id, name, gender, language, grade }]
//   POST /tts {text, voice, speed} -> audio/wav
// Every request needs "Authorization: Bearer $KOKORO_TOKEN" when KOKORO_TOKEN is set.
import http from 'node:http';
import { KokoroTTS } from 'kokoro-js';

const PORT = Number(process.env.PORT || 7860);
const TOKEN = process.env.KOKORO_TOKEN || '';
const MAX_CHARS = 2000;

const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: process.env.KOKORO_DTYPE || 'q8', device: 'cpu' });
const voices = Object.entries(tts.voices).map(([id, v]) => ({ id, name: v.name, gender: String(v.gender || '').toLowerCase(), language: v.language, grade: v.overallGrade }));

// One synthesis at a time: the model uses every core it is given.
let chain = Promise.resolve();
const serial = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };

// Kokoro reads about 500 phoneme tokens at once, so long text is spoken sentence by sentence.
function pieces(text, max = 350) {
  const out = []; let cur = '';
  for (const s of text.match(/[^.!?;:]+[.!?;:]+["')\]]*\s*|[^.!?;:]+$/g) || [text]) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ''; }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function speak({ text, voice, speed }) {
  const parts = [];
  let rate = 24000;
  for (const p of pieces(text)) {
    const a = await tts.generate(p, { voice, speed: Math.min(2, Math.max(0.5, Number(speed) || 1)) });
    rate = a.sampling_rate; parts.push(a.audio);
  }
  const gap = new Float32Array(Math.round(rate * 0.12));
  const total = parts.reduce((n, p) => n + p.length, 0) + gap.length * Math.max(0, parts.length - 1);
  const pcm = new Float32Array(total);
  let o = 0;
  for (const [i, p] of parts.entries()) { if (i) o += gap.length; pcm.set(p, o); o += p.length; }
  return wav(pcm, rate);
}

function wav(f32, rate) {
  const b = Buffer.alloc(44 + f32.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + f32.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(f32.length * 2, 40);
  for (let i = 0; i < f32.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, f32[i])) * 32767), 44 + i * 2);
  return b;
}

const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };

http.createServer(async (req, res) => {
  try {
    if (req.url === '/' || req.url === '/health') return send(res, 200, { ok: true, voices: voices.length });
    if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && req.url === '/voices') return send(res, 200, voices);
    if (req.method === 'POST' && req.url === '/tts') {
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 100_000) return send(res, 413, { error: 'too large' }); }
      const { text, voice, speed } = JSON.parse(raw || '{}');
      if (!text || typeof text !== 'string') return send(res, 400, { error: 'text is required' });
      if (text.length > MAX_CHARS) return send(res, 400, { error: `text is longer than ${MAX_CHARS} characters` });
      if (!voices.some((v) => v.id === voice)) return send(res, 400, { error: `unknown voice ${voice}` });
      return send(res, 200, await serial(() => speak({ text, voice, speed })), 'audio/wav');
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: String(e.message || e).slice(0, 300) }); }
}).listen(PORT, () => console.log(`Kokoro server on ${PORT} with ${voices.length} voices`));
