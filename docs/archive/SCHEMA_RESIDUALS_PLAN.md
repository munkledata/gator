# Schema-Gap Residuals Plan

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated schema evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

**Audience:** an implementing agent (with an orchestrator) working in this repo and `~/github/bluebubbles-rn`.
**Origin:** the honest residuals documented while shipping `SCHEMA_GAPS_PLAN.md` end-to-end
(server 2026-07-16, app 2026-07-17, deployed to prod 2026-07-17). Each item below was
*deliberately accepted for v1* and recorded in code comments / commit bodies — this plan is the
consolidated backlog for closing them. Server invariants: `SCHEMA_GAPS_PLAN.md` §Invariants.
App conventions: `bluebubbles-rn/AGENTS.md` (binding — EventRouter sinks, additive named
migrations, two-project jest, redaction discipline).

Ordered by suggested execution (value ÷ effort), not severity. R2 is closed from current-Mac
evidence; R6 still needs a human at the dev Mac for minutes; everything else is agent-executable.

---

## R2 — Pin the Send Later at-send semantics — ✅ CLOSED 2026-09-01

Two intentionally scheduled current-Mac messages supplied the same privacy-sanitized transition:
pending `schedule_type=2`, `schedule_state=2`, raw `is_sent=1`; successful on-time send changed only
`schedule_state` from 2 to 3. `schedule_type`, raw `is_sent`, and scheduled `date` stayed unchanged,
and delivery/read dates were still absent immediately afterward. Stable row identity confirmed that
each observation described the same row before and after send.

The old `is_sent` belt was therefore incorrect. Production pending detection now uses only Apple's
confirmed pending query (`schedule_type=2 AND schedule_state IN (1,2)`). Pending ROWIDs are kept in
the durable listener cursor and re-read directly until terminal or removed; scheduled base dates do
not enter the ordinary global date watermark. Once that registry exists, equal-time, out-of-order,
and post-restart state-only transitions are observable exactly once in normal durable operation.
Legacy files seed still-pending rows and perform one bounded, idempotent replay of confirmed-sent rows
whose date is at or above the old watermark. A transition already below that scalar legacy watermark
cannot be reconstructed with certainty; the migration prefers bounded duplicate fanout over replaying
all historical scheduled messages. Sync/query serialization keeps `isScheduled=true` and normalizes
wire `isSent=false` only while pending, preserving the app's `isScheduled && !isSent` badge contract
even though Apple's raw value is already 1.

Cancellation was not exercised and its state remains deliberately unnamed. A separate base-date
rewrite after the terminal state transition (for example, a possible early **Send Now** behavior) was
also not observed; the listener intentionally emits the state transition once and does not watch a
terminal scheduled base date afterward. Those behaviors are outside LIVE-02's observed on-time-send
criterion and neither drives the pending predicate.

---

## R7 — Contract-fixture hygiene sweep (app) — XS — ✅ DONE 2026-07-23

> Shipped as `bluebubbles-rn` commit `93aa1d8`: the 4 fixtures' unset `dateRead` sentinels (plus
> `message.gator.json`'s `dateEdited`, the only other 0-sentinel) flipped to `null`; the other 13
> fixtures swept clean. Contract suite 25/25.

**Residual (flagged by the review-fix agent):** 4 app fixtures still use `0` where the server
emits `null` for unset dates: `message.gator.json`, `messageQueryHydrated.gator.json`,
`messageWithAttachments.gator.json`, and `chat.gator.json`'s nested `lastMessage`
(`dateRead`/`dateEdited` sentinels). Harmless today (both are falsy) but not byte-faithful —
they'd mask a `=== null` regression.

**Steps:** flip the sentinel fields to `null` (verify each against
`packages/bbd/src/serialize/messageSerializer.ts` — `appleDateToUnixMs` emits null for unset);
run the app contract suite. One commit in `bluebubbles-rn`.

---

## R1 — Missed-deletion catch-up sync (the one real user-facing gap) — S server + S app

