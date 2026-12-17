'use strict';
/* Dremax AI Agent — frontend. All AI calls go through our own backend;
   no API key ever exists in the browser. */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let config = { aiConfigured: false, features: {}, announcement: '', user: null, phoneCalls: 'not-configured' };
let me = null, view = 'chat', mode = 'chat', chatId = null, messages = [], busy = false;
let attachment = null, installPrompt = null, currentClientId = null;

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`),
    { status: r.status, code: data.code, chatId: data.chatId });
  return data;
}
const post = (p, body) => api(p, { method: 'POST', body });
const patch = (p, body) => api(p, { method: 'PATCH', body });
const del = p => api(p, { method: 'DELETE' });

/* Safe mini-markdown: everything is escaped first, then a small set of
   formatting is applied. Model/user HTML can never inject markup. */
function md(text) {
  const lines = String(text).split('\n'); let html = '', list = null, code = null;
  const inline = s => esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (code !== null) { html += `<pre>${esc(code)}</pre>`; code = null; }
      else { closeList(); code = ''; }
      continue;
    }
    if (code !== null) { code += (code ? '\n' : '') + line; continue; }
    const h = line.match(/^#{1,4}\s+(.*)/), li = line.match(/^\s*([-*]|\d+\.)\s+(.*)/);
    if (h) { closeList(); html += `<h3>${inline(h[1])}</h3>`; }
    else if (li) {
      const tag = /\d/.test(li[1]) ? 'ol' : 'ul';
      if (list !== tag) { closeList(); html += `<${tag}>`; list = tag; }
      html += `<li>${inline(li[2])}</li>`;
    } else if (line.trim()) { closeList(); html += `<p>${inline(line)}</p>`; }
    else closeList();
  }
  if (code !== null) html += `<pre>${esc(code)}</pre>`;
  closeList();
  return html;
}

const MODES = [
  ['chat', '💬 Chat'], ['code', '💻 Code'], ['seo', '🔎 SEO'],
  ['fiverr', '🛠 Fiverr research'], ['grammar', '✍ Grammar'], ['client', '🤝 Client help']
];
const SUGGESTIONS = {
  chat: ['Design a children’s book hero', 'Plan my study week', 'Write a business email', 'Explain this in simple words'],
  code: ['Write complete working code for: ', 'Debug this code: ', 'Build an AI agent that can: ', 'Teach me to code, step by step: '],
  seo: ['SEO plan for my website about: ', 'Keywords and titles for: ', 'Write an SEO blog outline about: ', 'Audit this page idea: '],
  fiverr: ['Fiverr gig idea for: ', 'Reply to this buyer message: ', 'Price my gig packages for: ', 'Write an Upwork proposal for: '],
  grammar: ['Correct this text: ', 'Make this sound professional: ', 'Rewrite in Wikipedia style: ', 'Shorten this without losing meaning: '],
  client: ['Draft a follow-up to my client about: ', 'A client is unhappy. Help me reply: ', 'Ask for a review politely after: ', 'Raise my price with a client who: ']
};
const FOLLOWUPS = ['Make it shorter', 'Give me an example', 'What should I do next?', 'Turn this into a checklist'];

function banners() {
  let h = '';
  if (config.announcement) h += `<div class="banner">📣 ${esc(config.announcement)}</div>`;
  if (!config.aiConfigured) h += `<div class="banner warn"><b>Dremax’s AI brain is not connected yet.</b>
    The admin needs to add <code>GEMINI_API_KEY</code> on the server (see the README).
    You can still sign in and use goals, calendar, clients and scheduled calls.</div>`;
  if (!me) h += `<div class="banner">👋 <b>Sign in</b> so Dremax remembers your chats, goals, clients and scheduled calls.</div>`;
  return h;
}
function setView(v) {
  view = v;
  document.querySelectorAll('.navbtn').forEach(b =>
    b.setAttribute('aria-current', b.dataset.view === v ? 'page' : 'false'));
  $('sidebar').classList.remove('open');
  $('composer').style.display = (v === 'chat' || v === 'image') ? '' : 'none';
  ({ chat: renderChat, image: renderImage, video: renderVideo, calendar: renderCalendar,
     goals: renderGoals, clients: renderClients, workspace: renderWorkspace, admin: renderAdmin }[v] || renderChat)();
}
function needLogin(el) {
  el.innerHTML = banners() + `<div class="panel" style="text-align:center">
    <div class="glass-d" style="margin:0 auto">D</div>
    <h2 style="margin:14px 0 8px">Sign in to use this</h2>
    <p class="muted">Your workspace is saved to your account.</p>
    <button class="go" style="margin-top:14px" onclick="document.getElementById('authBtn').click()">Sign in / create account</button></div>`;
}

/* ---------- chat ---------- */
function renderChat() {
  const el = $('viewInner');
  if (!messages.length) {
    el.innerHTML = banners() + `<div id="welcome">
      <div class="glass-d big" aria-hidden="true">D</div>
      <h2>Welcome to Dremax AI Agent™</h2>
      <p>Your helper for study, business and everyday work.</p>
      <div class="modes" role="group" aria-label="Mode">${MODES.map(([m, label]) =>
        `<button data-mode="${m}" aria-pressed="${mode === m}">${label}</button>`).join('')}</div>
      <div class="cards">${(SUGGESTIONS[mode] || SUGGESTIONS.chat).map(s =>
        `<button data-suggest="${esc(s)}">${esc(s.replace(/: $/, '…'))}</button>`).join('')}</div>
    </div>`;
    el.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { mode = b.dataset.mode; renderChat(); });
    el.querySelectorAll('[data-suggest]').forEach(b => b.onclick = () => {
      $('msgInput').value = b.dataset.suggest; $('msgInput').focus(); fitInput();
      if (!b.dataset.suggest.endsWith(': ')) $('chatForm').requestSubmit();
    });
    return;
  }
  el.innerHTML = banners() + messages.map((m, i) => msgHtml(m, i)).join('') +
    (messages[messages.length - 1]?.role === 'assistant'
      ? `<div class="chips">${FOLLOWUPS.map(f => `<button data-follow="${esc(f)}">${esc(f)}</button>`).join('')}</div>` : '');
  el.querySelectorAll('[data-copy]').forEach(b => b.onclick = () =>
    navigator.clipboard.writeText(messages[+b.dataset.copy].content).then(() => b.textContent = 'Copied ✓'));
  el.querySelectorAll('[data-retry]').forEach(b => b.onclick = retryLast);
  el.querySelectorAll('[data-follow]').forEach(b => b.onclick = () => sendMessage(b.dataset.follow));
  $('view').scrollTop = $('view').scrollHeight;
}
function msgHtml(m, i) {
  if (m.role === 'user') return `<div class="msg user">${esc(m.content)}${
    m.attachment_name ? `<div class="small">📎 ${esc(m.attachment_name)}</div>` : ''}</div>`;
  return `<div class="msg assistant"><span class="glass-d" aria-hidden="true">D</span>
    <div class="body">${md(m.content)}${m.image_data
      ? `<img class="gen" src="${m.image_data}" alt="Image created by Dremax">
         <a href="${m.image_data}" download="dremax-image.png">⬇ Download image</a>` : ''}</div></div>
    <div class="actions"><button data-copy="${i}">⧉ Copy</button>
    <button data-retry="${i}">↻ Try again</button></div>`;
}
async function retryLast() {
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  if (lastUser && !busy) sendMessage(lastUser.content, true);
}
async function sendMessage(text, isRetry = false) {
  text = String(text || '').trim();
  if ((!text && !attachment) || busy) return;
  if (!me) { openAuth(); return; }
  busy = true; $('sendBtn').disabled = true;
  const att = attachment; clearAttachment();
  if (!isRetry) messages.push({ role: 'user', content: text || 'Look at this file and help me with it.',
    attachment_name: att?.name || '' });
  messages.push({ role: 'assistant', content: mode === 'image' ? 'Creating your image…' : 'Thinking…' });
  renderChat();
  try {
    const endpoint = mode === 'image' ? '/api/ai/image' : '/api/ai/chat';
    const payload = mode === 'image'
      ? { prompt: text, chatId, referenceImage: att?.image || undefined }
      : { message: text, mode, depth: $('depth').value, chatId, clientId: currentClientId || undefined,
          attachment: att ? { name: att.name, mime: att.mime, data: att.image?.data, text: att.text } : undefined };
    const r = await post(endpoint, payload);
    chatId = r.chatId;
    messages[messages.length - 1] = r.message;
  } catch (e) {
    if (e.chatId) chatId = e.chatId;
    messages[messages.length - 1] = { role: 'assistant', content: '⚠ ' + e.message };
  } finally {
    busy = false; $('sendBtn').disabled = false;
    $('msgInput').value = ''; fitInput(); renderChat(); loadRecent();
  }
}
function renderImage() {
  mode = 'image';
  if (messages.length && messages.some(m => m.image_data)) return renderChat();
  $('viewInner').innerHTML = banners() + `<div id="welcome">
    <div class="glass-d big" aria-hidden="true">D</div>
    <h2>Create an image with Dremax</h2>
    <p>Describe it below, or attach a reference photo with + and describe the change.
       Then tap Send. Images are created by the server image model and can be downloaded.</p>
    <div class="cards">${['A glass blue “D” logo on a clean background', 'A church flyer, deep blue and gold',
      'A children’s book hero, a funny healthy boy named Lolu', 'A professional Fiverr gig cover for logo design']
      .map(s => `<button data-img="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>`;
  $('viewInner').querySelectorAll('[data-img]').forEach(b => b.onclick = () => sendMessage(b.dataset.img));
}

/* ---------- goals ---------- */
async function renderGoals() {
  const el = $('viewInner'); if (!me) return needLogin(el);
  el.innerHTML = banners() + `<h2 style="margin-bottom:14px">◎ Your goals</h2>
    <form class="bar" id="goalForm" style="margin-bottom:14px">
      <input id="goalInput" aria-label="New goal" placeholder="Add a goal" style="flex:1;border:0;background:none;outline:0">
      <button class="go">Add</button></form><div class="panel"><ul class="clean" id="goalList">Loading…</ul></div>`;
  $('goalForm').onsubmit = async e => { e.preventDefault();
    await post('/api/goals', { text: $('goalInput').value }); renderGoals(); };
  const { goals } = await api('/api/goals');
  $('goalList').innerHTML = goals.length ? goals.map(g => `<li class="${g.done ? 'done' : ''}">
    <input type="checkbox" data-goal="${g.id}" ${g.done ? 'checked' : ''} aria-label="Done: ${esc(g.text)}">
    <span>${esc(g.text)}</span><button class="danger" data-delgoal="${g.id}">Remove</button></li>`).join('')
    : '<li>No goals yet. Add your first one above.</li>';
  el.querySelectorAll('[data-goal]').forEach(c => c.onchange = async () => {
    await patch('/api/goals/' + c.dataset.goal, { done: c.checked }); renderGoals(); });
  el.querySelectorAll('[data-delgoal]').forEach(b => b.onclick = async () => {
    await del('/api/goals/' + b.dataset.delgoal); renderGoals(); });
}

/* ---------- calendar + scheduled calls ---------- */
async function renderCalendar() {
  const el = $('viewInner'); if (!me) return needLogin(el);
  const todayStr = new Date().toISOString().slice(0, 10);
  el.innerHTML = banners() + `<h2 style="margin-bottom:14px">📅 Calendar &amp; scheduled calls</h2>
  <div class="panel"><h3>Schedule a voice call with Dremax</h3>
    <p class="muted small">Dremax will remind you in the app (and by browser notification if you allow it).
    At the time, tap <b>Join call</b>. Export to your phone calendar with the .ics button.
    ${config.phoneCalls === 'configured' ? '' :
      'Real calls to a phone number need a telephony provider (e.g. Twilio) — not set up yet; in-app calls work now.'}</p>
    <form id="callForm">
      <label for="callTitle">Call title</label><input id="callTitle" placeholder="Morning planning check-in" required>
      <label for="callPurpose">Purpose (Dremax will open with this)</label>
      <input id="callPurpose" placeholder="Review my goals and plan today">
      <div class="row"><div><label for="callWhen">Date &amp; time</label>
        <input id="callWhen" type="datetime-local" required></div>
      <div><label for="callRepeat">Repeat</label><select id="callRepeat">
        <option value="none">Once</option><option value="daily">Every day</option>
        <option value="weekly">Every week</option></select></div></div>
      <div class="row" style="margin-top:14px">
        <button class="go fixed">Schedule call</button>
        <button type="button" class="ghost fixed" id="notifyBtn">🔔 Allow notifications</button>
      </div><p id="callMsg" class="small muted" role="status"></p>
    </form>
    <ul class="clean" id="callList" style="margin-top:10px">Loading…</ul></div>
  <div class="panel"><h3>Content calendar</h3>
    <form id="calForm"><div class="row">
      <input id="calText" aria-label="Post idea or plan" placeholder="Post idea, lesson, deadline…" style="flex:2">
      <input id="calDate" type="date" value="${todayStr}" aria-label="Date">
      <button class="go fixed">Add</button></div></form>
    <div class="row" style="margin-top:10px">
      <button class="ghost fixed" id="planWeek">✨ Ask Dremax to plan 7 days</button></div>
    <ul class="clean" id="calList" style="margin-top:8px">Loading…</ul></div>`;

  $('notifyBtn').onclick = async () => {
    if (!('Notification' in window)) { $('callMsg').textContent = 'This browser does not support notifications.'; return; }
    const perm = await Notification.requestPermission();
    $('callMsg').textContent = perm === 'granted'
      ? 'Notifications on. Keep Dremax installed/open for reminders.'
      : 'Notifications were not allowed. In-app reminders still work while Dremax is open.';
  };
  $('callForm').onsubmit = async e => { e.preventDefault();
    try {
      await post('/api/calls', { title: $('callTitle').value, purpose: $('callPurpose').value,
        startsAt: new Date($('callWhen').value).toISOString(), recurrence: $('callRepeat').value });
      renderCalendar();
    } catch (err) { $('callMsg').textContent = err.message; } };
  $('calForm').onsubmit = async e => { e.preventDefault();
    await post('/api/calendar', { text: $('calText').value, date: $('calDate').value }); renderCalendar(); };
  $('planWeek').onclick = () => { mode = 'chat'; setView('chat');
    sendMessage('Make a 7-day social media content calendar for my business. For each day give the platform, best time, post idea and a short caption. Ask me my business type first if you do not know it.'); };

  const [{ calls }, { items }] = await Promise.all([api('/api/calls'), api('/api/calendar')]);
  window.__dremaxCalls = calls; checkCallReminders();
  $('callList').innerHTML = calls.length ? calls.map(c => `<li>
    <span><b>${esc(c.title)}</b><br><span class="small muted">${esc(c.purpose || '')}
    ${c.recurrence !== 'none' ? '· repeats ' + c.recurrence : ''}<br>
    Next: ${new Date(c.next_at).toLocaleString()}</span></span>
    <button class="go fixed" data-join="${c.id}">Join call</button>
    <a class="ghost fixed" style="padding:8px 14px;border-radius:99px;text-decoration:none"
       href="/api/calls/${c.id}/ics">.ics</a>
    <button class="danger fixed" data-delcall="${c.id}">Delete</button></li>`).join('')
    : '<li>No scheduled calls yet.</li>';
  el.querySelectorAll('[data-join]').forEach(b => b.onclick = () =>
    startCall(calls.find(c => c.id === +b.dataset.join)));
  el.querySelectorAll('[data-delcall]').forEach(b => b.onclick = async () => {
    await del('/api/calls/' + b.dataset.delcall); renderCalendar(); });
  $('calList').innerHTML = items.length ? items.map(i => `<li>
    <span><b>${new Date(i.date + 'T12:00').toDateString()}</b><br>${esc(i.text)}</span>
    <button class="danger fixed" data-delcal="${i.id}">Remove</button></li>`).join('')
    : '<li>Nothing planned yet.</li>';
  el.querySelectorAll('[data-delcal]').forEach(b => b.onclick = async () => {
    await del('/api/calendar/' + b.dataset.delcal); renderCalendar(); });
}
const reminded = new Set();
function checkCallReminders() {
  const calls = window.__dremaxCalls || [];
  const nowMs = Date.now();
  for (const c of calls) {
    const t = new Date(c.next_at).getTime();
    if (t - nowMs < 10 * 60000 && t - nowMs > -30 * 60000 && !reminded.has(c.id + c.next_at)) {
      reminded.add(c.id + c.next_at);
      const text = `Your Dremax call “${c.title}” is ${t <= nowMs ? 'now' : 'in about ' + Math.max(1, Math.round((t - nowMs) / 60000)) + ' minutes'}. Open Calendar & calls to join.`;
      if ('Notification' in window && Notification.permission === 'granted')
        new Notification('Dremax call reminder', { body: text, icon: '/icon-192.png' });
      const b = document.createElement('div');
      b.className = 'banner'; b.setAttribute('role', 'alert');
      b.innerHTML = `📞 ${esc(text)} <button class="go" style="margin-left:8px">Join call</button>`;
      b.querySelector('button').onclick = () => { b.remove(); startCall(c); };
      $('viewInner').prepend(b);
    }
  }
}
setInterval(checkCallReminders, 60000);

/* ---------- Client Memory Rooms ---------- */
async function renderClients() {
  const el = $('viewInner'); if (!me) return needLogin(el);
  const { clients } = await api('/api/clients');
  el.innerHTML = banners() + `<h2 style="margin-bottom:6px">🤝 Client Memory Rooms</h2>
    <p class="muted" style="margin-bottom:14px">Dremax’s special feature: one room per client.
    Save their tone, tasks, deadlines and promises. When a new message arrives, paste it in
    and Dremax drafts a follow-up that remembers everything.</p>
    <div class="panel"><h3>New client</h3><form id="clientForm">
      <div class="row"><input id="clName" placeholder="Client name" aria-label="Client name" required>
      <input id="clBusiness" placeholder="Business / platform (e.g. Fiverr logo buyer)" aria-label="Business"></div>
      <label for="clTone">Tone they like</label><input id="clTone" placeholder="Warm, short, professional…">
      <label for="clNotes">Notes</label><textarea id="clNotes" rows="2" placeholder="What they sell, style they like, budget habits…"></textarea>
      <button class="go" style="margin-top:12px">Create room</button></form></div>
    <div id="clientRooms">${clients.length ? clients.map(c => `
      <div class="panel"><div class="row"><span style="flex:2"><b>${esc(c.name)}</b>
        <span class="muted small">${esc(c.business || '')}</span></span>
        <button class="ghost fixed" data-openclient="${c.id}">Open room</button>
        <button class="danger fixed" data-delclient="${c.id}">Delete</button></div>
        <div id="room-${c.id}"></div></div>`).join('')
      : '<div class="panel">No clients yet. Create your first room above.</div>'}</div>`;
  $('clientForm').onsubmit = async e => { e.preventDefault();
    await post('/api/clients', { name: $('clName').value, business: $('clBusiness').value,
      tone: $('clTone').value, notes: $('clNotes').value }); renderClients(); };
  el.querySelectorAll('[data-delclient]').forEach(b => b.onclick = async () => {
    if (confirm('Delete this client room and its history?')) { await del('/api/clients/' + b.dataset.delclient); renderClients(); } });
  el.querySelectorAll('[data-openclient]').forEach(b => b.onclick = () => openRoom(+b.dataset.openclient));
}
async function openRoom(id) {
  currentClientId = id;
  const { client, entries } = await api('/api/clients/' + id);
  const box = $('room-' + id);
  box.innerHTML = `<div style="margin-top:14px">
    <p class="small muted">Tone: ${esc(client.tone || '—')} · Notes: ${esc(client.notes || '—')}</p>
    <form data-entryform><div class="row" style="margin-top:10px">
      <select data-kind aria-label="Entry type" style="flex:none;width:auto">
        <option value="note">Note</option><option value="task">Task</option>
        <option value="promise">Promise I made</option><option value="deadline">Deadline</option>
        <option value="message">Client message</option></select>
      <input data-text placeholder="e.g. Deliver logo files" aria-label="Entry text" style="flex:2">
      <input data-due type="date" aria-label="Due date">
      <button class="go fixed">Save</button></div></form>
    <ul class="clean">${entries.length ? entries.map(e => `<li class="${e.done ? 'done' : ''}">
      <input type="checkbox" data-entrydone="${e.id}" ${e.done ? 'checked' : ''} aria-label="Done">
      <span><b>[${esc(e.kind)}${e.due ? ' · due ' + esc(e.due) : ''}]</b> ${esc(e.text)}</span>
      <button class="danger fixed" data-entrydel="${e.id}">Remove</button></li>`).join('')
      : '<li>No history yet.</li>'}</ul>
    <div class="panel" style="background:var(--soft);margin-top:14px">
      <h3>📩 New message from ${esc(client.name)}?</h3>
      <textarea data-incoming rows="3" placeholder="Paste the client's new message here…"></textarea>
      <button class="go" data-followup style="margin-top:10px">Draft my reply with Dremax</button>
      <p class="small muted">Dremax uses this room’s memory: previous tasks, tone, deadlines and promises.</p>
    </div></div>`;
  box.querySelector('[data-entryform]').onsubmit = async e => { e.preventDefault();
    await post(`/api/clients/${id}/entries`, { kind: box.querySelector('[data-kind]').value,
      text: box.querySelector('[data-text]').value, due: box.querySelector('[data-due]').value });
    openRoom(id); };
  box.querySelectorAll('[data-entrydone]').forEach(c => c.onchange = async () => {
    await patch(`/api/clients/${id}/entries/${c.dataset.entrydone}`, { done: c.checked }); openRoom(id); });
  box.querySelectorAll('[data-entrydel]').forEach(b => b.onclick = async () => {
    await del(`/api/clients/${id}/entries/${b.dataset.entrydel}`); openRoom(id); });
  box.querySelector('[data-followup]').onclick = async () => {
    const incoming = box.querySelector('[data-incoming]').value.trim();
    if (!incoming) { alert('Paste the client message first.'); return; }
    await post(`/api/clients/${id}/entries`, { kind: 'message', text: incoming });
    mode = 'client'; chatId = null; messages = []; setView('chat');
    sendMessage(`A new message just arrived from my client ${client.name}:\n\n"${incoming}"\n\n` +
      'Draft my reply using our history in this client room. Give: 1) the ready-to-send reply in a code block, ' +
      '2) what I should do next and by when, 3) a follow-up message to send if they go quiet for 2 days.');
  };
}

/* ---------- video ---------- */
function renderVideo() {
  const el = $('viewInner');
  el.innerHTML = banners() + `<h2 style="margin-bottom:14px">🎬 Video</h2>
  <div class="panel"><h3>Plan a video with Dremax</h3>
    <p class="muted small">Get a hook, storyboard, voiceover script and a ready-to-paste Google Flow prompt.
    This is a plan — full AI video files need a video model/provider.</p>
    <form id="vidPlanForm"><div class="row">
      <input id="vidTopic" placeholder="What is your video about?" aria-label="Video topic" style="flex:2">
      <button class="go fixed">Plan it</button></div></form></div>
  <div class="panel"><h3>Make a 20-second moving-text video</h3>
    <p class="muted small">Works in your browser (best in Chrome). Four short lines, no sound, download when done.</p>
    <form id="vidForm"><label for="vidLines">Four lines, one per line</label>
      <textarea id="vidLines" rows="4" placeholder="Your brand here&#10;We design logos&#10;Fast and friendly&#10;Message us today"></textarea>
      <button class="go" id="vidGo" style="margin-top:10px">Make video</button>
      <p id="vidMsg" class="small muted" role="status"></p></form>
    <canvas id="vidCanvas" width="720" height="1280" hidden
      style="display:block;width:100%;max-width:280px;margin:14px auto;border-radius:18px"></canvas>
    <div style="text-align:center"><a id="vidSave" class="go" hidden
      style="padding:10px 22px;border-radius:99px;text-decoration:none;color:#fff">⬇ Save video</a></div></div>`;
  $('vidPlanForm').onsubmit = e => { e.preventDefault();
    if (!me) return openAuth();
    mode = 'video'; chatId = null; messages = []; setView('chat');
    sendMessage('Plan a short video about: ' + $('vidTopic').value); };
  $('vidForm').onsubmit = e => { e.preventDefault(); makeTextVideo(); };
}
function makeTextVideo() {
  const lines = $('vidLines').value.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 4);
  while (lines.length < 4) lines.push(lines[lines.length - 1] || 'Dremax');
  const cv = $('vidCanvas'), msg = $('vidMsg');
  if (!window.MediaRecorder || !cv.captureStream) { msg.textContent = 'This browser can’t record video. Try Chrome.'; return; }
  cv.hidden = false; $('vidSave').hidden = true; $('vidGo').disabled = true;
  const x = cv.getContext('2d');
  const frame = t => {
    const i = Math.min(3, Math.floor(t / 5)), p = t - i * 5;
    const g = x.createLinearGradient(0, 0, 720, 1280);
    g.addColorStop(0, '#2453e6'); g.addColorStop(1, '#041246');
    x.fillStyle = g; x.fillRect(0, 0, 720, 1280);
    x.fillStyle = 'rgba(143,176,255,.18)';
    for (let k = 0; k < 6; k++) { x.beginPath();
      x.arc(360 + Math.sin(t * .5 + k) * 300, 200 + k * 180, 40 + k * 14, 0, 6.283); x.fill(); }
    x.globalAlpha = Math.max(0, Math.min(1, p * 1.6, (5 - p) * 2));
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.font = '700 72px system-ui, sans-serif';
    const words = lines[i].split(' '); const rows = [''];
    words.forEach(w => { const r = rows[rows.length - 1], n = r ? r + ' ' + w : w;
      if (x.measureText(n).width > 600 && r) rows.push(w); else rows[rows.length - 1] = n; });
    rows.forEach((r, n) => x.fillText(r, 360, 640 - (rows.length - 1) * 46 + n * 92, 640));
    x.globalAlpha = 1;
  };
  const ext = MediaRecorder.isTypeSupported('video/mp4') ? 'mp4' : 'webm';
  const rec = new MediaRecorder(cv.captureStream(30), { mimeType: 'video/' + ext });
  const parts = []; rec.ondataavailable = ev => parts.push(ev.data);
  rec.onstop = () => {
    const url = URL.createObjectURL(new Blob(parts, { type: 'video/' + ext }));
    const a = $('vidSave'); a.href = url; a.download = 'dremax-video.' + ext; a.hidden = false;
    $('vidGo').disabled = false; msg.textContent = 'Your video is ready.';
  };
  frame(0); rec.start(); msg.textContent = 'Recording 20 seconds — keep this screen open.';
  const start = performance.now();
  const timer = setInterval(() => {
    const t = (performance.now() - start) / 1000;
    frame(Math.min(t, 19.9));
    if (t >= 20) { clearInterval(timer); rec.stop(); }
  }, 33);
}

