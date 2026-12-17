# Contributing to Dremax

## Development setup

Requirements: Node.js 22.5 or newer; Node.js 24 is recommended.

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-unique-password' npm start
npm test
```

## Rules

- Never commit API keys, passwords, `.env` files, databases or user data.
- Keep AI provider keys on the server only.
- Add or update smoke tests for behaviour changes.
- Keep the interface simple, accessible and mobile-friendly.
- Document user-facing changes in `CHANGELOG.md`.

## Pull requests

Explain what changed, why it changed, how it was tested and whether any environment variables or deployment steps changed.