> **HISTORICAL V1 STATUS (2026-07-23): both scalar-watermark halves shipped.** This was later
> overstated as end-to-end completion; see the current correction below and `FEATURE-08` /
> `DELETE-SYNC-01`.
>
> **Server half:** `get-deleted-messages` (GET `/api/v1/message/deleted?after=<unixMs>`,
> normal password auth) shipped in `readOperations.ts`, backed by `DeletedMessageReader.readAfterMark`
> (same delta query, caller-supplied watermark, nominal 500-row limit with soft timestamp-tie
> expansion, oldest-first). Disabled/unwired
> reader → empty list. One deliberate deviation from the design below: `after` accepts (and floors)
> fractional ms, because `dateDeleted` on the wire is Apple-nanos ÷ 1e6 and can be fractional — a
> client echoing it back must not 400. Verified: bbd typecheck + lint + 797 tests (5 new endpoint
> tests + a reader paging test).
>
> **App half (`bluebubbles-rn` commit `97ae2fd`):** `syncDeletedMessages` in
> `src/services/sync/engine.ts`, called from `runSync` after chat/message sync, gated on
> `sessionAccessors.messageDeletedSupported()`, best-effort (a failure never flips sync status).
> Watermark `sync.deletionsSyncedAt` lives in the existing kv table (no migration); first
> supported run seeds to now() WITHOUT fetching (no history replay). Applies rows via the
> idempotent `markMessageDeleted` tombstone; null `dateDeleted` → tombstone with now() fallback,
> watermark not advanced. Paging bounded at 5 pages/sync, breaks on a short page or a full page
> that can't advance the watermark. 7 engine-level tests; app suite 281 suites / 1993 tests,
> coverage:ui 76.87% (floor 70). `dbEventSink.ts`'s "never reconciles" residual comment now
> points at this path; parity closed in `docs/APP_SERVER_PARITY.md`.

**Current correction (2026-09-01): R1 is open as lossless continuation/snapshot work.** The legacy
server can return more than 500 rows for a timestamp tie, which the app rejects; an exact 500-row
fractional-ms tie can repeat without advancing and starve newer deletions. The additive server path
now supplies a hard-capped opaque keyset cursor that preserves exact SQLite integers above `2^53`
while leaving old responses unchanged. Completion still requires the companion app to consume and
persist that cursor with each page in one transaction, retain an older-server fallback, and replace
its device-clock first-run seed with a history-consistent boundary. A deletion inserted behind an
already-issued cursor between HTTP requests remains a documented snapshot-consistency decision.

### Original residual and scalar-watermark design (historical)

**Residual:** a `message-deleted` event that arrives while the app is dead or app-locked is
LOST — the locked FCM path never touches the DB, and nothing else signals deletions (the
server's query/sync paths keep returning Recently-Deleted rows with no marker). The deleted
message lingers in the app forever. Documented in `dbEventSink.ts`.

**Design — server half (this repo):**
1. New REST read op `GET /api/v1/message/deleted?after=<unixMs>` (normal password auth, NOT
   admin — the phone calls it remotely; mount like `message/query`). Implementation: reuse
   `DeletedMessageReader`'s existing delta query with a caller-supplied watermark (convert ms →
   Apple ns via `unixMsToAppleNanos`); return `{ deleted: MessageDeletedV1[] }` (existing DTO),
   ordered by `dateDeleted`, capped (e.g. 500) with the cap documented. Absent table / disabled
   reader → empty array (invariant 5). The `supports_message_deleted` capability already
   advertises availability — the endpoint makes the capability flag genuinely load-bearing.
2. Tests: fixture DB round-trip, after-filtering, disabled-reader empty, route auth.

