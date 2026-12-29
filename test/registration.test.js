import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startFakeStripe } from './fake-stripe.js';
import { startFakeResend } from './fake-resend.js';
import { FIRST_SCHEMA } from './first-schema.js';

const PORT = 3987;
const STRIPE_PORT = 3988;
const RESEND_PORT = 3990;
const WEBHOOK_SECRET = 'whsec_fake_for_tests';
const base = `http://localhost:${PORT}/api`;
const dirs = [];
let stripe;
let resend;
let server;
let cookie;
let db;

async function startServer(port, env) {
  const dir = mkdtempSync(join(tmpdir(), 'taco50k-test-'));
  dirs.push(dir);
  const old = new DatabaseSync(join(dir, 'taco50k.db'));
  old.exec(FIRST_SCHEMA);
  old.close();
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', RESEND_API_KEY: '', EMAIL_FROM: '', NODE_ENV: 'test', PORT: port, DATA_DIR: dir, ADMIN_PASSWORD: 'test-only', ...env },
    stdio: ['ignore', 'pipe', 'ignore']
  });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('Server did not start.')));
  });
  return { child, dir };
}

const send = (method, path, body, url = base) =>
  fetch(url + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body && JSON.stringify(body)
  });
const json = async (promise) => (await promise).json();
const settings = (values) => send('PUT', '/admin/settings', values);
const runners = () => json(send('GET', '/admin/registrations'));
const spotsLeft = async () => (await json(send('GET', '/public'))).spotsLeft;

const checks = ['ack_self_guided', 'ack_open_roads', 'ack_no_support', 'ack_responsible', 'ack_no_refunds',
  'pickup_dates', 'pickup_no_same_day', 'pickup_no_special', 'fit_to_run', 'is_adult', 'photo_release', 'waiver_accepted'];
const form = (email, extra = {}) => ({
  first_name: 'Test', last_name: 'Runner', email, email_confirm: email, phone: '651-555-0100',
  street: '1 Main St', city: 'St. Paul', state: 'MN', zip: '55102', category: 'Female', shirt_size: 'M',
  bib_name: 'Testy', finish_estimate: '8:00', heard_about: 'A friend', why_running: 'Tacos',
  emergency_name: 'Friend', emergency_phone: '651-555-0101', waiver_signature: 'Test Runner',
  ...Object.fromEntries(checks.map((name) => [name, true])), ...extra
});
const register = (email, extra) => send('POST', '/register', form(email, extra));
async function checkout(email, extra) {
  const { checkoutUrl } = await json(register(email, extra));
  return stripe.sessions.get(checkoutUrl.split('/').pop());
}

function notify(type, object, { secret = WEBHOOK_SECRET, at = Date.now() } = {}) {
  const body = JSON.stringify({ type, data: { object } });
  const t = Math.floor(at / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return fetch(`${base}/stripe/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${v1}` }, body
  });
}
const completed = (session) => notify('checkout.session.completed', session);

const joinWaitlist = (email) => send('POST', '/waitlist', { first_name: 'Wait', last_name: 'Ing', email });
const waitlist = () => json(send('GET', '/admin/waitlist'));

before(async () => {
  stripe = await startFakeStripe(STRIPE_PORT);
  resend = await startFakeResend(RESEND_PORT);
  const started = await startServer(PORT, {
    STRIPE_SECRET_KEY: 'rk_test_fake', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_API_BASE: `http://localhost:${STRIPE_PORT}`,
    RESEND_API_KEY: 're_fake', EMAIL_FROM: 'Taco Bell 50k <noreply@example.com>', RESEND_API_BASE: `http://localhost:${RESEND_PORT}`
  });
  server = started.child;
  db = new DatabaseSync(join(started.dir, 'taco50k.db'));
  db.exec('PRAGMA busy_timeout = 2000');
  const login = await send('POST', '/admin/login', { password: 'test-only' });
  cookie = login.headers.get('set-cookie').split(';')[0];
});

beforeEach(async () => {
  db.exec('DELETE FROM registrations; DELETE FROM checkouts; DELETE FROM waitlist; DELETE FROM notify_list');
  await settings({ registration_mode: 'open', capacity: '100', fee: '85', race_date: 'May 22, 2099' });
  db.exec("UPDATE settings SET value = 'off' WHERE key IN ('email_enabled', 'alert_registration', 'alert_waitlist', 'alert_notify')");
  db.exec("UPDATE settings SET value = '' WHERE key = 'alert_email'");
  Object.assign(resend, { sent: [], attempts: 0, failWith: [] });
});

