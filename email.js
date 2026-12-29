import { setTimeout as sleep } from 'node:timers/promises';
import { db, getSettings, markDataChanged, registeredCount } from './db.js';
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

async function sendWithRetry(message, idempotencyKey) {
  for (let attempt = 0; ; attempt++) {
    try {
      // The key stops a retry from sending twice if the first try got through but its answer didn't.
      await send(message, idempotencyKey);
      return;
    } catch (err) {
      if (err.permanent || attempt === RETRY_DELAYS_MS.length) throw err;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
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
    await sendWithRetry(message, `confirmation-${runner.code}`);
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

/** Sends an alert to the organizer if that alert is turned on. Never throws. */
async function sendAlert({ settingKey, idempotencyKey, label, replyTo, subject, text }) {
  try {
    const settings = getSettings();
    if (settings[settingKey] !== 'on') return;
    const to = settings.alert_email || settings.email_reply_to;
    if (!to) return;
    if (!emailReady) throw new Error('RESEND_API_KEY and EMAIL_FROM are not set');
    await sendWithRetry({ to, replyTo, subject, text }, idempotencyKey);
  } catch (err) {
    console.error(`Organizer alert (${label}) not sent: ${err.message}`);
  }
}

/** Emails the organizer when a runner completes registration and payment. */
export function sendRegistrationAlert(runner) {
  const settings = getSettings();
  const filled = registeredCount(runner.year);
  const text = [
    `New registration for the ${runner.year} Twin Cities Taco Bell 50k!`,
    '',
    `Name: ${runner.first_name} ${runner.last_name}`,
    `Email: ${runner.email}`,
    `Code: ${runner.code}`,
    `Shirt: ${runner.shirt_size}`,
    ...(runner.bib_name ? [`Bib name: ${runner.bib_name}`] : []),
    ...(runner.amount_paid ? [`Paid: $${(runner.amount_paid / 100).toFixed(2)}`] : []),
    `Spots filled: ${filled} / ${settings.capacity}`,
    '',
    `Reply to this email to message ${runner.first_name} directly.`
  ].join('\n');
  return sendAlert({
    settingKey: 'alert_registration',
    idempotencyKey: `alert-registration-${runner.code}`,
    label: `registration ${runner.code}`,
    replyTo: runner.email,
    subject: `New registration: ${runner.first_name} ${runner.last_name} (${runner.year} Taco Bell 50k)`,
    text
  });
}

/** Emails the organizer when someone joins the waitlist. */
export function sendWaitlistAlert(entry) {
  const waiting = db.prepare(
    `SELECT COUNT(*) AS n FROM waitlist w WHERE year = ?
     AND NOT EXISTS (SELECT 1 FROM registrations r WHERE r.year = w.year AND r.email = w.email AND r.status = 'registered')`
  ).get(entry.year).n;
  const text = [
    `Someone joined the ${entry.year} Twin Cities Taco Bell 50k waitlist.`,
    '',
    `Name: ${entry.first_name} ${entry.last_name}`,
    `Email: ${entry.email}`,
    `Waitlist total: ${waiting}`,
    '',
    `Reply to this email to message ${entry.first_name} directly.`
  ].join('\n');
  return sendAlert({
    settingKey: 'alert_waitlist',
    idempotencyKey: `alert-waitlist-${entry.year}-${entry.id}`,
    label: `waitlist ${entry.email}`,
    replyTo: entry.email,
    subject: `New waitlist sign-up: ${entry.first_name} ${entry.last_name}`,
    text
  });
}

/** Emails the organizer when someone signs up to "get notified". */
export function sendNotifyAlert(entry) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM notify_list').get().n;
  const text = [
    'Someone signed up to be notified about the Twin Cities Taco Bell 50k.',
    '',
    `Name: ${entry.first_name} ${entry.last_name}`,
    `Email: ${entry.email}`,
    `Notify list total: ${total}`,
    '',
    `Reply to this email to message ${entry.first_name} directly.`
  ].join('\n');
  return sendAlert({
    settingKey: 'alert_notify',
    idempotencyKey: `alert-notify-${entry.id}`,
    label: `notify ${entry.email}`,
    replyTo: entry.email,
    subject: `New "get notified" sign-up: ${entry.first_name} ${entry.last_name}`,
    text
  });
}

/** Sends a test alert to the organizer address entered in the form. */
export function sendAlertTest(alertEmail) {
  return send({
    to: alertEmail,
    replyTo: alertEmail,
    subject: '[Test] Organizer alerts are working',
    text: 'This is a test alert from the Twin Cities Taco Bell 50k site.\n\nWhen organizer alerts are turned on, you will get emails like this for new sign-ups.'
  });
}