**Design — app half (`bluebubbles-rn`):**
3. Persist a `deletionsSyncedAt` watermark (kv table, like other sync marks). On the
   boot/reconnect sync path (after chat sync in `src/services/sync/engine.ts`), when
   `sessionAccessors.messageDeletedSupported()`: fetch `/message/deleted?after=<watermark>`,
   apply `markMessageDeleted` per row (idempotent — re-tombstoning is a no-op), advance the
   watermark to the max `dateDeleted` returned (first run: seed to now, do NOT replay 30 days of
   history into a fresh install — mirror the server's own seeding argument).
4. Tests: sink+repo already covered; add engine-level tests (fetch gated on capability, watermark
   seed/advance, idempotent re-run).

**Explicitly out of scope here (R1-v3, investigate before building):** *recovery* detection
(un-tombstoning a message the Mac user recovers within 30 days). A full-set reconcile can detect
it (tombstoned-locally but absent from the server's current Recently-Deleted set) **but has a
trap**: after ~30 days rows leave Recently Deleted by *permanent deletion* too — un-tombstoning
those would resurrect truly-deleted messages. Distinguishing recovery from age-out requires a
server-side existence check per candidate. Decide the product behavior first; v1's
"recovered messages stay hidden" is the documented, safe default.

---

## R4 — On-device verification pass (app device spike) — one session

**Residual:** all 7 app features are test-verified but the app's own rules (AGENTS.md) require
on-device proof for DB/FCM/screen behavior via the `docs/SPIKES.md` process. The prod server
already runs the new build, so every driver action below is real end-to-end.

**Prereq:** cut an Android build with waves A–F (`npm run release:android`, or
`expo run:android` on the AVD for the non-FCM items; note the emulator has no biometrics and
FCM needs the real phone).

**Checklist (feature → driver on the Mac/prod → expected on device):**
| Feature | Drive it by | Expect |
|---|---|---|
| Unsend + notification withdrawal | send to the phone, let it notify, then unsend in Messages | tombstone line appears; the chat's notification is withdrawn |
| Scheduled badge lifecycle | use a Mac-side Send Later row in a chat the phone syncs | badge while pending using normalized wire `isSent=false`; badge gone after state 3 |
| Genmoji | send a Genmoji from the Mac | inline emoji-size render; TalkBack reads the description; notification body uses it (and stays generic with hide-preview ON) |
| Edit history | edit a message 2–3 times from the Mac | long-press → View Edit History → ordered revisions; redaction masks bodies |
| Group events + wallpaper | change/remove a group background from the Mac | correct system lines (no "Unknown group event"); wallpaper refetches without re-opening the chat |
| Deletions | delete a message (Recently Deleted) on the Mac | message vanishes; inbox preview + position correct; unread count correct; after continuation-client adoption, a killed app reconciles on open without the scalar tie or first-sync snapshot gaps documented above |
| Read-state | read a chat on the Mac | phone's unread badge clears after next sync |

Record results in `bluebubbles-rn/docs/SPIKES.md` per its format; file bugs as skipped tests +
notes per house rules.

**Ride-along (older backlog, same session, from `analysis.md`/`AUDIT_FOLLOWUPS.md`):** F18
launchd keychain-ACL prompt on a packaged build, F17 zrok tunnel omits SPA/OAuth, F19 crash
resilience, Find My launch-refresh, `delete-chat`/`delete-message` helper support. Opportunistic
— don't block the schema checklist on them.

---

## R6 — Identify `gat=3` / `gat=5` (cosmetic) — XS + minutes of human

**Residual:** item_type 3 group_action_type 3 and 5 are deliberately unnamed (server) and render
"Unknown group event" (app). Circumstantial evidence says gat=3 is an icon-change variant
(Apple's trimmer pairs it with gat=1; message-bridge renders both as "changed the group photo").

**Steps:** in a throwaway Mac group chat: set a group **photo** → observe gat; set an
**emoji/Memoji/monogram** icon → observe; change vs set again → observe; remove → observe
(read-only snapshots per event, same query style as R2). If a value pins down: name it in
`appleConstants.ts` `GROUP_EVENT_ACTION` + add the app label branch in `groupEvent.ts` + tests.
If not: tighten the code comment with the new observations and stop — a wrong name is worse
than none.

---

## R3 — Per-message notification withdrawal (app) — M, optional

**Residual:** notifications are keyed per-chat (`notifee id = chatGuid`, Android MESSAGING
style), so withdrawing on unsend cancels the WHOLE chat's notification, including newer unread
messages. Accepted v1; annoying only for active group chats.

**Design:** keep a small persisted per-chat list of the active notification's messages
(guid/sender/text/timestamp — the data bag already carries `messageGuid`/`messageDate`). On
post: append + display the full MESSAGING `messages[]`. On unsend: remove that guid — if the
list is non-empty, re-display with the reduced array (silent update); if empty, cancel. Clear
the list on notification press/dismiss + `cancelForChat`. Respect `hidePreview` on every
rebuild. Files: `notifeeService.ts`, `intents.ts`, a tiny store; extend the notifee mock +
tests. Device-verify in the next R4-style session (jest can't prove MESSAGING re-display).

---

## R5 — Whole-chat / hard-delete detection (server P6 v2) — M–L, investigation-gated

**Residual:** deletions that skip Recently Deleted (notably whole-chat deletion) leave no
`chat_recoverable_message_join` row — v1 never emits for them. chat.db has tombstone tables
(`deleted_messages`, `sync_deleted_messages`, guid-only).

**Investigate FIRST on the dev Mac (read-only):** delete a throwaway chat; watch whether rows
appear in those tables and — critical — whether they *persist* or are pruned once CloudKit syncs
(upstream lore says `sync_deleted_messages` rows vanish after sync, which would make slow polling
lossy). Record findings. Only then design: a second reader (delta by ROWID), same
`message-deleted` event (`dateDeleted` = observed-at, since the tables carry no date), fold into
R1's endpoint, and a `chat-deleted` variant if whole-chat proves distinguishable. If pruning
makes it unreliable, document that as a permanent limitation instead of shipping a lossy
detector.

---

## Suggested execution order

| Order | Item | Size | Needs human? |
|---|---|---|---|
| — | R2 Send Later semantics — ✅ done 2026-09-01 | complete | no |
| 2 | R7 fixture sweep | XS | no |
| 3 | R1 lossless continuation/snapshot follow-up | S+S | no |
| 4 | R4 device pass (+ ride-alongs) | session | yes (phone in hand) |
| 5 | R6 gat 3/5 | XS | minutes at the Mac |
| 6 | R3 per-message withdrawal | M | device verify only |
| 7 | R5 hard-delete v2 | M–L | delete a throwaway chat |

Every item ends with the standard gates (server: typecheck + bbd/protocol suites + lint; app:
typecheck + jest + lint + `coverage:ui` ≥70%) and its own commit(s), per the parent plans.
