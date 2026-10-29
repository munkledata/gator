# Gator Post-Remediation Product Plan

> **Created:** 2026-09-18
> **Status (2026-10-02):** POST-01 remains open. The current local Mac package is Gator 2.0.15
> at clean reviewed server source `6be39911...`, preserving the sync, startup-recovery, and
> helper-admission changes, with exact reviewed Messages helper `49514a1...` installed and
> authenticated on macOS 27.0.1. The current local package was built at `2026-10-02T21:27:20Z`;
> its ordinary-send identity fix still needs matching phone acceptance. The accepted boot arguments
> are active; runtime activation is no longer the blocker described in earlier checkpoints.
> Samsung Google Play 0.1.58 / code 79 now has
> positive scoped connection/sync, plain-send, exact part-zero Edit, Slam effect, whole-message
> **Delete from Mac**, and exact part-zero **Unsend** evidence. The reviewed edit-history getter and
> server reply-field classification repairs are retained in the new replacement. With the preceding
> `c4741a5...` helper/server build, one fresh Mac-originated plain message was unsent from Samsung
> at about 76 seconds: the exact Mac row has
> Apple's complete retracted-part marker `[0]`, and the cold-reopened phone retains one unsent
> tombstone with none of the original body. The earlier failures remain dated history below.
> A separate ordinary-phone-send identity/sync defect still strands a temporary copy and adds a
> duplicate bubble on chat reopen. That defect remains open and is not covered by this Mac-originated
> Unsend pass. The exact-ID helper/server/client implementation is now present, but the phone's
> database-checker reconciliation is verified; the matching Android build and real send/reopen
> acceptance remain open and are owner-deferred until the requested AMFI prerequisite is addressed.
> The formatting-sync and live-attachment defects found during device acceptance are now repaired
> in source and included in a verified replacement local Mac package. Both targeted Play-phone
> rechecks now pass: a fresh Mac-originated message displays all four styles without an optimistic
> phone draft, and a new location card remains visible through live delivery without reopening the
> chat. The initial location card was also downloaded and opened in Maps. Other location
> permission/failure/retry/privacy boundaries remain open.
> Group mutations are deferred at the owner's request on 2026-09-29; peer-visible typing needs a
> cooperating Apple participant. FaceTime remains deliberately unavailable in this package, with
> no admitted artifact and all dedicated runtime gates false. Broad `private_api` remains false.
> Earlier accepted development-client slices include availability/account status, new one-to-one
> chat, JPEG/PNG/PDF and optional captions, reactions, scheduled attachments, voice, contact cards,
> alias selection/restoration, local read/unread, part-zero reply, and local typing start/stop.
> Those dated observations are retained below and have not been silently rebound to Play code 79.
> See the current device checkpoint below for individual passes, failures, and remaining boundaries.
> **Scope:** Product capabilities intentionally deferred from remediation, not release gates

