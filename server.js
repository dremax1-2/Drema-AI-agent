'use strict';
/*
 * Dremax AI Agent™ — backend
 * Zero-dependency Node.js (>=22.5) server: built-in http + node:sqlite + crypto.
 * The Gemini API key lives ONLY here, in a server environment variable.
 * It is never sent to the browser.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash';
const IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'dremax.db');
const PHONE_CALLS_CONFIGURED = process.env.ENABLE_PHONE_CALLS === '1' &&
  !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);

fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
  disabled INTEGER NOT NULL DEFAULT 0, daily_limit INTEGER,
  about TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New chat', mode TEXT NOT NULL DEFAULT 'chat',
  client_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL, attachment_name TEXT NOT NULL DEFAULT '',
  image_data TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS goals(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS calendar_items(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS clients(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, business TEXT NOT NULL DEFAULT '', tone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS client_entries(
  id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'note', text TEXT NOT NULL, due TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scheduled_calls(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', starts_at TEXT NOT NULL,
  recurrence TEXT NOT NULL DEFAULT 'none', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_log(
  id INTEGER PRIMARY KEY, user_id INTEGER, kind TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL);
`);

const now = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const DEFAULT_SETTINGS = {
  announcement: '',
  global_daily_limit: 100,
  features: { image: true, video: true, scheduled_calls: true, clients: true, registration: true }
};
function getSettings() {
  const row = db.prepare("SELECT value FROM settings WHERE key='app'").get();
  if (!row) return structuredClone(DEFAULT_SETTINGS);
  try { return { ...structuredClone(DEFAULT_SETTINGS), ...JSON.parse(row.value),
    features: { ...DEFAULT_SETTINGS.features, ...(JSON.parse(row.value).features || {}) } }; }
  catch { return structuredClone(DEFAULT_SETTINGS); }
}
function saveSettings(s) {
  db.prepare("INSERT INTO settings(key,value) VALUES('app',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(s));
}

/* ---------- passwords & sessions ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [, salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
const tokenHash = t => crypto.createHash('sha256').update(t).digest('hex');
function createSession(res, req, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 30 * 864e5).toISOString();
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(tokenHash(token), userId, expires);
  const secure = APP_URL.startsWith('https://') || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie',
    `dremax_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}`);
}
function currentUser(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)dremax_session=([a-f0-9]{64})/);
  if (!m) return null;
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?`).get(tokenHash(m[1]), now());
  if (!row || row.disabled) return null;
  return row;
}
const publicUser = u => u && ({ id: u.id, name: u.name, email: u.email, role: u.role,
  about: u.about, daily_limit: u.daily_limit, created_at: u.created_at });

/* Seed / promote the admin from environment variables (never a default password). */
(function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const pw = process.env.ADMIN_PASSWORD || '';
  if (!email || !pw) return;
  const existing = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!existing) {
    db.prepare('INSERT INTO users(name,email,pass_hash,role,created_at) VALUES(?,?,?,?,?)')
      .run(process.env.ADMIN_NAME || 'Admin', email, hashPassword(pw), 'admin', now());
    console.log(`[dremax] Admin account created for ${email}`);
  } else if (existing.role !== 'admin') {
    db.prepare("UPDATE users SET role='admin', disabled=0 WHERE id=?").run(existing.id);
    console.log(`[dremax] ${email} promoted to admin`);
  }
})();

/* ---------- tiny http helpers ---------- */
function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'microphone=(self), camera=()',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
      "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'"
  });
  res.end(data);
}
const fail = (res, status, error, code) => send(res, status, { error, ...(code ? { code } : {}) });
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('TOO_LARGE')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('BAD_JSON')); }
    });
    req.on('error', reject);
  });
}
/* simple in-memory rate limit: 120 API requests / minute / IP, 20 auth attempts / 10 min */
const buckets = new Map();
function rateLimited(key, max, windowMs) {
  const t = Date.now(); const arr = (buckets.get(key) || []).filter(x => t - x < windowMs);
  arr.push(t); buckets.set(key, arr);
  return arr.length > max;
}
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;

/* ---------- usage limits ---------- */
function usageToday(userId) {
  return db.prepare("SELECT COUNT(*) c FROM usage_log WHERE user_id=? AND substr(created_at,1,10)=? AND kind IN ('ai','image')")
    .get(userId, today()).c;
}
function checkLimit(user) {
  const s = getSettings();
  const limit = Math.min(s.global_daily_limit || 100, user.daily_limit ?? Infinity);
  return usageToday(user.id) < limit;
}
const logUsage = (userId, kind, detail = '') =>
  db.prepare('INSERT INTO usage_log(user_id,kind,detail,created_at) VALUES(?,?,?,?)').run(userId, kind, detail.slice(0, 200), now());

