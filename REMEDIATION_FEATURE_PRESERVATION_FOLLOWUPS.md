# Gator Post-Remediation Feature Preservation Follow-ups

> **Created:** 2026-08-26
> **Status:** The remediation plan is closed; post-remediation feature and source-integrity follow-ups
> remain active. Production release gates are separately paused in `RELEASE_PLAN_2026-09-12.md`.
> **Purpose:** Preserve every feature-impact, compatibility, release, and validation concern found
> during the read-only remediation audit so it can be addressed deliberately after the active plan.
> **Active-plan snapshot:** 28 of 70 work items were marked complete at audit time.
> **Audited committed baseline:** local `master` at `bbee62faf019c9b13d9bb90741167c343ca901fa`
> **Important limitation:** The remediation implementation was an uncommitted working tree and changed
> during the audit. Reconfirm open findings against a frozen post-follow-up candidate.

## Executive conclusion

The original audit could not establish feature preservation. The remediation plan is now closed, but
this separate follow-up backlog still needs its own decisions and evidence.

Most of the alarming deleted files are safe replacements, dead controls, unused infrastructure, or
checksum/binary cleanup. However, several capabilities were genuinely removed or restricted. Two
findings need especially careful treatment:

1. former Server Management restart commands had historical client consumers; the owner has now
   retired remote restart, while the only supported client keeps those controls absent and desktop
   restart remains local to the server Mac;
2. the bundled historical Private API helper remains retired for the remediation release boundary.
   POST-01 has since admitted one reviewed replacement for independently gated iMessage availability,
   read-only account status, vetted send-from-alias changes, one-to-one plain new-chat,
   existing-chat JPEG/PNG/PDF and M4A upload, optional captions, classic part-zero reactions,
   exact-part-zero plain-text replies, one-time bounded scheduled attachments, generated contact
   cards, typing, read/unread state, recent edit/unsend, allowlisted effects, bounded formatted text
   and group mentions, exact-chat whole-message deletion, and exact-group controls. The accepted
   local slices are recorded in POST-01; the reply slice's one-send physical-Samsung check passed on
   2026-09-25, while the newest mutation slices still require live acceptance. Generic/unlisted
   Messages fidelity and FaceTime remain open in
   [`POST_REMEDIATION_PLAN_2026-09-18.md`](POST_REMEDIATION_PLAN_2026-09-18.md).

**Historical artifact-admission checkpoint (2026-09-19):** At that checkpoint, the package contained
exactly one reviewed Messages-only helper. Separate live gates covered read-only iMessage availability,
one-to-one plain iMessage new-chat, and one caption-free JPEG/PNG image or PDF of at most 10 MiB to an
existing one-to-one iMessage chat. PDF additionally requires its own live capability. Each narrow
slice passed local packaged-Mac and physical Samsung development-client acceptance; none was
Play-installed release proof. At that checkpoint, generic Private API mutations, other attachment
types, captions, account access, events, and FaceTime remained unavailable. FaceTime
and every historical helper binary remain excluded. Dated retirement and no-helper package evidence
below remains the historical remediation record and is superseded for current inventory by `POST-01`.

**Caption admission update (2026-09-20):** A newer reviewed Messages helper now accepts one optional,
nonblank plain-text caption of at most 65,536 UTF-8 bytes with the same JPEG/PNG image or PDF in a
single existing-chat, one-to-one iMessage. The distinct
`supports_imessage_attachment_caption_upload` gate is required in addition to the base attachment
gate; PDF still requires its own gate. One captioned 1,667-byte PDF was sent once from the Samsung
development client and verified as exactly one sent/delivered Mac Messages row (76267) with the exact
caption and one linked `application/pdf` attachment. This supersedes the 2026-09-19 caption-free
limit above, not the historical acceptance record; it is not Play-installed release proof. Broad
`private_api` and `supports_imessage_text_with_attachment` remain false.

**Reaction and scheduled-send update (2026-09-20):** The signed, source-pinned Messages helper
now admits classic add/remove tapbacks on an exact part-zero one-to-one iMessage, and the server
can own one future, one-time JPEG/PNG/PDF attachment job of at most 512 KiB with an optional
same-message caption. Separate `supports_imessage_reactions` and
`supports_imessage_scheduled_attachment` gates are required. One Like/add-and-remove check and one
captioned PNG scheduled send passed packaged-Mac/Samsung development-client acceptance. The
scheduled job created exactly one sent/delivered Mac message with one linked PNG; the phone showed
the job as Completed. The then-installed debug build initially reported its native bounded-download
module `unavailable`. A locally rebuilt arm64 `.debug` client was installed over it without clearing
app data on 2026-09-20; the same delivered PNG then rendered inline and opened in the full-screen
viewer on the Samsung. The APK SHA-256 was
`d5d966369449efea7b8c9dbb2318cb0249f71d55cc867b935bc200697a3fde0b`. This closes only
the scheduled-PNG phone-viewing subcheck; the full FP-031 client matrix remains open. Neither check
is Play-installed release proof, and neither enables broad
`private_api` or other helper mutations.

The GitHub branch previously used to inspect the work is also an invalid comparison baseline. It is
years out of line with current `master` and makes many newer features appear deleted even though their
source remains in the current tree.

This document is not authorization to weaken a security boundary. Where a former feature was unsafe,
the follow-up is to choose and implement a safe supported design or explicitly retire it as a product
decision.

## How to use this backlog

The active remediation plan has been closed. Use Section A's remaining controls to establish a clean,
reviewable post-follow-up candidate without retroactively reopening the old plan:

1. Freeze a clean candidate commit and record its full SHA here.
2. Re-run Sections B through G against that frozen commit.
3. Give every remaining **Blocker** and **Product decision** an explicit owner decision.
4. Test supported clients and a packaged Mac installation, not only unit-test adapters.
5. Run the local source gate on that exact SHA. The separately paused production release gate remains
   in the release plan and does not count toward this backlog's completion.
6. Close an item only after its acceptance checklist and evidence are recorded.

Priority labels used below:

- **Blocker:** resolve before treating this follow-up backlog as feature-complete.
- **Immediate control:** source-integrity evidence required for this backlog, not a production release gate.
- **Product decision:** a real capability changed; the owner must approve restoration or retirement.
- **Compatibility:** a supported or older client/integration may break and needs a migration decision.
- **Validation:** implementation may be correct, but required real-world proof is missing.
- **No action:** a suspected regression was disproved or a deletion was verified safe.

## A. Immediate baseline, branch, and review-integrity controls

### FP-001 — Closed locally: replace the stale GitHub remediation branch

**Priority:** Immediate control / Blocker

**Finding:** `gator/security/audit-remediation` is not a valid branch for reviewing the August work.

Audit evidence:

- branch tip `587a6dfe`, dated 2026-06-20;
- remote `gator/master` tip `998f9da`, dated 2026-07-28;
- merge-base `cdb56093`, dated 2020-05-03;
- 1,917 `master`-only and 1,773 security-branch-only commits;
- tip-to-tip diff: 445 files, `+1,973/-52,151`, including 268 apparent deletions;
- no pull request existed in `munkledata/gator` at audit time.

That comparison falsely makes newer work such as Message Backup, RCS reconciliation, deletion sync,
Find My decryption, Web Push, attachment upload, group icons, contact avatars, iCloud operations, and
error reporting appear removed.

Before the plan is declared complete:

- [x] Confirm the intended committed baseline, including the ten local July commits that were ahead of
      remote `gator/master` during the audit.
- [x] Create a fresh branch from that baseline.
- [x] Do not merge or reuse the stale remote `gator/security/audit-remediation` branch.
- [x] Verify the fresh branch's local merge-base with `master` before reviewing its file count.
- [x] Record the fresh branch, base SHA, head SHA, and local merge result here. A pull request is
      not required by the owner-approved local release plan.

**Local branch-integrity closure (2026-09-19):** The audited base is
`bbee62faf019c9b13d9bb90741167c343ca901fa`, exactly ten commits after the historical July
remote tip `998f9da`. The fresh branch `remediation/overnight-2026-08-30` was created from that base
and now points to `09a1ce95bd2cd378e70d7f805284edd9277fee4a`; its merge-base with local `master`
is that same head, and `git rev-list --left-right --count master...remediation/overnight-2026-08-30`
returned `81 0`. Local `master` is now `ff5ecdf418c05b8593cf5c8a3e66c1dbcfea43fb`, so every
fresh-branch commit and the ten baseline commits are retained there. The stale remote
`gator/security/audit-remediation` ref is not an ancestor of local `master` and was not reused.
Pull request: not applicable under the [local release decision](RELEASE_PLAN_2026-09-12.md).
This closes branch identity only; FP-002 still owns the uncommitted, unfrozen working tree.

### FP-002 — Commit every replacement file and review a frozen tree

**Priority:** Immediate control / Blocker

**Finding:** At 2026-08-26 19:36:46 MDT, `git diff --name-only HEAD` reported 480 tracked changes in
total: 446 modified and 34 deleted. `git ls-files --others --exclude-standard` reported 205 untracked
files, and the staged count was zero. A later document review at 22:30:26 MDT reported 210 untracked
files, including this document, proving that the tree remained active. The 34 deletions are part of the
480 total; they are not additional changes.

This matters because the remediation plan itself and several replacements were untracked, including
the admin-contract workspace, typed operations/tests, UI link and guide components, log actions, and
statistics operations. A normal tracked diff or incomplete push can therefore show a removed file
without the file that replaces it.

**Current-state note (2026-09-19):** The historical 480/205 inventory above is not the current
candidate. Local `master` is `ff5ecdf418c05b8593cf5c8a3e66c1dbcfea43fb`, with 112 tracked
modified files, eight untracked files, and no staged files at this checkpoint. Other sessions are
still editing, so this is not a frozen candidate or a completed FP-002 review.

Evidence: `REMEDIATION_PLAN_2026-08-03.md:117,121-124` says the tree was initially clean and that the
ledger describes the current uncommitted worktree.

Before the plan is declared complete:

- [ ] Stop all concurrent editors and Codex sessions before making the candidate snapshot.
- [ ] Inventory tracked changes with `git diff --name-status <baseline>`.
- [ ] Inventory untracked replacements with `git ls-files --others --exclude-standard`.
- [ ] Confirm that every imported/generated replacement is included in the candidate.
- [ ] Split the implementation into reviewable commits instead of one 600-plus-file
      review.
- [ ] Repeat this feature-preservation review against the frozen commit.

### FP-003 — Run one frozen local post-follow-up source gate

**Priority:** Immediate control / Blocker / Validation

**Historical finding:** Individual reruns were green, but the August audit had no single uninterrupted
aggregate run against one frozen tree. The remediation plan has since been closed. The remaining
follow-up source gate must run once on a clean exact commit after FP-002; code changed afterward needs
a new gate. The future production release gate is owned only by the paused release plan.

Before this follow-up backlog is closed:

- [ ] Run the root aggregate tests on the exact candidate SHA.
- [ ] Run all typechecks, lint checks, non-publishing source builds, and UI bundle/boundary checks.
- [ ] Complete the FP-031 supported-client matrix and the local packaged-host behavior owned by FP-032.
- [ ] Record the exact SHA, commands, versions, pass counts, and applicable local artifact hashes.

Hosted Actions, Developer-ID signing/notarization, final production install/upgrade/uninstall, and
publishing are not FP-003 requirements. Their separate gates remain paused in the release plan.

## B. Potential regressions and corrected audit findings

### FP-004 — Closed: remote restart is retired; desktop restart remains local

**Priority:** Closed compatibility / Product decision

**Owner decision (2026-09-16):** Current Gator React Native is the only supported client. The old
Flutter app, old BlueBubbles Server, and client versions that expose remote restart are outside the
supported boundary. Gator permanently retires remote restart rather than restoring
`restart-imessage`, `soft-restart`, `hard-restart`, legacy typed restart routes, or the Firebase
`nextRestart` mechanism. The arbitrary generic dispatcher and query-password authentication remain
retired. A missing remote restart route is a permanent, non-retryable compatibility result, not a
signal to restore an older server or authentication path.

