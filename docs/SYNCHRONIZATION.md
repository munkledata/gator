# Versioned message-state synchronization

The October 2026 implementation adds an opt-in deletion/restoration stream and provider-scoped
repair. It leaves the legacy delete-only API and unversioned snapshot contract in place. The
matching Gator client must negotiate the new capabilities; these source changes do not install or
release either application.

## Authority and ordering

`provider: "imessage"` covers the local Apple Messages database, including SMS. Its UUID
`providerEpoch` is bound to the opened database file's canonical path and filesystem identity.
Replacing that file requires a server restart and a new provider epoch. It is not a claim to have
verified Apple's signed-in account. RCS has its own namespace and is excluded from these snapshots.

`ledgerEpoch` identifies one append-only event history. Events have `guid`, nullable `chatGuid`,
`sequence`, and either `kind: "deleted"` with a Unix-millisecond `dateDeleted` (possibly fractional)
or `kind: "restored"` with `dateDeleted: null`. Sequences are canonical decimal strings in the
signed 64-bit positive range; never convert them to JavaScript numbers. Snapshot positions and
retention floors also allow zero. Delete → restore → delete creates three ordered transitions,
even when source deletion timestamps are equal.

Restoration requires the exact GUID in a successful source transaction, active chat membership,
and no Recently Deleted membership. Disappearance, a failed read, or a missing page never proves
restoration. Ambiguous identities fail closed. State and events commit together in `config.db`;
an independent, fsynced witness commits before any event or checkpoint is published. A witness
write failure quarantines that instance. Normal restart preserves authority; detected rollback
rotates the ledger identity. Follow the [restore procedure](OPERATOR_RUNBOOK.md#synchronization-after-an-application-state-restore)
when restoring an entire profile: copying both database and witness can conceal an old shared
history prefix.

## Negotiation and endpoints

Server information advertises `supports_message_state_sync`, `message_state_sync_version: 1`,
`imessage_provider_epoch`, and `supports_provider_repair_snapshot`. Availability requires a verified
source and usable durable authority. Requests use the existing authenticated transport and standard
response envelope. Do not put credentials, cursors, message GUIDs, or snapshot tokens in URLs/logs.

| Operation | Request body | Result data |
| --- | --- | --- |
| `POST /api/v1/sync/message-state` | `{version:1, provider:"imessage", cursor?}` | identity, `events`, `cursor`, `hasMore`, `sequence`, `boundary`, `prunedThrough` |
| `POST /api/v1/sync/message-state/message` | `{version:1, provider:"imessage", providerEpoch, guid}` | `{message}` for an exact, currently active identity |
| `POST /api/v1/sync/message-state/presence` | `{version:1, provider:"imessage", providerEpoch, guids}` (1–500 distinct) | identity epochs, `sequence`, and per-GUID `results`: `active` with its one `chatGuid`, `absent`, or `ambiguous` |
| `POST /api/v1/sync/repair-snapshot` | `{version:2, provider:"imessage", action:"begin"}` | identity, `token`, `expiresAt`, `checkpoint`, `sequence` |
| Same snapshot endpoint | `{version:2, provider:"imessage", action:"finish", token}` | same identity and exact begin checkpoint/sequence, `stable:true` |
| Same snapshot endpoint | `{version:2, provider:"imessage", action:"cancel", token}` | `{version:2, provider:"imessage", action:"cancel", cancelled}` |

Read operations require `messages:read` for device credentials. All are REST-only, strict-body
operations and reject query parameters. The Socket.IO `message-state-changed` event uses the same
identity and event fields, delivered only to that device scope. Realtime ordering is per message;
it never advances the client's contiguous REST checkpoint. Existing push delivery remains in place.

Presence is the positive proof a client needs before hiding a message it already holds: `absent`
means no source row, only Recently Deleted, or no chat; `ambiguous` (several source rows or several
active chats) proves nothing. The handler observes pending transitions and reads the ledger head
before the source snapshot, so every answer is at least as new as the reported `sequence` and any
later transition outranks a client mark stamped at it. Servers advertise it with
`supports_message_state_presence`; an untyped 404 from the single-message route is never a deletion.

The maximum event page is 500. Cursors are capped at 2,048 characters and authenticate the caller,
both epochs, the applied sequence/hash, and a fixed upper sequence/hash. Replaying a page is safe;
a terminal cursor starts a later crawl at the current head. Missing/corrupt history is an error,
never an empty success. Malformed request fields (including empty or oversized cursors) receive
400 validation errors. Well-shaped unusable cursors receive `409 repair_required`; temporary
source/authority failures receive `503 message_state_unavailable`. Active hydration returns 404
when current positive proof is absent. A restored event whose payload can no longer be fetched
requires a fresh snapshot instead of showing stale cached content.

## Snapshot and client commit rules

Begin captures a fixed checkpoint. Every ordinary chat/message page must include the owner-bound
`x-gator-repair-snapshot` header. The server selects Apple-only chats **before** pagination and
rejects RCS chat requests under this lease. The client must traverse every page and validate its
coverage before finish; the server lease alone does not prove that a caller fetched all history.
Changes to the source or synchronization authority, expiry, a wrong caller, or unfinished requests
invalidate the lease. Finish returns the exact begin checkpoint, never a newer one.

The client retains separate server state and existing local deletion receipts. Ordered server
restoration can clear only server-owned hiding. It cannot restore local message deletions, chat
history deletions, or ambiguous receipts inherited from old versions. A complete snapshot can
hide absent Apple rows using reversible server state while retaining their content and local work.
RCS rows, queued outgoing work, and protected local rows are outside that cleanup. Old-epoch server
state cannot act as current authority. Ordinary delayed message upserts do not undo snapshot absence;
an ordered restore or another successful scoped snapshot supplies that proof.

Network reads happen outside the database writer. Bounded client transactions apply events and
their REST continuation together; realtime events use the existing durable incoming queue.
Restoration payloads and proven chat ownership may commit before a replayable page completes;
REST state transitions and the page checkpoint commit together. Replaying an ownerless live restore
can fill in its proven owner without weakening sequence ordering or clearing a newer deletion.
A page validates every event, then projects only the last state for each message, retaining any
consistent known owner. Conflicting owners reject the page before hydration or writes. This prevents
an intermediate restore from briefly exposing a message whose final state on the page is deleted.
A page cannot acknowledge unapplied transitions. Repair also checks the captured local write fence before reconciliation,
so intervening writes cancel the stale attempt. Restart or interrupted repair retries from durable
state rather than assuming the previous attempt completed.

Foreground synchronization allows up to 1,000 event pages per call; background prerequisite
recovery allows five. Reaching a limit with more history available preserves the last committed
checkpoint and reports incomplete recovery instead of success. A later foreground refresh or
eligible event resumes from that checkpoint. Background recovery does not guarantee an automatic
retry or perform a full provider snapshot; repair-required authority needs foreground recovery.
Histories exceeding the foreground limit need another refresh.

## Retention and operating limits

No timer or automatic pruning policy is enabled. A local administrator may explicitly call
`POST /api/v1/admin/sync/message-state/prune` with
`{version:1, provider:"imessage", ledgerEpoch, providerEpoch, expectedHead, through, maxRows?}`.
Each transaction removes at most 500 events only after comparing the captured authority/head.
It returns `prunedThrough` and `removed`; repeat only with a deliberately chosen retention target.
Current per-message state and an authenticated floor anchor survive pruning. A checkpoint exactly
at the floor remains valid; one below it must repair. Device credentials and remote local-admin
tokens cannot use this operation. No user data was pruned during implementation.

Choose a retention window from the intended offline interval and real storage measurements before
enabling scheduled cleanup. With short synthetic IDs, 50,000 deleted messages followed by 50,000
restores used about 30.7 MB for ledger/current-state storage plus the fixture's base schema. A
50,000-message initial observation took about 506 ms, a changed-source scan about 320 ms, and all
restores about 843 ms, including durable witness writes and excluding network fanout/client work.
An unchanged-source check took about 0.07 ms. These are local measurements, not universal limits.
Large changed-source scans remain synchronous and can briefly delay other server work.

RCS recovery remains additive until its provider supplies a provable complete-history boundary.
Older clients cannot recover restoration through the legacy delete-only stream. Automated tests
use synthetic databases and transport fixtures; physical-phone acceptance and production release
remain separate checks against the exact installed artifacts.
