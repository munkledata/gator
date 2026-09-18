# Gator Post-Remediation Feature Preservation Follow-ups

> **Created:** 2026-08-26
> **Status:** Feature and compatibility work is deferred until
> `REMEDIATION_PLAN_2026-08-03.md` reaches a finished, frozen, reviewable state. Section A contains
> immediate review controls required to finish that plan safely; those controls are not deferred
> feature implementation.
> **Purpose:** Preserve every feature-impact, compatibility, release, and validation concern found
> during the read-only remediation audit so it can be addressed deliberately after the active plan.
> **Active-plan snapshot:** 28 of 70 work items were marked complete at audit time.
> **Audited committed baseline:** local `master` at `bbee62faf019c9b13d9bb90741167c343ca901fa`
> **Important limitation:** The remediation implementation was an uncommitted working tree and changed
> during the audit. Reconfirm every finding against the eventual remediation merge candidate.

## Executive conclusion

The remediation cannot currently be described as feature-preserving.

Most of the alarming deleted files are safe replacements, dead controls, unused infrastructure, or
checksum/binary cleanup. However, several capabilities were genuinely removed or restricted. Two
findings need especially careful treatment:

1. former Server Management restart commands disappeared without typed replacements and may be a
   supported-client regression; this still needs a real client trace;
2. the current packaged Electron application demonstrably withholds every bundled Private API helper,
   making helper-dependent Messages and FaceTime functionality unavailable.

**Post-remediation artifact-admission update (2026-09-18):** The package now contains exactly one
reviewed Messages-only helper as an inert admitted artifact. Production still passes no helper path,
constructs no injector, and starts no helper transport; all helper-dependent capabilities
remain unavailable. FaceTime and every historical helper binary remain excluded. Dated retirement
and no-helper package evidence below remains the historical remediation record and is superseded only
for the current package inventory by this note and `POST-01`.

The GitHub branch previously used to inspect the work is also an invalid comparison baseline. It is
years out of line with current `master` and makes many newer features appear deleted even though their
source remains in the current tree.

This document is not authorization to weaken a security boundary. Where a former feature was unsafe,
the follow-up is to choose and implement a safe supported design or explicitly retire it as a product
decision.

## How to use this backlog

Before declaring the active remediation plan complete, use Section A to establish the correct branch,
commit every replacement, and run one frozen merge-candidate gate. Do not postpone those safeguards.

After the active remediation plan is complete:

1. Freeze a clean candidate commit and record its full SHA here.
2. Re-run Sections B through G against that frozen commit.
3. Give every remaining **Blocker** and **Product decision** an explicit owner decision.
4. Test supported clients and a packaged Mac installation, not only unit-test adapters.
5. Run the final release gate again on the post-follow-up SHA.
6. Close an item only after its acceptance checklist and evidence are recorded.

Priority labels used below:

- **Blocker:** resolve before treating the remediation as merge- or release-ready.
- **Immediate control:** evidence required while finishing the active plan, not a deferred feature task.
- **Product decision:** a real capability changed; the owner must approve restoration or retirement.
- **Compatibility:** a supported or older client/integration may break and needs a migration decision.
- **Validation:** implementation may be correct, but required real-world proof is missing.
- **No action:** a suspected regression was disproved or a deletion was verified safe.

## A. Immediate baseline, branch, and review-integrity controls

### FP-001 — Replace the stale GitHub remediation branch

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

- [ ] Confirm the intended committed baseline, including the ten local July commits that were ahead of
      remote `gator/master` during the audit.
- [ ] Create a fresh branch from that baseline.
- [ ] Do not merge or reuse `gator/security/audit-remediation`.
- [ ] Verify the new pull request's merge-base before reviewing its file count.
- [ ] Record the fresh branch, base SHA, head SHA, and pull-request URL here.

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

Evidence: `REMEDIATION_PLAN_2026-08-03.md:117,121-124` says the tree was initially clean and that the
ledger describes the current uncommitted worktree.

Before the plan is declared complete:

- [ ] Stop all concurrent editors and Codex sessions before making the candidate snapshot.
- [ ] Inventory tracked changes with `git diff --name-status <baseline>`.
- [ ] Inventory untracked replacements with `git ls-files --others --exclude-standard`.
- [ ] Confirm that every imported/generated replacement is included in the candidate.
- [ ] Split the implementation into reviewable commits or pull requests instead of one 600-plus-file
      review.