Restart remains available only from the Electron desktop application on the server Mac through its
closed shell bridge: `hot-restart`, `full-restart`, and `restart-via-terminal`. Those local actions are
not remote API replacements and retain their native confirmation boundary. The supported Gator RN
baseline already hid the remote controls; the approved cleanup removes its dormant three wrappers and
pins their absence in the focused endpoint suite. The revision-pinned FP-010 restart matrix records the
historical consumers and the supported-client evidence.

Historical evidence is available with:

```sh
git show bbee62faf019:packages/bbd/src/api/operations/adminCommandOperations.ts
git show bbee62faf019:packages/bbd/test/adminCommand.test.ts
```

The historical test comment stated that the app invoked these commands; the FP-010 matrix now supplies
the missing client evidence. `SECURITY_AUDIT_2026-07-30.md:509` recommended gating or throttling the
destructive restart channels. The owner-approved retirement is the later product decision that removes
the remote capability rather than silently treating it as still supported.

`restart-imessage` and `soft-restart` historically depended on helper reinjection. Retiring those
remote controls is consistent with the current fail-closed helper runtime, but did **not** close
FP-006 on its own. That item was closed separately after its helper provenance and impact were
classified and its supported-client, saved-state, and device conditions were verified.

After the plan:

- [x] Record the revision-pinned restart slice in the authoritative FP-010 consumer matrix.
- [x] Classify every positive historical consumer as unsupported instead of claiming candidate-server
      compatibility for an old Flutter, RN, BlueBubbles Server, typed-route, or Firebase path.
- [x] Approve permanent remote retirement and preserve restart only through the local Electron shell.
- [x] Remove the supported RN client's dormant remote wrappers, retain its already-hidden UI, and pin
      the negative API surface with a focused test.
- [x] Publish repository-controlled compatibility, migration, and release-note guidance without
      restoring the generic dispatcher, typed remote routes, Firebase restart, or query authentication.

### FP-005 — Closed: hash routing already existed in the baseline

**Priority:** No action

**Corrected finding:** An independent review contradicted the initial bookmark concern. The committed
baseline already imported React Router's `HashRouter` at
`bbee62faf019:packages/ui/src/app/containers/navigation/Navigation.tsx:2`. Its
`useLocation().pathname` value was the pathname inside the hash route, not `window.location.pathname`.
The remediation replaced the routing library but did not introduce the `#/settings` address model.

Do not create a pathname-migration task from this audit. Reopen only if a real prior release or client
demonstrates different bookmark behavior.

## C. Product capabilities currently unavailable or deliberately removed

### FP-006 — Closed for remediation: retire the historical Private API helper runtime

**Priority:** Closed / Validated

**Owner decision (2026-09-16):** The Private API helper was approved as permanently retired for this
release at that checkpoint.
Current Gator RN is the only supported client; the old Flutter app and old BlueBubbles Server are not
compatibility targets. A future helper would be a separately scoped new feature with a new security,
provenance, packaging, and product review—not restoration work required to close this item.

**Superseding owner direction (2026-09-18):** Helper-dependent iMessage and FaceTime capabilities are
still required product features. FP-006 remains closed only for the current remediation boundary:
the unverified historical binaries stay disabled while safe restoration proceeds later under
[`POST-01`](POST_REMEDIATION_PLAN_2026-09-18.md).
This is a sequencing decision, not permanent feature retirement.

**Superseding artifact-admission note (updated 2026-09-25):** `POST-01` has admitted exactly one
reviewed Messages-only helper to the package. Independent live gates cover availability, account
status, vetted alias changes, one-to-one plain new-chat, existing-chat JPEG/PNG/PDF and M4A upload,
optional captions, classic part-zero reactions, exact-part-zero plain-text replies, one-time bounded
scheduled attachments, generated contact cards, typing, and read/unread state. Their accepted local
slices are recorded in POST-01; the reply's one-send phone check passed on 2026-09-25, while typing's
peer-visible exchange remains pending. Broad `private_api`, generic mutation/event consumers, legacy
iCloud account routes, and FaceTime remain off or disconnected. FaceTime and all historical helper
binaries remain excluded.
The original **Historical finding**, source-audit, and device-evidence paragraphs below describe their
dated remediation checkpoints; their claims that the
manifest/package contains no helper are not the current package inventory.

**Historical caption-capable artifact checkpoint (2026-09-20):** At that checkpoint the reviewed
helper source revision was `cf6c79d9c75c53f8592346a908e43653cf035fe3`; its signed binary SHA-256 was
`4d1f2d15b6bc2e614f1c5bc667246b29ced2017d27c43738995f02f696e80f87`. The separate
caption capability permits only one bounded plain-text caption alongside the admitted JPEG/PNG or
PDF file. The 2026-09-20 captioned PDF send passed local packaged-Mac and Samsung development-client
acceptance. Image-plus-caption uses the same narrow command and format checks but was not separately
sent on the phone. The prior attachment-only checkpoints remain historical; other helper mutations,
FaceTime, and Play-installed release acceptance remain open.

**Historical reply-hardened artifact update (2026-09-25):** The helper installed at that checkpoint was source revision
`51635f69e86d859ed144cc9bc91884b595336b50` with signed SHA-256
`b52f2d65c75ce3a3927acdedcd080e24a01bd652f58e469ad07362ebe6f811df`. It preserves the separately
gated exact-part-zero reply command while independently rejecting whitespace-only or NUL-containing
reply text and Boolean values masquerading as numeric part zero. Package, installation, local health,
state-database integrity, and exact-size Messages-process load checks passed. One exact-part-zero
reply then passed local packaged-Mac and physical-Samsung development-client acceptance on
2026-09-25 with one send, no retry, a quoted original, and `Delivered`.

**Current repository-admission update (2026-09-28):** Revision
`859636d6c9c6a1da42946e837705c5dbd2147f8d` is source-reviewed, built, Apple
Development-signed, manifest-pinned, and repository-admitted. Its independent formatted-message and
whole-message remote-delete source gates are enabled. Each live capability still requires that exact
artifact to authenticate; replacement installation and Mac/Samsung acceptance are not claimed here.
Broad `private_api`, generic mutation/event consumers, whole-chat or individual-part deletion, and
every FaceTime artifact and gate remain disabled. The preceding 2026-09-25 installed-artifact record
remains historical evidence rather than the identity of this newer repository candidate.

**Historical finding (before POST-01):** The earlier audit described a conditional three-helper
provenance gate and an all-or-nothing x86 helper requirement. That description is historical and no
longer matches current source. The remediation instead implemented complete Private API helper-runtime
retirement: packaging excluded and verification rejected the helper tree, the native manifest
contained only RCS and Zrok, Electron passed no helper resource or secret, and BBD started no
injector or compatibility socket. The published capability was unavailable. Saved enablement state
was visible only so it could be cleared; it could not promote the retired runtime.

Evidence:

- `REMEDIATION_PLAN_2026-08-03.md:5037-5096,22072-22126`
- `packages/bbd/src/backend.ts:295-314,370-383`
- `packages/server/scripts/electron-builder-config.js:115-123`
- `scripts/verify-packaged-app.mjs:331-342,1882-1887`
- `packages/server/appResources/native-binary-manifest.json`

The 2026-09-08 source audit found a potentially useful but still untrusted local helper checkout at
`bluebubbles-helper` commit `1a984bd119dee9023e2c7ba1d6d6c56df27d2bc8`. Its `send-multipart`
handler can construct ordered attachment-plus-text parts and replies, but it does not clear the
restoration gate:

- no remote branch or tag contains that commit, and every available dylib predates it;
- helper protocol v2 proves only possession of a per-boot secret and framing version; it attests no
  source/build identity and negotiates no action/schema capability;
- the current injection mechanism uses `DYLD_INSERT_LIBRARIES` against Apple Messages. SIP strips
  that environment for protected binaries, while the audited development host had SIP disabled;
  there is no supported SIP-on broker/injector proof;
- multipart file-transfer preparation, reply lookup, and acknowledgement code have unchecked nil or
  uninitialized-value paths, request schemas are not validated, and several logs expose chat GUIDs,
  paths, transfer objects, or message data;
- the helper build has no checked-in shared scheme or side-effect-free reproducible build, carries a
  developer-specific install name, and depends on generated private-framework headers requiring a
  separate provenance/licensing review;
- the then-current package policy deliberately excluded this helper and could not attest its source revision,
  Team ID, entitlements, architecture compatibility, or exact negotiated action set.

Accordingly, `supports_imessage_text_with_attachment` remains false. The independently reviewed RCS
transport now supports bounded attachment-plus-text through the streamed upload path and advertises
`supports_rcs_text_with_attachment`, but clients must also require live `rcs === true`; this does not
restore or weaken the iMessage helper boundary. A future iMessage flag may become true only after an
immutable reviewed source release, reproducible signed artifact, protocol-level build/action
attestation, and an SIP-on privileged-boundary feasibility proof.

The owner decision resolves the old restore-or-retire branch. The admitted POST-01 slices above are
exceptions to the earlier all-helper-mutations-off boundary; unlisted helper-dependent Messages
fidelity and FaceTime behavior are unavailable. Plain-text AppleScript remains the untargeted
existing-chat text path, not feature parity. Unsupported retained helper-only route shapes still
fail closed.

#### Exact route/action disposition

| Public route(s) | Server action(s) | Current disposition |
| --- | --- | --- |
| `POST /api/v1/message/text` | `send-message`, `send-multipart` (helper: `send-narrow-reply`) | Existing-chat, untargeted plain iMessage text uses AppleScript. A separately gated `supports_imessage_replies` path may send one nonblank plain-text reply of at most 65,536 UTF-8 bytes to exact part zero of a stored message in a proven existing one-to-one iMessage chat. It dispatches once, requires a fresh helper acknowledgement, and never replays an uncertain result. Subject, richer target shapes, groups, or forced Private API fidelity fail closed on this route; effects, mentions, and formatted text use separate narrow endpoints and gates. RCS text remains supported when live RCS is advertised. One exact-part-zero reply passed local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25 with one send and no retry; this is not Play-installed release proof. |
| `POST /api/v1/scheduled-message`, `PUT /api/v1/scheduled-message/:id` | scheduled `send-message`, `send-attachment` | Plain scheduled text uses AppleScript. A separately gated `narrow-attachment` create may store one future, one-time JPEG/PNG/PDF of at most 512 KiB for an existing one-to-one iMessage, optionally with one same-message caption; a captioned PNG passed local Mac/Samsung send acceptance on 2026-09-20. Scheduled attachment edits, repeats, other file types, and legacy helper fidelity remain unavailable. Legacy upgrade handling may remove an old attachment pair and convert compatible rows to plain text. |
| `POST /api/v1/chat/new` | `create-chat` | RCS one-recipient new chat remains supported. A separately gated one-to-one plain iMessage new-chat path passed local Mac and Samsung development-client acceptance; group, rich-text, and other iMessage new-chat forms remain unavailable. |
| `POST /api/v1/message/attachment`, `POST /api/v1/message/attachment/upload`, `POST /api/v1/message/contact` | `send-attachment`, `send-contact` (helper: `send-narrow-contact`) | RCS media/contact dispatch remains supported. The separately gated multipart route may send one JPEG/PNG image or PDF of at most 10 MiB to an existing one-to-one iMessage chat, optionally with one plain-text caption of at most 65,536 UTF-8 bytes in that same message. PDF and captions each require their own live gate. One captioned PDF passed local Mac and Samsung development-client acceptance on 2026-09-20. A separate `supports_send_contact` gate admits one server-generated vCard 3.0 up to 64 KiB for a proven existing one-to-one iMessage chat; one card passed local packaged-Mac and physical-Samsung development-client delivery/render/open acceptance on 2026-09-25. The legacy JSON attachment route, other files, arbitrary contact fields, and attachment/contact reply metadata remain unavailable. Plain-text replies and scheduled iMessage files use only their smaller, separate routes. This is not Play-installed release proof. |
| `POST /api/v1/message/react` | `send-reaction` | Supported RCS reactions remain available. A separately gated helper command now supports only six classic tapbacks and their removals on an exact part-zero message in an existing one-to-one iMessage; one Like/add-and-remove passed local Mac/Samsung acceptance on 2026-09-20. Emoji, groups, and ambiguous multipart targets remain unavailable. |
| `POST`/`DELETE /api/v1/chat/:guid/typing`, `POST /api/v1/chat/:guid/read`, `POST /api/v1/chat/:guid/unread` | `start-typing`, `stop-typing`, `mark-chat-read`, `mark-chat-unread` | RCS start-typing and mark-read remain supported; RCS stop-typing and mark-unread remain unavailable. Separately gated iMessage typing and read/unread require an exact existing one-to-one iMessage chat. Local Mac/Samsung read-state acceptance passed; typing passed local dispatch acceptance but peer-visible outgoing and incoming-Samsung display remain unproved. |
| `POST /api/v1/message/formatted` | `send-narrow-formatted-message` | Only while `supports_imessage_formatted_messages` is live, an exact existing one-to-one iMessage may receive bounded text with 1–64 sorted, non-overlapping bold, italic, underline, or strikethrough ranges. Subjects, attachments, mentions, replies, effects, and arbitrary attributed bodies remain unavailable on this route. |
| `POST /api/v1/message/:guid/edit`, `POST /api/v1/message/:guid/unsend`, `POST /api/v1/message/:guid/remote-delete`, `DELETE /api/v1/chat/:guid`, `DELETE /api/v1/message/:guid` | narrow edit, unsend, and whole-message delete; local delete compatibility | Recent exact-part-zero edit and unsend use separate live gates. Remote delete is a distinct, non-retrying whole-message-only path for an exact stored message in a proven one-to-one or group iMessage chat; it is not recipient-facing Unsend. Whole-chat and individual-part remote deletion remain unavailable. Client-local removal remains separate. |
| `PUT /api/v1/chat/:guid`, `POST /api/v1/chat/:guid/participant/:action`, `POST /api/v1/chat/:guid/leave`, `POST`/`DELETE /api/v1/chat/:guid/icon` | narrow rename, participant add/remove, leave, and group-photo commands | Exact style-43 iMessage group controls are available only behind their matching live capabilities and strict roster/image boundaries. The retired broad group-mutation gateway remains unavailable; RCS does not substitute for it. |
| `POST /api/v1/handle/availability/imessage` | `check-imessage-availability` | One bounded read-only iMessage reachability lookup accepts its address in a JSON body only while its separate live capability is advertised. |
| `GET /api/v1/icloud/account`, `POST /api/v1/icloud/account/alias` | legacy account compatibility | These legacy iCloud account routes remain retired and unavailable. |
| `GET /api/v1/imessage/account/status`, `POST /api/v1/imessage/account/alias` | `get-account-info`, `modify-active-alias` | The read-only status route and separately gated vetted-alias route are accepted behind `supports_imessage_account_status` and `supports_imessage_alias_change`. Alias change requires current vetted-list membership, one fixed dispatch, and a fresh active-alias readback; one local Mac/Samsung switch and restoration passed on 2026-09-25 without retry or a message send. |
| `POST /api/v1/facetime/:uuid/answer`, `POST /api/v1/facetime/:uuid/leave`, `POST /api/v1/facetime/link`, `POST /api/v1/facetime/call` | `answer-facetime`, `leave-facetime`, `create-facetime-link`, `start-facetime` | Every FaceTime command and helper-originated FaceTime event is unavailable. |

