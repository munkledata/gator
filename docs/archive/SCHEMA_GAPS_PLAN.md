# chat.db Schema-Gap Remediation Plan

> **Historical snapshot — superseded 2026-08-04.** This document preserves dated schema evidence.
> For current priorities and open/closed status, use
> [`REMEDIATION_PLAN_2026-08-03.md`](../../REMEDIATION_PLAN_2026-08-03.md) for current repository-wide status.

> **STATUS (2026-07-16 evening): SERVER SIDE COMPLETE — all 7 phases implemented, tested, and
> adversarially reviewed.** Commits: P1 `e81973f3`, P3 `9d4b44e1`, P7 `294cbaab`, P5 `054ba0ba`,
> P4 `fd0d2c8c`, P6 `884825ef`, P2 `66bbc430`, + review fixes `9bd157d5`. bbd suite 640 → 688
> tests (protocol 8, ui 454), typecheck + lint clean throughout; each phase its own verified
> commit.
>
> Corrections/learnings vs. the plan as written:
> - **P2 — corrected from live evidence 2026-09-01:** Send Later is macOS 15+/iOS 18+ (not
>   "14+"). Pending remains `schedule_type = 2 AND schedule_state IN (1, 2)` per Apple's own
>   IMDPersistence query. Two current-Mac on-time sends were observed as pending `type=2/state=2/
>   is_sent=1`, then sent `type=2/state=3/is_sent=1`, with `date` unchanged. This disproves the old
>   `is_sent` belt: schedule state owns suppression. The listener now durably tracks pending ROWIDs
>   so equal timestamps and restarts cannot hide the state-only transition, and sync/query DTOs
>   normalize wire `isSent=false` while state is pending. Cancellation state remains unobserved and
>   deliberately unnamed; it is not used by the pending predicate.
> - **P5:** gat 3 and 5 left deliberately unnamed (semantics unconfirmed); `gat 6 = chat
>   background removed` added (not in the plan's list).
> - **P4:** `ec` revision `d` timestamps are Cocoa **seconds**, not nanoseconds.
> - **P6:** v1 covers Recently Deleted only (hard-delete tombstones documented out of scope);
>   `supports_message_deleted` reflects the live table+column capability.
>
> **App-side work: CLOSED 2026-07-17** — all 7 features wired in `~/github/bluebubbles-rn`
> (commits `75cfb25..97e04e1`; suite 1628 → 1727 tests, adversarially reviewed with 5 findings
> fixed, incl. gating the Scheduled badge on `isScheduled && !isSent` per this repo's
> `entities.ts` contract note). The server now normalizes that wire `isSent` to false while Apple
> schedule state is pending, because Apple's raw `message.is_sent` is already 1. Details:
> `bluebubbles-rn/docs/APP_SERVER_PARITY.md`
> "✅ Closed (2026-07-17)".
>
> **The deliberately-accepted v1 residuals are consolidated in `SCHEMA_RESIDUALS_PLAN.md`**
> (missed-deletion catch-up, Send-Later at-send semantics, per-message notification withdrawal,
> device-verification pass, gat 3/5, hard-delete detection, fixture hygiene).

**Audience:** an implementing agent (Opus 4.8) working in this repo (`bluebubbles-server`) and the app repo (`bluebubbles-rn`).
**Origin:** a 2026-07-02 audit that diffed every query in `packages/bbd/src/data/imessage/` against a live macOS 26.5.2 (Tahoe) `chat.db`. **All existing queries are correct** — every selected column/table exists, and the `PRAGMA table_info` projection in `schema.ts` makes missing-column crashes impossible on older macOS. This plan closes the *feature* gaps: newer-macOS data that the read path currently drops on the floor.

Phases are ordered by value/effort and are independent unless noted — each should be its own commit (or PR), with tests, and each leaves the tree green.

---

## Invariants — read before writing any code

These are load-bearing design rules in this codebase. Violating any of them is a defect even if tests pass:

1. **The v1 wire contract is additive-only.** `packages/protocol/src/v1/entities.ts` is frozen for existing fields. New fields must be either (a) always-emitted new keys with `| null` (safe: legacy clients ignore unknown keys), or (b) presence-driven optional keys (`key?:`) that are **omitted entirely** when the feature/data is absent — never emitted as `undefined`. Follow the existing patterns: `dateEdited` for style (a), `backgroundChannelGuid` in `serializeChat` for style (b).
2. **Never reference a column unconditionally in SQL.** Every message/chat/handle/attachment column read must go through the `WANTED_*` lists + `ColumnSet.project`, or be gated with `columnSet.has("col")` (see `MessageReader.queryAfter`'s `date` fallback). Serializers read row keys defensively (`str()`/`numOrNull()`/`bool()` helpers) so an unprojected column serializes to `null`/`false`, never throws.
3. **All user/db-derived values are bound parameters** (`@name` or positional `?`), never interpolated. Identifiers only via the vetted wanted-lists.
4. **Apple magic numbers live only in `appleConstants.ts`**; Cocoa-epoch conversion only via `appleDateToUnixMs` / `unixMsToAppleNanos`.
5. **Readers degrade, never throw**: empty input → empty result; missing table/column → empty/zero (see `StatsReader.#safe`, `IMessageListener.poll`'s catch).
6. **Detection-cursor correctness**: `IMessageListener` must never miss and never re-emit. Any change to `cursor.ts` / `MessageReader.readSince` needs a written argument for both properties, plus tests in `packages/bbd/test/cursor.test.ts` and `imessageListener.test.ts`.
7. **Tests use minimal fixture DBs** (see existing `packages/bbd/test/reader.test.ts` etc. for how in-memory better-sqlite3 fixtures are built). New columns must be exercised both present and absent.

Verify after every phase: `npm run -w packages/bbd typecheck && npm test -w packages/bbd -w packages/protocol` (check `package.json` for exact script names before assuming these).

---

## Phase 1 — Emit `dateRetracted` (unsend) on the wire  ⭐ highest value, ~1h

**Problem:** `date_retracted` is selected (`MessageReader.WANTED_MESSAGE_COLUMNS`) and drives the update cursor (`cursor.ts` `DATE_FIELDS`), so an unsend correctly fires `updated-message` — but `serializeMessage` never emits it and `MessageV1` lacks the field. The client receives an update with `text: null` and no way to know the message was unsent. Upstream BlueBubbles emits `dateRetracted`; the app already understands it.

**Server changes:**
1. `packages/protocol/src/v1/entities.ts` — add to `MessageV1`, directly after `dateEdited`:
   ```ts
   /** When the message was unsent (macOS 13+ "retract"), Unix ms; null otherwise. */
   dateRetracted: number | null;
   ```
   Always-emitted (style (a) above) — matches upstream field name exactly.
2. `packages/bbd/src/serialize/messageSerializer.ts` — after the `dateEdited` line:
   ```ts
   dateRetracted: appleDateToUnixMs(numOrNull(row["date_retracted"])),
   ```
3. Tests: find the existing `serializeMessage` coverage (`grep -rl serializeMessage packages/bbd/test/`) and add: (a) a row with a non-zero `date_retracted` emits the converted Unix-ms value; (b) a row without the key emits `null`; (c) snapshot/byte-compat tests that assert exact DTO shape need the new key added.

**Acceptance:** an unsent message's `updated-message` DTO (and any query/hydration path returning messages) carries `dateRetracted` as Unix ms.

---

## Phase 2 — Apple "Send Later" scheduled messages, don't leak as new-message  ~3–4h

> **Completion correction (2026-09-01):** the original investigation/design text below is retained
> as historical planning evidence. Live observation disproved its proposed `is_sent` discriminator
> and confirmed the state-only `2 → 3` send transition described in the header. The implemented
> durable pending-ROWID registry replaces the historical date-watermark/clamp approach.

**Disambiguation:** this is about **Apple's** Send Later feature (`message.schedule_type` / `schedule_state` columns, macOS 14+), *not* the server's own scheduler (`ScheduledMessageV1` / `scheduled.test.ts`), which is unrelated.

**Problem:** a Send Later message is INSERTed into chat.db at *scheduling* time with a **future** `date`. Today the listener would (a) emit it as `new-message` immediately — clients would display/notify a message that hasn't sent — and (b) fold its future `date` into `cursor.maxDate`, which suppresses legitimate later updates whose dates are below that future watermark. (b) is a real cursor-correctness bug, not just a cosmetic one.

**Step 2.1 — ground-truth the column semantics first.** The audit DB had only `schedule_type=0, schedule_state=0` rows, so verify before coding. On the dev Mac: schedule a Send Later message in Messages.app, then inspect it (`sqlite3 ~/Library/Messages/chat.db "SELECT ROWID, guid, date, schedule_type, schedule_state, is_sent FROM message ORDER BY ROWID DESC LIMIT 5"`), wait for it to send, inspect again. Record: which values mean *pending* vs *sent* vs *cancelled*, and whether `date` changes at actual send. Cross-check against imessage-exporter's source (`WebSearch`/`WebFetch` `ReagentX/imessage-exporter` — it documents `schedule_type` 2 = scheduled). Write findings into the constants doc-comment (step 2.3).

**Step 2.2 — server changes** (adjust to 2.1 findings; the expected design):
1. `MessageReader.ts` — add `"schedule_type"`, `"schedule_state"` to `WANTED_MESSAGE_COLUMNS` (projection keeps old macOS safe).
2. `appleConstants.ts` — add the verified constants + an `isPendingScheduled(row)` predicate (pending = `schedule_type` scheduled AND not yet sent per 2.1; must return `false` when the columns are absent/undefined).
3. `cursor.ts` `advanceCursor` — **do not fold a pending-scheduled row's date fields into the max-date watermarks** (still advance `lastRowId`). Rationale to encode in a comment: at actual send, Messages updates the row (`date` → real send time and/or `schedule_state` transition per 2.1); real send time is `> maxDate` (watermarks only ever hold past timestamps), so the row re-qualifies through the date clause and gets emitted then. If 2.1 shows `date` does NOT change at send, instead **exclude pending rows from `lastRowId` advancement too** and add a `schedule_state` guard to `buildDeltaQuery` so the row re-qualifies on state change — pick whichever the evidence supports and document why.
4. `IMessageListener.poll` — skip emission for `isPendingScheduled(row)` rows (log at debug). When the row later re-qualifies (post-send), it will emit as `updated-message` since its ROWID is below the high-water mark — the app upserts on `updated-message` (see App work below; verify, don't assume).
5. Optionally emit `isScheduled: boolean` on `MessageV1` (additive) so clients can render already-synced-but-pending rows from query paths (`queryAfter`/`getChatMessages` do NOT filter — sync paths return everything; only the *live event* path suppresses).
6. Tests — `cursor.test.ts`: pending row's future date doesn't advance `maxDate`; `imessageListener.test.ts`: pending row emits nothing, then the "sent" mutation emits exactly one `updated-message`; absent-columns fixture behaves as today.

**Acceptance:** scheduling a message produces no immediate event and does not poison the cursor; the actual send produces exactly one event.

---

## Phase 3 — Genmoji attachment metadata  ~1h

**Problem:** macOS 15.1+ Genmoji arrive as attachments with `emoji_image_content_identifier` and `emoji_image_short_description` (e.g. "a smiling cat wearing a top hat" — ideal alt-text). Not selected, not emitted.

**Server changes:**
1. `AttachmentReader.ts` — add both columns to `WANTED_ATTACHMENT_COLUMNS`.
2. `packages/protocol/src/v1/entities.ts` `AttachmentV1` — presence-driven optional keys (style (b)):
   ```ts
   /** Additive (macOS 15.1+): Genmoji image identity; present only on Genmoji attachments. */
   emojiImageContentIdentifier?: string;
   /** Additive: Genmoji natural-language description (alt text). */
   emojiImageShortDescription?: string;
   ```
3. `attachmentSerializer.ts` — emit each key only when the column value is a non-empty string (mirror the `backgroundChannelGuid` pattern so non-Genmoji attachments stay byte-identical).
4. Tests: Genmoji row emits both keys; ordinary row's serialized JSON has no such keys (`"emojiImageContentIdentifier" in dto === false`); absent-column fixture unchanged.

---

## Phase 4 — `message_summary_info`: edit history & retracted parts  ~4–6h, investigate first

**Problem:** edited messages (527 in the audit DB) keep per-part edit history in the `message_summary_info` BLOB (macOS 13+). Upstream exposes it as `messageSummaryInfo`; without it clients show only the latest text.

**Step 4.1 — investigate the BLOB format** before coding: pull a real one (`SELECT hex(message_summary_info) FROM message WHERE date_edited != 0 LIMIT 1` on the dev Mac). It is a binary plist; known structure (verify): `ec` = dict keyed by part-index → array of `{ t: <typedstream attributedBody>, d: <edit date> }` revisions; `rp` = retracted part indexes; `otr` = original text range info. The existing `attributedBody.ts` decoder handles the inner typedstreams. Commit a fixture BLOB into `packages/bbd/test/` (scrub personal content — author one by editing a message in a test conversation like "test one" → "test two").
**Step 4.2 — server changes:**
1. `MessageReader.ts` — add `"message_summary_info"` to `WANTED_MESSAGE_COLUMNS`.
2. New `packages/bbd/src/data/imessage/messageSummaryInfo.ts` — `parseMessageSummaryInfo(blob: unknown)` → `{ editedParts?: Record<number, { date: number | null; text: string | null }[]>; retractedParts?: number[] } | null`. bplist parse via the `bplist-parser` dep already used by `transcriptBackground.ts`; inner text via `attributedBodyText`. Dates via `appleDateToUnixMs`. Return `null` on any parse failure (never throw — invariant 5).
3. `MessageV1` — presence-driven `messageSummaryInfo?: { … }` emitted only when parsing yields non-null **and** the message is edited/retracted (`date_edited` or `date_retracted` non-zero). Keep the wire shape the *parsed* form above, not the raw plist dump (decision: cleaner than upstream's raw passthrough; the app work below consumes this shape).
4. Tests: fixture BLOB → expected parsed shape; garbage BLOB → key omitted; unedited message → key omitted.

---

## Phase 5 — item_type / group_action_type constants: correct & complete  ~1–2h

**Problem:** the live DB contains `item_type` 4, 5, 6 and `item_type=3` rows with `group_action_type` 0, 3, 4 — `appleConstants.ts` names only item types 0–3 and group actions 0/1, and mislabels `3` as `GROUP_ICON_CHANGE` when 3 is a *family* of group events discriminated by `group_action_type` (0 = left group, 1 = icon set, 2 = icon removed, 4 = transcript background per `packages/bbd/src/data/imessage/transcriptBackground.ts`; the meaning of gat=3 and item types 5/6 must be verified — cross-ref imessage-exporter's `Variant`/`GroupAction` enums and sample rows' `attributedBody`/`payload_data` from the dev Mac before naming them; leave anything unverifiable as a documented "observed, semantics unconfirmed" comment rather than a guessed constant).

**Server changes:**
1. Extend `ITEM_TYPE` with verified values (expected: `SHARED_LOCATION: 4` — uses `share_status`/`share_direction`; add those two columns to `WANTED_MESSAGE_COLUMNS` if and only if you also emit them). Rename `GROUP_ICON_CHANGE` → `GROUP_EVENT` **only after** `grep -rn GROUP_ICON_CHANGE packages/` shows the blast radius; keep the old name as a deprecated alias if anything external could reference it.
2. Add a `GROUP_EVENT_ACTION` map for the item_type=3 sub-actions (left/icon-set/icon-removed/background-changed).
3. Update `packages/bbd/test/appleConstants.test.ts` pins.
4. No wire change required — the serializer already passes raw `itemType`/`groupActionType` numbers through. (The app interprets them; see App work.)

---

## Phase 6 — Deletion detection (`message-deleted` event)  ~1–2 days, new capability — do last

**Problem:** the ROWID/max-date cursor sees inserts and updates; a user-deleted message produces **no event**, so clients keep showing deleted content forever. chat.db has the data: `chat_recoverable_message_join` (macOS 13+ "Recently Deleted": chat_id, message_id, delete_date) and the `deleted_messages` tombstone table (guid only).

**Design (server):**
1. New reader `packages/bbd/src/data/imessage/DeletedMessageReader.ts`: gate on `tableExists(db, "chat_recoverable_message_join")`. Delta by `delete_date > @maxDeleteDate` (join `message` to recover the guid; also join `chat` for the chat guid). Extend the persisted cursor (`cursor.ts` + `FileCursorStore`) with `maxDeleteDate` — **must default to the current max on first run**, not 0, or every historical deletion replays on upgrade (mirror how `INITIAL_CURSOR` is seeded; check `FileCursorStore` migration behavior for missing keys).
2. Poll it from `IMessageListener.poll` (same tick); emit a new domain event `message-deleted` with `{ guid, chatGuid, dateDeleted }` (Unix ms).
3. Fan out in `messageFanout.ts` as socket/webhook/push type `message-deleted`. Add the DTO to `packages/protocol` (new interface, additive).
4. Hard deletes that skip Recently Deleted (e.g. whole-chat deletion) appear in `deleted_messages`/`sync_deleted_messages` tombstones — **out of scope for v1** of this phase; note it in the code.
5. Advertise the capability: add a boolean (e.g. `supports_message_deleted: boolean`) to `ServerInfoV1` (additive) so the app can gate — same pattern as `supports_header_auth`.
6. Tests: fixture with the join table (+ absent-table fixture → silently disabled); first-run seeding no-replay test; delete → exactly-one-event test.

**Note:** rows in `chat_recoverable_message_join` can be *recovered* by the user within 30 days — decide (and document) whether recovery should re-emit as `new-message` (the row's dates don't change on recover, so today it would NOT re-emit; acceptable for v1, document it).

---

## Phase 7 — `chat.last_read_message_timestamp`  ~30min

1. `ChatReader.ts` — add `"last_read_message_timestamp"` to `WANTED_CHAT_COLUMNS`.
2. `ChatV1` — additive `lastReadMessageTimestamp?: number | null`; `chatSerializer.ts` emits it via `appleDateToUnixMs` only when the key is present on the row (presence-driven, style (b) — old-macOS rows omit it).
3. Tests both ways.

---

## App-side work (`bluebubbles-rn` repo — not checked out on this machine)

The app repo must be located/cloned first. All server features above are additive and version-gated, so app work can trail server releases. For each item, first `grep` the app for existing handling — some may already exist from upstream-server compatibility.

1. **Unsend rendering (pairs with Phase 1).** On `updated-message` (socket + push paths) and on any message fetch: if `dateRetracted != null`, render the "You/[name] unsent a message" placeholder instead of the (now-null) text bubble, suppress/withdraw any delivered notification for that guid, and persist the field in the local message store (schema migration if the app uses a local DB). Verify the app's upstream-compat model may already have `dateRetracted` — then this is only wiring + UI.
2. **Upsert on `updated-message` (pairs with Phase 2).** Confirm the app treats `updated-message` for an unknown guid as an insert (the scheduled-send flow delivers the first sighting of a message as an update). If it drops unknown-guid updates, change to upsert. If the server ships `isScheduled`, hide/badge pending rows fetched via sync.
3. **Genmoji (pairs with Phase 3).** Use `emojiImageShortDescription` as accessibility label / notification fallback text for Genmoji attachments; treat presence of `emojiImageContentIdentifier` as "render as inline emoji-size image, not full-width attachment".
4. **Edit history (pairs with Phase 4).** Add a "View edit history" affordance (long-press menu) on messages where `dateEdited != null`, rendering `messageSummaryInfo.editedParts` revisions with timestamps; show "part removed" rows for `retractedParts`.
5. **Group-event rendering (pairs with Phase 5).** Audit the app's `itemType`/`groupActionType` switch: item_type 3 must branch on groupActionType (left group / icon changed / icon removed / **background changed** — on background change, refetch the chat so the new `backgroundChannelGuid` → `GET /api/v1/chat/:guid/background` picks up the new wallpaper); item_type 4 = location-share start/stop (render a system line, not an empty bubble). Ensure unknown item types render as a generic system message, never a blank bubble.
6. **Deletions (pairs with Phase 6).** Gate on `server-info.supports_message_deleted`. Subscribe to `message-deleted` (socket + webhook-driven push); on receipt, remove the message from the local store/UI (or mark deleted, per product choice) and update the chat's preview/last-message if it was the newest.
7. **Read-state (pairs with Phase 7).** Optionally use `lastReadMessageTimestamp` to reconcile per-chat read markers set on the Mac.

---

## Suggested execution order & sizing

| Order | Phase | Size | Risk |
|-------|-------|------|------|
| 1 | P1 dateRetracted | XS | none — additive field |
| 2 | P3 Genmoji | XS | none |
| 3 | P7 last-read | XS | none |
| 4 | P5 constants | S | rename blast-radius; verify semantics first |
| 5 | P2 Send Later | M | cursor correctness — needs the 2.1 investigation |
| 6 | P4 summary info | M | BLOB format verification |
| 7 | P6 deletions | L | new cursor + new event + app gating |

Each phase ends with: typecheck + full `packages/bbd` and `packages/protocol` test suites green, plus a live smoke check against the dev Mac's real chat.db where feasible (a scratch script like the audit's `check.js` — `better-sqlite3` readonly open of `~/Library/Messages/chat.db`).
