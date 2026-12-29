import express from 'express';
import crypto from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  db, dataDir, getSettings, saveSettings, registeredCount, DEFAULT_SETTINGS, getMeta, setMeta, markDataChanged
} from './db.js';
import { emailReady, sendAlertTest, sendNotifyAlert, sendTest, sendWaitlistAlert } from './email.js';
import { unknownPlaceholders } from './public/js/email-template.js';
import { readWebhook, stripeMode, stripeReady } from './stripe.js';
import {
  activeHolds, CheckoutBusyError, checkoutResult, completeCheckout, existingRegistration, forgetExpired,
  insertRegistration, purgeOldCheckouts, releaseByCode, releaseByEmail, startCheckout
} from './checkout.js';

const root = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3050;
const isProd = process.env.NODE_ENV === 'production';
const allowIndexing = process.env.SEARCH_INDEXING === 'on';

export const SHIRT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
// Stored in the "category" column: it decides the small prize for top male, female, and non-binary finishers.
export const CATEGORIES = ['Male', 'Female', 'Non-binary', 'Prefer not to say'];
export const FINISH_TIMES = [
  '3:45', '4:00', '4:30', '5:00', '5:30', '6:00', '6:30', '7:00', '7:30', '8:00', '8:30',
  '9:00', '9:30', '10:00', '10:30', '11:00', '11:30', '12:00'
];
// Boxes every runner must tick. The form's checkbox names match these keys.
const REQUIRED_CHECKS = {
  ack_self_guided: 'Please confirm this is a self-guided fun run.',
  ack_open_roads: 'Please confirm you understand the roads are open to traffic.',
  ack_no_support: 'Please confirm you understand there is no guaranteed support.',
  ack_responsible: 'Please confirm you are responsible for your own safety.',
  ack_no_refunds: 'Please confirm you understand the refund policy.',
  pickup_dates: 'Please confirm the packet pickup dates.',
  pickup_no_same_day: 'Please confirm there is no same-day packet pickup.',
  pickup_no_special: 'Please confirm there are no special packet pickup arrangements.',
  fit_to_run: 'Please confirm you are physically able to take part.',
  is_adult: 'All runners must be 18 or older on the day of the run.',
  photo_release: 'Please agree to the photo and video release.',
  waiver_accepted: 'Please accept the waiver to register.'
};

// ---------- Admin password ----------
// Use ADMIN_PASSWORD in production. Locally, generate one on first run and keep it in data/.
function loadAdminPassword() {
  const fromEnv = process.env.ADMIN_PASSWORD;
  if (isProd && (!fromEnv || fromEnv.length < 16)) {
    throw new Error('In production, set ADMIN_PASSWORD to at least 16 characters.');
  }
  if (fromEnv) return fromEnv;
  const file = join(dataDir, 'admin-password.txt');
  if (!existsSync(file)) {
    writeFileSync(file, crypto.randomBytes(9).toString('base64url') + '\n');
    console.log(`Generated an admin password in ${file}`);
  }
  return readFileSync(file, 'utf8').trim();
}
const adminHash = crypto.createHash('sha256').update(loadAdminPassword()).digest();

// ---------- Sessions and rate limits (in memory: fine for one small server) ----------
const SESSION_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();
const hits = new Map();

function tooMany(key, limit, windowMs) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  return recent.length > limit;
}

// Forget old rate-limit entries and expired logins so memory doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, times] of hits) if (now - times[times.length - 1] > 60 * 60 * 1000) hits.delete(key);
  for (const [token, expires] of sessions) if (expires < now) sessions.delete(token);
  purgeOldCheckouts();
}, 10 * 60 * 1000).unref();

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function requireAdmin(req, res, next) {
  const token = readCookie(req, 'admin');
  const expires = token && sessions.get(token);
  if (!expires || expires < Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: 'Please log in.' });
  }
  next();
}

// ---------- Validation helpers ----------
const clean = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const isPhone = (value) => (value.match(/\d/g) || []).length >= 10;

function newCode() {
  // No easily-confused characters; printed on the runner's confirmation.
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (const byte of crypto.randomBytes(6)) code += alphabet[byte % alphabet.length];
  return `TB-${code}`;
}

