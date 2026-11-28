import { q, one } from '../db.js';
import { config } from '../config.js';
import { sendMail } from '../providers/email.js';
import { ensureLocal } from '../storage.js';
import { signedPath } from '../auth.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export async function deliver(project, toOverride) {
  const r = await one('SELECT * FROM renders WHERE project_id=$1 ORDER BY id DESC LIMIT 1', [project.id]);
  if (!r) throw new Error('Nothing has been mixed yet.');
  const to = toOverride || project.settings.email || config.defaultEmail;
  if (!to) return { message: 'Finished. No email address set, so nothing was sent; download it from the studio.' };
  if (!config.resendKey && !config.smtpUrl) return { message: 'Finished. Email is not set up yet (needs RESEND_API_KEY or SMTP_URL); download it from the studio.' };
  const base = config.publicUrl;
  const studio = `${base}/#/studio/${project.id}`;
  const download = `${base}${signedPath('render', r.id)}`;
  const file = `${(project.title || 'production').replace(/[^\w\- ]+/g, '').trim() || 'production'}.mp3`;
  const edits = project.plan?.edits || [];
  const flags = [...(project.plan?.flags || []), ...(project.research?.notes_for_user || [])];
  const mins = Math.round((r.duration_ms || 0) / 60000);
  const html = `<div style="font-family:Georgia,serif;max-width:600px">
  <h2 style="margin:0 0 8px">${esc(project.title)}</h2>
  <p>Your ${project.kind === 'audiobook' ? 'audiobook' : 'radio play'} is ready (${mins} min).</p>
  <p><a href="${download}">Download the MP3</a> &nbsp;·&nbsp; <a href="${studio}">Open it in the studio</a> to re-record any line.</p>
  ${edits.length ? `<h3>Edits made to the text (${edits.length})</h3><ul>${edits.slice(0, 40).map((e) => `<li>“${esc(e.original)}” → “${esc(e.replacement)}”${e.reason ? ` <i>(${esc(e.reason)})</i>` : ''}</li>`).join('')}</ul>` : ''}
  ${flags.length ? `<h3>Notes for you</h3><ul>${flags.slice(0, 20).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
  <p style="color:#777;font-size:12px">Download link valid for 30 days. Made with Playwright.</p></div>`;
  const res = await sendMail({ to, subject: `Ready: ${project.title}`, html, attachments: [{ filename: file, path: await ensureLocal(r.path) }] });
  await q('UPDATE renders SET emailed_to=$2 WHERE id=$1', [r.id, to]);
  return { message: `Emailed to ${to}${res.attached ? ' with the MP3 attached' : ' (file too large to attach; download link included)'}` };
}