The release/migration rule is therefore: `private_api: false` forbids generic helper mutations,
while the admitted narrow POST-01 paths require their own live availability, new-chat,
attachment-upload, contact-card, reaction, reply, scheduled-attachment, account-status, alias-change,
typing/read-state, voice-upload, edit/unsend, effect/mention, formatted-message, remote-delete, or
exact-group capability flags; PDF additionally requires
its PDF-specific flag. Clients must hide other helper-only
controls, preserve AppleScript, supported RCS,
and clearly local-only actions above, and never retry an uncertain send through an old server/client.
Saved Messages/FaceTime enablement values from an earlier install cannot enable these paths or start
a broad helper runtime; they may only be displayed long enough to clear. `POST-01` owns the current
contract and acceptance evidence. The BBD API README matrix records this current narrow boundary.

Current-client implementation evidence (2026-09-16): the Gator RN working tree normalizes every
published server-info value so injected or stale helper flags remain false, removes helper-only and
FaceTime controls, rejects retired actions before database or network work, and preserves only plain
existing-chat AppleScript text, capability-gated RCS actions, and clearly local read/unread/delete
actions. A final production-path source audit found no helper-dependent behavior that can still be
authorized, and the required TypeScript compile check passed under Node 24. Device/upgrade evidence
is recorded separately below and is not implied by this source result.

Focused physical-device evidence from 2026-09-17 is recorded in
[`docs/FP_006_DEVICE_EVIDENCE_2026-09-17.md`](docs/FP_006_DEVICE_EVIDENCE_2026-09-17.md). On the
Samsung `SM-S938U1`, the current debug client connected to the installed `2.0.15-bbd` server, showed
both Private API families as retired, exposed no helper/FaceTime/account controls, reduced a real
iMessage conversation to plain text plus local actions, and completed an approved plain existing-chat
send. The server published `private_api: false`, and no retired helper executable appeared after the
run. The temporary scoped credential was revoked and rejected with HTTP 401 afterward.

A follow-up installed-host drill seeded the two canonical legacy settings true while Gator was
stopped. After restart, both legacy controls appeared checked with their retirement explanation, Home
reported their required retired dependencies unhealthy, and each value was cleared through the real
protected desktop control and confirmation. Both values persisted false, and no retired helper
process, socket, handshake, or injected library appeared. A fresh Google Messages web session then
paired the distinct RCS sidecar with the Samsung phone. Gator reported paired/connected with both phone
and browser responding, and the owner-only session file had mode `0600`. After pairing, production
Gator `0.1.53` build 73 connected using its existing active credential; opening a Google-backed SMS
conversation cleared its unread badge. This is representative live RCS-backed conversation/cache plus
local-state evidence, not proof of a phone-side remote read mutation or an RCS send, media, or reaction
test. Cleanup returned Messages Private API, FaceTime Private API, and RCS enablement to false, stopped
the sidecar, and preserved the pairing session for a future enabled run. A literal unsupported
old-client installation was not upgraded in place: the saved-state drill and current supported client
are the owner-approved migration boundary.

After the plan:

- [x] Retire the unverified historical helper for the current remediation release and queue safe
      capability restoration as separately reviewed post-remediation work.
- [x] Preserve the server/package fail-closed boundary and false capability publication until a
      reviewed replacement is complete.
- [x] Publish the exact route/action matrix, current-client migration rule, and release-note boundary.
- [x] Update current Gator RN so server capability truth overrides its device-local preference and all
      helper-only controls are absent, while plain existing-chat text, supported RCS, and explicitly
      local actions remain.
- [x] On the supported installed host and current client, verify the saved-state migration condition
      with Messages and FaceTime values true: no helper/socket starts, both stale values can be
      cleared through the protected desktop controls, helper-only controls stay absent, plain
      existing-chat text uses AppleScript, and representative supported RCS/local actions remain. A
      literal old-client installation upgrade is not required because older clients are outside the
      supported boundary.
- [x] Record focused current-client/device evidence for every route/action matrix row without broad
      legacy-client or positive helper/FaceTime testing.
- [x] Classify trusted-helper source/build, per-OS helper sets, SIP-on injection, independent
      Messages/FaceTime gates, restoration recovery, and positive helper/FaceTime success tests as
      **not applicable to this release**. They become mandatory only if the future feature is opened.
- [x] Keep the provenance guard intact; no toggle, stale setting, route shape, or client preference can
      restore helper authority.

### FP-007 — Closed: Apple-Silicon-only product support approved

**Priority:** Closed / Product decision

**Finding:** Intel/x64 and universal product support were deliberately retired. The x64 build command,
builder configuration, script, and x86 Zrok payload were removed. Packaging and installation reject
non-ARM64 products, while packaged native-runtime selection fails closed outside ARM64. A thin ARM64
application cannot launch far enough on Intel hardware to display an application-owned warning, so
the supported installer, download name, release notes, and prerequisites own that message.

**Owner decision (2026-09-17):** Gator supports Apple Silicon Macs running macOS 15 or later. Intel
and universal builds will not be restored. The repository has no install telemetry, updater registry,
or other trustworthy source for measuring active Intel users. The product owner's inventory is the
only available source: there are zero known supported Intel installations, but broader historical use
was not measured and is not represented as zero.

There is no supported in-place Intel upgrade. An Intel user must perform a fresh Gator installation
and setup on a supported Apple Silicon Mac, re-grant permissions, reconfigure external services and
credentials, and re-pair clients. The old stopped state should be retained until the new installation
is verified, but `config.db` must not be copied alone because its vaulted values require the matching
macOS Keychain data key. This decision does not create a generic cross-Mac whole-state restore claim.
Automatic application updates remain separately deferred; supported releases use the verified ARM64
download and trusted manual installer.

Evidence:

- `REMEDIATION_PLAN_2026-08-03.md` RELEASE-03
- `README.md` prerequisites, ARM64 artifact, and updater boundary
- `packages/server/scripts/install-gator.sh` Apple-Silicon host and thin-ARM64 checks
- `packages/admin-contract/src/capabilities.ts` unsupported `release.x64` capability
- `docs/OPERATOR_RUNBOOK.md` Intel migration and manual-install boundary
- `.github/workflows/main.yml` draft-release architecture warning

After the plan:

- [x] Name an available data source and owner for estimating active Intel users. If no trustworthy
      telemetry or support data exists, record that uncertainty and make an explicit owner decision
      without pretending usage was measured.
- [x] Inventory supported upgrade paths for known Intel installations.
- [x] Explicitly approve Apple-Silicon-only support or restore a maintained Intel build.
- [x] Update system requirements, downloads, updater behavior, migration guidance, and release notes.
- [x] Ensure an Intel user receives a clear message rather than a missing/broken download.

### FP-008 — Closed: externally enrolled public Zrok is the supported feature

**Priority:** Closed compatibility / Product decision

**Finding:** Gator no longer performs Zrok enrollment, collects an enrollment token, reserves a static
share, or lets the user choose a reserved name. It only starts a public share from a profile enrolled
outside Gator.

Evidence:

- `packages/ui/src/app/components/modals/ZrokSetupDialog.tsx:25-100`
- `packages/bbd/src/networking/ZrokTunnel.ts`
- `packages/bbd/src/config/configSchema.ts:873-930`
- `REMEDIATION_PLAN_2026-08-03.md:2572-2593,3541-3552`

Existing reserved configuration can disable effective Zrok during migration, while the remote
reservation is deliberately left untouched. Users depending on a stable URL lose that behavior.

**Owner decision (2026-09-17):** Externally enrolled zrok v2 open public shares are the final
supported Zrok feature. Gator starts the share, but the provider assigns a non-reserved URL that may
change whenever the share stops or Gator restarts. In-app enrollment, stored-token reuse,
static/reserved URLs, and reserved-name management are permanently retired. The current deployment
continues to use Caddy with Zrok disabled; that deployment choice does not remove the exact-artifact
Zrok acceptance gate from any release candidate that advertises the feature.

**Closure (2026-09-17):** The upgrade migration now reflects the historical runtime: a non-empty
reserved name selected a reserved share even when the separate flag was false. Exact false with no
non-empty name preserves public eligibility; name-only, false-with-name, malformed-name, true, and
malformed-flag states disable Zrok locally before any child or remote action. Migration never mutates
the remote reservation. The app, README, operator cleanup procedure, and draft release notes now state
the external-enrollment, open-public, changing-URL boundary. Focused Node 24.19.0 verification passed
22 selected UI tests, 9 configuration/database migration tests, 2 production-composition tests, and
9 operator/release guards; BBD typecheck and `git diff --check` also passed. Independent skeptical
review found no remaining FP-008 blocker.

After the plan:

- [x] Verify the representative supported migration matrix: exact-false reservation state with no
      non-empty reserved name preserves public eligibility; name-only, false-with-name,
      malformed-name, true, and malformed-flag intent fails closed; explicit LAN remains
      authoritative; retired fields are rejected on new writes; and persisted version-0/version-1
      examples survive rewrite and reopen safely.
- [x] Externally enrolled v2 open public shares are the final supported Zrok product.
- [x] A static URL is not a requirement, so no new enrollment/reservation credential flow will be
      designed. Restoring one would be a separately reviewed new feature.