function publicStatus(settings) {
  const year = Number(settings.year);
  const taken = registeredCount(year) + activeHolds(year);
  const capacity = Number(settings.capacity);
  const spotsLeft = Math.max(capacity - taken, 0);
  let status = 'open';
  // Nobody can register without paying, so registration can't open until Stripe is connected.
  if (settings.registration_mode === 'soon' || (settings.registration_mode === 'open' && !stripeReady)) status = 'soon';
  else if (settings.registration_mode !== 'open') status = 'closed';
  else if (spotsLeft === 0) status = 'waitlist';
  const waitlistOpen = (status === 'waitlist' || status === 'closed') && !raceDayPassed(settings.race_date);
  return { status, spotsLeft, waitlistOpen };
}

// The event date is free text. If it doesn't read as a date with a year, treat race day as not passed.
function raceDayPassed(text) {
  let day = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  if (!day && /\b20\d\d\b/.test(text)) {
    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) {
      day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    }
  }
  if (!day) return false;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  return today > day;
}

const isRegistered = (year, email) => existingRegistration(year, email)?.status === 'registered';

/** A waitlist invite that can still be used: right year, not revoked, and they haven't registered yet. */
function findInvite(year, token) {
  if (!token) return null;
  const entry = db.prepare('SELECT * FROM waitlist WHERE year = ? AND invite_token = ?').get(year, token);
  return entry && !isRegistered(year, entry.email) ? entry : null;
}

/** Someone with a waitlist invite may register however full or closed registration is, once Stripe is connected. */
function signupState(settings, invite) {
  if (invite) return stripeReady ? 'open' : 'soon';
  return publicStatus(settings).status;
}

// ---------- App ----------
const app = express();
app.disable('x-powered-by');
// On Render, requests pass through two proxies: Cloudflare, then Render's load balancer. Trusting
// both makes req.ip the visitor's address (not a Cloudflare server's), so rate limits work per person.
app.set('trust proxy', isProd ? 2 : false);

// Stripe's "someone paid" notification. It needs the raw body to check the signature, so it comes
// before the JSON parser. If this fails, Stripe sends the notification again later.
app.post('/api/stripe/webhook', express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
  const event = readWebhook(req.body, req.get('stripe-signature'));
  if (!event) return res.status(400).json({ error: 'Bad signature.' });
  const session = event.data?.object;
  if (event.type === 'checkout.session.completed') completeCheckout(session);
  if (event.type === 'checkout.session.expired') forgetExpired(session.id);
  res.json({ received: true });
});

app.use(express.json({ limit: '20kb' }));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; " +
      "script-src 'self' https://strava-embeds.com; " +
      "frame-src https://strava-embeds.com https://www.strava.com; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
      "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  });
  if (isProd) res.set('Strict-Transport-Security', 'max-age=31536000');
  // Keep the site out of search results until an organizer sets SEARCH_INDEXING=on.
  if (!allowIndexing) res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

// ---------- Public API ----------
app.get('/api/public', (req, res) => {
  const s = getSettings();
  res.json({
    year: s.year,
    raceDate: s.race_date,
    startTime: s.start_time,
    fee: Number(s.fee),
    deadline: s.deadline,
    refundCutoff: s.refund_cutoff,
    packetPickup: s.packet_pickup,
    options: { shirtSizes: SHIRT_SIZES, categories: CATEGORIES, finishTimes: FINISH_TIMES },
    ...publicStatus(s)
  });
});

