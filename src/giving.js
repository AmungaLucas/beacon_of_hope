// Giving: optional donations via M-Pesa STK Push and Paystack hosted checkout.
// Merchant credentials live only in server environment variables. A callback or
// webhook alone never marks a donation successful — the server re-checks the
// provider (M-Pesa STK query / Paystack transaction verify) before changing status.
import { Router } from 'express';
import { exec, query } from './db.js';
import { config } from './config.js';
import { requireAuth } from './auth.js';
import {
  ApiError,
  asyncHandler,
  cleanText,
  donationToApi,
  nowIso,
  randomToken,
  sha256hex,
  uuid,
} from './util.js';

export const givingRouter = Router();
export const paymentRouter = Router();

const MPESA_BASE =
  config.giving.mpesaEnv === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
const PAYSTACK_BASE = 'https://api.paystack.co';

function mpesaTimestamp(date = new Date()) {
  return (
    String(date.getUTCFullYear()) +
    String(date.getUTCMonth() + 1).padStart(2, '0') +
    String(date.getUTCDate()).padStart(2, '0') +
    String(date.getUTCHours()).padStart(2, '0') +
    String(date.getUTCMinutes()).padStart(2, '0') +
    String(date.getUTCSeconds()).padStart(2, '0')
  );
}

async function mpesaAccessToken() {
  const credentials = Buffer.from(
    `${config.giving.mpesaConsumerKey}:${config.giving.mpesaConsumerSecret}`,
  ).toString('base64');
  const response = await fetch(`${MPESA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${credentials}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`daraja oauth ${response.status}`);
  const payload = await response.json();
  if (!payload?.access_token) throw new Error('daraja oauth: no token');
  return payload.access_token;
}

function normalizeKenyanPhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  let msisdn = '';
  if (/^254[17]\d{8}$/.test(digits)) msisdn = digits;
  else if (/^0[17]\d{8}$/.test(digits)) msisdn = `254${digits.slice(1)}`;
  else if (/^[17]\d{8}$/.test(digits)) msisdn = `254${digits}`;
  return msisdn;
}

// Real Safaricom STK outcomes. ResultCode comes back from the STK query and the
// C2B callback: 0 = success, 1 = insufficient funds, 1032 = cancelled by the
// user, 1037 = no response on the phone (timeout), 2001 = wrong PIN entered.
const MPESA_FAILURES = {
  1: 'There were insufficient funds in the M-Pesa account.',
  1032: 'The M-Pesa request was cancelled before payment.',
  1037: 'There was no response on the phone. The M-Pesa request timed out.',
  2001: 'The M-Pesa PIN entered was incorrect.',
};

function mpesaFailureReason(resultCode, resultDesc) {
  const code = Number(resultCode);
  if (MPESA_FAILURES[code]) return MPESA_FAILURES[code];
  const desc = String(resultDesc ?? '').trim().slice(0, 200);
  return desc ? `M-Pesa reported: ${desc}` : 'M-Pesa reported that the payment was not completed.';
}

async function findDonation(id) {
  const rows = await query('SELECT * FROM donations WHERE id = ?', [id]);
  return rows[0] ?? null;
}

// Access rules: the signed-in owner, or a guest holding the receipt token.
function canAccessDonation(donation, req) {
  if (req.user && donation.user_id === req.user.id) return true;
  const token = (req.query.token ?? '').toString().trim();
  if (token && donation.receipt_token_hash && sha256hex(token) === donation.receipt_token_hash) return true;
  return false;
}

async function loadOwnedDonation(req) {
  const donation = await findDonation(req.params.id);
  if (!donation || !canAccessDonation(donation, req))
    throw new ApiError(404, 'We could not find that gift record.', 'NOT_FOUND');
  return donation;
}

function startedGift(donation, extra = {}) {
  const { receiptToken, ...rest } = extra;
  const gift = { donation: donationToApi(donation), token: undefined, checkoutUrl: donation.checkout_url ?? null, ...rest };
  // The guest receipt token is returned only at creation time; it is stored
  // hashed, so refresh keeps working only with the originally issued token.
  if (!donation.user_id && receiptToken) gift.token = receiptToken;
  return gift;
}

givingRouter.post(
  '/donations',
  asyncHandler(async (req, res) => {
    const amount = Number(req.body?.amount);
    const method = req.body?.method;
    const idempotencyKey = cleanText(req.body?.idempotencyKey, 80);
    const clientToken = cleanText(req.body?.clientToken, 200);

    if (!Number.isInteger(amount) || amount < config.giving.minimum || amount > config.giving.maximum)
      throw new ApiError(
        400,
        `Choose a whole amount between KES ${config.giving.minimum} and ${config.giving.maximum}.`,
        'AMOUNT_INVALID',
      );
    if (method !== 'mpesa' && method !== 'card')
      throw new ApiError(400, 'Choose M-Pesa or card to give.', 'METHOD_INVALID');
    if (!idempotencyKey)
      throw new ApiError(400, 'This gift could not be started safely. Please try again.', 'IDEMPOTENCY_REQUIRED');

    if (method === 'mpesa' && !config.giving.mpesa)
      throw new ApiError(400, 'M-Pesa giving is not available yet. Please check back soon.', 'GIVING_UNAVAILABLE');
    if (method === 'card' && !config.giving.card)
      throw new ApiError(400, 'Card giving is not available yet. Please check back soon.', 'GIVING_UNAVAILABLE');

    // Idempotency: the same attempt key always returns the same record.
    const existingRows = idempotencyKey
      ? await query('SELECT * FROM donations WHERE idempotency_key = ?', [idempotencyKey])
      : [];
    const existing = existingRows[0];
    if (existing) {
      const sameClient =
        (req.user && existing.user_id === req.user.id) ||
        (!req.user && clientToken && existing.client_token_hash === sha256hex(clientToken));
      if (!sameClient)
        throw new ApiError(409, 'This gift attempt already exists. Refresh it or start a new gift.', 'ATTEMPT_EXISTS');
      if (existing.status !== 'pending')
        throw new ApiError(
          409,
          'This gift is already completed. Check your payment messages before starting another gift.',
          'ATTEMPT_FINALISED',
        );
      return res.json(startedGift(existing));
    }

    const donationId = uuid();
    const now = nowIso();
    const amountCents = amount * 100;
    const receiptToken = randomToken(24);
    const donation = {
      id: donationId,
      user_id: req.user?.id ?? null,
      amount_cents: amountCents,
      currency: 'KES',
      method,
      status: 'pending',
      reference: null,
      idempotency_key: idempotencyKey,
      client_token_hash: clientToken ? sha256hex(clientToken) : null,
      receipt_token_hash: sha256hex(receiptToken),
      provider: null,
      provider_ref: null,
      checkout_url: null,
      failure_reason: null,
      ip: req.ip,
      created_at: now,
      updated_at: now,
    };

    if (method === 'mpesa') {
      const msisdn = normalizeKenyanPhone(req.body?.phone);
      if (!msisdn)
        throw new ApiError(400, 'Enter the Safaricom number to prompt, for example 0712 345 678.', 'PHONE_INVALID');
      donation.provider = 'mpesa';
      await exec(
        `INSERT INTO donations (id, user_id, amount_cents, currency, method, status, reference, idempotency_key,
          client_token_hash, receipt_token_hash, provider, provider_ref, checkout_url, failure_reason, ip, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [donation.id, donation.user_id, donation.amount_cents, donation.currency, donation.method, donation.status,
          donation.reference, donation.idempotency_key, donation.client_token_hash, donation.receipt_token_hash,
          donation.provider, donation.provider_ref, donation.checkout_url, donation.failure_reason, donation.ip,
          donation.created_at, donation.updated_at],
      );

      // STK Push. An uncertain response stays pending; refresh re-checks via STK query.
      try {
        const accessToken = await mpesaAccessToken();
        const timestamp = mpesaTimestamp();
        const password = Buffer.from(
          `${config.giving.mpesaShortcode}${config.giving.mpesaPasskey}${timestamp}`,
        ).toString('base64');
        const callbackUrl = `${config.appUrl}/api/v1/payments/mpesa/callback/${donationId}/${receiptToken}`;
        const stkResponse = await fetch(`${MPESA_BASE}/mpesa/stkpush/v1/processrequest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            BusinessShortCode: config.giving.mpesaShortcode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: config.giving.mpesaTransactionType,
            Amount: amount,
            PartyA: msisdn,
            PartyB: config.giving.mpesaShortcode,
            PhoneNumber: msisdn,
            CallBackURL: callbackUrl,
            AccountReference: 'BOH',
            TransactionDesc: 'Beacon of Hope gift',
          }),
          signal: AbortSignal.timeout(20000),
        });
        const stk = await stkResponse.json().catch(() => ({}));
        if (!stkResponse.ok || !stk?.CheckoutRequestID)
          throw new Error(stk?.errorMessage || `daraja stk ${stkResponse.status}`);
        await exec('UPDATE donations SET provider_ref = ?, updated_at = ? WHERE id = ?', [
          stk.CheckoutRequestID,
          nowIso(),
          donationId,
        ]);
        donation.provider_ref = stk.CheckoutRequestID;
        return res.json(
          startedGift(await findDonation(donationId), {
            receiptToken,
            message: 'Check your phone for the M-Pesa prompt and enter your PIN.',
          }),
        );
      } catch (error) {
        // Keep the record pending so the same idempotency key can retry safely.
        return res.json(
          startedGift(await findDonation(donationId), {
            receiptToken,
            message:
              'The M-Pesa prompt could not be sent just now. Use refresh in a minute; do not start another gift yet.',
          }),
        );
      }
    }

    // Card: Paystack hosted checkout.
    const email = cleanText(req.body?.email, 254).toLowerCase() || req.user?.email || '';
    if (!email)
      throw new ApiError(400, 'An email address is needed for the card receipt.', 'EMAIL_REQUIRED');
    donation.provider = 'paystack';
    await exec(
      `INSERT INTO donations (id, user_id, amount_cents, currency, method, status, reference, idempotency_key,
        client_token_hash, receipt_token_hash, provider, provider_ref, checkout_url, failure_reason, ip, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [donation.id, donation.user_id, donation.amount_cents, donation.currency, donation.method, donation.status,
        donation.reference, donation.idempotency_key, donation.client_token_hash, donation.receipt_token_hash,
        donation.provider, donation.provider_ref, donation.checkout_url, donation.failure_reason, donation.ip,
        donation.created_at, donation.updated_at],
    );

    try {
      const response = await fetch(`${PAYSTACK_BASE}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.giving.paystackSecretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          amount: amountCents,
          currency: 'KES',
          reference: donationId,
          // Card gifts only: without this Paystack shows every channel enabled
          // on the account (M-Pesa, Airtel Money…) inside the checkout.
          channels: ['card'],
          callback_url: `${config.appUrl}/api/v1/payments/paystack/return`,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.status !== true || !payload?.data?.authorization_url)
        throw new Error(payload?.message || `paystack init ${response.status}`);
      await exec('UPDATE donations SET checkout_url = ?, provider_ref = ?, updated_at = ? WHERE id = ?', [
        payload.data.authorization_url,
        // provider_ref holds the inline access_code for card gifts (Paystack's
        // real reference is the donation id). It keeps the webview flow able to
        // resume an unfinished payment without a schema migration.
        payload.data.access_code ?? null,
        nowIso(),
        donationId,
      ]);
      donation.checkout_url = payload.data.authorization_url;
      return res.json(
        startedGift(await findDonation(donationId), {
          receiptToken,
          accessCode: payload.data.access_code ?? null,
        }),
      );
    } catch (error) {
      return res.json(
        startedGift(await findDonation(donationId), {
          receiptToken,
          message: 'The card checkout could not open just now. Use refresh in a minute.',
        }),
      );
    }
  }),
);

// M-Pesa outcome via server-side STK query (never trust the callback alone).
async function confirmMpesa(donation) {
  if (!donation.provider_ref) return donation;
  try {
    const accessToken = await mpesaAccessToken();
    const timestamp = mpesaTimestamp();
    const password = Buffer.from(
      `${config.giving.mpesaShortcode}${config.giving.mpesaPasskey}${timestamp}`,
    ).toString('base64');
    const response = await fetch(`${MPESA_BASE}/mpesa/stkpushquery/v1/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BusinessShortCode: config.giving.mpesaShortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: donation.provider_ref,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => ({}));
    const resultCode = Number(payload?.ResultCode);
    const desc = String(payload?.ResultDesc ?? '').toLowerCase();
    // Daraja reports a request still in progress as an API error
    // (errorCode 500.001.1001), as ResultCode 4999 ("still under processing",
    // verified live against the sandbox), or with a ResultDesc saying
    // processing. None is an outcome: stay pending and check again.
    if (payload?.errorCode || resultCode === 4999 || desc.includes('processing')) return donation;
    if (Number.isNaN(resultCode)) return donation; // stay pending on unreadable replies
    if (resultCode === 0) {
      await finalizeDonation(donation.id, 'success', donation.reference ?? donation.provider_ref, null);
    } else if (resultCode > 0) {
      // Any positive code is terminal (cancelled, insufficient funds, wrong
      // PIN, timeout…). The mapped reason tells the giver what happened.
      await finalizeDonation(donation.id, 'failed', null, mpesaFailureReason(resultCode, payload?.ResultDesc));
    }
    return await findDonation(donation.id);
  } catch {
    return donation; // provider unreachable: stay pending
  }
}

// Paystack outcome via transaction verify (exact reference, amount, currency, status).
async function confirmPaystack(donation) {
  if (!donation.id) return donation;
  try {
    // initialize was called with reference = donation id; provider_ref holds
    // the inline access_code, never the reference.
    const reference = donation.id;
    const response = await fetch(`${PAYSTACK_BASE}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${config.giving.paystackSecretKey}` },
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => ({}));
    const data = payload?.data;
    if (!data) return donation;
    if (
      data.status === 'success' &&
      data.amount === donation.amount_cents &&
      data.currency === donation.currency
    ) {
      await finalizeDonation(donation.id, 'success', data.reference || reference, null);
    } else if (['failed', 'abandoned'].includes(data.status)) {
      await finalizeDonation(donation.id, 'failed', null, 'The card payment was not completed.');
    } else if (data.status === 'reversed') {
      await finalizeDonation(donation.id, 'reversed', null, 'The card payment was reversed.');
    }
    return await findDonation(donation.id);
  } catch {
    return donation;
  }
}

async function finalizeDonation(id, status, reference, failureReason) {
  const existing = await findDonation(id);
  if (!existing || existing.status === 'success' || existing.status === 'reversed') return;
  await exec(
    'UPDATE donations SET status = ?, reference = COALESCE(?, reference), failure_reason = ?, updated_at = ? WHERE id = ?',
    [status, reference, failureReason, nowIso(), id],
  );
}

// --- Reconciliation sweep ---
// Provider callbacks are not guaranteed to arrive (sandbox quirks, hosting
// firewalls, the app being closed): a payment can complete at Safaricom or
// Paystack while the record stays pending forever. Every 45s each pending
// donation with a provider ref is re-checked directly against its provider —
// the same confirmMpesa/confirmPaystack used by refresh — so a completed
// payment always lands. Gifts younger than 30s are skipped: the giver may
// still be mid-PIN and the app polls actively during that window.
const SWEEP_INTERVAL_MS = 45000;
const SWEEP_MIN_AGE_MS = 30000;
let sweeping = false;
async function sweepPendingDonations() {
  if (sweeping || (!config.giving.mpesa && !config.giving.card)) return;
  sweeping = true;
  try {
    const cutoff = new Date(Date.now() - SWEEP_MIN_AGE_MS).toISOString();
    const stale = await query(
      `SELECT * FROM donations WHERE status = 'pending' AND provider_ref IS NOT NULL
       AND created_at < ? ORDER BY created_at ASC LIMIT 20`,
      [cutoff],
    );
    if (stale.length) console.log(`[sweep] re-checking ${stale.length} pending donation(s)`);
    for (const donation of stale) {
      if (donation.method === 'mpesa' && config.giving.mpesa) await confirmMpesa(donation);
      else if (donation.method === 'card' && config.giving.card) await confirmPaystack(donation);
      const after = await findDonation(donation.id);
      if (after.status !== 'pending')
        console.log(`[sweep] ${donation.id.slice(0, 8)} → ${after.status}`);
    }
  } catch {
    // Unreachable provider or DB hiccup: the next tick retries.
  } finally {
    sweeping = false;
  }
}
export function startGivingSweep() {
  void sweepPendingDonations();
  setInterval(() => void sweepPendingDonations(), SWEEP_INTERVAL_MS);
}

// Manual re-check used by the admin dashboard: run the provider confirmation
// for one donation on demand and return the fresh record.
export async function recheckDonation(donationId) {
  const donation = await findDonation(donationId);
  if (!donation) return null;
  if (donation.status !== 'pending') return donation;
  if (donation.method === 'mpesa' && config.giving.mpesa) return confirmMpesa(donation);
  if (donation.method === 'card' && config.giving.card) return confirmPaystack(donation);
  return donation;
}

givingRouter.post(
  '/donations/:id/refresh',
  asyncHandler(async (req, res) => {
    const donation = await loadOwnedDonation(req);
    if (donation.status !== 'pending') return res.json(donationToApi(donation));
    let updated = donation;
    if (donation.method === 'mpesa' && config.giving.mpesa) updated = await confirmMpesa(donation);
    if (donation.method === 'card' && config.giving.card) updated = await confirmPaystack(donation);
    const payload = donationToApi(updated);
    // An unfinished card gift stays resumable: hand back the inline access
    // code and hosted checkout URL while the payment is still open.
    if (payload.status === 'pending' && payload.method === 'card') {
      payload.accessCode = updated.provider_ref ?? null;
      payload.checkoutUrl = updated.checkout_url ?? null;
    }
    res.json(payload);
  }),
);

givingRouter.get(
  '/donations/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await query(
      'SELECT * FROM donations WHERE user_id = ? ORDER BY created_at DESC LIMIT 200',
      [req.user.id],
    );
    res.json(rows.map(donationToApi));
  }),
);

