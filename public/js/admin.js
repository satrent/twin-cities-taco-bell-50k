// Runner data is always written with textContent (via el()), never as HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

class AuthError extends Error {}
async function api(path, options = {}) {
  const res = await fetch(`/api/admin${path}`, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new AuthError();
  }
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

const $ = (id) => document.getElementById(id);
const TABS = ['dashboard', 'runners', 'waitlist', 'notify', 'settings', 'data'];
const money = (n) => `$${n.toLocaleString('en-US')}`;
const shortDate = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const fullDate = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

let runners = [];

function showLogin() {
  TABS.forEach((t) => ($(`tab-${t}`).hidden = true));
  $('admin-nav').hidden = true;
  $('login').hidden = false;
  $('login').elements.password.focus();
}

async function showTab(tab) {
  if (!TABS.includes(tab)) tab = 'dashboard';
  $('login').hidden = true;
  $('admin-nav').hidden = false;
  TABS.forEach((t) => ($(`tab-${t}`).hidden = t !== tab));
  document.querySelectorAll('#admin-nav [data-tab]').forEach((b) => {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (location.hash.slice(1) !== tab) history.replaceState(null, '', `#${tab}`);
  try {
    await { dashboard: loadDashboard, runners: loadRunners, waitlist: loadWaitlist, notify: loadNotify, settings: loadSettings, data: loadDataTools }[tab]();
  } catch (err) {
    if (!(err instanceof AuthError)) toast(err.message);
  }
}

function toast(message) {
  document.querySelector('.toast')?.remove();
  const node = el('div', { class: 'toast', role: 'status' }, message);
  document.body.append(node);
  setTimeout(() => node.remove(), 3500);
}

// ---------- Dashboard ----------
function tile(label, value, note) {
  return el('div', { class: 'tile' },
    el('div', { class: 'tile-label' }, label),
    el('div', { class: 'tile-value' }, value),
    note ? el('div', { class: 'tile-note' }, note) : null);
}

function bars(title, rows) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  const chart = el('div', { class: 'bars' });
  rows.forEach((r) => {
    chart.append(
      el('div', { class: 'bar-label' }, r.label),
      el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: `width:${(r.n / max) * 100}%`, title: `${r.label}: ${r.n}` })),
      el('div', { class: 'bar-value' }, String(r.n))
    );
  });
  return el('div', { class: 'panel' }, el('h2', {}, title), chart);
}

function runnersLink(filter, text) {
  return el('button', {
    type: 'button',
    class: 'link',
    onclick: () => {
      $('filter').value = filter;
      showTab('runners');
    }
  }, text);
}

async function loadDashboard() {
  const s = await api('/summary');
  const pct = s.capacity ? Math.min(100, Math.round((s.registered / s.capacity) * 100)) : 0;
  const root = $('tab-dashboard');
  root.replaceChildren(
    el('div', { class: 'toolbar' }, el('h1', {}, `${s.year} Run HQ`)),
    el('div', { class: 'capacity panel' },
      el('div', { class: 'capacity-head' },
        el('span', { class: 'hero-number' }, String(s.registered)),
        el('span', {}, ` of ${s.capacity} spots filled`),
        el('span', { class: 'capacity-left' }, `${Math.max(s.capacity - s.registered, 0)} left`)),
      el('div', { class: 'meter', role: 'img', 'aria-label': `${pct}% of capacity filled` },
        el('div', { class: 'meter-fill', style: `width:${pct}%` }))),
    el('div', { class: 'tiles' },
      tile('Collected', money(s.revenue), `${s.paid} paid`),
      tile('Outstanding', money(s.outstanding), s.unpaid ? runnersLink('unpaid', `See ${s.unpaid} unpaid`) : 'Everyone has paid'),
      tile('Waitlist', String(s.waitlist), el('button', { type: 'button', class: 'link', onclick: () => showTab('waitlist') }, 'See waitlist')),
      tile('Packets picked up', `${s.packets} / ${s.registered}`, s.registered > s.packets ? runnersLink('nopacket', 'See who is left') : null),
      tile('Finishers', String(s.finishers)),
      tile('Notify list', String(s.notifyCount))),
    el('div', { class: 'panels' },
      bars('T-shirt sizes', s.shirts),
      bars('Gender (for prizes)', s.categories),
      bars('Finish estimates', s.finishTimes))
  );
}