- [ ] Repeat this feature-preservation review against the frozen commit.

### FP-003 — Run a remediation-completion gate and a final post-follow-up release gate

**Priority:** Immediate control / Blocker / Validation

**Finding:** Individual reruns were green, but there was no single uninterrupted aggregate run against
one frozen tree. The plan also still requires hosted GitHub Actions and real packaged-host evidence.
There must be two clearly named checkpoints: a preliminary gate on the frozen remediation-only SHA
before the active plan is declared complete, and a final release gate on the new SHA after this backlog's
approved follow-up changes. Passing the first cannot approve code changed afterward.

Before the plan is declared complete:

- [ ] Run the root aggregate tests on the exact candidate SHA.
- [ ] Run all typechecks, lint checks, production builds, and UI bundle/boundary checks.
- [ ] Run hosted GitHub Actions on the pull request.
- [ ] Build, install, launch, upgrade, and uninstall the signed/notarized ARM64 application.
- [ ] Complete every packaged-host or client acceptance test already owned by the active remediation
      plan; do not defer an active-plan acceptance criterion into this backlog.
- [ ] Record exact commands, versions, pass counts, artifact hashes, and links to hosted evidence.

After approved post-plan follow-up changes, repeat the entire gate on the final release SHA. FP-031 and
FP-032 define additional client and packaged-host evidence for that final gate. Neither their later pass
nor the preliminary remediation pass substitutes for the other.

## B. Potential regressions and corrected audit findings

### FP-004 — Confirm supported restart consumers, then restore or explicitly retire the actions

**Priority:** Compatibility; promote to Blocker if a supported client consumer is confirmed

**Finding:** The deleted generic dispatcher implemented `restart-imessage`, `soft-restart`, and
`hard-restart`. Historical server comments described them as intended for an app Server Management
screen, and a historical server test allowed password-authenticated callers on that basis. This audit
did not inspect a supported client source/version or capture a real client trace. Current server code
has no typed remote replacement; removal would regress any supported client that still uses the former
commands. Local Electron shell restart actions remain.

Historical evidence is available with:

```sh
git show bbee62faf019:packages/bbd/src/api/operations/adminCommandOperations.ts
git show bbee62faf019:packages/bbd/test/adminCommand.test.ts
```

The historical test comment stated that the app invoked these commands; that is evidence of intent, not
proof that a currently supported client still consumes them.
`SECURITY_AUDIT_2026-07-30.md:509` recommended gating or throttling the destructive restart channels;
it did not require silently deleting the app capability.

After the plan:

- [ ] Use the FP-010 consumer matrix to search every supported client version for these three command
      names and the generic admin API; record exact versions and evidence there.
- [ ] If the matrix confirms a supported Server Management consumer, reproduce that exact client
      version's behavior against the candidate server.
- [ ] Decide whether remote restart is supported, local-only, or retired.
- [ ] If retained, design narrow typed operations with explicit authorization, rate limits, truthful
      completion, and client tests; do not restore an arbitrary string-command dispatcher.
- [ ] If retired, update clients, compatibility notes, migration guidance, and release notes before the
      server change ships.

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

**Superseding artifact-admission note (2026-09-18):** `POST-01` has admitted exactly one reviewed
Messages-only helper to the package, but it remains inert. Runtime composition and injection are
still disabled, no helper transport starts, and capability publication remains false. FaceTime and
all historical helper binaries remain excluded. The original **Current finding**, source-audit, and
device-evidence paragraphs below describe their dated remediation checkpoints; their claims that the
manifest/package contains no helper are not the current package inventory.

**Current finding:** The earlier audit described a conditional three-helper provenance gate and an
all-or-nothing x86 helper requirement. That description is historical and no longer matches current
source. The remediation instead implements complete Private API helper-runtime retirement: packaging
excludes and verification rejects the helper tree, the native manifest contains only RCS and Zrok,
Electron passes no helper resource or secret, BBD starts no injector or compatibility socket, and the
published capability remains unavailable. Saved enablement state is visible only so it can be cleared;
it cannot promote the retired runtime.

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
- current package policy deliberately excludes this helper and cannot attest its source revision,
  Team ID, entitlements, architecture compatibility, or exact negotiated action set.

