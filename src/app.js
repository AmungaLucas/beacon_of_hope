// Express application assembly. API lives under /api/v1; everything else gets a
// JSON 404 (never an HTML page, so the mobile client never misreads a web page).
import express from 'express';
import { attachUser, requestLimiter } from './auth.js';
import { publicRouter } from './public-routes.js';
import { authRouter } from './auth.js';
import { aiRouter } from './ai.js';
import { notesRouter } from './notes.js';
import { thoughtsRouter } from './thoughts.js';
import { memberRouter } from './journey.js';
import { givingRouter, paymentRouter } from './giving.js';
import { studioRouter } from './studio.js';
import { whatsappRouter } from './whatsapp.js';
import { adminRouter } from './admin.js';
import { config } from './config.js';
import { ApiError } from './util.js';
import { fileURLToPath } from 'node:url';
import { join as joinPath } from 'node:path';
import { homedir } from 'node:os';
import { statSync } from 'node:fs';

function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin) {
    const allowAll = config.corsOrigins.includes('*');
    const allowed = allowAll || config.corsOrigins.includes(origin);
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', allowAll ? origin : origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}

export async function createApp() {
  // The schema always matches the deployed code: runMigrations is idempotent
  // and initDb() has already connected, so applying it at boot makes a
  // forgotten `npm run migrate` after a deploy harmless.
  const db = await import('./db.js');
  const { runMigrations } = await import('./migrate.js');
  await runMigrations(db.query, db.exec);
  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  // The Paystack webhook must see the exact raw bytes it signs; every other
  // route parses JSON normally.
  app.use('/api/v1/payments/paystack/webhook', express.raw({ type: '*/*', limit: '256kb' }));
  app.use(express.json({ limit: '256kb' }));

  app.use(corsMiddleware);
  app.use('/api/v1', requestLimiter(400), attachUser);

  app.use('/api/v1', publicRouter);
  app.use('/api/v1', authRouter);
  app.use('/api/v1', aiRouter);
  app.use('/api/v1/notes', notesRouter);
  app.use('/api/v1', thoughtsRouter);
  app.use('/api/v1', memberRouter);
  app.use('/api/v1', givingRouter);
  app.use('/api/v1', paymentRouter);
  app.use('/api/v1/studio', studioRouter);
  app.use('/api/v1/studio', whatsappRouter);
  app.use('/api/v1', adminRouter);

  // The standalone Studio authenticates API requests with a staff session.
  app.get(['/admin', '/admin/', '/admin.html'], (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(fileURLToPath(new URL('../public/admin.html', import.meta.url)));
  });

  // The full Console — a zero-build single-page dashboard over every module
  // this API serves. Same staff-session model as /admin; the two stay live in
  // parallel so the team can migrate gradually.
  app.get(['/console', '/console/', '/console.html'], (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(fileURLToPath(new URL('../public/console.html', import.meta.url)));
  });

  // Live WhatsApp bot pairing QR. The bot rewrites ~/whatsapp-bot/qr.png until
  // it is linked, so this always serves the freshest code (a WhatsApp QR only
  // stays scannable for a short window). 404s cleanly once paired.
  app.get('/qr-live.png', (_req, res) => {
    const qrPath = joinPath(homedir(), 'whatsapp-bot', 'qr.png');
    try {
      statSync(qrPath);
      res.sendFile(qrPath);
    } catch {
      res.status(404).json({ error: 'QR not available (bot paired or not running).' });
    }
  });

  app.get('/', (_req, res) => {
    res.json({
      service: 'beacon-of-hope-api',
      apiVersion: 1,
      build: config.buildId,
      endpoints: '/api/v1/health',
    });
  });

  app.use((req, _res, next) => {
    next(new ApiError(404, 'This endpoint does not exist.', 'NOT_FOUND'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, _next) => {
    const status = error instanceof ApiError ? error.status : error?.status ?? 500;
    const message =
      error instanceof ApiError || error?.status
        ? error.message || 'The request could not be completed.'
        : 'Something went wrong on our side. Please try again.';
    const code = error?.code && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'SERVER_ERROR';
    if (status >= 500) console.error('[api]', error?.stack || error);
    res.status(status).json({ error: message, code });
  });

  return app;
}