after(() => {
  server.kill();
  stripe.close();
  resend.close();
  db.close();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const email = (extra) => send('PUT', '/admin/email', {
  email_enabled: 'on', email_reply_to: 'organizer@example.com',
  email_subject: 'Welcome {first_name}', email_body: 'See you {race_date}. Code {code}, shirt {shirt}.', ...extra
});
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('Timed out waiting.');
}
const confirmed = async () => (await runners())[0]?.confirmation_sent_at;

test('a runner who pays gets one confirmation email', async () => {
  assert.equal((await email()).status, 200);
  const session = await checkout('a@example.com');
  await completed(session); // unpaid
  assert.equal(resend.attempts, 0);
  stripe.pay(session.id);
  await Promise.all([completed(session), send('GET', `/checkout/${session.id}`), completed(session)]);
  await until(confirmed);
  assert.equal(resend.attempts, 1);
  const [message] = resend.sent;
  assert.deepEqual(message.to, ['a@example.com']);
  assert.equal(message.reply_to, 'organizer@example.com');
  assert.equal(message.subject, 'Welcome Test');
  assert.equal(message.text, `See you May 22, 2099. Code ${session.client_reference_id}, shirt M.`);
});

test('no email goes out while it is turned off', async () => {
  await email({ email_enabled: 'off' });
  await completed(stripe.pay((await checkout('a@example.com')).id));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(resend.attempts, 0);
  assert.equal((await runners()).length, 1);
});

test('a brief email outage is retried with the same key', async () => {
  await email();
  resend.failWith = [500];
  await completed(stripe.pay((await checkout('a@example.com')).id));
  await until(confirmed);
  assert.equal(resend.attempts, 2);
  assert.match(resend.sent[0].key, /^confirmation-TB-/);
});

test('a rejected email leaves the runner registered and marked as not emailed', async () => {
  await email();
  resend.failWith = [403];
  assert.equal((await completed(stripe.pay((await checkout('a@example.com')).id))).status, 200);
  await until(() => resend.attempts === 1);
  const [runner] = await runners();
  assert.equal(runner.status, 'registered');
  assert.equal(runner.confirmation_sent_at, '');
});

test('email drafts are checked before saving', async () => {
  await email();
  const bad = [{ email_body: 'Hi {frist_name}' }, { email_subject: '' }, { email_reply_to: 'nope' },
    { email_body: 'x'.repeat(8001) }, { email_enabled: 'maybe' }];
  for (const extra of bad) assert.equal((await email(extra)).status, 400);
  assert.match((await json(email(bad[0]))).error, /\{frist_name\}/);
  await settings({ email_body: 'Hi {frist_name}' }); // the other form can't get around the checks
  assert.match((await json(send('GET', '/admin/settings'))).email_body, /^See you/);
});

test('a test email uses the unsaved draft and goes only to the organizer', async () => {
  await email({ email_enabled: 'off' });
  const draft = { email_reply_to: 'me@example.com', email_subject: 'Draft', email_body: 'Hi {first_name}' };
  assert.equal((await send('POST', '/admin/email/test', draft)).status, 200);
  assert.deepEqual(resend.sent.map((m) => [m.to[0], m.subject, m.text]), [['me@example.com', '[Test] Draft', 'Hi Baja']]);
  resend.failWith = [403];
  const res = await send('POST', '/admin/email/test', draft);
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /Pretend problem/);
  assert.equal((await fetch(`${base}/admin/email/test`, { method: 'POST' })).status, 401);
});

test('without Stripe and email keys, registration and the email stay off', async () => {
  const { child } = await startServer(3989, {});
  const url = 'http://localhost:3989/api';
  try {
    const login = await send('POST', '/admin/login', { password: 'test-only' }, url);
    const headers = { 'Content-Type': 'application/json', Cookie: login.headers.get('set-cookie').split(';')[0] };
    const res = await fetch(`${url}/admin/settings`, { method: 'PUT', headers, body: '{"registration_mode":"open"}' });
    assert.equal(res.status, 400);
    assert.equal((await send('POST', '/register', form('a@example.com'), url)).status, 409);
    const draft = { email_enabled: 'on', email_reply_to: 'o@example.com', email_subject: 'Hi', email_body: 'Hi' };
    const save = (body) => fetch(`${url}/admin/email`, { method: 'PUT', headers, body: JSON.stringify(body) });
    assert.equal((await save(draft)).status, 400);
    assert.equal((await save({ ...draft, email_enabled: 'off' })).status, 200);
  } finally {
    child.kill();
  }
});