Accordingly, `supports_imessage_text_with_attachment` remains false. The independently reviewed RCS
transport now supports bounded attachment-plus-text through the streamed upload path and advertises
`supports_rcs_text_with_attachment`, but clients must also require live `rcs === true`; this does not
restore or weaken the iMessage helper boundary. A future iMessage flag may become true only after an
immutable reviewed source release, reproducible signed artifact, protocol-level build/action
attestation, and an SIP-on privileged-boundary feasibility proof.

The owner decision resolves the old restore-or-retire branch. Helper-dependent Messages fidelity and
FaceTime behavior are intentionally unavailable; plain-text AppleScript is a narrower supported
fallback, not feature parity. Retained helper-only route shapes fail closed and exist only to make the
boundary inspectable while the supported client removes its obsolete controls.

#### Exact route/action disposition

| Public route(s) | Server action(s) | Current disposition |
| --- | --- | --- |
| `POST /api/v1/message/text` | `send-message`, `send-multipart` | Existing-chat, plain iMessage text uses AppleScript. Subject, effect, reply, mention, attributed-body, or forced Private API fidelity fails closed. RCS text remains supported when live RCS is advertised. |
| `POST /api/v1/scheduled-message`, `PUT /api/v1/scheduled-message/:id` | scheduled `send-message`, `send-attachment` | New schedules are plain AppleScript text. Upgrade handling can remove a legacy attachment pair and convert compatible rows, but cannot add or replace helper-only fidelity; other stale rows fail closed and may be deleted/re-created as plain text. |
| `POST /api/v1/chat/new` | `create-chat` | RCS one-recipient new chat is supported. New iMessage chat is unavailable. |
| `POST /api/v1/message/attachment`, `POST /api/v1/message/attachment/upload`, `POST /api/v1/message/contact` | `send-attachment` | RCS media/contact dispatch remains supported. Every iMessage attachment, audio message, contact card, media caption/reply, and scheduled attachment dispatch is unavailable. |
| `POST /api/v1/message/react` | `send-reaction` | Supported RCS reactions remain available; iMessage reactions are unavailable. |
| `POST`/`DELETE /api/v1/chat/:guid/typing`, `POST /api/v1/chat/:guid/read`, `POST /api/v1/chat/:guid/unread` | `start-typing`, `stop-typing`, `mark-chat-read`, `mark-chat-unread` | RCS start-typing and mark-read remain supported. RCS stop-typing/mark-unread and every remote iMessage typing/read mutation are unavailable. Client-local read/unread state remains local and must not be presented as a Messages-on-Mac mutation. |
| `POST /api/v1/message/:guid/edit`, `POST /api/v1/message/:guid/unsend`, `DELETE /api/v1/chat/:guid`, `DELETE /api/v1/message/:guid` | `edit-message`, `unsend-message`, `delete-chat`, `delete-message` | Remote iMessage edits, unsends, and deletions are unavailable. Client-local removal of a chat/message remains a separate local-only action and must not call these routes. |
| `PUT /api/v1/chat/:guid`, `POST /api/v1/chat/:guid/participant/:action`, `POST /api/v1/chat/:guid/leave`, `POST`/`DELETE /api/v1/chat/:guid/icon` | `set-display-name`, `add-participant`, `remove-participant`, `leave-chat`, `update-group-photo` | All iMessage group mutations are unavailable; RCS does not substitute for them. |
| `GET /api/v1/handle/availability/imessage`, `GET /api/v1/icloud/account`, `POST /api/v1/icloud/account/alias` | `check-imessage-availability`, `get-account-info`, `modify-active-alias` | iMessage reachability, account lookup, and send-from-alias changes are unavailable. |
| `POST /api/v1/facetime/:uuid/answer`, `POST /api/v1/facetime/:uuid/leave`, `POST /api/v1/facetime/link`, `POST /api/v1/facetime/call` | `answer-facetime`, `leave-facetime`, `create-facetime-link`, `start-facetime` | Every FaceTime command and helper-originated FaceTime event is unavailable. |

The release/migration rule is therefore simple: clients must treat `private_api: false` as
authoritative, hide helper-only controls, preserve only the AppleScript, supported RCS, and clearly
local-only actions above, and never retry through an old server/client. Saved Messages/FaceTime
enablement values from an earlier install cannot start a helper; they may only be displayed long
enough to clear. The BBD API README contains the client-facing form of this matrix.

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

### FP-007 — Confirm Apple-Silicon-only product support

**Priority:** Product decision

