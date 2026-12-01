// AI reflection assistance via DeepSeek.
// - GET  /ai/access  — remaining trial uses, entitlement, daily allowance.
// - POST /ai/assist  — summarize/questions on reader-provided note text.
// Trial uses are reserved atomically BEFORE the upstream request and restored
// when that request fails. The daily limit counts attempts, including failures.
import { Router } from 'express';
import { exec, query, tx } from './db.js';
import { config } from './config.js';
import { requireAuth } from './auth.js';
import {
  ApiError,
  asyncHandler,
  cleanText,
  nowIso,
  utcDateToday,
} from './util.js';

const FREE_TOTAL = 5;
const MONTHLY_PRICE = 150;

export const aiRouter = Router();

async function freeUseRow(userId) {
  const rows = await query('SELECT used FROM ai_free_uses WHERE user_id = ?', [userId]);
  return rows[0] ?? { used: 0 };
}

async function dailyAttempts(userId) {
  const rows = await query('SELECT attempts FROM ai_usage WHERE user_id = ? AND day = ?', [
    userId,
    utcDateToday(),
  ]);
  return rows[0]?.attempts ?? 0;
}

async function entitlementFor(userId) {
  const rows = await query('SELECT paid_until, note FROM ai_entitlements WHERE user_id = ?', [userId]);
  return rows[0] ?? null;
}

export async function accessSnapshot(user) {
  const staff = user.role === 'editor' || user.role === 'admin';
  const [free, attempts, entitlement] = await Promise.all([
    freeUseRow(user.id),
    dailyAttempts(user.id),
    entitlementFor(user.id),
  ]);
  const freeUsed = Math.min(free.used, FREE_TOTAL);
  const entitlementActive = Boolean(entitlement?.paid_until && entitlement.paid_until > nowIso());
  return {
    freeTotal: FREE_TOTAL,
    freeUsed,
    freeRemaining: FREE_TOTAL - freeUsed,
    active: staff || entitlementActive || freeUsed < FREE_TOTAL,
    staff,
    paidUntil: entitlement?.paid_until ?? null,
    monthlyPrice: MONTHLY_PRICE,
    currency: 'KES',
    dailyLimit: config.ai.dailyLimit,
    dailyRemaining: Math.max(0, config.ai.dailyLimit - attempts),
    billingAvailable: false,
    aiEnabled: config.ai.enabled,
  };
}

aiRouter.get(
  '/ai/access',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await accessSnapshot(req.user));
  }),
);

function systemPrompt(action, language) {
  const languageRule =
    language === 'sw'
      ? 'Write the response in natural, warm Kiswahili.'
      : 'Write the response in natural, warm English.';
  if (action === 'questions')
    return [
      'You help a reader reflect on a passage from their personal devotional notes.',
      'Offer 3 to 5 gentle, open-ended reflection questions grounded ONLY in the text the reader provides.',
      'Never invent Bible content beyond the text. Keep it encouraging and non-judgmental.',
      languageRule,
      'Return the questions as short lines, without numbering prefixes like "1.".',
    ].join(' ');
  return [
    'You help a reader reflect on a passage from their personal devotional notes.',
    'Write a brief, warm summary (3-5 sentences) grounded ONLY in the text the reader provides.',
    'Never invent Bible content beyond the text. Keep it encouraging and non-judgmental.',
    languageRule,
  ].join(' ');
}

async function reserveDailyAttempt(api, userId) {
  const rows = await api.query('SELECT attempts FROM ai_usage WHERE user_id = ? AND day = ?', [
    userId,
    utcDateToday(),
  ]);
  if (rows.length) {
    await api.exec('UPDATE ai_usage SET attempts = attempts + 1 WHERE user_id = ? AND day = ?', [
      userId,
      utcDateToday(),
    ]);
    return rows[0].attempts + 1;
  }
  await api.exec(
    'INSERT INTO ai_usage (user_id, day, attempts) VALUES (?, ?, 1)',
    [userId, utcDateToday()],
  );
  return 1;
}

