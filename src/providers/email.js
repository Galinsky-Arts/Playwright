import nodemailer from 'nodemailer';
import fs from 'node:fs';
import { config } from '../config.js';
import { fetchJson } from './http.js';

// attachments: [{ filename, path }] — skipped automatically when too large.
const MAX_ATTACH = 28 * 1024 * 1024; // keeps base64-encoded mail under ~40 MB (Resend's cap)

export async function sendMail({ to, subject, html, text, attachments = [] }) {
  const total = attachments.reduce((n, a) => n + fs.statSync(a.path).size, 0);
  const attach = total <= MAX_ATTACH ? attachments : [];
  const skipped = attachments.length && !attach.length;
  if (config.resendKey) {
    await fetchJson('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.mailFrom, to: [to], subject, html, text,
        attachments: attach.map((a) => ({ filename: a.filename, content: fs.readFileSync(a.path).toString('base64') })) }),
    }, 'Resend');
  } else if (config.smtpUrl) {
    await nodemailer.createTransport(config.smtpUrl).sendMail({ from: config.mailFrom, to, subject, html, text, attachments: attach });
  } else {
    throw Object.assign(new Error('No email service configured (set RESEND_API_KEY or SMTP_URL)'), { permanent: true });
  }
  return { attached: !!attach.length, skipped };
}
