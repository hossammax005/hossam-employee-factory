# HOSSAM-X Employee Factory

Current repository work is an E1 foundation and WhatsApp adapter integration candidate. It is not a production-ready multi-tenant service.

## Safety defaults

- Creating E1 does not start WhatsApp.
- Startup recovery marks stale active employee records as `INTERRUPTED`; it never auto-starts them.
- WhatsApp starts only when `HOSSAM_AUTO_START=true` is explicitly set.
- Each employee has a separate WhatsApp auth directory under `runtime-data/whatsapp-sessions/<employee-id>/`.
- Logout/authentication failures do not trigger automatic pairing or recreate/delete auth files. Pairing-code requests are available only through an explicit operator call for an unregistered session.
- Before every initial or replacement socket, the adapter reads only `creds.json` and classifies both persisted and Baileys-loaded credentials. A `me` identity without a complete Baileys signed-device account is incomplete or corrupt even if `registered=false`; malformed or unknown auth state is refused without repairing or deleting files. Pairing codes are allowed only for a fresh session.
- Runtime data, `.env`, customer data, logs, WhatsApp auth files, and delivery-ledger records are excluded from Git.

## Local setup

Use Node.js 22.9 or newer. Install runtime dependencies with `npm ci` after creating a local `.env` from `.env.example` and adding your own Groq key. Never add `.env` or session data to Git.

## Durable message delivery

The runtime writes one local JSON ledger record per employee and inbound WhatsApp message under `runtime-data/delivery-ledger/<employee-id>/`. WhatsApp message IDs are hashed for filenames; the record retains the inbound text and generated reply locally.

- `PROCESSING`: inbound message recorded; AI reply generation may safely be retried because no send has started. If the process restarts, this state is resumed after WhatsApp reconnects.
- `REPLY_READY`: generated reply persisted before any outbound send. The saved reply is sent after WhatsApp reconnects; AI is not called again.
- `SEND_UNCERTAIN`: persisted immediately before calling WhatsApp. If the process crashes or the send call errors here, the message is **not automatically resent** because WhatsApp may already have accepted it.
- `SENT_PENDING_SAVE`: The Baileys send call resolved successfully; this is not a WhatsApp read/delivery receipt. Startup recovery can finalize this record without sending again.
- `COMPLETED`: send and ledger completion both recorded.

Records in `SEND_UNCERTAIN` require operator reconciliation through `DeliveryLedger.resolveUncertain(employeeId, messageId, outcome)`: use `confirmed_sent` only after independently verifying that the message reached the recipient, or `confirmed_not_sent` only after verifying non-delivery. The latter returns the record to `REPLY_READY`; the saved reply is resumed automatically after WhatsApp reconnects. Do not guess.

A stable WhatsApp message ID is required when the durable ledger is enabled. Messages without one are skipped rather than sent without deduplication. Ledger locks are process-local; running two Node processes against the same data directory is not supported.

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

- Delivery state is durable across process restarts, but the WhatsApp send API cannot provide exactly-once delivery here. `SEND_UNCERTAIN` is intentionally held for operator reconciliation; no automatic resend is attempted.
- Ledger locking and WhatsApp session ownership are process-local, not coordinated across multiple OS processes.
- No persistent customer conversation memory, dashboard, local API, or 24/7 guarantee is implemented.
- Baileys is an unofficial WhatsApp Web integration and carries account/platform risk.
- Real pairing, Android background reliability, restart recovery with a live WhatsApp session, and multi-employee isolation require separate device-level validation.


## Managing multiple employees (E2 foundation)

The explicit employee manager supports independent employee records and sessions while keeping creation separate from WhatsApp startup:

```sh
npm run employees -- create E2 --name "Restaurant Assistant" --role "Restaurant Support" --prompt "Answer restaurant questions using only the approved menu and business information." --model "openai/gpt-oss-120b" --max-ai 1
npm run employees -- list
```

Creation writes a STOPPED employee record only. It does not connect WhatsApp or request pairing. Each employee gets its own session directory at `runtime-data/whatsapp-sessions/<employee-id>/`, its own instructions/model/concurrency settings, and the shared `GROQ_API_KEY` from the local environment. Never commit `.env` or session data.

Before pairing, add only the intended test/customer sender:

```sh
npm run employees -- allow-sender E2 201XXXXXXXXX@s.whatsapp.net
```

Pairing is an explicit operator action for a fresh session:

```sh
npm run employees -- pair E2 201XXXXXXXXX
```

Enter the displayed code in WhatsApp > Linked Devices and keep the process running until the connection completes. Do not use this command against an existing employee session or the live E1 session.

After pairing, run one or more selected employees in a single Node process:

```sh
npm run employees -- run E2
```

Press Ctrl+C to stop the employees managed by that process. Do not launch separate manager processes against the same `runtime-data` directory; session ownership and ledger locks are process-local. A WhatsApp connection failure does not affect the existing E1 runtime in its separate directory.