test('nobody is registered until they pay', async () => {
  const session = await checkout('a@example.com');
  assert.equal(session.params['line_items[0][price_data][unit_amount]'], '8500');
  assert.equal((await runners()).length, 0);
  assert.equal(await spotsLeft(), 99); // held
  await completed(session); // signed, but still unpaid
  assert.equal((await runners()).length, 0);

  stripe.pay(session.id);
  assert.equal((await completed(session)).status, 200);
  const [runner] = await runners();
  assert.equal(runner.status, 'registered');
  assert.equal(runner.paid, 1);
  assert.equal(runner.amount_paid, 8500);
  assert.equal(runner.code, session.client_reference_id);
  assert.equal(runner.waiver_signature, 'Test Runner');
  assert.equal(await spotsLeft(), 99);
});

test('notifications that Stripe did not sign are rejected', async () => {
  const session = stripe.pay((await checkout('a@example.com')).id);
  assert.equal((await notify('checkout.session.completed', session, { secret: 'wrong' })).status, 400);
  assert.equal((await notify('checkout.session.completed', session, { at: Date.now() - 600_000 })).status, 400);
  assert.equal((await send('POST', '/stripe/webhook', { type: 'checkout.session.completed', data: { object: session } })).status, 400);
  assert.equal((await runners()).length, 0);
});

test('returning to the site confirms payment even before the notification, and only once', async () => {
  const session = await checkout('a@example.com');
  assert.equal((await json(send('GET', `/checkout/${session.id}`))).state, 'pending');
  stripe.pay(session.id);
  const result = await json(send('GET', `/checkout/${session.id}`));
  assert.equal(result.state, 'paid');
  assert.equal(result.code, session.client_reference_id);
  await completed(session);
  await completed(session);
  assert.equal((await runners()).length, 1);
  assert.equal((await send('GET', '/checkout/cs_test_nope')).status, 200);
  assert.equal((await json(send('GET', '/checkout/cs_test_nope'))).state, 'unknown');
});

test('backing out frees the spot and the email', async () => {
  const session = await checkout('a@example.com');
  await send('POST', '/checkout/cancel', { code: session.client_reference_id });
  assert.equal(await spotsLeft(), 100);
  assert.equal(stripe.sessions.get(session.id).status, 'expired');
  assert.ok(await checkout('a@example.com'));
});

test('signing up again replaces the earlier unpaid attempt', async () => {
  const first = await checkout('a@example.com');
  await checkout('a@example.com');
  assert.equal(stripe.sessions.get(first.id).status, 'expired');
  assert.equal(await spotsLeft(), 99);
});

test('signing up again after paying does not charge twice', async () => {
  const session = await checkout('a@example.com');
  stripe.pay(session.id);
  const created = stripe.created;
  assert.equal((await register('a@example.com')).status, 409);
  assert.equal(stripe.created, created);
  assert.equal((await runners()).length, 1);
});

test('two people cannot hold the last spot', async () => {
  await settings({ capacity: '1' });
  const results = await Promise.all(['a', 'b'].map((n) => json(register(`${n}@example.com`))));
  assert.equal(results.filter((r) => r.checkoutUrl).length, 1);
  assert.equal(results.filter((r) => r.soldOut).length, 1);
});

test('a hold runs out, but a late payment still counts', async () => {
  await settings({ capacity: '1' });
  const session = await checkout('a@example.com');
  db.exec('UPDATE checkouts SET hold_until = 1');
  assert.equal(await spotsLeft(), 1);
  const other = await checkout('b@example.com');
  for (const s of [other, session]) await completed(stripe.pay(s.id));
  assert.deepEqual((await runners()).map((r) => r.status), ['registered', 'registered']);
});

