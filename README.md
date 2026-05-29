# Tailscale Mail Hub

A standalone, self-hosted Gmail dashboard for private networks. It can read multiple Gmail inboxes, show sent/outbox mail, send email through Gmail OAuth, and keep local cached metadata in an encrypted store.

The app has no runtime npm dependencies and is designed to bind to a Tailscale address by default.

## Features

- Google OAuth login
- Connect multiple Gmail accounts
- Unified inbox with multi-account filtering
- Inbox, outbox/sent, and all-mail views
- Compose and send email with Gmail OAuth `gmail.send`
- Optional SMTP fallback through `SMTP_ACCOUNTS_JSON`
- Auto-refresh every 45 seconds while the browser tab is visible
- Local encrypted storage for tokens, cached message metadata, and users
- Loopback/Tailscale request allowlist

## Quick Start

```bash
cp .env.example .env
npm start
```

Open the printed URL. On first run, create an admin password or configure Google OAuth from:

```text
/google-setup
```

## Local Development Without Tailscale

Set these values in `.env`:

```text
HOST=127.0.0.1
PORT=8787
BASE_URL=http://127.0.0.1:8787
ALLOW_NON_TAILSCALE_BIND=true
GOOGLE_REDIRECT_URI=http://127.0.0.1:8787/auth/google/callback
```

Then add the exact redirect URI above in Google Cloud Console.

## Tailscale Deployment

If Tailscale is running, `HOST` can be left blank and the app will auto-detect a `100.64.0.0/10` tailnet address. Use the printed URL to access the app from devices on your tailnet.

Example redirect URI:

```text
http://YOUR-TAILSCALE-IP:8787/auth/google/callback
```

## Google OAuth Setup

Create a Google OAuth Client ID of type **Web application**. Add the exact callback URL used by this app:

```text
http://YOUR-HOST:8787/auth/google/callback
```

The app can store the Google Client ID, Client Secret, and Redirect URI in the encrypted local store from `/google-setup`, so you do not have to put OAuth credentials in `.env`.

Requested scopes:

```text
openid
email
profile
https://www.googleapis.com/auth/gmail.readonly
https://www.googleapis.com/auth/gmail.send
```

Existing connected accounts that were authorized before `gmail.send` was added must be reconnected once before they can send.

## Storage

The app creates these local files under `data/`:

- `key.bin`: local encryption key when `APP_ENCRYPTION_KEY` is not set
- `mail-store.enc`: encrypted users, Google tokens, cached message metadata, and settings

Never commit `data/`, `.env`, OAuth client JSON files, certificates, or logs.

## Public Repo Safety

This project is packaged with `.gitignore` rules that exclude secrets and local stores. Before publishing, run:

```bash
npm run check
rg -n "client_secret|refresh_token|access_token|private_key|BEGIN PRIVATE|SMTP_ACCOUNTS_JSON|APP_ENCRYPTION_KEY" .
```

Review any matches and make sure they are documentation, code variable names, or empty templates, not real values.
