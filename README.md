# Dremax AI Agent™

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933)
![Status](https://img.shields.io/badge/status-v1%20prototype%20%2B%20hosted%20code-blue)

> **Project status:** Dremax v1 is built and tested. A shareable prototype is available through Muse, and this repository contains the standalone hosted version. Free public test deployment is configured in `render.yaml`; production deployment with a persistent disk can be enabled later when hosting and Gemini billing are ready.

**Developer docs:** [Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)


Your own personal AI agent — standalone, shareable, and installable as a web app.
It does **not** run inside Claude. It has its own backend, its own database, your
admin portal, and its own AI brain (Google Gemini, called from the server).

**What it does**

- Chat with modes: Chat, Code (intensive coding), SEO, Fiverr research, Grammar
  (Wikipedia-standard English), Client help — with Fast / Balanced / Deep depth
- Image generation (describe it, or attach a reference photo), with download
- **Client Memory Rooms** — Dremax's special feature. One room per client: tone,
  previous tasks, deadlines, promises. Paste a new client message and Dremax
  drafts a reply that remembers everything, plus a follow-up if they go quiet.
- Goals, content calendar, 7-day planning, moving-text video maker + video planner
- **Scheduled voice calls** — schedule a call with Dremax (once, daily, weekly),
  in-app reminder + browser notification, `.ics` export to your phone calendar,
  and a Join-call voice screen (speak, Dremax answers out loud)
- File/image upload in chat, copy, Try again, follow-up chips, chat Export
- Accounts for you and your friends, dark/light mode, phone + desktop
- **Admin portal for you**: stats, users (enable/disable, per-user daily limits),
  global limit, announcement banner, feature on/off switches, usage log
- SEO-ready public landing page (title, meta, Open Graph, JSON-LD, robots, sitemap)
- Installable PWA: friends can add Dremax to their home screen

---

## The honest limits (read this first)

1. **The AI brain needs an API key.** Dremax calls Google's Gemini API from the
   server. The key is a server secret — it is never inside the web page, so
   nobody can steal it. Text chat can start on Gemini's free tier (with limits).
   **Image generation needs billing enabled** on the Google project and costs
   money per image. Set daily limits in the Admin portal so friends can't run
   up your bill.
2. **Scheduled calls are in-app voice calls**, like talking to Dremax in the
   browser. Calling a real **phone number** needs a telephony provider
   (e.g. Twilio), a phone number, and paid usage. The backend is ready for it
   (env placeholders, disabled by default) but v1 does not fake phone calls.
3. **Reminders** fire while Dremax is open/installed. For a guaranteed phone
   reminder, also add the `.ics` file to your phone calendar.
4. **SEO**: the landing page is built to be indexable, but ranking needs a real
   domain, useful content, and links from other sites. Nobody can guarantee
   Google rankings.
5. **Your Gmail is not the database** (that would expose your private inbox).
   Dremax uses its own SQLite database file on your server.

---

## Run it on your own computer (test first)

You need **Node.js 22.5 or newer** (24 recommended) from <https://nodejs.org>.
Dremax has **zero dependencies** — there is nothing to install.

```bash
cd dremax-ai-agent
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-unique-password' npm start
```

Open <http://localhost:3000> (landing page) and <http://localhost:3000/app>.
Sign in with the admin email/password above. Without a Gemini key, everything
works except AI answers/images, which show a clear "not connected yet" message.

Run the built-in tests any time with:

```bash
npm test
```

## Step 1 — Get your Gemini API key

1. Go to <https://aistudio.google.com/apikey> and sign in with your Google account.
2. Click **Create API key** and copy it. Treat it like a password.
3. For **image generation**, enable billing on that Google Cloud project
   (image models have no free tier). Set a budget alert so there are no surprises.
4. Check current model names at <https://ai.google.dev/gemini-api/docs/models>.
   Defaults in Dremax: text `gemini-2.5-flash`, image `gemini-2.5-flash-image`.
   If Google renames models, just change the env vars below — no code change.

## Free public link (start here if you have no hosting budget)

The included `render.yaml` now uses Render's **free** web-service plan and no disk, so it should not ask for hosting payment. In Render, choose **New → Blueprint**, select this repository, paste the secret environment values when asked, and deploy. Render gives a public `.onrender.com` link that anyone can open and install from.

Free limits: the service sleeps after inactivity, the first visit can be slow, and the SQLite database in `/tmp` can reset. Use this to share and test Dremax. Gemini text can use the free tier within quota; image generation still needs Google billing, so turn images off in Admin if billing is not enabled.

## Step 2 — Put Dremax online properly (Render example)

Any host that runs Node with a **persistent disk** works (Render, Railway, a VPS).
Avoid serverless/ephemeral hosts for the database file, or accounts/chats will
be lost when the filesystem resets.

**Render (beginner-friendly):**

1. Put this folder in a GitHub repository (the `.gitignore` already keeps out
   `.env`, the database, and secrets — never commit a real key).
2. On <https://render.com> → **New → Web Service** → connect the repo.
   - Build command: `echo ok` (nothing to build)
   - Start command: `npm start`
   - Or use the included `render.yaml` Blueprint: **New → Blueprint**.
3. Add a **persistent disk** (1 GB is plenty) mounted at `/data`.
   Note: disks need a paid Render instance. A free instance without a disk
   will lose the database on restart — fine for a quick test, not for real use.
4. Set these **environment variables** in Render (see `.env.example`):

   | Variable | Value |
   |---|---|
   | `GEMINI_API_KEY` | your key from Step 1 |
   | `GEMINI_TEXT_MODEL` | `gemini-2.5-flash` (check current names) |
   | `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` |
   | `ADMIN_EMAIL` | your email — this account becomes admin |
   | `ADMIN_PASSWORD` | a long, unique password |
   | `ADMIN_NAME` | `Emmanuel` |
   | `DATABASE_PATH` | `/data/dremax.db` |
   | `APP_URL` | your site address, e.g. `https://dremax.onrender.com` |
   | `NODE_VERSION` | `24` |

5. Deploy. Open your `APP_URL`, sign in as admin, and check **Admin portal →
   System** says the AI brain is connected. Then send yourself a chat and
   create one image to confirm billing/quota work.
6. After your first admin login you may delete `ADMIN_PASSWORD` from the env
   vars (your account already exists). Keep `ADMIN_EMAIL` so you stay admin.

**Railway / VPS:** same idea — `npm start`, set the same env vars, and point
`DATABASE_PATH` at a persistent volume/folder. On a VPS, put Dremax behind
HTTPS (e.g. Caddy or nginx + Let's Encrypt) so cookies and PWA install work.

## Step 3 — Share it and install it

- Send friends your `APP_URL` link. They create an account and can use Dremax.
- **Install as an app:** Android/Chrome → menu → *Install app*. iPhone Safari →
  Share → *Add to Home Screen*. (Install needs HTTPS — your hosted link has it.)
- Control costs in **Admin portal**: global daily limit, per-user limits,
  turn image generation or registration off, post an announcement.

## Step 4 — Your domain + SEO (when ready)

1. Buy a domain and point it at your host (Render: Settings → Custom Domains).
2. Set `APP_URL` to `https://your-domain.com`.
3. In `public/index.html`, replace the two `your-dremax-site.example.com`
   canonical/Open Graph URLs with your domain.
4. Add the site to Google Search Console and submit `https://your-domain.com/sitemap.xml`.
5. Write helpful public content and get links — that's what actually ranks.

## Updating Dremax later

Edit the files, commit, and redeploy (Render auto-deploys from GitHub).
The database on the persistent disk is untouched by deploys. Back it up by
downloading `/data/dremax.db` from your host now and then.

## Project layout

```
server.js          Backend: auth, database, AI/image proxy, admin, scheduled calls, SEO files
public/index.html  Public landing page (SEO)
public/app.html    The app shell (sidebar, welcome, chat, call screen)
public/app.js      App logic (modes, clients, goals, calendar, calls, video, admin)
public/styles.css  Deep-blue Dremax design + glass "D" logo
public/sw.js       Service worker (installable/offline shell; API never cached)
public/manifest.webmanifest, icon-192.png, icon-512.png
test/smoke.mjs     `npm test` — 34 checks, no API key needed
render.yaml        Optional Render Blueprint
.env.example       Every environment variable, explained
```

## Security notes

- Passwords are salted + hashed (scrypt); sessions are httpOnly cookies.
- The Gemini key exists only in server env vars; the browser never sees it.
- Rate limiting, usage limits, upload size/type limits, security headers,
  and safe markdown rendering (model/user HTML cannot inject markup).
- Keep registration closed or limits low if you share the link publicly —
  every AI/image call is billed to **your** Google project.

## Ideas for v2

- Real outbound phone calls via Twilio (env placeholders already in place)
- Password reset by email, Google sign-in
- Streaming answers, PDF/Word reading, web search for live Fiverr/SEO data
- Payments/subscriptions so friends can pay for their own usage
