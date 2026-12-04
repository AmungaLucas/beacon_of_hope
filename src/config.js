// Configuration: environment variables with safe defaults.
import { loadEnvFile } from './env-file.js';

const fileEnv = loadEnvFile();
const get = (name) => process.env[name] ?? fileEnv[name] ?? '';

function int(name, fallback) {
  const value = Number.parseInt(get(name), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const dialect = (get('DB_DIALECT') || 'mysql').toLowerCase() === 'sqlite' ? 'sqlite' : 'mysql';

const env = {
  appUrl: (get('APP_URL') || '').replace(/\/+$/, ''),
  buildId: get('BUILD_ID') || 'beacon-mobile-api-1',
  nodeEnv: get('NODE_ENV') || 'production',
  corsOrigins: (get('CORS_ORIGINS') || '*')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),

  db: {
    dialect,
    host: get('DB_HOST') || 'localhost',
    port: int('DB_PORT', 3306),
    user: get('DB_USER') || '',
    password: get('DB_PASSWORD') || '',
    database: get('DB_NAME') || '',
    sqlitePath: get('SQLITE_PATH') || './data/beacon.sqlite',
  },

  sessionDays: int('SESSION_DAYS', 7),

  giving: {
    minimum: int('GIVING_MINIMUM', 10),
    maximum: int('GIVING_MAXIMUM', 50000),
    mpesa: Boolean(
      get('MPESA_CONSUMER_KEY') && get('MPESA_CONSUMER_SECRET') && get('MPESA_SHORTCODE') && get('MPESA_PASSKEY'),
    ),
    mpesaEnv: get('MPESA_ENV') || 'sandbox',
    mpesaConsumerKey: get('MPESA_CONSUMER_KEY'),
    mpesaConsumerSecret: get('MPESA_CONSUMER_SECRET'),
    mpesaShortcode: get('MPESA_SHORTCODE'),
    mpesaPasskey: get('MPESA_PASSKEY'),
    mpesaTransactionType: get('MPESA_TRANSACTION_TYPE') || 'CustomerPayBillOnline',
    card: Boolean(get('PAYSTACK_SECRET_KEY')),
    paystackSecretKey: get('PAYSTACK_SECRET_KEY'),
    paystackWebhookSecret: get('PAYSTACK_WEBHOOK_SECRET'),
  },

  rate: {
    // Sign-ups per IP per window; the contract suite raises it for its temp users.
    registerPerWindow: int('AUTH_REGISTER_LIMIT', 10),
  },

  ai: {
    enabled: Boolean(get('DEEPSEEK_API_KEY')),
    apiKey: get('DEEPSEEK_API_KEY'),
    baseUrl: (get('DEEPSEEK_BASE_URL') || 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: get('DEEPSEEK_MODEL') || 'deepseek-chat',
    dailyLimit: int('AI_DAILY_LIMIT', 10),
    textLimit: int('AI_TEXT_LIMIT', 8000),
  },

  cookieSecure: ['auto', 'true', 'false'].includes(get('COOKIE_SECURE'))
    ? get('COOKIE_SECURE')
    : 'auto',

  // Shared secret for the ministry admin dashboard (/admin). Left empty, the
  // admin endpoints answer 404 so they never reveal that they exist.
  adminToken: get('ADMIN_TOKEN') || '',

  // Daily autofill cron (POST /api/v1/studio/devotionals/autofill with the
  // x-cron-secret header). Empty disables the cron path; admins can still call
  // it from the dashboard.
  cronSecret: get('CRON_SECRET') || '',

  // Bible delivery. The API.BIBLE key stays server-side; passages are cached
  // in the bible_cache table so the API is never on the critical path.
  // The app reads offline open-source bibles (KJV English, Biblica Neno
  // Swahili) from its own bundle; the translations below stream online via
  // API.BIBLE. `msg` stays disabled (no bible id) until The Message is
  // provisioned for this API.BIBLE key — then set API_BIBLE_MSG_ID.
  bible: {
    apiKey: get('API_BIBLE_KEY'),
    baseUrl: (get('API_BIBLE_BASE_URL') || 'https://rest.api.bible').replace(/\/+$/, ''),
    versions: {
      appniv: {
        bibleId: get('API_BIBLE_BIBLE_ID') || '78a9f6124f344018-01', // NIV 2011
        name: 'App NIV',
        copyright:
          'Scripture taken from the New International Version®, NIV®. © 1973, 2011 by Biblica, Inc. Used with permission. Served via API.BIBLE.',
      },
      msg: {
        bibleId: get('API_BIBLE_MSG_ID') || '', // provision The Message on API.BIBLE first
        name: 'The Message',
        copyright:
          'The Message (MSG). Copyright © 1993, 2002, 2018 by Eugene H. Peterson. Served via API.BIBLE.',
      },
    },
  },

  // WhatsApp broadcast gateway. Meta's Cloud API cannot post to normal
  // groups, so publishes go through a webhook gateway (hosted service or a
  // self-hosted bridge). Unset = broadcasts are queued but never sent.
  whatsapp: {
    webhookUrl: (get('WHATSAPP_WEBHOOK_URL') || '').trim(),
    apiToken: get('WHATSAPP_API_TOKEN') || '',
    groupJid: (get('WHATSAPP_GROUP_JID') || '').trim(),
  },
};

export const config = env;
export const isProduction = env.nodeEnv === 'production';
