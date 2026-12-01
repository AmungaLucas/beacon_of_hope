// Admin API — overview, payment re-checks. Reached two ways: the ops shared
// secret in ADMIN_TOKEN (`Authorization: Bearer <token>`, for scripts and the
// owner's fallback), or a normal studio session of an administrator (the
// /admin dashboard signs in with email + password). Editors do not qualify —
// their workspace is limited to editorial content.
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { query } from './db.js';
import { config } from './config.js';
import { recheckDonation } from './giving.js';
import { ApiError, asyncHandler } from './util.js';

function adminSecret() {
  return config.adminToken || '';
}

function requireAdmin(req, _res, next) {
  // Signed-in administrator (session cookie or Bearer session token).
  if (req.user?.role === 'admin') return next();
  const secret = adminSecret();
  if (!secret) return next(new ApiError(404, 'This endpoint does not exist.', 'NOT_FOUND'));
  const header = (req.headers.authorization || '').toString();
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const ok =
    given.length === secret.length &&
    timingSafeEqual(Buffer.from(given), Buffer.from(secret));
  if (!ok) return next(new ApiError(401, 'Admin sign-in required.', 'ADMIN_AUTH'));
  next();
}

export const adminRouter = Router();
adminRouter.use('/admin', requireAdmin);

// --- Overview: the numbers the ministry actually runs on ---
adminRouter.get(
  '/admin/overview',
  asyncHandler(async (_req, res) => {
    const giving = await query(
      `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount_cents),0) AS cents
       FROM donations GROUP BY status`,
    );
    const byStatus = Object.fromEntries(giving.map((r) => [r.status, r]));
    const today = new Date().toISOString().slice(0, 10);
    const weekCutoff = new Date(Date.now() - 7 * 86400000).toISOString();
    const todayRow = await query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents),0) AS cents
       FROM donations WHERE status='success' AND created_at >= ?`,
      [today],
    );
    const weekRow = await query(
      `SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents),0) AS cents
       FROM donations WHERE status='success' AND created_at >= ?`,
      [weekCutoff],
    );
    const counts = await query(
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM devotionals) AS devotionals,
        (SELECT COUNT(*) FROM inspirations) AS inspirations,
        (SELECT COUNT(*) FROM notes) AS notes,
        (SELECT COUNT(*) FROM donations WHERE status='pending') AS pending`,
    );
    res.json({
      donations: {
        success: pack(byStatus.success),
        failed: pack(byStatus.failed),
        pending: pack(byStatus.pending),
        reversed: pack(byStatus.reversed),
        today: pack(todayRow[0]),
        last7days: pack(weekRow[0]),
      },
      content: {
        users: counts[0]?.users ?? 0,
        devotionals: counts[0]?.devotionals ?? 0,
        inspirations: counts[0]?.inspirations ?? 0,
        notes: counts[0]?.notes ?? 0,
      },
      sweep: { enabled: Boolean(config.giving.mpesa || config.giving.card) },
    });
  }),
);

// --- Donations: latest first, joined with the giver's email when known ---
adminRouter.get(
  '/admin/donations',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const rows = await query(
      `SELECT d.id, d.amount_cents, d.currency, d.method, d.status, d.reference,
              d.provider, d.failure_reason, d.created_at, d.updated_at, u.email
       FROM donations d LEFT JOIN users u ON u.id = d.user_id
       ORDER BY d.created_at DESC LIMIT ?`,
      [limit],
    );
    res.json(
      rows.map((r) => ({
        id: r.id,
        amount: r.amount_cents,
        currency: r.currency,
        method: r.method,
        status: r.status,
        reference: r.reference,
        provider: r.provider,
        failureReason: r.failure_reason,
        giverEmail: r.email,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    );
  }),
);

// --- Users: who is on the platform and what they have given ---
adminRouter.get(
  '/admin/users',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const rows = await query(
      `SELECT u.id, u.name, u.email, u.role, u.created_at,
              (SELECT COUNT(*) FROM donations d WHERE d.user_id = u.id) AS gifts,
              (SELECT COALESCE(SUM(amount_cents),0) FROM donations d
                WHERE d.user_id = u.id AND d.status = 'success') AS given_cents
       FROM users u ORDER BY u.created_at DESC LIMIT ?`,
      [limit],
    );
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        createdAt: r.created_at,
        gifts: r.gifts,
        givenCents: r.given_cents,
      })),
    );
  }),
);

// --- Re-check one donation against its provider right now ---
adminRouter.post(
  '/admin/donations/:id/recheck',
  asyncHandler(async (req, res) => {
    const updated = await recheckDonation(req.params.id);
    if (!updated) throw new ApiError(404, 'That gift record was not found.', 'NOT_FOUND');
    res.json({
      id: updated.id,
      status: updated.status,
      reference: updated.reference,
      failureReason: updated.failure_reason,
      updatedAt: updated.updated_at,
    });
  }),
);

function pack(row) {
  return { count: row?.count ?? 0, cents: row?.cents ?? 0 };
}
