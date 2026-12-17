// Smoke test: starts the server on a temp DB (no API key), exercises the core flows.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const PORT = 3217, base = `http://localhost:${PORT}`;
const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dremax-')), 'test.db');
const env = { ...process.env, PORT: String(PORT), DATABASE_PATH: dbPath, GEMINI_API_KEY: '',
  ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'test-admin-password-123', ADMIN_NAME: 'Test Admin' };
const server = spawn('node', ['server.js'], { cwd: path.join(import.meta.dirname, '..'), env });
let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
};
const jar = () => { let cookie = ''; return {
  async req(p, opts = {}) {
    const r = await fetch(base + p, { ...opts,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  } }; };

try {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/api/config'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  const anon = jar(), user = jar(), admin = jar();

  let r = await anon.req('/');
  check('landing page + SEO meta', r.status === 200 && r.text.includes('application/ld+json') && r.text.includes('og:title'));
  r = await anon.req('/app'); check('app shell served', r.status === 200 && r.text.includes('Client Memory Rooms'));
  r = await anon.req('/manifest.webmanifest');
  check('PWA manifest', r.status === 200 && r.json.display === 'standalone' && r.json.icons.length === 2);
  r = await anon.req('/sw.js'); check('service worker served', r.status === 200 && r.text.includes('dremax-v1'));
  r = await anon.req('/robots.txt'); check('robots.txt', r.status === 200 && r.text.includes('Sitemap:'));
  r = await anon.req('/sitemap.xml'); check('sitemap.xml', r.status === 200 && r.text.includes('<urlset'));
  r = await anon.req('/api/config');
  check('config: AI not configured, no key leaked', r.json.aiConfigured === false && !r.text.includes('GEMINI_API_KEY='));
  r = await anon.req('/api/chats'); check('auth required for chats', r.status === 401);
  r = await anon.req('/api/calls'); check('auth required for scheduled calls', r.status === 401);

  r = await user.req('/api/auth/register', { method: 'POST',
    body: { name: 'Test User', email: 'user@test.local', password: 'test-user-password-123' } });
  check('register + session cookie', r.status === 201 && r.json.user.role === 'user');
  r = await user.req('/api/me'); check('login session persists (/api/me)', r.status === 200 && r.json.user.email === 'user@test.local');

  r = await user.req('/api/ai/chat', { method: 'POST', body: { message: 'Hello Dremax', mode: 'chat' } });
  check('AI without key -> clear SETUP_REQUIRED (no fake answer)',
    r.status === 503 && r.json.code === 'SETUP_REQUIRED' && !!r.json.chatId);
  const chatId = r.json.chatId;
  r = await user.req('/api/chats/' + chatId);
  check('chat + user message persisted', r.status === 200 && r.json.messages.length === 1);
  r = await user.req('/api/ai/image', { method: 'POST', body: { prompt: 'a glass D logo' } });
  check('image without key -> SETUP_REQUIRED', r.status === 503 && r.json.code === 'SETUP_REQUIRED');

  r = await user.req('/api/goals', { method: 'POST', body: { text: 'Finish Dremax v1' } });
  const goalId = r.json.goal.id; check('goal create', r.status === 201);
  await user.req('/api/goals/' + goalId, { method: 'PATCH', body: { done: true } });
  r = await user.req('/api/goals'); check('goal done + list', r.json.goals[0].done === 1);
  await user.req('/api/goals/' + goalId, { method: 'DELETE' });
  r = await user.req('/api/goals'); check('goal delete', r.json.goals.length === 0);

  r = await user.req('/api/calendar', { method: 'POST', body: { date: '2026-12-20', text: 'Post gig cover' } });
  const calId = r.json.item.id; check('calendar create', r.status === 201);
  await user.req('/api/calendar/' + calId, { method: 'DELETE' });
  r = await user.req('/api/calendar'); check('calendar delete', r.json.items.length === 0);

  r = await user.req('/api/clients', { method: 'POST',
    body: { name: 'Ada', business: 'Fiverr logo buyer', tone: 'Warm and short', notes: 'Likes blue' } });
  const clientId = r.json.client.id; check('client room create', r.status === 201);
  r = await user.req(`/api/clients/${clientId}/entries`, { method: 'POST',
    body: { kind: 'promise', text: 'Deliver logo files', due: '2026-12-22' } });
  check('client entry create', r.status === 201);
  r = await user.req('/api/clients/' + clientId);
  check('client room history', r.json.entries.length === 1 && r.json.entries[0].kind === 'promise');
  await user.req('/api/clients/' + clientId, { method: 'DELETE' });
  r = await user.req('/api/clients'); check('client delete', r.json.clients.length === 0);

  const when = new Date(Date.now() + 3600e3).toISOString();
  r = await user.req('/api/calls', { method: 'POST',
    body: { title: 'Morning check-in', purpose: 'Plan today', startsAt: when, recurrence: 'daily' } });
  const callId = r.json.call.id;
  check('scheduled call create + next_at', r.status === 201 && !!r.json.call.next_at);
  r = await user.req('/api/calls'); check('scheduled call list', r.json.calls.length === 1);
  r = await user.req(`/api/calls/${callId}/ics`);
  check('.ics export', r.status === 200 && r.text.includes('BEGIN:VEVENT') && r.text.includes('RRULE:FREQ=DAILY'));
  r = await user.req(`/api/calls/${callId}/phone`, { method: 'POST', body: {} });
  check('phone call honestly gated (501, not faked)', r.status === 501 && r.json.code === 'PHONE_NOT_CONFIGURED');
  await user.req('/api/calls/' + callId, { method: 'DELETE' });
  r = await user.req('/api/calls'); check('scheduled call delete', r.json.calls.length === 0);

  r = await user.req('/api/admin/stats');
  check('normal user DENIED admin API', r.status === 403);
  r = await admin.req('/api/auth/login', { method: 'POST',
    body: { email: 'admin@test.local', password: 'test-admin-password-123' } });
  check('seeded admin login', r.status === 200 && r.json.user.role === 'admin');
  r = await admin.req('/api/admin/stats');
  check('admin stats allowed', r.status === 200 && r.json.users === 2);
  r = await admin.req('/api/admin/users');
  check('admin user list', r.status === 200 && r.json.users.length === 2);
  r = await admin.req('/api/admin/settings', { method: 'PUT', body: {
    announcement: 'Welcome to Dremax!', global_daily_limit: 50,
    features: { image: true, video: true, scheduled_calls: true, clients: true, registration: true } } });
  check('admin settings save', r.status === 200 && r.json.settings.global_daily_limit === 50);
  r = await anon.req('/api/config');
  check('announcement visible in config', r.json.announcement === 'Welcome to Dremax!');

  r = await user.req('/api/auth/logout', { method: 'POST', body: {} });
  r = await user.req('/api/me'); check('logout ends session', r.status === 401);
} finally {
  server.kill();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
