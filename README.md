# Twin Cities Taco Bell 50k

Brochure, registration, and admin site. Node + Express + SQLite (Node's built-in `node:sqlite`).

## Run it

```bash
npm install
npm run seed   # optional: fake runners so the admin screens have data
npm start
```

- Site: http://localhost:3050
- Register: http://localhost:3050/register
- Admin: http://localhost:3050/admin

The first start generates an admin password in `data/admin-password.txt`. In production, set the
`ADMIN_PASSWORD` environment variable and `NODE_ENV=production` instead.

`npm run reset` removes all runners, waitlist entries, and notify-list entries, real and demo alike. Settings stay.

`npm test` runs the tests against throwaway databases and a fake Stripe.

Registration can only open when `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are set. Runners are
registered once Stripe confirms payment; until then their spot is held for about 35 minutes.

## Where things live

- `server.js`: pages, public API, and admin API
- `email.js`: sends the confirmation email through Resend
- `db.js`: database schema and default settings
- `public/`: the pages, styles, scripts, and images
- `data/`: the database and generated password. It holds personal data, so never commit it.

The date, fee, capacity, and registration open/closed state are all edited in Admin > Settings.

The confirmation email's text is edited there too. It needs `RESEND_API_KEY` and `EMAIL_FROM`, and stays
off until an organizer turns it on.

Admin > **Backups & new year** downloads a full database backup and, separately, clears runner
data to set the site up for the next run.

Registration has three modes: **Coming soon** collects a notify list, **Open** takes sign-ups, and
**Closed** collects this year's waitlist (until the event date passes) and the notify list. When Open
fills up, people can join the waitlist. A new database starts at Coming soon.

The notify list covers every year: people stay on it until an organizer removes them in Admin >
Notify list. The waitlist is per year. When a spot opens, Admin > Waitlist > **Invite** makes a
private link that lets just that person register and pay, even while registration is full or closed.

## Hosting

See [DEPLOY.md](DEPLOY.md) for setting up Render, connecting the domain, and sending updates.

## Not built yet

- Refunds. Julie refunds in the Stripe Dashboard, then marks the runner cancelled in the admin.