// --- M-Pesa callback: verify the transaction id, then confirm via STK query ---
paymentRouter.post(
  '/payments/mpesa/callback/:id/:receiptToken',
  asyncHandler(async (req, res) => {
    const donation = await findDonation(req.params.id);
    if (
      donation &&
      donation.status === 'pending' &&
      sha256hex(req.params.receiptToken) === donation.receipt_token_hash
    ) {
      const body = typeof req.body === 'object' && req.body ? req.body : {};
      const resultCode = Number(body?.ResultCode);
      if (Number.isFinite(resultCode) && resultCode > 0) {
        // Terminal failure reported by Safaricom: record the real reason now.
        // A refresh re-check can still correct a wrong verdict later, because
        // finalizeDonation refuses only success/reversed.
        await finalizeDonation(donation.id, 'failed', null, mpesaFailureReason(resultCode, body?.ResultDesc));
      } else {
        // Success or still-processing: re-confirm through Daraja before
        // trusting any callback content.
        await confirmMpesa(donation);
      }
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }),
);

// --- Paystack webhook: raw-body HMAC verification ---
paymentRouter.post(
  '/payments/paystack/webhook',
  asyncHandler(async (req, res) => {
    const raw = req.body; // Buffer (kept raw via express.raw on this route)
    const secret = config.giving.paystackWebhookSecret || config.giving.paystackSecretKey;
    const handled = () => res.status(200).json({ received: true });
    if (!raw || !secret || !config.giving.card) return handled();

    const signatureHeader =
      (req.headers['paystack-signature'] || req.headers['x-paystack-signature'] || '').toString();
    const bodyText = raw.toString('utf8');
    const { createHmac } = await import('node:crypto');
    let valid = false;
    const modern = signatureHeader.match(/t=(\d+),v1=([0-9a-f]+)/i);
    if (config.giving.paystackWebhookSecret && modern) {
      const ageOk = Math.abs(Date.now() / 1000 - Number(modern[1])) < 300;
      const expected = createHmac('sha512', config.giving.paystackWebhookSecret)
        .update(`${modern[1]}.${bodyText}`)
        .digest('hex');
      valid = ageOk && expected === modern[2].toLowerCase();
    } else if (!config.giving.paystackWebhookSecret && signatureHeader) {
      const expected = createHmac('sha512', config.giving.paystackSecretKey).update(bodyText).digest('hex');
      valid = expected === signatureHeader.toLowerCase();
    }
    if (!valid) return res.status(400).json({ error: 'Invalid signature.' });

    let event;
    try {
      event = JSON.parse(bodyText);
    } catch {
      return res.status(400).json({ error: 'Invalid payload.' });
    }
    if (event?.event === 'charge.success' && event?.data?.reference) {
      const donation = await findDonation(event.data.reference);
      if (donation && donation.status === 'pending' && config.giving.card) {
        await confirmPaystack(donation);
      }
    }
    return handled();
  }),
);

// Browser redirect target after hosted checkout. Never marks anything successful.
paymentRouter.get('/payments/paystack/return', (_req, res) => {
  res
    .status(200)
    .type('html')
    .send(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Beacon of Hope</title><body style="font-family:sans-serif;text-align:center;padding:3rem">' +
        '<h1>Thank you.</h1><p>Your payment is being confirmed. You can close this window.</p></body>',
    );
});