// ---------- Runners ----------
async function loadRunners() {
  runners = await api('/registrations');
  renderRunners();
}

function visibleRunners() {
  const filter = $('filter').value;
  const q = $('search').value.trim().toLowerCase();
  return runners.filter((r) => {
    const match = {
      registered: r.status === 'registered',
      unpaid: r.status === 'registered' && !r.paid,
      nopacket: r.status === 'registered' && !r.packet_picked_up,
      noemail: r.status === 'registered' && !r.confirmation_sent_at,
      cancelled: r.status === 'cancelled',
      all: true
    }[filter];
    if (!match) return false;
    if (!q) return true;
    return `${r.first_name} ${r.last_name} ${r.email} ${r.bib} ${r.code}`.toLowerCase().includes(q);
  });
}

async function saveRunner(id, changes) {
  try {
    const updated = await api(`/registrations/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
    runners = runners.map((r) => (r.id === id ? updated : r));
    return updated;
  } catch (err) {
    if (!(err instanceof AuthError)) toast(err.message);
    renderRunners();
    return null;
  }
}

function statusSelect(r, onChange) {
  const select = el('select', {
    'aria-label': `Status for ${r.first_name} ${r.last_name}`,
    class: `status status-${r.status}`,
    onchange: async (e) => {
      await saveRunner(r.id, { status: e.target.value });
      onChange?.();
      renderRunners();
    }
  });
  [['registered', 'Registered'], ['cancelled', 'Cancelled']].forEach(([value, label]) =>
    select.append(new Option(label, value, false, value === r.status)));
  return select;
}

function checkbox(r, field, label) {
  return el('input', {
    type: 'checkbox',
    checked: Boolean(r[field]),
    'aria-label': `${label}: ${r.first_name} ${r.last_name}`,
    onchange: (e) => saveRunner(r.id, { [field]: e.target.checked })
  });
}

function renderRunners() {
  const rows = visibleRunners();
  $('runner-count').textContent = `${rows.length} ${rows.length === 1 ? 'runner' : 'runners'}`;
  const body = document.querySelector('#runners tbody');
  body.replaceChildren(...rows.map((r) =>
    el('tr', {},
      el('td', {}, el('strong', {}, `${r.first_name} ${r.last_name}`), el('div', { class: 'sub' }, r.email)),
      el('td', {}, statusSelect(r)),
      el('td', {}, el('input', {
        class: 'bib',
        value: r.bib,
        placeholder: r.bib_request,
        'aria-label': `Bib for ${r.first_name} ${r.last_name}`,
        onchange: (e) => saveRunner(r.id, { bib: e.target.value })
      })),
      el('td', {}, r.shirt_size),
      el('td', {}, r.bib_name),
      el('td', { class: 'c' }, checkbox(r, 'paid', 'Paid')),
      el('td', { class: 'c' }, checkbox(r, 'packet_picked_up', 'Packet picked up')),
      el('td', { class: 'c' }, checkbox(r, 'finished', 'Finished')),
      el('td', { class: 'nowrap' }, shortDate(r.created_at)),
      el('td', {}, el('button', { type: 'button', class: 'link', onclick: () => openDetail(r.id) }, 'Details'))
    )));
  if (!rows.length) {
    body.append(el('tr', {}, el('td', { colSpan: 10, class: 'empty' }, 'No runners match.')));
  }
}

function openDetail(id) {
  const r = runners.find((x) => x.id === id);
  const dialog = $('detail');
  const row = (label, value) => [el('dt', {}, label), el('dd', {}, value || '—')];
  const notes = el('textarea', { rows: 3, value: r.admin_notes, 'aria-label': 'Organizer notes' });
  const phoneLink = (n) => el('a', { href: `tel:${n}` }, n);
  dialog.replaceChildren(
    el('div', { class: 'detail-head' },
      el('h2', { id: 'detail-name' }, `${r.first_name} ${r.last_name}`),
      el('button', { type: 'button', class: 'link', onclick: () => dialog.close() }, 'Close')),
    el('dl', {},
      ...row('Code', r.code),
      ...row('Email', el('a', { href: `mailto:${r.email}` }, r.email)),
      ...row('Phone', phoneLink(r.phone)),
      // Runners from before the form asked for a full address only have a hometown.
      ...row('Address', r.street ? `${r.street}, ${r.city}, ${r.state} ${r.zip}` : r.hometown),
      ...row('Gender', r.category),
      ...row('Shirt', r.shirt_size),
      ...row('Bib name', r.bib_name),
      ...row('Requested bib', r.bib_request),
      ...row('Finish estimate', r.finish_estimate),
      ...(r.stripe_payment ? row('Stripe payment', `${money(r.amount_paid / 100)} · ${r.stripe_payment}`) : []),
      ...row('Heard about it', r.heard_about),
      ...row('Why they signed up', r.why_running),
      ...row('Comments', r.runner_notes),
      ...(r.diet ? row('Diet', r.diet) : []),
      ...row('Emergency contact', el('span', {}, `${r.emergency_name} · `, phoneLink(r.emergency_phone))),
      ...row('Waiver', `Signed "${r.waiver_signature}" on ${fullDate(r.waiver_signed_at)}`),
      ...row('Signed up', fullDate(r.created_at)),
      ...row('Confirmation email', r.confirmation_sent_at ? `Sent ${fullDate(r.confirmation_sent_at)}` : 'Not sent')),
    el('label', { class: 'detail-notes' }, 'Organizer notes', notes),
    el('button', {
      type: 'button',
      class: 'btn btn-primary btn-small',
      onclick: async () => {
        if (await saveRunner(r.id, { admin_notes: notes.value })) {
          dialog.close();
          toast('Notes saved.');
        }
      }
    }, 'Save notes')
  );
  dialog.showModal();
}

async function copyEmails(emails) {
  try {
    await navigator.clipboard.writeText(emails.join(', '));
    toast(`Copied ${emails.length} email ${emails.length === 1 ? 'address' : 'addresses'}.`);
  } catch {
    toast("Couldn't copy. Use Export CSV instead.");
  }
}

// ---------- Waitlist ----------
let waitlistRows = [];
const inviteLink = (token) => `${location.origin}/register?invite=${encodeURIComponent(token)}`;

async function loadWaitlist() {
  const [rows, settings] = await Promise.all([api('/waitlist'), api('/settings')]);
  waitlistRows = rows;
  $('waitlist-heading').textContent = `${settings.year} waitlist`;
  const waiting = rows.filter((w) => !w.registered).length;
  $('waitlist-count').textContent = `${waiting} ${waiting === 1 ? 'person' : 'people'} waiting`;
  const body = document.querySelector('#waitlist-table tbody');
  body.replaceChildren(...rows.map((w, i) => {
    const name = `${w.first_name} ${w.last_name}`;
    const button = (text, onclick, label) =>
      el('button', { type: 'button', class: 'btn btn-small', textContent: text, 'aria-label': `${label} for ${name}`, onclick });
    let status;
    let actions;
    if (w.registered) {
      status = el('span', { class: 'pill pill-done' }, 'Registered');
      actions = [];
    } else if (w.invite_token) {
      status = el('div', {},
        el('span', { class: 'pill pill-invited' }, `Invited ${shortDate(w.invited_at)}`),
        el('input', { class: 'invite-link', readOnly: true, value: inviteLink(w.invite_token), 'aria-label': `Invite link for ${name}`, onfocus: (e) => e.target.select() }));
      actions = [button('Copy link', () => copyInvite(w), 'Copy invite link'), button('Revoke', () => revokeInvite(w), 'Revoke invite')];
    } else {
      status = el('span', { class: 'pill' }, 'Waiting');
      actions = [button('Invite', () => invite(w), 'Invite')];
    }
    return el('tr', {},
      el('td', {}, String(i + 1)),
      el('td', {}, el('strong', {}, name), el('div', { class: 'sub' }, w.email)),
      el('td', { class: 'nowrap' }, shortDate(w.created_at)),
      el('td', {}, status),
      el('td', { class: 'actions' }, ...actions, button('Remove', () => removeWaitlist(w), 'Remove')));
  }));
  if (!rows.length) body.append(el('tr', {}, el('td', { colSpan: 5, class: 'empty' }, 'Nobody is on the waitlist.')));
}

async function waitlistAction(work) {
  try {
    await work();
  } catch (err) {
    if (!(err instanceof AuthError)) toast(err.message);
  }
  await loadWaitlist().catch(() => {});
}

async function copyInvite(entry) {
  try {
    await navigator.clipboard.writeText(inviteLink(entry.invite_token));
    toast(`Copied ${entry.first_name}'s link. Paste it into an email to ${entry.email}.`);
  } catch {
    toast("Couldn't copy. Select the link and copy it yourself.");
  }
}

const invite = (entry) => waitlistAction(async () => {
  const { invite_token } = await api(`/waitlist/${entry.id}/invite`, { method: 'POST' });
  await copyInvite({ ...entry, invite_token });
});

const revokeInvite = (entry) => waitlistAction(async () => {
  if (!confirm(`Revoke ${entry.first_name}'s invite? Their link will stop working. They stay on the waitlist.`)) return;
  await api(`/waitlist/${entry.id}/invite`, { method: 'DELETE' });
  toast(`Revoked ${entry.first_name}'s invite.`);
});

const removeWaitlist = (entry) => waitlistAction(async () => {
  if (!confirm(`Remove ${entry.email} from the waitlist?`)) return;
  await api(`/waitlist/${entry.id}`, { method: 'DELETE' });
  toast(`Removed ${entry.email}.`);
});

// ---------- Notify list ----------
let notifyRows = [];
async function loadNotify() {
  notifyRows = await api('/notify');
  $('notify-count').textContent = `${notifyRows.length} ${notifyRows.length === 1 ? 'person' : 'people'} waiting to hear from you`;
  const body = document.querySelector('#notify-table tbody');
  body.replaceChildren(...notifyRows.map((n) =>
    el('tr', {}, el('td', {}, n.name || '—'), el('td', {}, n.email), el('td', { class: 'nowrap' }, shortDate(n.created_at)),
      el('td', {}, el('button', {
        type: 'button',
        class: 'btn btn-small',
        textContent: 'Remove',
        'aria-label': `Remove ${n.email}`,
        onclick: () => removeNotify(n)
      })))));
}

async function removeNotify(entry) {
  if (!confirm(`Remove ${entry.email} from the notify list? They won't hear about future runs.`)) return;
  try {
    await api(`/notify/${entry.id}`, { method: 'DELETE' });
    toast(`Removed ${entry.email}.`);
    await loadNotify();
  } catch (err) {
    if (!(err instanceof AuthError)) toast(err.message);
  }
}

// ---------- Settings ----------
let savedSettings = {};
let emailTemplate = null;

async function loadSettings() {
  const values = await api('/settings');
  savedSettings = values;
  for (const form of [$('settings'), $('email-form'), $('alerts-form')]) {
    Object.entries(values).forEach(([key, value]) => {
      if (form.elements[key]) form.elements[key].value = value;
    });
  }
  if (!values.alert_email && values.email_reply_to) {
    $('alerts-form').elements.alert_email.value = values.email_reply_to;
  }
  $('email-status').textContent = values.emailReady
    ? 'The email service is connected.'
    : "The email service isn't connected yet. You can write and save the email now, and turn it on later.";
  $('email-test').disabled = !values.emailReady;
  $('alerts-status').textContent = values.emailReady
    ? 'The email service is connected.'
    : "The email service isn't connected yet. You can set your address now, and turn alerts on later.";
  $('alerts-test').disabled = !values.emailReady;
  $('stripe-status').textContent = {
    live: 'Stripe is connected. Runners pay with real cards.',
    test: "Stripe is in test mode. Payments aren't real, so don't open registration to the public yet.",
    off: "Stripe isn't connected, so registration can't open yet."
  }[values.stripeMode];
  if (!emailTemplate) {
    emailTemplate = await import('/js/email-template.js');
    $('placeholders').replaceChildren(...Object.entries(emailTemplate.PLACEHOLDERS).map(([name, label]) =>
      el('button', { type: 'button', class: 'pill', title: `{${name}}`, onclick: () => insertPlaceholder(name) }, label)));
  }
  renderEmailPreview();
}

function insertPlaceholder(name) {
  const box = $('email-form').elements.email_body;
  box.setRangeText(`{${name}}`, box.selectionStart, box.selectionEnd, 'end');
  box.focus();
  renderEmailPreview();
}

function renderEmailPreview() {
  if (!emailTemplate) return;
  const form = $('email-form').elements;
  const { subject, text } = emailTemplate.fillEmail(
    { subject: form.email_subject.value, body: form.email_body.value }, emailTemplate.SAMPLE_RUNNER, savedSettings);
  $('preview-subject').textContent = subject;
  $('preview-body').textContent = text;
}

const emailDraft = () => JSON.stringify(Object.fromEntries(new FormData($('email-form'))));
const alertsDraft = () => JSON.stringify(Object.fromEntries(new FormData($('alerts-form'))));

async function submitEmail(request, message) {
  const error = $('email-error');
  error.hidden = true;
  $('email-saved').textContent = '';
  try {
    $('email-saved').textContent = message(await request());
  } catch (err) {
    if (err instanceof AuthError) return;
    error.textContent = err.message;
    error.hidden = false;
  }
}

async function submitAlerts(request, message) {
  const error = $('alerts-error');
  error.hidden = true;
  $('alerts-saved').textContent = '';
  try {
    $('alerts-saved').textContent = message(await request());
  } catch (err) {
    if (err instanceof AuthError) return;
    error.textContent = err.message;
    error.hidden = false;
  }
}

$('email-form').addEventListener('input', () => {
  $('email-saved').textContent = '';
  renderEmailPreview();
});

$('email-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitEmail(() => api('/email', { method: 'PUT', body: emailDraft() }), (s) =>
    s.email_enabled === 'on' ? 'Saved. Runners get this email when they pay.' : 'Saved. The email is off.');
});