/* ---------- workspace / settings ---------- */
function renderWorkspace() {
  const el = $('viewInner'); if (!me) return needLogin(el);
  el.innerHTML = banners() + `<h2 style="margin-bottom:14px">⚙ Your workspace</h2>
  <div class="panel"><h3>About me (Dremax remembers this)</h3>
    <label for="aboutName">Name</label><input id="aboutName" value="${esc(me.name)}">
    <label for="aboutText">My business, how I like answers, anything Dremax should know</label>
    <textarea id="aboutText" rows="4" placeholder="I design logos on Fiverr. Keep answers short and practical…">${esc(me.about || '')}</textarea>
    <button class="go" id="saveAbout" style="margin-top:12px">Save</button>
    <span id="aboutMsg" class="small muted" role="status"></span></div>
  <div class="panel"><h3>Install Dremax as an app</h3>
    <p class="muted small">On Android/Chrome tap Install. On iPhone: Share → “Add to Home Screen”.</p>
    <button class="go" id="installBtn" ${installPrompt ? '' : 'disabled'}>Install Dremax</button>
    ${installPrompt ? '' : '<p class="small muted">If Install is greyed out, use your browser menu → “Install app” / “Add to Home Screen”.</p>'}</div>
  <div class="panel"><h3>Notifications for scheduled calls</h3>
    <button class="ghost" id="wsNotify">🔔 Allow notifications</button>
    <p class="small muted">Reminders work while Dremax is open or installed. For guaranteed phone reminders, also export the .ics file to your calendar.</p></div>
  <div class="panel"><h3>Account</h3>
    <p class="muted small">${esc(me.email)} · ${me.role === 'admin' ? 'Admin' : 'User'}</p>
    <button class="ghost" id="logoutBtn" style="margin-top:10px">Sign out</button></div>`;
  $('saveAbout').onclick = async () => {
    const r = await patch('/api/me', { name: $('aboutName').value, about: $('aboutText').value });
    me = r.user; syncUser(); $('aboutMsg').textContent = 'Saved ✓'; };
  $('installBtn').onclick = async () => { if (installPrompt) { installPrompt.prompt(); installPrompt = null; } };
  $('wsNotify').onclick = () => 'Notification' in window && Notification.requestPermission();
  $('logoutBtn').onclick = logout;
}