/* ---------- Gemini (server-side only) ---------- */
const MODE_PROMPTS = {
  chat: 'Help with study, business and everyday work. Do the work, do not just describe it.',
  code: 'You are a senior software engineer. Write complete, working, well-structured code. Explain briefly, ' +
    'handle errors and edge cases, and give exact run/test commands. For big tasks, break the work into clear steps.',
  seo: 'You are an SEO specialist. Give keyword intent, title/meta options within length limits, heading structure, ' +
    'internal-linking and content-gap ideas, and a practical action list. Never guarantee rankings. Flag facts that need live checking.',
  fiverr: 'You are a Fiverr/Upwork growth and client-communication specialist. Research-style analysis: niche demand, ' +
    'gig title/tags/packages, pricing logic, proposal and buyer-message replies that are warm, specific and persuasive. Never invent live marketplace statistics; say what to check.',
  grammar: 'You are an editor writing to Wikipedia-standard English: clear, neutral, precise, correct grammar and punctuation. ' +
    'When correcting, show the corrected version first, then a short list of what changed and why.',
  image: 'You are a visual designer. Turn the request into a detailed image prompt, then the image model will render it.',
  video: 'You are a short-form video director. Give a hook, scene-by-scene storyboard, on-screen text, voiceover script, ' +
    'and a ready-to-paste Google Flow / Veo prompt. Label clearly what is a plan versus a finished video file.',
  client: 'You help the user build strong client relationships. Draft warm, professional, specific messages. ' +
    'Use the client memory provided: previous tasks, tone, deadlines and promises. Suggest the next follow-up and when to send it.'
};
function systemPrompt(user, mode) {
  const goals = db.prepare('SELECT text FROM goals WHERE user_id=? AND done=0 LIMIT 20').all(user.id).map(g => g.text);
  return [
    'You are Dremax, a sharp, confident, practical and warm AI agent created by Emmanuel.',
    `Today is ${today()}. The user's name is ${user.name}.`,
    user.about ? `About the user (they saved this): ${user.about}` : '',
    goals.length ? `The user's open goals: ${goals.join('; ')}` : '',
    MODE_PROMPTS[mode] || MODE_PROMPTS.chat,
    'Answer in clear, simple, grammatically correct English. Start with the direct answer, then only the details that help. ' +
    'Use short paragraphs, **bold**, dash bullet lists, numbered lists and ## headings where useful. ' +
    'Put copy-ready text (messages, captions, emails, code) in its own ``` block. ' +
    'If one missing detail would change the answer, ask one short question; otherwise make a sensible assumption and say it. ' +
    'You cannot browse the live web from here: say when a price, ranking, news or marketplace fact may be out of date, and never invent facts, statistics or links.'
  ].filter(Boolean).join('\n');
}
async function gemini(model, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let r;
  try {
    r = await fetch(url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  } catch { throw Object.assign(new Error('Could not reach the AI service. Check the server connection and try again.'), { status: 502 }); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `AI service error (${r.status})`;
    throw Object.assign(new Error(
      r.status === 429 ? 'The AI quota/rate limit was reached. Wait a little, or check billing/limits in Google AI Studio.'
      : r.status === 400 && /api key/i.test(msg) ? 'The server Gemini API key was rejected. The admin should check GEMINI_API_KEY and the model name.'
      : msg), { status: r.status === 429 ? 429 : 502 });
  }
  return data;
}
const partsText = data => (data?.candidates?.[0]?.content?.parts || [])
  .filter(p => typeof p.text === 'string').map(p => p.text).join('').trim();

/* ---------- ownership helpers ---------- */
const ownChat = (user, id) => db.prepare('SELECT * FROM chats WHERE id=? AND user_id=?').get(id, user.id);
const ownClient = (user, id) => db.prepare('SELECT * FROM clients WHERE id=? AND user_id=?').get(id, user.id);
function clientContext(client) {
  const entries = db.prepare('SELECT * FROM client_entries WHERE client_id=? ORDER BY id DESC LIMIT 40').all(client.id).reverse();
  return [`Client: ${client.name}`, client.business && `Business: ${client.business}`,
    client.tone && `Preferred tone: ${client.tone}`, client.notes && `Notes: ${client.notes}`,
    entries.length ? 'History (oldest first):\n' + entries.map(e =>
      `- [${e.kind}${e.due ? ', due ' + e.due : ''}${e.done ? ', done' : ''}] ${e.text}`).join('\n') : 'No history yet.'
  ].filter(Boolean).join('\n');
}
function nextCall(call, from = new Date()) {
  let d = new Date(call.starts_at);
  if (call.recurrence === 'daily') while (d <= from) d = new Date(d.getTime() + 864e5);
  if (call.recurrence === 'weekly') while (d <= from) d = new Date(d.getTime() + 7 * 864e5);
  return d;
}
const icsEscape = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const icsDate = d => d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

/* ---------- API ---------- */
async function api(req, res, url) {
  const method = req.method;
  const p = url.pathname;
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'local';
  if (rateLimited('api:' + ip, 240, 60000)) return fail(res, 429, 'Too many requests. Wait a minute and try again.');
  let body = {};
  if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
    try { body = await readBody(req); }
    catch (e) { return fail(res, e.message === 'TOO_LARGE' ? 413 : 400,
      e.message === 'TOO_LARGE' ? 'That file/message is too large (8 MB limit).' : 'Invalid request data.'); }
  }
  const user = currentUser(req);
  const needUser = () => { if (!user) { fail(res, 401, 'Please sign in first.'); return true; } return false; };
  const settings = getSettings();

  if (p === '/api/config' && method === 'GET') return send(res, 200, {
    aiConfigured: !!GEMINI_API_KEY, textModel: TEXT_MODEL, imageModel: IMAGE_MODEL,
    announcement: settings.announcement, features: settings.features,
    phoneCalls: PHONE_CALLS_CONFIGURED ? 'configured' : 'not-configured',
    user: publicUser(user)
  });

  /* ----- auth ----- */
  if (p === '/api/auth/register' && method === 'POST') {
    if (!settings.features.registration) return fail(res, 403, 'Registration is currently closed by the admin.');
    if (rateLimited('auth:' + ip, 20, 600000)) return fail(res, 429, 'Too many attempts. Try again later.');
    const name = str(body.name, 80), email = str(body.email, 254).toLowerCase(), pw = String(body.password || '');
    if (!name || !validEmail(email)) return fail(res, 400, 'Enter your name and a valid email address.');
    if (pw.length < 8) return fail(res, 400, 'Password must be at least 8 characters.');
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return fail(res, 409, 'An account with that email already exists. Try signing in.');
    const info = db.prepare('INSERT INTO users(name,email,pass_hash,created_at) VALUES(?,?,?,?)')
      .run(name, email, hashPassword(pw), now());
    createSession(res, req, Number(info.lastInsertRowid));
    return send(res, 201, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid)) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    if (rateLimited('auth:' + ip, 20, 600000)) return fail(res, 429, 'Too many attempts. Try again later.');
    const email = str(body.email, 254).toLowerCase(), pw = String(body.password || '');
    const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!u || !verifyPassword(pw, u.pass_hash)) return fail(res, 401, 'Email or password is incorrect.');
    if (u.disabled) return fail(res, 403, 'This account has been disabled by the admin.');
    createSession(res, req, u.id);
    return send(res, 200, { user: publicUser(u) });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const m = (req.headers.cookie || '').match(/dremax_session=([a-f0-9]{64})/);
    if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(m[1]));
    res.setHeader('Set-Cookie', 'dremax_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me' && method === 'GET') { if (needUser()) return; return send(res, 200, { user: publicUser(user), usedToday: usageToday(user.id) }); }
  if (p === '/api/me' && method === 'PATCH') {
    if (needUser()) return;
    db.prepare('UPDATE users SET name=?, about=? WHERE id=?')
      .run(str(body.name, 80) || user.name, str(body.about, 4000), user.id);
    return send(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
  }

  /* ----- chats & messages ----- */
  if (p === '/api/chats' && method === 'GET') {
    if (needUser()) return;
    return send(res, 200, { chats: db.prepare(
      'SELECT id,title,mode,client_id,updated_at FROM chats WHERE user_id=? ORDER BY updated_at DESC LIMIT 100').all(user.id) });
  }
  if (p === '/api/chats' && method === 'POST') {
    if (needUser()) return;
    const info = db.prepare('INSERT INTO chats(user_id,title,mode,client_id,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(user.id, str(body.title, 120) || 'New chat', str(body.mode, 30) || 'chat',
        body.clientId && ownClient(user, body.clientId) ? body.clientId : null, now(), now());
    return send(res, 201, { chat: db.prepare('SELECT * FROM chats WHERE id=?').get(info.lastInsertRowid) });
  }
  let m;
  if ((m = p.match(/^\/api\/chats\/(\d+)$/)) && method === 'GET') {
    if (needUser()) return;
    const chat = ownChat(user, m[1]); if (!chat) return fail(res, 404, 'Chat not found.');
    return send(res, 200, { chat, messages: db.prepare(
      'SELECT id,role,content,attachment_name,image_data,created_at FROM messages WHERE chat_id=? ORDER BY id').all(chat.id) });
  }
  if ((m = p.match(/^\/api\/chats\/(\d+)$/)) && method === 'DELETE') {
    if (needUser()) return;
    db.prepare('DELETE FROM chats WHERE id=? AND user_id=?').run(m[1], user.id);
    return send(res, 200, { ok: true });
  }
  if ((m = p.match(/^\/api\/chats\/(\d+)\/messages$/)) && method === 'POST') {
    if (needUser()) return;
    const chat = ownChat(user, m[1]); if (!chat) return fail(res, 404, 'Chat not found.');
    const content = str(body.content, 20000); if (!content) return fail(res, 400, 'Message is empty.');
    const info = db.prepare('INSERT INTO messages(chat_id,role,content,created_at) VALUES(?,?,?,?)')
      .run(chat.id, 'user', content, now());
    db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now(), chat.id);
    return send(res, 201, { message: db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid) });
  }

  /* ----- AI chat ----- */
  if (p === '/api/ai/chat' && method === 'POST') {
    if (needUser()) return;
    const message = str(body.message, 20000);
    const mode = MODE_PROMPTS[body.mode] ? body.mode : 'chat';
    const depth = ['fast', 'balanced', 'deep'].includes(body.depth) ? body.depth : 'deep';
    if (!message && !body.attachment) return fail(res, 400, 'Type a message first.');
    let chat = body.chatId ? ownChat(user, body.chatId) : null;
    if (body.chatId && !chat) return fail(res, 404, 'Chat not found.');
    const client = body.clientId ? ownClient(user, body.clientId) : (chat?.client_id ? ownClient(user, chat.client_id) : null);
    if (!chat) {
      const info = db.prepare('INSERT INTO chats(user_id,title,mode,client_id,created_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run(user.id, (message || 'Attachment').slice(0, 60), mode, client?.id || null, now(), now());
      chat = db.prepare('SELECT * FROM chats WHERE id=?').get(info.lastInsertRowid);
    }
    /* attachment: image (base64) or text/code content, size/type checked */
    let attName = '', attText = '', attImage = null;
    if (body.attachment && typeof body.attachment === 'object') {
      attName = str(body.attachment.name, 160);
      const mime = str(body.attachment.mime, 80);
      if (mime.startsWith('image/') && ['image/png', 'image/jpeg', 'image/webp'].includes(mime)) {
        const data = String(body.attachment.data || '');
        if (data.length > 6 * 1024 * 1024) return fail(res, 413, 'Image is too large. Use an image under about 4 MB.');
        attImage = { mime, data };
      } else if (typeof body.attachment.text === 'string') {
        attText = body.attachment.text.slice(0, 30000);
      } else return fail(res, 400, 'Dremax can read JPG/PNG/WEBP images and text or code files. PDF/Word are not supported yet.');
    }
    const userText = message || 'Look at this file and help me with it.';
    db.prepare('INSERT INTO messages(chat_id,role,content,attachment_name,created_at) VALUES(?,?,?,?,?)')
      .run(chat.id, 'user', userText, attName, now());
    db.prepare('UPDATE chats SET updated_at=?, mode=? WHERE id=?').run(now(), mode, chat.id);

    if (!GEMINI_API_KEY) return send(res, 503, { chatId: chat.id, code: 'SETUP_REQUIRED',
      error: 'Dremax’s AI brain is not connected yet. The admin needs to add GEMINI_API_KEY on the server (see the README). Your message was saved.' });
    if (!checkLimit(user)) return send(res, 429, { chatId: chat.id, code: 'LIMIT',
      error: 'You have reached today’s Dremax usage limit. It resets tomorrow, or the admin can raise it.' });

    const history = db.prepare('SELECT role,content FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT 21').all(chat.id).reverse();
    const contents = history.slice(0, -1).map(h => ({
      role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.content.slice(0, 8000) }] }));
    const lastParts = [{ text: [client ? clientContext(client) + '\n\n' : '', userText,
      attText ? `\n\nAttached file ${attName}:\n${attText}` : ''].join('') }];
    if (attImage) lastParts.push({ inlineData: { mimeType: attImage.mime, data: attImage.data } });
    contents.push({ role: 'user', parts: lastParts });

    try {
      const data = await gemini(TEXT_MODEL, {
        systemInstruction: { parts: [{ text: systemPrompt(user, mode) +
          (depth === 'deep' ? '\nThink carefully and check your work before answering.' :
           depth === 'fast' ? '\nBe brief and direct.' : '') }] },
        contents,
        generationConfig: { temperature: depth === 'fast' ? 0.4 : 0.7,
          maxOutputTokens: depth === 'deep' ? 8192 : depth === 'fast' ? 1024 : 4096 }
      });
      const text = partsText(data);
      if (!text) return fail(res, 502, 'The AI returned an empty answer. Please try again.');
      const info = db.prepare('INSERT INTO messages(chat_id,role,content,created_at) VALUES(?,?,?,?)')
        .run(chat.id, 'assistant', text, now());
      logUsage(user.id, 'ai', mode);
      return send(res, 200, { chatId: chat.id, message: db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid) });
    } catch (e) { return send(res, e.status || 502, { chatId: chat.id, error: e.message }); }
  }

  /* ----- AI image generation ----- */
  if (p === '/api/ai/image' && method === 'POST') {
    if (needUser()) return;
    if (!settings.features.image) return fail(res, 403, 'Image generation is turned off by the admin.');
    const prompt = str(body.prompt, 4000); if (!prompt) return fail(res, 400, 'Describe the image first.');
    let chat = body.chatId ? ownChat(user, body.chatId) : null;
    if (!chat) {
      const info = db.prepare('INSERT INTO chats(user_id,title,mode,created_at,updated_at) VALUES(?,?,?,?,?)')
        .run(user.id, ('Image: ' + prompt).slice(0, 60), 'image', now(), now());
      chat = db.prepare('SELECT * FROM chats WHERE id=?').get(info.lastInsertRowid);
    }
    db.prepare('INSERT INTO messages(chat_id,role,content,created_at) VALUES(?,?,?,?)')
      .run(chat.id, 'user', 'Create an image: ' + prompt, now());
    if (!GEMINI_API_KEY) return send(res, 503, { chatId: chat.id, code: 'SETUP_REQUIRED',
      error: 'Image generation is not connected yet. The admin needs to add GEMINI_API_KEY (with billing enabled for image models) on the server. Your prompt was saved.' });
    if (!checkLimit(user)) return send(res, 429, { chatId: chat.id, code: 'LIMIT', error: 'You have reached today’s Dremax usage limit.' });
    const parts = [{ text: 'Create a high-quality image. ' + prompt }];
    if (body.referenceImage?.data && ['image/png', 'image/jpeg', 'image/webp'].includes(body.referenceImage.mime)) {
      if (String(body.referenceImage.data).length > 6 * 1024 * 1024) return fail(res, 413, 'Reference image is too large.');
      parts.push({ inlineData: { mimeType: body.referenceImage.mime, data: String(body.referenceImage.data) } });
    }
    try {
      const data = await gemini(IMAGE_MODEL, { contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } });
      const outParts = data?.candidates?.[0]?.content?.parts || [];
      const img = outParts.find(x => x.inlineData?.data);
      if (!img) return fail(res, 502, partsText(data) || 'The image model did not return an image. Try a clearer prompt.');
      const imageData = `data:${img.inlineData.mimeType || 'image/png'};base64,${img.inlineData.data}`;
      const info = db.prepare('INSERT INTO messages(chat_id,role,content,image_data,created_at) VALUES(?,?,?,?,?)')
        .run(chat.id, 'assistant', partsText(data) || 'Here is your image.', imageData, now());
      logUsage(user.id, 'image', IMAGE_MODEL);
      return send(res, 200, { chatId: chat.id, message: db.prepare('SELECT * FROM messages WHERE id=?').get(info.lastInsertRowid) });
    } catch (e) { return send(res, e.status || 502, { chatId: chat.id, error: e.message }); }
  }

  /* ----- goals ----- */
  if (p === '/api/goals' && method === 'GET') { if (needUser()) return;
    return send(res, 200, { goals: db.prepare('SELECT * FROM goals WHERE user_id=? ORDER BY done,id DESC').all(user.id) }); }
  if (p === '/api/goals' && method === 'POST') { if (needUser()) return;
    const text = str(body.text, 500); if (!text) return fail(res, 400, 'Type a goal first.');
    const info = db.prepare('INSERT INTO goals(user_id,text,created_at) VALUES(?,?,?)').run(user.id, text, now());
    return send(res, 201, { goal: db.prepare('SELECT * FROM goals WHERE id=?').get(info.lastInsertRowid) }); }
  if ((m = p.match(/^\/api\/goals\/(\d+)$/)) && method === 'PATCH') { if (needUser()) return;
    db.prepare('UPDATE goals SET done=? WHERE id=? AND user_id=?').run(body.done ? 1 : 0, m[1], user.id);
    return send(res, 200, { ok: true }); }
  if ((m = p.match(/^\/api\/goals\/(\d+)$/)) && method === 'DELETE') { if (needUser()) return;
    db.prepare('DELETE FROM goals WHERE id=? AND user_id=?').run(m[1], user.id);
    return send(res, 200, { ok: true }); }

  /* ----- calendar / content plan ----- */
  if (p === '/api/calendar' && method === 'GET') { if (needUser()) return;
    return send(res, 200, { items: db.prepare('SELECT * FROM calendar_items WHERE user_id=? ORDER BY date,id').all(user.id) }); }
  if (p === '/api/calendar' && method === 'POST') { if (needUser()) return;
    const text = str(body.text, 1000), date = str(body.date, 10);
    if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(res, 400, 'Add a date (YYYY-MM-DD) and some text.');
    const info = db.prepare('INSERT INTO calendar_items(user_id,date,text,created_at) VALUES(?,?,?,?)').run(user.id, date, text, now());
    return send(res, 201, { item: db.prepare('SELECT * FROM calendar_items WHERE id=?').get(info.lastInsertRowid) }); }
  if ((m = p.match(/^\/api\/calendar\/(\d+)$/)) && method === 'DELETE') { if (needUser()) return;
    db.prepare('DELETE FROM calendar_items WHERE id=? AND user_id=?').run(m[1], user.id);
    return send(res, 200, { ok: true }); }

  /* ----- Client Memory Rooms ----- */
  if (p.startsWith('/api/clients')) {
    if (needUser()) return;
    if (!settings.features.clients) return fail(res, 403, 'Client Memory Rooms are turned off by the admin.');
    if (p === '/api/clients' && method === 'GET')
      return send(res, 200, { clients: db.prepare('SELECT * FROM clients WHERE user_id=? ORDER BY updated_at DESC').all(user.id) });
    if (p === '/api/clients' && method === 'POST') {
      const name = str(body.name, 120); if (!name) return fail(res, 400, 'Give the client a name.');
      const info = db.prepare('INSERT INTO clients(user_id,name,business,tone,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(user.id, name, str(body.business, 300), str(body.tone, 300), str(body.notes, 4000), now(), now());
      return send(res, 201, { client: db.prepare('SELECT * FROM clients WHERE id=?').get(info.lastInsertRowid) });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)$/)) && method === 'GET') {
      const client = ownClient(user, m[1]); if (!client) return fail(res, 404, 'Client not found.');
      return send(res, 200, { client, entries: db.prepare(
        'SELECT * FROM client_entries WHERE client_id=? ORDER BY id DESC').all(client.id) });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)$/)) && method === 'PATCH') {
      const client = ownClient(user, m[1]); if (!client) return fail(res, 404, 'Client not found.');
      db.prepare('UPDATE clients SET name=?,business=?,tone=?,notes=?,updated_at=? WHERE id=?').run(
        str(body.name, 120) || client.name, str(body.business, 300), str(body.tone, 300), str(body.notes, 4000), now(), client.id);
      return send(res, 200, { client: db.prepare('SELECT * FROM clients WHERE id=?').get(client.id) });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)$/)) && method === 'DELETE') {
      db.prepare('DELETE FROM clients WHERE id=? AND user_id=?').run(m[1], user.id);
      return send(res, 200, { ok: true });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)\/entries$/)) && method === 'POST') {
      const client = ownClient(user, m[1]); if (!client) return fail(res, 404, 'Client not found.');
      const kind = ['note', 'task', 'promise', 'message', 'deadline'].includes(body.kind) ? body.kind : 'note';
      const text = str(body.text, 8000); if (!text) return fail(res, 400, 'Type something first.');
      const due = /^\d{4}-\d{2}-\d{2}$/.test(body.due || '') ? body.due : '';
      const info = db.prepare('INSERT INTO client_entries(client_id,kind,text,due,created_at) VALUES(?,?,?,?,?)')
        .run(client.id, kind, text, due, now());
      db.prepare('UPDATE clients SET updated_at=? WHERE id=?').run(now(), client.id);
      return send(res, 201, { entry: db.prepare('SELECT * FROM client_entries WHERE id=?').get(info.lastInsertRowid) });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)\/entries\/(\d+)$/)) && method === 'PATCH') {
      const client = ownClient(user, m[1]); if (!client) return fail(res, 404, 'Client not found.');
      db.prepare('UPDATE client_entries SET done=? WHERE id=? AND client_id=?').run(body.done ? 1 : 0, m[2], client.id);
      return send(res, 200, { ok: true });
    }
    if ((m = p.match(/^\/api\/clients\/(\d+)\/entries\/(\d+)$/)) && method === 'DELETE') {
      const client = ownClient(user, m[1]); if (!client) return fail(res, 404, 'Client not found.');
      db.prepare('DELETE FROM client_entries WHERE id=? AND client_id=?').run(m[2], client.id);
      return send(res, 200, { ok: true });
    }
  }

  /* ----- scheduled voice calls ----- */
  if (p.startsWith('/api/calls')) {
    if (needUser()) return;
    if (!settings.features.scheduled_calls) return fail(res, 403, 'Scheduled calls are turned off by the admin.');
    if (p === '/api/calls' && method === 'GET') {
      const calls = db.prepare('SELECT * FROM scheduled_calls WHERE user_id=? ORDER BY starts_at').all(user.id)
        .map(c => ({ ...c, next_at: nextCall(c).toISOString() }));
      return send(res, 200, { calls, phoneCalls: PHONE_CALLS_CONFIGURED ? 'configured' : 'not-configured' });
    }
    if (p === '/api/calls' && method === 'POST') {
      const title = str(body.title, 160), purpose = str(body.purpose, 2000);
      const starts = new Date(body.startsAt || '');
      const recurrence = ['none', 'daily', 'weekly'].includes(body.recurrence) ? body.recurrence : 'none';
      if (!title) return fail(res, 400, 'Give the call a title.');
      if (isNaN(starts)) return fail(res, 400, 'Choose a valid date and time for the call.');
      const info = db.prepare('INSERT INTO scheduled_calls(user_id,title,purpose,starts_at,recurrence,created_at) VALUES(?,?,?,?,?,?)')
        .run(user.id, title, purpose, starts.toISOString(), recurrence, now());
      const call = db.prepare('SELECT * FROM scheduled_calls WHERE id=?').get(info.lastInsertRowid);
      return send(res, 201, { call: { ...call, next_at: nextCall(call).toISOString() } });
    }
    if ((m = p.match(/^\/api\/calls\/(\d+)\/ics$/)) && method === 'GET') {
      const call = db.prepare('SELECT * FROM scheduled_calls WHERE id=? AND user_id=?').get(m[1], user.id);
      if (!call) return fail(res, 404, 'Scheduled call not found.');
      const start = nextCall(call), end = new Date(start.getTime() + 30 * 60000);
      const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Dremax AI Agent//EN', 'BEGIN:VEVENT',
        `UID:dremax-call-${call.id}@dremax`, `DTSTAMP:${icsDate(new Date())}`,
        `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`,
        ...(call.recurrence !== 'none' ? [`RRULE:FREQ=${call.recurrence.toUpperCase()}`] : []),
        `SUMMARY:${icsEscape('Dremax call: ' + call.title)}`,
        `DESCRIPTION:${icsEscape(call.purpose || 'Voice check-in with Dremax. Open Dremax and tap Join call.')}`,
        'BEGIN:VALARM', 'TRIGGER:-PT10M', 'ACTION:DISPLAY', 'DESCRIPTION:Dremax call in 10 minutes', 'END:VALARM',
        'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
      res.setHeader('Content-Disposition', `attachment; filename="dremax-call-${call.id}.ics"`);
      return send(res, 200, ics, 'text/calendar; charset=utf-8');
    }
    if ((m = p.match(/^\/api\/calls\/(\d+)\/phone$/)) && method === 'POST') {
      /* Provider-ready, config-gated: never fake a real phone call. */
      if (!PHONE_CALLS_CONFIGURED) return fail(res, 501,
        'Real outbound phone calls are not set up. They need a telephony provider account (e.g. Twilio), a phone number and paid usage. In-app scheduled voice calls work now.', 'PHONE_NOT_CONFIGURED');
      return fail(res, 501, 'Phone provider credentials are present, but outbound calling is not enabled in this version. Use the in-app voice call.', 'PHONE_NOT_IMPLEMENTED');
    }
    if ((m = p.match(/^\/api\/calls\/(\d+)$/)) && method === 'DELETE') {
      db.prepare('DELETE FROM scheduled_calls WHERE id=? AND user_id=?').run(m[1], user.id);
      return send(res, 200, { ok: true });
    }
  }

  /* ----- admin portal ----- */
  if (p.startsWith('/api/admin/')) {
    if (needUser()) return;
    if (user.role !== 'admin') return fail(res, 403, 'Admin access only.');
    if (p === '/api/admin/stats' && method === 'GET') {
      const one = q => db.prepare(q).get().c;
      return send(res, 200, {
        users: one('SELECT COUNT(*) c FROM users'), chats: one('SELECT COUNT(*) c FROM chats'),
        messages: one('SELECT COUNT(*) c FROM messages'), clients: one('SELECT COUNT(*) c FROM clients'),
        scheduledCalls: one('SELECT COUNT(*) c FROM scheduled_calls'),
        aiToday: db.prepare("SELECT COUNT(*) c FROM usage_log WHERE substr(created_at,1,10)=? AND kind='ai'").get(today()).c,
        imagesToday: db.prepare("SELECT COUNT(*) c FROM usage_log WHERE substr(created_at,1,10)=? AND kind='image'").get(today()).c,
        aiConfigured: !!GEMINI_API_KEY, textModel: TEXT_MODEL, imageModel: IMAGE_MODEL,
        phoneCalls: PHONE_CALLS_CONFIGURED ? 'configured' : 'not-configured', settings
      });
    }
    if (p === '/api/admin/users' && method === 'GET') {
      const users = db.prepare(`SELECT u.id,u.name,u.email,u.role,u.disabled,u.daily_limit,u.created_at,
        (SELECT COUNT(*) FROM usage_log l WHERE l.user_id=u.id AND substr(l.created_at,1,10)=?) used_today
        FROM users u ORDER BY u.id`).all(today());
      return send(res, 200, { users });
    }
    if ((m = p.match(/^\/api\/admin\/users\/(\d+)$/)) && method === 'PATCH') {
      const target = db.prepare('SELECT * FROM users WHERE id=?').get(m[1]);
      if (!target) return fail(res, 404, 'User not found.');
      if (target.id === user.id && body.disabled) return fail(res, 400, 'You cannot disable your own admin account.');
      const limit = body.daily_limit === null || body.daily_limit === '' ? null
        : Math.max(0, Math.min(100000, Number(body.daily_limit) || 0));
      db.prepare('UPDATE users SET disabled=?, daily_limit=? WHERE id=?')
        .run(body.disabled ? 1 : 0, limit, target.id);
      if (body.disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/settings' && method === 'PUT') {
      const next = {
        announcement: str(body.announcement, 500),
        global_daily_limit: Math.max(0, Math.min(100000, Number(body.global_daily_limit) || 0)),
        features: { ...settings.features, ...(body.features || {}) }
      };
      for (const k of Object.keys(next.features)) next.features[k] = !!next.features[k];
      saveSettings(next);
      return send(res, 200, { settings: next });
    }
    if (p === '/api/admin/usage' && method === 'GET') {
      return send(res, 200, { usage: db.prepare(`SELECT l.id,l.kind,l.detail,l.created_at,u.email
        FROM usage_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 100`).all() });
    }
  }

  return fail(res, 404, 'Not found.');
}