**Finding:** Intel/x64 and universal product support were deliberately retired. The x64 build command,
builder configuration, script, and x86 Zrok payload were removed. Runtime and installation policy now
reject non-ARM64 products.

Evidence: `REMEDIATION_PLAN_2026-08-03.md:2488-2502` and RELEASE-03.

After the plan:

- [ ] Name an available data source and owner for estimating active Intel users. If no trustworthy
      telemetry or support data exists, record that uncertainty and make an explicit owner decision
      without pretending usage was measured.
- [ ] Inventory supported upgrade paths for known Intel installations.
- [ ] Explicitly approve Apple-Silicon-only support or restore a maintained Intel build.
- [ ] Update system requirements, downloads, updater behavior, migration guidance, and release notes.
- [ ] Ensure an Intel user receives a clear message rather than a missing/broken download.

### FP-008 — Decide the supported Zrok feature set

**Priority:** Product decision / Compatibility

**Finding:** Gator no longer performs Zrok enrollment, collects an enrollment token, reserves a static
share, or lets the user choose a reserved name. It only starts a public share from a profile enrolled
outside Gator.

Evidence:

- `packages/ui/src/app/components/modals/ZrokSetupDialog.tsx:25-85`
- `packages/bbd/src/networking/ZrokTunnel.ts`
- `packages/bbd/src/config/configSchema.ts:873-924`
- `REMEDIATION_PLAN_2026-08-03.md:2572-2593,3541-3552`

Existing reserved configuration can disable effective Zrok during migration, while the remote
reservation is deliberately left untouched. Users depending on a stable URL lose that behavior.

After the plan:

- [ ] Test upgrade behavior for every legacy reserved/enrolled configuration shape.
- [ ] Decide whether externally enrolled public shares are the final supported product.
- [ ] If static URLs remain a requirement, design a credential-safe enrollment/reservation workflow
      without putting tokens in process arguments or ambient environment variables.
- [ ] Provide clear cleanup and migration instructions for local and remote reservations.
- [ ] Update onboarding, settings, client connection guidance, and release notes.

### FP-009A — Complete the production release gate

**Priority:** Immediate control / Blocker

**Finding:** `.github/workflows/main.yml`, root release scripts, and server release scripts currently
fail closed. This is appropriate temporary containment, not by itself a product regression. However,
the remote default branch still had the older unsafe publishing workflow during the audit, while the
safer disabled workflow existed only in the uncommitted tree.

This work remains owned by `REL-01`, `REL-02`, and `CI-03` in
[`RELEASE_PLAN_2026-09-12.md`](RELEASE_PLAN_2026-09-12.md), together with their retained
packaging/provenance dependencies. Do not create a competing implementation.

Before the plan is declared complete:

- [ ] Ensure the unsafe remote workflow cannot publish from `master`.
- [ ] Finish the release plan's CI, signing, notarization, artifact-provenance, and permission gates.
- [ ] Restore production release commands only after the complete gate is enforced.
- [ ] Perform a non-publishing dry run followed by an explicitly approved production release test.
- [ ] Import the release plan's final evidence here; if production publishing is intentionally still
      disabled, record that as an explicit release blocker rather than silently closing this item.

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

### FP-010 — Inventory every consumer of the removed generic admin dispatcher

**Priority:** Compatibility

**Finding:** `POST /api/v1/admin/command` and its generic IPC/preload bridge were removed and are pinned
to HTTP 404 (`packages/bbd/test/backendSmoke.test.ts:505-513`). Most dashboard commands moved to typed
routes, but any external integration using one of the former command strings breaks.

This is the authoritative command-consumer inventory. FP-004, FP-011, FP-012, and FP-024 own distinct
behavior decisions discovered through that inventory; they should reference its evidence instead of
running separate duplicate searches.

After the plan:

- [ ] Inventory the mobile app, web app, scripts, automations, plugins, and documented examples.
- [ ] Map every former command to a typed replacement, an explicit retirement, or FP-004.
- [ ] Add a client/server compatibility table and tests.
- [ ] Publish migration documentation for external consumers.
- [x] Keep the arbitrary generic dispatcher retired unless a separately reviewed compatibility shim is
      truly necessary.

### FP-011 — Decide remote log-access behavior

**Priority:** Product decision / Compatibility

**Finding:** Password-authenticated clients no longer receive live logs or retrieve historical logs.
Historical logs and Clear Logs are local-admin operations; live logs travel only through the closed
Electron bridge (`REMEDIATION_PLAN_2026-08-03.md:456-467`).

