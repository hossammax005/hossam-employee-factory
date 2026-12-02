# HOSSAM-X Employee Factory — E1 Foundation

Status: E1 data foundation and mock-tested WhatsApp adapter integration candidate. Android/Termux runtime validation and live WhatsApp integration remain pending.

## Included
- Isolated employee records and immutable configuration snapshots.
- New employees remain `STOPPED`; creation never starts a runtime.
- Configuration validation, including the MVP AI concurrency ceiling of 2.
- Create-only immutable version snapshots and per-employee serialized configuration updates.
- Initial employee record and version staged together and published by directory rename.
- Atomic replacement for mutable JSON records using unique temporary files, file sync, and rename.
- Explicit lifecycle start/stop and interrupted-startup recovery without auto-start.
- Employee-specific WhatsApp adapter/session directory.
- Process-local session ownership guard; no cross-process lock yet.
- Separate connection state, bounded exponential reconnect, and no automatic re-pair after logout/authentication failure.
- Direct text handling, process-local duplicate message suppression, per-customer in-process serialization, Groq timeout, and concurrency cap.

## Runtime storage

```text
runtime-data/employees/EMPLOYEE_ID/employee.json
runtime-data/employees/EMPLOYEE_ID/versions/v000001.json
runtime-data/whatsapp-sessions/EMPLOYEE_ID/
```

Runtime data, credentials, sessions, logs, customer data, and secrets must never be committed.

## Safe startup

`npm start` creates or loads the internal E1 record and recovers interrupted lifecycle states. It does not start WhatsApp unless `HOSSAM_AUTO_START=true` is explicitly set. Do not run this candidate against the golden E1 session before the separate deployment approval and device-level validation.

## Tests

```sh
npm test
npm run test:e1
npm run test:whatsapp
```

The mock-based tests cover bootstrap, validation, isolation, restore, immutable writes, concurrent configuration saves, lifecycle recovery, adapter states, session ownership, reconnect limits, message handling/deduplication, per-customer serialization, Groq fallback/concurrency, and startup gating. They do not establish live WhatsApp connectivity, persistence across process restarts, or 24/7 operation.

## Scope exclusions

No live credentials, WhatsApp session, customer data, Local API, dashboard, persistent customer memory, durable delivery ledger, or cross-process lock is included.