**Latest Mac installation evidence:** The 2026-10-02 **21:40 UTC** reviewed-candidate replacement
passed package/signature verification, retained matching prior app/data backups, preserved existing
state, and authenticated the unchanged reviewed Messages helper. The owner reported **Healthy after
refresh** on normal startup. A single **21:49 UTC** daemon crash recovered the owned server/RCS
processes in **2,439 ms**, with matching scoped configuration/credential/device hashes and unchanged
installed app bytes. The owner then refreshed Service Status again and confirmed **Healthy and
Ready**, closing that same-build recovery check. The precise evidence is in
[FP-032](REMEDIATION_FEATURE_PRESERVATION_FOLLOWUPS.md#fp-032--test-local-packaged-host-behavior-and-recovery).
This does not add phone-feature, versioned-upgrade, or reboot evidence.
Earlier device passes remain tied to their dated artifacts; matching Android acceptance remains open.

This plan records wanted product functionality that must not be mistaken for backward-compatibility
work. The supported target is the current Gator server and current Gator React Native client. The old
Flutter client and old BlueBubbles Server remain outside the compatibility boundary.

## POST-01 — Restore helper-dependent iMessage and FaceTime features safely

**Owner requirement (2026-09-18):** Restore the product capabilities that were unavailable when the
historical Private API helper was retired. The current runtime must remain fail-closed until a safe
replacement is ready; the old opaque helper binaries must not simply be re-enabled or shipped.

Required product capabilities:

- create new iMessage conversations;
- send iMessage attachments, audio messages, contact cards, captions, and scheduled attachments;
- send reactions, replies, mentions, effects, and attributed messages;
- edit and unsend iMessages and perform supported remote message/chat deletion;
- synchronize supported typing and read-state actions with Messages;
- rename groups, add or remove participants, leave groups, and upload or remove real group photos;
- restore supported iMessage availability, account information, and send-from-alias controls; and
- restore supported FaceTime calling, answering, leaving, link creation, and events.

Safety requirements:

- use pinned, reviewable source and reproducible Apple-Silicon build inputs;
- define a signed-artifact, Team ID, architecture, entitlement, and packaging policy;
- authenticate the exact helper build and its supported commands, not only a per-boot secret;
- validate every command payload and remove message, chat, path, and transfer data from logs;
- narrowly harden and authenticate the required SIP-disabled process boundary, and record the exact
  owner-approved host security exception;
- advertise each capability only when its complete runtime path is available; and
- retain the current fail-closed behavior until the replacement passes required Mac and phone checks.

Implementation sequence after remediation:

1. Audit the retained helper source and protocol, choose repair versus a replacement service, and
   record a small file-level implementation plan.
2. Build and verify the trusted native boundary before enabling any server route.
3. Restore server operations in small capability groups with focused contract tests.
4. Restore the matching current-Gator controls, including real group-photo selection/upload.
5. Run only the required packaged-Mac and physical-phone acceptance checks for each restored group.

### Current packaged-Mac and Samsung Play acceptance — 2026-09-29

This checkpoint supersedes earlier **current-runtime** statements that boot restoration, exact helper
installation, or authentication still block every mutation. It does not rewrite the dated historical
build evidence or close POST-01, the complete phone matrix, or release acceptance.

The initial tested Mac is macOS 27.0.1 / Apple Silicon. Its Gator 2.0.15 was bound to server source
`75537204bfe72da8740ad09544d9dc156bc77017`; installed package comparison matched all 894 files,
strict signature/package checks passed, local health and public ingress returned HTTP 200, and the
reviewed Messages helper authenticated. Its exact source is
`859636d6c9c6a1da42946e837705c5dbd2147f8d`, signed size 599808 bytes, SHA-256
`0bc83bca0fc4e151d75ebe8e8f900762d013b7a5f4e45ea70232f7c252ad2c12`.
The tested Samsung SM-S938U1 runs Android 16 / API 36 with Google Play package
`com.bluegreengatorapps.messages`, version 0.1.58 / code 79, non-debuggable. It connected with an
ordinary scoped device credential without administration privileges and completed historical sync.
Only synthetic messages in the previously owner-approved one-to-one iMessage chat were mutated.
No message bodies, addresses, coordinates, credentials, or raw screenshots are retained here.

| Required slice | Initial device result, before the sync-repair build | Remaining boundary |
| --- | --- | --- |
| Exact package/helper/runtime | **PASS** — matching installed bytes, strict signature, accepted active boot arguments, authenticated helper, local/public health | This does not admit FaceTime or certify the entire release matrix. |
| Scoped connection and historical sync | **PASS** — Play code 79 connected and synchronized | Separate account replacement and independent-device scenarios remain open. |
| Ordinary plain-text send | **PASS** — nonblank synthetic body reached the exact approved Mac chat; `is_sent=1`, `error=0` | No duplicate retry was used. |
| Exact part-zero Edit | **PASS** — same message row acquired the exact edited text and edit timestamp; `is_sent=1`, `error=0`; cold-reopened phone showed Edited | A cold resync was needed to expose trusted eligibility metadata; the combined Edit/Unsend item remains open. |
| Exact part-zero Unsend | **FAIL** — UI-eligible recent synthetic message was not retracted; phone showed Unsend Not Sent and the Mac retained it | Add privacy-safe validation-stage diagnostics, then fix the proven cause and repeat one fresh under-two-minute attempt. Current evidence does not identify a failed helper guard or prove a macOS/AMFI cause. |
| Outbound effect | **PASS** — one Slam message reached the approved Mac chat with Apple's effect identifier, `is_sent=1`, `error=0`; cold-reopened phone retained the row | Other group-dependent slices in the combined section remain open. |
| Narrow formatted message | **PARTIAL / SYNC DEFECT** — Mac's 400-byte attributed archive contains bold, italic, underline, and strikethrough; the sending phone retains them after cold reopen | Canonical server serialization emits no formatting runs. The phone persists optimistic styles locally, so a fresh device would receive plain text. Do not close formatted sync acceptance. |
| Whole-message Delete from Mac | **PASS** — exact deletion observation recorded; phone removed only the synthetic target and kept it absent after cold reopen | Apple's retained-history physical row alone is not a failed deletion. This is not recipient-facing Unsend. |
| Current location | **PARTIAL / LIVE DISPLAY DEFECT** — exactly one card delivered (`is_sent=1`, `is_delivered=1`, `error=0`), one `text/x-vlocation` attachment; reopened phone downloaded/parsed the card and opened Maps | Immediate live confirmation replaced the optimistic row with a blank canonical row lacking attachments. Reopening hydrated it. The first permission grant produced no card or feedback; foreground-lifecycle cancellation is the source-based explanation, not an instrumented cause. Required location failure/retry/privacy cases remain open. |
| Current-location confirmation Cancel | **PASS** — Cancel dismissed the confirmation; one existing card remained, zero new location-status rows appeared, and the approved Mac chat's new-location count stayed one | Source confirms Cancel invokes no acquisition/send callback. The encrypted phone queue and HTTP request absence were not directly instrumented. |
| Current location with services disabled | **PASS** — Android's master location setting was verified false; one confirmation produced Location Services Are Off with Turn on location services, then try again.; no new card or location-status row appeared and the Mac count stayed one | Not Now dismissed the dialog; the original master setting was restored and verified true. Source confirms this outcome returns before coordinate acquisition, queue admission, and the location POST; queue/request absence is a source conclusion. |
| Group mention/name/photo/add/remove/leave | **DEFERRED BY OWNER (2026-09-29)** — native compose with the two approved recipients reopened their existing conversation; nothing was sent or renamed, and the owner chose to skip this test for now | Resume with a separately approved test group. A third distinct approved iMessage recipient can provide a different roster and the four total people required for successful removal/leave. Account status had zero vetted aliases at preflight; prove the required identity before membership mutation. Leave is last. |
| Peer-visible typing | **NOT RUN** — earlier local start/stop evidence remains valid | A cooperating Apple participant must confirm outgoing typing and send typing for Samsung display. |
| FaceTime link/start/answer/leave/events | **UNAVAILABLE** — no production FaceTime artifact; dedicated gates false | Artifact admission and a real call remain separate work. |

The first location-services-off attempt stopped before its send confirmation because the UI guard
could not retain proof of the exact target chat; it was not acceptance evidence or an application
failure. After the owner unlocked Gator, the confirmation-Cancel and services-off cases above were
completed separately. Both left exactly one existing location card, no new visible location-status
row, and an unchanged Mac count of one. The master location setting was restored and verified
`true`. Foreground fine/coarse permissions are granted; no background location access was granted.
The remaining location permission, watch cancellation/timeout, retry/expiry, encrypted-storage, and
privacy/disclosure cases are not inferred from these two checks.

Source review identified the two sync defects: the original `messageSerializer.ts` did not emit
attributed formatting, while the original live `composeMessageFanout.ts` / `messageFanout.ts` path
did not hydrate attachments. Unsend's generic refusal needs a constant stage/reason diagnostic;
the unified-log `<compose failure ...>` placeholder is not an actionable helper error and must not
be mistaken for evidence of an Apple compose failure.

#### Same-day sync repair and replacement build — targeted phone rechecks passed

The replacement now installed at `/Applications/Gator.app` includes these two source fixes:

- Canonical message reads and live events emit only bounded bold, italic, underline, and
  strikethrough runs in the existing client's format. Unknown Apple attributes and raw paths are
  excluded; malformed, oversized, plain, or retraction-evidenced bodies retain the safe plain-text
  fallback. Limits are 64 KiB decoded UTF-8 text and 512 runs.
- Live new-message and updated-message events hydrate attachment metadata by the exact message
  identity and use the existing serializer, including its retraction and path-disclosure guards.
  A subsequent message update rehydrates newly available attachments. This does not independently
  detect attachment-only database changes with no message update.

Required focused verification passed: 23 decoder/existing topology checks, one formatting read-schema
check, three live-fanout checks, affected-package typechecks and touched-file lint/format checks.
The existing synthetic formatted Mac row passed serializer-to-RN-parser verification with all four
styles and unchanged text; this is source integration evidence, not fresh-sync phone acceptance.

One local `npm run package:smoke` passed using Node 24.19.0 / npm 11.19.0 / Electron 42.10.1. The
new Gator 2.0.15 package truthfully records base commit
`75537204bfe72da8740ad09544d9dc156bc77017` and `sourceDirty: true`; no release/publish was performed.
Strict installed signature verification passed, and installed-to-artifact comparison matched all
893 files with manifest SHA-256
`bfea49923aab674d2df5d64f73c46996e37e8a895fa406ee36dec1e21fa6dbea`.
The reviewed helper bytes/hash above are unchanged, and its authenticated service is healthy after
restart. Local and public ping returned HTTP 200. RCS listener readiness remains degraded; ping and
iMessage-helper acceptance must not be described as whole-server readiness.

Before replacement, installed processes, state handles, and transient locks were verified absent.
The previous app and private stopped-state backup are retained together under the owner-only
`sync-fixes-20260929.ZHFWrZPC` backup directory. All nine inventoried SQLite databases, including
`Shared Dictionary/db`, returned `ok` in the backup. The first incomplete copy was preserved when
`ditto` rejected an unused recovery socket; that exact inactive socket was moved recoverably beside
the backup, then the fresh whole-state copy was verified and published. No app/database was deleted.

After the owner unlocked Samsung, both required targeted checks passed on this replacement build:

- **Formatted server sync — PASS:** Samsung's app was force-stopped before one unique synthetic
  message was composed and sent from native Mac Messages to the approved one-to-one chat. Mac
  recorded exactly one message, a 479-byte attributed archive, `is_sent=1`, `is_delivered=1`, and
  `error=0`. Native Messages showed four distinct formatting spans. After launching the existing
  Play app and opening the exact approved chat, its screenshot visibly showed bold, italic,
  underline, and strikethrough beside a plain-text control. This new message had no optimistic
  phone draft, so its formatting came from the server. No claim is made that network instrumentation
  distinguished REST from queued delivery; the canonical schema/serializer checks above cover that
  source boundary separately.
- **Immediate live location card — PASS:** with foreground fine/coarse permission and location
  services already enabled, one explicit location confirmation sent exactly one additional card.
  The chat stayed open throughout, without a reopen, refresh, or retry. The initial optimistic text
  became an actual tappable `Location` attachment card and remained visible after Delivered; both
  old and new cards were still present in a later UI dump. The exact new Mac message had
  `is_sent=1`, `is_delivered=1`, `error=0`, one `text/x-vlocation` / `public.vlocation` attachment,
  transfer state 5, and 208 bytes. The approved chat's location-attachment count went from one to
  two and stayed two. The attachment tray's optional photo-access explanation was dismissed with
  Not Now; no photo permission or system location setting was changed.

The initial device outcomes in the table above remain historical evidence, now superseded for these
two repaired paths only. Private screenshots remain outside the repository; no coordinates or
message bodies are recorded here. Unsend, owner-deferred groups, peer typing, FaceTime, and the other
matrix boundaries remain open; these two acceptance passes do not close POST-01.

### Narrow Unsend runtime repair — 2026-09-29

The local macOS 27.0.1 selector probe found the old `messageEditChatItems` getter missing on the
text-part class. This is a proven source/runtime mismatch, not proof that the earlier failed phone
attempt reached that getter: a preceding guard might also have rejected it. The current runtime
provides signed-64-bit `numberOfPreviousEdits` and Boolean `isEditedMessagePart` at their declared
owning classes. The repaired path requires both selectors, a zero edit count, and an unedited part.
All other exact-chat, membership, plain-text, ownership, two-minute age, single-dispatch, and
post-dispatch uncertainty guards remain unchanged. Release diagnostics contain only fixed stage and
outcome labels, never message bodies, identifiers, credentials, or raw exceptions. No AMFI setting,
phone app, or FaceTime path was changed.

The six-file helper repair is committed on local helper `master` at
`c4741a5b84db6de8b67902b47d53fab72b7f9b26`, tree
`4ad1af5ad9a1fb04f81e774eee92e0c768bc60c1`. Its complete revision-named Git bundle has SHA-256
`d182fa0d53de19addad6f63ea0e3c23724c1eb7c56645a6c5b2cffefe48dde9a`; earlier bundles remain
recoverable. The existing Foundation harness passed **186 checks, zero failures**, including four
focused edit-history cases. The two replacement runtime selectors resolved **2/2**, and skeptical
source review plus `git diff --check` passed.

The Messages-only local Release build passed with locked CocoaAsyncSocket 7.6.5. Its unsigned
SHA-256 is `7d62acc2f71ff55c3d5b307cf25692885f6fd721eb6215b2fc2ac261c2fe751d`; the exact
600224-byte Apple Development-signed artifact has SHA-256
`6b76db925eba8678e21cd626625530d9d959e543d94150818030702c23ef4e16` and Mach-O UUID
`E5B6188E-988A-3106-8699-89ADB6F3C249`. Strict signature verification, arm64e architecture,
macOS 26 minimum, SDK 27, original install name, Team `L7FS2LN3TW`, hardened runtime, and empty
entitlements passed. Version 0.0.20 and protocol 3 are unchanged. The source gates, signing rules,
manifest, notices, and existing fixtures are coordinated to these exact bytes. Fourteen selected
existing artifact/admission/signing/package checks passed with zero failures.

One local `npm run package:smoke` passed using Node 24.19.0 / npm 11.19.0 / Electron 42.10.1.
The new Gator 2.0.15 records base commit `75537204bfe72da8740ad09544d9dc156bc77017` and
`sourceDirty: true`, with build time `2026-09-29T21:07:29Z`; no publication was performed.
Strict package/installed signature verification passed, and installed-to-artifact comparison matched
all **893 files**, manifest SHA-256
`8e76138f86dfb9636f04054c9ae9110329de981a731c8fc7c13cbf9b9363c849`.
The installed helper hash matches the exact new signed artifact above. Messages was gracefully
restarted; refreshed `imessage-availability-helper` and `private-api-helper-injector` services report
**HEALTHY**. Local and public ping returned HTTP 200. Overall readiness remains NOT READY with
unrelated RCS readiness problems; these scoped checks do not claim whole-server readiness.

Installed app processes, state handles, and transient locks were verified absent before replacement.
The previous app and whole stopped state remain recoverable under the private backup directory
`unsend-20260929.1o3wAN1Q`. All nine inventoried SQLite databases, including `Shared Dictionary/db`,
returned `ok` in the backup. Two temporary verification-command errors stopped before any copy or
replacement; the corrected read-only inventory/check succeeded before publication. No app/database
was deleted and no AMFI setting was changed.

The owner confirmed one fresh Samsung attempt. Exactly one synthetic message reached the approved
chat: `is_from_me=1`, `is_sent=1`, `is_delivered=1`, and `error=0`. Unsend was offered at an age of
about 42 seconds and confirmed before the two-minute limit. The phone returned **Unsend Not Sent**;
the exact Mac target retained `date_retracted=0` and the original text. No second send or automatic
retry occurred. Charging stay-awake was temporarily changed from USB-only (2) to all charging types
(15 on this phone), then restored and verified **2** after the attempt.

The new helper's actual anonymous mapping in the fresh Messages process has the exact UUID
`E5B6188E-988A-3106-8699-89ADB6F3C249` and 600224-byte size; its socket/role receipt matches the
current daemon. Thus the failed attempt is not evidence of an old or missing helper. The Release
binary contains the stage-log calls, but no matching validation-stage log appeared. The phone's
generic dialog alone cannot distinguish local rejection from server rejection.

A separate deterministic server blocker was identified: `isMessageEligibleForUnsend` treated any
nonempty `reply_to_guid` as a quoted reply. The synthetic target and several earlier accepted ordinary,
effect, formatted, and location sends all have that field populated while both actual
thread-originator fields are empty. Their references point to preceding conversation rows; the
accepted formatted command independently required an empty runtime thread identifier. Apple's exact
internal meaning of `reply_to_guid` is not claimed, but it does not prove an explicit threaded reply
on this host. Canonical read-only evaluation rejected the target even at simulated ages 42 and 80
seconds, before helper dispatch.

The server check now requires both `thread_originator_guid` and `thread_originator_part` to be empty
and no longer mistakes that other reference field for a threaded reply. Missing thread columns still
fail closed. The helper's independent `!isReply` and empty thread-identifier checks, plus every other
ownership/age/content/membership guard, remain unchanged. Only the existing focused Unsend reader
test was extended for the observed non-threaded reference, a true thread originator, and an orphaned
thread part; **one selected test passed**, with affected-package types, touched-file lint, and diff
checks passing. Independent skeptical review found no issue, and read-only canonical evaluation of
the same target now returns eligible at both simulated ages 42 and 80 seconds, where the previous
predicate returned false.

The server-only correction was then included in one verified local `package:smoke`, build time
`2026-09-29T21:28:26Z`, Gator 2.0.15 / base `75537204...` / `sourceDirty: true`, using the same
Node 24.19.0, npm 11.19.0, and Electron 42.10.1 toolchain. The helper itself is unchanged from
`c4741a5...`; no phone rebuild, helper rebuild, AMFI change, or publication was performed for this
second correction. The installed package passed strict signature verification and matched all
**893 files**, manifest SHA-256
`895aca3f1398c6ec7245a0eb112f86b7244f3d7115eae98e58c2eea8d4985ffb`.
The previous app and private stopped state remain recoverable under
`unsend-server-20260929.HkMjFtbJ`; all nine inventoried database checks returned `ok`. A UI-control
timeout did not trigger a forced shutdown or replacement; normal shutdown completed and processes,
state handles, and transient locks were checked absent before copying. Fresh helper services report
HEALTHY and local/public ping return HTTP 200, without claiming overall RCS readiness. At this
installation checkpoint, one further fresh synthetic phone check was required because the original
attempt was outside the two-minute window; it had not yet been sent or retried automatically.

During later preparation, the phone's retained offscreen chat nodes did not match its visible
Settings route. A coordinate tap opened Mark All Read confirmation; its destructive confirmation
was never submitted and Cancel was used. No read-status acceptance is claimed from this navigation
mistake. The app was restarted without clearing its data to restore a fresh navigation state;
the further test message remained unsent at that point. Cold launch then showed **Unlock Gator**,
requiring the owner to unlock the app before a fresh check. Charging stay-awake was restored to **2**.

After the owner unlocked Gator and confirmed the further check, exactly one new synthetic message
reached the approved one-to-one chat. Its exact Mac row reports `is_from_me=1`, `is_sent=1`,
`is_delivered=1`, `error=0`, and `date_retracted=0`. An initial Send tap left the draft untouched;
read-only Mac checks confirmed zero matching rows before the visible Send button was used. The
successful submission produced one canonical row, not two.

This check exposed a separate phone identity/sync blocker before Unsend could be submitted. At
about 55 seconds, the phone still showed Sent and only the basic message menu, without Edit or
Unsend. Reopening the chat added a Delivered copy alongside the retained temporary copy; the
reopened checkpoint was already about 118 seconds old, leaving no time for a verified Unsend
confirmation inside the two-minute guard. The preceding synthetic test also appears twice on the
phone although each test has exactly one Mac row. This is evidence of duplicate phone presentation,
not duplicate delivery. No Unsend command, additional test message, or automatic send retry was
submitted. The exact new row's bounded summary decoded successfully with no retracted parts and
`date_retracted=0`; no helper validation-stage log appeared. These results neither validate nor
disprove the installed helper/server corrections because this check did not reach helper dispatch.
The current next step is read-only diagnosis of send identity and phone reconciliation, not weakening
the two-minute limit or other Unsend guards. Charging stay-awake was restored and verified **2**.

Read-only source and persisted-ack inspection found that the current ordinary-send path explicitly
selects AppleScript, whose success response contains only `viaPrivateApi: false`, without the actual
Mac message GUID. The phone marks its temporary row Sent and relies on a later live message to
reconcile it; historical sync deliberately does not guess identity from matching text. The exact
new Mac row serializes with its real GUID and a complete single text part zero, without edit or
retraction evidence. Source review also proves that, once historical sync inserts the canonical GUID,
the live-echo matcher returns early and cannot heal the stranded temporary copy. A properly admitted
live echo before that insertion would satisfy the current matching predicates; why that initial echo
was missed remains unproven. No source fix is claimed for this gap. A further required Unsend check
can be isolated with an owner-confirmed fresh Mac-originated plain-text message, which has no phone
temporary send row. Durable ordinary-send repair should provide an exact canonical GUID acknowledgement,
not extend historical matching with text/time guesses. The reviewed formatted-send command currently
requires at least one real formatting range, so it must not be used as a plain-send workaround by
fabricating formatting or reopening the broad private helper.

#### Final same-day scoped Unsend acceptance — PASS

The owner confirmed one fresh Mac-originated plain-text test in the same approved one-to-one chat.
Both devices were prepared before sending; Mac Messages' own UI submitted exactly one synthetic
message. A transient computer-control `noWindowsAvailable` / timeout did not trigger a send or an
API workaround: raising the existing Messages window restored selection, and the recipient and
exact draft were verified before Return. No additional credential was created. Gator's App Lock was
observed switched off during preparation outside agent actions; the agent did not change that
setting or Secure Screen. Only charging stay-awake was temporarily changed and then restored to **2**.

The new exact Mac row reached `is_sent=1`, `is_delivered=1`, and `error=0`. Samsung received one
canonical bubble without a phone-created temporary copy, offered Unsend at about 30 seconds, and
submitted its confirmation once at a measured age of **76 seconds**, inside the unchanged two-minute
guard. The original body became null and the exact row's 115-byte summary decoded successfully:
`retractedPartIndexesComplete=true`, `retractedPartIndexes=[0]`, and `partZeroRetracted=true`.
`date_retracted` remains zero on this host; Apple's exact part-zero summary marker is the positive
retraction evidence, not a fabricated timestamp or physical row deletion. Samsung immediately showed
**You unsent a message**. One full phone-process stop/manual relaunch and chat reopen retained exactly
one unsent tombstone and **zero original synthetic-text nodes**. The retained Mac row still has a
null body and the same retraction summary. No second send, automatic retry, local deletion, or
additional source/build change was used. The diagnostic stream contained no rejection-stage entry.

This closes the scoped narrow Unsend repair/acceptance item for the currently installed server-only
correction build (`2026-09-29T21:28:26Z`, helper `c4741a5...`) and Samsung Play 0.1.58 / code 79.
It does not repair ordinary-phone-send identity reconciliation, exercise deferred group/FaceTime
paths, prove recipient-device presentation independently, or close POST-01. Previous phone passes
remain bound to their preceding artifact.

Completed acceptance slices from the dated device checkpoints (bound to their recorded builds):

- [x] Verify exact installed Mac/helper runtime and Play phone identity.
- [x] Connect/sync and send one harmless ordinary message in the approved chat.
- [x] Verify exact part-zero Edit on Mac and cold-reopened phone.
- [x] Verify one outbound effect.
- [x] Verify whole-message Delete from Mac and cold-reopened phone disappearance.
- [x] Verify one location delivery, reopened card parsing, Maps opening, and no duplicate.
- [x] Verify location-confirmation Cancel and the location-services-off response with settings restored.
- [x] Fix narrow Unsend rejection and obtain positive exact-message retraction evidence, including a cold phone reopen.
- [ ] Repair ordinary-phone-send canonical identity acknowledgement/reconciliation; prevent stranded temporary duplicates.
- [x] Restore canonical formatting serialization and prove fresh-sync rendering.
- [x] Restore immediate live attachment hydration, including the location card.
- [ ] Complete remaining required location permission/failure/retry/privacy cases.
- [ ] Complete disposable-group mutations and peer-visible typing; group mutations are owner-deferred as of 2026-09-29.
- [ ] Admit and exercise the requested FaceTime paths.

### FP-006 helper pin — 2026-10-29 repository checkpoint

The repository now pins the FP-006 Messages helper. Its bytes were built from helper source
`1881a5650d091b3e1fadfb3b9bbd4f119a32b66b`; the bundled checkpoint
`7b5d0e16d784f88d3af0807e21fb5ef50234482f` (tree `02fddf602c9a2433306543a433d6caef28976c4e`) adds
only `FP006-CONTRACT.md`. Signed SHA-256 is
`7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938`, size 658480, Mach-O UUID
`E4C958F9-50E3-3DDC-BCE8-4D5268D14000`; unsigned SHA-256 is
`23ed169dbc4c708608889415756d03fcee67e2ce7d9f729ee6e424780a04f602`; the source bundle SHA-256 is
`6fff9ab6b0262e32ff91c67eebc20e7ee5700e9db4a1dfe2a93a1c032c6d6d04`. The helper validator passed
**320 / 0** and **129/129** checked selectors resolved. No package, installation, or live check has
run against these bytes, and every FP-006 capability stays off by default. The `49514a1...` checkpoint
below is the preceding artifact.

### Ordinary-phone-send identity repair — 2026-09-29 implementation checkpoint

The approved repair adds one explicit narrow path rather than matching old duplicates by text or
timing. Helper source `49514a1c4b4b1b273c0a3eab3bb329e8ed769465`, tree
`1ab82c190972f040b561c319bbd27888ef6481a3`, adds only `send-narrow-plain-message` for bounded
unstyled text in a proven existing one-to-one iMessage chat. It invokes once and returns the actual
native message object's canonical UUID. The server's separate `/api/v1/message/imessage-text` route
requires a durable receipt before invocation and returns exactly `{guid,tempGuid,viaPrivateApi:true}`.
Explicit AppleScript requests, rich-text routes, groups, SMS/RCS, broad private API, and FaceTime are
not redirected. Successful receipts expire after 90 days; unknown outcomes remain nonexpiring
tombstones. Expiry must not authorize replay of old interrupted phone work.

The current RN source uses this route only with a proven one-to-one chat and its separate live
capability. Its durable JSON marker pins the route; a one-use retry proof exists only after a
certified not-dispatched response or a proven pre-network deferral. Claiming consumes that proof
inside the existing guarded database transaction. Unknown/interrupted admitted plain work is
terminal, never an AppleScript fallback. Review also closed malformed rich-payload downgrade and
stale listed-retry proof risks: marked payloads accept only the exact plain shape, and automatic
claims require the current payload and uncapped attempt state. Arbitrary malformed kind/chat
combinations may remain blocked in quarantine instead of being immediately retired; they cannot
authorize sending. Old stranded duplicates are left untouched because no exact temporary-to-native
identity mapping exists for them.

Required local evidence:

- [x] Helper source review, existing validator **200 passed / 0 failed**, and **23/23** relevant
      runtime selectors resolved.
- [x] Messages-only arm64e Release build, macOS minimum 26 / SDK 27, strict Apple Development
      signature verification, and **12** focused existing artifact checks passed. Signed helper
      SHA-256 is `4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3`, size 601520;
      the verified complete source bundle has SHA-256
      `170472340e6e59f77cba24c3e137f33da1f4e18d6ce2ada818f7b6dbe95e325c`.
- [x] **7** focused server checks and server/protocol typechecks passed. Two unchanged contact-card
      `no-control-regex` lint findings remain outside this slice; no global lint pass is claimed.
- [x] Local Gator package built at `2026-09-30T00:06:23Z`, full package verification and strict
      app seal passed. The installed copy matched **486 files/links** including bytes, file modes,
      and link targets. Manifest SHA-256 is
      `a445cc69e1f08b76e4e702aaec3eea1218063a10452563c2e6a04633907e0d3e`.
- [x] Previous app and stopped whole state are preserved privately together under
      `/Users/munkle/Library/Application Support/gator-state-backups/plain-identity-20260929.SNAbYhzN`.
      All **9** copied SQLite stores returned `quick_check: ok` in immutable read-only mode. The
      initial ordinary read-only `DIPS` check returned `unable to open database file (14)`;
      inspection found the stopped copy's retained SHM but no WAL, and immutable opening passed
      without modifying it.
- [x] Installed helper identity/signature verified; fresh Messages authenticated the exact admitted
      artifact. Refreshed injector and availability-helper health are **HEALTHY**; local/public ping
      returned HTTP 200. No AMFI change, reinjection, credential creation, or test send was used.
      `supports_imessage_plain_text:true` follows from reviewed source gates/connected transport; it
      was not separately observed through authenticated server-info. Overall readiness remains
      **NOT READY** for separate degraded/unhealthy RCS state.
- [x] RN focused checks passed **92/92**; the final bounded queue correction then passed its affected
      suite **52/52**, and the final TypeScript check passed. No broad suite or new test suite was run.
- [x] Reconcile and verify the phone database write checker for this exact source change. The
      initial fast run reported **79 passed / 22 failed / 14 skipped**; the HEAD comparison proved
      task-induced certificate/inventory drift, not a pre-existing failure. Three exact checker
      expectations, 26 existing fixture IDs, and one skipped adversary's starting snippet were
      refreshed without changing the accepted operation set, test counts, skips, or predicates.
      The final fast run passed **101 / 0 failed / 14 skipped**. The inventory guard approved all
      **2,187** writes with zero unresolved or nested findings. A separate HEAD comparison verified
      unchanged owners, transaction contexts, dispositions, and evidence for every entry; only
      scanner identity/location fields changed in seven task source files. Formatting and
      `git diff --check` passed. No broad allowlist or unproven disposition was added.
- [ ] Build and deliver the matching Android update without erasing the installed Play app's data.
      Samsung remains Play **0.1.58 / code 79**, which does not contain the new client route. Its
      installed signing certificate differs from the local upload certificate; no sideload,
      uninstall, data clear, remote version increment, or Play upload has been attempted for this fix.
      **Owner deferral (2026-09-29):** Save the Android build/delivery and matching phone acceptance
      for later, until the owner's AMFI prerequisite is addressed. This records the requested work
      ordering, not a new diagnosis of Android build failure. No AMFI setting or boot argument was
      changed, and no reboot was requested or performed for this deferral.
- [ ] With the matching build, perform one approved ordinary send, verify one canonical bubble and
      no temporary duplicate after cold reopen, then the scoped timely Unsend check if eligible.

The ordinary-send acceptance checkbox above stays open. Earlier Edit/Unsend/other device passes
remain bound to their dated artifacts; this checkpoint does not close POST-01 or release gates.
The next independent local-Mac checkpoint is the bounded window/restart portion of
[`FP-032`](REMEDIATION_FEATURE_PRESERVATION_FOLLOWUPS.md#fp-032--test-local-packaged-host-behavior-and-recovery).

### POST-01 source and protocol audit — 2026-09-18

**Decision:** Repair and harden the retained Objective-C helper while keeping the current Node server.
Do not restore the historical binaries, merge the unfinished Swift server wholesale, or re-enable
production injection before the native boundary is admitted. The Swift experiment may be used as a
reference for its peer-verification, runtime-selector, host-guard, and typed-contract techniques.

What exists:

- The full Apache-2.0 helper source is at `/Users/munkle/github/bluebubbles-helper`.
- The restoration base is local branch `h1-transport-framing` at commit
  `1a984bd119dee9023e2c7ba1d6d6c56df27d2bc8`. Its eight commits are not present on any remote
  branch or tag. A complete verified recovery bundle was created before edits at
  `/Users/munkle/github/bluebubbles-helper-h1-transport-framing-2026-09-18.bundle` with SHA-256
  `7b0604a9c7fe3b7aca1c42126e76bac795f88701379614e2b96fd483159e1ae0`.
- Git history ties the last Messages helper binary to that exact source revision. The old artifacts
  remain recoverable for comparison, but must not be packaged or loaded.
- At this audit checkpoint the server still failed closed: helper startup/injection was disconnected
  and all related advertised capabilities were false. One exact reviewed Messages artifact had been
  packaged but was still inert; FaceTime and all historical helper binaries were excluded.
- `origin/development` has two unique commits worth reviewing selectively, but its unauthenticated
  TCP transport must not be merged over the current authenticated Unix-socket transport.

Evidence gathered without loading a helper into Messages or FaceTime:

- At the start of this audit, the helper and server agreed on protocol v2, four-byte little-endian
  framing, a 16 MiB frame cap, per-boot secret authentication, and container-local Unix sockets.
- The retained helper implements the action names needed by the server for new chats, rich sends,
  attachments, reactions, edit/unsend, typing/read state, group management and photos, account and
  alias operations, and the required FaceTime controls.
- The supplied macOS runtime probe resolved all 15 of 15 checked Messages selectors on macOS 27.
- The FaceTime helper completed a compile-only Apple-Silicon build after temporarily overriding its
  obsolete deployment target. The Messages helper then reached its legacy `killall Messages` build
  phase, which Xcode 27 correctly blocked; remove that side effect rather than bypassing the sandbox.
- Messages, FaceTime, and `callservicesd` use `arm64e` on this Mac. A fresh helper build must contain
  and verify the correct host architecture before any load test.

Audit blockers and their current disposition:

- Protocol v3 now authenticates the expected `messages` or `facetime` role as well as the per-boot
  secret and exact version. The admitted Messages artifact is also bound to an exact source revision,
  signed-byte hash, signer, Team ID, empty entitlement set, architecture, macOS floor, SDK, install
  name, and Mach-O UUID; no self-reported build identifier is trusted.
- Both helpers now reject unknown actions and malformed/boundlessly nested command fields before
  invoking private APIs. Invalid correlated requests receive a transaction error; frames without a
  valid transaction identifier are dropped instead of becoming unsolicited events.
- Active macOS-26 helper logs no longer include raw frames, message/chat identifiers, addresses,
  attachment paths, transfer objects, FaceTime URLs/call identifiers, or error descriptions.
- The retired generic attributed-text request still uses different field names across the legacy
  helper/server contract and stays disabled. The dedicated narrow formatted-message slice below
  instead shares one exact `message`/`textFormatting` envelope and is independently admitted behind
  its own source and runtime gates. Captioned and scheduled attachments are separate bounded slices
  whose later acceptance does not revive generic attributed sending.
- The macOS-11+ Xcode projects now target macOS 26 and have no application-copy or process-kill build
  phases. The admitted Messages binary was built from a clean source checkpoint in a temporary tree;
  no build step wrote into `/Applications`.
- An earlier audit compile had unexpectedly replaced the retired BlueBubbles app's dormant FaceTime
  helper with an ad-hoc-signed `arm64e` build (`e45a13ad...`). That unadmitted file remains local audit
  material only and is neither packaged nor used by this plan.

The SIP requirement is a real product constraint, not an implementation detail. IMCore must run inside
Messages because Apple's `imagent` rejects callers without Apple-private entitlements. The retained
and Swift designs therefore inject code into Messages and require System Integrity Protection (SIP)
to be disabled. No SIP-enabled implementation for the required capabilities was found, and SIP is
disabled on this Mac. **Owner decisions (2026-09-18):** first accept a narrowly hardened SIP-disabled
design for this single-user Mac, then—after macOS 27 rejected the exact signed helper—explicitly accept
the exact boot-argument exception recorded below. The runtime must still fail closed until the exact
helper build, protocol boundary, and live handshake pass admission.

### Small file-level implementation plan

1. [x] **Preserve and make the helper build-only.** Preserve the local eight-commit source chain; remove
       the Messages `killall` phase; update the deployment floor; add a shared scheme and deterministic
       `arm64e` build/verify script. Keep signing, installation, and injection out of the build.
2. [x] **Harden the protocol while production remains off.** Version the contract in
       `packages/protocol/src/helper/index.ts`; enforce the exact expected role and strict errors in
       `packages/bbd/src/private-api/PrivateApiTransport.ts`; add only focused coverage in
       `packages/protocol/test/helper.test.ts` and `packages/bbd/test/transport.test.ts`. Update both
       helper `BBHelperFraming` and `NetworkController` pairs, validate dispatch input, and remove payload
       logging. Do not enable injection, capability flags, packaging, or the mobile client.
3. [x] **Admit one exact native build.** Verify source revision, SHA-256, signature, Team ID,
       entitlements, and host architecture before adding the artifact to `native-binary-manifest.json`.
       Package only that exact Messages file while deliberately leaving runtime composition on its no-op
       path until the read-only vertical slice.
4. [x] **Restore one read-only vertical slice first.** Use helper health/capabilities followed by
       `check-imessage-availability` to prove helper, server, API, and current-client capability reporting
       without sending or mutating a message. The code path, negative fail-closed acceptance,
       launcher-PID repair, positive source-artifact handshake, source activation, packaged-Mac
       capability/lookup acceptance, and current-client status implementation are complete. The
       physical Samsung development client displayed the authenticated read-only availability row on
       2026-09-19; Play-installed release acceptance remains separate.
5. [ ] **Restore mutations in bounded groups.** Do plain sends/new chats, then attachments/rich messaging,
       message actions, group operations/photos, and FaceTime last. Expose each current-Gator control only
       after its full path works. Each group gets contract/build checks plus one required packaged-Mac and
       physical-phone acceptance pass, not a new broad test suite.

### Plain sends / one-to-one new chats — locally activated, live acceptance passed

- Plain text to existing iMessage chats remains on the existing AppleScript path. The live helper
  socket is **not** given to the generic message sender, so this work does not enable attachments,
  reactions, group changes, FaceTime, or other retired helper mutations.
- The server now has a separate `create-chat`-only adapter for one recipient, an explicit iMessage
  service, a full international number or email, bounded nonblank text, and a client retry key
  reserved in the server's durable ledger. It retains uncertain outcomes fail-closed and reports
  `supports_imessage_new_chat` only when an explicit source gate, verified artifact, and
  authenticated helper connection all hold. The local source gate is now **on** for this exact
  one-to-one path; broad helper mutation transport remains off. Before activation, a direct request
  returned a typed retryable 503 without dispatch.
- The current client now offers a capability-gated iMessage choice, keeps this slice text-only,
  preserves the open draft and its retry key on failure, distinguishes iMessage from RCS in
  existing-chat lookup, and can route from the server's GUID-only acknowledgement using a
  provisional local chat. A helper acknowledgement is not proof that the first message arrived.
- Focused code verification under Node 24.19.0 passed **118/118** server tests, **87/87** client
  tests, protocol/server/client TypeScript checks, client formatting, and scoped diff checks.
  No real send occurred.
  The client's retry key survives retry while that draft screen stays mounted, but not process death;
  an uncertain result after relaunch requires checking Messages before composing another attempt.
- Step 5 remains open. On 2026-09-19, the exact local-compatible package was rebuilt and verified
  with the narrow new-chat gate enabled, then installed without clearing data. A stopped-state,
  owner-only backup of the prior app and all application data is at
  `~/Library/Application Support/gator-state-backups/post01-newchat-20260919T061526Z/`; all eight
  SQLite stores passed `PRAGMA quick_check` before and after backup. The installed app returned
  `{"ok":true}` from `/api/v1/health`. Both Messages helper services reported `HEALTHY`, and
  authenticated server information returned HTTP 200 with `private_api=false`,
  `supports_imessage_new_chat=true`, and `supports_imessage_availability=true`.
  The Samsung is connected, and the owner approved one harmless test message to the supplied number.
  **At this checkpoint, no send had occurred:** a direct REST call required the shared server password, which was held
  only as a non-recoverable verifier; the desktop session's per-boot credentials must not be extracted
  or used to bypass that boundary while the owner is asleep. When the owner can enter the password
  privately, make exactly one authenticated send, verify one new outgoing local message without
  reading its contents, and confirm the matching conversation/message on the phone. Do not retry an
  ambiguous result without checking Messages. Keep broad `private_api` false throughout. The
  subsequent live-send and repaired-acknowledgment acceptance are recorded below.

### Attachment-only to an existing iMessage chat — local Mac and Samsung acceptance passed

The one-to-one new-chat real-send/phone acceptance above has passed. The smallest
independently useful attachment feature is one small file sent to an **existing** iMessage chat through
the streamed upload route. It excludes text/captions, audio, contact cards, replies, effects, and
multi-part messages; none of those older helper functions become implicitly supported.

1. Harden the helper's transfer creation/registration nil paths and require a canonical file under
   Gator's dedicated staging root. Rebuild and re-sign it, then update the exact digest, source
   bundle, manifest, and package verifier before any runtime gate changes.
2. Add a fixed-command, path-validated server adapter and a separate default-off attachment gate and
   capability flag. Keep the generic Messages mutation transport and broad `private_api` disabled;
   the new adapter must not be reachable by text, reactions, or group operations.
3. Admit only the matching current-client attachment-only path and retry ownership. Use focused
   helper/server/client gate and dispatch checks, one local-compatible packaged-Mac image send, and
   one Samsung delivery check. Never repeat an ambiguous send automatically.

This is a multi-repository, signed-artifact change rather than a two-file tweak. The Samsung's
Play-signed build cannot display the new client path until a newer locally built bundle is delivered
through Play Internal Testing under the separately paused release plan. At the time of this original
scoping note, no attachment code or gate had been activated.

**Local activation checkpoint (2026-09-19):** The hardened helper is pinned to source revision
`a88990a26402c87ff589705c720a9724ab3f5429` and signed binary SHA-256
`2b1b14ab77b0cd6fd184568a51d534145d7eb3b855978b63058775a3c5833760`. A verified
local-compatible package containing those exact bytes was installed after an offline state-and-app
backup (all eight present databases passed `PRAGMA quick_check`). The authenticated local status
reports `supports_imessage_attachment_upload=true` and `private_api=false`. The enabled route is
limited to one nonempty JPEG/PNG image no larger than 10 MiB to an existing one-to-one iMessage
chat, with a stable `tempGuid`, durable same-key replay/uncertain-outcome retention, and no
automatic client retry.
Text/captions, audio, contacts, groups, replies, effects, and other helper commands stay off.
The Samsung development-client delivery check subsequently passed as recorded below. This narrow
slice is accepted locally; POST-01 as a whole and Play-installed release acceptance remain open.

**First Samsung image attempt (2026-09-19, not accepted):** With the owner-approved phone unlocked,
one small PNG was selected from Android Files and sent once to the existing one-to-one iMessage
chat. The native upload received HTTP 400 at 18:13 local; the client displayed “Delivery
Unconfirmed,” and no new message or attachment row appeared in Mac Messages. There was no retry.
The exact server error type was not captured. Source inspection found a likely contract mismatch:
Files preserves the original display name while Expo's multipart file part uses a UUID-named cache
copy, and the server rejects unequal names before dispatch. The client now omits the separate name
override for this narrow iMessage route so the server uses the multipart filename; focused upload
tests pass. This first attempt remains failed evidence, not delivery proof. The exact HTTP 400
error type was not captured, so its “Delivery Unconfirmed” label cannot safely be reclassified
after the fact. A later current-client source change labels only verified, typed Gator
pre-dispatch 400/404/413 upload rejections as not delivered; untyped 400, 409, transport,
and server failures remain uncertain, with no attachment retry enabled. Focused client tests
passed 52/52 and TypeScript passed, but that label change has not had phone/runtime acceptance.
Do not resend the earlier attempt's key.

**Fresh Samsung image acceptance (2026-09-19, 18:31 local):** After a data-preserving development-client
restart loaded the updated JavaScript from local Metro, one 13,191-byte PNG was selected from Android
Files in the same existing one-to-one iMessage chat, with no caption. The send arrow was tapped once
using a fresh local send identity; the failed attempt was not retried. The Samsung showed the new
image as “Sent.” Mac Messages recorded exactly one new outgoing iMessage (ROWID 76251,
`error=0`, `is_sent=1`, `is_delivered=1`, `is_finished=1`) with one linked outgoing PNG attachment
(ROWID 5570). A settled metadata recheck found no duplicate. This completes the required local
packaged-Mac and physical Samsung development-client acceptance for this **one-image** slice. It
does not restore captions, other attachment types, general helper mutations, or FaceTime, and it is
not Play-installed release proof.

**PDF candidate checkpoint (2026-09-19, blocked before implementation):** The exact pinned helper
source still validates staged attachments as PNG or JPEG only, including file extension and magic
bytes. A server/client MIME or picker change alone therefore cannot send a PDF. No PDF code was
enabled, no new native artifact was signed or installed, and no PDF phone send occurred. PDF remains
open until a separately approved native-helper change is built, signed, pinned, packaged, and
verified along with the server/client gates and one live acceptance send. The successful image-only
slice above is unchanged. This was the **pre-replacement checkpoint**; the acceptance below supersedes
its open PDF status without erasing the original blocker.

**PDF replacement and fresh acceptance (2026-09-19, 21:14 local):** The reviewed native source
checkpoint `53237ca9a1e2a00877dbaaf392aea3911f81d2b7` extends only the staged-file validator
to accept `.pdf` with an eight-byte `%PDF-x.y` header. It preserves the existing 10 MiB, canonical
staging-path, owner, inode, and JPEG/PNG checks. A complete verified source bundle was preserved;
the bundle-clone build after the pinned CocoaPods install under Xcode 27 produced an `arm64e` helper with macOS 26
minimum and SDK 27. Its Apple Development signature passed strict verification with Team ID
`L7FS2LN3TW`, no entitlements, and signed SHA-256
`fdc214215e6c5bdd0bc06cf5b997eecf3ebac718b6a89ffbbdabc00302fccda9`.
The manifest/runtime/package pins and native notice were updated. Native admission and package
verifier checks passed 74/74; the exact Node 24.19.0/npm 11.19.0 `package:smoke` passed. PDF has a
separate `supports_imessage_pdf_attachment_upload` gate requiring the verified, connected helper;
JPEG/PNG remains available independently, and broad `private_api` remains false.

Before replacing the local app, Gator was stopped and all eight present SQLite databases in its
state passed `PRAGMA quick_check`; the previous app and complete stopped state are preserved at
`~/Library/Application Support/gator-state-backups/post01-pdf-20260919-pMYNIw/`, whose eight copied
databases also passed. The installed package retained the exact signed helper hash and passed strict
app-signature verification; local health returned `{"ok":true}`. The Samsung development client
showed the server reachable with its existing device credential. One harmless 1,667-byte PDF was
selected from Android Files in the previously approved existing one-to-one iMessage chat, with no
caption, and Send was tapped once using a fresh send identity. The phone displayed **Delivered**.
Mac Messages recorded exactly one new outgoing message (ROWID 76256; `error=0`, `is_sent=1`,
`is_delivered=1`, `is_finished=1`) linked to one `application/pdf` attachment (ROWID 5571,
1,667 bytes). A settled metadata recheck found no duplicate. No retry occurred. This accepts only
the narrow existing-chat PDF slice on this local packaged Mac and physical Samsung development
client; it does not accept other file types, captions, broader helper mutations, FaceTime, or a
Play-installed release.

After the live send, the API description and packaged native notice were brought up to date.
The corrected local package passed `package:smoke` and strict signature verification, then replaced
the same installed app without another send. Its prior bundle and a fresh stopped-state backup
(all eight present SQLite databases passed `PRAGMA quick_check`) are preserved at
`~/Library/Application Support/gator-state-backups/post01-pdf-final-xzysoc5r/`. The replacement
retains helper SHA-256 `fdc214215e6c5bdd0bc06cf5b997eecf3ebac718b6a89ffbbdabc00302fccda9`,
and local health again returned `{"ok":true}`.

A final read-through corrected current API wording that still implied no helper was packaged. The
separate broad mutation mode remains unavailable; the admitted helper exposes only the narrow
availability, new-chat, and JPEG/PNG/PDF attachment gates. Focused OpenAPI/runtime-status checks
passed 20/20, BBD TypeScript passed, and the corrected `package:smoke` passed. That package was
installed without another message send. The immediately prior app and fresh stopped state are at
`~/Library/Application Support/gator-state-backups/post01-pdf-final-status-nBGJmEcD/`; all eight
copied SQLite stores passed `PRAGMA quick_check`. The installed app passed strict signature
verification, retained the exact PDF helper hash, and returned `{"ok":true}` from local health.
Developer-ID re-signing may change the helper bytes and currently conflicts with the runtime's
exact source-size/hash pin; that production packaging path remains a separate release gate and
was not claimed by this local-compatible acceptance.

### Plain caption with one JPEG, PNG, or PDF — local Mac and Samsung acceptance passed

The caption is ordinary iMessage text in the **same message** as its file, displayed beneath the
image or PDF by the client; it is not written into the file bytes. The new fixed `send-attachment`
helper command appends a text part after its attachment part. It accepts only one staged JPEG, PNG,
or PDF no larger than 10 MiB and a nonblank caption no longer than 65,536 UTF-8 bytes, preserving
the existing canonical-path, owner, inode, and file-signature checks. Source revision
`cf6c79d9c75c53f8592346a908e43653cf035fe3` is preserved as a complete verified bundle. The
Apple Development-signed `arm64e` helper has Team ID `L7FS2LN3TW`, macOS 26 minimum, SDK 27, no
entitlements, and SHA-256 `4d1f2d15b6bc2e614f1c5bc667246b29ced2017d27c43738995f02f696e80f87`.
The server advertises `supports_imessage_attachment_caption_upload` only with the separately
enabled, verified, connected helper; PDF also requires its independent PDF flag. Broad
`private_api` and `supports_imessage_text_with_attachment` remain false. There is no generic
multipart helper route, automatic client retry, group-chat support, subject, reply, audio, or
legacy-client compatibility promise in this slice.

Focused server tests, client checks, native pin verification, and the exact Node 24.19.0/npm
11.19.0 `package:smoke` passed. The verified local package replaced `/Applications/Gator.app` after
Gator stopped and all eight present SQLite stores passed `PRAGMA quick_check`; the prior installed
app and stopped state are preserved at
`~/Library/Application Support/gator-state-backups/post01-caption-PxhzYMql/`. The installed helper
matched the signed hash above, the app passed strict signature verification, and local health
returned `{"ok":true}`.

On 2026-09-20 at 09:31 local, the Samsung development client sent the existing 1,667-byte test PDF
with the harmless caption `PDF caption check 2026-09-20 no action needed` to the previously
approved existing one-to-one iMessage chat. The first composer attempts had **not** queued or sent:
the development app logged `[op-sqlite] statement execution error: database is locked`, retained
the caption and PDF, and Mac Messages counts stayed unchanged. Device inspection found three
development-JavaScript database connections in one process, one holding the write lock after two
hot reloads. A full stop and single cold start of only the debug app preserved its data and
cleared the lock. No earlier attempt was retried, and no second captioned message was sent.
The fresh send showed the PDF and caption together as **Sent** on the phone. Mac Messages recorded
exactly one new outgoing iMessage (ROWID 76267; `error=0`, `is_sent=1`, `is_delivered=1`) with the
exact caption text and exactly one linked `application/pdf` attachment of 1,667 bytes. This is
local packaged-Mac/physical-Samsung development-client proof of the captioned PDF path; focused
gates cover JPEG/PNG. It does **not** prove a Play-installed build or Developer-ID-signed Mac
release, and it does not complete the other POST-01 feature groups. A separate development-client
database-handle lifecycle issue remains to investigate; avoid Metro hot reload during a send.

After acceptance, a client read-through found and closed two pre-dispatch edge cases without
another phone send: a staged file now blocks a text-only fallback if attachment capability drops,
retaining both authored pieces until support returns or the owner removes the file; and the three
typed caption validation refusals now display as definitely not delivered rather than an uncertain
send. The focused composer suite passed 38/38, focused send suites passed 54/54, and client
TypeScript, lint, formatting, and diff checks passed. The composer still applies its established
leading/trailing whitespace trim before sending text; the server and uploader preserve that
submitted caption exactly. The newly changed edge cases have focused test proof, not another
physical-phone claim.

The updated bundled native notice and API description were packaged with exact Node 24.19.0/npm
11.19.0 `package:smoke`, whose final package verifier passed. The prior app and fresh stopped state
are preserved at `~/Library/Application Support/gator-state-backups/post01-caption-final-T2XgNpcK/`;
all eight copied SQLite stores passed `PRAGMA quick_check`. The replacement installed app passed
strict signature verification, retained the exact caption helper hash above, had a bundled manifest
byte-identical to the verified package, and returned `{"ok":true}` from local health. This was an
in-place package/notice refresh, not a second send or release acceptance.

### Classic one-to-one iMessage reactions — local Mac and Samsung acceptance passed

The reviewed Messages helper source is pinned at
`a434d268c5f8d77205c58bff3b9adb1975f90f5b`, with its complete source bundle in
`provenance/bluebubbles-helper/`. The bundle SHA-256 is
`7f6dafaf445b7e7842e60ea8ad24c0b156faa6dfc18cf08309c60c46a95ce6da`. The
Apple Development-signed, hardened-runtime `arm64e` helper has Team ID `L7FS2LN3TW`, macOS 26
minimum, SDK 27, no entitlements, and exact SHA-256
`f06e1ed8d6cd6e47b88c8cb3932ce70bb1b6faee4280961d8e454f725dce779d`. Its new
`send-narrow-reaction` command admits only the six classic tapbacks and their removals on a
proven part-zero message in an existing one-to-one iMessage; emoji, groups, ambiguous multipart
targets, and automatic retry of uncertain results remain closed. The separate live
`supports_imessage_reactions` flag is required; broad `private_api` remains false. A benign
Messages summary blob no longer falsely marks an otherwise exact ordinary message topology
incomplete; edit, retraction, malformed summary, and mismatched-range cases still fail closed.

Focused native/server/client checks and the exact Node 24.19.0/npm 11.19.0 `package:smoke`
passed. The installed `/Applications/Gator.app` passed strict signature verification and retained
the exact signed helper hash. On 2026-09-20, the Samsung development client sent one harmless
plain-text test to the previously approved chat (Mac message ROWID 76270), then added and removed
Like once through the app. Mac Messages recorded the matching add (ROWID 76271, type 2001) and
remove (ROWID 76272, type 3001) against that exact message; the phone showed the badge and then
its removal. No reaction retry was used. Earlier installed app bundles are preserved at
`~/Library/Application Support/gator-state-backups/post01-reaction-schedule-20260920/`.
This is local development-client acceptance, not Play-installed or Developer-ID release proof.

### One-time scheduled JPEG/PNG/PDF attachment — local send acceptance passed

The current Samsung client may schedule one JPEG, PNG, or PDF of at most 512 KiB to an existing
one-to-one iMessage, with an optional plain caption in the **same message**. The phone submits one
future, one-time job to the server; it does not queue a second Android fallback. The server stores
the bounded bytes and dispatches through the independently gated narrow attachment helper after
rechecking the chat and helper. Repeating schedules, scheduled attachment edits, other file types,
and uncertain-result retries remain unavailable. `supports_imessage_scheduled_attachment` is
separate from the ordinary upload and caption/PDF gates; broad `private_api` stays false.

Focused server/client checks and packaged-app verification passed. On 2026-09-20 the Samsung
scheduled one PNG named `gator-schedule-check.png`, with caption
`Scheduled attachment check 2026-09-20 no reply needed`, for 12:20 local. The phone showed one
pending job, then one Completed/“Sent” job. The server store recorded one `narrow-attachment`
job, and Mac Messages recorded exactly one outgoing, sent-and-delivered message (ROWID 76273,
`error=0`) with the exact caption and one linked `image/png` attachment (ROWID 5574, 14,854
bytes). A settled duplicate check found no second message. The phone conversation stored the
attachment with complete part topology and displayed its photo placeholder and caption. The
then-installed debug client could not download the image because its native bounded-download
module reported `unavailable`. On 2026-09-20, a locally rebuilt arm64 development client with
the module linked was installed over the existing `.debug` package without clearing app data.
The same delivered PNG then rendered inline and opened in the full-screen media viewer on the
Samsung; no new message was sent. The local APK SHA-256 was
`d5d966369449efea7b8c9dbb2318cb0249f71d55cc867b935bc200697a3fde0b`. This closes the
scheduled-PNG phone-viewing follow-up, not the wider supported-client matrix or Play-installed
release proof. No new database rollback snapshot was taken for this slice; only the previous app
bundles were preserved at the path above.

### Read-only iMessage account status — local Mac and Samsung acceptance passed

On 2026-09-20 the reviewed Messages helper's existing `get-account-info` action was admitted
through a fixed, bounded, read-only server adapter. `GET /api/v1/imessage/account/status` requires
authenticated `personal-data:read` scope, strips helper-only metadata, and has its own live
`supports_imessage_account_status` flag. The current Android client uses that flag for a read-only
Settings entry and account screen with account/transport ownership fences, error/empty handling,
and manual Refresh. The historical iCloud GET/alias POST, `supports_icloud_account`, broad
`private_api`, and alias changes were closed at that account-status checkpoint.

Focused server checks passed 22/22, and the retained iCloud boundary checks passed 8/8; the
client's focused checks passed 86/86 before the small Refresh addition. Server/protocol and
client TypeScript checks passed, along with targeted lint and diff checks; the final account-screen
Refresh check passed 4/4. The repository-wide DB-write inventory, which this slice did not change,
reported 347 structural/membership errors in the concurrently dirty client tree and is not claimed
as a passing gate for this checkpoint. The exact Node
24.19.0/npm 11.19.0 `package:smoke` passed; the installed app passed strict signature verification
and retained the already-reviewed Messages helper SHA-256
`f06e1ed8d6cd6e47b88c8cb3932ce70bb1b6faee4280961d8e454f725dce779d`.
Before installation, the prior app and stopped state were preserved under
`~/Library/Application Support/gator-state-backups/post01-account-status-20260920-UG2HjH/`;
all eight copied databases returned `quick_check: ok`. The replacement Mac UI returned HTTP 200.
The connected Samsung development client then displayed the new Settings entry and fetched the
signed-in account and alias lists from that Mac. No account setting, alias, message, or phone data
was changed. The diagnostic phone screenshot containing private account details was deleted.
That checkpoint was local development-client acceptance, not Play-installed release acceptance or acceptance
of send-from-alias mutation and the other POST-01 groups.

### Send-from-alias change — local Mac and Samsung acceptance passed

On 2026-09-20 a separate, fixed-action `POST /api/v1/imessage/account/alias` path and
`supports_imessage_alias_change` flag were added behind a default-off source gate. On 2026-09-25,
that separate production source gate was enabled in a verified local package; broad `private_api`
and the legacy iCloud account mutation route stayed off.
The server validates one requested alias, re-reads Apple's vetted-alias list before dispatch,
and requires a fresh active-alias readback before reporting success. Its 409 outcome-unknown response
does not invite an automatic retry. The current Android account screen offers a choice only when
this separate live capability is true and asks for confirmation before sending anything. The old
iCloud account mutation route and broad `private_api` path remain retired.

The retained helper source also checks vetted membership inside Messages immediately before
`setDisplayName:` (source commit `1ac7535`). A compile-only Xcode build produced an `arm64e` dylib; focused server and client
checks, TypeScript checks, targeted lint, and diff checks passed. CocoaPods synchronization for that
build changed generated Pod files in the isolated helper clone; those are not part of the intended
source patch. The native change was committed into source revision
`47f8b2b99cb9c24d6520ba1979566e5a803865b8`, built from its complete branch-ref bundle, signed,
pinned, and installed in the verified local package described below. On 2026-09-25, the physical
Samsung development client exposed only the helper's vetted choices under the separate live flag.
The owner-approved iCloud alias was selected once; the Mac confirmed the mutation and a fresh
account-status readback independently showed that alias as current. The original phone alias ending
3900 was then selected once, confirmed by the Mac, and independently shown as current by another
fresh readback. Neither mutation was retried, no message was sent, and the server remained healthy
at HTTP 200. This completes local packaged-Mac and Samsung development-client acceptance for the
narrow alias slice; it is not Developer-ID or Play-installed release acceptance.

### Existing-chat typing start/stop — local dispatch accepted; remote visibility pending

The server now has fixed `start-typing`/`stop-typing` helper commands behind a separate
`supports_imessage_typing` capability. It requires an exact existing one-to-one iMessage chat in
`chat.db`; RCS typing behavior and the existing route shapes are unchanged. The Android composer
can send start/stop only when that separate live capability is true and the currently displayed
chat is proven one-to-one iMessage. The broad Private API sender stays disconnected. Incoming
typing now has a separate strict event filter on that same narrow gate; read/unread mutations are
**not** part of this slice.

The native helper's typing handler now uses its existing-chat-only lookup and rejects missing
selectors and exceptions. START still requires an immediate positive `localUserIsTyping` readback.
STOP invokes IMCore's canonical cancel operation and, when the immediate readback remains true,
waits through its bounded three-second cancel window before checking again and acknowledging
(source commit `4a18c827e56027428ac5371c76369b6bbca3e939`).
The native incoming hook now emits a nested `typing-indicator` event only for an exact existing
one-to-one iMessage chat, and the server passes only that bounded shape through its scoped
`messages:read` relay (native source commit `e95a304`). The Android typing bubble is gated on
the same live capability; composer cleanup tracks a capability that arrives after mount so its
stop signal is not lost on unmount.

The current React Native client sends START only across a live socket. STOP is acknowledgment-aware;
each request has an eight-second bound, the original account lease is retained, and any replacement
socket is independently lifecycle-fenced. It retries once only when delivery is unavailable or its
outcome is unknown; a definite server rejection is not retried. Account-generation retirement also
removes the in-memory typing entry and its socket reference. The focused client service file passed
27/27, including seven typing cases; TypeScript passed, and scoped lint had no errors.
The helper used for this typing acceptance has complete source bundle
`provenance/bluebubbles-helper/bluebubbles-helper-4a18c827e56027428ac5371c76369b6bbca3e939.bundle`
(SHA-256 `c93f4038eadfc37c6a1f412b11484a65b8cf479aec018bf663b67195bf53f317`).
Its Xcode 27 `arm64e` build succeeded; the unsigned SHA-256 is
`ba9bdca9861827103612e92bd10e9975b8ffcba8330f0be7b0b938b0ddbad959`, and the admitted Apple
Development-signed SHA-256 is `75fee2fe775ca4966450e92d1a0fd54846d9bf360e4db7f2af2312a6e24e9521`.
Focused native admission/runtime checks passed 19/19. A complete `package:smoke` run under exact
Node 24.19.0 and npm 11.19.0 preserved those bytes and verified the local app. Before installation,
the prior app was retained at
`~/Library/Application Support/gator-state-backups/post01-typing-stop-20260924T010748Z/previous-Gator.app`.

On 2026-09-24, in the owner-approved existing one-to-one chat ending 0094, one character was entered
in the Samsung development client and deleted without pressing Send. The helper recorded state 1
then state 0. Apple Messages logged both `Sending start typing message` and
`Sending cancel typing message`; the delayed STOP returned success after IMCore's cancel window.
The Samsung composer returned to empty, and the chat database remained exactly 22,287 linked
messages with latest row 76,534 before and after. No message was created or sent. This accepts the
local Samsung-to-client-to-server-to-helper-to-IMCore command and acknowledgment path. It does not
prove that the remote participant visibly received the indicator.

**Not yet accepted:** on the remote iMessage participant's device, visibly confirm that the
Samsung-originated indicator appears and clears; then have that participant type and confirm the
Samsung's incoming typing bubble appears and clears. The separate read/unread slice is accepted
below from exact Mac chat-state changes; it does not claim a recipient-visible read receipt.

### One recorded iMessage voice note — local development-client delivery/playback accepted

Here “audio message” means a short voice note in the conversation, not a call or FaceTime.
The current Android recorder already creates an M4A file. A separately gated
`supports_imessage_voice_upload` path now permits one locally recorded `.m4a` / `audio/mp4`
file up to 10 MiB in a proven existing one-to-one iMessage chat, with no caption, reply, or
group send. The app checks the actual local size before durable queue handoff, retains the
recording on admission failure, and uses the existing one-shot/uncertain-outcome marker rather
than automatically retrying a possibly delivered message. The server uses the bounded multipart
staging route with explicit `uploadKind=imessage_voice`, a fixed helper action with
`isAudioMessage=true`, and the same retained-file and retry-tombstone policy as narrow image/PDF
sends. The helper independently checks the owner-only staging path, size, M4A container header,
and exact existing iMessage chat (native source commit `47f8b2b`). The broad attachment sender
remains disabled.

Before the live check below, the voice source gate was on in the local package but no voice note
had been sent. Focused server checks passed 7 upload and 19 adapter/runtime/contract cases, with
server/protocol typechecks, scoped
lint, and diff checks passing. Four focused Android service/uploader/screen checks passed, as did
client TypeScript, scoped lint, and diff checks. The complete native source bundle exposes
`refs/heads/h1-transport-framing` at `47f8b2b99cb9c24d6520ba1979566e5a803865b8`; its clean-clone
`arm64e` build was Apple Development-signed to SHA-256
`2a927275152b7784b854b1b63909957244dfa8a057ee974fb42c23b3b8d8318c`. Native-admission
checks passed 74/74, and `package:smoke` verified the local package with the same helper bytes.
Before installation, the prior app and stopped state were copied to
`~/Library/Application Support/gator-state-backups/post01-typing-voice-20260920.F4B1Id/`;
all eight original and copied databases returned `quick_check: ok`, and the retained previous app
passed signature verification. The new `/Applications/Gator.app` passed strict signature verification,
started its local HTTP listener, and loaded the 485,136-byte helper in Messages. After one clean
Samsung development-app restart, Server Health refreshed successfully and the recorder button
appeared in a proven one-to-one iMessage chat. A transient socket error toast during the Mac restart
cleared and did not recur on that refresh. One phone recording was canceled before queueing; its
actual M4A header declared `ftyp`/`mp42` and its 333,670 bytes were below the 10 MiB limit. The
exact canceled cache file was then deleted. On 2026-09-20, after the owner explicitly approved the
existing one-to-one chat ending 0094, the Samsung recorded and sent one 24-second M4A voice note.
The Mac's Messages database changed from zero to one outgoing audio message in that chat; its
attachment was `audio/x-m4a` (394,890 bytes), with `is_sent=1`, `is_finished=1`, and `error=0`.
Mac Messages and the Samsung both showed Delivered, and the Samsung's playback advanced from
0:00 to 0:03. There was no retry. This accepts the narrow voice-note delivery/playback slice on
the local package and physical development client only. Contact cards remain separate; this is
not Developer-ID or Play-installed proof.

### Generated iMessage contact card — local packaged-Mac and physical-Samsung acceptance passed

The helper revision at that checkpoint added only `send-narrow-contact`, separate from the generic attachment command.
It accepts exactly `chatGuid` and one canonical owner-only staged `.vcf`, limits the complete UTF-8
vCard to 64 KiB, permits only the server builder's `N`, `FN`, `ORG`, `TEL;TYPE`, and `EMAIL;TYPE`
lines, and repeats exact existing one-to-one iMessage-chat validation immediately before IMCore.
Captions, effects, replies, arbitrary properties, groups, and SMS targets remain closed.

The server preflights the exact style-45 iMessage row, requires a durable `tempGuid`, retains a
confirmed result for 90 days, and converts every ambiguous helper handoff into a non-retryable,
durable unknown outcome. The current Android client requires the live `supports_send_contact` flag
and the same proven one-to-one chat shape before inserting its optimistic row. Neither its automatic
queue nor manual “Try Again” can replay an uncertain iMessage contact; RCS contact cards remain
independent.

The native source is helper revision `3faa6b0d935fabcea8fa4f86a394b011df68bb5a`, preserved in the
complete bundle
`provenance/bluebubbles-helper/bluebubbles-helper-3faa6b0d935fabcea8fa4f86a394b011df68bb5a.bundle`
(SHA-256 `fd898d74dd4eccdaa3f9b20a63276a6097fe17d42dc9f8c24080a62ae262d23f`). Its signed artifact is
502,224 bytes, UUID `BD603164-9CFD-37A1-98C3-9BF45A071002`, and SHA-256
`f7c30f6a1160c411591b4ad06e57ba4339dc21b141b3e94ba38d438e650428fe`.

Focused verification passed 76 action-operation cases, eight contact-adapter cases, 18 runtime and
capability-contract cases, 19 native manifest/runtime cases, and 55 packaged-verifier cases, plus
the BBD TypeScript check. The React Native contact/capability/UI/uncertain-outcome selection passed
81 focused cases, its contact-only rerun passed 17/17, and TypeScript and formatting checks passed.
The exact Node 24.19.0 local package passed independent package verification, started its local API,
and authenticated the new helper in Messages. On 2026-09-25, the unlocked physical Samsung sent one
synthetic contact exactly once to the owner-approved existing one-to-one iMessage test chat. The Mac
recorded outgoing message row 76575 with `is_sent=1`, `is_delivered=1`, and `error=0`; linked attachment
row 5598 was `Gator_Test.vcf`, `text/vcard`, and `public.vcard`. The Samsung showed Delivered, rendered
the contact card, and opened it to the parsed name and reserved fictional 555 number. There was no
retry. The synthetic device contact was moved to Trash and no longer appeared in the active contact
provider. This accepts the narrow local package/development-client slice only; it is not Play-installed
release proof.

### Read/unread state — local packaged-Mac and physical-Samsung acceptance passed

The helper's fixed `mark-chat-read` and `mark-chat-unread` commands use exact existing-iMessage-chat
lookup and reject missing mutation/readback selectors, exceptions, and contradictory readback.
Helper commit `e170955671645837ea6da13ead3e41d7fa485845` is preserved in its complete source bundle
`provenance/bluebubbles-helper/bluebubbles-helper-e170955671645837ea6da13ead3e41d7fa485845.bundle`
(SHA-256 `778f4676b1fdf44afa221b6e3bc3d71cab074047b2831d3140dec8e257946cd2`) and is an ancestor of the
reply-hardening checkpoint `51635f69e86d859ed144cc9bc91884b595336b50` used for this acceptance.
That checkpoint's source bundle SHA-256 is
`2a0722679f7dd65e904f3689d328e559aac460620d8b6b155c791798d490e786`; the admitted signed helper's
SHA-256 is `b52f2d65c75ce3a3927acdedcd080e24a01bd652f58e469ad07362ebe6f811df`.

The server now exposes a separate `supports_imessage_read_state` capability only when the exact
authenticated helper path is available. It accepts only an existing style-45, one-to-one iMessage
GUID, uses a five-second one-shot command with no automatic retry, and distinguishes rejection from
an unknown result after mutation. The current client requires that exact capability. Mark-unread is
local-first and then attempts Mac synchronization; mark-read is local-first and reaches the Mac only
after settings hydration confirms the user's persisted read-receipt choice is enabled. Failures leave
the phone's local state intact. Per-account, per-chat reservations preserve the user's remote
read/unread action order without delaying either local database change. The broad `private_api`
capability remains false.

Required focused verification passed: the initial server selection passed 90/90 tests plus BBD and
protocol typechecks, and the post-review subset passed 72/72 plus BBD typecheck and scoped lint. The
initial client selection passed 60/60 tests plus TypeScript; the post-review subset passed 43/43 plus
TypeScript and scoped lint. A checkpoint review then found and closed a rapid read/unread ordering
race; the exact staged client snapshot passed all 28 focused service cases plus TypeScript. Both
repositories passed whitespace checks. The client checkpoint is local `master` commit `b1c735c`; the
cohesive server/helper-runtime checkpoint is local `master` commit `bca336c9`. The exact staged server
snapshot passed BBD, admin-contract, protocol, and server typechecks, 14 focused BBD cases, one focused
admin-contract case, all 94 packaging-boundary checks, and the staged-file lint hook. A complete
`package:smoke` run under Node 24.19.0 and npm 11.19.0 built and verified the local Electron package.
The previous app and state were retained at
`~/Library/Application Support/gator-state-backups/post01-readstate-20260925T003801/`; the new
`/Applications/Gator.app` passed strict signature and health checks. Authenticated server info then
returned HTTP 200 with `supports_imessage_read_state: true` and `private_api: false`.

On 2026-09-25, in the owner-approved existing one-to-one iMessage chat ending 0094, the physical
Samsung's Unread action changed the exact Mac style-45 iMessage row from zero to one unread incoming
messages. Opening the same chat changed it from one back to zero and advanced its last-read timestamp.
No message was created or sent, and the final Mac state was restored to read. The temporary scoped
credential was revoked after the check and reuse returned HTTP 401. This accepts the local
phone-to-client-to-server-to-helper-to-Messages read/unread path; it does not prove that a recipient
visibly received a read receipt. A fresh Android Gradle build remained unavailable because the local
JDKs crash with `SIGBUS`; device acceptance used the existing correctly debuggable `0.1.51-debug` APK
with the current repository JavaScript supplied by Metro.

### Exact part-zero edit and unsend — artifact installed; live acceptance pending

The retained helper now has separate `edit-narrow-message` and `unsend-narrow-message` actions. They
do not reuse the legacy generic edit/unsend commands. Both require exact fixed envelopes, numeric
non-Boolean part zero, an exact existing one-to-one iMessage chat, and an eligible owner-sent ordinary
plain-text message. Edit is limited to a conservative fifteen-minute window and unsend to two minutes;
unsend also rejects any prior edit history. Each selector is invoked at most once, a successful reply
must identify the exact target GUID, and uncertainty after dispatch is reported as a distinct
non-retryable outcome instead of being replayed. Helper commits
`58e53a8d900f558d15072540e3c409562fc6cb2f` and
`ec566d5d8ffc845e697ea45b4973f2c39d575fce` contain those actions. Build checkpoint
`b34360eb625d6aa5aca67154e2e2bd21d85885e4` also preserves the generated Pods' macOS-26 and `arm64e`
settings. The complete source bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-b34360eb625d6aa5aca67154e2e2bd21d85885e4.bundle`,
SHA-256 `f01a99ed4ddf5221c77b32389173400458f8c59e7e41fc961ab79dd62bc511d0`.

The clean helper build is `arm64e`, minimum macOS 26.0, SDK 27.0, install name
`@rpath/BlueBubblesHelper.dylib`, and Mach-O UUID `C20C471D-EBCD-3ED5-92A7-6C457E93E047`. Its
Apple Development-signed admitted bytes are 524496 bytes with SHA-256
`16c89749828ee3a6e5d51858ee40870bdacbb738d520d37964593c21efba1d3f`, Team ID `L7FS2LN3TW`,
hardened runtime, and no entitlements. The helper's combined focused validation passed 37/37.

The server exposes separate edit and unsend routes and capability flags only through their dedicated
senders; both re-check the same eligibility from `chat.db`, dispatch once with no automatic retry,
and validate the exact acknowledgment. Broad helper mutation remains disconnected. The current Gator
client separately gates Edit and Unsend, keeps phone-local Delete distinct, confirms the destructive
unsend action, and rolls back only definite failures. An outcome-unknown result remains optimistic so
the client cannot accidentally replay a mutation. Required focused server/protocol checks passed
143/143 plus their typechecks; the final client selection passed 11/11 service cases, 64/64 focused UI
cases, endpoint-shape checks, and TypeScript. The repository-wide fast database-write scanner still
reports unrelated pre-existing inventory drift (70 pass, 26 fail, 14 skip), so it is not acceptance
evidence for this slice.

Packaging was deliberately left open at that point. The first 2026-09-28 package attempt exposed an Electron
Builder custom-sign hook argument mismatch; the two-file regression passed 1/1 after reserving the
second argument for `MacPackager`. The second and final allowed attempt built the UI and server,
rebuilt native modules, created the arm64 Electron app, completed custom signing, sealed native
payload evidence, and passed `codesign`, but the final strict verifier rejected stale source-size
evidence: the new 524496-byte helper did not equal its old 504880-byte expectation. No further package
attempt was made. The generated `packages/server/releases/mac-arm64/Gator.app` is unaccepted and was
not installed or launched. Live Mac/Samsung edit and unsend checks therefore remain pending, as does
restoration of the host's exact accepted boot-argument string after an owner-controlled reboot.

The owner later approved one consolidated Messages-only admission pass covering all requested
non-FaceTime commands. Exact source `6ac7253597044d556feed0872971e98ff000be43` passed its 135/135
helper validation and all 35/35 macOS-27 selector probes. The isolated Xcode-27 build produced an
`arm64e`, minimum-macOS-26, SDK-27 helper with install name `@rpath/BlueBubblesHelper.dylib` and UUID
`1CD12AA7-8E69-334E-ACFC-55082A97BDA1`. Its unsigned SHA-256 is
`198294c75a14457695e0c102b65ce472c317f50ef5f9c9dce0ee00fa73389343`; the exact 580064-byte Apple
Development-signed input has SHA-256
`a879c7eda40d28131f9b2d397fd8b4019a346f7772c741aa032d2bf83ed7492c`, hardened runtime, Team ID
`L7FS2LN3TW`, and no entitlements. All admission pins were updated together, focused native and
package-boundary checks passed 107/107 plus 1/1 Electron-boundary and 2/2 capability checks, and one
exact Node 24.19.0/npm 11.19.0 `package:smoke` passed through custom signing and strict verification.
The package contains exactly the one Messages helper and no FaceTime artifact. It replaced
`/Applications/Gator.app` only after a stopped-state backup; the installed app passed deep signature,
exact helper hash, launch, and HTTP liveness checks. Rollback app and state are at
`~/Library/Application Support/gator-state-backups/post01-messages-20260928.C6Q5ar/`. Current
`kern.bootargs` is missing `amfi_get_out_of_my_way=1`, so helper load and live edit/unsend acceptance
remain pending rather than being inferred from package success.

### Whole-message remote deletion — artifact admitted; live acceptance pending

The owner selected whole-message-only deletion on 2026-09-28. The action deletes one selected
message from Messages history on the Mac, may propagate to other Apple devices through Messages in
iCloud, and is not recipient-facing Unsend. Individual-part deletion and whole-chat deletion are
out of scope. Phone-local Delete remains a separate action.

Helper commit `6476f6877f6be1af4e1c752ad9630a95f7fc56ea` adds only the dedicated
`delete-narrow-whole-message` command with exact `{chatGuid,messageGuid}` data. It accepts an exact
existing style-45 one-to-one or style-43 group iMessage chat, proves the stored target and its full
bounded chat-item set, invokes `deleteChatItems:` once, and acknowledges only after the exact message
GUID is no longer stored. Pre-invocation refusals are explicit; an exception, timeout, or unconfirmed
post-invocation state is outcome-unknown and cannot be retried automatically. The complete source
bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-6476f6877f6be1af4e1c752ad9630a95f7fc56ea.bundle`,
SHA-256 `3f46a9876d954f427e3e118a4431f036eed0f06c3245106d278d9efbb6fb9861`, and `git bundle verify`
confirms complete history.

The server exposes authenticated `POST /api/v1/message/:guid/remote-delete` with body exactly
`{chatGuid}` and success exactly `{deleted:true,guid}`. It independently proves the exact visible
message belongs to the iMessage chat, uses no legacy delete or unsend route, dispatches once, and
publishes `supports_imessage_remote_delete` only through its dedicated runtime. Revision
`859636d6c9c6a1da42946e837705c5dbd2147f8d` contains this action, is built, signed, provenance-pinned,
and repository-admitted, and the production source gate is enabled. Capability advertisement still
fails closed unless that exact helper authenticates at runtime.

Current Gator shows a distinct **Delete from Mac** control only under that live capability for a
stable, non-retracted message in a proven iMessage one-to-one or group chat. Its confirmation names
whole-message deletion, possible iCloud propagation, and the fact that it does not unsend. It sends
one non-retrying request; a definite or ambiguous failure leaves the phone row visible, while an
exact acknowledgement tombstones the phone mirror. Focused verification passed 182/182 helper
checks, 50 server/protocol checks plus both TypeScript checks, and 71/71 current-Gator service/UI
checks plus TypeScript. The exact replacement helper is now built and repository-admitted, but this
record does not claim a replacement install, phone check, or live deletion. One owner-approved
disposable-message check remains before this slice can be marked live-complete.

### Effects, exact group rename, and mentions — artifact installed; live acceptance pending

The helper branch now has three additional, independently gated commands: allowlisted plain-text
effects at `2f40fc5e790b310fb6ec1e6c808a7155da08fcab`, exact existing-group rename at
`202f8211ceb57088f3afcb59f97601d355abb6f5`, and bounded attributed group mentions at
`cfbc986d40af8919f1743ab0e2a73a493343e01d`. The latest complete-history source bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-cfbc986d40af8919f1743ab0e2a73a493343e01d.bundle`,
SHA-256 `d991be76fabc62afe078af0cb70fbdae6040c24ecd979b1550b277e9970bc628`; `git bundle verify`
passes and the exact path is covered by Git LFS. These revisions are preserved ancestors of the
current admitted `859636d...` artifact, which contains all three commands.

Each server path is authenticated, REST-only, query-free, protected by the crash-safe send ledger,
and independently gated in production. Effects accept only twelve fixed Apple identifiers and a proven
one-to-one iMessage chat. Rename accepts one bounded name for an exact existing style-43 iMessage
group. Mentions accept 1–64 sorted, non-overlapping UTF-16 ranges on complete composed-character
boundaries, re-prove every target address against the exact group on the server and in the helper,
and construct only a plain attributed message. Definite pre-dispatch failures remain retryable;
anything contradictory or uncertain after a mutation boundary retains a non-replayable tombstone.
An independent review found and closed a duplicate-send gap where a mixed helper reply containing
both an error and a message identifier had been treated as a definite refusal. The regression now
executes the same key twice and proves only one helper dispatch.

Current Gator has capability-gated effect, rename, and mention controls. Mention authoring offers
only the exact loaded group roster after `@`, stores exact ranges, drops hidden mention identity if
the roster or edited label changes, and preserves visible draft words on capability loss. Its local
one-shot queue marker cannot enter automatic or manual plain-text replay after a crash. Required
focused checks pass: helper validation and independent source review; server mention checks 22/22;
combined current-client mention service/status checks 57/57 and composer/chat-screen checks 119/119;
server, protocol, and current-client TypeScript checks; formatting; and whitespace checks. Earlier
focused effect and rename selections remain green as recorded in their source checkpoints. No broad
suite or phone mutation was run for this source-only work.

The consolidated `6ac7253...` build, signature, manifest admission, local package verification, and
installation are recorded above. The production source gates are now enabled, but runtime capability
advertisement and live acceptance remain fail-closed until the accepted boot arguments are restored,
the Mac is rebooted, and the exact helper authenticates.

### Narrow formatted text — artifact admitted; live acceptance pending

The helper now has a dedicated `send-narrow-formatted-message` action instead of exposing the legacy
generic attributed-message sender. Its exact `chatGuid` / `message` / `textFormatting` envelope is
limited to nonblank text of at most 64 KiB and 1–64 sorted, non-overlapping UTF-16 ranges on complete
composed-character boundaries. The only styles are `bold`, `italic`, `underline`, and
`strikethrough`. The helper re-proves one exact existing one-to-one iMessage chat, constructs and
checks the exact single-part attributed body, rejects subjects, effects, mentions, attachments,
replies, audio, and other widened shapes, dispatches at most once, and reports post-dispatch doubt as
an explicit non-retryable outcome.

The isolated helper implementation is commit `33c3d9c95eeae3624f3853c723b6afdb07a9c622`; the same
change was cherry-picked onto the canonical helper's local `master` as
`844219d7acbd6ab8191d5cd2d1ba6cb66bc55f9c`. Matching server source adds the authenticated,
REST-only, query-free `POST /api/v1/message/formatted` route, exact style-45 one-to-one chat proof,
durable idempotency ownership, strict acknowledgement handling, and the independent
`supports_imessage_formatted_messages` capability. The current Gator source adds capability-gated
selected-text controls for the same four styles, exact one-to-one admission, a durable one-shot
optimistic row, and no automatic or manual replay after an uncertain handoff. The broad helper
mutation sender and legacy attributed-body request remain disconnected.

Revision `859636d6c9c6a1da42946e837705c5dbd2147f8d` contains this action, is built, Apple
Development-signed, provenance-pinned, and repository-admitted. Production
`enableIMessageFormattedMessages` is enabled for that exact artifact, while capability advertisement
still fails closed unless the helper authenticates. No replacement install or Mac/physical-phone
formatted-message acceptance is claimed here; those live-evidence steps remain pending.

Focused source verification passed on 2026-09-28: the canonical helper validation harness passed
169/169; the server's formatted slice passed 21/21 with the BBD TypeScript check; and the current
client's ten relevant suites passed 216/216 with its TypeScript check. An Android production export
also emitted the Hermes bundle with the Unicode grapheme fallback included, and the regenerated
dependency/legal inventory passed its 12/12 checks. Those focused checks alone are not the separate
artifact-admission evidence recorded above and do not establish live Mac/Samsung acceptance.

### Messages helper transport hardening — replacement admitted; runtime acceptance pending

The current admitted Messages source tip is
`859636d6c9c6a1da42946e837705c5dbd2147f8d`. Its complete recovery bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-859636d6c9c6a1da42946e837705c5dbd2147f8d.bundle`,
SHA-256 `bd715aa663982fe0692a0983103e2454a58f856f23d059734f641481de45dd1e`; the provenance
README records successful `git bundle verify`. The tip requires an exact one-field handshake
acknowledgement, bounds connection, authentication, and write waits, and prevents rejected or
intentional socket closes from entering an uncontrolled reconnect loop.

The exact build from `859636d...` has unsigned SHA-256
`df29c44fa276c7802a06d9971d3ccb066fbd33b2b136fd7172e1dc6f102dafb9`. Its 599808-byte Apple
Development-signed artifact has SHA-256
`0bc83bca0fc4e151d75ebe8e8f900762d013b7a5f4e45ea70232f7c252ad2c12`, UUID
`C54106B6-11E2-30AC-9816-DC0FB009779E`, and is manifest-pinned. Repository admission does not replace
the separately recorded package/install proof: `/Applications/Gator.app` remains the preceding
`6ac7253...` checkpoint until deliberately replaced. Authenticated helper load and Mac/phone
acceptance for the new slices remain pending.

### Exact group photo set/remove — artifact installed; live acceptance pending

Helper checkpoint `4dea94b393e3fb2454b1604aa34279a4f0552503` adds only
`set-narrow-group-photo` and `remove-narrow-group-photo`, carried by the verified `6ac7253...`
bundle above. Matching server source proves one exact existing style-43 iMessage group, accepts one
bounded JPEG/PNG set or one remove with durable one-shot ownership, and treats all post-dispatch
ambiguity as non-retryable. Current Gator pins account, origin/auth, capability, and exact local-group
proof; it offers capability-gated Change/Remove Photo controls without optimistic local mutation or
automatic retry.

The reviewed signed artifact, manifest entry, verified package, installation, and production source
gate are complete. Runtime helper authentication and Mac/phone photo set/remove acceptance remain
pending behind the host boot-argument restoration and reboot.

### Exact group participant add/remove — artifact installed; live acceptance pending

Helper checkpoints `0611f06f1db1364667206c5cdd4ebd73a954c9c0` and
`720fc849136b7b5c84d48ca5bcfaeec906002533` add separately gated participant addition and removal.
They require one exact existing iMessage group and its complete, unique, sorted expected roster;
email identity comparison is case-insensitive without rewriting the submitted address. Matching
server and current-Gator source use distinct add/remove capabilities and strict one-shot routes,
require an exact acknowledgement, share one membership-mutation lane, never retry automatically,
and wait for authoritative sync instead of editing the local roster optimistically.

Both add and remove are source-, artifact-, package-, install-, and production-source-gate complete.
Runtime helper authentication, live dispatch, authoritative roster sync, and Mac/phone results remain
pending behind the host boot-argument restoration and reboot.

### Exact group leave — artifact installed; live acceptance pending

Helper checkpoint `cc78dbf7d09ef2630659bee576a3ff57b4397b59` adds only
`leave-narrow-group` for one exact style-43 iMessage group with a complete, unique, sorted roster.
Apple's private leave selector returns no reliable immediate result, so every post-invocation helper
outcome remains unknown rather than inventing success. Current Gator has the separate
`supports_imessage_group_leave` gate, one-shot non-retrying request ownership, a shared add/remove/leave
mutation lane, destructive confirmation, and no optimistic chat deletion or navigation.

The matching server route is REST-only, query-free, accepts only one bounded `tempGuid`, re-proves the
exact group and roster, and retains a permanent tombstone for the current helper's post-dispatch
unknown result. A future success is accepted only from its reserved exact acknowledgement. Focused
helper/action/RCS/reopen, capability, runtime, protocol, strict-body, rename, and messaging checks
passed; BBD and protocol TypeScript, focused lint, formatting, and whitespace checks also passed.
The unsafe broad leave and superseded broad rename compatibility routes and gateway methods are gone;
the dedicated narrow rename route remains. Review also added opt-in rejection when an exact-body route
tries to supply a `guid` that belongs to the path, covering leave, participant add/remove, and group
photo removal.

The build, artifact admission, package, installation, and production source gate are complete.
Runtime helper authentication and the destructive Mac/phone leave acceptance remain pending behind
the host boot-argument restoration and reboot; leaving the disposable test group must be tested last.

### Plain FaceTime link creation — runtime-boundary source complete; admission/live proof pending

The server has a separate, default-off `POST /api/v1/facetime/link` contract for one plain Apple
join URL. It accepts no invitees or call controls, requires an exact crash-safe idempotency ledger,
validates the historical 16-byte pseudonym and 32-byte public-key URL tokens, persists only a
nonsecret success marker, and returns the bearer URL only to the request that created it. Replays,
concurrent waiters, malformed acknowledgements, and unexpected post-invocation failures are
non-retryable outcome-unknown results. Independent review found and closed an in-memory-ledger gap
that could have allowed duplicate creation after restart. The 10 focused creator/operation checks
and the BBD TypeScript check pass.

The authoritative link-only helper source is
`edab5e84b99d7dbacbd5f9dad1672a04019263bb`. Its complete bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-edab5e84b99d7dbacbd5f9dad1672a04019263bb.bundle`,
SHA-256 `5c63ffaf708816399b3b3b1504aed6016a192dc913649c6d0ad8e8f63aff17ce`.
It hardens the inherited descriptor/socket transport and exposes only empty-data
`create-narrow-facetime-link`: it preflights the two retained selectors, invokes once, requires one
canonical Apple join URL, and treats timeout or malformed post-invocation results as unknown. Broad
call controls, call events, old swizzles, and unrelated frameworks are unreachable from this source.

Current Gator source has the independent `supports_facetime_link_creation` model/revision, a strict
non-retrying request, one active account/origin/auth/capability-pinned attempt, exact canonical URL
validation, conservative uncertain-outcome handling, and capability-gated Create/Copy/native Share.
The bearer URL is held only in owner-local screen memory, never in the app database or diagnostics.
Its four focused API/service/screen/navigation suites passed **59/59**, along with Node-24 TypeScript,
targeted lint, formatting, and whitespace checks.

The server runtime now has a separate, role-authenticated FaceTime-link socket, handshake ownership
receipt, injector lifecycle/health adapter, and exact helper-envelope parser. Electron-to-daemon-to-
backend handoff accepts only an optional independently verified FaceTime-link helper path and SHA-256;
the production Electron resource is deliberately literal `undefined`, and the production source gate
remains false. Therefore this source cannot create the socket, launch FaceTime, advertise the
capability, or dispatch a link in the current package. The legacy broad `faceTimeTransport` passed to
The legacy broad FaceTime transport remains permanently disabled and no mutation service owns it;
only the fixed narrow adapters can see the new narrow transport. Focused creator/runtime checks
passed 10/10, the durable-link plus retained
FaceTime operation files passed 27/27 (nine link-specific cases), Electron/environment checks passed
9/9, and BBD/server TypeScript, focused lint, formatting, and whitespace checks passed.

This remains source complete only. No exact runtime-selector probe, helper build, signature/admission
review, manifest artifact, package, install, load, or real-link proof exists. Production
`supports_facetime_link_creation` therefore remains false. Full FaceTime calling, answering, leaving,
and event restoration remain separate contracts, artifacts, and acceptance rather than authority
borrowed from this link-only path.

### One-to-one FaceTime call start — source complete; admission/live proof pending

The source-only helper checkpoint `0d79b82b3cde93bebbe00d393b5ca18828329672`, based directly on
the preserved link-only checkpoint, adds one separate `start-narrow-facetime-call` command. Its
complete bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-0d79b82b3cde93bebbe00d393b5ca18828329672.bundle`,
SHA-256 `b0bd61af8407f0a2976084b39ff713a5baa8ac4f5b8ee7a08b1c0a1f1a8b9942`. The command accepts
one canonical E.164 number or lowercase ASCII email plus an exact Boolean audio/video choice, uses
FaceTime's default caller identity, preflights its retained selector chain, and invokes
`dialWithRequest:` at most once. Because that private method supplies no trustworthy immediate call
proof, every post-invocation result is outcome unknown and cannot be retried automatically. Both the
call-start and preserved link harnesses, compiler syntax, manifest/project/plist checks, JSON parsing,
ancestry, and whitespace checks passed.

The server now replaces the legacy broad start path with one authenticated, REST-only
`POST /api/v1/facetime/call` operation. It accepts only exact
`{address, video, tempGuid}`, rejects query parameters and extra fields, binds the request to the
durable idempotency ledger, and passes only the fixed command through the role-authenticated narrow
FaceTime transport. The address and media choice are never stored as replay data. Proven
pre-dispatch refusals can be explicitly retried; any result after the private mutation boundary is a
permanent outcome-unknown tombstone and is never replayed automatically. A reserved nonsecret
success marker exists for a future helper that can prove success, but the current helper never emits
it. The broad `FaceTimeService` mutation class was removed, and its retained legacy transport
remains permanently disabled.

Current Gator now has a separately capability-gated one-to-one Audio Call / Video Call control. It
accepts the same canonical E.164 or lowercase ASCII email grammar, pins one account, origin,
credential, transport revision, and capability owner, generates one fresh temporary request ID, and
uses the same non-queuing foreground FaceTime mutation lane as link creation. The address stays only
in owner-local screen memory. The client never retries the request and treats loose, mismatched, or
post-dispatch responses as outcome unknown.

Focused server adapter/route/runtime/capability/OpenAPI checks passed **68/68**, protocol checks
passed **20/20**, Electron/environment checks passed **9/9**, and direct BBD/protocol/server
TypeScript, focused lint, formatting, and whitespace checks passed. Focused current-Gator FaceTime
Node checks passed **66/66**, component checks passed **44/44**, and its TypeScript, lint, formatting,
and whitespace checks passed.

This remains source complete only. Production `enableFaceTimeCallStart` is false, no verified
FaceTime artifact is supplied by Electron, and `supports_facetime_call_start` therefore remains
false. There is no runtime-selector proof, admitted artifact, package, install, helper execution, or
real-call evidence. Group calls, caller-alias selection, and call events remain open; answer and
leave have the separate source-only checkpoint below.

### FaceTime answer and leave — source plumbing complete; UI/admission/live proof pending

The source-only helper checkpoint `693647153e9f8c70d8d8ba105bc4ada3377ac789` preserves plain-link
creation and one-to-one call start, then adds exact `answer-narrow-facetime-call` and
`leave-narrow-facetime-call` commands. Its complete bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-693647153e9f8c70d8d8ba105bc4ada3377ac789.bundle`,
SHA-256 `c8787d474fdee1435402e6f7b6200806a44c91b49a29891d1ad908faf0668e9c`. Each command accepts only
one canonical call UUID, looks up that exact call, requires the FaceTime provider, and performs at
most one private action; answer additionally requires an incoming call. The helper does not expose
answer-or-join, disconnect-all, call enumeration, or a success reply after crossing the private
mutation boundary. Invalid, unavailable, and rejected requests are explicitly not dispatched;
anything after the one answer or disconnect invocation is outcome unknown and cannot be retried
automatically. The focused call, link, and transport harnesses, compiler syntax, manifest/project/
plist checks, JSON parsing, and whitespace checks passed.

The server now removes the old UUID-in-path answer/leave operations and replaces them with
authenticated, REST-only `POST /api/v1/facetime/call/answer` and
`POST /api/v1/facetime/call/leave`. Each accepts only exact `{callUuid, tempGuid}`, rejects query
parameters and extra fields, requires the durable idempotency ledger, and fingerprints the lowercase
UUID without storing it as a replay value. The adapters expose only the exact helper actions through
the role-authenticated narrow FaceTime transport. Answer and leave have independent default-false
gates and live capabilities; the broad `FaceTimeService` mutation class is removed and its retained
legacy transport stays disconnected.

Helper lineage `6936471` cannot prove either action succeeded. Therefore even an exact-looking
success envelope, a timeout, a disconnect after write, or any other post-dispatch result becomes a
permanent outcome-unknown tombstone with no success marker or success TTL. Only an exact proven
pre-dispatch invalid, unavailable, or rejected response releases its reservation. A durable-reopen
check proves the tombstone stores no UUID and cannot dispatch again. Public `{answered: true}` and
`{left: true}` schemas are reserved but unreachable until a separately reviewed helper protocol can
prove those acknowledgements.

Current Gator now understands the two optional capability flags and has strict, non-retrying,
account/origin/auth/capability-pinned answer/leave API and service plumbing. It validates the same
lowercase UUID grammar, creates one fresh temporary request ID, shares the non-queuing foreground
FaceTime mutation lane, and never logs or persists the UUID. No answer, decline, or leave button,
notification action, call-state store, or legacy-event consumer was added: without the deferred
event probe, Gator has no trustworthy active-call UUID/state to attach a control to.

Focused server adapter/route/runtime/capability/HTTP/OpenAPI and related FaceTime/Find My checks
passed **82/82**, protocol checks passed **21/21**, and Electron/environment checks passed **9/9**.
BBD/protocol/server TypeScript, focused lint, formatting, and whitespace checks passed. Focused
current-Gator FaceTime API/service checks passed **100/100**, along with its TypeScript, focused lint,
formatting, and whitespace checks.

This is source plumbing only. Both production gates remain false and Electron supplies no verified
FaceTime artifact, so `supports_facetime_call_answer` and `supports_facetime_call_leave` remain
false. Runtime selector semantics, artifact build/signature/admission, package/install/load, real-call
checks, and safe user-facing controls remain pending with the event probe below.

### FaceTime call events — deferred pending a PII-free Mac runtime probe

A source audit deliberately did not restore the historical call-event observer. Retained headers and
old code do not prove the runtime object type, numeric status meanings/transitions, duplicate or
ordering behavior across the two `TUCallCenter` notifications, reliable incoming-call derivation, or
when the video property becomes stable. The historical `is_sending_audio` to client `is_audio`
translation is specifically not a sound audio-versus-video contract. Guessing here could publish
wrong call state or attach controls to the wrong call.

The safe next gate is a PII-free local Mac probe covering incoming and outgoing audio/video calls,
answer, and end. Only after that evidence may source add exact subscribe/unsubscribe commands, a
versioned PII-free `{callUuid, status, audioOnly, incoming}` envelope, a dedicated server validator
and socket-only event source, authenticated-generation resubscribe/teardown, and matching current-
Gator behavior. Until then the helper has zero FaceTime event observers, the server advertises no
event capability, and current Gator retains its legacy-event drop boundary. This needs live call
coordination and is not an unattended source task.

Local helper `master` now combines the retained Messages tip
`6ac7253597044d556feed0872971e98ff000be43` and FaceTime tip
`693647153e9f8c70d8d8ba105bc4ada3377ac789` at merge checkpoint
`a680aeb01155cc377d9ae505f7a23e8244f343ab`. The complete merge bundle is
`provenance/bluebubbles-helper/bluebubbles-helper-a680aeb01155cc377d9ae505f7a23e8244f343ab.bundle`,
SHA-256 `92ee41697f5707d8610d717597d20d48cd3902d78f563f674d7775c44de366c1`. The branches changed
separate Messages and FaceTime trees after their shared base. Post-merge verification passed the
Messages harness 135/135 and all three FaceTime harnesses, and `git bundle verify` confirms complete
history. This is source preservation only and does not admit or enable any new native artifact.

### Read-only packaged-Mac acceptance — accepted; physical-phone display passed

The first packaged test on this macOS 27 Apple-Silicon host ran with SIP disabled and the default Apple
Mobile File Integrity (AMFI) code-signing enforcement intact. Electron passed the exact verified helper
path and digest, and the injector launched Messages with the intended descriptor-based handoff, but
Messages did not map either the packaged helper or the original Apple Development-signed artifact.
That proved package re-signing was not the cause and reproduced the mapping failures described in
[issue #755](https://github.com/BlueBubblesApp/bluebubbles-server/issues/755) and
[issue #776](https://github.com/BlueBubblesApp/bluebubbles-server/issues/776).

The owner then explicitly approved this exact NVRAM boot-argument string for this single-user host:
`amfi_get_out_of_my_way=1 amfi_allow_any_signature=1 -arm64e_preview_abi ipc_control_port_options=0`.
The setting survived reboot. It weakens code-signature enforcement systemwide, so this plan records it
as an accepted host risk rather than a property of the application, and no broader security exception
is implied. On macOS 27 or later, activation reads `kern.bootargs` and fails closed unless its trimmed
value exactly equals this complete string; missing, extra, or reordered arguments are rejected.

With those arguments, an Apple Development-signed hardened-runtime helper mapped into Messages. The
first harness socket under `/private/tmp` was denied by the Messages sandbox. Moving the socket into the
Messages container allowed the helper to connect, but the sandbox then denied Unix syscall 39,
`getppid()`, before the helper could complete its authenticated handshake. This contradicted the prior
assumption that the helper could query its parent PID after loading, so launch variations stopped and
the source boundary was repaired instead.

Revision `7da713b76339577ffbdb1971fe288375a9cae5c8` removes that sandboxed call. File descriptor 4 now
contains exact ASCII `48-lowercase-hex-secret:canonical-decimal-launcherPID`; the helper strictly parses
the bounded value, retains the Unix-socket peer-PID and effective-user checks, and compares the peer PID
with the inherited launcher PID. The new helper was clean-built, signed, and launched once against the
exact production `com.apple.MobileSMS` socket path. Protocol-v3 authentication completed with the
reviewed SHA-256 `54111bfe...8ae2`; the injected child and owned socket artifacts were then stopped and
Messages was reopened normally. `MESSAGES_HELPER_RUNTIME_ENABLED` is now `true`, so Electron can hand
the exact manifest-verified path and digest to the separately composed read-only availability runtime
on the accepted host. At that read-only checkpoint, mutations, helper events, FaceTime, and public
reinjection remained disconnected. The later narrow new-chat gate is recorded above; the original
local-compatible package proved the read-only path end to end as recorded below.

The earlier required negative acceptance remains valid: server information returned HTTP 200 with both
broad Private API support and iMessage-availability support set to false, while the availability
endpoint returned the typed retryable HTTP 503 `imessage_availability_unavailable` response. No message
was sent or mutated.

The earlier live proof also showed that a newer development build can advance the shared production
database beyond an older installed build. The exact pre-test database backup restored the installed app, which
then served the UI on port 1234 with HTTP 200. A prior post-admission `package:smoke` verified the
complete app while the source gate was still off; its compiled native-resource result was
`messagesHelper: void 0` before the daemon environment was built. That exact package was installed with
both the old app and current data preserved for rollback. It advanced the database to its matching
14/14 migration ledger, served HTTP 200, and left the already-running Messages process unchanged with
no helper launch environment. That historical result did not count as the activated acceptance.

On 2026-09-18, the activated source passed a fresh local-compatible `package:smoke` under exact Node
24.19.0 and npm 11.19.0. The first integration attempt exposed that `@electron/osx-sign` 2.0.1 drops an
array-form ignore rule and had re-signed the helper ad hoc. The signing policy now collapses the
existing rules and exact helper exclusion into one predicate; its focused suite passed 14/14, and the
next complete package run preserved the reviewed helper bytes, `BlueBubblesHelper` identifier, Apple
Development signature, Team ID `L7FS2LN3TW`, hardened runtime, and empty entitlements. The package
verifier accepted the complete app.

Before installation, Gator was stopped and all eight known SQLite stores passed `PRAGMA quick_check`
both before and after a whole-state owner-only backup. The earlier activated-install snapshot remains
at `~/Library/Application Support/gator-state-backups/post01-20260919T002522Z/`. After the final
boot-argument gate and request-privacy fixes were packaged, the same stopped-state checks passed and
the prior app plus final rollback state were retained at
`~/Library/Application Support/gator-state-backups/post01-final-20260919T003909Z/`. The final verified
package was installed without clearing data and returned `{"ok":true}` from `/api/v1/health`. A final
adapter review then found that the shared HTTP input merger still accepted query parameters on POST.
The route now rejects every HTTP query parameter, the exact package was rebuilt and verified again,
and the immediately preceding app is retained at
`~/Library/Application Support/gator-state-backups/post01-query-privacy-20260919T005134Z/previous-Gator.app`.
The replacement again returned `{"ok":true}`. A desktop Service Status refresh reported both
`imessage-availability-helper` and `private-api-helper-injector` as `HEALTHY`. Through the trusted
local renderer session, server information returned HTTP 200 with `private_api=false`,
`supports_imessage_availability=true`, and the attachment, iCloud-account, and legacy-query-auth flags
false. One authenticated `POST /api/v1/handle/availability/imessage` request placed the reserved
address `post01-probe@example.invalid` only in its JSON body and returned HTTP 200 with boolean
`available=false`. Query-only and query-plus-body probes both returned HTTP 400 validation responses
without echoing either reserved address. No probe sent or mutated a message, and no credential was
created.

The current React Native client now shows `iMessage availability — Read-only lookup available` while
keeping broad Private API labeled `Retired in this release`; the focused screen suite passed 26/26 and
TypeScript passed. The physical Samsung was not present in `adb devices` at this checkpoint, so Step 4
remains open only for installing the current client without clearing data and visibly confirming that
row on the phone. The last retained phone evidence is Play-signed version 0.1.55/code 75, while the
local debug configuration is version 0.1.51/code 1 under a different certificate. Do not uninstall,
clear data, force a downgrade, or replace a Play-signed install with that debug APK; if the connected
phone confirms the Play signature, the preserving route is a new Play update. During this audit both
OpenJDK 17 and Temurin 21 also exited 134 with `SIGBUS in CodeHeap::allocate` while inspecting the local
debug keystore, so Java/Gradle work stopped after two attempts pending a fresh host diagnosis.
On 2026-09-19, IBM Semeru 21 with the OpenJ9 JVM passed `java -version`, and the React Native
project's `android/gradlew --version` passed with Gradle 9.3.1 on that JVM. This is only a bounded
runtime check: it does not prove Android compilation, signing, or Play delivery. The installed
Play-signed version 0.1.56/code 77 still cannot be overwritten by this checkout's debug-signed
version 0.1.51/code 1 without risking its data. A later, owner-resumed local release must freeze the
client source and deliver a newer bundle through Play Internal Testing before the current-client
Play-installed acceptance can be completed.

**Device-path correction (2026-09-19):** The connected Samsung also has a separate debuggable Expo
development client, `com.bluegreengatorapps.messages.debug` version 0.1.51-debug/code 1. It may load
the current React Native JavaScript through local Metro without replacing the Play app, allowing a
bounded current-UI phone check before a Play update. After the owner unlocked the phone, Metro bundled
the current JavaScript, but the installed dev client showed `Cannot find native module
'ExpoApplication'` before reaching the status screen. Its native binary is too old for this source;
JavaScript refresh alone cannot provide the physical-phone proof. The temporary Metro listener and USB
forwarding were stopped; no send or Play-app change occurred. Do not install an APK built from this
checkout's present debug configuration: its Gradle application ID is the Play package, not the
side-by-side `.debug` package. Development-client evidence would not substitute for Play-installed
release acceptance. Before the approved one-to-one iMessage test send, the authenticated read-only
availability route must report that the chosen recipient is currently iMessage-available; a historical
`iMessage` handle in `chat.db` is not enough.
The installed `.debug` APK's signing certificate SHA-256
`fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c` matches the local
Android debug keystore, so a correctly packaged and signed update could preserve that app's data.
The current Android tree is generated/ignored, however, and both local Google Services JSON files
contain only the Play package; a correct separate debug Firebase client is not available locally.
The default Java 17 `apksigner` crashed twice with `SIGBUS in CodeHeap::allocate`; explicitly selecting
the installed Semeru/OpenJ9 `java` through `PATH` verified the APK without a crash. No APK was built
or installed in this checkpoint.

**Debug-client continuation (2026-09-19):** With owner approval, a separate Firebase Android app
was registered for `com.bluegreengatorapps.messages.debug` in the existing Firebase project. Its
configuration was validated and kept in a private temporary build directory; the production
`google-services.json` was not changed. A snapshot of the current, dirty React Native checkout was
prebuilt in isolation, with `.debug` added only to the debug variant. The first full build exposed an
exact Java/Kotlin target mismatch in `react-native-image-colors` (Java 17 versus Kotlin 21); its
targeted task and the final arm64 debug APK both built successfully under Semeru/OpenJ9 Java 17.
The APK package is exactly `com.bluegreengatorapps.messages.debug`, version 0.1.51-debug/code 1,
and its signing certificate SHA-256 is
`fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c`, matching the
installed development client. `adb install -r` returned `Success` without uninstalling or clearing
data; Android still reports its original 2026-09-16 first-install time. The separate Play app remains
0.1.56/code 77. Metro bundled the current JavaScript without the prior `ExpoApplication` error, but
the Samsung re-locked before the status row could be inspected, so physical-phone UI acceptance
remains open. A focused source review also found that the inbox's New message button was incorrectly
gated on RCS alone. The gate now accepts either RCS or `supports_imessage_new_chat`, and its focused
screen suite passed 36/36. No test message was sent; real-send acceptance remains open and still
requires a fresh read-only availability check for the selected recipient.

**Unlocked-phone continuation (2026-09-19):** The new development client rendered on the Samsung,
but its saved server URL initially returned HTTP 502 while the Mac's local Gator health returned
HTTP 200. The Caddy route uses an SSH reverse tunnel over Tailscale; Tailscale was stopped on this
Mac, and the tunnel log reported SSH timeouts. `tailscale up` restored the tunnel without a Caddy or
Gator change, and the public health URL then returned HTTP 200 with `{"ok":true}`. The phone's Server
Management screen changed from `Connection: Unreachable` to `Reachable` (152–209 ms) via its
unauthenticated ping, but server version and `iMessage availability` remained `Unknown`. A fresh
Gator Dev restart produced
`GET /server/info failed` with error kind `unauthorized`; this is no longer a network or stale-query
failure. The screen shows a locally saved scoped `Device credential: Active`, while server-side
metadata shows only one current paired-device credential and multiple revoked older ones. A revoked
or otherwise mismatched saved credential is the leading explanation, not yet a proven identity
match. Do **not** use the phone's ordinary Disconnect action to recover: it deletes local choices
and cached data. Current Gator offers in-place pairing only from a shared-password session, not
replacement of an existing scoped credential. Physical-phone capability display and real-send
acceptance therefore remain open pending an owner-approved, data-preserving reauthorization path.

**In-place credential repair prepared (2026-09-19):** The React Native client now has a
version-2, crash-recoverable scoped-to-scoped credential replacement path. Server Management
offers `Replace Device Credential` without exposing a pairing QR or clearing local messages,
drafts, and choices. It validates the new one-time bearer and acknowledges V3 push registration
before promoting it; it does **not** revoke the old bearer, which might also be used by the
Play-installed app. An exact push-ownership conflict remains durably retryable and is shown to the
owner. Five focused client suites passed (76 tests), client TypeScript passed, the current Android
development bundle returned HTTP 200, and public server health returned HTTP 200. No new
credential was created and no phone data was changed at this checkpoint. The Mac dashboard's
separate debug credential still needs owner confirmation before creation, and the Samsung must be
unlocked and charging for the final in-place adoption/capability check. This is not yet POST-01
physical-phone acceptance.

**Credential issued, phone handoff pending (2026-09-19):** With owner confirmation, the Mac
dashboard created one separate, full-scope paired-client credential for the debug Samsung app.
The existing active Samsung credential was not revoked; the dashboard now lists two active
credentials. The new one-time bearer remains in the owner-confirmed dashboard display, not in
this plan or logs. ADB confirms the physical phone can reach local Metro through USB, but the
phone is locked and discharging at 45%, so no bearer has been entered and no authenticated
phone capability check or send has been performed yet. Resume only after the owner unlocks and
charges the phone; keep it awake during the bounded device check.

**Unlocked-phone acceptance and one live send (2026-09-19):** The owner unlocked the Samsung. Its
new scoped credential was adopted in place through `Replace Device Credential`; neither the old
credential nor local app data was cleared. The development client then displayed authenticated
server version `2.0.15-bbd`, macOS `27.0`, `iMessage availability: Read-only lookup available`,
and broad Private API `Retired in this release`. Existing local conversations remained visible.
The phone was at 42% and discharging during this check; no claim of charging is made. A fresh
authenticated read-only availability lookup for the owner-approved test recipient returned HTTP
200 and `available: true`. Exactly one iMessage new-chat Start action followed. Mac Messages'
read-only metadata for that recipient changed from 6054 to 6055 outgoing rows; the one new row,
`76247`, reports iMessage, `is_from_me=1`, `error=0`, `is_sent=1`, and `is_delivered=1`. The matching
conversation and new outgoing preview appeared on the Samsung. However, the development client
showed an uncertain-send alert and a `server_error/http_5xx` toast rather than acknowledging
success. After proving delivery, the agent discarded only its own test draft so it could not be
sent twice. There was **no retry**. Read-only follow-up found the delivered message in the
existing `any;-;` chat, while both the server acknowledgment validator and current client require
an `iMessage;-;` chat GUID; this is the leading explanation for the post-send 5xx, not a captured
server exception. The failed request's durable retry-ledger entry must remain untouched, and its
key must not be replayed. Step 4 is complete; Step 5 and new-chat client acceptance remain open
until the acknowledgment defect is fixed. A Play-installed release check is still separate.

**Acknowledgment repair and fresh live acceptance (2026-09-19):** The server and current client now
accept the helper's exact `any;-;` GUID for the requested one-recipient iMessage chat; wrong-recipient
`any` and other-service GUIDs still fail closed. Focused server and client checks passed (1/1 and 10/10),
along with their TypeScript checks. The local-compatible package passed `package:smoke`; its bundled
helper SHA-256 matched the reviewed installed helper. Before replacing `/Applications/Gator.app`, a
stopped-state, owner-only backup of the prior app and application data was saved at
`~/Library/Application Support/gator-state-backups/post01-guid-ack-20260919T221152Z/`; all eight
SQLite stores passed `PRAGMA quick_check`. The installed server returned HTTP 200 for local and
public health, and authenticated server information still reported `private_api=false` with the two
narrow iMessage capabilities enabled. A temporary encrypted-database startup failure in the Samsung
development process cleared after a data-preserving force-stop and fresh process launch; the saved
conversation was visible. A fresh availability lookup returned `available: true`. The agent then
sent exactly one new harmless message from New Message to the owner-approved recipient. Mac Messages'
outgoing count rose from 6055 to 6056, with only row `76248` added; that row reports iMessage,
`is_from_me=1`, `error=0`, `is_sent=1`, and `is_delivered=1` in the intended `any;-;` conversation.
The same new message appeared in the Samsung conversation without the prior uncertain-send alert.
No retry or phone-data reset occurred. This completes the required local packaged-Mac and physical
development-phone acceptance for the one-to-one new-chat slice, not the rest of POST-01 or a
Play-installed release check.

Build-only evidence (2026-09-18):

- Both Xcode projects are now compile-only: the absolute `/Applications/BlueBubbles.app` copy phases,
  the Messages `killall` phase, and the empty FaceTime script phase were removed.
- The project, Podfile, and embedded plist minimums agree on macOS 26; both helpers build only as
  `arm64e` and use `@rpath` install names.
- `tools/build-helpers.sh` resolves the locked CocoaPods dependency and builds in an isolated temporary
  tree. Xcode's build-script sandbox is disabled only for that isolated invocation because CocoaPods'
  generated lockfile check otherwise cannot read its own temporary script on Xcode 27.
- The required build completed with Xcode 27/macOS 27 SDK. Messages SHA-256 is
  `a528f21c4c21bddce58627200b7d55f6b652d415ac8c95994da28b2a8bedbebd`; FaceTime SHA-256 is
  `d578f443285a09747fbe39ec42704e152d7b811b6bd983e1e1ede3f38ae90ca3`.
- Both outputs report macOS minimum 26.0 and SDK 27.0. They are linker-generated ad-hoc build outputs,
  not admitted release artifacts: neither has a Team ID, neither was packaged, installed, or loaded,
  and Messages remained helper-free.
- The retired app's dormant FaceTime helper remained unchanged at `e45a13ad...` throughout the safe
  build, proving the removed copy phase no longer mutates `/Applications`.

Protocol-v3 hardening evidence (2026-09-18):

- The server requires exact protocol v3 plus the role assigned to each socket; role-less, cross-role,
  legacy bundle-ID, wrong-version, and wrong-secret handshakes fail before acknowledgement.
- The generic server envelope and both role-specific helpers bound and validate actions, transaction
  identifiers, dictionaries, strings, arrays, numeric ranges, multipart entries, and attributed-text
  ranges. The independent review's malformed rich-text crash path was fixed both at admission and in
  the formatting routine itself.
- Focused verification under Node 24.19.0 passed the protocol test, all 33 transport tests, protocol
  and BBD typechecks, package-scoped lint, and whitespace checks. No broad suite was added or run.
- The isolated final Xcode build produced `arm64e`, macOS-minimum-26.0, `@rpath` artifacts. Messages
  SHA-256 is `b434bfc7732f35be4d54e834b653e14723ec13f083d5a70139e640a508ac0d4b` and FaceTime SHA-256 is
  `aa5f6501805da13c699b5037763f64c9597a6c670cf2141b77ecf673b18c05e8`.
- These two earlier outputs remain unadmitted comparison artifacts. The subsequently admitted
  Messages build and its packaging evidence are recorded separately below; FaceTime remains excluded.

Signed Messages artifact admission evidence (2026-09-18):

- Helper commits `b0b535c`, `872669801fc4e4acf6b5ef4ffbd50f5c25164e68`,
  `a0b83cc051b91e2a9b5e749c564868f3ab2b4dd0`, and
  `7da713b76339577ffbdb1971fe288375a9cae5c8` are retained historical build-safety, protocol-v3, and
  process-boundary checkpoints. The earlier Messages source
  `4a18c827e56027428ac5371c76369b6bbca3e939` includes the fail-closed read-state checkpoint
  `e170955671645837ea6da13ead3e41d7fa485845`, retains the inherited-launcher-PID boundary, and adds
  bounded macOS-27 STOP confirmation after IMCore's delayed typing cancel. The preceding source
  `3faa6b0d935fabcea8fa4f86a394b011df68bb5a` adds the narrow contact command described above. The
  next source `28a25aa2e470e56753f7a2935e2057f1255dc845` adds only the separately gated narrow reply command.
  The reply-hardening checkpoint `51635f69e86d859ed144cc9bc91884b595336b50`, tree
  `8027ca65d60c4c95bcfce447c0391d47f5b318b6`, preserves that command and independently rejects
  whitespace-only or NUL-containing reply text and Boolean values masquerading as numeric part zero.
- That reply-hardening checkpoint is preserved in the complete verified, Git-LFS-tracked repository bundle
  `provenance/bluebubbles-helper/bluebubbles-helper-51635f69e86d859ed144cc9bc91884b595336b50.bundle`,
  SHA-256 `2a0722679f7dd65e904f3689d328e559aac460620d8b6b155c791798d490e786`. Its exact path is covered
  by the repository's Git LFS rule. The historical upstream remote does not publish this reviewed
  continuation.
- The pinned source worktree at that bundled revision built with Xcode 27.0. Its only non-source
  worktree changes were CocoaPods 1.17.0 generated metadata and the Podfile's deterministic,
  fail-closed CocoaAsyncSocket Unix-descriptor repair; none was included in the helper source commit.
  The unsigned `arm64e` output has SHA-256
  `ae579ec78f10722c542936550b146d3b2d4e4abd3f8260b76ae4802ca6631e77`, macOS minimum 26.0,
  SDK 27.0, install name `@rpath/BlueBubblesHelper.dylib`, and Mach-O UUID
  `FD82E3E4-0FED-3477-BA39-84EF1311FE9C`.
- The admitted source artifact was explicitly signed with certificate SHA-1
  `250D123DD98D8292B2CB88D9224F9CF88496494D`. `codesign` reports the actual Team ID as
  `L7FS2LN3TW` (the `85Z9TE23F3` suffix in the certificate display name is not its Team ID), a valid
  Apple Development signature, the hardened-runtime flag, and no entitlements. Its signed SHA-256 is
  `b52f2d65c75ce3a3927acdedcd080e24a01bd652f58e469ad07362ebe6f811df` and its size is 503456 bytes.
- The native manifest, runtime admission policy, Git/LFS boundary, helper Apache-2.0 license, bundled
  CocoaAsyncSocket 7.6.5 Public-Domain-or-BSD-3-Clause license, and package rules admit only
  `private-api/macos11/BlueBubblesHelper.dylib`. FaceTime, macOS-10, local-audit, and arbitrary helper
  files remain rejected.
- The superseded `a0b83cc...` artifact passed **72/72** native manifest, runtime, and packaged-verifier
  checks plus the server typecheck, package-scoped lint, and a complete `package:smoke` run. That remains
  historical evidence for the pipeline, not acceptance of the replacement bytes.
- The earlier replacement launch-credential tests passed **22/22**, focused local packaging-signature policy
  checks passed **14/14**, packaged-verifier checks passed **55/55**, and current native
  manifest/runtime checks passed **19/19**. Skeptical review found and closed a manifest-provenance
  bypass by requiring the runtime payload's actual size and SHA-256 to equal the reviewed Apple
  Development artifact; a same-size changed payload with a matching changed manifest hash now fails
  closed. The preceding `4a18...` artifact passed a complete local `package:smoke` run under exact
  Node 24.19.0, was installed with the previous app retained, and completed the Samsung-originated
  local typing start/cancel proof recorded above. The preceding `3faa...` contact artifact passed the
  focused native and 55-case packaged-verifier checks, a fresh exact-Node local directory package,
  strict package verification, local HTTP health, helper authentication, and the one-send physical
  Samsung delivery/render/open acceptance recorded above. The preceding `28a25aa...` reply artifact
  passed source review, the 19 native manifest/runtime checks, all 55 packaged-verifier checks, an
  exact-Node local `package:smoke`, installation with the previous app and state retained, strict
  installed signature/hash checks, local HTTP health, database integrity, and loading by Messages.
  The reply-hardening `51635f6...` artifact then tightened helper-side reply validation and passed source
  review, its focused Objective-C validation harness, the current native manifest/runtime and
  packaged-verifier checks, and an exact-Node local `package:smoke`. It was installed with rollback
  backup `~/Library/Application Support/gator-state-backups/post01-reply-hardening-20260925-vIMSd1/`;
  the installed app passed deep strict signature verification, HTTP 200/pong health, all four state
  database `PRAGMA quick_check` checks, and an exact 503456-byte Messages-process helper load after
  the temporary injection material was removed. On the physical Samsung development client, the
  approved simple incoming root entered exact-part-zero reply mode with zero prior replies. One
  harmless reply was dispatched with one Send tap and no retry. The live Mac database recorded
  exactly one new outgoing row, one reply to the selected target, one part-zero reply, and one
  distinct new message identity; its state was `is_from_me=1`, `is_sent=1`, `is_delivered=1`, and
  `error=0`. The phone rendered the quoted-original control and `Delivered`. This completes the
  narrow reply slice's local
  packaged-Mac/physical-Samsung development-client acceptance; it is not Developer-ID or
  Play-installed release proof. Acceptance investigation also found that a valid incomplete live
  topology could replace an exact hydrated topology in the client database and hide Reply again.
  The client now preserves existing exact topology across only valid incomplete ordinary updates;
  malformed topology and retraction evidence remain fail-closed. Its focused regression check passed
  **1/1**. The earlier exact source artifact also
  passed one positive live protocol-v3 handshake. Source activation initially supplied the exact
  verified helper path and digest through the read-only composition boundary on an admitted host. The local-compatible
  package, both helper health reporters, server capability flags, and one harmless read-only lookup
  passed there; at that checkpoint no mutation capability was advertised. Later independently gated
  mutation activations are recorded above. The current package subsequently passed the exact
  Samsung-to-Mac read/unread zero-to-one-to-zero acceptance while broad `private_api` remained false.
  Play-installed release acceptance remains separate.

Done when:

- [x] The retained helper source/protocol was audited and a repair plan was recorded.
- [x] The local-only helper commits are preserved in hash-pinned, verified complete Git bundles in
      this repository through Git LFS.
- [x] The owner accepted the narrowly scoped SIP-disabled design and exact macOS-27 boot-argument
      exception recorded above.
- [ ] Every required capability has an explicit supported or deliberately redesigned implementation.
- [x] No unverified historical binary is packaged, loaded, or injected.
- [x] Server capability reporting matches the real available runtime for the restored read-only slice.
- [ ] Current Gator exposes and successfully exercises each restored capability.
- [ ] Required security, packaged-Mac, and physical-phone evidence is recorded without private data.

## POST-02 — Versioned synchronization recovery (updated 2026-10-03)

**Status:** implemented in the server and matching Gator client, with source verification complete
on October 3. Durable delete/restore replay, authenticated checkpoints, rollback detection, explicit
retention boundaries, and Apple-provider snapshot repair are implemented. Local deletion receipts
remain protected, and RCS recovery remains additive. This supersedes the October 2 design-only status.
The [implemented contract and operating limits](docs/SYNCHRONIZATION.md) are the technical reference;
this section remains the plan home. As of 2026-10-10, the server side has shipped: it is in Gator
2.0.15, in production since the 2026-10-04 install. Physical-phone acceptance of the matching client
is still pending; older migration-52 phone evidence does not verify the new migration-53 client.

### Verified source candidate

- Server checkpoint `1482ee4595d66965c28228bb1651d43bdc843010`: full `npm run check` passed,
  including 5,435 JavaScript/TypeScript tests, Go checks, nine Python tests, types, lint, builds,
  and the UI bundle budget.
- Client checkpoint `35c446212bd57577a39dde568243b978a222b58b`: the frozen full database-safety
  suite passed all 115 tests with no skips, including all 14 adversarial groups. The complete
  two-project Jest run passed 538 suites and 6,670 tests, with two existing suite/test skips.
  UI coverage passed every configured floor: 88.35% statements, 82.24% branches, 88.69% functions,
  and 91.32% lines. Types, formatting, lint, migration checks, and inventory reconciliation passed.
- Actual server responses were accepted by the matching client wire validators. Independent
  review covered source ownership, replay ordering, migration history, and database-write metadata.
  Review corrections preserve owners after cache eviction, safely hydrate replayed ownerless
  restores, retire newly inactive attachments, and project only each message's final state within
  a page so intermediate restores cannot briefly reveal a finally deleted message.

The automated fixtures use disposable data. They do not establish packaged-Mac, Android SQLCipher,
process-death, or live-account acceptance for this candidate. Retention duration/automation and
destructive RCS reconciliation remain the explicit decisions described below.

### Delete and restore events

The separately advertised protocol version has a durable event identity containing the ledger
epoch, provider epoch, monotonic sequence and exact message identity. Event kinds are `deleted` and
`restored`. A restore requires a successful positive lookup of the exact message in the active source;
disappearance from Recently Deleted, a failed read or an absent page is not proof of restoration.

The server persists a proven transition and its sequence atomically before publishing it. The client
commits the message-state change and applied sequence together and ignores older/repeated events. The
legacy delete-only response for existing supported clients remains unchanged and cannot repair
restoration. A new client must negotiate the version before using restore semantics. A
provider replacement changes identity rather than making old events apply to a different account.

Acceptance: delete → restore → delete; equal source timestamps; offline replay; repeated pages;
crashes before/after each transaction; source disappearance; wrong provider; and mixed supported
versions. A partially completed crawl must never advance a client beyond its durable applied state.

### Durable cursors and retention

Each authenticated continuation binds ledger identity, provider identity, applied sequence/hash,
and a fixed upper sequence/hash. The client's checkpoint commits with its applied changes. Normal
server restart preserves authority. An independent fsynced witness detects database rollback and
rotates the ledger identity; a known whole-profile restore must discard its copied witness before
startup. Restoring both copies can otherwise conceal a shared history prefix. A valid current-epoch
cursor proving divergent history also requires a new epoch; invalid callers cannot trigger rotation.

The last pruned sequence is published. A checkpoint below it gets a fixed `repair_required` result,
never an empty success; a checkpoint exactly at the floor remains valid. Repair establishes a new
snapshot boundary before incremental replay resumes. Explicit local-admin pruning is bounded and
compares the expected authority/head in its transaction; no automatic cleanup is enabled. Select a
retention duration from measured storage cost and the supported offline interval; do not invent one
solely to reduce a benchmark. Time-based expiry alone cannot identify what an offline client saw.

Acceptance: long offline clients, old-backup restoration, pruning during a crawl, server/client
restart, provider change, interrupted repair and events arriving after the snapshot boundary. Keep
one controlled durable writer. The October coordinator caches source observation only; its cache is
not a replacement for the durable ledger and cannot authorize pruning.

The earlier October 2 legacy synthetic ledger measured 5,812,224 bytes for 50,000 rows and 11,669,504 bytes for
100,000 rows after checkpointing its write-ahead log (base schema: 102,400 bytes). Complete 500-row
page replay took 105/173 ms with a warm coordinator and 541/844 ms after a fresh runtime/coordinator,
including one source scan. IDs were short synthetic `message-<N>` values; these are not universal
bytes-per-event estimates and exclude network transfer and client rendering. Retention remains
undecided; no rows were pruned to obtain these measurements.

### Provider-scoped snapshot repair

Version 2 repair negotiates the Apple Messages provider and epoch, including SMS. A complete snapshot
reconciles only that namespace, using reversible server hiding for absence and preserving local
deletion receipts, chat deletion boundaries, and protected local work. RCS refresh stays additive while its provider
offers no proof of complete history: neither an evicted local cache nor the last fetched bounded page
is a complete snapshot.

Destructive RCS reconciliation remains deferred until it has a provider coverage token or equivalent
provable boundary, stable paging rules and explicit invalidation when history changes. Pairing or
phone replacement starts a new provider epoch. A failure, missing page or changed epoch aborts repair
without deleting local history. A completed Apple snapshot commits provider-scoped reconciliation
before recording the exact checkpoint captured at begin. The source file's verified filesystem
identity defines its provider epoch; this does not independently verify the signed-in Apple account.

Acceptance: mixed iMessage/RCS history; local cache eviction; incomplete pagination; changing history
during a crawl; pairing/phone replacement; cancellation; and interrupted final commit. Until those
properties can be established, keep the limitation visible and retain additive RCS recovery.

### October recovery drills and remaining cost

The synthetic archive drill independently checks readable JSON, read-only SQLite integrity/data,
participants and attachment hashes after edits/deletions, interrupted publication and missing/corrupt
manifests. The separate application-state drill copies three stopped synthetic stores with disposable
in-memory key material. It verifies ciphertext recovery, revoked credentials, provider identity,
durable uncertain-send receipts and pending schedules without starting a sender. Missing/wrong keys
preserve ciphertext and block secret writes. These are automated repository fixtures, not production
Keychain export, cross-Mac migration or live restore acceptance.

On the October 2 legacy-coordinator synthetic benchmark, deletion continuations use one established observation
boundary and take about 0.5–1.1 ms of work, with a competing loopback request around 1–3.3 ms. Initial
50,000/100,000-row population still takes roughly 235/452 ms; changed-source checks take 44/119 ms.
The observation cache retains roughly 11 MB in those fixtures. These remaining main-thread pauses
are a performance limitation. Retain the shared coordinator for this repair; a supervised worker
would require separate cancellation, writer ownership and coherent-snapshot design and measurement.
The separate October 3 versioned-ledger costs are recorded in
[SYNCHRONIZATION.md](docs/SYNCHRONIZATION.md#retention-and-operating-limits).

Correct incremental archive detection reads actual exported content: unchanged 1,000/10,000-message
exports measured about 11/230 ms versus the former edit-blind 2/4 ms shortcut. Initial export and
output size remain comparable. This cost is accepted for correctness; do not restore the old skip
based only on message counts and maximum dates.