test('when full, people join the waitlist with just a name and email', async () => {
  await settings({ capacity: '0' });
  const full = await json(send('GET', '/public'));
  assert.equal(full.status, 'waitlist');
  assert.equal(full.waitlistOpen, true);
  assert.equal((await json(register('a@example.com'))).soldOut, true);
  assert.equal((await joinWaitlist('A@example.com')).status, 200);
  assert.equal((await joinWaitlist('a@example.com')).status, 200); // already on it
  assert.deepEqual((await waitlist()).map((w) => w.email), ['a@example.com']);
  assert.equal((await runners()).length, 0);

  await settings({ capacity: '1' });
  assert.equal((await json(joinWaitlist('b@example.com'))).spotOpened, true);
});

test('when closed, the waitlist stays open until race day passes', async () => {
  await settings({ registration_mode: 'closed' });
  assert.equal((await json(send('GET', '/public'))).waitlistOpen, true);
  assert.equal((await joinWaitlist('a@example.com')).status, 200);
  assert.equal((await register('b@example.com')).status, 409);

  await settings({ race_date: 'Saturday, May 22, 2021' });
  assert.equal((await json(send('GET', '/public'))).waitlistOpen, false);
  assert.equal((await joinWaitlist('b@example.com')).status, 409);
  assert.equal((await send('POST', '/notify', { first_name: 'B', last_name: 'C', email: 'b@example.com' })).status, 200);

  await settings({ registration_mode: 'soon', race_date: 'Date coming soon' });
  assert.equal((await joinWaitlist('c@example.com')).status, 409);
});

test('a waitlist invite lets just that person register while closed', async () => {
  await settings({ registration_mode: 'closed', capacity: '0' });
  await joinWaitlist('a@example.com');
  const [entry] = await waitlist();
  const { invite_token: token } = await json(send('POST', `/admin/waitlist/${entry.id}/invite`));
  assert.equal((await json(send('POST', `/admin/waitlist/${entry.id}/invite`))).invite_token, token); // same link again

  assert.equal((await json(send('GET', `/invite/${token}`))).email, 'a@example.com');
  assert.equal((await send('GET', '/invite/nope')).status, 404);
  assert.equal((await register('b@example.com', { invite: token })).status, 400); // someone else's email
  assert.equal((await register('b@example.com', { invite: 'nope' })).status, 409);
  assert.equal((await register('b@example.com')).status, 409);

  const session = await checkout('a@example.com', { invite: token });
  assert.match(stripe.sessions.get(session.id).params.cancel_url, new RegExp(`invite=${token}`));
  await completed(stripe.pay(session.id));
  const [runner] = await runners();
  assert.equal(runner.email, 'a@example.com');
  assert.match(runner.admin_notes, /waitlist invite/);
  assert.equal((await waitlist())[0].registered, 1);
  assert.equal((await send('GET', `/invite/${token}`)).status, 404); // used up
  assert.equal((await send('POST', `/admin/waitlist/${entry.id}/invite`)).status, 409);
});

test('a revoked invite stops working', async () => {
  await settings({ registration_mode: 'closed' });
  await joinWaitlist('a@example.com');
  const [entry] = await waitlist();
  const { invite_token: token } = await json(send('POST', `/admin/waitlist/${entry.id}/invite`));
  assert.equal((await send('DELETE', `/admin/waitlist/${entry.id}/invite`)).status, 200);
  assert.equal((await send('GET', `/invite/${token}`)).status, 404);
  assert.equal((await register('a@example.com', { invite: token })).status, 409);
  assert.equal((await send('DELETE', `/admin/waitlist/${entry.id}`)).status, 200);
  assert.equal((await waitlist()).length, 0);
});

test('if Stripe is down, nothing is saved or held', async () => {
  stripe.failNext = true;
  assert.equal((await register('a@example.com')).status, 502);
  assert.equal(await spotsLeft(), 100);
  assert.ok(await checkout('a@example.com'));
});

test('an expired notification clears the hold', async () => {
  const session = await checkout('a@example.com');
  await notify('checkout.session.expired', session);
  assert.equal(await spotsLeft(), 100);
});

test('an organizer can remove someone from the notify list', async () => {
  const signup = { first_name: 'Note', last_name: 'Taker', email: 'notify@example.com' };
  assert.equal((await send('POST', '/notify', signup)).status, 200);
  const entry = (await json(send('GET', '/admin/notify'))).find((n) => n.email === 'notify@example.com');
  assert.equal((await send('DELETE', `/admin/notify/${entry.id}`)).status, 200);
  assert.equal((await json(send('GET', '/admin/notify'))).some((n) => n.id === entry.id), false);
  assert.equal((await send('DELETE', `/admin/notify/${entry.id}`)).status, 404);
});