- [x] Provide clear cleanup and migration instructions for local and remote reservations.
- [x] Update onboarding, settings, client connection guidance, and release notes.

### FP-008A — Closed: retire inert legacy Zrok token storage

**Priority:** Security cleanup / Separate from the FP-008 product decision

Completed 2026-09-17. The current deployment audit found no stored Zrok token, and the product no
longer has a token field in its Zrok runtime settings. Both historical spellings are now explicit
retired fields: fresh/direct/admin writes (including `undefined` tombstones) reject them, while
persisted migration removes them without weakening the separate unknown-field quarantine.

Application database migration v14 atomically removes both spellings from the active config row,
encrypted Vault envelopes, and unknown-field quarantine. It commits the existing physical-purge
marker with that removal, so checkpoint/VACUUM and marker clearing retry after interruption. A
separate durable pending/complete state is written complete only after physical purge and strict
get/delete/readback verification remove both accounts from Gator's own `com.gator.server` Keychain
service. A missing or malformed completion marker, thrown/silent-no-op/partial deletions, a locked
Keychain, and final-marker failures remain pending and retry. The shared `bluebubbles-server`
compatibility service remains read-only and is no longer queried for either token name because a
coexisting BlueBubbles installation may own it.

- [x] Reject future writes of both legacy token spellings without weakening unknown-config handling.
- [x] Remove their active-database/Vault envelopes and Gator-owned legacy-Keychain candidates during
      an idempotent migration, including interrupted-migration recovery.
- [x] Remove the remaining inert-token UI/documentation compatibility wording after migration.

Focused verification: database migration/reopen and restore cases passed; Vault cleanup, ordering,
locked-Keychain, thrown/no-op/partial deletion, empty-item, completion-marker, and shared-reader cases
passed; Zrok runtime, config/admin contract, dashboard wording, TypeScript, lint, and diff checks passed.

### FP-009A — Transferred to the paused production release plan

**Priority:** Release-owned; not an open feature-backlog blocker

**Historical finding:** At the August audit, the remote default branch had an older publishing
workflow while safer local controls were uncommitted. The current local and locally tracked
`gator/master` workflow files use manual `workflow_dispatch`, not an ordinary `master` push trigger;
this is local-ref evidence, not a live GitHub-settings audit. Manual publication remains a real
release action and is not approved by this note.

This work remains owned by `REL-01`, `REL-02`, and `CI-03` in
[`RELEASE_PLAN_2026-09-12.md`](RELEASE_PLAN_2026-09-12.md), together with their retained
packaging/provenance dependencies. The owner explicitly paused them and excluded them from remediation
and FP completion. Do not create a competing implementation or mistake this transfer for a passed
release gate.

### FP-009B — Import and verify RELEASE-04's headless-artifact decision

**Priority:** Immediate control / Validation

**Historical finding:** `.github/workflows/bbd-daemon.yml` was disabled because the experimental Node
SEA artifact was incomplete on the reviewed host. Active remediation item RELEASE-04 owned the
decision to repair or retire the headless daemon artifact; RELEASE-05 owns related release provenance.
This backlog must not defer or duplicate that product decision.

**Imported retirement closure (2026-08-30):** RELEASE-04 retired the unsupported standalone Node SEA
artifact rather than promoting it. The incomplete build command and direct `postject` ownership are
gone, `.github/workflows/bbd-daemon.yml` is absent, and current README/operator documentation says
the daemon is shipped only as an internal Electron application resource. The ordinary locked bbd
bundle remains supported for that internal use. A focused structural guard now requires the retired
workflow and every `postject`/SEA/headless package command to stay absent independently of the
Electron production-release graph; it passes 3/3.

Before the plan is declared complete:

- [x] Import RELEASE-04's explicit repair-or-retire decision and evidence here.
- [x] The repair branch is not applicable because the artifact was explicitly retired; no standalone
      format, runtime, signing/notarization, update, installation, lifecycle, or provenance claim remains.
- [x] If retired, ensure release documentation and commands do not advertise a distributable headless
      artifact while preserving any explicitly supported development bundle.
- [x] Record the result independently of the Electron production-release result.

After the plan, reopen this item only if the imported RELEASE-04 evidence is missing, contradicted by
the frozen candidate, or invalidated by a later product decision.

## D. API and client compatibility changes

### FP-010 — Closed: inventory and migrate the removed generic admin dispatcher

**Priority:** Closed compatibility

**Finding:** `POST /api/v1/admin/command` and its generic IPC/preload bridge were removed and are pinned
to HTTP 404 (`packages/bbd/test/backendSmoke.test.ts:491-499`). Most dashboard commands moved to typed
routes, but an external integration using one of the former command strings must migrate explicitly.

**Closure (2026-09-17):** The authoritative
[`docs/ADMIN_COMMAND_MIGRATION.md`](docs/ADMIN_COMMAND_MIGRATION.md) matrix records all 65 implemented
dispatcher commands, all eight additional dashboard strings that historically returned false-success
`[]`, every current typed replacement and authorization change, explicit retirements, and the exact
follow-up owner for deliberately unresolved behavior. A focused structural test pins both inventories
and rejects a documented typed route that is absent from the current admin contract; it passes 2/2.

The historical Electron dashboard referenced 51 of the 65 implemented commands. Current Electron uses
typed routes and its closed shell/admin bridge. The supported Gator RN baseline still contained ten
active typed-route fallbacks plus dormant `get-logs` and `get-zrok-status` wrappers. The approved
cleanup removes that generic transport and both dormant wrappers, makes a typed-route 404 final, and
updates the typed-only call sites, comments, tests, and push-diagnostic documentation. Its focused
endpoint suite passes 43/43, both focused component suites pass 50/50, targeted lint and formatting
pass, the full RN TypeScript check passes, and no active app source retains the dispatcher.

Revision-pinned searches found no generic-dispatcher consumer in the audited Flutter app, web client,
helper, or upstream docs, nor in current scripts, automations, or supported plugins. The old RN release
and historical operator examples are classified in the matrix. FP-004 and FP-011 now record explicit
retirements; FP-012 and FP-024 own the remaining distinct product decisions. None authorizes restoring
the catch-all endpoint while its decision remains open.

#### Historical restart-command slice (completed 2026-09-16)

Each result below is limited to the exact immutable revision shown. It does not turn an absence at one
revision into a timeless claim about another branch or release.

| Consumer and exact revision                                                                                                           | Evidence at that revision                                                                                                                                                                                                                                                                                                                                                                                                                          | FP-004 disposition                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Supported local Gator RN baseline `munkledata/bluebubbles-rn@b034de71d4faffc81038d2318b45d405bc6938a7` (`package.json` 0.1.51)        | `app/(app)/server-management.tsx` did not render remote restart controls and `test/components/routes/serverManagementScreen.test.tsx` pinned their absence. Dormant `restartImessage`, `softRestart`, and `hardRestart` wrappers remained in `src/core/api/endpoints/server.ts`; the approved working-tree cleanup removes them and `test/api/serverEndpoints.test.ts` now asserts that none is exported. The earlier FP-004-focused endpoint suite passed 54/54; the current FP-010 suite passes 43/43 after obsolete fallback cases were removed. | This is the only supported client. Its restart UI stays absent and restart remains local to the Mac.                                |
| Old RN release `munkledata/bluebubbles-rn@7942ed5bfbdce28ecadfefc54e7bd7cdde2e57d8` (`release/android-0.1.42`, `package.json` 0.1.42) | `app/(app)/server-management.tsx:403-441` rendered Restart iMessage, Restart Services, and Restart Server. `src/core/api/endpoints/server.ts:62-72` sent `restart-imessage`, `soft-restart`, and `hard-restart` through `POST /api/v1/admin/command`; the endpoint and UI tests pinned all three.                                                                                                                                                  | Positive historical consumer; this release is explicitly unsupported and receives no compatibility shim.                            |
| Old upstream Flutter source `BlueBubblesApp/bluebubbles-app@e4148c529ef0b0a06f251131dbdb3efa2fb5c66c` (`pubspec.yaml` 2.1.0+89)       | `connection_panel_helpers.dart:671-812` exposed Restart iMessage through typed `POST /mac/imessage/restart`, Restart Private API & Services through typed `GET /server/restart/soft`, and Restart BlueBubbles Server through Firebase/Firestore `nextRestart`. `server_api.dart:89-97` also retained an unused typed hard-restart wrapper.                                                                                                         | Positive historical consumer through separate legacy mechanisms; the app and all of those remote paths are explicitly unsupported.  |
| Web source `munkledata/frontend_web@13d636f30d069757474bf619f512bc2340f01062` (also `upstream/main`)                                  | Exact-revision searches found no UI or request consumer for the three command names, the legacy typed restart paths, or Firebase `nextRestart`.                                                                                                                                                                                                                                                                                                    | No restart consumer at the audited pin.                                                                                             |
| Upstream docs `BlueBubblesApp/bluebubbles-docs@4bcb6e318412d150dca0fd35558a05b841c63503` (`origin/master`)                            | No generic-command or typed-route client example was present. `server/troubleshooting-guides/restarting-your-server-without-a-direct-connection.md` did document manually changing Firebase/Firestore `nextRestart`.                                                                                                                                                                                                                               | The guide describes the old unsupported product and is not Gator migration authority; Gator does not retain that Firebase listener. |
| Local helper snapshot `BlueBubblesApp/bluebubbles-helper@1a984bd119dee9023e2c7ba1d6d6c56df27d2bc8` (`h1-transport-framing`)           | Exact-revision searches found no generic-command, typed-route, or Firebase restart client. This commit is not on a same-named upstream branch.                                                                                                                                                                                                                                                                                                     | No consumer claim beyond this local snapshot; FP-006 separately owns helper provenance and availability.                            |

This revision-pinned restart slice remains the detailed FP-004 evidence. The full matrix linked above
is the authority for every other command, consumer category, typed migration, retirement, and
follow-up boundary.

After the plan:

- [x] Inventory the mobile app, web app, scripts, automations, plugins, and documented examples.
- [x] Map every former command and observed false-success string to a typed replacement, an explicit
      retirement, or its already-separate product-decision owner (FP-004, FP-011, FP-012, or FP-024).
- [x] Add a client/server compatibility table and focused structural coverage.
- [x] Publish migration documentation for external consumers and remove the supported client's generic
      fallback.
- [x] Complete the revision-pinned restart slice, map it to FP-004's explicit retirement, and publish
      restart-specific migration guidance in `packages/bbd/README.md`.
- [x] Keep the arbitrary generic dispatcher retired unless a separately reviewed compatibility shim is
      truly necessary.

### FP-011 — Closed: remote server-log access is retired

**Priority:** Closed compatibility / Product decision

**Closure decision (2026-09-18):** Remote live server logs, retrieval of retained server logs, and server-log
export are permanently unsupported. Current Gator RN is the only supported mobile client. It has no
server-log viewer or export UI, and FP-010 removed its dormant `get-logs` wrapper. The old RN viewer and
old Flutter `GET /server/logs` sharing flow are unsupported and receive no compatibility route.

The supported Mac desktop keeps live logs on the closed daemon-parent/Electron-preload bridge. Retained
file generations are opened locally through Finder, and **Clear Logs** remains a local-admin operation.
The remote browser dashboard now presents that desktop-only boundary instead of an empty log table, and
the shared UI client never subscribes `new-log` over Socket.IO when the preload bridge is absent. The
phone's **Settings → App Logs** remains a separate bounded client-diagnostics feature; it does not read
Mac server logs.

After the plan:

- [x] Read the FP-010 consumer matrix to determine whether supported clients expose log viewing or
      diagnostic export; add evidence to that matrix rather than creating a separate inventory.
- [x] Decide whether remote diagnostics are unsupported or need a bounded, redacted export design.
- [x] Do not restore unrestricted Socket.IO log broadcasting.
- [x] Update client UI and troubleshooting documentation.

### FP-012 — Review local-admin-only webhook management

**Priority:** Product decision / Compatibility

**Finding:** Webhook list/create/update/delete operations are now local-admin-only and responses omit
secrets. Password-only remote management no longer works.

