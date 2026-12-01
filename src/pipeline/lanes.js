// Studio lanes: the rows of the studio, each with its own pan and volume, used by the
// studio's playback and by the final mix alike.
//
// Every speaking character has a lane at its own place left or right of centre, so
// the cast stand apart as individuals (the narrator in the middle). A character who
// stands somewhere else in another scene gets another lane (e.g. "Hateall: far left")
// and those lines are moved onto it. Effects and music each have one lane.
// Stored in projects.settings.lanes: { [laneId]: { name, track, character_id, pan, gain_db } };
// a clip's lane is clips.params.lane (default: its character's first lane).
import { one, many } from '../db.js';

const PAN_SLOTS = [-0.35, 0.35, -0.6, 0.6, -0.15, 0.15, -0.5, 0.5, -0.25, 0.25, -0.7, 0.7];
export const defaultLaneOf = (c) => (c.track === 'voice' ? (c.character_id ? `c${c.character_id}` : 'voice') : c.track);
export const laneOf = (c) => c.params?.lane || defaultLaneOf(c);

// All lanes of a production, with defaults filled in, in display order.
export async function resolveLanes(projectId) {
  const p = await one('SELECT settings FROM projects WHERE id=$1', [projectId]);
  const saved = p?.settings?.lanes || {};
  const rows = await many(`SELECT k.character_id, c.name, min(k.seq) AS first, bool_or(k.kind = 'narration') AS narr
                           FROM clips k LEFT JOIN characters c ON c.id=k.character_id
                           WHERE k.project_id=$1 AND k.track='voice' GROUP BY 1,2 ORDER BY min(k.seq)`, [projectId]);
  const lanes = []; let k = 0;
  for (const r of rows) {
    const id = r.character_id ? `c${r.character_id}` : 'voice';
    const auto = r.narr ? 0 : PAN_SLOTS[k++ % PAN_SLOTS.length];
    lanes.push({ id, track: 'voice', character_id: r.character_id, name: r.name || 'Voice', pan: auto, gain_db: 0, auto_pan: auto, ...saved[id], primary: true });
    // Extra lanes for this character (other positions on the stage).
    for (const [xid, x] of Object.entries(saved)) if (x.track === 'voice' && x.character_id === r.character_id && xid !== id) lanes.push({ id: xid, pan: 0, gain_db: 0, ...x });
  }
  for (const t of ['sfx', 'music']) lanes.push({ id: t, track: t, name: t === 'sfx' ? 'Sound effects' : 'Music', pan: 0, gain_db: 0, ...saved[t], primary: true });
  return lanes;
}
