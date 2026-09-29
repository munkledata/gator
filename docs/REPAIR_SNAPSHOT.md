# Repair snapshot protocol

The Android app may remove locally cached server rows only after it completes its own full repair
crawl and the server proves that the token-bound pages came from one unchanged read universe. The
token proves source stability, not crawl completeness: the client must still follow every pagination
cursor, cover every required chat, and observe each terminal page. This protocol is an integrity
fence, not an authentication mechanism; every route still uses the normal API credential.

Clients must first require `supports_repair_snapshot === true` from authenticated
`GET /api/v1/server/info`. A missing or false capability means the client must keep its older,
additive-only refresh behavior and must not delete local rows based on absence. The capability
advertises protocol support, not current availability: `begin` can still return a typed error when
RCS is enabled or Apple `chat.db` is temporarily unavailable.

1. Begin with `POST /api/v1/sync/repair-snapshot` and `{ "action": "begin" }`. The response supplies
   a version-1 UUID token and its `expiresAt` expiry in Unix epoch milliseconds.
2. Send `x-gator-repair-snapshot: <token>` on every `POST /api/v1/chat/query`,
   `GET /api/v1/chat/:guid/message`, and `GET /api/v1/message/deleted` page. A successful page echoes
   the exact header value. The client must reject a success response whose echo is missing or differs.
   Start the durable deletion crawl with
   `GET /api/v1/message/deleted?after=0&ledger=1`. While `hasMore` is true, send the returned opaque
   `cursor` on the next request (retain `ledger=1`; `continuation=1` is not required). The terminal
   response also carries the checkpoint and `hasMore: false`; do not substitute the legacy
   timestamp watermark for this loop.
3. After the client has independently verified its complete crawl, finish with the original unbound
   transport using `POST /api/v1/sync/repair-snapshot` and
   `{ "action": "finish", "token": "<token>" }`. Only the combination of the client's complete-crawl
   checks and `{ "stable": true }` permits absence-based local reconciliation. Use
   `{ "action": "cancel", "token": "<token>" }` to release an abandoned lease.

The client may apply each durable deletion page as it arrives only when that page's tombstones and
returned cursor commit atomically and idempotently. A failed repair attempt therefore cannot advance
past unapplied tombstones. Stage the complete current-message set and every absence candidate until
`finish` returns `{ "stable": true }`; only that stable finish authorizes absence-based settlement.
The current client deliberately lets an existing durable tombstone win over later history ingestion.
It does not infer that a message was restored merely because the message appears in a current-message
crawl while the append-only deletion ledger still contains its deletion. True recovered-message
resurrection needs an explicit server signal and is deferred; page ordering must never silently
resurrect deleted content.

Leases belong to the authenticated principal and the process that issued them. They are one-shot,
expire after two hours, and are capped at four active leases per principal and 64 per process. Begin, each bound page, and
finish compare `PRAGMA data_version` from the same long-lived read-only Apple `chat.db` connection,
the configuration authority generation/revision, and the durable deletion ledger's runtime epoch and
head. Begin first observes the current Recently Deleted source into that ledger. A database or ledger
change, expiry, daemon restart, worker rotation, a changed header, or a page handled by another process
fails closed. A same-process origin change is not visible to the lease, so the client must pin its
origin itself. A missing echo cannot be inferred by the server, so the client must treat it as a failed workflow.

A token-bound page that reaches its handler and then fails, or a failed `finish`, invalidates that
repair attempt. An earlier authentication or input rejection may leave the lease alive, but the client
must still abandon the workflow, cancel on a best-effort basis, and begin a new crawl. Only a capacity
rejection before `begin` creates a lease is marked retryable.

The server refuses snapshot repair when Apple `chat.db` is unavailable or RCS is enabled. The RCS
cache is intentionally bounded and does not yet expose a complete mutation stamp, so its absence
cannot authorize deletion. Older servers without this route can support only an additive refresh:
the app must retain local rows and its existing sync marker.