/* ---------- admin portal ---------- */
async function renderAdmin() {
  const el = $('viewInner');
  if (!me || me.role !== 'admin') { el.innerHTML = '<div class="banner warn">Admin access only.</div>'; return; }
  const [stats, { users }, { usage }] = await Promise.all(
    [api('/api/admin/stats'), api('/api/admin/users'), api('/api/admin/usage')]);
  const s = stats.settings;
  el.innerHTML = `<h2 style="margin-bottom:14px">🛡 Admin portal</h2>
  <div class="statgrid" style="margin-bottom:16px">
    ${[['Users', stats.users], ['Chats', stats.chats], ['Messages', stats.messages],
       ['Client rooms', stats.clients], ['Scheduled calls', stats.scheduledCalls],
       ['AI today', stats.aiToday], ['Images today', stats.imagesToday]]
      .map(([k, v]) => `<div class="stat"><b>${v}</b>${k}</div>`).join('')}</div>
  <div class="panel"><h3>System</h3><p class="small muted">
    AI brain: ${stats.aiConfigured ? `connected (${esc(stats.textModel)} / ${esc(stats.imageModel)})`
      : '<b>not connected — add GEMINI_API_KEY on the server</b>'}<br>
    Phone-number calls: ${stats.phoneCalls === 'configured' ? 'provider configured' : 'not configured (in-app calls work)'}</p></div>
  <div class="panel"><h3>Announcement &amp; limits</h3>
    <label for="admAnnounce">Announcement shown to everyone (leave empty for none)</label>
    <input id="admAnnounce" value="${esc(s.announcement)}">
    <label for="admLimit">Global daily AI limit per user</label>
    <input id="admLimit" type="number" min="0" value="${s.global_daily_limit}">
    <h3 style="margin-top:16px">Features</h3>
    ${Object.entries(s.features).map(([k, v]) => `<label style="display:flex;gap:10px;align-items:center;color:var(--ink)">
      <input type="checkbox" data-feature="${k}" ${v ? 'checked' : ''} style="width:20px"> ${esc(k.replace('_', ' '))}</label>`).join('')}
    <button class="go" id="admSave" style="margin-top:14px">Save settings</button>
    <span id="admMsg" class="small muted" role="status"></span></div>
  <div class="panel"><h3>Users</h3><div style="overflow-x:auto"><table>
    <tr><th>Name</th><th>Email</th><th>Role</th><th>Used today</th><th>Daily limit</th><th>Enabled</th><th></th></tr>
    ${users.map(u => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
      <td>${u.used_today}</td>
      <td><input type="number" min="0" data-limit="${u.id}" value="${u.daily_limit ?? ''}"
        placeholder="global" style="width:90px;padding:6px"></td>
      <td><input type="checkbox" data-enabled="${u.id}" ${u.disabled ? '' : 'checked'} style="width:20px"></td>
      <td><button class="ghost" data-saveuser="${u.id}">Save</button></td></tr>`).join('')}
    </table></div></div>
  <div class="panel"><h3>Recent usage</h3><div style="overflow-x:auto"><table>
    <tr><th>When</th><th>User</th><th>Type</th><th>Detail</th></tr>
    ${usage.map(u => `<tr><td>${new Date(u.created_at).toLocaleString()}</td><td>${esc(u.email || '')}</td>
      <td>${esc(u.kind)}</td><td>${esc(u.detail)}</td></tr>`).join('') || '<tr><td>No usage yet.</td></tr>'}
    </table></div></div>`;
  $('admSave').onclick = async () => {
    const features = {};
    el.querySelectorAll('[data-feature]').forEach(c => features[c.dataset.feature] = c.checked);
    const r = await api('/api/admin/settings', { method: 'PUT', body: {
      announcement: $('admAnnounce').value, global_daily_limit: Number($('admLimit').value), features } });
    config.announcement = r.settings.announcement; config.features = r.settings.features;
    $('admMsg').textContent = 'Saved ✓'; };
  el.querySelectorAll('[data-saveuser]').forEach(b => b.onclick = async () => {
    const id = b.dataset.saveuser;
    await patch('/api/admin/users/' + id, {
      disabled: !el.querySelector(`[data-enabled="${id}"]`).checked,
      daily_limit: el.querySelector(`[data-limit="${id}"]`).value });
    b.textContent = 'Saved ✓'; });
}

/* ---------- voice call ---------- */
let recognition = null, inCall = false, muted = false, callChatId = null;
function startCall(scheduled) {
  if (!me) return openAuth();
  inCall = true; muted = false; callChatId = null;
  $('callScreen').hidden = false;
  $('callTitle').textContent = scheduled ? scheduled.title : 'Dremax call';
  const greeting = scheduled?.purpose
    ? `Hello ${me.name}, this is Dremax. This call is about: ${scheduled.purpose}. How shall we start?`
    : `Hello ${me.name}, this is Dremax. What can I do for you today?`;
  $('callHeard').textContent = greeting;
  speak(greeting, listen);
}
function speak(text, then) {
  if (!window.speechSynthesis) { $('callStatus').textContent = 'Read the reply on screen.'; then?.(); return; }
  $('callStatus').textContent = 'Dremax is speaking…';
  const u = new SpeechSynthesisUtterance(text.replace(/[*#`>]/g, ''));
  u.onend = u.onerror = () => { if (inCall && !muted) then?.(); };
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
function listen() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('callStatus').textContent =
    'Voice input is not supported in this browser. Try Chrome, or end the call and type instead.'; return; }
  recognition = new SR(); recognition.lang = 'en-GB'; recognition.interimResults = false;
  $('callStatus').textContent = 'Listening… speak now.';
  recognition.onresult = async e => {
    const text = e.results[0][0].transcript;
    $('callHeard').textContent = 'You: ' + text;
    $('callStatus').textContent = 'Thinking…';
    try {
      const r = await post('/api/ai/chat', { message: text, mode: 'chat',
        depth: 'fast', chatId: callChatId || undefined });
      callChatId = r.chatId;
      $('callHeard').textContent = r.message.content;
      if (inCall) speak(r.message.content.slice(0, 1200), listen);
    } catch (err) {
      $('callStatus').textContent = err.message;
      if (inCall && !muted) setTimeout(listen, 2500);
    }
  };
  recognition.onerror = () => { if (inCall && !muted) $('callStatus').textContent =
    'I could not hear that. Tap Mute then Unmute, or check microphone permission.'; };
  try { recognition.start(); } catch { /* already running */ }
}
function endCall() {
  inCall = false;
  try { recognition?.stop(); } catch { /* noop */ }
  window.speechSynthesis?.cancel();
  $('callScreen').hidden = true;
  loadRecent();
}

