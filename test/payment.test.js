import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 3987;
const base = `http://localhost:${PORT}/api`;
const dataDir = mkdtempSync(join(tmpdir(), 'taco50k-test-'));
const LINK = 'https://buy.stripe.com/test_abc123';
let server;
let cookie;

const send = (method, path, body) =>
  fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body)
  });
const settings = (values) => send('PUT', '/admin/settings', values);

const checks = ['ack_self_guided', 'ack_open_roads', 'ack_no_support', 'ack_responsible', 'ack_no_refunds',
  'pickup_dates', 'pickup_no_same_day', 'pickup_no_special', 'fit_to_run', 'is_adult', 'photo_release', 'waiver_accepted'];
const register = (email, extra = {}) =>
  send('POST', '/register', {
    first_name: 'Test', last_name: 'Runner', email, email_confirm: email, phone: '651-555-0100',
    street: '1 Main St', city: 'St. Paul', state: 'MN', zip: '55102', category: 'Female', shirt_size: 'M',
    shirt_color: 'Purple', bib_name: 'Testy', finish_estimate: '8:00', heard_about: 'A friend', why_running: 'Tacos',
    emergency_name: 'Friend', emergency_phone: '651-555-0101', waiver_signature: 'Test Runner',
    ...Object.fromEntries(checks.map((name) => [name, true])),
    ...extra
  });

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, NODE_ENV: 'test', PORT, DATA_DIR: dataDir, ADMIN_PASSWORD: 'test-only' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('exit', () => reject(new Error('Server did not start.')));
  });
  const login = await send('POST', '/admin/login', { password: 'test-only' });
  cookie = login.headers.get('set-cookie').split(';')[0];
});

after(() => {
  server.kill();
  rmSync(dataDir, { recursive: true, force: true });
});

test('registration stays off by default', async () => {
  assert.equal((await register('early@example.com')).status, 409);
});

test('without a Stripe link, the fee must be sent first', async () => {
  await settings({ registration_mode: 'open' });
  const res = await register('manual@example.com');
  assert.equal(res.status, 400);
  assert.deepEqual(Object.keys((await res.json()).errors), ['payment_sent']);
  const paid = await (await register('manual@example.com', { payment_sent: true })).json();
  assert.equal(paid.payUrl, null);
});

test('only Stripe payment links are accepted', async () => {
  for (const bad of ['javascript:alert(1)', 'http://buy.stripe.com/x', 'https://buy.stripe.com.evil.test/x', 'https://buy.stripe.com/', 'nope']) {
    assert.equal((await settings({ payment_link: bad })).status, 400, bad);
  }
  assert.equal((await settings({ payment_link: LINK })).status, 200);
});

test('with a Stripe link, runners register first and get a link carrying their code', async () => {
  const info = await (await fetch(`${base}/public`)).json();
  assert.equal(info.payOnline, true);
  assert.ok(!JSON.stringify(info).includes(LINK));
  const res = await register('online@example.com');
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.payUrl, `${LINK}?client_reference_id=${data.code}`);
});

test('waitlisted runners are not asked to pay', async () => {
  await settings({ capacity: '1' });
  const data = await (await register('waitlist@example.com')).json();
  assert.equal(data.status, 'waitlist');
  assert.equal(data.payUrl, null);
});
