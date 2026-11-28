// Places every clip on the timeline. Clips you moved by hand in the studio
// ("locked") keep their position; everything else follows script order.
import { q, many, one } from '../db.js';

const estimate = (c) => {
  if (c.duration_ms) return c.duration_ms;
  if (c.track === 'voice') return Math.max(800, c.text.split(/\s+/).length * 380);
  return (c.params?.seconds || (c.track === 'music' ? 10 : 3)) * 1000;
};

export async function layout(projectId) {
  const project = await one('SELECT settings FROM projects WHERE id=$1', [projectId]);
  const gap = project?.settings?.lineGapMs ?? 350;
  const clips = await many('SELECT * FROM clips WHERE project_id=$1 ORDER BY seq', [projectId]);
  let cursor = 0, prevVoiceEnd = 0, lastScene = null;
  const open = []; // beds / ambience waiting for their scene to end
  const closeOpen = (scene, end) => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (scene === undefined || open[i].scene !== scene) {
        const c = open[i];
        c.params = { ...c.params, target_ms: Math.max(3000, end + 1500 - c.start_ms), loop: true };
        open.splice(i, 1);
      }
    }
  };
  for (const c of clips) {
    const d = estimate(c), p = c.params || {};
    if (lastScene !== null && c.scene !== lastScene) { closeOpen(c.scene, prevVoiceEnd); cursor += 700; }
    lastScene = c.scene;
    if (c.locked && c.start_ms != null) {
      if (c.track === 'voice') { prevVoiceEnd = c.start_ms + d; cursor = Math.max(cursor, prevVoiceEnd + gap); }
      continue;
    }
    if (c.track === 'voice') {
      let start = cursor + (p.pause_before_ms || 0);
      if (p.overlap_prev && prevVoiceEnd) start = Math.max(0, prevVoiceEnd - 350);
      c.start_ms = start;
      prevVoiceEnd = start + d;
      cursor = prevVoiceEnd + (p.pause_after_ms ?? gap);
    } else if (c.track === 'music') {
      // A theme or transition ends any underscore that is still playing.
      if (p.role === 'theme' || p.role === 'transition') closeOpen(undefined, prevVoiceEnd);
      c.start_ms = cursor;
      if (p.role === 'bed') { open.push(c); }
      else if (p.role === 'sting') { c.start_ms = Math.max(0, cursor - gap); cursor = c.start_ms + Math.round(d * 0.7); }
      else if (p.role === 'transition') cursor += Math.max(0, d - 600);
      else cursor += Math.max(0, d - (c.seq === clips[clips.length - 1].seq ? 0 : 1800)); // theme: speech enters as it fades
    } else if (c.track === 'sfx') {
      c.start_ms = cursor;
      if (c.kind === 'ambience') open.push(c);
      else cursor += Math.max(0, d - 250);
    }
  }
  closeOpen(undefined, prevVoiceEnd);
  if (!clips.length) return 0;
  await q(`UPDATE clips AS c SET start_ms = u.start_ms, params = u.params
           FROM (SELECT unnest($1::bigint[]) AS id, unnest($2::int[]) AS start_ms, unnest($3::jsonb[]) AS params) u
           WHERE c.id = u.id`,
    [clips.map((c) => c.id), clips.map((c) => c.start_ms ?? 0), clips.map((c) => JSON.stringify(c.params || {}))]);
  return Math.max(...clips.map((c) => (c.start_ms ?? 0) + estimate(c)));
}