// Returns true when a free use was reserved (reader without entitlement).
async function reserveFreeUse(api, user) {
  if (user.role !== 'user') return false;
  const entitlement = await api.query('SELECT paid_until FROM ai_entitlements WHERE user_id = ?', [user.id]);
  if (entitlement[0]?.paid_until && entitlement[0].paid_until > nowIso()) return false;
  const reserved = await api.exec(
    'UPDATE ai_free_uses SET used = used + 1, updated_at = ? WHERE user_id = ? AND used < ?',
    [nowIso(), user.id, FREE_TOTAL],
  );
  if (reserved.changes > 0) return true;
  // No counter row yet: create it atomically from a fresh read inside the tx.
  const rows = await api.query('SELECT used FROM ai_free_uses WHERE user_id = ?', [user.id]);
  if (rows.length) return false;
  await api.exec('INSERT INTO ai_free_uses (user_id, used, updated_at) VALUES (?, 1, ?)', [user.id, nowIso()]);
  return true;
}

async function restoreFreeUse(userId) {
  try {
    await exec(
      'UPDATE ai_free_uses SET used = CASE WHEN used > 0 THEN used - 1 ELSE 0 END, updated_at = ? WHERE user_id = ?',
      [nowIso(), userId],
    );
  } catch {
    /* best-effort restore */
  }
}

async function callDeepSeek(action, text, language) {
  const response = await fetch(`${config.ai.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.ai.apiKey}`,
    },
    body: JSON.stringify({
      model: config.ai.model,
      messages: [
        { role: 'system', content: systemPrompt(action, language) },
        { role: 'user', content: text },
      ],
      temperature: 0.6,
      max_tokens: 700,
      stream: false,
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error(`upstream ${response.status}`);
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty completion');
  return content.trim();
}

aiRouter.post(
  '/ai/assist',
  requireAuth,
  asyncHandler(async (req, res) => {
    const action = req.body?.action;
    const language = req.body?.language === 'sw' ? 'sw' : 'en';
    const text = cleanText(req.body?.text, config.ai.textLimit);
    if (action !== 'summarize' && action !== 'questions')
      throw new ApiError(400, 'Choose a supported AI action.', 'AI_ACTION_INVALID');
    if (!req.body?.consent)
      throw new ApiError(400, 'AI assistance needs your explicit consent before sending text.', 'AI_CONSENT_REQUIRED');
    if (!text) throw new ApiError(400, 'Select or write the text you would like help with.', 'AI_TEXT_REQUIRED');

    if (!config.ai.enabled)
      throw new ApiError(503, 'AI assistance is not available yet. Your notes stay fully usable offline.', 'AI_DISABLED');

    // Daily attempt counter counts every attempt (including failures).
    const attempts = await tx((api) => reserveDailyAttempt(api, req.user.id));
    if (attempts > config.ai.dailyLimit)
      throw new ApiError(
        429,
        'You have reached the daily AI request limit. Please try again tomorrow.',
        'AI_DAILY_LIMIT',
      );

    // Free trial uses apply to reader accounts without an active entitlement.
    let usedFree = false;
    if (req.user.role === 'user') {
      const snapshot = await accessSnapshot(req.user);
      const entitled = Boolean(snapshot.paidUntil && snapshot.paidUntil > nowIso());
      if (!entitled && snapshot.freeRemaining <= 0)
        throw new ApiError(
          402,
          'Your free AI uses are finished. Continue with the monthly plan to keep using AI assistance.',
          'AI_PLAN_REQUIRED',
        );
    }

    try {
      usedFree = await tx((api) => reserveFreeUse(api, req.user));
      const completion = await callDeepSeek(action, text, language);
      res.json({ text: completion });
    } catch (error) {
      if (usedFree) await restoreFreeUse(req.user.id);
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        502,
        'AI assistance is unavailable right now. Your free uses are untouched — please try again.',
        'AI_UNAVAILABLE',
      );
    }
  }),
);
