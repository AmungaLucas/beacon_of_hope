# Beacon of Hope API

Express + MySQL backend for the Beacon of Hope mobile app (Expo) and the admin
studio (next milestone). Deployed on the DirectAdmin host as the Node.js
application at `beacon.jobready.co.ke` (startup file `app.js`).

## Endpoints (all under `/api/v1`)

| Area | Routes |
| --- | --- |
| Health | `GET /health`, `GET /health/database`, `GET /health/ready` |
| Public config | `GET /config` — giving capabilities (mpesa/card/min/max) |
| Auth | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` |
| Devotionals | `GET /devotionals`, `GET /devotionals/archive`, `GET /devotionals/:id` (published and due only) |
| Inspirations | `GET /inspirations` (published and due only) |
| Notes (private, per-account sync) | `GET /notes`, `GET /notes/:id`, `PUT /notes/:id` (revision check → 409), `DELETE /notes/:id` |
| Giving | `POST /donations`, `POST /donations/:id/refresh?token=…`, `GET /donations/history` |
| Payment providers | `POST /payments/mpesa/callback/:id/:receiptToken`, `POST /payments/paystack/webhook` (raw-body HMAC), `GET /payments/paystack/return` |
| AI | `GET /ai/access`, `POST /ai/assist` (consent required; 5 lifetime free uses; daily limit; KES 150 entitlement) |
| Studio (role-gated) | `/studio/devotionals…`, `/studio/inspirations…`, `/studio/accounts…`, `/studio/ai/…`, `/studio/donations`, `/studio/audit` |

Errors are always JSON: `{ "error": "readable message", "code": "UPPER_CASE" }`.

## Roles

- `user` — created by registration. AI trial uses, giving history, note sync.
- `editor` — creates/edits own drafts, submits for review.
- `admin` — publishes, schedules, updates published work, manages roles and AI
  entitlements, sees finance reports and the audit log.

## Local development

```bash
npm install
DB_DIALECT=sqlite SQLITE_PATH=./data/beacon.sqlite npm run migrate
DB_DIALECT=sqlite SQLITE_PATH=./data/beacon.sqlite PORT=3000 npm start
npm test        # full contract suite against SQLite + a mock DeepSeek
```

Copy `.env.example` to `.env` and fill in what you need; everything is optional
except the database (or use the SQLite dialect locally).

## Production deployment (cPanel Node.js app)

1. Upload/clone this repository into the application root
   (`dev_applications/beacon_of_hope`).
2. Create `.env` from `.env.example` with the production MySQL credentials.
   Keep merchant keys blank until giving is tested; keep `DEEPSEEK_API_KEY`
   blank until AI should go live.
3. `npm install --omit=dev` (in the app's Node.js shell), then `npm run migrate`.
4. Restart the application from cPanel (or `touch tmp/restart.txt`).
5. Verify:
   - `https://beacon.jobready.co.ke/api/v1/health` →
     `{"service":"beacon-of-hope-api","apiVersion":1,"client":"mobile","build":…}`
   - `/api/v1/health/database` → `{"status":"connected",…}`
   - `/api/v1/health/ready` → `{"status":"ready",…}`

The mobile app points at `https://beacon.jobready.co.ke/api/v1`
(`EXPO_PUBLIC_API_URL`). The in-app connection check passes only when `service`,
`apiVersion` and `client` match the values above.

## Security notes

- Passwords: salted scrypt. Sessions: opaque tokens, SHA-256-hashed at rest,
  7-day expiry, HttpOnly cookie for the studio, bearer token for mobile.
- Rate limits: general request limit per IP; stricter register/login limits.
- CORS: origin allowlist via `CORS_ORIGINS` (`*` allows public read-only access;
  credentialed requests require an exact origin).
- Note privacy: notes are scoped by account; no staff endpoint can browse them.
- Money: stored in minor units; M-Pesa receives whole shillings; Paystack gets
  minor units. A callback/webhook alone never marks a donation successful.
- Secrets: only in the server `.env`, never in Git; the mobile app receives no
  merchant credentials, DeepSeek keys or database passwords.