$('email-test').addEventListener('click', async () => {
  if (!$('email-form').reportValidity()) return;
  $('email-test').disabled = true;
  await submitEmail(() => api('/email/test', { method: 'POST', body: emailDraft() }), (r) => `Test sent to ${r.sentTo}.`);
  $('email-test').disabled = false;
});

$('alerts-form').addEventListener('input', () => {
  $('alerts-saved').textContent = '';
});

$('alerts-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitAlerts(() => api('/alerts', { method: 'PUT', body: alertsDraft() }), (s) => {
    const on = [s.alert_registration, s.alert_waitlist, s.alert_notify].includes('on');
    return on ? `Saved. Alerts will go to ${s.alert_email}.` : 'Saved. All alerts are off.';
  });
});

$('alerts-test').addEventListener('click', async () => {
  if (!$('alerts-form').reportValidity()) return;
  $('alerts-test').disabled = true;
  await submitAlerts(() => api('/alerts/test', { method: 'POST', body: alertsDraft() }), (r) => `Test sent to ${r.sentTo}.`);
  $('alerts-test').disabled = false;
});

// ---------- Backups & new year ----------
let dataStatus = null;

function updateNewYearButton() {
  const form = $('new-year');
  const ready = dataStatus?.backupCurrent && form.elements.confirm.value.trim() === 'DELETE' && /^20\d\d$/.test(form.elements.year.value.trim());
  $('new-year-submit').disabled = !ready;
}

