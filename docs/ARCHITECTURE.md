# Dremax Architecture

Dremax AI Agent is a zero-dependency Node.js web application.

## Overview

- **Frontend:** `public/` — landing page, app shell, styles, service worker and PWA manifest.
- **Backend:** `server.js` — HTTP server, authentication, API routes, admin controls, scheduled calls and static/SEO file serving.
- **Database:** SQLite through Node's built-in `node:sqlite`. The database file path is configured with `DATABASE_PATH`.
- **AI provider:** Google Gemini is called only from the server. API keys must stay in server environment variables and must never be committed or sent to the browser.
- **Deployment:** `render.yaml` describes the production Render service with a persistent disk. Any Node host with persistent storage can run the same start command.

## Data model

The application stores users, sessions, chats, messages, goals, calendar items, client memory rooms, client entries, scheduled calls, usage records and admin settings.

## Security boundaries

- Passwords are salted and hashed with scrypt.
- Session tokens are hashed before storage and sent in httpOnly cookies.
- Admin API routes require an admin account.
- AI and image requests are rate-limited and subject to daily usage limits.
- User and model content is rendered through a safe, escaped markdown renderer.
- Gmail is not used as a database.

## Local development

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-unique-password' npm start
npm test
```
