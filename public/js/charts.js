// Small SVG charts for the Monitor page: a timeline (Gantt), horizontal stacked bars,
// columns and a step line. No outside libraries. Every mark has a hover tooltip
// (data-tip), every chart a legend where it has more than one series, and a table view.
//
// Colours follow the job each kind of time does, the same on every chart:
//   Playwright working = blue, ChatGPT working = orange, waiting for you = aqua,
//   waiting in the ChatGPT queue (nothing working) = grey; failures = status red, with a label.
// (Dark-mode steps of the reference palette, validated against the app's panel #1f1916:
// all pairs pass the colour-blind and normal-vision checks and 3:1 contrast.)
import { esc } from './lib.js';

export const KIND = {
  playwright: { label: 'Playwright working', color: '#338ced' },
  chatgpt: { label: 'ChatGPT working', color: '#e76624' },
  you: { label: 'Waiting for you (review, uploads, GPU worker)', color: '#00a888' },
  queue: { label: 'Waiting for ChatGPT to pick it up', color: '#6e645d' },
};
const FAIL = '#dc3c3d';
const AXIS = '#a8998b'; const GRID = '#3b302a'; const TEXT = '#f1e8de';

// ------------------------------------------------------------------ formatting
export const dur = (s) => {
  if (s == null || !isFinite(s)) return '—';
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600); const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
};
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const day = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
const stamp = (t) => `${day(t)} ${clock(t)}`;