/* ---------- auth ---------- */
let authMode = 'register';
function openAuth() {
  $('authDialog').showModal();
  $('nameField').style.display = authMode === 'register' ? '' : 'none';
  $('authSubmit').textContent = authMode === 'register' ? 'Create account' : 'Sign in';
  $('authToggle').textContent = authMode === 'register'
    ? 'I already have an account' : 'Create a new account';
  $('authPassword').autocomplete = authMode === 'register' ? 'new-password' : 'current-password';
}
async function logout() {
  await post('/api/auth/logout', {}).catch(() => {});
  me = null; chatId = null; messages = []; currentClientId = null;
  syncUser(); loadRecent(); setView('chat');
}
function syncUser() {
  $('avatar').textContent = me ? me.name.trim()[0].toUpperCase() : '?';
  $('sideName').textContent = me ? me.name : 'Guest';
  $('sideSub').textContent = me ? (me.role === 'admin' ? 'Admin workspace' : 'Your workspace') : 'Sign in to save your work';
  $('authBtn').textContent = me ? 'Sign out' : 'Sign in';
  $('adminNav').hidden = !(me && me.role === 'admin');
}
async function loadRecent() {
  const box = $('recent');
  if (!me) { box.innerHTML = '<p class="small muted" style="padding:0 11px">Sign in to see saved chats.</p>'; return; }
  try {
    const { chats } = await api('/api/chats');
    box.innerHTML = chats.length ? chats.slice(0, 20).map(c =>
      `<button data-chat="${c.id}" title="${esc(c.title)}">${esc(c.title)}</button>`).join('')
      : '<p class="small muted" style="padding:0 11px">No saved chats yet.</p>';
    box.querySelectorAll('[data-chat]').forEach(b => b.onclick = async () => {
      const r = await api('/api/chats/' + b.dataset.chat);
      chatId = r.chat.id; messages = r.messages; mode = r.chat.mode === 'image' ? 'image' : (MODES.some(([m]) => m === r.chat.mode) ? r.chat.mode : 'chat');
      currentClientId = r.chat.client_id || null;
      $('chatTitle').textContent = r.chat.title;
      setView('chat');
    });
  } catch { box.innerHTML = ''; }
}

