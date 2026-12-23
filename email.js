import { setTimeout as sleep } from 'node:timers/promises';
import { db, getSettings, markDataChanged } from './db.js';
import { fillEmail, SAMPLE_RUNNER } from './public/js/email-template.js';

const apiKey = process.env.RESEND_API_KEY || '';
const from = process.env.EMAIL_FROM || '';
// Tests point this at a fake Resend. Never honored in production.
const apiBase = (process.env.NODE_ENV !== 'production' && process.env.RESEND_API_BASE) || 'https://api.resend.com';
const RETRY_DELAYS_MS = [1000, 5000];

export const emailReady = Boolean(apiKey && from);

async function send({ to, replyTo, subject, text }, idempotencyKey) {
  const res = await fetch(`${apiBase}/emails`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey })
    },
    body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, text }),
    signal: AbortSignal.timeout(15_000)
  });
  if (res.ok) return;
  const data = await res.json().catch(() => ({}));
  const err = new Error(data.message || `Resend answered ${res.status}`);
  // 409 means an earlier try with the same key is still going through.
  err.permanent = res.status < 500 && ![409, 429].includes(res.status);
  throw err;
}

/** Emails a runner who just registered. Never throws: a failed email must not affect the registration. */
export async function sendConfirmation(runner) {
  try {
    const settings = getSettings();
    if (settings.email_enabled !== 'on') return;
    if (!emailReady) throw new Error('RESEND_API_KEY and EMAIL_FROM are not set');
    const message = {
      to: runner.email,
      replyTo: settings.email_reply_to,
      ...fillEmail({ subject: settings.email_subject, body: settings.email_body }, runner, settings)
    };
    for (let attempt = 0; ; attempt++) {
      try {
        // The key stops a retry from sending twice if the first try got through but its answer didn't.
        await send(message, `confirmation-${runner.code}`);
        break;
      } catch (err) {
        if (err.permanent || attempt === RETRY_DELAYS_MS.length) throw err;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    db.prepare('UPDATE registrations SET confirmation_sent_at = ? WHERE id = ?').run(new Date().toISOString(), runner.id);
    markDataChanged();
  } catch (err) {
    console.error(`Confirmation email for ${runner.code} not sent: ${err.message}`);
  }
}

/** Sends the organizer a sample of a draft, which may not be saved yet. */
export function sendTest({ email_subject, email_body, email_reply_to }) {
  const { subject, text } = fillEmail({ subject: email_subject, body: email_body }, SAMPLE_RUNNER, getSettings());
  return send({ to: email_reply_to, replyTo: email_reply_to, subject: `[Test] ${subject}`, text });
}
