const form = document.getElementById('register');
const formError = document.getElementById('form-error');
const submit = document.getElementById('submit');

function fillSelect(name, options) {
  const select = form.elements[name];
  select.append(new Option('Choose...', ''));
  options.forEach((option) => select.append(new Option(option, option)));
}

const notice = document.getElementById('notice');
const params = new URLSearchParams(location.search);
const sessionId = params.get('session_id'); // back from Stripe after paying
const cancelled = params.get('cancelled'); // back from Stripe without paying
const invite = params.get('invite'); // a private link from the waitlist
let eventInfo = null;

// Keeps answers while the runner is on Stripe, in case they come back without paying. Only in this
// tab, and not the agreements or signature, which should be given fresh each time.
const DRAFT = 'registration-draft';
const draftFields = () => [...form.elements].filter((el) =>
  el.name && el.type !== 'checkbox' && !['waiver_signature', 'website'].includes(el.name));
function saveDraft() {
  try {
    sessionStorage.setItem(DRAFT, JSON.stringify(Object.fromEntries(draftFields().map((el) => [el.name, el.value]))));
  } catch {}
}
function restoreDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(DRAFT)) || {};
    draftFields().forEach((el) => { if (draft[el.name]) el.value = draft[el.name]; });
  } catch {}
}
function clearDraft() {
  try { sessionStorage.removeItem(DRAFT); } catch {}
}

function showNotice(text) {
  notice.textContent = text;
  notice.hidden = false;
}

function showDone({ code, firstName }, next) {
  clearDraft();
  document.getElementById('done-title').textContent = `You're in, ${firstName}!`;
  document.getElementById('done-code').textContent = code;
  document.getElementById('done-next').textContent =
    `${next} Save this code. If you have a question about your registration, include it when you contact us.`;
  document.querySelector('[data-spots-text]').textContent = 'Registered';
  form.hidden = true;
  notice.hidden = true;
  const done = document.getElementById('done');
  done.hidden = false;
  done.focus();
  window.scrollTo(0, 0);
}
const showPaid = (result) => showDone(result, "Your payment went through and you're registered.");

async function confirmPayment() {
  showNotice('Confirming your payment...');
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      const result = await (await fetch(`/api/checkout/${encodeURIComponent(sessionId)}`)).json();
      if (result.state === 'paid') return showPaid(result);
      if (result.state === 'expired') {
        notice.innerHTML = 'That payment page expired before you paid, so you haven\'t been charged. <a href="/register">Sign up again</a>.';
        return;
      }
      if (result.state === 'unknown') break;
    } catch {}
  }
  showNotice("We couldn't confirm your payment yet. If you paid, you don't need to pay again. Refresh this page in a few minutes, or contact us.");
}

async function cancelCheckout() {
  history.replaceState(null, '', invite ? `/register?invite=${encodeURIComponent(invite)}` : '/register');
  try {
    const res = await fetch('/api/checkout/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cancelled })
    });
    const result = await res.json();
    if (result.state === 'paid') {
      showPaid(result);
      return true;
    }
  } catch {}
  return false;
}

function setTitle(text) {
  document.getElementById('page-title').textContent = text;
  document.title = `${text} | Twin Cities Taco Bell 50k`;
}

function showWaitlist(info, message) {
  document.getElementById('waitlist-title').textContent = message
    || (info.status === 'closed' ? `Registration for the ${info.year} run is closed.` : "We're at capacity.");
  document.getElementById('waitlist-text').textContent =
    "Spots sometimes open up. Join the waitlist, and if one does, we'll email you a private link to register.";
  document.getElementById('waitlist').hidden = false;
}

function showNotify(info) {
  if (info.status === 'soon') {
    document.getElementById('notify-title').textContent = 'Registration opens soon!';
    document.getElementById('notify-text').textContent = "Leave your name and email and we'll let you know the moment it opens.";
  } else {
    document.getElementById('notify-title').textContent = "Want to hear about next year's run?";
    document.getElementById('notify-text').textContent =
      "Leave your name and email and we'll tell you when registration opens (if we dare to do this again).";
  }
  document.getElementById('get-notified').hidden = false;
}

function showRegistration(info, invited) {
  fillSelect('category', info.options.categories);
  fillSelect('shirt_size', info.options.shirtSizes);
  fillSelect('shirt_color', info.options.shirtColors);
  fillSelect('finish_estimate', info.options.finishTimes);
  if (invited) {
    form.elements.first_name.value = invited.firstName;
    form.elements.last_name.value = invited.lastName;
    for (const name of ['email', 'email_confirm']) {
      form.elements[name].value = invited.email;
      form.elements[name].readOnly = true;
    }
    showNotice(`Good news, ${invited.firstName}: a spot opened up and it's yours. Finish signing up and pay to take it.`);
  }
  form.hidden = false;
}