// Nice time ticks for a span in ms.
function timeTicks(a, b, approx = 6) {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080].map((m) => m * 60000);
  const step = steps.find((s) => (b - a) / s <= approx) || steps[steps.length - 1];
  const first = Math.ceil(a / step) * step;
  const out = [];
  for (let t = first; t <= b; t += step) out.push(t);
  const multiDay = new Date(a).toDateString() !== new Date(b).toDateString();
  return out.map((t) => ({ t, label: step >= 86400000 || (multiDay && new Date(t).getHours() === 0 && new Date(t).getMinutes() === 0) ? day(t) : clock(t) }));
}
function niceMax(v, whole = false) {
  if (!(v > 0)) return whole ? 4 : 1;
  const p = 10 ** Math.floor(Math.log10(v)); const n = v / p;
  const m = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
  return whole ? Math.max(4, Math.ceil(m)) : m;
}
// Gridline values: round steps (a fifth or a quarter of a round maximum).
function gridSteps(max, whole = false) {
  const p = 10 ** Math.floor(Math.log10(max)); const n = Math.round(max / p);
  let div = n === 2 || n === 4 ? 4 : 5;
  if (whole) while (div > 1 && max % div) div--;
  return Array.from({ length: div + 1 }, (_, i) => (max / div) * i);
}
// Duration axis: round minute/hour/second steps.
function durSteps(max) {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
  const step = steps.find((s) => max / s <= 5) || 86400;
  const top = Math.ceil(max / step) * step || step;
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

// A rectangle with 4px rounded ends only where the data ends (right side for bars from 0).
const rect = (x, y, w, h, fill, tip, extra = '') => (w <= 0 ? '' :
  `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(w, 1.5).toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(4, w / 2, h / 2).toFixed(1)}" fill="${fill}" data-tip="${esc(tip)}" ${extra}/>`);

const legend = (kinds) => `<div class="chart-legend">${kinds.map((k) => `<span><i style="background:${KIND[k].color}"></i>${esc(KIND[k].label)}</span>`).join('')}</div>`;
const table = (head, rows) => `<details class="chart-table"><summary>Show as table</summary><table class="small"><tr class="muted">${head.map((h) => `<td>${esc(h)}</td>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table></details>`;

// ------------------------------------------------------------------ timeline (Gantt)
// rows: [{ key, label }]; segs: [{ row, kind, start, end, tip }]; marks: [{ row, at, tip }] (failures);
// idle: [{ start, end }] drawn on its own bottom row.
export function timeline({ rows, segs, marks = [], idle = null, start, end, width, rowH = 22, kinds = ['playwright', 'chatgpt', 'queue', 'you'], idleLabel = 'Nothing running' }) {
  if (!(end > start)) end = start + 60000;
  const left = 170; const right = 16; const top = 6; const axisH = 24;
  const allRows = idle ? [...rows, { key: '__idle', label: idleLabel }] : rows;
  const h = top + allRows.length * rowH + axisH;
  const x = (t) => left + ((t - start) / (end - start)) * (width - left - right);
  const y = (i) => top + i * rowH;
  const ticks = timeTicks(start, end);
  const idx = new Map(allRows.map((r, i) => [r.key, i]));
  let svg = `<svg class="chart" width="${width}" height="${h}" viewBox="0 0 ${width} ${h}" role="img" aria-label="Timeline">`;
  ticks.forEach((t) => { svg += `<line x1="${x(t.t)}" x2="${x(t.t)}" y1="${top}" y2="${h - axisH}" stroke="${GRID}" stroke-width="1"/><text x="${x(t.t)}" y="${h - 8}" fill="${AXIS}" font-size="11" text-anchor="middle">${esc(t.label)}</text>`; });
  allRows.forEach((r, i) => {
    if (i % 2) svg += `<rect x="${left}" y="${y(i)}" width="${width - left - right}" height="${rowH}" fill="#ffffff" opacity="0.025"/>`;
    svg += `<text x="${left - 8}" y="${y(i) + rowH / 2 + 4}" fill="${r.key === '__idle' ? AXIS : TEXT}" font-size="12" text-anchor="end">${esc(r.label.length > 24 ? `${r.label.slice(0, 23)}…` : r.label)}</text>`;
  });
  for (const s of segs) {
    const i = idx.get(s.row); if (i == null) continue;
    const x0 = x(s.start); const x1 = x(s.end);
    svg += rect(x0 + 1, y(i) + 4, x1 - x0 - 2, rowH - 8, KIND[s.kind].color, s.tip); // 1px each side = 2px gap between neighbours
  }
  if (idle) {
    const i = idx.get('__idle');
    for (const g of idle) svg += rect(x(g.start) + 1, y(i) + 6, x(g.end) - x(g.start) - 2, rowH - 12, '#8c8178', `Nothing running: ${dur((g.end - g.start) / 1000)}<br>${stamp(g.start)} – ${stamp(g.end)}`, 'opacity="0.7"');
  }
  for (const m of marks) {
    const i = idx.get(m.row); if (i == null) continue;
    const cx = x(m.at);
    svg += `<g data-tip="${esc(m.tip)}"><circle cx="${cx}" cy="${y(i) + rowH / 2}" r="6" fill="${FAIL}" stroke="#1f1916" stroke-width="2"/><text x="${cx + 9}" y="${y(i) + rowH / 2 + 4}" fill="${TEXT}" font-size="11">failed</text></g>`;
  }
  svg += '</svg>';
  return legend(kinds) + svg;
}

// ------------------------------------------------------------------ horizontal stacked bars
// rows: [{ label, values: { kind: seconds }, note }] — one bar per row, a segment per kind.
export function stackedBars({ rows, width, kinds = ['playwright', 'chatgpt', 'queue', 'you'], rowH = 24, unit = dur }) {
  const left = 170; const right = 90; const top = 4; const axisH = 22;
  const totals = rows.map((r) => kinds.reduce((n, k) => n + (r.values[k] || 0), 0));
  const ticks = durSteps(Math.max(...totals, 1));
  const max = ticks[ticks.length - 1];
  const w = width - left - right;
  const h = top + rows.length * rowH + axisH;
  const x = (v) => (v / max) * w;
  let svg = `<svg class="chart" width="${width}" height="${h}" viewBox="0 0 ${width} ${h}" role="img" aria-label="Time per step">`;
  const step = ticks[1] || 1;
  // Axis labels exact at the step's own grain, so no two read the same (e.g. 60 s and 75 s).
  const axisLabel = (v) => (unit !== dur ? unit(v) : step < 60 ? (v < 60 ? `${v} s` : `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')} min`)
    : step < 3600 ? (v < 3600 || step % 3600 ? `${v / 60} min` : `${v / 3600} h`) : `${v / 3600} h`);
  for (const v of ticks) {
    const xx = left + x(v);
    svg += `<line x1="${xx}" x2="${xx}" y1="${top}" y2="${h - axisH}" stroke="${GRID}"/><text x="${xx}" y="${h - 7}" fill="${AXIS}" font-size="11" text-anchor="middle">${esc(axisLabel(v))}</text>`;
  }
  rows.forEach((r, i) => {
    const y = top + i * rowH;
    svg += `<text x="${left - 8}" y="${y + rowH / 2 + 4}" fill="${TEXT}" font-size="12" text-anchor="end">${esc(r.label.length > 24 ? `${r.label.slice(0, 23)}…` : r.label)}</text>`;
    let acc = 0;
    for (const k of kinds) {
      const v = r.values[k] || 0; if (!v) continue;
      const tip = `<b>${esc(r.label)}</b><br>${esc(KIND[k].label)}: ${esc(unit(v))} (${Math.round((v / totals[i]) * 100)}%)${r.note ? `<br>${esc(r.note)}` : ''}`;
      svg += rect(left + x(acc) + (acc ? 1 : 0), y + 5, x(v) - (acc ? 2 : 1), rowH - 10, KIND[k].color, tip);
      acc += v;
    }
    svg += `<text x="${left + x(totals[i]) + 6}" y="${y + rowH / 2 + 4}" fill="${AXIS}" font-size="11">${esc(unit(totals[i]))}${r.note ? ` · ${esc(r.note)}` : ''}</text>`;
  });
  svg += '</svg>';
  return legend(kinds.filter((k) => rows.some((r) => r.values[k]))) + svg +
    table(['', ...kinds.map((k) => KIND[k].label), 'Total'], rows.map((r, i) => [r.label, ...kinds.map((k) => unit(r.values[k] || 0)), unit(totals[i])]));
}

