# HOSSAM-X Employee Factory

Current repository work is an E1 foundation and WhatsApp adapter integration candidate. It is not a production-ready multi-tenant service.

## Safety defaults

- Creating E1 does not start WhatsApp.
- Startup recovery marks stale active records as `INTERRUPTED`; it never auto-starts them.
- WhatsApp starts only when `HOSSAM_AUTO_START=true` is explicitly set.
- Each employee has a separate WhatsApp auth directory under `runtime-data/whatsapp-sessions/<employee-id>/`.
- Logout/authentication failures do not trigger automatic pairing or recreate/delete auth files. Pairing-code requests are available only through an explicit operator call for an unregistered session.
- Before every initial or replacement socket, the adapter reads only `creds.json` and classifies both persisted and Baileys-loaded credentials. A `me` identity without a complete Baileys signed-device account is incomplete or corrupt even if `registered=false`; malformed or unknown auth state is refused without repairing or deleting files. Pairing codes are allowed only for a fresh session.
- Runtime data, `.env`, customer data, logs, and WhatsApp auth files are excluded from Git.

## Local setup

Use Node.js 22.9 or newer. Install runtime dependencies with `npm ci` after creating a local `.env` from `.env.example` and adding your own Groq key. Never add `.env` or session data to Git.

## Tests

The unit suite uses Node's built-in test runner and mocked WhatsApp/Groq dependencies. It does not contact WhatsApp, call Groq, or read a real session:

```sh
npm test
npm run test:e1
npm run test:whatsapp
```

## Explicit runtime start

By default, `npm start` performs safe bootstrap/recovery only. To start the E1 adapter, set `HOSSAM_AUTO_START=true` in the local environment. Do not do this on a device that already runs the golden E1 session; this repository candidate has not been deployed or paired against the golden session.

## Current limitations

- Message deduplication and session ownership are process-local; they are not durable or coordinated across multiple OS processes.
- No persistent customer conversation memory, delivery ledger, `SEND_UNCERTAIN` reconciliation, dashboard, local API, or 24/7 guarantee is implemented.
- Baileys is an unofficial WhatsApp Web integration and carries account/platform risk.
- Real pairing, Android background reliability, restart recovery with a live WhatsApp session, and multi-employee isolation require separate device-level validation.
