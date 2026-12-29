import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
export const dataDir = process.env.DATA_DIR || join(root, 'data');
mkdirSync(dataDir, { recursive: true });

export const db = new DatabaseSync(join(dataDir, 'taco50k.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  -- Overwrite deleted rows with zeros so removed personal data doesn't linger in the file.
  PRAGMA secure_delete = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS registrations (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    code              TEXT NOT NULL UNIQUE,
    year              INTEGER NOT NULL,
    first_name        TEXT NOT NULL,
    last_name         TEXT NOT NULL,
    email             TEXT NOT NULL COLLATE NOCASE,
    phone             TEXT NOT NULL,
    hometown          TEXT NOT NULL DEFAULT '',
    category          TEXT NOT NULL,
    shirt_size        TEXT NOT NULL,
    diet              TEXT NOT NULL DEFAULT '',
    runner_notes      TEXT NOT NULL DEFAULT '',
    emergency_name    TEXT NOT NULL,
    emergency_phone   TEXT NOT NULL,
    waiver_signature  TEXT NOT NULL,
    waiver_signed_at  TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('registered', 'waitlist', 'cancelled')),
    paid              INTEGER NOT NULL DEFAULT 0,
    packet_picked_up  INTEGER NOT NULL DEFAULT 0,
    finished          INTEGER NOT NULL DEFAULT 0,
    bib               TEXT NOT NULL DEFAULT '',
    admin_notes       TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL,
    UNIQUE (year, email)
  );

  CREATE TABLE IF NOT EXISTS notify_list (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL DEFAULT '',
    first_name TEXT NOT NULL DEFAULT '',
    last_name  TEXT NOT NULL DEFAULT '',
    email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL
  );

  -- One list per event year. An organizer can send someone a private invite link (invite_token)
  -- that lets them register and pay even while registration is full or closed.
  CREATE TABLE IF NOT EXISTS waitlist (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    year         INTEGER NOT NULL,
    first_name   TEXT NOT NULL,
    last_name    TEXT NOT NULL,
    email        TEXT NOT NULL COLLATE NOCASE,
    invite_token TEXT UNIQUE,
    invited_at   TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    UNIQUE (year, email)
  );

  -- Sign-ups waiting on payment. Each holds a spot until hold_until, and becomes a registration once paid.
  CREATE TABLE IF NOT EXISTS checkouts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT UNIQUE,
    code       TEXT NOT NULL UNIQUE,
    year       INTEGER NOT NULL,
    email      TEXT NOT NULL COLLATE NOCASE,
    data       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    hold_until INTEGER NOT NULL,
    UNIQUE (year, email)
  );
`);

// Databases made before the notify form asked for first and last name separately.
const notifyColumns = db.prepare('PRAGMA table_info(notify_list)').all().map((c) => c.name);
for (const col of ['first_name', 'last_name']) {
  if (!notifyColumns.includes(col)) db.exec(`ALTER TABLE notify_list ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
}

// Fields added when the form was matched to the organizers' 2027 Google Form. Older databases get
// them here. hometown, diet and shirt_color are no longer asked; they stay so older rows keep their answers.
const registrationColumns = db.prepare('PRAGMA table_info(registrations)').all().map((c) => c.name);
for (const [col, type] of [
  ['street', "TEXT NOT NULL DEFAULT ''"], ['city', "TEXT NOT NULL DEFAULT ''"],
  ['state', "TEXT NOT NULL DEFAULT ''"], ['zip', "TEXT NOT NULL DEFAULT ''"],
  ['shirt_color', "TEXT NOT NULL DEFAULT ''"], ['bib_name', "TEXT NOT NULL DEFAULT ''"],
  ['bib_request', "TEXT NOT NULL DEFAULT ''"], ['finish_estimate', "TEXT NOT NULL DEFAULT ''"],
  ['heard_about', "TEXT NOT NULL DEFAULT ''"], ['why_running', "TEXT NOT NULL DEFAULT ''"],
  // No longer asked, now that runners pay on Stripe. It stays so older rows keep their answers.
  ['payment_sent', 'INTEGER NOT NULL DEFAULT 0'],
  ['stripe_session', "TEXT NOT NULL DEFAULT ''"], ['stripe_payment', "TEXT NOT NULL DEFAULT ''"],
  ['amount_paid', 'INTEGER NOT NULL DEFAULT 0'], // cents
  ['confirmation_sent_at', "TEXT NOT NULL DEFAULT ''"]
]) {
  if (!registrationColumns.includes(col)) db.exec(`ALTER TABLE registrations ADD COLUMN ${col} ${type}`);
}
// The prize question now asks for gender with the Google Form's wording. Rename older answers.
for (const [from, to] of [["Men's", 'Male'], ["Women's", 'Female'], ['Nonbinary', 'Non-binary'],
  ['Just here for the burritos', 'Prefer not to say']]) {
  db.prepare('UPDATE registrations SET category = ? WHERE category = ?').run(to, from);
}