test('starting a new year clears runners and the waitlist but keeps the notify list', async () => {
  await email();
  await completed(stripe.pay((await checkout('a@example.com')).id));
  await until(confirmed);
  await settings({ registration_mode: 'closed' });
  await joinWaitlist('b@example.com');
  await send('POST', '/notify', { first_name: 'C', last_name: 'D', email: 'keep@example.com' });
  await (await send('GET', '/admin/backup')).arrayBuffer();
  const result = await json(send('POST', '/admin/new-year', { year: '2099', confirm: 'DELETE' }));
  assert.equal(result.removedRunners, 1);
  assert.equal(result.removedWaitlist, 1);
  assert.equal((await json(send('GET', '/admin/settings'))).email_enabled, 'off');
  assert.ok((await json(send('GET', '/admin/notify'))).some((n) => n.email === 'keep@example.com'));
});

const alerts = (extra) => send('PUT', '/admin/alerts', {
  alert_email: 'julie@example.com',
  alert_registration: 'on',
  alert_waitlist: 'on',
  alert_notify: 'on',
  ...extra
});

test('organizer alerts fire for notify, waitlist, and registration sign-ups without duplicates', async () => {
  assert.equal((await alerts()).status, 200);

  // "Get notified" sign-up (even with runner confirmation email turned off)
  const signup = { first_name: 'Baja', last_name: 'Blast', email: 'baja@example.com' };
  assert.equal((await send('POST', '/notify', signup)).status, 200);
  await until(() => resend.sent.length === 1);
  // Duplicate email does not send a second alert.
  assert.equal((await send('POST', '/notify', signup)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(resend.sent.length, 1);
  assert.deepEqual(resend.sent[0].to, ['julie@example.com']);
  assert.equal(resend.sent[0].reply_to, 'baja@example.com');
  assert.match(resend.sent[0].subject, /get notified.*Baja Blast/i);
  assert.match(resend.sent[0].text, /Notify list total: 1/);

  // Paid registration alert
  const session = await checkout('runner@example.com');
  await completed(stripe.pay(session.id));
  await until(() => resend.sent.length === 2);
  assert.deepEqual(resend.sent[1].to, ['julie@example.com']);
  assert.equal(resend.sent[1].reply_to, 'runner@example.com');
  assert.match(resend.sent[1].subject, /New registration: Test Runner/);
  assert.match(resend.sent[1].text, /Spots filled: 1 \/ 100/);
  assert.match(resend.sent[1].key, /^alert-registration-TB-/);

  // Waitlist sign-up alert
  await settings({ registration_mode: 'closed' });
  assert.equal((await joinWaitlist('waiter@example.com')).status, 200);
  await until(() => resend.sent.length === 3);
  assert.equal((await joinWaitlist('waiter@example.com')).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(resend.sent.length, 3);
  assert.deepEqual(resend.sent[2].to, ['julie@example.com']);
  assert.equal(resend.sent[2].reply_to, 'waiter@example.com');
  assert.match(resend.sent[2].subject, /New waitlist sign-up: Wait Ing/);
  assert.match(resend.sent[2].text, /Waitlist total: 1/);
});

test('organizer alert settings are validated and test alert works', async () => {
  assert.equal((await alerts({ alert_email: '' })).status, 400);
  assert.equal((await alerts({ alert_email: 'not-an-email' })).status, 400);
  assert.equal((await alerts({ alert_notify: 'maybe' })).status, 400);
  // Saving with all alerts off and empty email is allowed.
  assert.equal((await alerts({ alert_email: '', alert_registration: 'off', alert_waitlist: 'off', alert_notify: 'off' })).status, 200);
  // The other settings form can't overwrite alert settings.
  await settings({ alert_notify: 'on', alert_email: 'other@example.com' });
  assert.equal((await json(send('GET', '/admin/settings'))).alert_notify, 'off');

  // Test alert endpoint
  assert.equal((await send('POST', '/admin/alerts/test', { alert_email: 'julie@example.com' })).status, 200);
  assert.equal(resend.sent.length, 1);
  assert.deepEqual(resend.sent[0].to, ['julie@example.com']);
  assert.match(resend.sent[0].subject, /\[Test\]/);
  assert.equal((await fetch(`${base}/admin/alerts/test`, { method: 'POST' })).status, 401);
});