// ------------------------------------------------------------------ columns over time
// buckets: [{ t, v, tip }] at a fixed bucket size (ms); a single series.
export function columns({ buckets, bucketMs, start, end, width, color = KIND.chatgpt.color, height = 150, yLabel = '' }) {
  const left = 44; const right = 16; const top = 8; const axisH = 22;
  const max = niceMax(Math.max(...buckets.map((b) => b.v), 1), true);
  const x = (t) => left + ((t - start) / Math.max(end - start, 1)) * (width - left - right);
  const plotH = height - top - axisH;
  const y = (v) => top + plotH - (v / max) * plotH;
  let svg = `<svg class="chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(yLabel)}">`;
  for (const v of gridSteps(max, true)) svg += `<line x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}" stroke="${GRID}"/><text x="${left - 6}" y="${y(v) + 4}" fill="${AXIS}" font-size="11" text-anchor="end">${v}</text>`;
  timeTicks(start, end).forEach((t) => { svg += `<text x="${x(t.t)}" y="${height - 6}" fill="${AXIS}" font-size="11" text-anchor="middle">${esc(t.label)}</text>`; });
  const bw = Math.max(2, x(start + bucketMs) - x(start) - 2);
  for (const b of buckets) {
    if (!b.v) continue;
    const yy = y(b.v);
    // Rounded top only (the data end); the baseline end stays square.
    svg += `<path d="M${(x(b.t) + 1).toFixed(1)},${(top + plotH).toFixed(1)} V${(yy + 3).toFixed(1)} q0,-3 3,-3 h${Math.max(bw - 6, 0).toFixed(1)} q3,0 3,3 V${(top + plotH).toFixed(1)} Z" fill="${color}" data-tip="${esc(b.tip)}"/>`;
  }
  svg += '</svg>';
  return svg + table(['Time', yLabel], buckets.filter((b) => b.v).map((b) => [stamp(b.t), b.v]));
}

// ------------------------------------------------------------------ step line (a count over time)
// points: [{ t, v }] sorted; the value holds until the next point.
export function stepLine({ points, start, end, width, color = '#b4a89e', height = 150, yLabel = '' }) {
  const left = 44; const right = 16; const top = 8; const axisH = 22;
  const max = niceMax(Math.max(...points.map((p) => p.v), 1), true);
  const plotH = height - top - axisH;
  const x = (t) => left + ((t - start) / Math.max(end - start, 1)) * (width - left - right);
  const y = (v) => top + plotH - (v / max) * plotH;
  let svg = `<svg class="chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(yLabel)}">`;
  for (const v of gridSteps(max, true)) svg += `<line x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}" stroke="${GRID}"/><text x="${left - 6}" y="${y(v) + 4}" fill="${AXIS}" font-size="11" text-anchor="end">${v}</text>`;
  timeTicks(start, end).forEach((t) => { svg += `<text x="${x(t.t)}" y="${height - 6}" fill="${AXIS}" font-size="11" text-anchor="middle">${esc(t.label)}</text>`; });
  let d = ''; let prev = null;
  for (const p of points) {
    if (prev == null) d += `M${x(Math.max(p.t, start)).toFixed(1)},${y(p.v).toFixed(1)}`;
    else d += ` H${x(p.t).toFixed(1)} V${y(p.v).toFixed(1)}`;
    prev = p;
  }
  if (prev) d += ` H${x(end).toFixed(1)}`;
  svg += `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`;
  // Hover: invisible columns that report the value at that time (crosshair-style).
  const n = 60;
  for (let i = 0; i < n; i++) {
    const t = start + ((end - start) * (i + 0.5)) / n;
    let v = 0; for (const p of points) { if (p.t <= t) v = p.v; else break; }
    const x0 = left + ((width - left - right) * i) / n;
    svg += `<rect x="${x0}" y="${top}" width="${(width - left - right) / n}" height="${plotH}" fill="transparent" data-tip="${esc(`${stamp(t)}<br>${yLabel}: <b>${v}</b>`)}" class="hover-col"/>`;
  }
  svg += '</svg>';
  return svg + table(['Time', yLabel], points.map((p) => [stamp(p.t), p.v]));
}

// ------------------------------------------------------------------ hover tooltip
let tipEl = null;
export function wireTooltips(root) {
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.className = 'chart-tip'; document.body.appendChild(tipEl); }
  root.addEventListener('mousemove', (e) => {
    const el = e.target.closest('[data-tip]');
    if (!el || !root.contains(el)) { tipEl.style.display = 'none'; return; }
    tipEl.innerHTML = el.getAttribute('data-tip');
    tipEl.style.display = 'block';
    const r = tipEl.getBoundingClientRect();
    tipEl.style.left = `${Math.min(e.clientX + 14, window.innerWidth - r.width - 8)}px`;
    tipEl.style.top = `${Math.max(8, e.clientY - r.height - 12)}px`;
  });
  root.addEventListener('mouseleave', () => { tipEl.style.display = 'none'; });
}