// Waitlist sign-ups used to be full registrations with status 'waitlist'. Move them to the waitlist.
db.exec('BEGIN IMMEDIATE');
try {
  db.exec(`
    INSERT OR IGNORE INTO waitlist (year, first_name, last_name, email, created_at)
      SELECT year, first_name, last_name, email, created_at FROM registrations WHERE status = 'waitlist';
    DELETE FROM registrations WHERE status = 'waitlist';
  `);
  db.exec('COMMIT');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}

// Everything an organizer might change year to year. Editable in Admin > Settings.
export const DEFAULT_SETTINGS = {
  year: '2027',
  race_date: 'Date coming soon',
  start_time: '6:30 AM',
  // 'soon' (before launch), 'open', or 'closed' (full, or after the run). A new database starts at 'soon'
  // so nobody can sign up on a fresh deploy until an organizer opens registration.
  registration_mode: 'soon',
  capacity: '100',
  fee: '85',
  deadline: 'To be announced',
  refund_cutoff: 'To be announced',
  packet_pickup: 'To be announced',
  // The email runners get once they've paid. Placeholders are listed in public/js/email-template.js.
  email_enabled: 'off',
  email_reply_to: '',
  email_subject: "You're in! {year} Twin Cities Taco Bell 50k",
  email_body: `Hi {first_name},

You're registered for the {year} Twin Cities Taco Bell 50k! Your confirmation code is {code}.

KEY DETAILS
Date: {race_date}
Start time: {start_time}
Start: Taco Bell, 9230 Lyndale Ave S, Bloomington
Finish: Taco Bell, 7049 10th St N, Oakdale
Your shirt: {shirt}

NEXT STEPS
- Packet pickup: {packet_pickup}. Pickup is in the South Metro.
- Plan your ride. The course is point to point, so you'll need a way back from Oakdale.
- Start your gastric training.

If you need to drop out, let us know as soon as possible. Refund cutoff: {refund_cutoff}.

Questions? Just reply to this email.

See you at the start line!

-Julie Knopp | Taco Bell Enthusiast`,
  // Organizer email alerts when someone registers, joins the waitlist, or signs up to be notified.
  alert_email: '',
  alert_registration: 'off',
  alert_waitlist: 'off',
  alert_notify: 'off'
};

const insertDefault = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insertDefault.run(key, value);

export function getSettings() {
  const out = {};
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) out[key] = value;
  return out;
}

const upsert = db.prepare(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);
export function saveSettings(values) {
  for (const [key, value] of Object.entries(values)) upsert.run(key, String(value));
}

// Bookkeeping for the backup and new-year tools. Kept out of DEFAULT_SETTINGS so the
// settings form can't change them.
export function getMeta(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || '';
}
export function setMeta(key, value) {
  upsert.run(key, value);
}
/** Call whenever runner, waitlist, or notify-list data changes, so we know whether the last backup is current. */
export function markDataChanged() {
  setMeta('data_changed_at', new Date().toISOString());
}

export function registeredCount(year) {
  return db
    .prepare("SELECT COUNT(*) AS n FROM registrations WHERE year = ? AND status = 'registered'")
    .get(year).n;
}