async function loadDataTools() {
  dataStatus = await api('/data-status');
  const s = dataStatus;
  const runners = `${s.runners} ${s.runners === 1 ? 'runner' : 'runners'}`;
  $('backup-status').textContent = s.lastBackupAt
    ? `Last backup: ${fullDate(s.lastBackupAt)}. ${s.backupCurrent ? 'Nothing has changed since then.' : 'Runner, waitlist, or notify-list data has changed since then.'}`
    : 'No backup has been downloaded yet.';
  const status = $('new-year-status');
  status.className = `data-status ${s.backupCurrent ? 'ok' : 'warn'}`;
  status.textContent = s.backupCurrent
    ? `Your backup is up to date. ${runners} and ${s.waitlist} waitlist ${s.waitlist === 1 ? 'entry' : 'entries'} will be deleted.`
    : `Download a backup first (step 1). It has to be newer than the latest change. ${runners} on file.`;
  const year = $('new-year').elements.year;
  if (!year.value) year.value = String(s.year + 1);
  updateNewYearButton();
}

$('backup-link').addEventListener('click', () => {
  // The browser handles the download itself. Refresh the status once it has had time to finish.
  $('backup-status').textContent = 'Preparing your backup...';
  setTimeout(() => loadDataTools().catch(() => {}), 2500);
});