**Closure decision (2026-09-18):** Webhook administration is intentionally desktop-only. The current
Electron dashboard is the sole supported management consumer. Supported Gator mobile, web, scripts,
and plugins have no remote CRUD consumer; historical Flutter and upstream UnifiedPush guidance only
directed users to configure a webhook in the server dashboard. The closed Electron bridge, primary
loopback listener, and per-boot local token remain required. Secrets are one-way input and responses
expose only `secretConfigured`; no remote compatibility route is restored.

After the plan:

- [x] Read the FP-010 consumer matrix for supported clients and integrations that manage webhooks
      remotely; add missing evidence to that matrix rather than creating a separate inventory.
- [x] Decide whether webhook administration is intentionally desktop-only.
- [x] If remote management is required, design narrow authorization and one-way secret handling. Not
      applicable: no supported remote management consumer exists, so the local boundary is retained.
- [x] Add client compatibility and authorization tests. The remote UI/bootstrap tests prove there is
      no retry or management surface without Electron; existing focused HTTP tests prove all four
      shared-password operations return 403 while local CRUD succeeds without returning secrets.

### FP-013 — Closed: retain the public-HTTPS-only webhook policy

**Priority:** Closed compatibility / Security decision

**Finding:** New webhook destinations must be public HTTPS URLs. Localhost, `.local`, RFC1918/private
addresses, credential-bearing URLs, mixed public/private DNS answers, redirects, and plain HTTP are
rejected. Dispatch also refuses unsafe legacy targets.

Evidence: `packages/admin-contract/src/contracts.ts:1640-1644` and outbound-request policy/tests.

This closes an SSRF risk but removes self-hosted LAN webhook use cases.

**Closure decision (2026-09-18):** Gator intentionally supports only public HTTPS webhook
destinations and provides no LAN/private/plain-HTTP opt-in. No supported mobile, web, script,
automation, or plugin consumer requires a LAN target; Gator RN explicitly excludes the historical
UnifiedPush provider. Historical Flutter can use a public HTTPS distributor. The only explicit
localhost workflow is an unsupported original BlueBubbles guide. Public self-hosting remains
available through a publicly resolvable hostname and valid HTTPS endpoint.

Registration and edits reject insecure targets. Delivery re-resolves every attempt, rejects the
entire answer set if any address is non-public, pins the validated set into the Node HTTP(S)
connection, verifies the connected peer, and never follows redirects. Unsafe legacy rows remain
visible only so the operator can edit or delete them and are never dispatched. Rows that visibly
fail the registration-time URL guard are labeled as blocked; DNS and peer checks remain authoritative
at delivery time.

After the plan:

- [x] Decide whether LAN webhooks are an explicitly supported product requirement. They are not.
- [x] If required, design an opt-in policy with clear trust boundaries rather than weakening the public
      endpoint default. Not applicable because no supported requirement exists.
- [x] Test DNS rebinding, redirects, IPv4/IPv6 private ranges, and upgrade behavior.
- [x] Communicate rejected legacy destinations to the operator.

### FP-014 — Closed: keep Contacts permission prompting local to the Mac

**Priority:** Closed compatibility / Privacy decision

**Finding:** Reading contacts and permission status remains password-authenticated, but prompting macOS
for Contacts permission is now local-admin-only.

**Closure decision (2026-09-18):** Physical/local initiation is required by design so a remote
password holder cannot make a native privacy prompt appear on the server Mac. The packaged desktop
Contacts page is the only supported initiator. Current Gator RN does not call either server permission
route; its setup permission is the separate, optional phone-address-book permission. Remote browser
clients can refresh Mac status and receive desktop instructions but cannot expose or retry the local
prompt operation. First-run and operator guidance now identify the exact desktop flow and the manual
System Settings recovery for an already denied grant.

After the plan:

- [x] Confirm how supported clients initiate first-time Contacts setup.
- [x] Ensure the client gives actionable instructions when a remote prompt is refused.
- [x] Decide and document whether physical/local confirmation is required by design.

### FP-015 — Closed: legacy authentication transport migration

**Priority:** Closed compatibility / Security

**Finding:** HTTP and Socket.IO query credentials (`?password`, `?guid`, `?token`), Socket.IO
`auth.guid`, and shared-password reuse through `auth.token` were permanently removed on
**2026-09-13**. Scoped device bearers continue to use Socket.IO `auth.token`.

Evidence: `packages/bbd/src/api/authCompatibility.ts:1-2`, the HTTP/Socket adapters, and SEC-03.

**Closure decision (2026-09-18):** Current Gator RN is the only supported client. Its reviewed pin
`546750a0844adc48733436f26d81ebea63f0319c` (package `0.1.51`) uses HTTP Bearer,
Socket.IO `auth.password` for the shared password, and `auth.token` only for scoped device
credentials. The approved cleanup also removes its dormant, test-only `useHeaderAuth` and
`legacyQueryAuth` switches, so current client code cannot generate `?guid=` HTTP/native-resource
URLs or Socket.IO query credentials.

Both secure transports first appear together at source commit
`fa2fa80bc3dbfa116f70e706c007b99161b014e5` (package `0.1.0`). This repository has no git tags, so
that is a source-history floor rather than proof that a `0.1.0` artifact shipped. The earliest
explicit release-labelled commit retaining both paths is
`79879cba20d1e74526e85308dc18d45272bcb233` (`0.1.7`), and the earliest explicitly recorded Play
internal release is `9e26d1b958ede69081ab5e7ba3d5ec8ac87a54d4` (`0.1.30`). These are capability-history facts, not
promises to support those old versions. The former `0.1.42` release source also uses the secure
defaults. A later descendant at `dc32380c6cb17d85e7ab08c4d5b9118660f763c8` (still package
`0.1.42`) supplied the successful physical staging evidence recorded in SEC-03. Current pin
`546750a0844adc48733436f26d81ebea63f0319c` is source- and focused-test-verified rather than claimed
as that exact staged artifact. There is no separate previous version inside the current
owner-approved support boundary.

After the plan:

- [x] Verify the current supported pin's transport source and focused tests, and review the
      package-`0.1.42` staging build at `dc32380c6cb17d85e7ab08c4d5b9118660f763c8` plus its physical
      evidence; a previous currently supported version is not applicable under the owner-approved
      single-client boundary.
- [x] Identify the source and release-history floors using Bearer auth and Socket `auth.password`,
      without turning historical versions into support promises.
- [x] Define a migration window, warning, release note, and final removal date.
- [x] Remove the operator escape hatch without changing stronger-credential precedence.

### FP-016 — Closed: supported attachment uploads are multipart-only

**Priority:** Closed compatibility / Focused validation

**Finding:** The general JSON body limit is 1 MiB. The former 100 MiB JSON attachment exception was
removed; large attachments must use multipart upload. Small legacy JSON attachments remain.

**Closure decision (2026-09-18, before POST-01):** Current Gator RN is the only supported client. Its
single production uploader rejected iMessage attachment attempts before file or network work at that
checkpoint, sent supported RCS files to `/api/v1/message/attachment/upload`, and selected Expo's
native `MULTIPART` transport. Single-file, attachment-plus-text, multi-file, foreground retry, and
background retry paths converged on that uploader; the app had no production caller for the legacy
JSON attachment route. The dashboard is not a large-file client: its legacy scheduled attachment
form rejects raw files above 768 KiB before encoding or submission.

Focused client cases at that checkpoint pinned 1 MiB minus one byte, exactly 1 MiB, and 1 MiB plus
one byte. RCS used the same multipart route at all three sizes. iMessage failed before native file or
network work because its attachment transport was then unavailable under FP-006. The matching server
route accepted and relayed all three multipart sizes. Positive iMessage attachment testing was not
applicable to that **historical FP-016 closure**, rather than missing.

**POST-01 current exception (2026-09-19):** A separately gated multipart path now accepts one
caption-free JPEG/PNG image or PDF of at most 10 MiB for an existing one-to-one iMessage chat; PDF
requires its own live capability in addition to the base attachment gate. One small PNG and one
1,667-byte PDF passed local packaged-Mac and physical Samsung development-client send checks. At
21:14 local time the PDF was displayed as Delivered on the phone; Mac Messages row 76256 recorded
`error=0`, `is_sent=1`, `is_delivered=1`, and `is_finished=1`, with linked PDF attachment row 5571
(`application/pdf`, 1,667 bytes). Other file types, captions, and the legacy JSON route are not
thereby supported. This does not reopen the multipart-only FP-016 decision or claim Play-installed
release acceptance.

**POST-01 caption supersession (2026-09-20):** The preceding 2026-09-19 exception remains the
attachment-only history. The newer separately gated caption capability now allows one bounded,
nonblank plain-text caption with the same narrow JPEG/PNG or PDF upload. A single 1,667-byte PDF
with a caption passed local packaged-Mac and Samsung development-client delivery; Mac Messages
recorded exactly one sent/delivered iMessage (ROWID 76267) and one linked `application/pdf` attachment.
The legacy JSON route, other file types, audio, replies, groups, and Play-installed release remain
outside this acceptance.

Literal old-Flutter/old-server upgrade testing is also not applicable under the owner's single-client
support decision. Persisted current-Gator attachment retries still use the same multipart uploader,
while an external outdated JSON caller receives the existing fixed 413 migration error. This closes
the upgrade condition without restoring the removed 100 MiB JSON-parser exception or promising old
client compatibility.

Evidence: `packages/bbd/src/backend.ts:48-51`,
`packages/bbd/src/api/composeApiRoutes.ts:22-24,56-61`,
`packages/bbd/test/attachmentUploadRoutes.test.ts:2933-2966`,
`packages/bbd/test/frameworkErrors.test.ts:304-334`, `packages/bbd/README.md:217-226`, current Gator
RN `src/services/send/attachmentUpload.ts:71-108,190-218`,
`src/services/send/index.ts:221-224,263-272,316-324,360-373`,
`src/services/background/backgroundSync.ts:48-52`, and
`test/services/attachmentUploadTransport.test.ts:69-139`.

After the plan:

- [x] Confirm every supported client uses multipart for files above 1 MiB.
- [x] Test supported RCS multipart at 1 MiB minus one, exactly 1 MiB, and 1 MiB plus one byte in the
      client transport and server route.
- [x] Verify the then-retired iMessage path failed before file/network work at the same boundary
      sizes. POST-01 later admitted and live-checked only the narrow JPEG/PNG or PDF multipart exception.
- [x] Resolve upgrade behavior: current queued retries remain multipart, old clients are unsupported,
      and outdated JSON callers receive the stable migration error.
- [x] Return a stable error that points outdated clients toward an upgrade.
- [x] Document the multipart migration for external API consumers.

### FP-017 — Closed for remediation: current clients produce no group-icon uploads

**Priority:** Closed compatibility / Product decision

**Finding:** Group icons now accept only JPEG and 8-bit, non-interlaced, non-animated PNG, up to 20 MiB,
8,192 pixels per axis, and 16 million pixels. GIF, APNG, SVG, HEIC, high-bit-depth PNG, and interlaced
PNG are rejected.

Evidence: `packages/bbd/src/api/groupIconImageValidator.ts:4-11,48-99`.

**Closure decision (2026-09-18):** Current Gator RN is the only supported mobile client, and FP-006
removed its helper-only group-photo service and controls. Group details are now deliberately
read-only even when an old server advertises Private API, and group avatars are participant
collages rather than server-supplied custom photos. The dashboard and its Electron host contain no
chat or group-icon composer; their `group-icon-*` strings are webhook event labels only. There is
therefore no supported Apple, mobile, or web producer of a group-icon file in this release.

**Owner requirement (2026-09-18):** Uploading a real group photo remains wanted functionality. Its
safe server mutation and current-Gator picker/upload flow are queued under
[`POST-01`](POST_REMEDIATION_PLAN_2026-09-18.md)
and are deferred only so the two remaining remediation items can be completed first.

No server-side HEIC or other image conversion will be added. The admitted Messages helper exposes no
group-icon command, RCS group-icon mutation is explicitly unsupported, and the retained compatibility
route cannot apply an icon. Adding another decoder/converter would enlarge the image-processing and
packaging attack surface without enabling a supported capability. Conversion must be reconsidered
only if a future, separately reviewed helper feature defines supported producers and their real output
formats.