After the plan:

- [ ] Read the FP-010 consumer matrix to determine whether supported clients expose log viewing or
      diagnostic export; add evidence to that matrix rather than creating a separate inventory.
- [ ] Decide whether remote diagnostics are unsupported or need a bounded, redacted export design.
- [x] Do not restore unrestricted Socket.IO log broadcasting.
- [ ] Update client UI and troubleshooting documentation.

### FP-012 — Review local-admin-only webhook management

**Priority:** Product decision / Compatibility

**Finding:** Webhook list/create/update/delete operations are now local-admin-only and responses omit
secrets. Password-only remote management no longer works.

After the plan:

- [ ] Read the FP-010 consumer matrix for supported clients and integrations that manage webhooks
      remotely; add missing evidence to that matrix rather than creating a separate inventory.
- [ ] Decide whether webhook administration is intentionally desktop-only.
- [ ] If remote management is required, design narrow authorization and one-way secret handling.
- [ ] Add client compatibility and authorization tests.

### FP-013 — Review the public-HTTPS-only webhook policy

**Priority:** Product decision / Compatibility

**Finding:** New webhook destinations must be public HTTPS URLs. Localhost, `.local`, RFC1918/private
addresses, credential-bearing URLs, mixed public/private DNS answers, redirects, and plain HTTP are
rejected. Dispatch also refuses unsafe legacy targets.

Evidence: `packages/admin-contract/src/contracts.ts:1423-1427` and outbound-request policy/tests.

This closes an SSRF risk but removes self-hosted LAN webhook use cases.

After the plan:

- [ ] Decide whether LAN webhooks are an explicitly supported product requirement.
- [ ] If required, design an opt-in policy with clear trust boundaries rather than weakening the public
      endpoint default.
- [ ] Test DNS rebinding, redirects, IPv4/IPv6 private ranges, and upgrade behavior.
- [ ] Communicate rejected legacy destinations to the operator.

### FP-014 — Review remote Contacts permission prompting

**Priority:** Compatibility

**Finding:** Reading contacts and permission status remains password-authenticated, but prompting macOS
for Contacts permission is now local-admin-only.

After the plan:

- [ ] Confirm how supported clients initiate first-time Contacts setup.
- [x] Ensure the client gives actionable instructions when a remote prompt is refused.
- [ ] Decide and document whether physical/local confirmation is required by design.

### FP-015 — Plan the legacy authentication migration

**Priority:** Compatibility

**Finding:** HTTP and Socket.IO query credentials (`?password`, `?guid`, `?token`), Socket.IO
`auth.guid`, and shared-password reuse through `auth.token` were permanently removed on
**2026-09-13**. Scoped device bearers continue to use Socket.IO `auth.token`.

Evidence: `packages/bbd/src/api/authCompatibility.ts:1-2`, the HTTP/Socket adapters, and SEC-03.

After the plan:

- [ ] Test the current and previous supported client versions with the removed transport.
- [ ] Identify the minimum client versions using Bearer auth and Socket `auth.password`.
- [x] Define a migration window, warning, release note, and final removal date.
- [x] Remove the operator escape hatch without changing stronger-credential precedence.

### FP-016 — Migrate large legacy JSON attachment clients

**Priority:** Compatibility

**Finding:** The general JSON body limit is 1 MiB. The former 100 MiB JSON attachment exception was
removed; large attachments must use multipart upload. Small legacy JSON attachments remain.

Evidence: `packages/bbd/src/backend.ts:191-195` and
`packages/bbd/test/backendSmoke.test.ts:1559-1574`.

After the plan:

- [ ] Confirm every supported client uses multipart for files above 1 MiB.
- [ ] Test iMessage and RCS attachments at boundary sizes and during upgrade.
- [x] Return a stable error that points outdated clients toward an upgrade.
- [x] Document the multipart migration for external API consumers.

### FP-017 — Decide supported group-icon formats

**Priority:** Product decision / Compatibility

**Finding:** Group icons now accept only JPEG and 8-bit, non-interlaced, non-animated PNG, up to 20 MiB,
8,192 pixels per axis, and 16 million pixels. GIF, APNG, SVG, HEIC, high-bit-depth PNG, and interlaced
PNG are rejected.

Evidence: `packages/bbd/src/api/groupIconImageValidator.ts:4-11,48-99`.