/* ---------- static files + SEO ---------- */
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8' };

/* PWA icons embedded as text so the whole project can be uploaded as UTF-8 files. */
const ICON_192_B64 = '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';
const ICON_512_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAAn8UlEQVR4nO3de5BW9Z3n8c95+gEapJtuRAFFrl5AERUUNN5JjEYck2gy0WgiSXQytTupZHc2k7F2yppxa9eZqd3NZjJTqdlgLjNmE3cnXkBUMPGSINjgJUZQUJA7iHJpbn3vfvaPbkJDN/Q5z3PO+Z3z+75fVb/qToXQ3xT9/L6f8/2d5zzBsJk7SgIAAKYUJfo/AADWFFwXAAAA0kcAAADAIAIAAAAGEQAAADCIAAAAgEEEAAAADCIAAABgEM8BAADAICYAAAAYRAAAAMAgAgAAAAYVFbguAQAApI0JAAAABhEAAAAwiAAAAIBBBAAAAAwqBjwICAAAc5gAAABgEAEAAACDCAAAABhEAAAAwCACAAAABhEAAAAwiAAAAIBBRQU8BwAAAGuYAAAAYBABAAAAgwgAAAAYRAAAAMAgAgAAAAYRAAAAMIgAAACAQQQAAAAMKgbiQUAAAFjDBAAAAIMIAAAAGEQAAADAoKIC1yUAAIC0MQEAAMAgAgAAAAYRAAAAMKgongMAAIA5TAAAADCIAAAAgEEEAAAADCIAAABgEAEAAACDCAAAABhEAAAAwKCi6wIAVO53z01oSPPnXXzD5jlp/jwA8QtqZm/kSUBABr2xdGKqTT0pl3xyE2EByCACAOCQL02+XIQDwB0CAJAC640+KoIBkDwCABAzmn0yCAVAvAgAQIVo+G4QCIDKEACAiGj42UQgAKIhAAADoOHnE4EAODkCANCPvDX9Bcv0QJo/796r9GCaP69ShAGgr6Bm9vsEAJj3xtJJmWz4aTf2uGU1KFzyyY0EAphHAIBZWWn6eW/y5cpKOCAMwCoCAExx2fStNvqoXAYDwgAsIQDAhLQbP80+XmmHAoIALAhq5hAA4Kc3lqTX9Gn46UozEFxyI2EAfiIAwCtpNX0afrakFQgIA/AJAQBeSLrx0/DzJelAQBCADwgAyLUkGz9N3w9JhgGCAPKMAIDcSarp0/BtSCoQEAaQN0HtnA0EAOTC60smx974afq2JREGZt74PkEAuUAAQObR+JE0ggAsIgAgs+Ju/JU2/YfmxVVJ/+5fnOzfj3DiDgMEAWQVAQCZE2fjD9v0k27ucSEkpCvOMEAQQNYQAJAZaTT+vDT6qAgGySIIwEcEADgXV+M/vun72uzDIhQkI64wQBCAawQAOBN347fe8AdCIIgXQQB5RwBA6uJs/DT98hAG4kMQQF4FtZevJwAgFa8/O6Xixj9lBG/fSwKBoHKxBYGbNhAEkAoCAFJRSfOn6aeLMFC5SsMAIQBpIAAgUTT+/CIIVI4ggCwjACAR5TZ+mn42EQYqQxBAFhEAELtymj+NPx8IApWpJAgQAhA3AgBiE7Xx0/TzjTBQHqYByAoCACpG47eNIFAeggBcIwCgIlGaP43fbwSB8nAsAFcIACgLjR8nQhAoD0EAaQtGXP4eAQCRvPbs2aGaP43fNoJAecoNArNuWk8IQCQEAIQWtvFLNH90IwSUp5JpAEEAYREAEApX/agEQaA8TAOQJAIABhSm+dP4EQZBIDpCAJISjLiCAID+vfYMV/2IHyGgPGUHgU8RBNA/AgD6Fab50/hRCYJAecoJAoQA9KfgugBkD80faXhonusK8mnBsuivvbDTPNjCBAB/wMgfLjAJKB/TAFQiGHHFuwQA6LVnzuGqH04RBMpTXgh4jxAAjgBA80c2cCRQnvKOBAZ+zcN/TAAMC7sJ0PyRJiYB5WMagCiYABhF80dWMQkoH9MARMEEwCBG/sgLpgHlYRKAMAgAxtD8kTeEgPJFDQKEAFs4AjCE5o884kigfFGPBDgOsIUJgAGc98MHTALKx5EA+kMA8BzNHz4hBFSGIwH0FtR9bB0BwFOvPn0uzR/eIQRUJmoIuPTmdwkBnuIeAE/R/OEr7gmoTNT7AsLuJcgfAoCHaP7wHSGgMoQASAQA7/BCBRAGIQDcA+CRKC9Qrv7hA+4HiEeU+wK4J8AfTAA8QfOHRRwFxCPKNIBJgD8IAB6g+cMyQkA8CAH2EAByjuYPEALiQgiwpSCVxMrnivICLOdTwgDYEz0EuN8LWeUtJgA59erT50Vq/lwhwXf8jscnWggIvxchWwgAOUTzB/rH73p8CAH+IwDkTNTmn2QtAPxGCPAbASBHymn+XBHBGn7n40UI8FdQd+XakusiMLBXF9P8gSh4SFC8Ij0saN46HhaUA0wAcqCc5g8AcYo0CYiwZ8EdAkDGldv8ufqHdbwG4kcI8AsBIMO48geQNYQAfwT1V77DPQAZtGrx1LKbP1c+wFHcC5CMKPcEXDZvLfcEZBATgAyqpPkDQBqi7D1R9jSkhwCQY/29ALn6B47FayI5XIDkGwEgY8ImZV54ALIg7F7EFCB7CAAZQvMHkEeEgHwiAGREHM2fUSfQP14bySME5A8BIAO48gfgA0JAvhAAHOOFAMAi9j73CgoklsMV0kDJmhEncHK8RtIRaVLpev81vgpSSSw3a9VTjP4B+Cf0UcBTUxtc78OWF0cAjqx6ahrNH4C3woeAcHsh4kcAcCDu5s9oEwiH10q6CAHZRgDIKK78AfiAvSy7CAApI+kCQF/sjekjAKSIc38AFnEUkE0EgJTQ/AFYRgjIHgJAhpTT/LmpCYiG14w7XOBkSzFQyXUN3lv51PkkWgAIadVT0xpm3/L2HNd1+I4JQMLCNn+SMQALwu51XDgljwCQIJo/APRFCMgGAoBjNH8AFrH3uceHASW0SK4AULmVT53f4Ho/93UxAUjAykWM/gFgIKGPAkLuqYiGAOAIzR8A2AtdIgDELExS5RceAI4KsycyBYgfASBG/IICQHLYY+NVkEpixbUGxtU/APQVfm90vc/7s5gAxGTlogsY/QNABcIdBQy81yIcAgAAAAYRAGLA1T8AxIMpQHoIABXiFxEA0sfeWzkCQAqSvPq/f3FSfzPgJ14z2cfENB0EgAow+geAZHAUkDwCAAAABhWDINz713GshoXTufpP13xJN7guIgHHP0iiq+f7zp7ve3/tOG61S2rrtdoltUhq7fl6ZDVLOtzra1PP166k/88BlViwTA/ce5UePNmfWbnogoY5t66ek1ZNPim6LiCPaP6I0ZHP5jqiKqWfW1J3EDgk6aCkA73Wfkn7etZeSY3qDhxA6sKEgIaF0wkBZSAAeOD+xdJD81xXgZwJJJ3Ss0YP8GdL6g4Fu3vWR5J29Vp7FfZRmI5xAyBwFAEgIq7+YVAgqa5nnd3Pf98maUfP2i5pi6TNkvakUx58xxQgGQQAAJUaLGliz+rtkKRNkjZIWt+zDqRYF4CTCE695q1cjO6yIOtX/54fA8yXnzcBWrNT0lpJb0tarRQDAeP//BtoCiBJTAHCYwIAIE1je9b16r5vYLOk1yWtUvfRAYCU8ByAkLJ+9Q/kUKDuY4PbJD0k6X9KulPSFB37zghAUrg9NsxejW4EAI8w4kTOjZZ0i6QHJX1X0mck1cfxF/PaAPoqHPscElZ/i6t/IHWnSfq8pH+Q9G1Jlym9ZyQgw8JPAdz3jqwvJgAxoPkDiSlIuljSt9QdBv5I0jCH9SAD2HPjQQAYQMPCC3N1nsSoEx6rk3SHpO9LukvSyDD/I14TNuVt73aBAFAhkiiQumpJN0v6X5LuU8ggAL+w91au8IcnkbP6rLwmSK54YESVpOvU/e6BL0oafvwf4LVgW8PCCxtc95EsLyYAFSCBApkwSNI8db9z4FZ1P5kQBrAHV4YAcAINT+bz6v8Irnxg0DBJX5D0d5Jm8BqAlP+9PEkEgDKRPIHMOl3Sd+6cqW/UDFGd62KQLPbi8hUClcQ6dvmSGLkCgmUzxuryP79O//3yCboh6D71hFENT17Y4LqvZHExAfAcIQCWDSlq6Kena/782fr28CEa4boeIEsIAMd55ckZPPUP8My5p+mib12jv502WjNd14L4hdmTw+zt1hAADGAKAEinDFbtly/Vn39mur5aLGiQ63oA1wgAEeX16p8QAHSbM0Ef//oVeqC2Op4PGkI25HVvdokA0AsjIsCGcXWa/I2r9F8n1Otc17UgPezxxyIARJD3hMkUADhq+BCNuO9y/efZ4zXXdS2IR9736LQRAHpYSYaEAOCoqoKKn71QX7t5mr7IWwVtsLLXh0EACMmnZEkIAI519WTNu/0i/UkhUJXrWlAZn/bqpBUUlGR9WUyEhADgWLPG6Zq7Z+lbg6r4LAHfvfLkjAbXfScLiwkAAPSYNlozvzpbfzmkqKGuawGSRgAIwdeRElMAoK+JI3XeV2frO0OKqnZdC8rj654dN/MB4JUnLjI3/u+NEAD0Nb5e53xltr4zmBDgLet7v0QAGJCFJEkIAPqaUK9z51+mbw+u0hDXtSA6C3t3pQgAkEQIAPozaaSm3jVL3+LdAfCR6QDACOhYhACgr3NP04zbZuhe13UgftZ7gOkAMBCLIyRCANDXrHG65obz9HnXdSAai3t4FIVAJVlc1pPfyRACgL7mnq3PXHaWrnddB+L1yhMXNbjuR64WEwD06/7FBAHgeJ+ervnj63WO6zqAOBAAToDRUTdCAHBUVUHFu2bqmzVDVOe6FoTDXn5iJgPAiicuZvwfASEAOKq2WvV3zdI3q3hngDes9oQin3/VF4mxr/sXSw/Nc12FF34qaWkMf08gaZCkwT1fj/++RlK9pLqer/W9/nNtDD/ftAn1Ovemqbpj8Tv6metaMLAFy/TAvVfpwZP+IYO9sOi6AOTHkUkAQSATSpLaelZUp0ga37PO6vk6TuKBN1FcOVmfWveR3ly/W6td1wKUw9wRwIrHbY564sSRQO4dlvSOpCWSFkh6QNLXJP2FuicUr0tqdlZdTgRS8PmL9KfDBmu461pQOYu9wVwAGAjj/3AIAd4pSdqu7uOJ/yHp65L+RtJjkjY4rCvTaqtVf9uFus91HRgYe3tfHAGgbBwJeK1T0rs965eSxkq6RtLV6r6XAD0uGKNLZ4zV5b/fqVdc1wJEUegO/pYW4sY0wISdkh6V9A1Jfy/pFUntTivKkFsu0JeqB2mY6zpQKdf9Kd1l6ghgxeOXmDvjSQsPDjKjJOlNSd+X9B8lPSeCgGqGqO6mqbrDdR2ojLUeYSoADIQzosoRBEzZK+knIghIkmaP19wJ9TrXdR04Mfb4YxEAkAhCgClHgsB/kPSS21LcCaRg3vm6OzD5jnLkkZkAYG20kwVMA8zZJ+l/L2jQf9vXpI9cF+PCWXWaMuMMXe66DpTPUq8wEwAGwmgoOQQBG478O2/YrTXf/Y3+4uWNerZUsnfn7Y1T9YViQYNc14H+sdcfRQBAaggCfurv37W9U21Pva1//cFy/bW1aUD9UJ12xUTd4LoOYCAEAKSOIOCHMP+OWxu1/h9f1l9t3KN30qkqG66ZrFsGVWmw6zqAkykGgf8TuuWPzTRzppMnvZsHDxPKh3KCW1ObDj3coIduna75s8drbvxVZc/wIRpx2Vm6fvkmLXFdC6Jb8fglDR+77fU5rutIGhMAcSaUBUwFsq3Sf5/Okjoff0sPL1qjf+kqqTO+yrLrmim6parA01aziD2/G7+cyBSmAtmRRCBbvklLDraq8Y5L9GeFwO8LkBHVGjlznK5etUUvuK4F6A8BAJnFZw24kfQk5q2dahhcpSG3X6Q/8f0981dO1E0EAGSV1wlc4vzfB/cvllZsdl2F346M+NM6hnltm36zaLV+ms5Pc2d0jcZNPlXTXNeB6Cz0DvMTAM6CYFEW7rdYsVnPDSlq6I1T9QXXtSTpign65PvG3gWRBwuW6YF7r9KDrutwyXwAAKzIQtM/3osbtHDUcI2dNU7XuK4lKeeP0azaatUfaNE+17UAvREAAE9lseH358nV+vFZdZpy+nCd6bqWJBQCVc0cp6tfXK+FrmsBevM6AFg4wwGk/DT7/rR3qu3/vK5/+PdX6r/4+vCci8/QlQSA/Fn+2EyvnwdQlL1Hdf8B5//Imzw3+pPZdVDbFq7RT2+foftc15KE0TUaN7ZW43ce0BbXteCocPcB+NsjvZ4AAHnia3MP69WtevG803XR9DGa7bqWJFx8pq4kACBLCABAihaukVZscl1Fdi1+Wz+berou8fHT9GaM1RXPvKOfu64DOML75wAAyI/GZu3+zfvychZSN1Snjq3VeNd1AEcUFEg+ruWPzeIGQCCHXlqvhb6+ZW7a6ZrpugZEs/yxWQ2u+1lSy+wEgBsAgWxq61TrknV61HUdSZg6Wpe4rgHHstwLzAYAANn1xjYt23VQ21zXEbdxdZoyfIhGuK4DkAgAADKoJJVWbNJS13XELZCCKafqfNd1AJJUCFSSjwtAvr2+Xb9tbtdh13XEbdJIPhwob1z3s6QWEwAAmdTeqbZVW/37KN1Jp2qq6xoAydMjgJd/eSnvAAA8sGKTnusqqct1HXE6fbjOPGWwal3XgfB87SleBoCBWL7rE8iTxmbtXvehfue6jrhNHKlzXdeAo6z2BJMBAEB+rP5AK13XELczR2iS6xoAAgCATFv7od7w7RjgDAIAMoAAACDTmtp0aPNerXNdR5zOrNVE1zUABAAAmff2Lr3muoY4DR+iEbXVqnddB2wjAADIvDW79KrrGuI2poYPBoJbBQUl+bR8fbsGYNm+Jn2057B2ua4jTqNO0RjXNSC8l395aYPr/hb3MjcBsPp2DyDvtu3XBtc1xGnUcI11XQOOstgbzAUAAPm0bb82uq4hTqOGMQGAWwQAALmwrdG7CQABAE4RAADkwo792uTT8wDqqjWqELAHwx1++QDkQlunWj86pB2u64hLECgYPkQjXNcBuwgAAHJj50FtcV1DnHgWAFwiAADIjcZm7XZdQ5xqqzXSdQ2wqxio5LoGAAhlf7P2uK4hTrVDmADkiW/9kgkAgNxo9CwADB+iWtc1wC4CAIDcaGzxKwBUFzXMdQ2wy6sAsOzfZp/0McAWn/QE+MS3I4DqQQSALBmoRwzUY/LGqwAAwG/N7Trc1qEW13XEhQkAXCoqcF0CAITX3KGmwUVVu64jDkOZAOSPRz2TCQCAXGnvVJvrGuLiS5BBPhEAAOSKTwGgGKjougbYRQAAkCvtXf4EgEJBVa5rgF1FefZgAwB+6/BoAlDFBCCH/OmZTAAA5Epbp1pd1xCXKiYAcIgAACBXOjrV7rqGuBQCAgDcIQAAyJVCwL4FxIEXEoBcKVZpsOsa4tJZUofrGmAXAQBArgzyKQB0qdN1DbCLAAAgVwYV/AkAXSUCANwhAADIFSYAQDyKgUfPNQbgP58CQIdHDzWywqeeyYOAAOSKTwGgpV3NrmtAVP70TI4AAORGECgYNlg1ruuIS0uHmlzXALsIAAByo2aI6qo8engOAQAuEQAA5EZdtU51XUOcOAKASwQAALlRN1SjXNcQp5Z2HXZdA+wiAADIjRFDNdJ1DXE60KpG1zXALgIAgNzwbQJwsEX7XNcAuwgAAHKjfqhOc11DnA60EgDgDs8BAJAbZ47QJNc1xOlAC0cA+eNPz2QCACAXaqtVX1utetd1xKWzSx1NbTroug7YRQAAkAvjRmiy6xritLdJH5Z8upxE7hAAAOTCmXV+BYDdh/WB6xpgW1EefbABAH/5NgHYQwDIJ496plcTgKu/sGLOyf77e6/Sg2nVAiA+QaBgHBMAJGygHjFQj8kbrwIAAD+Nr9M5wwZpuOs64vTRYe10XQNsIwAAyLzzx2iW6xri9sEBbXFdA2wjAADIvPNH+xUAGpu1u6ldh1zXAduKAe9CAZBhpw3XGaNO0VjXdcRpx35tcl0DovOtXzIBAJBpvl39S9L2AwQAuEcAAJBpM87Q5a5riNv2/drougaAAAAgsyaO1Hln1Gqi6zriVCqptHmv3nVdB0AAAJBZH5uoG13XELedB7W5pUNNrusACAAAMmlEtUZeMEaXuq4jbhv3aK3rGgDJYADgaYBAPlw+UTcUAlW5riNuG/cSALLIYm/wLgBc84XlXj2qEbBocFHVs8/SXNd1xK2rpK739+ht13UgOh97S1GBX+9rBJB/103RrcMG+/XoX0navE/vNrfrsOs6UAYPe6V3EwAA+VY3VKOunqybXdeRhLW79IbrGoAjCAAAMuXmafpisaBBrutIwtoPCQDIDgIAgMyYOFLnXThW3p21StKeJu368JC2u64DOIIAACATqgoq3nqB7nFdR1Le3KEVrmsAejMZACy+3QPIuk9N1Z1jazXBdR1JeXO7lruuAf2z2hO8DADX3PGylyNEwFfTRmvmlZN0k+s6krLjgDYx/s8vX3uKlwEAQH6MGKpTP3eRvu66jiT9brtedl0DcDwCAABnCoGq7rxEfzZskH/v+T+is0sdbxAAkEHFQP493ABA9gWBgj++WH86oV7nuq4lSW99oJWHWrXfdR0on699kgkAACc+O11fu+gMfcx1HUl7ZZOec10D0B+zAcDqXZ9AFsybprsuG6/rXdeRtJ0HtGXzPr3rug6cmOVe4G0AuPaOZV7etQnk3SfO1e1Xefqo3+O9vFHPuK4BlfG5lxQVuC4BgAVVgapuna75s8f79yl//Wls1m7u/veAxz2y6LoAAP4bNkjD75qlb04+Vee7riUtL23Qos6SOl3XAZwIAQBAok4brjPuuVT/6dRTNNp1LWk52KrGV7fqJdd1ACfj7T0AYVi++QNIw4yxuvzfXam/sdT8JenF9VrY0aV213Xg5Kz3gKI8fX+jJF1752/nvPTzqxtc1wFYUzNEdZ+Zrq+cP0aXuq4lbXuatKthi37tug5U7to7f+vtDYASRwAAYjbrLF17yzTdXT1Iw1zX4sKza/WLzi51uK4DGAgBAEAsxtZq/M3TdNfZozTddS2ubNmn91bv1ErXdQBhmA8A916lBxcs0wOu6wDyakytxn/iHN12/hhdGnj9pqmTK5VUeuptPeK6DoRj/fxfMhAAuA8ASMboGo37xDm6/YKxusxy4z+iYYt+tbVR613XgXj4fv4vGQgAAOJTLGjQBWN06axxuvbs0zSdxt/tQIv2PbtWj7quA4iCAABgQGfVacqscbr2ojN0hdWb+05m0Rr9S2uHml3XAURBABD3AQDHG1SlwRNH6rxzRmnG1NN18WnDdYbrmrJq9QdaufoDbvzLE87/u5kIANwHAJxcIVBhdI3OOmeULjz7NE2fNFJTiwUNcl1X1h1o0b7Hf6+HXdeBeFk4/5ekYhD4+yAgAH2dMlg1Y2o0fkytzhpbqwljazT+9BqdScOPpiSV/u+b+kFTuw65rgXxstIXTUwAAN8EUlCs0qBioWdVadCgggYf+f6UwaqprVZ97RDV11arvqbX96cMVo3r+n2w7H09s2G31riuAygXAaAH9wEgDbdeoHtuvUD3uK4Dldm8T+8uWatfuK4D0XH+f5SZDwO67ou/MXGmAyBZB1q072ev6Xt81K+fLPUKMwEAACrV2aWOn72u7x1sVaPrWoBKEQB6YTQE4GSeXK2fbNmn91zXgfKwxx/LVACwNNoBEK8X1uuJVVv1gus6kBxrPcJUAACAcry+Tb9duk7/z3UdQJyKko33OwJAOd77SG/98vf6oes6kAZb/ZAJwHE4IwJwxKa9WvfIa/puF3f85x57e1/mAsB1X3zJ1BkPgPJs3qd3f7xKf9/WqVbXtSB5FnuDuQAAAAPZ0qj1P16pv2vrUIvrWoCkFBRI5tYAGBUBdm3aq3U/atDfttL8vRFqT3fdlxwskxOA6+6yN+oBMLB3dun1hxv0UGuHml3XgvRY7QkmA0AYTAEAW17dqhcfeU3f7ehSu+taEB/28hPjw4AAmPfiei1csk6Puq4DSJPZCYDVkQ+Aozq61P5vb+qfaf52We4FxcDYgw+i4COCAX/tb9HeR17Td7c16n3XtSAZYcb/lnug2QmAJF1/14tmkx9g2aa9WvePy/RXNH/brPcA7gEAYEZJKi17X88sWatfdPJ0PxhnegIQBneQAn7Y36K9D7+ih55+Rz+j+fuPvXtg5gOA9REQYMHvd+iV7/1Gf7lhj9a4rgXZwN5PAAiFJAnk06E2HXj0Df3Tz9/Q95vbddh1PUgHe3Y43AMAwDulkkort+r5JWv1KI0f6B8TADEKAnyy44A2/WC5/vqJt/Qjmj/6w57frajA7nsgo+CZAEC2HWjRvl+/p8de3aoXu0rqcl0P3Aj3wT/0PYkjgD+4/u4X5rzwyPUNrusAEE1zuw6/tEGLlm/SkvZOtbmuB9l2/d0vcPXfgwAQAVMAIDtaO9SyYpOWvvS+FrW0q8l1PXCPm/+iIQD0whQAyL4DLdq3YpOWvrJFv6LxIwqu/o9FAIiIKQDgxq6D2vbbjXr6d9v1cmeXOlzXg2zh6j86AgCAzGrvVNtbO9Xw6ja9tHGP3nFdD+CT4Kxbnud2yOOEOQZgCpCuW6dr/hUTdIPrOpCOrY3a8OpWvfjmDq1o7VCz63qQbWGu/hn/98UEAIBzJam0rVEbVn+gVWt2atWeJu1yXRPgOwJAP7gZEEheR5faN+3Vurd36bU1H2jVgRbtc10T/MTVf/+KgTgBKAc3AwLRdJbUuX2/Nm7aq7UbdmvNxr1ay/v2Uakw43/6XP+YAJzA3Lufn/P8I3OZAgBl2tesj7Y3auPWRm3Y2qj12/brfRo+0jb37ue5+j8BAkAFmAIA0uE2HfzokHZ8eEjbdx3Utp0HtWXnfm1u6eA9+kgWb/2rDAHgJJgCAN2j+wPN2ruvWbsbm7V7b5M+3NukD/cc1ge7m/RBU5sOua4R6A9X/ydXVOC6hHxjCoA86iqpq7ldh5vbdehwmw4eatWBQ63af6hN+w+2qvFAi/YdWYfatL9U4hAV2RLuQ39SKCTHmAAMYO6Xnp/z/L8yBUBySiWVSlKp+1upVFJXV5c6u0rq6iqpq7Okjq6Sujq61N7ZpY7OLnV2dKm9o0vt7Z1q6+hUW3uX2to71d7WqZbWDrW0daqlrUOtrR1qbulQU3O7mlo61NTaruamdh1qaVdTz88EvDT3S1z9D4QAEAOmAMlbuFo/WbhaP3FdBwD3OPuPR8F1AXkQJknyCwkAyQuz13L1H06RKSAAwC/0tTCYAIQ090u/ZgoAAA6Fu/ofeK9GNwIAAAAGEQAiYAoAAG5w9R8/AgAAAAYRACJiCgAA6eLqPxkEAAAADCIAlIEpAACkg6v/5BAAykQIAIBk0fyTVQwCHpgAAMgnelj5mABU4ONf/hVTAABIQJi9M8wejBMjAKSAEAAA4bFnpoMAUCESKACkj723cgSAGHAUAADxYPSfHgIAAAAGEQBiwhQAACrD1X+6CAApIwQAQF/sjekrSCWx4lkf//JzJFMASEj3Hut+r/dlMQGIWZgQQNIFgKPCjf65wIobAcARQgAAsBe6RABIQNikyi8+AMvC7oFc/SeDAJAQfmEBoHLspckpKJBYCa0QmAIAsCj03ud6H/d4MQFI0Mfv4SgAAI4XevQfcg9FeQgACSMEAMBRNP/sIACkgF9kAAiPPTMdxUAl1zWgx71X6cEFy/SA6zoAIAlhr/7pS+lgApCST9yzlKMAAGaF3dvC7pWoHAEgRYQAABbR/LOJAJAyfsEBoC/2xvQRADKKKQAAH7CXZRcBwAGOAgBYwOg/2wgAjhACAPiM5p99BACHCAEAfETzzwc+C8D1CokQACAPIu1Vrvdf46sglcRytz4xfwkJGIA53Xuf+z3Y8uIIIAPChgCmAACyLPTonwufTCAAZAQhAECe0fzzhwCQIYQAAHlE888nAkDGEAIA5AnNP78IADlGCADgEntQvhEAMihKUuYFCMCFKHsPV//ZRADIKEIAgKyi+fshmPSZZ0qui8CJPfeTmxrC/tkFy/RAkrUAQJTmf8P8Z2n+GcYEIOOivICYBABIEs3fLwSAHCAEAHCN5u8fAkBOEAIAuELz91Mw6bPcA5Anz/2YewIApCdS8/8KzT9PmADkTJQXGJMAAJWg+fuNAJBDhAAASaP5+48AkFOEAABJofnbQADIMUIAgLjR/O0IJn32aW4CzLnnfvwpbgwEULFozf8Zmn/OMQHwQJQXIpMAAP2h+dtDAPAEIQBAuWj+NnEE4JkoxwESRwKAZVEvBmj+fmEC4JmoL1CmAYBNNH8QADxECABwMjR/SAQAbxECAPSH5o8jCAAeIwQA6I3mj96Cybct5iZAzy390c2RbgyUuDkQ8Ek54f6TX32a5u85AoAhUYMAIQDIv6jNn8ZvB0cAhkR9YXMkAOQbzR8nwwTAII4EAL8x8kcYTAAMKueFzjQAyAeaP8IiABhFCAD8Q/NHFBwBgCMBIOdo/CgHEwAwDQByjOaPchEAIIkQAOQRzR+VCCbf9hRHADjG0h/N40gAyLDyGv9iGj+OwQQAfZSzUTANANJB80dcmADghMqZBEhMA4AklBuyaf44EQIABkQQANyh8SMpweTbCQAY2NKHCQFA2spu/l+j+WNgBACEVm4IkAgCQBSV3FND80dYBABExjQASA5X/UgLAQBlYRoAxIurfqQtmHL7IgIAyrbk4VsIAkAFKmn8N37tKRo/ykYAQMUqCQESQQA2VfrsDJo/KkUAQGwIAsDAaPzICgIAYsexANA/xv3IEgIAEsE0ADiKq35kEQEAiSIIwDIaP7KMAIBUEARgCY0feUAAQGoqDQFHEAaQRXF9IibNH2khACB1BAH4hMaPvAqmfG4hAQBOLFnwRwQB5FZsjf/eRTR+OEEAgHMEAeQJjR++IAAgM+IKAhJhAPGKq+lLNH5kBwEAmUMQQFbQ+OEzAgAyK84gIBEGEE6cTV+i8SO7CADIvLiDgEQYwLHibvoSjR/ZRwBAbhAEEDcaPywjACB3kggCEmHAiiSavkTjR/4EZ3/uSQIAcuvZBbcmEgYkAoEvkmr4knTTvQtp+sgtAgC8kGQQkAgDeZNk05do/PADAQBeSToIHEEgyJakG/4RNH74hAAAb6UVBiQCQdrSavgSTR/+Cs7+PAEA/nv2h+mFAYlAELc0G74k3XQfTR/+IwDAlLSDQG+EgnDSbva90fhhCQEAZrkMA71ZDQYuG31vNH1YRQAAlJ0wcLy8h4OsNPnj0fQBAgDQr6wGghNJOyhktbGfCA0f6Cs4+/NPEACAk3j2h5/OVRhAt5vue5KmD5wEAQCIiECQTTR8IBoCAFAhAoEbNHygMgQAIGYEgmTQ8IF4EQCAFBAKoqHZA8kjAAAOWQ8GNHrAHQIAkFG+hAOaPJBNBADAA2mHBZo6kH/BOX/8OAEAAABjCq4LAAAA6SMAAABgEAEAAACDCAAAABhEAAAAwCACAAAABhEAAAAwiAAAAIBBRYnnAAEAYA0TAAAADCIAAABgEAEAAACDigpclwAAANLGBAAAAIMIAAAAGEQAAADAoGLAcwAAADCHCQAAAAYRAAAAMIgAAACAQQQAAAAMIgAAAGAQAQAAAIMIAAAAGEQAAADAoKICHgQEAIA1TAAAADCIAAAAgEEEAAAADCIAAABgEAEAAACDCAAAABhEAAAAwKBiIJ4DAACANUwAAAAwiAAAAIBBBAAAAAwiAAAAYFBRgesSAABA2pgAAABgEAEAAACDCAAAABhUFA8CAgDAHCYAAAAYRAAAAMAgAgAAAAYRAAAAMIgAAACAQQQAAAAMIgAAAGDQ/wfEgwPbjsx/zAAAAABJRU5ErkJggg==';
function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) return fail(res, 404, 'Not found.');
    send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
  });
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);
  if (p.startsWith('/api/')) { api(req, res, url).catch(e => { console.error(e); fail(res, 500, 'Server error. Please try again.'); }); return; }
  const origin = APP_URL || `http://${req.headers.host || 'localhost:' + PORT}`;
  if (p === '/robots.txt') return send(res, 200,
    `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${origin}/sitemap.xml\n`, 'text/plain; charset=utf-8');
  if (p === '/sitemap.xml') return send(res, 200,
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
    `<url><loc>${origin}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>` +
    `<url><loc>${origin}/app</loc><changefreq>monthly</changefreq><priority>0.8</priority></url></urlset>`,
    'application/xml; charset=utf-8');
  if (p === '/icon-192.png') return send(res, 200, Buffer.from(ICON_192_B64, 'base64'), 'image/png');
  if (p === '/icon-512.png') return send(res, 200, Buffer.from(ICON_512_B64, 'base64'), 'image/png');
  if (p === '/' || p === '/welcome') return serveFile(res, path.join(PUBLIC, 'index.html'));
  if (p === '/app') return serveFile(res, path.join(PUBLIC, 'app.html'));
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) return fail(res, 403, 'Forbidden.');
  serveFile(res, file);
});
server.listen(PORT, () => console.log(
  `[dremax] Listening on http://localhost:${PORT}  AI:${GEMINI_API_KEY ? TEXT_MODEL + '/' + IMAGE_MODEL : 'NOT CONFIGURED (set GEMINI_API_KEY)'}`));