['input', 'change'].forEach((type) => $('new-year').addEventListener(type, updateNewYearButton));

$('new-year').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const error = $('new-year-error');
  error.hidden = true;
  $('new-year-submit').disabled = true;
  try {
    const result = await api('/new-year', {
      method: 'POST',
      body: JSON.stringify({
        year: form.elements.year.value.trim(),
        confirm: form.elements.confirm.value.trim()
      })
    });
    form.reset();
    toast(`Deleted ${result.removedRunners} runners and ${result.removedWaitlist} waitlist entries. The site is set up for ${result.year}.`);
    await loadDataTools();
  } catch (err) {
    if (err instanceof AuthError) return;
    error.textContent = err.message;
    error.hidden = false;
    await loadDataTools().catch(() => {});
  }
});

// ---------- Wiring ----------
document.querySelectorAll('#admin-nav [data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('search').addEventListener('input', renderRunners);
$('filter').addEventListener('change', renderRunners);
$('copy-emails').addEventListener('click', () => copyEmails(visibleRunners().map((r) => r.email)));
$('copy-waitlist').addEventListener('click', () => copyEmails(waitlistRows.filter((w) => !w.registered).map((w) => w.email)));
$('copy-notify').addEventListener('click', () => copyEmails(notifyRows.map((n) => n.email)));

$('login').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('login-error');
  error.hidden = true;
  try {
    await api('/login', { method: 'POST', body: JSON.stringify({ password: event.target.elements.password.value }) });
    event.target.reset();
    showTab(location.hash.slice(1));
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
});

$('logout').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' });
  showLogin();
});

$('settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('settings-error');
  const saved = $('settings-saved');
  error.hidden = true;
  saved.textContent = '';
  try {
    savedSettings = await api('/settings', { method: 'PUT', body: JSON.stringify(Object.fromEntries(new FormData(event.target))) });
    renderEmailPreview();
    saved.textContent = 'Saved.';
  } catch (err) {
    if (err instanceof AuthError) return;
    error.textContent = err.message;
    error.hidden = false;
  }
});

showTab(location.hash.slice(1));
