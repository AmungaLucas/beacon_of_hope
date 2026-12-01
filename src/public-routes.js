// Public endpoints: health, giving configuration, devotionals, inspirations.
import { Router } from 'express';
import { query, dbDialect } from './db.js';
import { config } from './config.js';
import {
  ApiError,
  asyncHandler,
  clampInt,
  devotionalToApi,
  inspirationToApi,
  likePattern,
  nairobiDayBounds,
  nowIso,
} from './util.js';

export const publicRouter = Router();

// --- Health ---
publicRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    res.json({
      service: 'beacon-of-hope-api',
      apiVersion: 1,
      client: 'mobile',
      build: config.buildId,
      time: nowIso(),
    });
  }),
);

publicRouter.get(
  '/health/database',
  asyncHandler(async (_req, res) => {
    try {
      await query('SELECT 1 AS ok');
      res.json({ status: 'connected', dialect: dbDialect });
    } catch (error) {
      res.status(503).json({ status: 'unavailable', error: 'The database is not reachable.' });
    }
  }),
);

publicRouter.get(
  '/health/ready',
  asyncHandler(async (_req, res) => {
    try {
      const rows = await query('SELECT id FROM users LIMIT 1');
      res.json({ status: 'ready', dialect: dbDialect, build: config.buildId, migrations: rows ? 'applied' : 'pending' });
    } catch {
      res.status(503).json({ status: 'not-ready', error: 'The database schema is not ready. Run npm run migrate.' });
    }
  }),
);

// --- Giving capabilities (no merchant secrets ever leave the server) ---
publicRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    res.json({
      giving: {
        mpesa: config.giving.mpesa,
        card: config.giving.card,
        minimum: config.giving.minimum,
        maximum: config.giving.maximum,
      },
      ai: { enabled: config.ai.enabled },
    });
  }),
);

// --- Devotionals (published and due only) ---
function publishedDevotionalWhere(params) {
  return {
    where: "status = 'published' AND publish_at IS NOT NULL AND publish_at <= ?",
    params: [nowIso()],
  };
}

publicRouter.get(
  '/devotionals',
  asyncHandler(async (_req, res) => {
    const { where, params } = publishedDevotionalWhere();
    const rows = await query(
      `SELECT * FROM devotionals WHERE ${where} ORDER BY publish_at DESC, created_at DESC LIMIT 60`,
      params,
    );
    res.json(rows.map(devotionalToApi));
  }),
);

publicRouter.get(
  '/devotionals/archive',
  asyncHandler(async (req, res) => {
    const conditions = ["status = 'published'", 'publish_at IS NOT NULL', 'publish_at <= ?'];
    const params = [nowIso()];

    const q = (req.query.q ?? '').toString().trim().slice(0, 100);
    if (q) {
      const pattern = likePattern(q);
      conditions.push("(title_en LIKE ? ESCAPE '\\' OR title_sw LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    const from = (req.query.from ?? '').toString().slice(0, 10);
    const to = (req.query.to ?? '').toString().slice(0, 10);
    if (from) {
      const bounds = nairobiDayBounds(from);
      if (bounds) {
        conditions.push('publish_at >= ?');
        params.push(bounds.start);
      }
    }
    if (to) {
      const bounds = nairobiDayBounds(to);
      if (bounds) {
        conditions.push('publish_at < ?');
        params.push(bounds.end);
      }
    }

    const order = (req.query.order ?? 'newest').toString() === 'oldest' ? 'ASC' : 'DESC';
    const page = clampInt(req.query.page, 1, 10000, 1);
    const limit = clampInt(req.query.limit, 1, 60, 20);
    const offset = (page - 1) * limit;

    const totalRows = await query(`SELECT COUNT(*) AS total FROM devotionals WHERE ${conditions.join(' AND ')}`, params);
    const total = totalRows[0]?.total ?? 0;
    const rows = await query(
      `SELECT * FROM devotionals WHERE ${conditions.join(' AND ')} ORDER BY publish_at ${order}, created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json({
      items: rows.map(devotionalToApi),
      page,
      limit,
      total,
      hasMore: offset + rows.length < total,
    });
  }),
);

publicRouter.get(
  '/devotionals/:id',
  asyncHandler(async (req, res) => {
    const { where, params } = publishedDevotionalWhere();
    const rows = await query(`SELECT * FROM devotionals WHERE id = ? AND ${where}`, [req.params.id, ...params]);
    if (!rows.length) throw new ApiError(404, 'This reading is not available.', 'NOT_FOUND');
    res.json(devotionalToApi(rows[0]));
  }),
);

// --- Inspirations (published and due only) ---
publicRouter.get(
  '/inspirations',
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT * FROM inspirations
        WHERE status = 'published' AND publish_at IS NOT NULL AND publish_at <= ?
        ORDER BY publish_at DESC, created_at DESC
        LIMIT 100`,
      [nowIso()],
    );
    res.json(rows.map(inspirationToApi));
  }),
);