// Which forms to show: registration, this year's waitlist, and/or the notify list.
const showPage = (infoPromise, invited) => infoPromise
  .then((info) => {
    eventInfo = info;
    const spotsText = document.querySelector('[data-spots-text]');
    if (invited) {
      spotsText.textContent = 'Invited from the waitlist';
      return showRegistration(info, invited);
    }
    if (info.status === 'open') {
      spotsText.textContent = `${info.spotsLeft} spots left`;
      return showRegistration(info);
    }
    spotsText.textContent = { soon: 'Registration opens soon', waitlist: 'Waitlist only', closed: 'Registration closed' }[info.status];
    setTitle(info.waitlistOpen ? 'Join the waitlist' : 'Get notified');
    if (info.waitlistOpen) showWaitlist(info);
    if (!info.waitlistOpen || info.status === 'closed') showNotify(info);
    // The sections appear after the page loads, so the browser can't jump to #waitlist on its own.
    if (location.hash) document.querySelector(location.hash)?.scrollIntoView({ behavior: 'instant' });
  })
  .catch(() => {
    document.querySelector('.form-head').insertAdjacentHTML(
      'afterend',
      '<p class="banner">We couldn\'t load registration. Please refresh the page to try again.</p>'
    );
  });

async function loadInvite() {
  const res = await fetch(`/api/invite/${encodeURIComponent(invite)}`).catch(() => null);
  if (res?.ok) return res.json();
  showNotice(res?.status === 404
    ? "That waitlist link doesn't work anymore. It may have been used already. If you think that's a mistake, reply to the email it came in."
    : "We couldn't check your waitlist link. Please refresh the page to try again.");
  return null;
}

async function start() {
  if (sessionId) return confirmPayment();
  if (cancelled && await cancelCheckout()) return;
  const invited = invite ? await loadInvite() : null;
  if (invite && !invited) return;
  // After backing out of Stripe, load the event details again, since their spot was just freed.
  await showPage(cancelled ? fetch('/api/public').then((res) => (res.ok ? res.json() : Promise.reject(res))) : window.eventInfo, invited);
  if (cancelled && !form.hidden) {
    restoreDraft();
    showNotice("You haven't paid, so you're not registered yet. Your answers are still here. Please review the agreements and sign again to continue.");
  }
}
start();

// The browser's Back button can bring the page back exactly as it was left.
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  submit.disabled = false;
  submit.textContent = 'Continue to payment';
});

function clearErrors() {
  form.querySelectorAll('.field-error').forEach((el) => el.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  formError.hidden = true;
}

function showFieldError(name, message) {
  const field = form.elements[name];
  if (!field) return;
  field.setAttribute('aria-invalid', 'true');
  const note = document.createElement('span');
  note.className = 'field-error';
  note.textContent = message;
  field.closest('label').append(note);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearErrors();

  const body = Object.fromEntries(new FormData(form));
  form.querySelectorAll('input[type=checkbox]').forEach((box) => { body[box.name] = box.checked; });
  if (invite) body.invite = invite;

  const label = submit.textContent;
  let leaving = false;
  submit.disabled = true;
  submit.textContent = 'Opening payment...';
  try {
    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.soldOut && eventInfo) {
        // The last spot went while they were filling in the form. Offer the waitlist with their name filled in.
        const waitlistForm = document.getElementById('waitlist-form');
        for (const name of ['first_name', 'last_name', 'email']) waitlistForm.elements[name].value = body[name] || '';
        form.hidden = true;
        document.querySelector('[data-spots-text]').textContent = 'Waitlist only';
        showWaitlist(eventInfo, data.error);
        window.scrollTo(0, 0);
        return;
      }
      Object.entries(data.errors || {}).forEach(([name, message]) => showFieldError(name, message));
      formError.textContent = data.error;
      formError.hidden = false;
      const firstBad = form.querySelector('[aria-invalid]');
      (firstBad || formError).focus?.();
      return;
    }

    if (data.checkoutUrl) {
      saveDraft();
      leaving = true;
      location.href = data.checkoutUrl;
      return;
    }
    showDone(data, "You're registered.");
  } catch {
    formError.textContent = "We couldn't reach the server. Your info is still here, so please try again.";
    formError.hidden = false;
  } finally {
    if (!leaving) {
      submit.disabled = false;
      submit.textContent = label;
    }
  }
});

// The short name-and-email forms: the waitlist and the notify list.
function smallForm(formId, url, onDone) {
  const smallForm = document.getElementById(formId);
  const error = smallForm.querySelector('.form-error');
  smallForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.hidden = true;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(smallForm)))
      });
      const data = await res.json();
      if (data.spotOpened) {
        location.href = '/register';
        return;
      }
      if (!res.ok) throw new Error(data.error);
      smallForm.hidden = true;
      onDone(data);
    } catch (err) {
      error.textContent = err.message || "We couldn't reach the server. Please try again.";
      error.hidden = false;
    }
  });
}

smallForm('waitlist-form', '/api/waitlist', (data) => {
  const done = document.getElementById('waitlist-done');
  done.textContent = `You're on the ${data.year} waitlist. If a spot opens up, we'll email you a link to register.`;
  done.hidden = false;
});
smallForm('notify', '/api/notify', () => {
  document.getElementById('notify-done').hidden = false;
});