The retained route still validates untrusted bytes before its unavailable helper dispatch. Its
defense-in-depth tests cover valid JPEG/PNG, misleading filename and MIME claims, SVG, GIF, HEIC,
APNG, interlaced/high-bit-depth PNG, spoofed data, corrupt/polyglot/truncated JPEG and PNG, excessive
dimensions, and byte limits. The two affected format tests passed after the HEIC, APNG, and truncated
fixtures were added. A positive packaged-app format matrix is not applicable: no packaged transport
can complete the mutation and no supported UI invokes it. A future restored feature would require
fresh packaged tests rather than treating the fake-helper success seam as product evidence.

Evidence: current Gator RN `app/(app)/chat-settings/[guid].tsx:269-278,691-704`,
`test/components/routes/chatSettingsScreen.test.tsx:751-763`, and
`src/ui/primitives/GroupAvatar.tsx:15-46`; dashboard `packages/ui/src/app/linkManifest.mjs:1-17` and
`packages/ui/src/app/constants.ts:40-50`; server `packages/bbd/src/api/groupIconRoutes.ts:188-197`,
`packages/bbd/src/api/manualOpenApi.ts:422-453`, `packages/bbd/README.md:156-170`, and
`packages/bbd/test/groupIconRoutes.test.ts:696-855,1345-1370`.

After the plan:

- [x] Confirm every supported Apple/mobile/web surface produces no group-icon upload because the
      helper-only mutation and its controls are retired.
- [x] Decide that server-side conversion is not required for this release; reassess only with a future
      separately reviewed helper feature and real producer evidence.
- [x] Cover valid, invalid, animated, truncated, oversized, and mislabeled inputs at the retained
      validation boundary; classify positive packaged-app mutation testing as not applicable while
      the package has neither a supported producer nor a working dispatch transport.
- [x] Present a clear client-facing unsupported-format error.

### FP-018 — Review safe-summary changes to the Devices API

**Priority:** Compatibility

**Finding:** `GET /api/v1/devices` now returns safe summaries instead of push tokens and subscription
key material. This is appropriate secret removal, but it changes the response contract for integrations.

After the plan:

- [x] Inventory non-dashboard consumers of the Devices response.
- [x] Version or document the response change.
- [x] Confirm all supported client actions still have a non-secret identifier and required status data.

Closed 2026-09-18. The only supported production consumer of `GET /api/v1/devices` is the current
typed dashboard. It uses the non-secret `id` for per-row removal and displays `name`, `provider`,
`createdAt`, and optional `lastActiveAt`; no supported action needs a delivery target or key. Current
Gator RN registers through `POST /api/v1/devices` but never lists devices. Audits of the available RN
history, Flutter client, web client, helper, scripts, and plugins found no other production list
consumer. Unknown external integrations are covered by the explicit five-field response and
migration rule in `docs/ADMIN_COMMAND_MIGRATION.md`.

The existing v1 path changed at `4ea7296e60c1f24fe7703f62dea47731cc2f2409`; its parent returned raw
store rows. Both source revisions report version `2.0.15`, so the source commit is the honest
compatibility boundary. No legacy mode is retained because it would re-expose FCM tokens, Web Push
subscription material, and push-encryption metadata. The strict schema and safe projection are in
`packages/admin-contract/src/contracts.ts` and `packages/bbd/src/notifications/types.ts`; focused
contract/API tests prove the current response and generated OpenAPI omit those secrets.

### FP-019 — Review strict configuration keys and quarantined unknown fields

**Priority:** Compatibility

**Finding:** New unknown configuration fields are rejected. Unknown persisted fields are moved into
inert recovery quarantine rather than remaining active extension settings.

Retired fields include four Zrok reserve/name spellings plus legacy `computerId`/`computer_id` and
`detectedImessage`/`detected_imessage` identity fields. Identity moved to `/api/v1/system/identity`.

After the plan:

- [x] Inventory plugins, scripts, and clients that store custom or retired keys through `/config`.
- [x] Provide migrations for supported keys and a documented extension mechanism if one is required.
- [x] Confirm quarantined data is recoverable and never silently reactivated.
- [x] Test prior-release configuration upgrades.

Closed 2026-09-18. The typed local dashboard is the only supported production config writer. Gator
RN, the audited Flutter and web clients, helper, scripts, utility repositories, and current plugin
surface do not write custom or retired global config keys. The historical dashboard wrote the Zrok
reserve/name/token snake-case keys, while the historical daemon—not a mobile client—wrote the two
runtime-identity values. Experimental plugin branches used a separate namespaced property store and
did not require arbitrary global config leaves.

The supported migrations are explicit:

- `computerId`/`computer_id` and `detectedImessage`/`detected_imessage` are removed from persisted
  config; authenticated `GET /api/v1/system/identity` is their live replacement.
- the four Zrok reserve/name spellings are removed. Safe public intent remains eligible; true,
  malformed, or named-reservation state first disables Zrok locally. Migration never mutates a
  remote reservation.
- `zrokToken`/`zrok_token` are retired because the supported externally enrolled Zrok v2 profile
  needs no daemon-held token. Upgrade cleanup covers active config, encrypted envelopes, recovery
  quarantine, and Gator-owned Keychain entries, retries interrupted work, and deliberately leaves
  the older shared BlueBubbles Keychain namespace untouched.

No generic extension mechanism is required. A future supported setting must add a reviewed typed
key or purpose-built route; a future plugin system must use dedicated namespaced storage. Reopening
arbitrary `/config` fields would let unreviewed data regain runtime authority. Focused direct-write,
persisted-upgrade, atomic rollback/retry, quarantine, Vault/Keychain, and Zrok-composition tests cover
the prior-release migration boundary.

### FP-020 — Review public health-response compatibility

**Priority:** Compatibility

**Finding:** `/api/v1/health` now returns exactly `{ "ok": true }`. It no longer exposes `degraded` or
`uptimeMs`; authenticated admin status retains version and uptime.

Evidence: `packages/bbd/test/backendSmoke.test.ts:515-520`.

After the plan:

- [x] Inventory monitoring, launchd, container, and user scripts that read the removed fields.
- [x] Document liveness versus authenticated diagnostics.
- [x] Version or provide a safe authenticated readiness endpoint if operators need degraded-state
      monitoring.

Closed 2026-09-18. The bounded inventory covered the server repository, tracked launchd, workflow,
script, and container surfaces, the supported Gator RN client, available sibling repositories, and
this Mac's Gator launch agents and user scripts. No production consumer reads `degraded` or
`uptimeMs` from the public response. Launchd uses process `KeepAlive`, the retired watchdog is a
non-executable quarantine marker, the documented watchdog example probes `/api/v1/ping`, and no
tracked container health check parses this route.

`GET /api/v1/health` therefore remains exact liveness-only `{ "ok": true }`. The dashboard obtains
service readiness from local-admin `GET /api/v1/admin/health`; Gator RN obtains uptime through the
authenticated admin-status operation and never calls the public health route. Unknown external
scripts outside the audited surfaces must migrate to the exact liveness response. Reintroducing
unauthenticated uptime or degradation details is not a compatibility option.

### FP-021 — Review forced-download attachment behavior

**Priority:** Compatibility / Validation

**Finding:** Active, unknown, or signature-mismatched MIME types are forced to sanitized downloads with
`nosniff`, sandboxing, and no-store behavior. Supported passive media can still render inline.

This is sound browser hardening, but clients that expected inline HTML, SVG, or other active content no
longer receive the same behavior.

After the plan:

- [x] Confirm supported clients handle forced-download responses.
- [x] Document supported inline formats.
- [x] Retain signature checking and active-content protections; active content must not be restored to
      inline rendering as a compatibility shortcut.

Closed 2026-09-18. Current Gator RN downloads attachments through its bounded native Android
downloader, which accepts a complete HTTP 200 body and does not branch on `Content-Type` or
`Content-Disposition`. Active, unknown, and signature-mismatched content therefore still transfers
to an app-owned local file when the server forces `application/octet-stream` plus `attachment`.
Generic files use the document/file chip and explicit open/share flow; Android infers an appropriate
viewer from the safe local filename when the response type is generic. Claimed images also undergo
bounded native decode/pixel validation before commit.

The current dashboard has no attachment-byte viewer or download-route consumer. Focused server cases
for iMessage and RCS active/unknown types, signature mismatch, and non-image transformation passed
5/5; focused RN file-chip and local-open behavior passed 38/38. This source/native-path evidence is
the supported-client confirmation; restoring inline active content is neither required nor allowed.

### FP-022 — Review explicit unsupported RCS-action errors

**Priority:** Compatibility

**Finding:** Unsupported RCS mutations now return `unsupported_rcs_action` instead of falling through to
iMessage or appearing successful. Supported send/new-chat/attachment/contact/reaction/start-typing and
mark-read behavior remains.

After the plan:

- [x] Confirm every supported client handles the explicit error.
- [x] Ensure no advertised UI action is wired to an unsupported RCS operation.
- [x] Keep the fail-closed behavior; update client capability negotiation or presentation instead.

Closed 2026-09-18. The server's complete unsupported RCS mutation inventory is stop-typing,
mark-unread, edit, unsend, rename, participant update, leave, set/remove group icon, and remote
chat/message deletion. All reject before iMessage/helper dispatch; the registry operations publish
the exact non-retryable `unsupported_rcs_action` contract, and the manual multipart group-icon route
now publishes the same response example in OpenAPI.

Current Gator RN prevents the error rather than offering a control that is known to fail. It emits
only RCS start-typing; unread, conversation deletion, and message deletion are explicitly local;
edit/unsend wrappers reject before HTTP; chat name/theme/photo changes are device-local; group
membership is read-only; and remote rename, membership, leave, and group-icon controls are absent.
Supported RCS send, new-chat, attachment, contact, reaction, start-typing, and mark-read actions remain
gated by live RCS capability, with combined text-plus-media separately capability-gated. No supported
UI action can invoke the permanent error, and stale internal callers fail closed before transport.

## E. UI and statistics product decisions

### FP-023 — Decide whether to restore the 180-day statistics range

**Priority:** Product decision

**Finding:** The former 180-day option is gone. Current choices are All Time, Today, 7, 30, and 365
calendar days (`packages/ui/src/app/components/fields/TimeframeDropdownField.tsx:10-15`).

The separate always-visible Daily Messages card was also removed, although its underlying statistic is
available by selecting Today.

**Semantics audit (2026-09-19):** The pre-remediation “Past 6 Months” option actually used a rolling
180 × 24-hour cutoff and was the dashboard default; its separate Daily Messages card used a rolling
24-hour cutoff. The current default is 30 calendar days, and the current Today selection means the
local calendar day. A restored six-month option should be labeled and implemented with one deliberate
window definition rather than silently equating those different meanings. A permanently visible Today
card would need its own snapshot when another range is selected. The owner has not chosen either UI
behavior yet.

After the plan:

- [x] Decide whether six-month reporting is a supported requirement.
- [x] Decide whether Today should remain user-selected or also be visible as a summary card.
- [x] Verify calendar-day versus historical rolling-window semantics with product expectations.
- [x] Update UI copy and tests for the approved matrix.

**Owner decision and source completion (2026-09-28):** Restore one exact `180-days` wire range,
labeled **Last 180 Calendar Days**, while retaining 30 calendar days as the dashboard default. The
daemon resolves the range from local midnight as the current day plus the prior 179 calendar days;
it is not a rolling 180 × 24-hour window. Today remains available in the same selector and does not
return as a second permanently visible card or independent request.

### FP-024 — Review removed legacy statistics channels

**Priority:** Compatibility / Product decision

**Finding:** Four old generic channels for chat count, handle count, total attachments, and locations no
longer have public replacements. Their lower-level reader methods still exist. The visible dashboard's
message/image/video/top-group/best-friend statistics remain through the typed snapshot route.

**Consumer evidence (2026-09-19):** The authoritative FP-010 matrix now records that unsupported RN
`0.1.42` called all four channels and displayed Chats, iMessage Numbers, Attachments, and Locations.
The supported RN pin displays only Messages, Photos, and Videos from the typed snapshot; the audited
Flutter/web pins and current scripts have no consumer of the four commands. This resolves the
inventory step, not the product decision about restoring those counts.

After the plan:

- [x] Read the FP-010 consumer matrix for clients or scripts that used the four removed channels; add
      missing evidence to that matrix rather than creating a separate inventory.
- [x] Decide whether they belong in the typed statistics contract.
- [x] Restore only explicitly supported metrics with definitions and tests.

**Owner decision and source completion (2026-09-28):** Restore all four as required fields on the
single typed statistics snapshot rather than reviving generic channels. For the selected range,
Chats counts distinct chats owning at least one visible qualifying message; iMessage Numbers counts
distinct `chat_handle_join` participants in those chats; Attachments counts distinct linked
attachment rows; and Locations applies the same distinct linked-row rule to vLocation attachments.
Every field shares the snapshot's inclusive cutoff and Recently Deleted exclusion. The dashboard
renders the four cards from the same request as Messages, Photos, Videos, Top Group, and Best Friend.

Focused Node 24.21 verification passed protocol **2/2**, admin-contract statistics **1/1**, BBD
reader/operation **19/19**, the composed real-host statistics path **1/1**, and dashboard
**4 files / 41/41**. Protocol, admin-contract, BBD, and UI TypeScript checks also passed. This is
source/host verification only; no package, install, helper, phone, or live Messages mutation was
needed or performed.

### FP-025 — Decide whether the Source Code guide link remains removed

**Priority:** Product decision

**Finding:** The Guides page's Source Code card was intentionally removed, and tests require its absence.
The plan states the linked repository is intentionally private and returns an unauthenticated 404.

**Visibility and copy check (2026-09-19):** Authenticated `gh repo view munkledata/gator --json
isPrivate,visibility` returned `true`/`PRIVATE`, while an unauthenticated visit to the former Source
Code URL returned 404. The card correctly stays absent for now. The first-run walkthrough still calls
Gator “open-source,” and `CONTRIBUTING.md` still tells readers to fork this private repository. The
owner must choose public vetted source or private-repo messaging before those claims can be reconciled;
the license alone does not make the private GitHub source link accessible. The focused Guides test
passed 1/1 on 2026-09-19 and confirms the absent card does not emit that access-denied URL.

After the plan:

- [x] Confirm repository visibility and product/open-source messaging.
- [ ] Restore a working link or update licenses, documentation, and UI language consistently.
- [x] Do not publish a dead or access-denied guide link; the current Guides UI omits it.

## F. Historical product context visible in the stale branch

These decisions predate the August remediation but can appear mixed into the stale GitHub comparison.
The active plan already owner-excludes UnifiedPush and managed cloudflared unless they are reopened.
These entries are non-blocking historical context, not August-remediation exit criteria.
The former numeric IDs FP-026 through FP-028 were converted to FP-H identifiers after skeptical review;
audit IDs are not reused.

### FP-H01 — UnifiedPush replacement

- UnifiedPush was removed and replaced by FCM.
- [ ] Confirm all supported notification deployments and privacy expectations are covered by FCM and
      Web Push.
- [ ] Decide whether UnifiedPush remains intentionally unsupported.

### FP-H02 — Managed Cloudflare tunnel removal

- The managed Cloudflare tunnel option was removed; Cloudflare DDNS remains.
- [ ] Confirm whether users need a managed tunnel option or whether LAN/DDNS/Zrok is the final matrix.
- [ ] Align onboarding and migration documentation.

### FP-H03 — Theme, OLED, and update UI removals

- Light theme, OLED toggle, and update UI were removed; dark mode was forced and auto-update remains
  deferred.
- [ ] Confirm each decision explicitly.
- [ ] Verify accessibility/contrast and document how users receive updates without in-app update UI.

Alerts were moved from the top bar to a sidebar page; that was a relocation, not a feature removal.

## G. Test instability and missing real-world evidence

### FP-029 — Investigate the group-icon timeout flake

**Priority:** Validation

**Finding:** The first aggregate BBD run failed:

```text
SET group icon: a stalled body times out, cleans up, and releases its slot
AssertionError: the timeout path releases its upload slot before replying
503 !== 200
```

The exact test then passed 1/1, and an unchanged full BBD rerun passed all 2,912 unit tests plus four
Keychain tests. This looks timing-sensitive, not a deterministic current failure.

**Diagnosis and partial check (2026-09-19):** The route awaits staging cleanup and upload-slot release
before sending the timeout response. The old test then started a second upload under the same 100 ms
deadline; its own timeout could report 503 even when the first slot was free. The test now probes the
shared slot directly after the response. Its focused case passed 1/1, and loaded group-icon plus
attachment suites passed 118/118 with concurrency 4. A normal full BBD run was not green: unrelated
active-work assertions included Auto Start (`1 !== 0`) and a stale iMessage new-chat test
(`400 !== 200`). The latter now supplies the required retry key and checks the correct fail-closed
response without RCS dispatch; its focused case passed 1/1. Other full-suite failures and concurrent
edits remain. A focused backend smoke rerun also confirmed that the Auto Start baseline and V3 push
payload assertions had drifted; those assertions were corrected, but the same test now reaches a
separate API-document count mismatch (`121 !== 120`). This is not frozen-candidate acceptance, so the
checklist remains open rather than chasing active-tree counts one by one.

After the plan:

- [ ] Repeat the full suite under normal and loaded conditions on the frozen candidate.
- [x] Determine whether the upload slot is released before the response or whether the test relies on
      a fragile timing assumption.
- [x] Record the diagnosis; do not simply increase delays without proving ownership behavior.

### FP-030 — Prevent source edits during verification

**Priority:** Validation

**Finding:** During the first UI run, a guide source/component changed after the test process started.
The process rendered old text while the filesystem contained new text. The focused test and a later
full UI run passed 1,256/1,256.

After the plan:

- [ ] Stop all concurrent agents/editors before verification.
- [ ] Record `git status` and the candidate SHA before and after every merge-candidate run.
- [ ] Treat any source change during a test as an invalid run, even if the final result is green.

### FP-031 — Test the supported client/server matrix

**Priority:** Blocker / Validation

**Finding:** Unit and structural tests prove intended remediation behavior, but several tests explicitly
assert that retired controls are absent. Passing them does not prove feature parity.

**Current client constraint (updated 2026-09-25):** The Samsung's production Gator install is Play-signed
0.1.56/code 77, while the React Native checkout is configured as 0.1.51/code 1 with a different
debug signature and contains the newer POST-01 controls. The separate development client on that
same phone has now passed narrow availability, new-chat, existing-chat JPEG/PNG/PDF upload with an
optional caption, classic reaction add/remove, one-time scheduled PNG send/open, account status,
vetted alias change/restoration, M4A voice delivery/playback, local typing dispatch, read/unread
state, generated contact-card delivery/render/open, and exact-part-zero reply checks. The reply used
one Send tap with no retry and rendered the quoted original plus `Delivered`. None of these checks
proves the Play-installed release.
Replacing the Play install with that debug APK would not
preserve its data, and the project has no OTA update channel. The full frozen current-client matrix
still needs a locally built newer bundle delivered through Play Internal Testing after the owner
resumes the separate release plan.
The checkout labels are server/dashboard 2.0.15 at local `master`
`ff5ecdf418c05b8593cf5c8a3e66c1dbcfea43fb` and Android 0.1.51/Expo 57 at RN
`0abc0dd` (both trees dirty, so neither is a tested frozen pair). The local package ran on macOS
27.0 build 26A428; the base application floor is macOS 15 and the admitted Messages helper floor is
macOS 26 with its separate host exception. These facts are partial inventory, not the finished OS
matrix. “Web client” below means the packaged server's desktop/browser dashboard, not an Expo web
release of the Android-only client.

The checked FP-006 result from the original remediation was historical: that package intentionally
started no helper. POST-01 now admits one exact Messages helper for separately gated availability,
account status, vetted alias change, one-to-one plain new-chat, existing-chat JPEG/PNG/PDF and M4A
upload, optional captions, classic part-zero reactions, exact-part-zero plain-text replies, one-time
bounded scheduled attachments, generated contact cards, typing, read/unread state, recent edit/unsend,
allowlisted effects, bounded formatted text and mentions, exact-chat whole-message deletion, and
exact-group controls, while broad `private_api` and FaceTime remain off. The reply's one-send phone
acceptance passed on 2026-09-25; newer mutation slices remain pending live acceptance. The
current matrix must verify this new boundary rather than reuse the old no-helper assertion.
Focused development-client proof for those slices does not close all of FP-031.

After the plan, test at least:

- [ ] record the exact supported mobile/web client versions and exact supported macOS versions before
      running this matrix; labels such as "current" are not sufficient evidence;
- [ ] current supported mobile client with current server;
- [x] Previous-client test not applicable: the owner supports only current Gator RN and promises no
      old Flutter, BlueBubbles Server, or earlier RN compatibility.
- [ ] packaged desktop/browser dashboard with current server;
- [ ] authentication and initial pairing;
- [ ] text, formatted text, attachments, contacts, reactions, replies, edits, unsend, whole-message
      remote deletion, exact-group controls, typing, and read state as supported;
- [ ] locally built Android client with the native bounded-download module linked: open a delivered
      JPEG/PNG/PDF attachment on the phone, including one scheduled attachment. The locally rebuilt
      arm64 development client displayed and opened the already-delivered scheduled PNG on the
      Samsung on 2026-09-20; JPEG and PDF viewing on that rebuilt client remain to be checked, so
      this full matrix item stays open;
- [ ] Server Management restart/recovery actions;
- [ ] logs and diagnostic export;
- [ ] webhook management and dispatch;
- [ ] notifications through every supported provider;
- [ ] Zrok/LAN/DDNS/TLS connection setup;
- [ ] Current POST-01 helper boundary on the supported client/device: broad `private_api: false`,
      stale settings cannot enable broad mutation or FaceTime, and only the reviewed availability,
      account-status, vetted-alias, one-to-one new-chat, existing-chat attachment/voice upload,
      optional-caption, classic-reaction, exact-part-zero reply, one-time scheduled-attachment,
      contact-card, typing, read-state, edit/unsend, effect/mention, formatted-message,
      whole-message remote-delete, and exact-group gates may advertise live support. PDF and captions
      require their additional live flags; untargeted existing-chat plain text still uses AppleScript,
      while each admitted narrow mutation uses only its separate helper gate. The
      former no-helper FP-006 pass remains historical remediation evidence only;
- [ ] RCS pairing, send, media, reactions, cache, and unsupported-action presentation;
- [ ] upgrade from the prior released configuration/database;
- [ ] Message Backup, restore, deletion sync, Find My, iCloud aliases, group icons, avatars, scheduled
      messages, and error reporting.

### FP-032 — Test local packaged-host behavior and recovery

**Priority:** Blocker / Validation

**Historical finding:** A real signed/notarized, installed, upgraded production package was not
validated as part of the August audit. The production signing/notarization and final trusted
install/upgrade/uninstall gate now belong to the paused release plan. This item retains the functional
host behavior that can be checked on a local compatible package without claiming a production release.

**Partial local evidence (2026-09-19):** The latest POST-01 local-compatible package was verified and
installed on macOS 27.0 build 26A428, `MacBookPro18,1` (`arm64`), with the previous application and
stopped state backed up before replacement. The installed 2.0.15 app and its package source have the
same `app.asar` SHA-256 `e552d8d87afd24f93f640f6a78f61556bffd411bbced24b0c8b1ff490523d06d`;
this is a payload hash, not a full notarized artifact hash. `/api/v1/health` returned `{"ok":true}`,
and both helper services were healthy. The separate POST-01 record has the rollback path and SQLite
checks. This proves local launch only; it does not close the lifecycle, permission, recovery, or
production release checks below.
The backed-up prior app was also version 2.0.15 (build 2.0.15), but had a different `app.asar` SHA-256
`4303b9f49664548da8f860ac7d296b714b24fcae62ca8b22ea93ede5259f3b38`. After the initial
launch/health smoke check but before the remaining lifecycle tests, a sorted relative-path/file-SHA-256
manifest of the 420 MiB candidate app tree produced
SHA-256 `ea80a01bf3d1f036e6a74f72ea05503757a92de0f59c6402369a2facf4b6ef87`, matching the
installed app tree. This identifies the local candidate's file contents; it is not a hash of a
distributable signed archive and does not itself prove a versioned upgrade.
`codesign --verify --deep --strict` passed for the installed app and each native payload. Its direct
Gator/RCS/zrok executables are `arm64`, the reviewed Messages helper is `arm64e`, and their installed
SHA-256 values match the packaged manifest; the native `.node` loadable modules are `arm64` and pass
strict signature checks. This is an ad-hoc hardened-runtime package with no Developer ID Team ID or
notarization claim. No distributable DMG/ZIP/PKG exists at this checkpoint. A login agent was absent
and Keep Awake appeared off, so their behavior was not exercised.

