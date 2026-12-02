# HOSSAM-X WhatsApp Adapter

## Architecture

`WhatsAppAdapter` is an employee-specific runtime adapter. It owns one WhatsApp socket and its message/connection behavior. `EmployeeLifecycle` remains responsible for employee lifecycle states (`STOPPED`, `STARTING`, `RUNNING`, `STOPPING`, `FAILED`, and `INTERRUPTED`). Adapter connection state is separate: `DISCONNECTED`, `CONNECTING`, `CONNECTED`, `RECONNECTING`, `LOGGED_OUT`, `ERROR`, and `STOPPED`.

The lifecycle creates the adapter through `adapterFactory(employee)`. The adapter receives an explicit `sessionDir`; the default is `runtime-data/whatsapp-sessions/<employee-id>/`.

## Session ownership and safety

- One adapter in a Node process can own a given employee/session directory at a time.
- Ownership is process-local. It does not coordinate separate OS processes or devices.
- The adapter never deletes or recreates authentication directories.
- Logout/401/403 does not trigger automatic pairing or automatic credential reset. An operator may explicitly call `requestPairingCode(phoneNumber)` only for an unregistered session; the adapter never requests a code on its own.
- `stop()` clears reconnect timers, detaches event listeners, closes the socket, and releases process-local ownership.

## Connection behavior

Starting is explicit. Transient connection closes use bounded exponential retries (five attempts by default: 1, 2, 4, 8, and 16 seconds). Authentication/logout failures stop retrying. Reaching the retry limit changes the connection state to `ERROR`; it does not delete the session.

## Messages and AI

- Only direct text and extended-text messages are handled.
- Groups, broadcast/status messages, messages from the employee, and unsupported message types are ignored.
- Duplicate WhatsApp message IDs are ignored within the current process; deduplication is not durable across restarts.
- Messages for the same customer are serialized in arrival order within the process.
- Groq requests are capped at two concurrent requests and use a 20-second timeout.
- Provider, timeout, and missing-key failures return controlled fallback text.

## Environment

- `GROQ_API_KEY`: required for real Groq responses; keep it only in local `.env`/environment variables.
- `GROQ_MODEL`: optional model override; default `openai/gpt-oss-120b`.
- `HOSSAM_DATA_DIR`: optional employee/session runtime root.
- `HOSSAM_AUTO_START`: only the exact value `true` starts E1 from `index.js`; default is safe bootstrap/recovery without WhatsApp startup.

## Tests

```sh
npm test
npm run test:e1
npm run test:whatsapp
```

The unit tests use Node's built-in test runner with mocked Baileys sockets and mocked Groq/axios behavior. They do not connect to WhatsApp, call Groq, or read real auth sessions.

## Known limitations

This is an in-process E1 adapter foundation, not a production-ready multi-tenant service. It does not implement persistent customer conversation memory, a durable message ledger, `SEND_UNCERTAIN` reconcilation, cross-process session ownership, dashboards, a local API, deployment automation, or a 24/7 guarantee. Real pairing, Android background reliability, and recovery using a live WhatsApp session require separate device-level validation. Baileys is an unofficial WhatsApp Web integration and carries account/platform risk.
