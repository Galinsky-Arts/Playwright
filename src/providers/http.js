export async function fetchJson(url, opts = {}, label = url) {
  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    const e = new Error(`${label} ${res.status}: ${text.slice(0, 600)}`);
    if ([400, 401, 402, 403, 404, 422].includes(res.status)) e.permanent = true;
    throw e;
  }
  try { return JSON.parse(text); } catch { throw new Error(`${label}: bad JSON: ${text.slice(0, 300)}`); }
}

export async function fetchBuffer(url, opts = {}, label = url) {
  const res = await fetch(url, opts);
  if (!res.ok) {
    const e = new Error(`${label} ${res.status}: ${(await res.text()).slice(0, 600)}`);
    if ([400, 401, 402, 403, 404, 422].includes(res.status)) e.permanent = true;
    throw e;
  }
  return Buffer.from(await res.arrayBuffer());
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