After the plan:

- [ ] Confirm the formats produced by every supported Apple/mobile/web client.
- [ ] Decide whether safe server-side conversion is required for HEIC or other passive formats.
- [ ] Test valid, invalid, animated, truncated, oversized, and mislabeled inputs in a packaged app.
- [x] Present a clear client-facing unsupported-format error.

### FP-018 — Review safe-summary changes to the Devices API

**Priority:** Compatibility

**Finding:** `GET /api/v1/devices` now returns safe summaries instead of push tokens and subscription
key material. This is appropriate secret removal, but it changes the response contract for integrations.

After the plan:

- [ ] Inventory non-dashboard consumers of the Devices response.
- [ ] Version or document the response change.
- [ ] Confirm all supported client actions still have a non-secret identifier and required status data.

### FP-019 — Review strict configuration keys and quarantined unknown fields

**Priority:** Compatibility

**Finding:** New unknown configuration fields are rejected. Unknown persisted fields are moved into
inert recovery quarantine rather than remaining active extension settings.

Retired fields include four Zrok reserve/name spellings plus legacy `computerId`/`computer_id` and
`detectedImessage`/`detected_imessage` identity fields. Identity moved to `/api/v1/system/identity`.

After the plan:

- [ ] Inventory plugins, scripts, and clients that store custom or retired keys through `/config`.
- [ ] Provide migrations for supported keys and a documented extension mechanism if one is required.
- [x] Confirm quarantined data is recoverable and never silently reactivated.
- [ ] Test prior-release configuration upgrades.

### FP-020 — Review public health-response compatibility

**Priority:** Compatibility

**Finding:** `/api/v1/health` now returns exactly `{ "ok": true }`. It no longer exposes `degraded` or
`uptimeMs`; authenticated admin status retains version and uptime.

Evidence: `packages/bbd/test/backendSmoke.test.ts:515-520`.

After the plan:

- [ ] Inventory monitoring, launchd, container, and user scripts that read the removed fields.
- [x] Document liveness versus authenticated diagnostics.
- [x] Version or provide a safe authenticated readiness endpoint if operators need degraded-state
      monitoring.

### FP-021 — Review forced-download attachment behavior

**Priority:** Compatibility / Validation

**Finding:** Active, unknown, or signature-mismatched MIME types are forced to sanitized downloads with
`nosniff`, sandboxing, and no-store behavior. Supported passive media can still render inline.

This is sound browser hardening, but clients that expected inline HTML, SVG, or other active content no
longer receive the same behavior.

After the plan:

- [ ] Confirm supported clients handle forced-download responses.
- [x] Document supported inline formats.
- [x] Retain signature checking and active-content protections; active content must not be restored to
      inline rendering as a compatibility shortcut.

### FP-022 — Review explicit unsupported RCS-action errors

**Priority:** Compatibility

**Finding:** Unsupported RCS mutations now return `unsupported_rcs_action` instead of falling through to
iMessage or appearing successful. Supported send/new-chat/attachment/contact/reaction/start-typing and
mark-read behavior remains.

After the plan:

- [ ] Confirm every supported client handles the explicit error.
- [ ] Ensure no advertised UI action is wired to an unsupported RCS operation.
- [x] Keep the fail-closed behavior; update client capability negotiation or presentation instead.

## E. UI and statistics product decisions

### FP-023 — Decide whether to restore the 180-day statistics range

**Priority:** Product decision

**Finding:** The former 180-day option is gone. Current choices are All Time, Today, 7, 30, and 365
calendar days (`packages/ui/src/app/components/fields/TimeframeDropdownField.tsx:10-15`).

The separate always-visible Daily Messages card was also removed, although its underlying statistic is
available by selecting Today.

After the plan:

- [ ] Decide whether six-month reporting is a supported requirement.
- [ ] Decide whether Today should remain user-selected or also be visible as a summary card.
- [ ] Verify calendar-day versus historical rolling-window semantics with product expectations.
- [ ] Update UI copy and tests for the approved matrix.

### FP-024 — Review removed legacy statistics channels

**Priority:** Compatibility / Product decision

**Finding:** Four old generic channels for chat count, handle count, total attachments, and locations no
longer have public replacements. Their lower-level reader methods still exist. The visible dashboard's
message/image/video/top-group/best-friend statistics remain through the typed snapshot route.

After the plan:

