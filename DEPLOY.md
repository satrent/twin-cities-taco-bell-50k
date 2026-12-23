# Putting the site on Render

Julie owns the Render account. Trent can't log in to it, so Julie does the setup clicks on a screen
share, and Trent sends updates later through a deploy link. Render's screens change from time to
time, so if a label below doesn't match, look for the closest match.

Cost: about $7/month for the Starter server plus about $0.25/month for a 1 GB disk.

## Before the screen share

**Trent**
- [x] Push this repo to the public GitHub repository
      **https://github.com/satrent/twin-cities-taco-bell-50k**. The `data/` folder (runner data and
      the local admin password) is excluded by `.gitignore`, so it never gets uploaded.
- [ ] Push any last changes to `main` before the screen share.

**Julie**
- [ ] Create the Render account, turn on two-factor authentication, and add a card under Billing.
- [ ] In a password manager, generate the site's **admin password**: at least 16 characters (20+ is
      better). It's the login for the admin pages. Don't send it to Trent in a text. If he needs
      admin access, share it through a password manager.

## On the screen share (Julie clicks, Trent guides)

1. In the Render Dashboard, choose **New > Web Service**.
2. Choose **Public Git Repository** and paste:
   `https://github.com/satrent/twin-cities-taco-bell-50k`
3. Fill in:

   | Setting | Value |
   |---|---|
   | Name | `twin-cities-taco-bell-50k` (this becomes the temporary `…onrender.com` address) |
   | Region | Ohio (US East), the closest to Minnesota |
   | Branch | `main` |
   | Language / Runtime | Node |
   | Build command | `npm ci` |
   | Start command | `npm start` |
   | Instance type | **Starter** (the free tier can't keep a disk, so registrations would be lost) |

4. Under **Environment Variables**, add:

   | Key | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DATA_DIR` | `/var/data` |
   | `ADMIN_PASSWORD` | the password Julie generated |

5. Under **Advanced**:
   - **Health Check Path:** `/api/public`
   - **Add Disk:** name `data`, mount path `/var/data`, size `1` GB. A disk can grow later but
     can't shrink.
6. Click **Create Web Service** and watch the log. It's live when you see
   `Taco Bell 50k site listening on port …`.
7. Open the `…onrender.com` address. The brochure should load, and Register should say
   **Registration opens soon**. A new site always starts that way, so nobody can sign up early.
8. Go to `/admin`, log in with the admin password, and check **Settings**. The dates there are
   placeholders until Julie fills them in.
9. In the Render service's **Settings**, find **Deploy Hook** and copy that link to Trent through a
   password manager or another private channel. It's a secret: anyone with it can trigger a deploy.
   If it ever leaks, **Regenerate Hook** makes a new one.

## Connecting the domain (once Julie owns it)

1. In the Render service, go to **Settings > Custom Domains** and add `twincitiestacobell50k.com`
   (and `www.twincitiestacobell50k.com`).
2. Render shows the DNS records to add. In Porkbun, open the domain's **DNS** settings and enter
   exactly those records.
3. Wait for Render to verify. HTTPS is set up automatically.

## Connecting Stripe (Julie)

Runners are only registered once they've paid, so registration can't open until this is done. Do it
in a Stripe **sandbox** first, then repeat with the real account. The two secrets go straight from
Stripe into Render. Don't send them by text, email, or chat.

1. In the site's Admin > Settings, set Registration to **Coming soon**.
2. In Stripe, go to **Developers > API keys** and create a **restricted key** named `Website`. Set
   **Checkout Sessions** to **Write** and leave everything else at None. Copy the key (`rk_test_…`, or
   `rk_live_…` for the real account).
3. In Stripe, go to **Developers > Webhooks** and add an endpoint (or "event destination"):
   - **URL:** `https://twin-cities-taco-bell-50k.onrender.com/api/stripe/webhook`
   - **Events:** `checkout.session.completed` and `checkout.session.expired`
   - Copy its **signing secret** (`whsec_…`).
4. In Render, open the service's **Environment** settings, add both, and save. Render redeploys.

   | Key | Value |
   |---|---|
   | `STRIPE_SECRET_KEY` | the restricted key |
   | `STRIPE_WEBHOOK_SECRET` | the signing secret |

5. Admin > Settings now says whether Stripe is in test mode or taking real cards.
6. To test in the sandbox, open registration briefly, sign up, and pay with card
   `4242 4242 4242 4242`, any future expiry, and any CVC. The runner should show as paid in Admin, and
   the webhook should show a successful delivery in Stripe. Then go back to **Coming soon**.

Use the key and signing secret from the same place: both sandbox, or both real. If a payment page
won't open, Render's log says why, such as a permission the key is missing.

**Refunds:** refund the payment in Stripe, then set the runner to **Cancelled** in Admin.

## Connecting the confirmation email (Julie)

Runners get this email once they've paid. It's sent through Resend, whose free plan allows 100 emails
a day and 3,000 a month. Julie needs to own the domain first.

1. Create a [Resend](https://resend.com) account and turn on two-factor authentication.
2. In Resend, go to **Domains** and add `twincitiestacobell50k.com`. It shows a few DNS records.
3. In Porkbun, open the domain's **DNS** settings and add exactly those records. For the host, enter
   only the part before the domain, such as `send` or `resend._domainkey`. Leave the records that point
   the site at Render alone.
4. Wait for Resend to show the domain as **Verified**.
5. In Resend, go to **API Keys** and create a key that can only send email, limited to this domain if
   offered. It goes straight from Resend into Render. Don't send it by text, email, or chat.
6. In Render, open the service's **Environment** settings, add both, and save. Render redeploys.

   | Key | Value |
   |---|---|
   | `RESEND_API_KEY` | the API key (`re_…`) |
   | `EMAIL_FROM` | `Twin Cities Taco Bell 50k <noreply@twincitiestacobell50k.com>` |

7. In Admin > Settings > **Confirmation email**, fill in where replies go, edit the message, and click
   **Send me a test**. Check the spam folder too. When it looks right, switch it to **On** and save.

If an email can't be sent, the runner is still registered. Admin > Runners > **Registered, no
confirmation email** lists them, and Render's log says why. Runners who signed up before the email was
turned on are in that list too.

## Afterward

- **Sending an update (Trent):** push to `main` on GitHub. The **Deploy to Render** GitHub Action
  (`.github/workflows/deploy.yml`) calls the deploy link for you. It needs the link saved once as a
  repository secret named `RENDER_DEPLOY_HOOK` (GitHub > Settings > Secrets and variables > Actions).
  Pushes that only change `.md` files don't deploy. To deploy without pushing, use **Run workflow** on
  the Actions tab, or call the link yourself:

  ```bash
  curl -X POST "$RENDER_DEPLOY_HOOK"
  ```

  Each deploy takes the site offline for about a minute, because a service with a disk stops the old
  copy before starting the new one. Avoid pushing to `main` while registration is busy; work on
  another branch and merge later.
- **Letting search engines list the site:** the site tells search engines not to list it until
  you're ready. To go public, add `SEARCH_INDEXING` with the value `on` under the service's
  **Environment** settings and save. Render redeploys. To hide it again, delete the variable and save.
  It can take search engines days or weeks to notice either change.
- **Taking payment:** see [Connecting Stripe](#connecting-stripe-julie) below.
- **Opening registration:** Admin > Settings > Registration > **Open**, once the date, capacity,
  fee, and deadlines are filled in.
- **Backups:** Render snapshots the disk once a day and keeps each snapshot for 7 days. A restore
  replaces the whole disk and loses anything since that snapshot. For a copy you keep yourself, use
  Admin > **Backups & new year** > **Download backup**. It's a complete copy of the database, so
  store it somewhere private.
- **After the run:** in Admin > **Backups & new year**, download a backup, then use
  **Start a new year**. It deletes every runner and the waitlist (the notify list is kept),
  sets the new event year, switches registration to Coming soon, and resets the dates to
  "To be announced." It refuses to run unless a backup has been downloaded since the last change.
- **Changing the admin password (Julie):** edit `ADMIN_PASSWORD` under the service's Environment
  settings and save. Render redeploys, and everyone gets logged out.
- **Demo data never goes live.** `npm run seed` and `npm run reset` refuse to run when
  `NODE_ENV=production`.
