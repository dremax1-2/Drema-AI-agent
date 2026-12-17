# Security Policy

## Secrets

Never commit or share Gemini API keys, admin passwords, session secrets, `.env` files or database files. Production secrets belong only in the hosting provider's environment-variable settings.

## Reporting a problem

If you find a security issue, do not publish user data or credentials in a public issue. Contact the repository owner privately with a clear description and steps to reproduce the problem without exposing secrets.

## Production checklist

- Use a long, unique admin password.
- Enable billing alerts and daily AI/image limits.
- Use HTTPS and a persistent disk for the database.
- Back up the database regularly.
- Review the admin usage log before sharing the public link widely.