- [ ] Read the FP-010 consumer matrix for clients or scripts that used the four removed channels; add
      missing evidence to that matrix rather than creating a separate inventory.
- [ ] Decide whether they belong in the typed statistics contract.
- [ ] Restore only explicitly supported metrics with definitions and tests.

### FP-025 — Decide whether the Source Code guide link remains removed

**Priority:** Product decision

**Finding:** The Guides page's Source Code card was intentionally removed, and tests require its absence.
The plan states the linked repository is intentionally private and returns an unauthenticated 404.

After the plan:

- [ ] Confirm repository visibility and product/open-source messaging.
- [ ] Restore a working link or update licenses, documentation, and UI language consistently.
- [ ] Do not publish a dead or access-denied guide link.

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

After the plan:

- [ ] Repeat the full suite under normal and loaded conditions on the frozen candidate.
- [ ] Determine whether the upload slot is released before the response or whether the test relies on
      a fragile timing assumption.
- [ ] Record the diagnosis; do not simply increase delays without proving ownership behavior.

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

After the plan, test at least:

- [ ] record the exact supported mobile/web client versions and exact supported macOS versions before
      running this matrix; labels such as "current" are not sufficient evidence;
- [ ] current supported mobile client with current server;
- [ ] previous supported client with current server, if backward compatibility is promised;
- [ ] web client with current server;
- [ ] authentication and initial pairing;
- [ ] text, attachments, contacts, reactions, replies, edits, unsend, typing, and read state as supported;
- [ ] Server Management restart/recovery actions;
- [ ] logs and diagnostic export;
- [ ] webhook management and dispatch;
- [ ] notifications through every supported provider;
- [ ] Zrok/LAN/DDNS/TLS connection setup;
- [ ] Private API and FaceTime on supported macOS versions;
- [ ] RCS pairing, send, media, reactions, cache, and unsupported-action presentation;
- [ ] upgrade from the prior released configuration/database;
- [ ] Message Backup, restore, deletion sync, Find My, iCloud aliases, group icons, avatars, scheduled
      messages, and error reporting.

### FP-032 — Test real packaged lifecycle and recovery

**Priority:** Blocker / Validation

**Finding:** A real signed/notarized, installed, upgraded production package was not validated as part of
this audit. The plan also records graphical BrowserWindow evidence separately.

After the plan:

- [ ] record the exact macOS version, hardware model/architecture, prior installed app version, and
      candidate artifact hash before testing;
- [ ] Test fresh install and upgrade on a supported Apple Silicon Mac.
- [ ] Test login item, Keep Awake, tray/window navigation, daemon crash/respawn, normal restart, restart
      via Terminal, configuration reset, and uninstall cleanup.
- [ ] Test permissions and direct System Settings links for Contacts, Full Disk Access, Automation, and
      Notifications.
- [ ] Confirm native binaries are present, verified, executable, and from the intended architecture.
- [ ] Confirm no disabled workflow or release script is mistaken for a successful release.

### FP-033 — Correct stale comments about removed compatibility channels

**Priority:** Compatibility / Documentation

**Reconciled finding:** The initial citations had drifted: current `backend.ts` does not contain the
cited line 1245 or a soft-restart comment. The actual stale comments were at
`packages/bbd/src/daemon-entry.ts:36-38`, `packages/bbd/src/backend.ts:156-158`, and
`packages/bbd/src/core/logBuffer.ts:2-9,25-28`; they incorrectly described the retired remote
`get-logs`/Socket.IO path. Those comments now describe the real bounded buffer, durable/local-clear
ownership, and closed Electron child/preload live-log bridge. The matching stale Socket.IO wording in
`packages/bbd/test/logBuffer.test.ts` is also corrected. No channel was restored and the FP-004 restart
and FP-011 remote-diagnostics decisions remain open.

After the plan:

- [x] Correct the current stale log-channel comments without claiming remote log availability.
- [ ] Resolve FP-004 and FP-011 before documenting a restored channel or permanent retirement policy.
- [ ] Add structural tests for any channel or typed replacement that is intentionally retained.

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

The secondary control had no runtime consumer. The actual FaceTime Private API setting, event forwarding,
status, and documentation remain in source, subject to the broader helper outage in FP-006.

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
- [ ] supported clients pass against the packaged candidate;
- [ ] the complete hosted and packaged release gate passes on one exact commit;
- [ ] the owner approves the final feature matrix before release.
