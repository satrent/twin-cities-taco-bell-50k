import crypto from 'node:crypto';

const secretKey = process.env.STRIPE_SECRET_KEY || '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
// Tests point this at a fake Stripe. Never honored in production.
const apiBase = (process.env.NODE_ENV !== 'production' && process.env.STRIPE_API_BASE) || 'https://api.stripe.com';

// Both are needed: without the webhook, someone who pays and closes the tab would never be registered.
export const stripeReady = Boolean(secretKey && webhookSecret);
export const stripeMode = !stripeReady ? 'off' : /^(sk|rk)_live_/.test(secretKey) ? 'live' : 'test';

async function call(method, path, params, idempotencyKey) {
  const res = await fetch(`${apiBase}/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Stripe-Version': '2024-06-20',
      ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey })
    },
    body: params && new URLSearchParams(params),
    signal: AbortSignal.timeout(15_000)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${method} ${path.split('/')[0]}: ${res.status} ${data.error?.message || ''}`);
  return data;
}

export function createSession({ code, email, year, feeDollars, expiresAt, successUrl, cancelUrl }) {
  return call('POST', 'checkout/sessions', {
    mode: 'payment',
    // Cards include Apple Pay and Google Pay. Slower methods could leave a spot unpaid for days.
    'payment_method_types[0]': 'card',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(feeDollars * 100),
    'line_items[0][price_data][product_data][name]': `${year} Twin Cities 50k registration`,
    client_reference_id: code,
    'payment_intent_data[description]': `${year} registration ${code}`,
    customer_email: email,
    expires_at: String(Math.floor(expiresAt / 1000)),
    success_url: successUrl,
    cancel_url: cancelUrl
  }, crypto.randomUUID());
}

export const getSession = (id) => call('GET', `checkout/sessions/${encodeURIComponent(id)}`);
export const expireSession = (id) => call('POST', `checkout/sessions/${encodeURIComponent(id)}/expire`);

/** Returns the event if Stripe really sent it, otherwise null. */
export function readWebhook(rawBody, header = '') {
  if (!webhookSecret || !Buffer.isBuffer(rawBody)) return null;
  const parts = header.split(',').map((part) => part.split('='));
  const timestamp = parts.find(([k]) => k === 't')?.[1];
  if (!timestamp || !(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return null;
  const expected = crypto.createHmac('sha256', webhookSecret).update(`${timestamp}.`).update(rawBody).digest();
  const valid = parts.some(([k, v]) => {
    if (k !== 'v1') return false;
    const given = Buffer.from(v || '', 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  return valid ? JSON.parse(rawBody.toString('utf8')) : null;
}
