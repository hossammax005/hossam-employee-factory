# HOSSAM-X WhatsApp Adapter

## Architecture

`WhatsAppAdapter` is an employee-specific runtime adapter. It owns only WhatsApp connection and message behavior. `EmployeeLifecycle` remains responsible for lifecycle states (`STOPPED`, `STARTING`, `RUNNING`, `STOPPING`, `FAILED`, `INTERRUPTED`, and its existing recovery states).

The lifecycle creates the adapter through `adapterFactory(employee)`. Adapter connection state is separate and is exposed through `DISCONNECTED`, `CONNECTING`, `CONNECTED`, `RECONNECTING`, `LOGGED_OUT`, `ERROR`, and `STOPPED`.

## Session isolation

Each employee receives `runtime-data/whatsapp-sessions/<employee-id>/` unless `sessionDir` is supplied explicitly. Ownership is registered in process memory. A second adapter cannot claim the same employee or directory while it is active. The adapter never deletes or recreates authentication directories. Logout or invalid authentication sets `LOGGED_OUT` and does not pair again.

## Connection behavior

Starting is explicit. Stop removes listeners and reconnect timers and closes the socket. Transient closes use bounded exponential retries (five attempts by default: 1, 2, 4, 8, and 16 seconds). Logged-out status 401 and invalid authentication stop reconnecting.

## Messages and AI

Only direct text and extended-text messages are handled. Groups, unsupported message types, messages from the employee, and duplicate IDs are ignored. Customer and employee identifiers are passed explicitly. Groq requests are capped at two concurrent requests by default and have a 20-second timeout. Provider or timeout failures return a controlled fallback response.

## Environment

- `GROQ_API_KEY`: required for real Groq responses; placeholder only in `.env.example`.
- `GROQ_MODEL`: optional model override.
- `HOSSAM_DATA_DIR`: employee and session runtime root.
- `HOSSAM_AUTO_START`: if exactly `true`, `index.js` explicitly starts E1 after startup recovery. Default behavior does not start adapters.

## Tests

```sh
npm ci
npm test
npm run test:e1
npm run test:whatsapp
```

Tests use Node test runner with mocked Baileys sockets and mocked Groq/axios behavior. They never connect to WhatsApp or read real sessions.

## Known limitations

This is an in-process, single-runtime adapter foundation. It does not add dashboards, databases, pairing UI, deployment automation, customer conversation persistence, or cross-process ownership. Baileys session pairing remains a separate operational step and is never initiated automatically.
