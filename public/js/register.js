const form = document.getElementById('register');
const formError = document.getElementById('form-error');
const submit = document.getElementById('submit');

function fillSelect(name, options) {
  const select = form.elements[name];
  select.append(new Option('Choose...', ''));
  options.forEach((option) => select.append(new Option(option, option)));
}

let joiningWaitlist = false;
const notice = document.getElementById('notice');
const params = new URLSearchParams(location.search);
const sessionId = params.get('session_id'); // back from Stripe after paying
const cancelled = params.get('cancelled'); // back from Stripe without paying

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

function showDone({ code, status, firstName }, next) {
  clearDraft();
  document.getElementById('done-title').textContent = status === 'waitlist'
    ? `You're on the waitlist, ${firstName}!`
    : `You're in, ${firstName}!`;
  document.getElementById('done-code').textContent = code;
  document.getElementById('done-next').textContent =
    `${next} Save this code. If you have a question about your registration, include it when you contact us.`;
  document.querySelector('[data-spots-text]').textContent = status === 'waitlist' ? 'Waitlisted' : 'Registered';
  form.hidden = true;
  notice.hidden = true;
  document.getElementById('waitlist-banner').hidden = true;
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
  history.replaceState(null, '', '/register');
  try {
    const res = await fetch('/api/checkout/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cancelled })
    });
    const result = await res.json();
    if (result.state === 'paid') return showPaid(result);
  } catch {}
  // Load the event details again, since their spot was just freed.
  await showForm(fetch('/api/public').then((res) => (res.ok ? res.json() : Promise.reject(res))));
  if (form.hidden) return;
  restoreDraft();
  showNotice("You haven't paid, so you're not registered yet. Your answers are still here. Please review the agreements and sign again to continue.");
}

const showForm = (eventInfo) => eventInfo
  .then((info) => {
    const spotsText = document.querySelector('[data-spots-text]');
    if (info.status === 'soon' || info.status === 'closed') {
      document.getElementById('page-title').textContent = 'Get notified';
      document.title = 'Get notified | Twin Cities Taco Bell 50k';
    }
    if (info.status === 'soon') {
      spotsText.textContent = 'Registration opens soon';
      document.getElementById('closed-title').textContent = 'Registration opens soon!';
      document.getElementById('closed-text').textContent = "Leave your name and email and we'll let you know the moment it opens.";
      document.getElementById('closed').hidden = false;
      return;
    }
    if (info.status === 'closed') {
      spotsText.textContent = 'Registration closed';
      document.getElementById('closed').hidden = false;
      return;
    }
    spotsText.textContent = info.status === 'waitlist' ? 'Waitlist only' : `${info.spotsLeft} spots left`;
    document.getElementById('waitlist-banner').hidden = info.status !== 'waitlist';
    // Waitlisted runners don't pay unless a spot opens.
    document.getElementById('payment').hidden = info.status === 'waitlist';
    joiningWaitlist = info.status === 'waitlist';
    if (joiningWaitlist) submit.textContent = 'Join the waitlist';
    fillSelect('category', info.options.categories);
    fillSelect('shirt_size', info.options.shirtSizes);
    fillSelect('shirt_color', info.options.shirtColors);
    fillSelect('finish_estimate', info.options.finishTimes);
    form.hidden = false;
  })
  .catch(() => {
    document.querySelector('.form-head').insertAdjacentHTML(
      'afterend',
      '<p class="banner">We couldn\'t load registration. Please refresh the page to try again.</p>'
    );
  });

if (sessionId) confirmPayment();
else if (cancelled) cancelCheckout();
else showForm(window.eventInfo);

// The browser's Back button can bring the page back exactly as it was left.
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  submit.disabled = false;
  submit.textContent = joiningWaitlist ? 'Join the waitlist' : 'Continue to payment';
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
  body.joining_waitlist = joiningWaitlist;

  let label = submit.textContent;
  let leaving = false;
  submit.disabled = true;
  submit.textContent = joiningWaitlist ? 'Saving...' : 'Opening payment...';
  try {
    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.spotOpened) {
        // The page loaded as waitlist-only. Ask again, now that signing up means paying.
        joiningWaitlist = false;
        document.getElementById('payment').hidden = false;
        document.getElementById('waitlist-banner').hidden = true;
        document.querySelector('[data-spots-text]').textContent = 'A spot just opened';
        label = 'Continue to payment';
        data.error = 'Good news: a spot just opened up! To take it, continue to payment.';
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
    showDone(data, joiningWaitlist
      ? "We'll reach out if a spot opens. You don't need to pay anything."
      : "The last spot was taken while you were signing up, so you're on the waitlist instead. You haven't been charged. We'll reach out if a spot opens.");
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

const notifyForm = document.getElementById('notify');
notifyForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = document.getElementById('notify-error');
  error.hidden = true;
  try {
    const res = await fetch('/api/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(notifyForm)))
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    notifyForm.hidden = true;
    document.getElementById('notify-done').hidden = false;
  } catch (err) {
    error.textContent = err.message || "We couldn't reach the server. Please try again.";
    error.hidden = false;
  }
});
