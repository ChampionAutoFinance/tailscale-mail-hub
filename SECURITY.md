# Security Notes

Do not commit `.env`, `data/`, `certs/`, OAuth client JSON files, SMTP passwords, encryption keys, or exported mail data.

The local encrypted store contains OAuth refresh tokens. Treat `data/key.bin` and `data/mail-store.enc` as secrets. If either is exposed, revoke the affected Google OAuth tokens and rotate credentials.

By default, the app only accepts loopback and Tailscale `100.64.0.0/10` clients. Only set `ALLOW_NON_TAILSCALE_BIND=true` for localhost development or when you are providing equivalent network controls.
