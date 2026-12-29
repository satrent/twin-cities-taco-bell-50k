import { db, markDataChanged } from './db.js';
import { sendConfirmation, sendRegistrationAlert } from './email.js';
import { createSession, expireSession, getSession } from './stripe.js';

// Stripe's minimum is 30 minutes; the extra minute covers clock differences.
const SESSION_MS = 31 * 60 * 1000;
// Keep the spot a little longer, so a payment made at the last second still has one.
const HOLD_MS = SESSION_MS + 5 * 60 * 1000;
// Stripe retries failed notifications for 3 days, so keep the runner's answers longer than that.
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// A row with no session yet means Stripe is being called right now, or the server stopped midway.
const STARTING_MS = 60 * 1000;

export class CheckoutBusyError extends Error {}

const findRegistration = db.prepare('SELECT * FROM registrations WHERE year = ? AND email = ?');
const bySession = db.prepare("SELECT * FROM registrations WHERE stripe_session = ? AND stripe_session != ''");
const pendingBySession = db.prepare('SELECT * FROM checkouts WHERE session_id = ?');
const deletePending = db.prepare('DELETE FROM checkouts WHERE id = ?');

export const existingRegistration = (year, email) => findRegistration.get(year, email);

export const activeHolds = (year) =>
  db.prepare('SELECT COUNT(*) AS n FROM checkouts WHERE year = ? AND hold_until > ?').get(year, Date.now()).n;

export function purgeOldCheckouts() {
  db.prepare('DELETE FROM checkouts WHERE created_at < ?').run(Date.now() - KEEP_MS);
}

export function insertRegistration(answers) {
  // The live database predates diet having a default, so it must always be given a value.
  const row = { diet: '', ...answers };
  const columns = Object.keys(row); // names come from our code, never from the request
  db.prepare(`INSERT INTO registrations (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  markDataChanged();
}

/**
 * Registers the runner once Stripe says they paid. Safe to call more than once for the same payment:
 * Stripe's notification and the runner's return to the site both end up here.
 * Someone who paid always gets a spot, even if that goes one over capacity.
 */
export function completeCheckout(session) {
  const done = bySession.get(session.id);
  if (done) return done;
  if (session.payment_status !== 'paid') return null;
  const pending = pendingBySession.get(session.id);
  if (!pending) {
    console.error(`Paid Stripe session with no matching sign-up: ${session.id} (${session.client_reference_id || 'no code'})`);
    return null;
  }

  const payment = {
    paid: 1,
    stripe_session: session.id,
    stripe_payment: String(session.payment_intent || ''),
    amount_paid: session.amount_total || 0
  };
  const row = { ...JSON.parse(pending.data), ...payment, code: pending.code, year: pending.year, status: 'registered' };

  let added = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = findRegistration.get(pending.year, pending.email);
    if (existing?.status === 'registered') {
      // An organizer registered them by hand while they were paying. Keep that entry and record the payment.
      const note = existing.paid ? `Possible double payment: ${payment.stripe_payment}` : '';
      db.prepare('UPDATE registrations SET paid = 1, stripe_session = ?, stripe_payment = ?, amount_paid = ?, admin_notes = ? WHERE id = ?')
        .run(payment.stripe_session, payment.stripe_payment, payment.amount_paid,
          [existing.admin_notes, note].filter(Boolean).join('\n'), existing.id);
      markDataChanged();
    } else {
      if (existing) {
        // They had cancelled, and have now signed up and paid.
        const was = `Replaced an earlier ${existing.status} entry (${existing.code}${existing.stripe_payment ? `, ${existing.stripe_payment}` : ''}).`;
        row.admin_notes = [existing.admin_notes, was].filter(Boolean).join('\n');
        db.prepare('DELETE FROM registrations WHERE id = ?').run(existing.id);
      }
      insertRegistration(row);
      added = true;
    }
    deletePending.run(pending.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const registration = bySession.get(session.id);
  // Not awaited: Stripe and the runner's browser shouldn't wait on the email.
  if (added) {
    sendConfirmation(registration);
    sendRegistrationAlert(registration);
  }
  return registration;
}

/** Gives up an unpaid sign-up and frees its spot. Returns the registration if it turns out they already paid. */
async function release(pending) {
  if (!pending.session_id) {
    if (Date.now() - pending.created_at < STARTING_MS) throw new CheckoutBusyError();
    deletePending.run(pending.id);
    return null;
  }
  try {
    await expireSession(pending.session_id);
  } catch (err) {
    // Stripe refuses if it was already paid or already expired. Find out which.
    const session = await getSession(pending.session_id);
    if (session.status === 'complete') return completeCheckout(session);
    if (session.status !== 'expired') throw err;
  }
  deletePending.run(pending.id);
  return null;
}

export async function releaseByEmail(year, email) {
  const pending = db.prepare('SELECT * FROM checkouts WHERE year = ? AND email = ?').get(year, email);
  return pending ? release(pending) : null;
}

export async function releaseByCode(code) {
  const pending = db.prepare('SELECT * FROM checkouts WHERE code = ?').get(code);
  return pending ? release(pending) : null;
}

export function forgetExpired(sessionId) {
  db.prepare('DELETE FROM checkouts WHERE session_id = ?').run(sessionId);
}

/** Holds a spot and returns the Stripe page to pay on. The caller checks that a spot is free first. */
export async function startCheckout({ code, year, data, feeDollars, baseUrl, invite = '' }) {
  const now = Date.now();
  const { lastInsertRowid: id } = db
    .prepare('INSERT INTO checkouts (code, year, email, data, created_at, hold_until) VALUES (?, ?, ?, ?, ?, ?)')
    .run(code, year, data.email, JSON.stringify(data), now, now + HOLD_MS);
  try {
    const session = await createSession({
      code, email: data.email, year, feeDollars, expiresAt: now + SESSION_MS,
      successUrl: `${baseUrl}/register?session_id={CHECKOUT_SESSION_ID}`,
      // Someone with a waitlist invite needs it again to come back to the form.
      cancelUrl: `${baseUrl}/register?cancelled=${code}${invite ? `&invite=${encodeURIComponent(invite)}` : ''}`
    });
    db.prepare('UPDATE checkouts SET session_id = ? WHERE id = ?').run(session.id, id);
    return session.url;
  } catch (err) {
    deletePending.run(id);
    throw err;
  }
}

/** For the page runners land on after paying, in case Stripe's notification hasn't arrived yet. */
export async function checkoutResult(sessionId) {
  const done = bySession.get(sessionId);
  if (done) return { state: 'paid', registration: done };
  if (!pendingBySession.get(sessionId)) return { state: 'unknown' };
  const session = await getSession(sessionId);
  const registration = completeCheckout(session);
  if (registration) return { state: 'paid', registration };
  return { state: session.status === 'expired' ? 'expired' : 'pending' };
}