/* ---------- attachment ---------- */
function clearAttachment() {
  attachment = null; $('fileInput').value = '';
  $('attRow').hidden = true; $('attThumb').hidden = true;
}
$('fileInput').addEventListener('change', async () => {
  const f = $('fileInput').files[0]; if (!f) return;
  if (f.size > 4 * 1024 * 1024) { alert('That file is over 4 MB. Use a smaller file.'); clearAttachment(); return; }
  if (['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) {
    const dataUrl = await new Promise(ok => { const r = new FileReader();
      r.onload = () => ok(r.result); r.readAsDataURL(f); });
    attachment = { name: f.name, mime: f.type,
      image: { mime: f.type, data: String(dataUrl).split(',')[1] } };
    $('attThumb').src = dataUrl; $('attThumb').hidden = false;
  } else if (/\.(txt|md|csv|json|js|ts|html|css|py|java|c|cpp)$/i.test(f.name) || f.type.startsWith('text/')) {
    attachment = { name: f.name, mime: f.type || 'text/plain', text: (await f.text()).slice(0, 30000) };
  } else {
    alert('Dremax can read JPG/PNG/WEBP images and text or code files. PDF/Word are not supported yet.');
    clearAttachment(); return;
  }
  $('attName').textContent = '📎 ' + f.name;
  $('attRow').hidden = false;
});
$('attRemove').onclick = clearAttachment;

/* ---------- wiring ---------- */
function fitInput() {
  const t = $('msgInput'); t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 160) + 'px';
}
$('msgInput').addEventListener('input', fitInput);
$('msgInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('chatForm').requestSubmit(); }
});
$('chatForm').addEventListener('submit', e => { e.preventDefault(); sendMessage($('msgInput').value); });
document.querySelectorAll('.navbtn').forEach(b => b.onclick = () => {
  if (b.dataset.view === 'chat' && mode === 'image') mode = 'chat';
  if (b.dataset.view !== 'clients') { /* keep client context only inside rooms */ }
  setView(b.dataset.view);
});
$('newChat').onclick = () => {
  chatId = null; messages = []; currentClientId = null; mode = 'chat';
  $('chatTitle').textContent = 'Dremax AI Agent™'; setView('chat'); $('msgInput').focus();
};
$('menuBtn').onclick = () => $('sidebar').classList.toggle('open');
$('exportBtn').onclick = () => {
  if (!messages.length) { alert('Nothing to export yet. Start a chat first.'); return; }
  const text = 'Dremax AI Agent™ — chat export\n\n' + messages.map(m =>
    (m.role === 'user' ? 'You: ' : 'Dremax: ') + m.content +
    (m.image_data ? '\n[image attached in app]' : '')).join('\n\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'dremax-chat.txt'; a.click(); URL.revokeObjectURL(a.href);
};
$('callBtn').onclick = () => startCall(null);
$('endCallBtn').onclick = endCall;
$('muteBtn').onclick = () => {
  muted = !muted;
  $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
  if (muted) { try { recognition?.stop(); } catch { /* noop */ } speechSynthesis?.cancel();
    $('callStatus').textContent = 'Muted'; }
  else listen();
};
$('authBtn').onclick = () => me ? logout() : openAuth();
$('authToggle').onclick = () => { authMode = authMode === 'register' ? 'login' : 'register'; openAuth(); };
$('authClose').onclick = () => $('authDialog').close();
$('authForm').addEventListener('submit', async e => {
  e.preventDefault(); $('authError').textContent = '';
  try {
    const r = await post('/api/auth/' + authMode, {
      name: $('authName').value, email: $('authEmail').value, password: $('authPassword').value });
    me = r.user; $('authDialog').close(); syncUser(); loadRecent(); setView(view);
    loadCallsForReminders();
  } catch (err) { $('authError').textContent = err.message; }
});
async function loadCallsForReminders() {
  if (!me) return;
  try { window.__dremaxCalls = (await api('/api/calls')).calls; checkCallReminders(); } catch { /* feature off */ }
}
const savedTheme = localStorage.getItem('dremax-theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
else if (matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.theme = 'dark';
$('themeBtn').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('dremax-theme', next);
};
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

(async function init() {
  try { config = await api('/api/config'); me = config.user; } catch { /* offline shell */ }
  syncUser(); loadRecent(); setView('chat'); loadCallsForReminders();
})();
