// Fills in the event details an organizer can change from Admin > Settings.
window.eventInfo = fetch('/api/public')
  .then((res) => (res.ok ? res.json() : Promise.reject(res)))
  .then((info) => {
    document.querySelectorAll('[data-bind]').forEach((el) => {
      const value = info[el.dataset.bind];
      if (value !== undefined) el.textContent = value;
    });

    const label = info.status === 'open' ? 'Register now' : info.waitlistOpen ? 'Join the waitlist' : 'Get notified';
    document.querySelectorAll('[data-cta]').forEach((el) => {
      el.textContent = el.classList.contains('nav-cta') && info.status === 'open' ? 'Register' : label;
    });

    // Closed: offer this year's waitlist (until race day) and the notify list for next year.
    const note = document.querySelector('[data-closed-note]');
    if (note && info.status === 'closed') {
      note.textContent = info.waitlistOpen
        ? `Registration for the ${info.year} run is closed. Join the waitlist in case a spot opens up, or get notified when next year's run is announced.`
        : "Registration is closed. Get notified when next year's run is announced.";
      note.hidden = false;
      const main = document.querySelector('[data-hero-cta]');
      if (info.waitlistOpen) {
        main.textContent = `Join the ${info.year} waitlist`;
        main.href = '/register#waitlist';
        document.querySelector('[data-hero-notify]').hidden = false;
      } else {
        main.href = '/register#get-notified';
      }
    }

    const spots = document.querySelector('[data-spots]');
    if (spots) {
      if (info.status === 'open' && info.spotsLeft <= 25) {
        spots.textContent = `Only ${info.spotsLeft} ${info.spotsLeft === 1 ? 'spot' : 'spots'} left`;
        spots.hidden = false;
      } else if (info.status === 'waitlist' && info.waitlistOpen) {
        spots.textContent = 'Sold out. Waitlist open.';
        spots.hidden = false;
      } else if (info.status === 'soon') {
        spots.textContent = 'Registration opens soon';
        spots.hidden = false;
      }
    }
    return info;
  });