After the plan:

- [x] Record the exact macOS version, hardware model/architecture, prior installed app version, and
      local candidate app-tree content digest before the remaining lifecycle tests. The initial
      launch/health smoke check preceded this digest, as recorded above.
- [ ] Test local packaged launch and upgrade on a supported Apple Silicon Mac without clearing the
      existing application data.
- [ ] Test login item, Keep Awake, tray/window navigation, daemon crash/respawn, normal restart, restart
      via Terminal, and configuration reset with a verified recoverable backup.
- [ ] Test permissions and direct System Settings links for Contacts, Full Disk Access, Automation, and
      Notifications.
- [x] Confirm native binaries are present, verified, executable, and from the intended architecture.
- [x] Record that local ad-hoc behavior is not Developer-ID notarization, Gatekeeper acceptance,
      production artifact provenance, or uninstall acceptance; those remain paused release gates.

### FP-033 — Correct stale comments about removed compatibility channels

**Priority:** Compatibility / Documentation

**Reconciled finding:** The initial citations had drifted: current `backend.ts` does not contain the
cited line 1245 or a soft-restart comment. The actual stale comments were at
`packages/bbd/src/daemon-entry.ts:36-38`, `packages/bbd/src/backend.ts:156-158`, and
`packages/bbd/src/core/logBuffer.ts:2-9,25-28`; they incorrectly described the retired remote
`get-logs`/Socket.IO path. Those comments now describe the real bounded buffer, durable/local-clear
ownership, and closed Electron child/preload live-log bridge. The matching stale Socket.IO wording in
`packages/bbd/test/logBuffer.test.ts` is also corrected. No channel was restored. FP-004 permanently
retires remote restart while preserving the separate local Electron shell actions, and FP-011
permanently retires remote server-log access while preserving local desktop diagnostics.

After the plan:

- [x] Correct the current stale log-channel comments without claiming remote log availability.
- [x] Resolve FP-004 before documenting remote restart as permanently retired and local-only.
- [x] Resolve FP-011 before documenting a restored remote-diagnostics channel or permanent retirement
      policy for that separate capability.
- [x] Add structural tests for the intentionally retained closed Electron live-log channel.

## H. Verified deletions and replacements that should not be reopened without new evidence

These were reviewed and did not represent a functioning feature loss:

### FP-N01 — Dependency-injection scaffolding

Deleted `compose.ts`, `core/container.ts`, `core/disposables.ts`, and `tokens.ts` formed unused parallel
composition infrastructure. Production service ownership remains in the current backend composition and
ordered supervisor. Reopen only if a real runtime caller is found.

### FP-N02 — Daily Messages component

`DailyMessagesStatBox.tsx` was removed, but Today remains a typed statistics range. FP-023 covers the
separate UX decision.

### FP-N03 — Clear Event Cache

The former button invoked `purge-event-cache`, but no backend implementation existed and unsupported
commands returned an empty result. The real RCS Attachment Cache remains. Do not restore the dead button
unless a specific cache and truthful operation are defined.

### FP-N04 — Automatic Start via Terminal

The checkbox promised automatic behavior that no daemon or Electron runtime implemented. Manual Restart
via Terminal remains on the Logs page. Do not restore the checkbox without implementing and testing its
promise.

### FP-N05 — Experimental FaceTime Calling sub-control

The secondary control had no runtime consumer. Historical FaceTime route, setting, status, and event
compatibility source remains fail closed under the current FP-006 runtime boundary. Do not restore the
unused control by itself; the wanted FaceTime capability and its real current-Gator controls are now
owned by post-remediation `POST-01` and require a reviewed replacement runtime.

### FP-N06 — CSS cleanup

`App.css` was empty. The deleted Home stylesheet contained only an unused QR-height class. No feature
restoration is needed.

### FP-N07 — Native binary/checksum cleanup

Duplicate RCS binaries and adjacent MD5/version files were replaced by the retained packaged ARM64
binary paths and a sealed SHA-256 native manifest. The x86 Zrok deletion is separately tracked as the
real architecture decision in FP-007.

### FP-N08 — Guide and permission presentation replacements

Deleted permission screenshots were replaced by current written instructions and System Settings
buttons. The stale Postman REST card was replaced by local generated OpenAPI documentation.

### FP-N09 — Scheduled-message Type selector

The removed selector contained only one possible value, Send Message. Recurrence, recipients,
attachments, create/delete, and new editing support remain.

### FP-N10 — Core source features falsely shown as deleted by GitHub

The current audited tree retained source/routes for Message Backup, RCS sidecar and reconciliation,
deletion sync, Find My decryption, Web Push, attachment uploads, group icons, contact avatars, iCloud
operations, error reports, scheduled messages, contacts, alerts, devices, backups, and all eleven UI
pages. Re-verify them against the future frozen candidate, but do not infer deletion from the stale
branch comparison.

## I. Audit verification record

Read-only checks performed during the 2026-08-26 audit:

- Root script suite: 189 passed, 1 graphical test skipped.
- Protocol suite: 15/15 passed.
- Admin-contract suite: 56/56 passed.
- BBD final unchanged rerun: 2,912/2,912 unit tests passed; Keychain 4/4 passed.
- Server: 76/76 passed.
- UI final rerun: 1,256/1,256 passed.
- RCS Go tests passed; spike had no tests.
- RCS refresh script: 9/9 passed.
- `git diff --check HEAD` for the tracked production diff: passed.
- No production source file was changed by the read-only feature audit. This follow-up document is an
  audit artifact; other concurrent processes did change the shared source tree during the audit.

These results are evidence, not a release approval. The aggregate initially stopped on FP-029, UI source
changed during another run, hosted CI was not run, and no frozen packaged/client matrix was completed.

### 2026-08-30 repository-only compatibility reconciliation

The remaining local compatibility claims were reconciled against current source without closing any
consumer-inventory, product-decision, hosted, or live-Mac requirement:

- FP-010/FP-011 retain the generic dispatcher and unrestricted Socket.IO log-stream retirement. The
  dashboard's privileged log path remains inside the exact Electron bridge.
- FP-014 now hides the local Contacts prompt action from remote browsers and gives fixed instructions
  to open the desktop app on the server Mac. Permission status remains remotely readable.
- FP-015 was completed early on **2026-09-13**: query and shared-password alias authority is removed,
  redacted per-alias warnings remain, and retired fields cannot override accepted Bearer/handshake
  credentials. The wire compatibility fields now report the actual removal date and a fixed false.
- FP-016 now returns a route-specific, fixed 413 `payload_too_large` error that tells legacy JSON
  attachment clients to upgrade and use the multipart route for supported transports. The BBD API
  README documents the 1 MiB whole-JSON boundary and multipart migration without restoring the old
  100 MiB parser exception.
- FP-017's current image validator returns the stable `unsupported_group_icon_type` failure rather
  than leaking decoder prose or reporting false success.
- FP-019 keeps unknown persisted configuration in storage-private recovery quarantine; public config,
  write compatibility, migration, and runtime consumers never reactivate it automatically.
- FP-020 now documents public liveness versus local-admin diagnostics. The typed local-admin health
  operation is reachable only through the Electron bridge and returns bounded structured readiness
  without free-form reporter detail.
- FP-021 documents all 22 currently supported inline passive-media MIME types and their mandatory
  signature match. Missing, active, unknown, and mismatched types remain forced opaque downloads with
  `nosniff`, sandbox, private no-store caching, and no-referrer protection.
- FP-022 continues returning `unsupported_rcs_action`; unsupported mutations are not routed through
  iMessage and do not report success.

Focused verification was intentionally small: `npx tsx --test test/frameworkErrors.test.ts` passed
7/7, and `npx vitest run src/app/layouts/contacts/ContactsLayout.test.tsx` passed 17/17. Scoped
whitespace checks passed. Supported-client multipart/forced-download/error adoption, real attachment
boundary/upgrade behavior, first-time Contacts setup, and all product decisions remain open.

### 2026-08-30 final-boundary and branch reconciliation

The remediation now lives on the fresh local branch `remediation/overnight-2026-08-30`; its current
HEAD and merge-base are both the audited baseline
`bbee62faf019c9b13d9bb90741167c343ca901fa`. This partially closes FP-001's stale-branch concern, but
the tree is still deliberately uncommitted and has no frozen candidate SHA or pull-request URL, so
FP-001/FP-002/FP-003 remain open.

The first fresh aggregate boundary found and corrected a stale RCS payload: two Go 1.25.0 builds from
the current module graph were byte-identical, and the tracked ARM64 candidate plus native manifest now
agree at 13,885,810 bytes and SHA-256
`5c630c70f0930c8c3abebb4976bc04fffbcd5e322cb84e4b71c3fa60ae6a3153`. Reusable CI now requests Git
LFS for the dependency, Node, Go, and package jobs that consume native resources; browser-only smoke
does not download them. The local Mac still lacks the `git-lfs` executable, so clean-checkout
hydration and a reviewable LFS commit remain real FP-002/PKG-06 blockers rather than waived evidence.

The UI startup graph first improved by moving the first-run Setup wizard behind the authoritative
bootstrap decision, but total JavaScript still exceeded the fixed cap. The completed bounded recovery
then preserved all 66 live strict admin operations, Socket.IO compatibility, authentication, toast
timing, and Redux while replacing only redundant or one-off presentation machinery. The QR encoder
keeps explicit UTF-8 byte mode, level-L behavior, and the established mask-selected matrices through
zero-dependency MIT `uqr`; all 46 used icon glyphs keep exact geometry in the existing static SVG
sprite with recorded upstream licenses and a required packaged notice; and local accessible controls
replace the unused Mantine component weight. React Icons and
`qrcode-generator` are no longer runtime dependencies. The fresh 958-module build passes at
523.21/625 KiB initial and 846.68/850 KiB total (866,996 bytes), 3,404 bytes under the unchanged
total cap. This removes the prior UI-library/event-transport architecture blocker without making a
compatibility decision or hiding the excess. The frozen-candidate gate remains red for its separate
commit/LFS/owner/live-release criteria; no product or release checkbox is closed merely from this
local bundle result.

FP-009B is now independently reconciled above. FP-029 still requires a frozen candidate, and FP-030's
source-freeze procedure is documented in the operator runbook but has not yet been exercised.
TEST-02 is now closed against the complete source-derived registry: 117 declaration sites expand to
120 runtime operations, with 120/120 real Fastify paths, 95/95 real Socket.IO-client paths where the
transport is supported, 25 intentional admin-prefix REST-only operations, and 10 separately covered
manual routes. Devices, Contacts, attachment cache, error reporting, test notification, and the
remaining read/action/Apple/backup/device/runtime/RCS-safe cases all use current access and response
contracts. Packaged/live-only paths retain their explicit FP-029/PKG/LIVE owners. No supported-client,
hosted, signing/notarization, production-Mac, or product-decision evidence is inferred from these
repository-only results.

## J. Final exit criteria for this follow-up backlog

This document can be considered resolved only when:

- [ ] every actionable item labeled Immediate control, Blocker, Product decision, Compatibility, or
      Validation has an explicit outcome, owner, evidence, and release-note decision; closed FP-005,
      historical FP-H items, and verified FP-N items are excluded unless new evidence reopens them;
- [ ] no supported feature disappears solely because a replacement was untracked or a branch baseline
      was wrong;
- [ ] all intentional removals are documented as product decisions with migrations where needed;
- [ ] every security-motivated restriction retains its security property after compatibility work;
- [ ] supported clients pass against the locally packaged candidate where FP-031 requires it;
- [ ] the local FP-003 source gate passes on one frozen exact commit;
- [ ] the owner approves the final feature matrix for this backlog. Production approval, signing,
      notarization, and publication remain solely in the paused release plan.
