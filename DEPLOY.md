# Deployment runbook — beacon.jobready.co.ke

This is the concrete runbook for this server (cPanel panel — tela-host is the reseller brand; the box runs cPanel with Passenger 6.2.1, no DirectAdmin).
Application root: `dev_applications/beacon_of_hope` · Startup file: `app.js`
Node.js 24.6.0 · URL: `https://beacon.jobready.co.ke` · MySQL on localhost:3306.

> The domain `beacon.jobready.co.ke` currently has **no DNS record**. Create the
> A record (or CNAME to `jobready.co.ke` / the server IP) in cPanel → Domains → DNS Zones →
> DNS before the mobile app can connect. HTTPS needs a certificate for that
> subdomain (cPanel → SSL/TLS Status → Run AutoSSL, or Let's Encrypt via the SSL/TLS module).

## 1. Put the code in place

From the app's Node.js shell (or SSH):

```bash
cd ~/dev_applications/beacon_of_hope
# if the directory already holds a placeholder app, move it aside first
git clone https://github.com/AmungaLucas/beacon_of_hope.git .
```

## 2. Configure the private .env

Create `.env` in the application root (never commit it):

```ini
APP_URL=https://beacon.jobready.co.ke
BUILD_ID=beacon-mobile-api-1
NODE_ENV=production
# The dashboard is served from this same origin (so it needs no CORS at all)
# and the mobile apps ignore CORS entirely. Never ship '*' to production:
# it lets any website read authenticated responses if it ever gets a token.
CORS_ORIGINS=https://beacon.jobready.co.ke

DB_DIALECT=mysql
DB_HOST=localhost
DB_PORT=3306
DB_USER=cgqcqobh_db_admin
DB_PASSWORD=<the MySQL password>
DB_NAME=cgqcqobh_beacon_of_hope

SESSION_DAYS=7
GIVING_MINIMUM=10
GIVING_MAXIMUM=50000

# Leave blank until the merchant/DeepSeek accounts are ready:
MPESA_ENV=sandbox
MPESA_CONSUMER_KEY=
MPESA_CONSUMER_SECRET=
MPESA_SHORTCODE=
MPESA_PASSKEY=
PAYSTACK_SECRET_KEY=
PAYSTACK_WEBHOOK_SECRET=
DEEPSEEK_API_KEY=
```

`chmod 600 .env` afterwards.

## 3. Install, migrate, restart

In the cPanel "Setup Node.js App" → Run NPM Install (or the app's shell):

```bash
npm install --omit=dev
node scripts/migrate.js     # creates the tables (safe to re-run)
```

Restart the application from cPanel. If Passenger does not pick the change:
`mkdir -p tmp && touch tmp/restart.txt`.

## 4. Verify

```bash
curl -s https://beacon.jobready.co.ke/api/v1/health
curl -s https://beacon.jobready.co.ke/api/v1/health/database
curl -s https://beacon.jobready.co.ke/api/v1/health/ready
curl -s https://beacon.jobready.co.ke/api/v1/config
```

All three health routes must answer JSON with the build id. Then create the
first administrator: register through the app or directly

```bash
curl -s -X POST https://beacon.jobready.co.ke/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"name":"Your Name","email":"you@example.co.ke","password":"a-long-password"}'
```

and elevate the account in the database:

```sql
UPDATE users SET role='admin' WHERE email='you@example.co.ke';
```

((phpMyAdmin in cPanel can run this).)

## 5. Point the mobile app at the new domain

In the mobile project `.env`:

```ini
EXPO_PUBLIC_API_URL=https://beacon.jobready.co.ke/api/v1
```

then restart Expo with `npx expo start --clear`. More → Account → Test API
connection should show `Connected · beacon-mobile-api-1`.

## 6. Later: enable giving and AI

- M-Pesa: fill the Daraja sandbox credentials, restart, then `GET /config`
  must show `"mpesa": true`. Test STK push → callback → STK query before production.
- Paystack: set the secret key (and webhook secret), then add the webhook URL
  `https://beacon.jobready.co.ke/api/v1/payments/paystack/webhook` in the
  Paystack dashboard.
- AI: set `DEEPSEEK_API_KEY` (+ optional `DEEPSEEK_MODEL`). `/ai/access` then
  reports `"aiEnabled": true`.

Each change: edit `.env`, restart the Node app. No code change required.

### WhatsApp scheduling rollout

Pause the WhatsApp worker and any configured webhook sender before migrating.
Run `npm run migrate`, deploy the API and Studio, then restart the updated
worker. The old worker does not understand delivery times.

Existing queue rows remain in the queue. Daily deliveries from the old morning
scheduler had no pending queue rows. Review future publications and confirm
their delivery plans in Studio to enqueue them under the new scheduler.

A row can remain in Sending if the worker stops before recording the result.
Check the destination group before manually reconciling such a row.

### Restarting the API process (this server needs the panel button)

`touch tmp/restart.txt` is NOT reliable here: the Passenger instance registry
under /tmp is periodically wiped by the OS tmp cleaner, after which
`passenger-config list-instances` reports "no instances running" while the
old process keeps serving stale code for days. A deploy that only touches
restart.txt therefore silently does nothing until the process dies some other
way. After every code deploy:

1. Restart from the panel: cPanel → Setup Node.js App → **Restart**. As root
   this kills the orphaned process and spawns a fresh one with current code.
2. Verify the restart really took effect with a route-liveness probe — a
   route that only exists in recent code:

   ```bash
   curl -s -X POST https://beacon.jobready.co.ke/api/v1/bible/thoughts/probe/like
   ```

   HTTP 401 (`AUTH_REQUIRED`) = current code is live. HTTP 404 = the process
   is still stale (the like route shipped with fc32d5e; anything older 404s).
   The same probe works for `/api/v1/studio/whatsapp/flush` (added with the
   WhatsApp scheduling rollout).
