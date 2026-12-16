import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startFakeStripe } from './fake-stripe.js';
import { FIRST_SCHEMA } from './first-schema.js';

const PORT = 3987;
const STRIPE_PORT = 3988;
const WEBHOOK_SECRET = 'whsec_fake_for_tests';
const base = `http://localhost:${PORT}/api`;
const dirs = [];
let stripe;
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
    env: { ...process.env, STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', NODE_ENV: 'test', PORT: port, DATA_DIR: dir, ADMIN_PASSWORD: 'test-only', ...env },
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
  shirt_color: 'Purple', bib_name: 'Testy', finish_estimate: '8:00', heard_about: 'A friend', why_running: 'Tacos',
  emergency_name: 'Friend', emergency_phone: '651-555-0101', waiver_signature: 'Test Runner',
  ...Object.fromEntries(checks.map((name) => [name, true])), ...extra
});
const register = (email, extra) => send('POST', '/register', form(email, extra));
async function checkout(email) {
  const { checkoutUrl } = await json(register(email));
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

before(async () => {
  stripe = await startFakeStripe(STRIPE_PORT);
  const started = await startServer(PORT, {
    STRIPE_SECRET_KEY: 'rk_test_fake', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_API_BASE: `http://localhost:${STRIPE_PORT}`
  });
  server = started.child;
  db = new DatabaseSync(join(started.dir, 'taco50k.db'));
  db.exec('PRAGMA busy_timeout = 2000');
  const login = await send('POST', '/admin/login', { password: 'test-only' });
  cookie = login.headers.get('set-cookie').split(';')[0];
});

beforeEach(async () => {
  db.exec('DELETE FROM registrations; DELETE FROM checkouts');
  await settings({ registration_mode: 'open', capacity: '100', fee: '85' });
});

after(() => {
  server.kill();
  stripe.close();
  db.close();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

test('without Stripe keys, registration cannot open', async () => {
  const { child } = await startServer(3989, {});
  const url = 'http://localhost:3989/api';
  try {
    const login = await send('POST', '/admin/login', { password: 'test-only' }, url);
    const headers = { 'Content-Type': 'application/json', Cookie: login.headers.get('set-cookie').split(';')[0] };
    const res = await fetch(`${url}/admin/settings`, { method: 'PUT', headers, body: '{"registration_mode":"open"}' });
    assert.equal(res.status, 400);
    assert.equal((await send('POST', '/register', form('a@example.com'), url)).status, 409);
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
  assert.equal(results.filter((r) => r.status === 'waitlist').length, 1);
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

test('waitlisted runners do not pay, and can sign up when a spot opens', async () => {
  await settings({ capacity: '0' });
  assert.equal((await json(register('a@example.com', { joining_waitlist: true }))).status, 'waitlist');
  assert.equal((await register('a@example.com')).status, 409);
  await settings({ capacity: '1' });
  const [waiting] = await runners();
  assert.equal((await json(register('b@example.com', { joining_waitlist: true }))).spotOpened, true);
  await completed(stripe.pay((await checkout('a@example.com')).id));
  const all = await runners();
  assert.equal(all.length, 1);
  assert.equal(all[0].status, 'registered');
  assert.match(all[0].admin_notes, new RegExp(waiting.code));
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
