const form = document.getElementById('register');
const formError = document.getElementById('form-error');
const submit = document.getElementById('submit');

function fillSelect(name, options) {
  const select = form.elements[name];
  select.append(new Option('Choose...', ''));
  options.forEach((option) => select.append(new Option(option, option)));
}

function showPayOnline(online) {
  document.getElementById('pay-online').hidden = !online;
  document.getElementById('pay-manual').hidden = online;
}

window.eventInfo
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
    showPayOnline(info.payOnline);
    if (info.status === 'waitlist') submit.textContent = 'Join the waitlist';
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

  let label = submit.textContent;
  submit.disabled = true;
  submit.textContent = 'Saving...';
  try {
    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) {
      const payment = document.getElementById('payment');
      // The server wants the fee up front, even if the page loaded while a Stripe link was set.
      if (data.errors?.payment_sent) showPayOnline(false);
      if (data.errors?.payment_sent && payment.hidden) {
        // The page loaded as waitlist-only, but a spot opened before they submitted. Show the
        // payment step so they can take it, instead of an error on a box they can't see.
        payment.hidden = false;
        document.getElementById('waitlist-banner').hidden = true;
        document.querySelector('[data-spots-text]').textContent = 'A spot just opened';
        label = 'Save my spot';
        data.error = 'Good news: a spot just opened up! To take it, send your registration fee (see below), tick the box, and submit again.';
      }
      Object.entries(data.errors || {}).forEach(([name, message]) => showFieldError(name, message));
      formError.textContent = data.error;
      formError.hidden = false;
      const firstBad = form.querySelector('[aria-invalid]');
      (firstBad || formError).focus?.();
      return;
    }

    const onWaitlist = data.status === 'waitlist';
    let next;
    if (data.payUrl) {
      next = `One step left: pay your $${data.fee} fee on Stripe. Keep this code in case you need to reach us.`;
      const pay = document.getElementById('done-pay');
      pay.href = data.payUrl;
      pay.textContent = `Pay $${data.fee} on Stripe`;
      pay.hidden = false;
    } else if (!onWaitlist) {
      next = `Thanks for sending your $${data.fee} fee. We'll confirm once it comes through. Keep this code in case you need to reach us.`;
    } else if (body.payment_sent) {
      // The page showed open spots, but the last one filled after they'd paid and before they submitted.
      next = `The last spot filled while you were signing up, so you're on the waitlist instead. Since you already sent your $${data.fee} fee, we'll be in touch about it. Keep this code in case you need to reach us.`;
    } else {
      next = "We'll reach out if a spot opens. You don't need to pay anything yet.";
    }
    document.getElementById('done-title').textContent = onWaitlist
      ? `You're on the waitlist, ${data.firstName}!`
      : data.payUrl ? `Your spot is saved, ${data.firstName}!` : `You're in, ${data.firstName}!`;
    document.getElementById('done-code').textContent = data.code;
    document.getElementById('done-next').textContent = next;
    form.hidden = true;
    document.getElementById('waitlist-banner').hidden = true;
    const done = document.getElementById('done');
    done.hidden = false;
    done.focus();
    window.scrollTo(0, 0);
  } catch {
    formError.textContent = "We couldn't reach the server. Your info is still here, so please try again.";
    formError.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = label;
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
