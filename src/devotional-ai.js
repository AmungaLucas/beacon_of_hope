// Devotional drafting with the same DeepSeek account the app's AI assistant
// uses. Produces a bilingual draft the editor reviews before anything is
// saved — generation never writes to the database by itself.
import { config } from './config.js';

// Canonical Protestant canon, 66 books in reading order (matches the app's
// Bible book_id convention).
export const BOOKS = [
  'Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua', 'Judges', 'Ruth',
  '1 Samuel', '2 Samuel', '1 Kings', '2 Kings', '1 Chronicles', '2 Chronicles', 'Ezra', 'Nehemiah',
  'Esther', 'Job', 'Psalms', 'Proverbs', 'Ecclesiastes', 'Song of Songs', 'Isaiah', 'Jeremiah',
  'Lamentations', 'Ezekiel', 'Daniel', 'Hosea', 'Joel', 'Amos', 'Obadiah', 'Jonah', 'Micah', 'Nahum',
  'Habakkuk', 'Zephaniah', 'Haggai', 'Zechariah', 'Malachi', 'Matthew', 'Mark', 'Luke', 'John',
  'Acts', 'Romans', '1 Corinthians', '2 Corinthians', 'Galatians', 'Ephesians', 'Philippians',
  'Colossians', '1 Thessalonians', '2 Thessalonians', '1 Timothy', '2 Timothy', 'Titus', 'Philemon',
  'Hebrews', 'James', '1 Peter', '2 Peter', '1 John', '2 John', '3 John', 'Jude', 'Revelation',
];

export function bookName(bookId) {
  return BOOKS[Math.min(Math.max(bookId, 1), 66) - 1] ?? 'Psalms';
}

function generationPrompt({ bookId, chapter, verseStart, verseEnd, category, theme }) {
  const ref = `${bookName(bookId)} ${chapter}:${verseStart}${verseEnd > verseStart ? `-${verseEnd}` : ''}`;
  return [
    'You are the devotion writer for Beacon of Hope, a Christian ministry in Nairobi, Kenya.',
    'Write a complete daily devotional for the passage ' + ref + '.',
    category ? `Category: ${category}.` : '',
    theme ? `Theme or direction from the editor: ${theme}.` : 'Choose a theme the passage itself suggests.',
    '',
    'Rules:',
    '- Be warm, pastoral and hopeful; write for ordinary believers, not scholars.',
    '- Stay faithful to the passage; do not invent other scripture stories.',
    '- English must be natural Kenyan English; Kiswahili must be natural, not a word-for-word translation.',
    '- reflection: 140-200 words. application: 60-110 words. prayer: 40-70 words. question: one open question (max 25 words).',
    '- subtitle: one encouraging line (max 12 words). title: max 8 words.',
    '',
    'Reply with ONLY a JSON object, no markdown, exactly this shape:',
    '{"en":{"title":"","subtitle":"","reflection":"","application":"","prayer":"","question":""},',
    ' "sw":{"title":"","subtitle":"","reflection":"","application":"","prayer":"","question":""}}',
  ]
    .filter(Boolean)
    .join('\n');
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no json in completion');
  return JSON.parse(text.slice(start, end + 1));
}

const FIELDS = ['title', 'subtitle', 'reflection', 'application', 'prayer', 'question'];

function normalizeDraft(payload) {
  const out = { en: {}, sw: {} };
  for (const lang of ['en', 'sw']) {
    const source = payload?.[lang];
    if (!source || typeof source !== 'object') throw new Error(`missing ${lang} block`);
    for (const field of FIELDS) {
      const value = typeof source[field] === 'string' ? source[field].trim() : '';
      if (!value) throw new Error(`empty ${lang}.${field}`);
      out[lang][field] = value;
    }
  }
  return out;
}

export async function generateDevotionalDraft(input) {
  if (!config.ai.enabled) throw new Error('AI is not configured on this server');
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await callOnce(input);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function callOnce(input) {
  const response = await fetch(`${config.ai.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.ai.apiKey}`,
    },
    body: JSON.stringify({
      model: config.ai.model,
      messages: [
        { role: 'system', content: 'You write faithful, warm daily devotions and always reply with valid JSON only.' },
        { role: 'user', content: generationPrompt(input) },
      ],
      temperature: 0.7,
      // The model spends output tokens on hidden reasoning before the JSON;
      // a bilingual devotion needs a generous ceiling or content comes back
      // empty with finish_reason "length".
      max_tokens: 6000,
      response_format: { type: 'json_object' },
      stream: false,
    }),
    // Reasoning models can take over two minutes for a bilingual devotion.
    signal: AbortSignal.timeout(240000),
  });
  if (!response.ok) throw new Error(`upstream ${response.status}`);
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    const finish = payload?.choices?.[0]?.finish_reason;
    throw new Error(finish === 'length' ? 'the writer ran out of room' : 'empty completion');
  }
  return normalizeDraft(extractJson(content));
}