app.post('/api/register', async (req, res) => {
  if (tooMany(`register:${req.ip}`, 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  const b = req.body || {};
  // Hidden field that only bots fill in. Pretend it worked.
  if (clean(b.website)) return res.json({ code: 'TB-THANKS', status: 'registered' });

  const settings = getSettings();
  const year = Number(settings.year);
  const inviteToken = clean(b.invite, 100);
  let invite = findInvite(year, inviteToken);
  if (inviteToken && !invite) return res.status(409).json({ error: inviteGone });
  let state = signupState(settings, invite);
  if (state === 'soon') return res.status(409).json({ error: "Registration hasn't opened yet." });
  if (state === 'closed') return res.status(409).json({ error: 'Registration is closed right now.' });
  if (state === 'waitlist') return res.status(409).json({ error: soldOut, soldOut: true });

  const reg = {
    first_name: clean(b.first_name, 80),
    last_name: clean(b.last_name, 80),
    email: clean(b.email, 200).toLowerCase(),
    email_confirm: clean(b.email_confirm, 200).toLowerCase(),
    phone: clean(b.phone, 40),
    street: clean(b.street, 160),
    city: clean(b.city, 80),
    state: clean(b.state, 40),
    zip: clean(b.zip, 12),
    category: clean(b.category, 60),
    shirt_size: clean(b.shirt_size, 10),
    bib_name: clean(b.bib_name, 30),
    bib_request: clean(b.bib_request, 10),
    finish_estimate: clean(b.finish_estimate, 10),
    heard_about: clean(b.heard_about, 300),
    why_running: clean(b.why_running, 1000),
    runner_notes: clean(b.runner_notes, 1000),
    emergency_name: clean(b.emergency_name, 120),
    emergency_phone: clean(b.emergency_phone, 40),
    waiver_signature: clean(b.waiver_signature, 160)
  };

  const errors = {};
  if (!reg.first_name) errors.first_name = 'Please enter your first name.';
  if (!reg.last_name) errors.last_name = 'Please enter your last name.';
  if (!isEmail(reg.email)) errors.email = 'Please enter a valid email address.';
  else if (reg.email_confirm !== reg.email) errors.email_confirm = "The two email addresses don't match.";
  if (!isPhone(reg.phone)) errors.phone = 'Please enter a phone number with area code.';
  if (!reg.street) errors.street = 'Please enter your street address.';
  if (!reg.city) errors.city = 'Please enter your city.';
  if (!reg.state) errors.state = 'Please enter your state.';
  if (!/^\d{5}(-\d{4})?$/.test(reg.zip)) errors.zip = 'Please enter a 5-digit zip code.';
  if (!CATEGORIES.includes(reg.category)) errors.category = 'Please choose an option.';
  if (!SHIRT_SIZES.includes(reg.shirt_size)) errors.shirt_size = 'Please choose a shirt size.';
  if (!reg.bib_name) errors.bib_name = 'Please enter the name you want on your bib.';
  if (reg.bib_request && !/^\d{1,4}$/.test(reg.bib_request)) errors.bib_request = 'Bib numbers are up to 4 digits.';
  if (!FINISH_TIMES.includes(reg.finish_estimate)) errors.finish_estimate = 'Please choose an estimate.';
  if (!reg.emergency_name) errors.emergency_name = 'Please name an emergency contact.';
  if (!isPhone(reg.emergency_phone)) errors.emergency_phone = 'Please enter a phone number with area code.';
  if (!reg.heard_about) errors.heard_about = 'Please tell us how you heard about the run.';
  if (!reg.why_running) errors.why_running = "Please tell us why you're signing up.";
  for (const [name, message] of Object.entries(REQUIRED_CHECKS)) if (b[name] !== true) errors[name] = message;
  if (!reg.waiver_signature) errors.waiver_signature = 'Please type your full legal name to sign.';
  if (invite && reg.email !== invite.email.toLowerCase()) {
    errors.email = `Please use the email address your waitlist link was sent to (${invite.email}).`;
  }
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Please fix the highlighted fields.', errors });

  // If they started paying earlier and came back, drop that attempt and start fresh.
  try {
    await releaseByEmail(year, reg.email);
  } catch (err) {
    return checkoutFailed(err, res);
  }

  // From here to startCheckout there is no waiting, so two people can't take the same last spot.
  if (inviteToken) {
    invite = findInvite(year, inviteToken);
    if (!invite) return res.status(409).json({ error: inviteGone });
  }
  state = signupState(getSettings(), invite);
  if (state === 'soon' || state === 'closed') return res.status(409).json({ error: 'Registration just closed.' });
  if (state === 'waitlist') return res.status(409).json({ error: soldOut, soldOut: true });
  // Cancelled runners may sign up again.
  if (isRegistered(year, reg.email)) {
    const message = 'That email is already registered for this year.';
    return res.status(409).json({ error: message, errors: { email: message } });
  }

  const now = new Date().toISOString();
  const code = newCode();
  const { email_confirm, ...answers } = reg;
  const data = { ...answers, waiver_signed_at: now, created_at: now };
  if (invite) data.admin_notes = 'Registered with a waitlist invite.';
  try {
    const baseUrl = `${isProd ? 'https' : req.protocol}://${req.get('host')}`;
    const checkoutUrl = await startCheckout({ code, year, data, feeDollars: Number(settings.fee), baseUrl, invite: inviteToken });
    res.json({ checkoutUrl });
  } catch (err) {
    checkoutFailed(err, res);
  }
});

const soldOut = "We just filled up, so you haven't been charged. You can join the waitlist instead.";
const inviteGone = "That waitlist link doesn't work anymore. If you think that's a mistake, reply to the email it came in.";

function checkoutFailed(err, res) {
  if (err instanceof CheckoutBusyError) {
    return res.status(409).json({ error: 'Your payment page is already opening. If nothing happens, try again in a minute.' });
  }
  console.error(err);
  res.status(502).json({ error: "We couldn't reach our payment service. You haven't been charged. Please try again in a minute." });
}

const paidResult = (r) => ({ state: 'paid', code: r.code, status: r.status, firstName: r.first_name });

app.get('/api/checkout/:session', async (req, res) => {
  if (tooMany(`checkout:${req.ip}`, 200, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  res.set('Cache-Control', 'no-store');
  if (!/^cs_\w{1,200}$/.test(req.params.session)) return res.status(404).json({ state: 'unknown' });
  const { state, registration } = await checkoutResult(req.params.session);
  res.json(registration ? paidResult(registration) : { state });
});

// The runner backed out of Stripe's page, so free their spot right away.
app.post('/api/checkout/cancel', async (req, res) => {
  if (tooMany(`cancel:${req.ip}`, 60, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  const registration = await releaseByCode(clean(req.body?.code, 20));
  res.json(registration ? paidResult(registration) : { state: 'cancelled' });
});

app.get('/api/invite/:token', (req, res) => {
  if (tooMany(`invite:${req.ip}`, 60, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  res.set('Cache-Control', 'no-store');
  const invite = findInvite(Number(getSettings().year), clean(req.params.token, 100));
  if (!invite) return res.status(404).json({ error: inviteGone });
  res.json({ firstName: invite.first_name, lastName: invite.last_name, email: invite.email });
});

app.post('/api/waitlist', (req, res) => {
  if (tooMany(`waitlist:${req.ip}`, 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  const email = clean(req.body?.email, 200).toLowerCase();
  const firstName = clean(req.body?.first_name, 80);
  const lastName = clean(req.body?.last_name, 80);
  if (clean(req.body?.website)) return res.json({ ok: true });
  if (!firstName) return res.status(400).json({ error: 'Please enter your first name.' });
  if (!lastName) return res.status(400).json({ error: 'Please enter your last name.' });
  if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  const settings = getSettings();
  const year = Number(settings.year);
  const { status, waitlistOpen } = publicStatus(settings);
  if (status === 'open') return res.status(409).json({ error: 'Good news: spots just opened up!', spotOpened: true });
  if (!waitlistOpen) return res.status(409).json({ error: "The waitlist isn't open right now." });
  if (isRegistered(year, email)) return res.status(409).json({ error: 'That email is already registered for this year.' });
  const added = db
    .prepare('INSERT OR IGNORE INTO waitlist (year, first_name, last_name, email, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(year, firstName, lastName, email, new Date().toISOString());
  if (added.changes) {
    markDataChanged();
    sendWaitlistAlert({ id: added.lastInsertRowid, year, first_name: firstName, last_name: lastName, email });
  }
  res.json({ ok: true, year });
});

app.post('/api/notify', (req, res) => {
  if (tooMany(`notify:${req.ip}`, 30, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
  }
  const email = clean(req.body?.email, 200).toLowerCase();
  const firstName = clean(req.body?.first_name, 80);
  const lastName = clean(req.body?.last_name, 80);
  if (clean(req.body?.website)) return res.json({ ok: true });
  if (!firstName) return res.status(400).json({ error: 'Please enter your first name.' });
  if (!lastName) return res.status(400).json({ error: 'Please enter your last name.' });
  if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  const added = db
    .prepare('INSERT OR IGNORE INTO notify_list (name, first_name, last_name, email, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(`${firstName} ${lastName}`, firstName, lastName, email, new Date().toISOString());
  if (added.changes) {
    markDataChanged();
    sendNotifyAlert({ id: added.lastInsertRowid, first_name: firstName, last_name: lastName, email });
  }
  res.json({ ok: true });
});

// ---------- Admin API ----------
app.post('/api/admin/login', (req, res) => {
  if (tooMany(`login:${req.ip}`, 10, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  }
  const attempt = crypto.createHash('sha256').update(String(req.body?.password ?? '')).digest();
  if (!crypto.timingSafeEqual(attempt, adminHash)) {
    return res.status(401).json({ error: "That password didn't work." });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  const secure = isProd ? '; Secure' : '';
  res.set('Set-Cookie', `admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  sessions.delete(readCookie(req, 'admin'));
  res.set('Set-Cookie', 'admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

const admin = express.Router();
admin.use(requireAdmin);
admin.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const groupCount = (year, column, order) =>
  db.prepare(
    `SELECT ${column} AS label, COUNT(*) AS n FROM registrations
     WHERE year = ? AND status = 'registered' AND ${column} != '' GROUP BY ${column}`
  ).all(year).sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));

// Whether a waitlist entry (aliased w) has since registered.
const registeredSql = "EXISTS (SELECT 1 FROM registrations r WHERE r.year = w.year AND r.email = w.email AND r.status = 'registered')";

admin.get('/summary', (req, res) => {
  const settings = getSettings();
  const year = Number(settings.year);
  const count = (where) =>
    db.prepare(`SELECT COUNT(*) AS n FROM registrations WHERE year = ? AND ${where}`).get(year).n;
  const registered = count("status = 'registered'");
  const paid = count("status = 'registered' AND paid = 1");
  res.json({
    year,
    capacity: Number(settings.capacity),
    fee: Number(settings.fee),
    registered,
    waitlist: db.prepare(`SELECT COUNT(*) AS n FROM waitlist w WHERE year = ? AND NOT ${registeredSql}`).get(year).n,
    cancelled: count("status = 'cancelled'"),
    paid,
    unpaid: registered - paid,
    revenue: paid * Number(settings.fee),
    outstanding: (registered - paid) * Number(settings.fee),
    packets: count("status = 'registered' AND packet_picked_up = 1"),
    finishers: count("status = 'registered' AND finished = 1"),
    notifyCount: db.prepare('SELECT COUNT(*) AS n FROM notify_list').get().n,
    shirts: SHIRT_SIZES.map((label) => ({
      label,
      n: groupCount(year, 'shirt_size', SHIRT_SIZES).find((r) => r.label === label)?.n || 0
    })),
    categories: groupCount(year, 'category', CATEGORIES),
    finishTimes: groupCount(year, 'finish_estimate', FINISH_TIMES)
  });
});

admin.get('/registrations', (req, res) => {
  const year = Number(getSettings().year);
  res.json(db.prepare('SELECT * FROM registrations WHERE year = ? ORDER BY created_at DESC').all(year));
});

const EDITABLE = {
  status: (v) => (['registered', 'cancelled'].includes(v) ? v : undefined),
  paid: (v) => (typeof v === 'boolean' ? Number(v) : undefined),
  packet_picked_up: (v) => (typeof v === 'boolean' ? Number(v) : undefined),
  finished: (v) => (typeof v === 'boolean' ? Number(v) : undefined),
  bib: (v) => (typeof v === 'string' ? v.trim().slice(0, 12) : undefined),
  admin_notes: (v) => (typeof v === 'string' ? v.slice(0, 2000) : undefined)
};

admin.patch('/registrations/:id', (req, res) => {
  const id = Number(req.params.id);
  const updates = [];
  const values = [];
  for (const [field, parse] of Object.entries(EDITABLE)) {
    if (!(field in (req.body || {}))) continue;
    const value = parse(req.body[field]);
    if (value === undefined) return res.status(400).json({ error: `Invalid value for ${field}.` });
    updates.push(`${field} = ?`); // field names come only from EDITABLE
    values.push(value);
  }
  if (!updates.length) return res.status(400).json({ error: 'Nothing to update.' });
  const result = db.prepare(`UPDATE registrations SET ${updates.join(', ')} WHERE id = ?`).run(...values, id);
  if (!result.changes) return res.status(404).json({ error: 'Runner not found.' });
  markDataChanged();
  res.json(db.prepare('SELECT * FROM registrations WHERE id = ?').get(id));
});

// ---------- Backup and new-year tools ----------
function dataStatus() {
  const settings = getSettings();
  const lastBackupAt = getMeta('last_backup_at');
  const dataChangedAt = getMeta('data_changed_at');
  const runners = db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n;
  const notify = db.prepare('SELECT COUNT(*) AS n FROM notify_list').get().n;
  const waitlist = db.prepare('SELECT COUNT(*) AS n FROM waitlist').get().n;
  return {
    year: Number(settings.year),
    runners,
    waitlist,
    notify,
    lastBackupAt: lastBackupAt || null,
    // A backup counts as current only if nothing has changed since it was downloaded.
    backupCurrent: Boolean(lastBackupAt) && (!dataChangedAt || lastBackupAt > dataChangedAt)
  };
}

admin.get('/data-status', (req, res) => res.json(dataStatus()));

// Tool 1: download a complete copy of the database (runners from every year, waitlist, notify list, settings).
admin.get('/backup', (req, res, next) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tmp = join(dataDir, `backup-${stamp}-${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    db.prepare('VACUUM INTO ?').run(tmp);
  } catch (err) {
    return next(err);
  }
  const startedAt = new Date().toISOString();
  res.download(tmp, `taco-bell-50k-backup-${stamp.slice(0, 10)}.db`, (err) => {
    try { unlinkSync(tmp); } catch {}
    // Only count the backup once the whole file reached the browser.
    if (!err) setMeta('last_backup_at', startedAt);
  });
});

// Tool 2: delete runner and waitlist data and set the site up for the next run. The notify list stays.
admin.post('/new-year', (req, res) => {
  const b = req.body || {};
  const status = dataStatus();
  if (!status.backupCurrent) {
    return res.status(409).json({ error: 'Download a fresh backup first. The data has changed since the last one.' });
  }
  if (b.confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.' });
  const nextYear = String(b.year ?? '');
  if (!/^20\d\d$/.test(nextYear)) return res.status(400).json({ error: 'Enter the next event year, like 2028.' });
  if (activeHolds(status.year)) {
    return res.status(409).json({ error: 'Someone is in the middle of paying. Close registration and try again in 40 minutes.' });
  }

  db.exec('BEGIN IMMEDIATE');
  let removedRunners;
  let removedWaitlist;
  try {
    removedRunners = db.prepare('DELETE FROM registrations').run().changes;
    removedWaitlist = db.prepare('DELETE FROM waitlist').run().changes;
    db.prepare('DELETE FROM checkouts').run();
    // Dates and deadlines go back to placeholders; fee and capacity carry over. The confirmation email keeps
    // its text but is turned off, so last year's details don't go out until someone has checked them.
    saveSettings({
      year: nextYear,
      registration_mode: 'soon',
      race_date: DEFAULT_SETTINGS.race_date,
      deadline: DEFAULT_SETTINGS.deadline,
      refund_cutoff: DEFAULT_SETTINGS.refund_cutoff,
      packet_pickup: DEFAULT_SETTINGS.packet_pickup,
      email_enabled: 'off'
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  markDataChanged();
  // Rebuild the file and flush the write-ahead log, so deleted personal data doesn't linger on disk.
  db.exec('VACUUM');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  res.json({ removedRunners, removedWaitlist, year: Number(nextYear) });
});

const waitlistRows = (year) =>
  db.prepare(`SELECT w.*, ${registeredSql} AS registered FROM waitlist w WHERE year = ? ORDER BY created_at, id`).all(year);

admin.get('/waitlist', (req, res) => {
  res.json(waitlistRows(Number(getSettings().year)));
});

// Makes (or keeps) the entry's private registration link. The organizer emails it to them.
admin.post('/waitlist/:id/invite', (req, res) => {
  const id = Number(req.params.id);
  const entry = db.prepare(`SELECT w.*, ${registeredSql} AS registered FROM waitlist w WHERE id = ?`).get(id);
  if (!entry) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
  if (entry.registered) return res.status(409).json({ error: `${entry.first_name} has already registered.` });
  if (!entry.invite_token) {
    db.prepare('UPDATE waitlist SET invite_token = ?, invited_at = ? WHERE id = ?')
      .run(crypto.randomBytes(18).toString('base64url'), new Date().toISOString(), id);
    markDataChanged();
  }
  res.json(db.prepare('SELECT invite_token FROM waitlist WHERE id = ?').get(id));
});

admin.delete('/waitlist/:id/invite', (req, res) => {
  const result = db.prepare("UPDATE waitlist SET invite_token = NULL, invited_at = '' WHERE id = ?").run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
  markDataChanged();
  res.json({ ok: true });
});

admin.delete('/waitlist/:id', (req, res) => {
  const result = db.prepare('DELETE FROM waitlist WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'That person is no longer on the waitlist.' });
  markDataChanged();
  res.json({ ok: true });
});

admin.get('/notify', (req, res) => {
  res.json(db.prepare('SELECT * FROM notify_list ORDER BY created_at DESC').all());
});

admin.delete('/notify/:id', (req, res) => {
  const result = db.prepare('DELETE FROM notify_list WHERE id = ?').run(Number(req.params.id));
  if (!result.changes) return res.status(404).json({ error: 'That person is no longer on the list.' });
  markDataChanged();
  res.json({ ok: true });
});

admin.get('/settings', (req, res) => res.json({ ...getSettings(), stripeMode, emailReady }));

const EMAIL_LIMITS = { email_subject: 200, email_body: 8000, email_reply_to: 200 };

function readEmailDraft(b) {
  return Object.fromEntries(Object.keys(EMAIL_LIMITS).map((key) => [key, String(b[key] ?? '').replaceAll('\r\n', '\n').trim()]));
}

/** What's wrong with a confirmation email draft, or null if it can be sent. */
function emailDraftError(draft) {
  if (!draft.email_subject) return 'The email needs a subject.';
  if (!draft.email_body) return 'The email needs a message.';
  if (!isEmail(draft.email_reply_to)) return 'Enter the email address that replies should go to.';
  // Refuse rather than cut the end off without saying so.
  for (const [key, max] of Object.entries(EMAIL_LIMITS)) {
    if (draft[key].length > max) return `The ${key === 'email_body' ? 'message' : key === 'email_subject' ? 'subject' : 'reply address'} can be up to ${max} characters.`;
  }
  const unknown = unknownPlaceholders(`${draft.email_subject}\n${draft.email_body}`);
  if (unknown.length) return `${unknown[0]} isn't one of the placeholders. Check the spelling against the list.`;
  return null;
}

admin.put('/email', (req, res) => {
  const b = req.body || {};
  const draft = readEmailDraft(b);
  if (!['on', 'off'].includes(b.email_enabled)) return res.status(400).json({ error: 'The email must be on or off.' });
  const error = emailDraftError(draft);
  if (error) return res.status(400).json({ error });
  if (b.email_enabled === 'on' && !emailReady) {
    return res.status(400).json({ error: "The email can't be turned on until the email service is connected. See DEPLOY.md." });
  }
  saveSettings({ ...draft, email_enabled: b.email_enabled });
  res.json(getSettings());
});

admin.post('/email/test', async (req, res) => {
  if (!emailReady) return res.status(409).json({ error: "The email service isn't connected yet." });
  if (tooMany('email-test', 30, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many test emails. Try again later.' });
  const draft = readEmailDraft(req.body || {});
  const error = emailDraftError(draft);
  if (error) return res.status(400).json({ error });
  try {
    await sendTest(draft);
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: `The email service said: ${err.message}` });
  }
  res.json({ sentTo: draft.email_reply_to });
});

const ALERT_TOGGLES = ['alert_registration', 'alert_waitlist', 'alert_notify'];

admin.put('/alerts', (req, res) => {
  const b = req.body || {};
  const alert_email = String(b.alert_email ?? '').trim();
  const next = { alert_email };
  for (const key of ALERT_TOGGLES) {
    if (!['on', 'off'].includes(b[key])) return res.status(400).json({ error: 'Each alert must be on or off.' });
    next[key] = b[key];
  }
  const anyOn = ALERT_TOGGLES.some((key) => next[key] === 'on');
  if (alert_email.length > 200) return res.status(400).json({ error: 'The alert email address can be up to 200 characters.' });
  if (alert_email && !isEmail(alert_email)) return res.status(400).json({ error: 'Enter a valid email address for alerts.' });
  if (anyOn && !alert_email) return res.status(400).json({ error: 'Enter the email address that alerts should go to.' });
  if (anyOn && !emailReady) {
    return res.status(400).json({ error: "Alerts can't be turned on until the email service is connected. See DEPLOY.md." });
  }
  saveSettings(next);
  res.json(getSettings());
});

admin.post('/alerts/test', async (req, res) => {
  if (!emailReady) return res.status(409).json({ error: "The email service isn't connected yet." });
  if (tooMany('alert-test', 30, 60 * 60 * 1000)) return res.status(429).json({ error: 'Too many test emails. Try again later.' });
  const alertEmail = String(req.body?.alert_email ?? '').trim();
  if (!isEmail(alertEmail) || alertEmail.length > 200) {
    return res.status(400).json({ error: 'Enter the email address that alerts should go to.' });
  }
  try {
    await sendAlertTest(alertEmail);
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: `The email service said: ${err.message}` });
  }
  res.json({ sentTo: alertEmail });
});

admin.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key in b && !key.startsWith('email_') && !key.startsWith('alert_')) next[key] = clean(String(b[key]), 500);
  }
  if ('year' in next && !/^20\d\d$/.test(next.year)) return res.status(400).json({ error: 'Year must look like 2027.' });
  if ('capacity' in next && !/^\d{1,5}$/.test(next.capacity)) return res.status(400).json({ error: 'Capacity must be a whole number.' });
  if ('fee' in next && !/^[1-9]\d{0,4}$/.test(next.fee)) return res.status(400).json({ error: 'Fee must be a whole dollar amount.' });
  if ('registration_mode' in next && !['soon', 'open', 'closed'].includes(next.registration_mode)) {
    return res.status(400).json({ error: 'Registration must be coming soon, open, or closed.' });
  }
  if (next.registration_mode === 'open' && !stripeReady) {
    return res.status(400).json({ error: "Registration can't open until Stripe is connected. See DEPLOY.md." });
  }
  saveSettings(next);
  res.json(getSettings());
});

// CSV exports. A leading ' stops spreadsheets from running a cell as a formula.
function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
function sendCsv(res, filename, columns, rows) {
  const lines = [columns.map(([label]) => csvCell(label)).join(',')];
  for (const row of rows) lines.push(columns.map(([, get]) => csvCell(get(row))).join(','));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
  res.send(`﻿${lines.join('\r\n')}\r\n`);
}
const yesNo = (v) => (v ? 'Yes' : 'No');

admin.get('/export/registrations.csv', (req, res) => {
  const year = Number(getSettings().year);
  const rows = db.prepare('SELECT * FROM registrations WHERE year = ? ORDER BY last_name, first_name').all(year);
  sendCsv(res, `taco-bell-50k-${year}-runners.csv`, [
    ['Code', (r) => r.code], ['Status', (r) => r.status], ['Bib', (r) => r.bib],
    ['First name', (r) => r.first_name], ['Last name', (r) => r.last_name],
    ['Email', (r) => r.email], ['Phone', (r) => r.phone],
    ['Street', (r) => r.street], ['City', (r) => r.city], ['State', (r) => r.state], ['Zip', (r) => r.zip],
    ['Gender', (r) => r.category], ['Shirt size', (r) => r.shirt_size],
    ['Bib name', (r) => r.bib_name], ['Requested bib', (r) => r.bib_request],
    ['Finish estimate', (r) => r.finish_estimate], ['Heard about it', (r) => r.heard_about],
    ['Why they signed up', (r) => r.why_running], ['Comments', (r) => r.runner_notes],
    ['Emergency contact', (r) => r.emergency_name], ['Emergency phone', (r) => r.emergency_phone],
    ['Paid', (r) => yesNo(r.paid)],
    ['Amount paid', (r) => (r.amount_paid ? (r.amount_paid / 100).toFixed(2) : '')], ['Stripe payment', (r) => r.stripe_payment],
    ['Packet picked up', (r) => yesNo(r.packet_picked_up)], ['Finished', (r) => yesNo(r.finished)],
    ['Waiver signature', (r) => r.waiver_signature], ['Waiver signed at', (r) => r.waiver_signed_at],
    ['Admin notes', (r) => r.admin_notes], ['Registered at', (r) => r.created_at]
  ], rows);
});

admin.get('/export/waitlist.csv', (req, res) => {
  const year = Number(getSettings().year);
  sendCsv(res, `taco-bell-50k-${year}-waitlist.csv`, [
    ['First name', (r) => r.first_name], ['Last name', (r) => r.last_name], ['Email', (r) => r.email],
    ['Joined', (r) => r.created_at], ['Invited', (r) => r.invited_at], ['Registered', (r) => yesNo(r.registered)]
  ], waitlistRows(year));
});

admin.get('/export/notify.csv', (req, res) => {
  const rows = db.prepare('SELECT * FROM notify_list ORDER BY created_at').all();
  sendCsv(res, 'taco-bell-50k-notify-list.csv', [
    ['First name', (r) => r.first_name], ['Last name', (r) => r.last_name], ['Full name', (r) => r.name],
    ['Email', (r) => r.email], ['Signed up', (r) => r.created_at]
  ], rows);
});

app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// ---------- Pages ----------
app.use(express.static(join(root, 'public'), { extensions: ['html'] }));
app.use((req, res) => res.status(404).sendFile(join(root, 'public', '404.html')));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
    return res.status(400).json({ error: 'Could not read that request.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

app.listen(PORT, () => {
  console.log(isProd ? `Taco Bell 50k site listening on port ${PORT}` : `Taco Bell 50k site running at http://localhost:${PORT}`);
  console.log(`Stripe: ${stripeMode}${stripeReady ? '' : ' (registration stays off until STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are set)'}`);
  console.log(`Confirmation email: ${emailReady ? 'connected' : 'off until RESEND_API_KEY and EMAIL_FROM are set'}`);
  console.log(allowIndexing ? 'Search engines may list the site.' : 'Hidden from search engines (set SEARCH_INDEXING=on to allow).');
});
