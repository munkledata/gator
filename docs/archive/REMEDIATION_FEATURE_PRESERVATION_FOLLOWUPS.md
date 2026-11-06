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

**Current remaining work (2026-10-02, 22:03 UTC):** FP-001, FP-002, FP-029, and FP-030 are closed
locally. The final source check passed on clean `adcbae80`; the installed `6be39911` Mac app also
passed automatic daemon-crash recovery and fresh owner-observed **Healthy and Ready** status.
Four numbered follow-up items remain open; FP-003 is the umbrella for the live checks below, not
an additional missing feature:

| Item | Remaining work |
| --- | --- |
| FP-003 | Complete FP-031 and FP-032; the automated source gate is passed. |
| FP-025 | Source-link/documentation decision, explicitly owner-deferred. |
| FP-031 | Complete the supported client/server acceptance matrix, including the matching updated Android build where required. |
| FP-032 | Actual reboot recovery and upgrade from an agreed, trustworthy older Gator baseline. |

POST-01's remaining product acceptance is tracked separately. Historical FP-H entries are
non-blocking context, and release gates remain paused; neither is silently added to this count.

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
This closed branch identity only at that checkpoint; the later FP-002 local closure below preserves
the implementation in reviewed commits.

### FP-002 — Closed locally: commit every replacement file and review a frozen tree

**Priority:** Closed local source-preservation control

**Finding:** At 2026-08-26 19:36:46 MDT, `git diff --name-only HEAD` reported 480 tracked changes in
total: 446 modified and 34 deleted. `git ls-files --others --exclude-standard` reported 205 untracked
files, and the staged count was zero. A later document review at 22:30:26 MDT reported 210 untracked
files, including this document, proving that the tree remained active. The 34 deletions are part of the
480 total; they are not additional changes.

This matters because the remediation plan itself and several replacements were untracked, including
the admin-contract workspace, typed operations/tests, UI link and guide components, log actions, and
statistics operations. A normal tracked diff or incomplete push can therefore show a removed file
without the file that replaces it.

**Previous-state note (2026-09-19):** The historical 480/205 inventory above is not the current
candidate. Local `master` is `ff5ecdf418c05b8593cf5c8a3e66c1dbcfea43fb`, with 112 tracked
modified files, eight untracked files, and no staged files at this checkpoint. Other sessions are
still editing, so this is not a frozen candidate or a completed FP-002 review.

Evidence: `REMEDIATION_PLAN_2026-08-03.md:117,121-124` says the tree was initially clean and that the
ledger describes the current uncommitted worktree.

Before the plan is declared complete:

- [x] Isolate the candidate from concurrent editors; compare source before/after capture and the
      copied files before committing. Other sessions may continue in the original checkout.
- [x] Inventory tracked changes with `git diff --name-status <baseline>`.
- [x] Inventory untracked replacements with `git ls-files --others --exclude-standard`.
- [x] Confirm that every imported/generated replacement is included in the candidate.
- [x] Split the implementation into reviewable commits instead of one 600-plus-file
      review.
- [x] Repeat this feature-preservation review against the frozen commit.

**Local closure (2026-10-02):** The owner approved an isolated local review branch so concurrent
work need not be stopped or overwritten. Branch `review/fp-002-20261002` preserves all **78** changed
paths from local `master` base `75537204bfe72da8740ad09544d9dc156bc77017`: **72** tracked/indexed
differences, including the two staged helper bundles, and **6** previously untracked source/test
files. No replacement was omitted. The exact captured implementation/documentation snapshot is
commit **`7045057bfb59a3cc2cfbb26740c1f083f6ac02df`**, tree
`759858a822d33fe43d1609c1cca10d41fc87fc4b`.

| Local commit | Preserved scope |
| --- | --- |
| `96f640ab` | Reviewed Messages helper/provenance, native pins, and RCS parent-exit containment — 22 paths |
| `6a62820e` | Bounded, supervised RCS startup session recovery — 2 paths |
| `ca066761` | Exact ordinary-send identity, formatted reads, search/fanout, and narrow Unsend eligibility — 25 paths |
| `358f679c` | Stable-volume ownership receipts and fail-closed cleanup — 6 paths |
| `0c4007be` | Local Terminal restart, permission shortcuts, UI copy, and tray icon — 18 paths |
| `7045057b` | Dated acceptance records and remaining post-remediation gates — 5 paths |

Source before/after capture, the isolated copy, and the final committed Git objects matched all
**1,092** included files, including file modes/link targets and the actual content of all **29**
LFS objects. The sorted source-inventory SHA-256 is
`3181b280d3f9e2ea193f4c2d2ca59e9ea6c1f3a98de0bcb8aa2f0291834ce8be`.
Both new helper bundles passed `git bundle verify` with complete history. Existing secret hooks and
`git diff --check` passed without bypass. **Correction from the subsequent FP-003 check:** the staged
lint wrapper reported success but did not actually invoke ESLint; that earlier output is not valid
lint evidence. The source-preservation checks and commits remain valid. Dependency links were
confined to an ignored directory; this was not a clean dependency install or aggregate test run.
The secret hook checks textual additions, not compressed bundle history; bundle preservation is
bound to the already reviewed, hash-pinned native provenance.

Independent reviews covered messaging/RCS/contracts, desktop/UI/native policy, and
ownership/privacy; reviewed bytes were bound to the committed snapshot. Sections B–G were reconciled
against that snapshot. No new unintended feature removal or missing imported replacement was found.
The current-facing ordinary-text and group-photo descriptions below are corrected in a subsequent
documentation-only checkpoint; older helper/attachment evidence remains dated history, superseded
by POST-01 where explicitly recorded. This review does not claim pending device acceptance.

The review worktree and private inventory/check scripts are retained at
`/Users/munkle/github/BB/gator-fp002-20261002.Ax15PT/review` and its parent directory.
The original `master` ref, existing staged changes, and source files were unchanged through the six
snapshot commits. Only this ledger and the source-freeze runbook are subsequently updated in both
checkouts to record the result. Nothing was pushed, merged into the active dirty checkout, built,
installed, or tested on the phone. The installed app still records the older base plus dirty source;
it has not acquired the new commit identity retroactively.

FP-025 remains owner-deferred. FP-H01–03 remain historical/non-blocking. FP-003, FP-029, FP-030,
FP-031, and FP-032 retain their separate aggregate, concurrency, supported-client, and host-recovery
gates. Resolve the review branch's exact current SHA before that later verification; documentation
reconciliation after `7045057b` is not a change to its captured product code.

### FP-003 — Run one frozen local post-follow-up source gate

**Priority:** Immediate control / Blocker / Validation

**Historical finding:** Individual reruns were green, but the August audit had no single uninterrupted
aggregate run against one frozen tree. The remediation plan has since been closed. The remaining
follow-up source gate must run once on a clean exact commit after FP-002; code changed afterward needs
a new gate. The future production release gate is owned only by the paused release plan.

Before this follow-up backlog is closed:

- [x] Run the root aggregate tests on the exact candidate SHA.
- [x] Run all typechecks, lint checks, non-publishing source builds, and UI bundle/boundary checks.
- [ ] Complete the FP-031 supported-client matrix and the local packaged-host behavior owned by FP-032.
- [x] Record the exact SHA, commands, versions, pass counts, and applicable local source-build hashes.

Hosted Actions, Developer-ID signing/notarization, final production install/upgrade/uninstall, and
publishing are not FP-003 requirements. Their separate gates remain paused in the release plan.

**Frozen source attempt (2026-10-02): FAILED; FP-003 remains open.** The exact candidate was
`c45335f8b87faa264e82de3902d72032cf211163`, tree
`80a871570c5afd535150699aa1399ce2ae91f60a`, in the isolated FP-002 review worktree. Its **1,092-file**
content/mode/link inventory remained
`b62ced3fda632c3ac108f255b80062333b186b1874c40a0f6af53aca819ee5b5` before and after every phase;
the candidate stayed clean and no product/test source was edited during verification. Its original
shared dependency links were moved aside recoverably, then `npm ci --ignore-scripts --no-audit
--no-fund` installed 911 candidate-local packages. `node scripts/ensure-node-sqlite3.mjs` passed
without rebuilding native modules or changing the active checkout's dependencies.

Toolchain: macOS **27.0.1 / 26A434**, ARM64, Node **24.19.0**, npm **11.19.0**, Go
**1.25.14** with `GOWORK=off`, Python **3.14.8**, Electron package **42.10.1**, TypeScript
**5.6.3**, ESLint **10.9.1**, Vitest **4.1.11**, and better-sqlite3 **13.0.3**.
Lockfile SHA-256: `6a7614f575a7bffcd88e0f5c85b13c75a8a776194cc3dcd26524d9ad4c23cea3`.

`npm run check` passed formatting and stopped on the root suite. Each remaining phase from that
same command was then run once individually on the unchanged candidate to inventory failures;
these are diagnostic results, not a passing aggregate assembled from reruns:

| Required check | Observed result |
| --- | --- |
| Root tests | 249 passed, 2 failed, 1 skipped (252 total) |
| Protocol / admin-contract tests | 41 / 58 passed; no failures |
| BBD unit tests | 3,511 passed, 39 failed, 1 cancelled (3,551 total; runner counts include nested tests) |
| BBD real Keychain integration | 4 passed; run separately because failed unit tests prevented the chained phase; unique throwaway services only |
| Server tests | 93 passed, 1 failed (94 total) |
| UI tests | 1,265 passed across 81 files |
| Go RCS / spike | RCS package passed; spike compiled with no test files |
| Python refresh helper | 9 passed |
| Typechecks | All 5 workspaces passed |
| Lint | Protocol, admin-contract, UI, and server passed; BBD failed with 5 errors |
| Non-publishing source builds | BBD, UI, and server passed |
| UI bundle budget | Initial-size check passed; total **857.71 KiB > 850 KiB** failed |

The individual commands were `npm run -w @bluebubbles/<workspace> test/typecheck/lint/build` as
applicable, `(cd packages/rcs-sidecar && go test ./...)`, `(cd packages/rcs-sidecar/spike && go test
./...)`, `python3 packages/rcs-sidecar/ops/test_gator_rcs_refresh.py`, and
`node scripts/check-ui-bundle.mjs packages/ui/build`. The mandatory Keychain phase was
`npm run -w @bluebubbles/bbd test:keychain`. One BBD failure was runner setup, `spawn rg ENOENT`:
the pinned PATH omitted the installed ripgrep directory. Adding that directory and running only
`the test requester seam is not referenced by production modules` passed **1/1** without source
changes. The original aggregate failure remains recorded and is not retroactively marked green.

**Repair inventory, not implemented in this attempt:**

1. **Real pre-commit tooling defect:** `lint-staged.config.mjs` emits `cd ... && eslint ...`, but
   lint-staged 17.4.1 launches executable/argv without a shell. On this Mac, `/usr/bin/cd` ignores
   the remaining command tokens and exits successfully. A harmless direct invocation with
   `&& /usr/bin/false` as argv returned 0, confirming that the second command never ran. Fix the
   launcher and extend the existing regression with an invalid staged file; retain secret-first
   ordering, non-mutating lint, and index preservation. This explains the corrected FP-002 claim.
2. **Outdated checks/fixtures:** root RCS AST assertions still expect `runExclusive(...)` instead
   of the reviewed `runExclusive.run(...)`; the title guard counts mutually exclusive desktop and
   remote returns together. RCS upload fixtures need provider-epoch-qualified identities rather
   than weakening live admission. Reader/search fixtures need current constructor probes and the
   `message_summary_info` schema column. Configuration count expects 47 rather than 46 ordinary
   families; vault fixtures still expect recoverable passwords instead of the one-way verifier.
   Explicit daemon/server child-process inventories need the reviewed resolver, Terminal, host
   security-read, and signing-proof entries. Preserve their environment/command restrictions.
3. **Still require diagnosis/verification:** the OpenAPI inventory expects 120 paths but reports
   131; audit the actual additions rather than blindly changing counts. Helper-injector completion
   and transport lifecycle cases failed under short timing assumptions/real volume-probe overhead;
   these are not proven product bugs or resolved flakes. Use focused, observable completion after
   repair, not arbitrary sleep increases. Later assertions may expose further issues.
4. **Lint/source budget:** four intentional control-character rejection regexes trigger
   `no-control-regex`, and `rcsMapping.ts` has an unused import. Preserve the rejection semantics
   and global rules. Reduce UI output by at least 7.71 KiB without removing features or raising the
   approved 850 KiB limit; a safe modern-syntax minifier setting is a candidate, not a verified fix.

Private commands, per-phase before/after inventories, full logs, versions, and generated-output
hashes are retained at `/Users/munkle/github/BB/gator-fp003-20261002.C0z3Et`.
The source-build file inventory digests in `artifacts.json` are:

- BBD: 4 files, `a48cdd3b1bde0597942e774c620456252cc15ae04a66419a5447eaf38c4a3811`.
- UI: 45 files, `507036ccd7ad2295018cf41e7b6e0ea8b470f159474a78d37a63dc8e78a4a823`.
- Server: 4 files, `c5ab7180bb949f7933fd2861ae674c274c417e5f1765c1d9778d1972b6acd231`.

No package build/install, phone test, release action, reboot, credential rotation, or production
service change occurred. Temporary Keychain test items were cleaned up by their passing tests.
The tested review branch remains clean at the recorded SHA; this result is recorded only in the
active checkout's ledger. Original `master` and its staged changes were preserved. Repairs span
more than three files, so owner approval of the repair batches is the next step. A successful future
source pass still cannot close FP-003 until FP-031 and FP-032's remaining acceptance is complete.

**Approved repair and frozen source pass (2026-10-02): PASSED; live acceptance remains open.**
After owner approval, repairs were confined to the isolated review worktree and saved in three
local commits, without bypassing the secret or staged-lint hooks:

| Commit | Repair |
| --- | --- |
| `dff5a702` | Replace the ineffective shell-style staged-lint command with an argv-only Node launcher; verify valid staged code passes and invalid staged code is actually rejected while both indexes and unstaged contents are preserved |
| `8290aa51` | Reconcile existing fixtures/guards with reviewed RCS epochs, read schemas, password verifiers, REST-only group-photo actions, exact OpenAPI/child-process inventories, and observable helper completion; preserve security rules and existing deadlines |
| `6be39911` | Share 12 information-popup wrappers and nine static table headers; group shared Mantine modules to pass the unchanged JavaScript budgets without removing features |

The exact tested candidate is **`6be3991104a29b598fd803e9b543e99f84d578ef`**, tree
`1bc4417a03f00c830cb7f82388d97d7b158ac301`, on `review/fp-002-20261002`.
One uninterrupted **`npm run check` exited 0**, from **21:13:00.874 to 21:15:05.127 UTC**.
Before and after that command, the candidate was clean and its complete **1,095-file**
content/mode/link inventory was identical:
`5db8be4d165b6b9fdf4659e3d6cca9fd6533bf826d2310e5951f3a8dbef7c048`.
This is a new passing aggregate, not a combination of the earlier failed run and focused reruns.

| Check in that single aggregate | Result |
| --- | --- |
| Root tests | 251 passed, 0 failed, 1 skipped |
| Protocol / admin-contract tests | 41 / 58 passed |
| BBD unit tests | 3,551 passed, 0 failed/cancelled; count includes nested runner results |
| BBD real Keychain integration | 4 passed; unique throwaway services cleaned up |
| Desktop-shell tests | 95 passed |
| UI tests | 1,265 passed across 81 files |
| Go RCS / spike | RCS package passed using Go's valid test cache; spike has no test files |
| Python refresh helper | 9 passed |
| Formatting, typechecks, lint | Formatting and all five workspace typechecks/lint checks passed |
| Non-publishing source builds | BBD, UI, and server passed |
| UI JavaScript budgets | Initial **572.39 / 625 KiB**; total **849.89 / 850 KiB** |

The one root skip is the optional real sandboxed Electron `BrowserWindow` check: candidate-local
dependencies were installed with scripts disabled, so that checkout has no downloaded Electron
binary. No real-window opt-in was enabled. It is not evidence of packaged-app acceptance; the
separate FP-032 gate remains open. The final UI import graph has no static dependency cycles and
retains the twelve route/setup dynamic imports and separately lazy Socket.IO entry. The total
bundle passes with very little spare capacity; future UI changes still must meet the same limit.

Toolchain versions and the lockfile digest are unchanged from the failed attempt above and were
recorded again: Node **24.19.0**, npm **11.19.0**, Go **1.25.14** (`GOWORK=off`), Python
**3.14.8**, macOS **27.0.1 / 26A434** ARM64, Electron package **42.10.1**, TypeScript
**5.6.3**, ESLint **10.9.1**, Vitest **4.1.11**, better-sqlite3 **13.0.3**.
The runner explicitly included the installed ripgrep directory in PATH. No package/dependency
versions, security admission rules, global lint rules, or test timeout ceilings were loosened.

The exact command runner, full aggregate log, before/after inventories, repeated versions, original
checkout preservation proof, and individual generated-file hashes are retained at
`/Users/munkle/github/BB/gator-fp003-repair-20261002.DHDG7N`.
Source-build inventory SHA-256 digests from `artifacts.json`:

- BBD: 4 files, `78cec3d6c33a0beece4cb240ee9dfa1d17ca85c3d31ec92ec49bcbcb92d94bd0`.
- UI: 36 files, `34b7b8a42d80b4449ff17bfb9e8b0f24b16a725bbf14b3b60225e97f093217ae`.
- Server: 4 files, `9e96bc6574728775c8cc576fa39d7497627971fc0d9937eeb2225edcd93a067f`.

The review branch remains clean at the tested SHA; this result is appended only to the active
checkout's ledger so the tested snapshot is not rewritten. Original `master`, its existing staged
changes, and its source files were preserved. No merge, push, packaged-app installation, phone
test, credential rotation, reboot, or production-service change was performed in this repair pass.
**Remaining FP-003 requirement:** complete FP-031 and FP-032's recorded live acceptance gates;
this automated pass does not mark either of those items, or FP-003 overall, complete.

**Final verifier-fix source gate (2026-10-02, 22:00–22:02 UTC): PASSED.** The package checker needed
the two-file static-import correction recorded in FP-032. That subsequent code change was committed
as **`adcbae808372c86f8f1abd1abbeb65946616a696`**, tree
`b2e26af8042aafe01f4f4a8b426166904b57d4a6`, and then received its own single uninterrupted
`npm run check`: **exit 0**, **22:00:45.155–22:02:52.686Z**. Both complete clean **1,095-file**
inventories match, SHA-256 `ce17f8e3e6eb2c08aa7d17858ebcf242477c436990b5ed4f932d84de585f3030`.

Root tests now pass **256**, with **one** optional real-BrowserWindow skip because the explicit
graphical-test opt-in was unset. Protocol **41**, admin-contract **58**, BBD **3,551**, serial
Keychain **4**, desktop shell **95**, and UI **1,265 across 81 files** all pass. Go RCS passed from
its valid cache; the spike has no test files; all **nine** Python checks passed. Formatting, all
five workspace type/lint checks, all three nonpublishing source builds, and the unchanged
**572.39/625 KiB initial** and **849.89/850 KiB total** UI budgets passed. Versions and the lockfile
digest remain exactly those recorded above. No test was retried, disabled, or newly written for
this final gate.

Full logs, source inventories, toolchain versions, and generated-file inventories are retained at
`/Users/munkle/github/BB/gator-fp003-final-20261002.Z7btSA/`. The four BBD output files, 36 UI output
files, and four top-level desktop-shell output files have the same inventory hashes as the `6be39911`
gate above. The complete desktop output directory additionally contains 36 previously staged UI
files from local packaging; its **40-file** inventory is
`faca7f14fc34abcdb819e4b317cbbfc777d8b51609bdbeaea368e9390d5c2f9b`. This is source-build evidence,
not a new installed package. `/Applications/Gator.app` remains the exact `6be39911` artifact accepted
in FP-032. The isolated review branch is clean at `adcbae80`; no merge into dirty master, push,
phone build, Mac replacement, reboot, or production action occurred in this final gate.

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
the missing client evidence. `docs/archive/SECURITY_AUDIT_2026-07-30.md:509` recommended gating or throttling the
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

**Historical repository-admission update (2026-09-28):** Revision
`859636d6c9c6a1da42946e837705c5dbd2147f8d` is source-reviewed, built, Apple
Development-signed, manifest-pinned, and repository-admitted. Its independent formatted-message and
whole-message remote-delete source gates are enabled. Each live capability still requires that exact
artifact to authenticate; replacement installation and Mac/Samsung acceptance are not claimed here.
Broad `private_api`, generic mutation/event consumers, whole-chat or individual-part deletion, and
every FaceTime artifact and gate remain disabled. The preceding 2026-09-25 installed-artifact record
remains historical evidence rather than the identity of this newer repository candidate.

**Current-source clarification (2026-10-02):** The FP-002 snapshot instead pins Messages helper
`49514a1c4b4b1b273c0a3eab3bb329e8ed769465`, signed SHA-256
`4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3`.
POST-01 is the current authority for its independently gated commands and dated acceptance.
Its new ordinary-text path requires matching phone acceptance; historical checks are not a pass
for that new path.

**Repository pin update (2026-10-29):** The repository now pins the FP-006 Messages helper built
from `1881a5650d091b3e1fadfb3b9bbd4f119a32b66b` at its docs-only descendant
`7b5d0e16d784f88d3af0807e21fb5ef50234482f`, signed SHA-256
`7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938` (658480 bytes). It is not yet
packaged, installed, or live-tested; every FP-006 capability stays off by default. The
`49514a1...` record above remains historical.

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
fidelity and FaceTime behavior are unavailable. The legacy `/message/text` route retains its
untargeted AppleScript path; the separate `/message/imessage-text` route preserves the native
message identity only behind its narrow live gate. Neither is feature parity. Unsupported retained
helper-only route shapes still fail closed.

#### Exact route/action disposition

| Public route(s) | Server action(s) | Current disposition |
| --- | --- | --- |
| `POST /api/v1/message/imessage-text` | `send-narrow-plain-message` | Separately gated bounded unstyled text in an exact existing one-to-one iMessage chat. Requires durable deduplication, returns the actual native message UUID, and never falls back or retries an uncertain dispatch. Explicit AppleScript requests are unchanged. Matching ordinary-phone-send/reopen acceptance remains open in POST-01. |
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

Update 2026-10: Gator never wrote these accounts in `com.gator.server`, so 2.0.23 stopped those
Keychain calls, and the vault no longer keeps the pending/complete state either. Migration v14, the
strip that runs whenever the database opens, and the existing purge marker now carry the whole
cleanup; the state row is still written as `pending` for older releases after a rollback.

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

### FP-017 — Closed for remediation: historical no-group-icon boundary; restoration tracked in POST-01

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

**Superseding source note (2026-10-02):** The no-group-photo decision and evidence below apply to
the 2026-09-18 remediation boundary, not the current FP-002 snapshot. POST-01 subsequently admitted
separately gated exact-group JPEG/PNG photo set/removal commands and their current-client flow.
Their remaining group/device acceptance is deferred, not erased or marked passed by this review.
RCS group-photo mutation and server-side HEIC conversion remain unsupported.

At that historical checkpoint, no server-side HEIC or other image conversion was added. The
then-admitted Messages helper exposed no group-icon command, RCS group-icon mutation was explicitly
unsupported, and the retained compatibility route could not apply an icon.
Adding another decoder/converter would enlarge the image-processing and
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
  the older shared BlueBubbles Keychain namespace untouched. Update 2026-10: since 2.0.23 the
  cleanup makes no Keychain call, because Gator never wrote these tokens in `com.gator.server`.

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

**Owner deferral (2026-10-02):** The owner asked to leave this item for now while the source-access
decision is being worked out separately. A fresh authenticated visibility check still reported
`PRIVATE`. Leave repository visibility, licensing, welcome copy, and contributor instructions
unchanged pending that decision. FP-025 remains open and deferred; neither public publication nor
private-repository wording has been approved by this deferral.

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

### FP-029 — Closed: remove the group-icon test's timing assumption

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

- [x] Repeat the full BBD suite under normal conditions on a frozen candidate. The exact
      `6be39911` aggregate passed **3,551** BBD unit checks and **four** Keychain checks on
      2026-10-02, including the previously failing group-icon timeout case.
- [x] Repeat the full BBD suite under bounded increased concurrency on the same frozen candidate.
      On 2026-10-02, explicit **10-worker** test-file concurrency on this **10-core** Mac passed
      **3,551/3,551** unit checks, followed by **4/4** serial Keychain checks. The normal run used
      the default **9-worker** allowance. This is increased test concurrency, not a CPU-saturation
      or long-duration system-stress claim.
- [x] Determine whether the upload slot is released before the response or whether the test relies on
      a fragile timing assumption.
- [x] Record the diagnosis; do not simply increase delays without proving ownership behavior.

**Local closure (2026-10-02):** The one required loaded run used the exact clean `6be39911`
source and unchanged **1,095**-file inventory from the normal aggregate. All **198** existing unit
files ran; the formerly flaky stalled-group-icon case passed. Unit duration was **34.7 seconds**,
serial Keychain duration **0.78 seconds**, and the complete native-precheck/test/evidence sequence
**36.5 seconds**. There were zero failures, cancellations, skips, or retries. The native precheck
opened only an in-memory database; no dependency rebuild, app interruption, new test, phone action,
or synthetic CPU-load process was used. The RN session confirmed it was not measuring performance.
Evidence is retained at `/Users/munkle/github/BB/gator-fp029-loaded-20261002.iQj6A4/`. The later
verifier-only commit was retained on the review branch while this exact candidate was checked;
the branch was restored afterward and is clean at `adcbae80`. No original-checkout source or index
was changed by the run.

### FP-030 — Closed locally: isolate source during verification

**Priority:** Validation

**Finding:** During the first UI run, a guide source/component changed after the test process started.
The process rendered old text while the filesystem contained new text. The focused test and a later
full UI run passed 1,256/1,256.

After the plan:

- [x] Isolate the candidate from concurrent editors, using the owner-approved FP-002 workflow;
      other sessions may continue in the original checkout. This supersedes the earlier requirement
      to stop every editor on the machine.
- [x] Record `git status`, candidate SHA/tree, and complete source inventories before and after
      candidate verification; retain those records with the command and result.
- [x] Reject a verification run if its before/after source records differ, even if tests are green.

**Local closure (2026-10-02):** The isolated `6be3991104a29b598fd803e9b543e99f84d578ef`
candidate passed `npm run check` at **21:13–21:15 UTC** with identical clean before/after records
for **1,095** files, including content hashes, file modes, and symlink targets. Inventory SHA-256:
`5db8be4d165b6b9fdf4659e3d6cca9fd6533bf826d2310e5951f3a8dbef7c048`. Evidence and the runner are
retained at `/Users/munkle/github/BB/gator-fp003-repair-20261002.DHDG7N/`. The runner refuses a dirty
start and returns failure if source records change. Isolation and endpoint comparisons do not claim
continuous filesystem monitoring or detection of an intervening edit-and-revert. The later two-file
packaging-verifier correction has its own focused verification, not this earlier aggregate result.

### FP-031 — Test the supported client/server matrix

**Priority:** Blocker / Validation

**Finding:** Unit and structural tests prove intended remediation behavior, but several tests explicitly
assert that retired controls are absent. Passing them does not prove feature parity.

**Historical client constraint (2026-09-25):** The Samsung's production Gator install was Play-signed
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

**Current inventory checkpoint (2026-10-02):** The RN session's device preflight identifies Samsung
**SM-S938U1**, Android **16 / API 36**, ARM64, with `com.bluegreengatorapps.messages`
**0.1.58 / code 79**, installed by Google Play. Its exact previously recorded release/signing binding
is retained in the RN repository's `docs/DEVICE_01_PLAY_V79_DEVICE_PROOF_2026-09-29.md`; tonight's
preflight did not recapture signer or split-APK hashes. The current local Mac/dashboard is Gator
**2.0.15**, clean source `6be39911`, built **2026-10-02T21:27:20Z**, on Apple Silicon macOS
**27.0.1 / 26A434**. FP-032 records its exact installed artifact and the owner's normal-startup and
post-crash health observations. The application floor remains macOS **15** and the separately
admitted Messages helper floor **26**; this inventory does not prove the untested OS matrix.
Tonight's client checks are RN-owned, bounded synthetic-profile checks on the existing Play build;
no new phone build, normal-account reset, or real-recipient send is authorized by this checkpoint.
Earlier feature passes remain bound to their dated client/server artifacts. The matching updated
Android build and remaining current-pair feature acceptance are still open.

**Coordinated no-build phone checkpoint (2026-10-02):** The RN session recorded four narrow
synthetic-profile lanes on unchanged Play **0.1.58 / code 79**: observable unlocked V3 duplicate/repost
containment across ordinary process death with a fresh-delivery control; generic failed-message
persistence/deletion across offline restarts; older-server limited-repair preservation of a local
failed row; and the unsupported-backup explanation plus document-picker cancellation. The receipt
is in the RN repository's `docs/DEVICE_01_PLAY_V79_DEVICE_PROOF_2026-09-29.md`, anchor
`overnight-no-build-oct02`. These checks used a disposable profile and synthetic server, not the
live Mac or normal phone account. They do not prove matching updated-client/live-Mac acceptance,
direct encrypted-receipt inspection, locked-push behavior, real backup restore, or the broader
SEND/privacy parents. FP-031 remains open; the existing phone build's specific failures still
require their separately recorded fixes and acceptance.

The same RN evidence file's `overnight-send-oct02` receipt records the subsequent finite **three**
synthetic ordinary-send failures: active-chat notification suppression, private-content-free generic
notices while another chat/background was active, useful error detail surviving a verified offline
restart, and notice withdrawal when each failed bubble was deleted. It closes only SEND-01B's
ordinary-text restart requirement, not the wider SEND/privacy matrix or real-Mac delivery. The
documented automatic-retry-window attempt was not counted as a persistence pass. Final cleanup
revoked both batch credentials, removed the disposable profile and owned forwarding/test files,
restored DND, and left the normal account, Play app, USB wake preference, and timeout unchanged.
The 180-second wake keeper was stopped after testing and the Samsung lease released at **22:14 UTC**.
The server session did not claim the phone or start another test batch after that handoff.

The RN session subsequently obtained a second explicit Samsung reservation for one finite V3
tamper check, recorded at `overnight-v3-tamper-oct02` in the same evidence file. On unchanged v79,
three altered envelopes (authentication tag, authenticated principal metadata, and outer event type)
each reached the test receiver without producing a notification or offline message. The never-before-
delivered untouched envelope then produced one notification and one incoming message, with no REST
rehydration. This is narrowly bounded tamper-rejection evidence, not proof of valid cross-account,
wrong-key, expiry, downgrade, locked-push, or live-Mac behavior. The new disposable profile and
credential were removed/revoked, original device settings restored, normal app/account preserved,
and the wake keeper stopped before the lease was released again at **22:58 UTC**. PUSH-CRYPTO-01
and the broader FP-031 matrix remain open. No further phone build or Mac action was involved.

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
      require their additional live flags. Ordinary text may select the separate
      `supports_imessage_plain_text` helper route with exact native identity and no uncertain-send
      fallback; explicit/legacy AppleScript requests remain unchanged. Each admitted narrow mutation
      uses only its separate helper gate. Matching phone acceptance remains required. The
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

**Current installed-app checkpoint (2026-09-29):** The installed `/Applications/Gator.app` is the
local arm64 Gator 2.0.15 package built at `2026-09-30T00:06:23Z`, on macOS 27.0.1. Its metadata
records base source `75537204...` with `sourceDirty: true`; the exact reviewed helper and installation
evidence are in the ordinary-send checkpoint of
[`POST_REMEDIATION_PLAN_2026-09-18.md`](POST_REMEDIATION_PLAN_2026-09-18.md#ordinary-phone-send-identity-repair--2026-09-29-implementation-checkpoint).
This evidence is separate from the older September 19 artifact above.

- [x] Close only the dashboard window and reopen the exact installed app through Finder. The
      control tool reported `noWindowsAvailable` after closing, while the same app PID 51179 and
      listening daemon PID 51187 remained running. Local ping returned HTTP 200 both while the
      window was closed and after reopening; the dashboard rendered Gator 2.0.15 again.
- [x] Compare a fixed subset of **23** persisted non-secret configuration fields before and after
      window close/reopen: **unchanged**. Lock on startup, Find My on startup, Keep Awake, Start
      Minimized, and Hide Dock Icon were visibly off; Auto Start displayed Do Not Auto Start. No
      preference was changed. No secret, address, or private path was emitted as retention evidence.
- [x] Exercise the menu-bar tray's Open Gator action directly. The owner confirmed dashboard
      reopening through the actual tray action in the 2026-09-30 direct-tray checkpoint below.
      This is owner-observed acceptance; reopening through Finder did not substitute for it.
- [x] Verify the server side of one owner-approved local Full Restart. Both the renderer and native
      administrator confirmations were accepted. The app changed from PID 51179 to 63424; its owned
      daemon changed from PID 51187 to 63447, with the new app as its parent. Both old processes
      were absent. After the initial startup interval, local ping returned HTTP 200 and the local
      dashboard document returned HTTP 200 with `text/html`. All **23** selected persisted non-secret
      preferences were **unchanged**. The initial UI `procNotFound` and curl connection refusal
      occurred during process handover; the later process and HTTP checks establish server recovery.
- [x] Confirm the dashboard window is accessible and renders after Full Restart. Earlier
      `noWindowsAvailable` responses, including after Finder reopening, remain historical tool
      observations rather than proof of an application failure. Targeting the one running app by
      its displayed name, `Gator`, returned the actual **Gator Server** window and rendered 2.0.15
      dashboard. One subsequent full-path/name comparison succeeded for **both** selectors, with
      the same recovered app/daemon PIDs and local ping HTTP 200. The prior errors cannot therefore
      be assigned to a reproducible path-lookup defect. The exact visibility/activation cause and
      immediate automatic return timing were not isolated; this pass proves post-restart window
      access, not those stronger claims. No source repair, extra restart, or configuration change
      was needed. The read-only source audit also verified the installed main/daemon bundles match
      the local built bundles; a renderer child existed shortly after launch. No fixed renderer
      load-failure entry was found in the startup log.

No Android build, phone mutation, AMFI change, Mac reboot, manual helper reinjection, data reset,
crash injection, permission change, login-item toggle, or Keep Awake toggle was performed in this
bounded checkpoint. A fresh dashboard status refresh after the window investigation reported both
`imessage-availability-helper` and `private-api-helper-injector` **HEALTHY** through ordinary startup
policy. Overall status remains **UNHEALTHY / NOT READY**: `rcs-listener` is **DEGRADED** and
`rcs-sidecar` is **UNHEALTHY**. Window access and HTTP 200 do not resolve that separate RCS problem.
All unexercised lifecycle and permission cases below stay open; no full FP-032 or release completion
is claimed. The window investigation is closed at this bounded evidence level; direct tray use and
the remaining host behavior still need their own checks.

**RCS readiness investigation (2026-09-29; read-only):** The installed RCS child is running under
the current daemon. Its live desktop page reports saved pairing present but disconnected, with
**Session expired — re-authenticate**, **Browser session active: no**, and **Phone responding: yes**.
These are different boundaries: browser activity reflects Google Messages events, not Firefox's
sign-in state; the phone-response boolean can initially default to true on session resume, so the
display alone is not a fresh phone-response proof. A running child is also not proof of a usable
Google connection. Source classifies a failed bridge session as unhealthy and listener identity/
event-stream readiness separately; the visible fields alone do not isolate expired cookies from
another saved-session connection failure. No missing production implementation was established.

The existing owner-only `RCS-REFRESH/1` action is the recommended next recovery attempt. Its socket
is owned by the current user at mode **0600**, under the **0700** state directory, and is held by the
current daemon. The daemon reads the already-signed-in normal Firefox Google session internally
and refreshes the existing Google Messages connection, without caller-supplied cookies, unpairing,
or cache deletion. **At this read-only checkpoint, owner approval was pending; no refresh was
triggered and no cookies or session credentials were read during the investigation.** A successful
refresh acknowledgement alone would not close readiness: settled connection and service health must
be observed afterward. The RCS matrix and overall FP-032 stay open; Android build and AMFI work
remain deferred.

**Owner-approved RCS reconnect (2026-09-29):** One fixed `RCS-REFRESH/1` request was sent to the
existing daemon-owned socket after rechecking the current user's ownership and **0600/0700**
permissions. Its validated response was `{version:1,result:"applied",stale:false}`. Gator performed
the Firefox login read internally; no credential values were copied or displayed. A subsequent
fresh RCS page showed **PAIRED CONNECTED** and **Browser session active: yes**, with the earlier
session-expired panel absent. This closes the narrowly scoped saved-session reconnect attempt,
not message-delivery acceptance.

Fresh Home status checks reported `rcs-sidecar` and `rcs-refresh-ipc` **HEALTHY**, but
`rcs-listener` remained **DEGRADED** and overall status remained **DEGRADED / NOT READY**. The
Home table does not expose the listener's detailed reason; the current snapshots do not isolate
paused ingestion, pending paired-phone verification, or event-stream reconnection. That remaining
listener readiness warning needs its own bounded diagnosis. No second refresh, unpair request,
manual cache deletion, message send, phone mutation, restart, code repair, Android build, or AMFI
change was performed. The RCS live matrix and overall FP-032 remain open.

**RCS listener diagnosis (2026-09-29; no product changes):** Fresh dashboard checks still reported
the Google bridge **PAIRED CONNECTED**, `rcs-sidecar` **HEALTHY**, and `rcs-listener` **DEGRADED**.
The tracked and installed RCS executables both contain the older `phoneID` field but lack all four
new identity markers: `providerEpoch`, `ProviderEpoch`, `X-Gator-Provider-Epoch`, and
`gator-google-provider-epoch-v1`. Their raw file sizes were **13,901,778** and **13,821,488** bytes,
respectively. The tracked artifact's SHA-256 matches the manifest
(`3bb96d9b847835b7988b15b13cb11a64b467dada007aa9f2c4b41f3673405802`); the installed signed copy is
`bf291961b99b5e46244ff7d0c4f23d4dbf34b73df2674e9a8c5f1e102c3f6ee9`. A signing-related hash
difference alone is not the mismatch evidence. The missing mandatory JSON tag/header/domain,
the installed symbol table, and source history corroborate a source-to-executable gap: the source
added the new identity support in `56a58c506fed9fe8dabdec447edfa8802c4d480c`, but the admitted
executable does not contain it. Installed Go build metadata reports **go1.25.14 / darwin / arm64**.

The current reconciler requires a valid `providerEpoch` before opening the listener's identity
gate, whereas the sidecar health parser accepts that field being omitted. This is a strongly
supported explanation for connected/healthy sidecar plus blocked listener, not a direct observation
of the private live health-detail branch. Disabling optional history reconciliation does not bypass
the identity check. Bounded retained-file/live-log inspection did not expose a fixed listener or
identity-failure diagnostic; absence of those entries does not distinguish every degradation branch.
The temporary renderer-only **Show Debug Logs** filter was restored to its original off setting.

Recommended next implementation: rebuild the existing reviewed RCS Go source, update its native
artifact manifest, make a local Mac package, and replace the app with a fresh recoverable app/state
backup. Then check settled connection, listener health, and overall readiness. **At this diagnosis
checkpoint, implementation approval was pending.** No identity check was weakened, no credential/
session file was read,
and no refresh, unpair, cache deletion, message send, source repair, build, restart, phone mutation,
or AMFI change was performed during this diagnosis. FP-032 and the RCS matrix remain open.

**Owner-approved RCS rebuild/package (2026-09-29; installation pending at this checkpoint):**
The existing reviewed Go source was built with exact **Go 1.25.14**, pinned vendored dependencies,
`CGO_ENABLED=0`, `darwin/arm64`, `-trimpath`, and `-buildvcs=false`. No Go source or dependency pin
changed. The tracked replacement is **13,904,722** bytes, SHA-256
`bf0e8dbf0ec128158b4cfc2c14b17babef3201ddc43ab66e681850d34d5a7ce4`; all four previously missing
identity markers are now present. Its linker signature and ARM64 architecture were verified. Only
the RCS manifest's size, binary hash, and source-binary hash were updated; prior Messages-helper
changes in the dirty worktree were preserved. The superseded tracked RCS executable was retained
at `/tmp/gator-rcs-rebuild-20260929.sNUDl8/previous-tracked-gator-rcs` (temporary working copy, not a
durable whole-state rollback backup).

Required checks passed: **10** existing focused Go identity/epoch tests, **12** native-manifest
checks, and the complete local `package:smoke` packaging/signature verification. No test was added
and no broad suite was run. The build used exact **Node 24.19.0 / npm 11.19.0 / Electron 42.10.1**.
An initial Go-launcher checksum-verification failure was resolved by invoking the verified pinned
compiler directly; an initial npm child selecting 11.17.0 was resolved by correcting the scoped
build PATH. Neither issue required relaxed verification or dependency changes.

The verified candidate is `packages/server/releases/mac-arm64/Gator.app`, version **2.0.15**,
build time **2026-09-30T02:24:42.000Z**, base commit
`75537204bfe72da8740ad09544d9dc156bc77017`, honestly recorded as **sourceDirty: true**. Its sealed
RCS executable is **13,824,432** bytes, SHA-256
`d3cf7a5530c5f9b919fe58f4962b9666c11ddee4f16709624ddcc9401d25471c`, with all four identity
markers and the new tracked source hash bound in its manifest. The reviewed Messages helper is
byte-identical to the admitted `4e7a8f51...` artifact; it was not rebuilt or changed.

A read-only aggregate query found the live RCS cache has a phone marker but **no provider marker**,
with **25 conversations / 416 messages / 1 attachment entry**. Existing startup safety code will
clear this unscoped local cache when the new component establishes a valid pairing epoch. This
does not delete phone or Google Messages history, but local history must be fetched again and its
complete recovery is not assumed. **At this build checkpoint, separate owner approval for that
automatic cache reset had been requested and was pending.** No app replacement or restart occurred; the original daemon
PID **63447** still owns the refresh socket. A fresh stopped app/state backup must be taken before
any installation, and a saved session lacking a pairing UUID must not be repaired by inventing an
epoch or unpairing without further owner direction. Listener/overall live acceptance, FP-032, and
the RCS matrix remain open. Android work and AMFI changes remain deferred.

**Owner-approved RCS installation and readiness recovery (2026-09-29; scoped repair complete):**
The owner explicitly approved a fresh backup and the one-time local cache reset. The staged Mac
app matched the verified candidate across **486 files/links**, including bytes, file modes, and
link targets. Normal shutdown of the captured app/daemon/RCS PIDs **63424 / 63447 / 63461** was
confirmed before any state copy or app replacement. The stopped whole-state backup matched
**202 files/links**, all **9** copied SQLite stores returned immutable read-only `quick_check: ok`,
and the backup's owner-only outer directory remains **0700**.

The previous app and stopped state are retained together at
`/Users/munkle/Library/Application Support/gator-state-backups/rcs-identity-20260929.0406Ph/`
as `previous-Gator.app` and `server-state`. The backed-up RCS DB still contains **25 conversations /
416 messages / 1 attachment entry**. The verified candidate was installed by a reversible rename,
without overlaying the old app, weakening signature checks, invoking the production-only installer,
or changing OS security settings. The installed app again matched all **486 files/links**, passed
strict deep signature verification, and retained the exact sealed RCS SHA-256
`d3cf7a5530c5f9b919fe58f4962b9666c11ddee4f16709624ddcc9401d25471c`.

The new app PID **97851** owns the daemon PID **97858**, which owns the rebuilt RCS child PID
**97876**. **All 23 selected persisted non-secret preferences are unchanged**, including RCS
enabled. Startup established a canonical provider-ownership marker and performed the approved
local RCS cache reset; aggregate live counts were **0 conversations / 0 messages / 0 attachment
entries** after reset. No phone or Google Messages history was deleted, no pairing was discarded,
and no manual SQL deletion or replacement identity was used. Full local history recovery remains
unproven; the pre-reset cache is recoverable from the retained backup.

The original app's Google connection was already disconnected immediately before shutdown. After
installation the identity blocker was repaired and the listener became healthy, but the Google
connection still showed disconnected. One repeat of the previously owner-approved Firefox login
refresh was applied; the new daemon's owner-only socket returned
`{version:1,result:"applied",stale:false}`. A subsequent
fresh RCS page showed **PAIRED CONNECTED / Browser session active: yes**. Final Home refresh showed
**OVERALL: HEALTHY / READINESS: READY**, with `rcs-listener`, `rcs-sidecar`, `rcs-refresh-ipc`,
`imessage-availability-helper`, and `private-api-helper-injector` all **HEALTHY**. Local ping returned
**HTTP 200**. Credential values were not copied into commands or displayed. The generated vendor
tree was moved out of the checkout into the retained temporary rebuild directory, rather than
deleted; no new Go source, dependency change, test, or broad test run was introduced.

This closes only the rebuilt-RCS source-to-executable/install/readiness repair. It does **not**
close the RCS send/media/reaction/history matrix, FP-031 old-release DB upgrade proof, the FP-032
upgrade-without-clearing-data checkbox (this reset was intentional), or all FP-032 lifecycle checks.
No message was sent, phone app changed, Android build performed, or AMFI setting changed.

**Local permission/navigation checkpoint (2026-09-29; partial):** On the replacement arm64
Gator 2.0.15 built at `2026-09-30T02:24:42Z`, Settings → Permission Status → Refresh macOS
permissions returned **Full Disk Access: Pass / Accessibility: Fail / Contacts: Fail**. These
are the native probe's current results, not proof that every Gator process has or lacks access.
Accessibility is optional for best-effort Find My window hiding, not a basic-messaging readiness
requirement; no permission was granted merely to make the card green.

- [x] Exercise the installed permission-status refresh and observe all three results without
      requesting access or changing a system setting.
- [x] Exercise the existing **Open Accessibility settings** button. System Settings opened under
      Privacy & Security, with the visually observed title **Device Control and Data Access**.
      This records working dispatch and the actual destination; exact macOS-version-specific
      destination/label acceptance remains open rather than assuming a renamed pane from the URL.
- [x] Exercise the Full Disk Access shortcut in the later matching package below. At this earlier
      inspection, the shared card hid remedial actions for passing rows, so the button was not exposed.
      Existing access was not revoked to make a test control appear.
- [x] Resolve the missing direct Contacts, Automation, and Notifications settings shortcuts in
      source, as recorded in the implementation checkpoint below. At this live inspection, source
      provided shell links only for Full Disk Access and Accessibility; Contacts separately supported
      a local permission request, which was not used. Installed destination acceptance remains open.
- [x] Exercise tray **Open Gator** directly. The owner confirmed the action and dashboard return
      in the 2026-09-30 direct-tray checkpoint below. Earlier tool inspections did not expose the
      status item and returned `timeoutReached`; no speculative click, Finder substitution, or
      application-failure claim was used to close this check.

After returning to Home, a fresh **Refresh status** showed **OVERALL: HEALTHY / READINESS: READY**.
No permission toggle, Contacts request, login-item/Keep Awake change, restart, credential operation,
phone action, source repair, build, or test-suite run occurred. The broader permission, lifecycle,
FP-031, and FP-032 checkboxes remain open. This was live UI verification, not a claim of complete
host acceptance or an authorization to expand the shell-action allowlist without review.

**Owner-approved permission-shortcut implementation (2026-09-30; source complete):** The owner
approved adding Contacts, Automation, and Notifications shortcuts, keeping settings reachable after
permission passes, and using only focused checks. The macOS Permissions card now has a separate,
labelled group of **five** fixed shortcuts: Full Disk Access, Accessibility, Contacts, Automation,
and Notifications. They remain visible with passing or empty status lists. The live probe still
reports only its three supported statuses; no Automation or Notifications authorization result is
invented. The UI and walkthrough explicitly distinguish opening Settings from granting access.

The three new logical shell actions accept **no payload** and have **void results**, through the
existing trusted, closed Electron bridge. Contacts and Automation use the fixed security-pane
destinations `Privacy_Contacts` and `Privacy_Automation`; Notifications uses
`x-apple.systempreferences:com.apple.preference.notifications`. The latter identifier and URL-scheme
support are declared by Apple's locally installed Notifications Settings extension; this is mapping
evidence, not a GUI destination pass. Renderer-controlled URLs, permission grants, Contacts access
requests, new native probes, and remote Settings access were not added. Existing single-flight,
fixed-error, and focus-preservation behavior is retained.

Verification on the changed source: **58 selected UI/helper/transport/guidance tests passed**, with
**206 unrelated tests skipped**; **2 selected host-policy tests passed**. UI, server, and shared
admin-contract type checks all returned exit **0**. Changed-file lint passed when run separately
from each workspace; the initial combined invocation hit ambiguous parser roots, not a source
failure. `git diff --check` returned exit **0**. Existing keyboard fixtures were updated for the
five buttons; the complete browser suite was not run. No new test file, dependency, permission
change, installed-app replacement, restart, Android build, phone action, or AMFI change was made.

- [x] Implement the fixed missing shortcuts and keep all five reachable after access passes.
- [x] Verify source wiring, closed destinations, current statuses, and focused UI behavior.
- [x] Build/install a matching local Mac candidate and click all five shortcuts to record their
      actual System Settings destinations, without toggling access; see the installed checkpoint below.
      At the source checkpoint, the running RCS-repair package still predated these changes.

**Installed permission-shortcut acceptance (2026-09-30; scoped check complete):** The local-compatible,
ad-hoc arm64 Gator 2.0.15 package built at `2026-09-30T17:16:04Z` passed the full packaged-app verifier
and was installed at `/Applications/Gator.app`. Metadata records base source
`75537204bfe72da8740ad09544d9dc156bc77017`, `sourceDirty: true`, Node **24.19.0**, and Electron
**42.10.1**. The installed `app.asar` SHA-256 is
`a6bbf005720b71b1e90e5e3655a3ccfba2afed2e1ed08d14e9c4d5d1f9be3ef8`; this is a payload hash,
not a notarized release/archive identity. Candidate, staged copy, and installed app matched all
**486 files/links**, including bytes, modes, and link targets, and strict deep signature verification
passed. The admitted RCS executable and reviewed Messages helper hashes were unchanged from the
preceding installed RCS-repair package.

The exact old app/daemon/RCS processes **97851 / 97858 / 97876** were absent after normal shutdown,
before copying state. The private rollback directory
`/Users/munkle/Library/Application Support/gator-state-backups/permission-links-20260930.F9WWZq/`
retains the previous app as `previous-Gator.app` and stopped state as `server-state`. The state copy
matched **201 files/links**; all **9** copied SQLite stores returned immutable read-only
`quick_check: ok`. The backup outer directory and state directory are **0700**. No previous backup
was replaced. Installation used reversible renames, without overlaying application files or clearing
existing state. New app/daemon/RCS ownership was verified as **82946 / 82952 / 82967**.

Each fixed shortcut was clicked once in the installed app; settled System Settings titles were:

| Gator shortcut | Observed macOS 27.0.1 destination |
| --- | --- |
| Full Disk Access | Full Disk Access |
| Accessibility | Device Control and Data Access |
| Contacts | Contacts |
| Automation | Automation |
| Notifications | Notifications |

Some first captures preceded macOS completing the pane transition; a fresh capture established each
settled destination without repeating the click. The screen-control connection briefly closed and
then recovered; backup copies made the bundle identifier ambiguous, so remaining actions targeted
the exact installed path. No permission switch was changed. A final live refresh retained
**Full Disk Access: Pass / Accessibility: Fail / Contacts: Fail**, with all five shortcuts available.
Automation and Notifications were destination checks only, not invented native authorization probes.

After cold launch, Google initially showed **PAIRED DISCONNECTED** despite preserved ownership.
One previously owner-approved same-account Firefox refresh returned
`{version:1,result:"applied",stale:false}`. A later settled RCS page showed **PAIRED CONNECTED /
Browser session active: yes**; final Home **Refresh status** showed **OVERALL: HEALTHY / READINESS:
READY**, with the RCS listener/sidecar/refresh IPC and both reviewed-helper services healthy. Local
ping returned **HTTP 200**. **All 23 selected non-secret settings were unchanged**, as were RCS cache
generation, phone marker, and provider marker; the cleanup-required marker remained absent. Their
values were not displayed. No cache reset, unpair/re-pair, phone action, Android build, AMFI/SIP
change, Mac reboot, manual helper reinjection, release upload, or additional test-suite run occurred.

This completes the permission-status/direct-settings-link checklist item below and proves a bounded
same-version, different-build replacement preserving selected settings and pairing/cache identity.
It does not prove a versioned prior-release/database upgrade, every permission-grant workflow,
unattended cold-start Google recovery, or the remaining FP-032 lifecycle/client/release matrix.

**Controlled daemon-exit recovery (2026-09-30; scoped server pass):** On the same installed
`2026-09-30T17:16:04Z` package, one `SIGTERM` was sent only to its verified owned daemon PID
**82952**. The Gator app remained PID **82946**. The old daemon/RCS PIDs **82952 / 82967** exited,
and Gator automatically started replacement daemon/RCS PIDs **87337 / 87356**, with the expected
parent chain, within **6,344 ms**. The fixed startup-log classification records a code-zero daemon
exit and scheduled respawn. This exercises an unexpected graceful child exit, not `SIGKILL`,
transaction-crash consistency, or a repeated crash loop.

- [x] Verify one automatic replacement of an unexpectedly exited daemon while the app stays running;
      the replacement returned local ping **HTTP 200**.
- [x] Verify all **23** selected non-secret preferences and the RCS generation, phone, and provider
      markers remain unchanged; the cleanup-required marker is absent. The final comparison initially
      mixed plain-text output with structured baseline rows and reported false; a like-for-like
      structured comparison returned true for both settings and identity. No stored values were shown.
- [x] Verify the replacement dashboard is accessible. Initial captures showed a white window with
      no dashboard accessibility content. The local HTML and JavaScript returned **HTTP 200**, the
      document was complete with mounted content, and no fixed renderer-load failure was recorded.
      One manual **View → Reload** was attempted before explicitly raising the existing window
      exposed the rendered dashboard. No window/app replacement or source repair was needed.
      This proves post-respawn dashboard access, not its immediate automatic visibility or the
      exact cause of the earlier captures; it is not direct tray acceptance.

The settled RCS page remained **PAIRED DISCONNECTED / Browser session active: no**. Its display did
not establish an expired-cookie root cause. One previously owner-approved same-account Firefox
refresh, through the replacement daemon's validated **0600** socket under the **0700** state
directory, returned `{version:1,result:"applied",stale:false}`. A subsequent settled page showed
**PAIRED CONNECTED / Browser session active: yes**. Final Home **Refresh status** showed
**OVERALL: HEALTHY / READINESS: READY**, including the RCS listener/sidecar/refresh IPC and both
reviewed-helper services; local ping again returned **HTTP 200**. This is refresh-assisted RCS
recovery, not proof of unattended reconnect after daemon replacement. That boundary remains open.

No second daemon exit, hard crash, data reset, unpair/re-pair, credential disclosure, permission or
OS-security change, phone action, Android build, helper reinjection, app rebuild, or test-suite run
occurred. The existing app/state rollback backup remains retained. The combined lifecycle checkbox
below stays open for the unexercised cases; this bounded result does not close all of FP-032.

**RCS startup-recovery repair and installed acceptance (2026-09-30; scoped check complete):**
Source review found no automatic Firefox refresh on daemon startup, not proof of lost pairing or
broken cookie persistence. The supervised RCS control plane now waits **15 seconds** before checking
the saved session, with at most **three bounded readiness probes** and **one credential-refresh
attempt**. Only validated paired/disconnected `paired` or `failed` state permits that attempt.
Connected sessions are left alone; disabled, explicitly unpaired, invalid, or in-progress pairing
states cannot authorize a credential read. Recovery uses the existing server-owned Firefox reader,
mutation FIFO, and refresh coalescing. Explicit pair/unpair/manual reauth supersedes it. Child and
control ownership are rechecked inside the FIFO immediately before reading cookies; shutdown cancels
the timer and drains accepted work. No new credential transport, persistence, pairing, or Go/helper
change was introduced.

- [x] Implement the guarded startup recovery in the existing control owner. **Seven selected tests
      passed** (five new cases in the existing test file plus two existing serialization/coalescing
      cases). Backend type checking, changed-file lint, and `git diff --check` passed. A test-fixture
      uninitialized-variable type error was corrected; no broad suite or new test file was used.
- [x] Build, verify, and reversibly install the matching local-compatible ad-hoc arm64 Gator 2.0.15
      package, built at `2026-09-30T18:35:44Z`. This is the latest installed package at this checkpoint,
      superseding preceding package timestamps, not a production release or source freeze. Its
      separate packaged daemon matches the fresh build, SHA-256
      `d79f570aff4e600e0f9fa2d97f7d9d787d27850beaa124492527486c10ea09f6`;
      unchanged `app.asar` alone would not prove this server-code update. The RCS executable and
      reviewed Messages helper hashes are unchanged. Package verification, exact **486-file/link**
      candidate/staged/installed comparison, and strict deep signature verification passed.
- [x] Verify saved-session reconnection without an operator refresh on cold launch and after one
      unexpected graceful daemon exit. Cold launch used app/daemon/RCS PIDs **16082 / 16087 / 16098**.
      The app stayed PID **16082** while replacement daemon/RCS PIDs **16665 / 16679** appeared within
      **1,780 ms**, with verified ownership and the old children absent. Both settled RCS pages showed
      **PAIRED CONNECTED / Browser session active: yes** without an IPC/dashboard session refresh,
      cookie paste, browser reload, or re-pair. No automatic-refresh event was recorded: both live
      sessions connected normally, so the conditional fallback was tested in isolation, not exercised
      by a live Google rejection. These outcomes do not prove forced-expiry/outage recovery or that
      the new fallback caused the successful connections.

Before replacement, the stopped whole-state backup matched **217 files/links**, and all **nine**
copied SQLite stores passed immutable read-only `quick_check: ok`. The previous app and state are
retained at
`/Users/munkle/Library/Application Support/gator-state-backups/rcs-startup-20260930.NWEKOy/`
as `previous-Gator.app` and `server-state`. The copied inner directory initially had mode **0755**
under the private outer root; it was tightened and verified **0700** before installation. Both
backup directories remain owner-only. No earlier backup or existing application data was removed.

Final Home **Refresh status** showed **OVERALL: HEALTHY / READINESS: READY**, including all three
RCS services and both reviewed-helper services; local ping returned **HTTP 200**. All **23** selected
non-secret settings and the RCS generation/phone/provider markers remain unchanged, with no cleanup
marker. This closes the scoped implementation and these two unattended saved-session observations,
not all RCS feature acceptance, immediate automatic window visibility, or the combined lifecycle
checkbox below. No phone/Android work, OS-security change, manual helper reinjection, hard crash,
data reset, or release upload occurred.

**Auto Start and Keep Awake installed acceptance (2026-09-30; scoped checks complete):**
On the same installed local-compatible Gator 2.0.15 package built at
`2026-09-30T18:35:44Z`, the owner explicitly confirmed temporary enable/disable checks and restoration
of both initially disabled preferences. All four native administrator confirmations were accepted
for these requested changes. No source repair, rebuild, or automated test-suite run was needed.

- [x] Verify Auto Start creates and removes the fixed per-user startup file. Selecting **Start on
      Login** persisted `login-item`; `/Users/munkle/Library/LaunchAgents/com.gator.server.plist`
      parsed successfully and was an owner-held regular, non-symlink file with mode **0644**. Its
      label was `com.gator.server`, its sole program argument was the installed
      `/Applications/Gator.app/Contents/MacOS/Gator`, and `RunAtLoad=true` / `KeepAlive=false`.
      The UI reported **Startup file created for the next login**. Restoring **Do Not Auto Start**
      persisted `unset`, removed that exact temporary file, and reported **Startup file absent for
      the next login**. This proves startup-file creation/removal only: no login, `launchctl` bootstrap or
      bootout, logout, or reboot was performed, so actual next-login launch remains unproven.
- [x] Verify Keep Awake acquires and releases independently observed macOS power requests. Enabling
      the preference created exactly one `/usr/bin/caffeinate -i -m -s` child, PID **23819**, owned
      by daemon PID **16665**. The UI reported **Process running**; `pmset -g assertions` separately
      attributed **PreventUserIdleSystemSleep**, **PreventSystemSleep**, and **PreventDiskIdle** to
      that PID, with no display-sleep assertion from it. After disabling, the same child was absent,
      no daemon-owned caffeinate child remained, all three owned assertions were gone, and the UI
      reported **Disabled**. Other applications' power assertions were left untouched. This proves
      acquisition/release, not forced-sleep, lid-close, or every power-source behavior.
- [x] Verify restoration and final readiness. Both preferences are off again; all **23** selected
      non-secret persisted settings match the baseline. App/daemon/RCS PIDs **16082 / 16665 / 16679**
      remained running with the same ownership chain. Fresh Home **Refresh status** reported
      **OVERALL: HEALTHY / READINESS: READY**; local ping returned **HTTP 200**.

Direct tray **Open Gator** acceptance was still open at this checkpoint; the later owner-confirmed
direct-tray checkpoint below closes it. The preceding bounded inspection returned
`timeoutReached` for SystemUIServer and exposed no actionable tray item through Gator; keyboard
inspection did not expose it either. No speculative click or Finder substitution closes that case.
These two scoped passes do not close the combined lifecycle checkbox below, configuration-reset
acceptance, versioned upgrade proof, or all of FP-032. No message data or credential was removed;
only the temporary startup file created for this check was removed during restoration.
No phone/Android work, process restart, OS-security/permission change, or release work occurred.

**Restart via Terminal inspection (2026-09-30; historical finding, repaired below):**
The next bounded host check found a source/installed-behavior mismatch. The installed Logs page has
**Debug Actions → Restart via Terminal**; its renderer confirmation promises a Terminal window with
raw server logs. The confirmation was read and canceled with **No**; no restart was performed.
At that inspection, `packages/server/src/main.ts` instead mapped `restart-via-terminal`, `hot-restart`, and
`full-restart` to the same `app.relaunch()` / `app.exit(0)` function, with no Terminal launcher.
That installed `app.asar` main bundle had those same mappings and matched the local built main bundle,
SHA-256 `21b6b21cc1ef35142491e6f83d1817961a238f2423055c161bcb2a6d96e57c1b`.
That installed Logs asset retained the Terminal-window promise. The source tests then asserted the
relaunch alias; they did not prove a Terminal launch and were not rerun for that inspection.

- [x] Repair the manual Terminal control's runtime/promise mismatch and verify its installed process
      handoff, as recorded below. A second ordinary Full Restart did not substitute for this check.
      The action remains local-only and confirmed, preserves configuration/pairing, and launches the
      installed desktop app, not a headless daemon. Visual Terminal-output acceptance is tracked below.

This was an unfinished part of the existing FP-032 Terminal check, closed by the checkpoint below,
not a new feature number or an approved removal of wanted functionality. FP-004's remote-restart
retirement and FP-N04's automatic-Terminal-start disposition are separate from this manual local control.
At that inspection, the direct tray check remained open because the control tool did not expose
an actionable status item; its timeout is not proof of an application defect. No application-code
edit, rebuild, suite run, reset, logout, or reboot was performed;
local ping remained **HTTP 200** after canceling the dialog.

**Real Terminal restart implementation and installed check (2026-09-30; scoped Terminal check complete):**
The owner approved restoring the promised manual behavior, focused checks, a local build/replacement,
and one installed restart. The existing `restart-via-terminal` shell channel now opens a private,
one-use **0700** `.command` launcher in Terminal using a fixed bundle identifier. It takes no renderer
path, command, or credential input. Terminal must acknowledge readiness before shutdown starts. The
existing strict daemon shutdown protocol supplies a matching completed-service-stop receipt and
exact daemon exit; this reuses its stop-only phase, not any configuration-reset or privacy-erase
deletion/commit operation. Only afterward is a **0600** launch gate written. The script waits for the
original app PID to exit before launching the captured installed executable. The existing single-
instance lock is retained; concurrent Terminal requests share work, and competing restart/reset/erase
actions are fenced. Failures do not authorize launch and expose a fixed error rather than host paths.
The new app starts through `env -i` with a small non-secret environment, so an already-running
Terminal cannot pass unrelated credentials or Electron overrides to it. Quoted host paths, private
directory identity checks, bounded readiness/shutdown/parent-exit waits, an exclusive claim, and exact
one-use cleanup protect the handoff. The confirmation explains that settings/pairing remain intact
and closing that Terminal session may stop Gator. No remote restart or automatic Terminal-start
checkbox was added.

- [x] Verify the focused implementation. **Five selected tests passed**: three Terminal-handoff tests,
      one existing configuration-reset/restart wiring test, and one existing UI confirmation test.
      The cases cover failure-before-stop, incomplete shutdown/no release, quoted paths, one-use
      claims, inherited-credential removal, and the corrected warning. Server type checking,
      changed-file server/UI lint, and `git diff --check` passed; independent read-only review found
      no required changes. No broad suite or phone test was run.
- [x] Build, verify, and reversibly install the matching local-compatible ad-hoc arm64 Gator 2.0.15
      package, built at `2026-09-30T21:13:40Z`, base `75537204...`, `sourceDirty=true`, on macOS 27.0.1
      build 26A434. This supersedes the preceding installed package, not a release/source freeze.
      The **486-file/link** candidate/staged/installed comparison and strict deep signature check
      passed. The RCS executable and reviewed Messages helper hashes are unchanged.
- [x] Exercise one renderer/native-confirmed installed Terminal restart. Beforehand, app/daemon/RCS
      PIDs were **52356 / 52362 / 52377**. All three became absent; replacements
      **53657 / 53679 / 53695** formed one correct ownership chain. Exactly one installed Gator app
      remained, with an actual Terminal ancestor. The app and daemon shared a terminal device; both
      app stdout/stderr were attached to that device. This is a real Terminal-owned desktop launch,
      not the previous `app.relaunch()` alias or a standalone daemon substitute.
- [x] Verify preservation and readiness: all **23** selected non-secret settings and the RCS
      generation/phone/provider markers match the stopped backup, with no cleanup marker. A fresh
      Home **Refresh status** showed **OVERALL: HEALTHY / READINESS: READY**, including the RCS
      listener/sidecar and both reviewed-helper services; local ping returned **HTTP 200**. No
      `gator-terminal-*` launcher directory remained in the canonical per-user temporary directory.
- [x] Obtain owner confirmation that the new Terminal window visibly shows live Gator/server output.
      The owner answered **yes** to the visual-confirmation question on 2026-09-30. This is
      owner-observed confirmation, not agent inspection of Terminal. Computer control explicitly
      denied Terminal inspection: **Computer Use is not allowed to use the app 'com.apple.Terminal'
      for safety reasons.** No alternate selector, UI-control bypass, or
      Terminal scrollback read was attempted. Process ancestry and attached output streams are
      independently verified above; visible text is not claimed from those checks alone.

Before replacement, all **seven** observed old app-owned processes exited. The stopped whole-state
copy matched **218 files/links**, and all **nine** copied SQLite stores passed immutable read-only
`quick_check: ok`. The previous app and stopped state remain at
`/Users/munkle/Library/Application Support/gator-state-backups/terminal-restart-20260930.EtUwIA/`
as `previous-Gator.app` and `server-state`; both backup directories are **0700**. An ordinary
read-only comparison query returned SQLite file-open error **14**; the same immutable snapshot-read
mode used for integrity verification successfully compared the backup without changing its
permissions. Initial viewer capture/reconnect timed out and reset its kernel; one fresh-session
capture recovered access to Gator. These observations did not cause another app restart or a source
fix. Only the exact empty staging directory and this operation's one-use launcher artifacts were
removed; no message data, configuration, credential, or earlier backup was deleted. Direct tray,
actual next-login execution, reset, and versioned-upgrade acceptance remain outside this scoped check.
No Android/phone work, OS-security/permission change, helper reinjection, or release upload occurred.

**Direct tray reopening checkpoint (2026-09-30; scoped tray check complete):**
The owner approved the next bounded dashboard/tray check. A fresh inspection of SystemUIServer by
its exact bundle identifier returned `timeoutReached`; no actionable Gator status item was exposed.
The first close attempt safely declined to click because the incremental accessibility snapshot
omitted the close control. A full snapshot exposed the actual close button. Closing it preserved
the app and services, but inspecting Gator afterward exposed a newly created dashboard window.
That inspection reactivated Gator; it is not evidence of the tray's **Open Gator** action. The
source separately confirms that app activation can recreate a closed dashboard.

The dashboard was then closed using its freshly observed close button, with subsequent UI
inspection directed to Finder rather than Gator to avoid another activation. The previous dashboard
renderer exited, and no app-owned renderer remained. The same app/daemon/RCS PIDs
**53657 / 53679 / 53695** and ownership chain remained present; local ping returned **HTTP 200**.
Terminal was not inspected or closed. In response to the handoff asking for the actual Gator
menu-bar icon's **Open Gator** action, the owner confirmed **yes it does** reopen the dashboard.
This is owner-observed tray acceptance, not an agent-performed tray click or a Finder/Dock substitute.
Subsequent inspection found the rendered Gator 2.0.15 dashboard and one app-owned renderer, with
the same app/daemon/RCS PIDs and ownership chain. Local ping again returned **HTTP 200**, and a fresh
Home **Refresh status** reported **OVERALL: HEALTHY / READINESS: READY**. Both direct-tray checkboxes
are complete. The combined lifecycle checkbox, actual next-login execution, configuration reset,
and versioned-upgrade acceptance remain open. No app restart, source repair, build, test-suite run,
configuration change, reset, or phone action occurred.

**Little Gator tray artwork replacement (2026-09-30; scoped artwork check complete):**
The owner approved reusing the established Android notification artwork, building locally, and
reversibly replacing the installed app. Inspection found that the active tray PNG was still the
old speech bubble, despite the source comment describing a Gator silhouette. This was an artwork
mismatch, not removal of the tray or its working **Open Gator** action.

- [x] Replace only the consumed `packages/ui/public/tray-icon-dark.png` with the current Android
      app's existing `assets/notification/ic_stat_gator-xxxhdpi.png`, copied unchanged. It is a
      transparent **96×96** Gator silhouette, SHA-256
      `d7b8303e819927170521808cbc9044257fffcebbaf9082562112efc47be80f05`.
      Existing **18×18** macOS template-image handling remains unchanged. No new artwork, source
      feature code, Android change, or unused legacy icon-tree replacement was needed.
- [x] Build and verify the matching local-compatible ad-hoc arm64 Gator **2.0.15** package, built
      at `2026-09-30T23:06:57Z`, base `75537204...`, `sourceDirty=true`, on macOS **27.0.1 / 26A434**.
      `npm run package:smoke` exited **0**; packaged-app and strict deep signature checks passed.
      Source, package, and installed tray PNG hashes match the Android source exactly. Candidate,
      staged, and installed app inventories match across **486 files/links** and directory modes.
      Compared with the preceding installed app, only four file byte hashes differ: the outer
      executable, outer signature resource seal, build metadata, and tray PNG. The main/daemon
      bundles, reviewed Messages helper, and RCS executable are unchanged.
- [x] Replace the app reversibly without clearing state. All **seven** observed old app-owned
      processes exited after a normal signal, with no force kill. The stopped whole-state copy
      exactly matches **231 files/links**; all **nine** copied SQLite stores returned
      `quick_check: ok`. The prior app, prior tray PNG, and stopped state are retained at
      `/Users/munkle/Library/Application Support/gator-state-backups/tray-icon-20260930.kI4PfA/`
      as `previous-Gator.app`, `previous-tray-icon-dark.png`, and `server-state`. Backup root and
      state directory modes are **0700**. Only the exact empty staging directory was removed;
      no prior backup or user data was deleted.
- [x] Launch the exact installed app and verify preservation. New app/daemon/RCS PIDs
      **84252 / 84261 / 84275** form the expected ownership chain; all old observed processes are
      absent. The dashboard renders **2.0.15**; local ping returns **HTTP 200**. All **23** selected
      non-secret settings and the **three** RCS generation/phone/provider markers match the
      pre-replacement baseline; no cleanup marker is present. The first fresh Home status refresh
      reported **OVERALL: DEGRADED / READINESS: READY**: the optional
      `imessage-availability-helper` was **DEGRADED**, while RCS services and the reviewed helper
      injector were **HEALTHY**. After the startup interval, one deferred final refresh reported
      **OVERALL: HEALTHY / READINESS: READY**, including the availability helper and both RCS
      listener/sidecar services. No helper behavior or security setting was changed to obtain
      that recovery; it occurred through ordinary startup.
- [x] Obtain owner confirmation that the menu-bar icon visibly shows the little Gator rather
      than the speech bubble. The owner confirmed **looks great** on 2026-09-30. This is
      owner-observed rendered-icon acceptance, not an agent-performed tray inspection or a
      claim based only on matching installed asset bytes.

No new tests or test-suite run, helper rebuild, manual reinjection, Terminal inspection/closure, phone
action, credential operation, OS-security change, configuration reset, or release upload occurred.
This artwork change does not close the remaining combined FP-032 lifecycle or release gates.

**Actual Start on Login (2026-09-30; scoped check complete):**
The owner approved preparing one next-login check, with startup temporarily enabled and the original
off preference restored afterward. The agent will not log out the Mac. Baseline inspection of the
installed `2026-09-30T23:06:57Z` build found `autoStartMethod=unset`, no
`/Users/munkle/Library/LaunchAgents/com.gator.server.plist`, and no registered
`gui/501/com.gator.server` job. All **23** selected non-secret settings and the **three** RCS markers
match the retained `tray-icon-20260930.kI4PfA/server-state` backup above. App/daemon/RCS PIDs are
**84252 / 84261 / 84275**; the dashboard initially reported **HEALTHY / READY**.

Installed UI control did not reliably change the preference. Raising Gator exposed Settings in
the accessibility text, but subsequent images still displayed Home. A dropdown click and keyboard
selection left **Do Not Auto Start** unchanged; one keyboard dashboard-reload attempt did not resolve
the text/image disagreement. No application defect or successful reload is inferred from those tool
observations. Further blind selection attempts were stopped. Final read-only checks confirmed
`unset`, the startup file still absent, unchanged settings/RCS markers, the same process ownership
chain, and local ping **HTTP 200**. At that checkpoint, no startup preference or other configuration changed.

The owner then selected **Start on Login** and replied **done**. Read-only verification found
`autoStartMethod=login-item`, with only that one field changed; the other **22** selected settings
and all **three** RCS markers remain unchanged. The fixed startup file is owner UID **501**, mode
**0644**, regular, non-symlink, and one-link. Its only four keys have the expected values:
`Label=com.gator.server`, sole program argument `/Applications/Gator.app/Contents/MacOS/Gator`,
`RunAtLoad=true`, and `KeepAlive=false`. No environment or output-file destinations are present.
App/daemon/RCS PIDs and ownership remain **84252 / 84261 / 84275**; local ping returns **HTTP 200**.
At preparation, the job was not registered in that session, as expected for file-only next-login
reconciliation. Preparation passed, but did not itself prove actual automatic launch.

The owner subsequently reported being signed back in. Before any Gator UI inspection or app-launch
command, the first successful read-only process check found the installed Gator app at PID **487**.
The running `gui/501/com.gator.server` job names the exact installed executable and owns the same
PID **487**, proving automatic launch rather than relying on a parent PID alone. Its daemon is PID
**694**, parent **487**; the native RCS process is PID **729**, parent **694**. The prior app PID
**84252** is absent. The initial diagnostic attempt returned `spawnSync /bin/ps EPERM`; the subsequent
host terminal diagnostic succeeded without opening or restarting Gator. Only fixed job facts were
reported, not the raw launchd job/environment output. The owner was instructed to leave **Reopen
windows when logging back in** unchecked; that checkbox was not independently observed.

Post-login verification found the same installed build, `autoStartMethod=login-item`, the valid
fixed startup file, only that field changed among the **23** selected settings, and all **three** RCS
markers unchanged with no cleanup required. Local ping returned **HTTP 200**. The public
`/api/v1/health` endpoint also returned **HTTP 200** with `ok=true`; this is a liveness check, not a
fresh full service-readiness or paired-connected dashboard result. A computer-control attempt returned
**Computer Use was not approved to use Gator**. No alternate UI control or configuration mutation
was attempted to bypass that denial. At that checkpoint, restoration of the original off preference
through Settings required owner action before the saved value and startup-file removal could be verified.

The owner then selected **Do Not Auto Start** and replied **done**. Read-only verification found
`autoStartMethod=unset` and the exact startup file absent, including no dangling symlink at that path.
All **23** selected settings now match the retained original backup; all **three** RCS markers remain
unchanged with no cleanup required. The same single installed Gator app, daemon, and native RCS
processes remain at PIDs **487 / 694 / 729**, with their ownership chain intact; the installed build
is unchanged and local ping returns **HTTP 200**. The current-session startup job remains running
and still owns app PID **487**, as expected: removing its file disables the next login, not the
already-running app. No job unload, app restart, UI control, or configuration write was performed
by the agent. Automatic login launch and restoration of the original off preference both passed.

- [x] Have the owner select **Settings → Auto Start Method → Start on Login**; verify the saved
      preference and fixed owner-held regular, non-symlink, one-link startup file before asking for logout.
      Require label `com.gator.server`, the exact installed executable as the sole program argument,
      `RunAtLoad=true`, `KeepAlive=false`, and no unexpected environment/output destinations.
- [x] Complete the owner logout/sign-in handoff without an agent-initiated app launch. The owner
      reported being signed back in; the requested **Reopen windows when logging back in** checkbox
      state was not independently observed. Automatic launch is independently proven by job ownership.
- [x] After sign-in, inspect processes and label-scoped launchd facts before any Gator UI inspection or
      `open` command; the control tool can launch an absent app. Require the job PID to match the running
      installed app PID, then verify its daemon/RCS ownership, one health check, and preservation.
      Emit only fixed launchd facts, never the full job/environment output. Login startup does not
      promise a Terminal window. Job/app PID equality, daemon/RCS ownership, preservation, and public
      liveness passed; full dashboard readiness was not rechecked because UI access was denied.
- [x] Restore **Do Not Auto Start** and verify `unset`, the exact startup file absent, and unrelated
      settings/RCS markers unchanged. Do not bootstrap/boot out the job: disabling affects the next
      login, and unloading the current session's job could stop the healthy app.

No build, test-suite run, agent-initiated app/daemon restart or login/logout, launchctl bootstrap/bootout,
phone action, credential operation, or OS-security change occurred. The owner performed the sign-in
handoff and restored the preference. This scoped Start on Login check is complete. The combined FP-032
lifecycle, configuration-reset, and versioned-upgrade gates below remain open.

**Configuration-reset recovery review (2026-09-30; read-only review checkpoint):**
The owner approved reviewing reset scope and recovery before any destructive reset. Source review
confirms that **Reset App**, not **Erase All Local Gator Data**, deletes exactly `config.db-wal`,
`config.db-shm`, `cursor.json`, and `config.db`. The database deletion removes more than preferences:
the password verifier and encrypted credential records, phone/device authorizations and push
registrations, webhooks, scheduled messages and their attachment payloads, saved client themes/settings,
backup-run history, and deletion-observation/migration records are also lost. The separate RCS pairing
session/cache, idempotency databases, generated certificates, imported keys, logs, message exports,
Apple Messages data, and macOS Keychain data key are not reset targets. Retained pairing files do not
mean RCS remains enabled after first-run defaults are restored.

The installed **2.0.15** build at `2026-09-30T23:06:57Z` has the same main-bundle bytes as both the
local built main and the retained previous app. Its four reset targets and trusted native confirmation
are present. The reviewed flow requires native confirmation, suppresses daemon respawn, waits for
utility-child exit, validates regular single-link targets, deletes the exact files, then relaunches.
That child-exit gate is not a substitute for proving all application processes and state handles are
closed before an offline whole-state backup or restore.

Read-only inspection of `tray-icon-20260930.kI4PfA/server-state` found **231** regular owner-held,
single-link files, no symlinks or unsafe entries, and private **0700** backup/state roots. All **nine**
SQLite stores passed immutable read-only `quick_check`; none had a nonempty WAL, so this inspection
did not omit pending WAL transactions or create coordination files in the retained backup. The
configuration DB and cursor are safe regular files; the absent configuration journals are expected
for this stopped copy. Its RCS session is a regular single-link owner-held **0600** file.

Selected live and retained table counts match: **1** notification device, **32** device-credential
records, **0** webhooks, **1** saved scheduled-message record with **0 pending/sending**, **1** client
backup, **0** message-backup run records, and **4** deletion observations. These are counts, not
record-content equality or proof that the older backup captures all recent state. The exact Gator
Keychain data-key metadata lookup succeeded without reading or displaying the key. Key presence and
database integrity do not prove credential decryption or a successful restore. Local ping remains
**HTTP 200**; no fresh full dashboard-readiness result is claimed.

- [x] Review reset deletion/retention scope, installed main-bundle identity, existing backup structure
      and database integrity, and the same-account Keychain dependency without changing live state.
- [x] Obtain explicit approval for one live reset-and-restore drill with a fresh stopped whole-state
      backup and retained matching app artifact. Inventory startup/watchdog jobs, verify no processes,
      state handles, or transient runtime entries remain, and include every discovered SQLite store.
      Protect public ingress during first-run/reset recovery and separately cover configured external
      certificate/key paths. The older backup is retained as fallback, not substituted for a fresh copy.
- [x] Exercise the installed **Reset App** confirmations, verify first-run setup without a full-data
      erase, then stop the app and preserve reset state before publishing a verified restoration copy.
      Never merge into live state or delete/replace the Keychain data key. Require recovered credential
      hydration/authentication, original settings, RCS preservation, and enabled-service readiness before
      closing reset acceptance. App-control access was denied in the preceding checkpoint; owner clicks
      are required unless that access is restored through the normal permission path.

At this read-only review checkpoint, no configuration reset, app stop/restart, file restoration/copy,
UI control, secret-value read or credential write, build, test-suite run, new test, phone action,
ingress change, or OS-security change occurred. Only this evidence ledger was updated at that
checkpoint; the subsequent scoped reset
acceptance is recorded below, while aggregate FP-032 remains open.

**Owner-approved live reset preparation (2026-09-30; backup verified before owner reset):**
The owner approved one fresh-backup → **Reset App** → same-account whole-state-restore drill.
Preflight confirmed **23** selected non-secret settings, **three** RCS markers, no cleanup marker,
no pending/sending scheduled messages, no configured external certificate/key paths, startup off,
Keep Awake off, built-in public tunneling/TLS off, and only loopback Gator listeners. Production
scheduling uses `config.db`; the separately retained scheduled-send idempotency database is not the
scheduled-message repository. Tailscale Serve reported no direct mapping to the local Gator port.
The only matching loaded user jobs were the current-session app job and the dedicated staging tunnel.
One unrelated NordVPN system plist was unreadable and was neither altered nor claimed inspected.

Only `gui/501/com.munkledata.gator-caddy-tunnel` was temporarily disabled and booted out. Its exact
owner-held **0600** plist remains unchanged. The old SSH PID **494** is absent; the job is absent and
its override now reports **disabled**. Public staging ping returns **HTTP 502**, while production
ping remains **HTTP 200**. No Caddy configuration, production process, or Tailscale connection was
changed. The first status checker incorrectly expected `true/false` instead of this host's
`enabled/disabled` wording and observed removal before it settled; read-only diagnosis established
the actual disabled/absent state before any app stop. Original override presence/value was not
captured reliably; restoration will explicitly restore the prior loaded/running staging service
only after recovery checks pass. Ingress stays disabled across login until deliberately restored.

One normal signal stopped the installed app at PID **487**; all **six** observed bundle processes
**487 / 685 / 687 / 694 / 729 / 732** exited without force kill. The first immediate handle gate
returned **Stopped-state open-handle gate failed** and prevented copying/publication. Subsequent
independent checks found no bundle processes, open state handles, or transient runtime entries;
the exact initial handle cause was not retained and is not inferred. Those settled gates were
required again before copying and publication, and the state-root identity stayed unchanged.

The verified fresh backup is retained at
`/Users/munkle/Library/Application Support/gator-state-backups/config-reset-20260930.a54dCL/`,
with **0700** backup and `server-state` roots, matching `Gator.app`, and a private **0600**
`recovery-checkpoint.json`. The stopped source and copied state match across **234** regular files
and directory modes; all **nine** inventoried SQLite stores passed immutable read-only `quick_check`
with no nonempty WAL omitted. The copied state remained unchanged through validation. Its normalized
inventory SHA-256 is `b4d85bd603b8b322c53b26cb1611ce0302198be6298aa7bd5e482e37c5604256`.
The retained app matches the installed `2026-09-30T23:06:57Z` artifact across **486 files/links** and
directory modes; inventory SHA-256 is
`01808d6cfc20157347dd0cdc5e28ff905afd411c3994978224d7ea93c2faef04`.
Older backups remain untouched. These are local inventory identities, not release archive hashes.

- [x] Isolate only staging ingress, stop Gator normally, prove the stopped-state gates, and publish
      an exact fresh whole-state backup plus matching app artifact after database integrity checks.
- [x] Have the owner open the installed app, select **Settings → Danger Zone → Reset App**, and
      accept both reset confirmations. Do not choose **Erase All Local Gator Data**. Stop at first-run
      setup without entering a new password or completing setup; independently verify the reset facts.
- [x] Preserve reset state, restore the fresh backup while stopped, verify preservation and owner-
      reported health/readiness, restore only the dedicated staging tunnel under the explicitly
      approved ordering exception, and confirm existing-phone authentication plus staging/production
      reachability. Keep all recovery copies afterward.

At this preparation checkpoint, Gator was stopped and staging ingress was temporarily disabled.
No reset, first-run setup, restoration, secret-value read, credential change, native-helper
rebuild/reinjection, test-suite run, new test, phone mutation, OS-security change, or
production/Caddy modification occurred. App-control
access remained denied; the owner performed the subsequent UI confirmations. This checkpoint records
preparation only; the actual reset and restoration are recorded below.

**Actual Reset App and stopped restoration (2026-09-30; restoration checkpoint before live acceptance):**
The owner reported completing both **Reset App** confirmations. Independent read-only checks at
`2026-10-01T02:12:37Z` verified first-run setup required, an empty password, the shared-password
verifier absent, startup unset, RCS disabled, and zero rows in all six reset-owned tables checked:
devices, device credentials, scheduled messages, webhooks, client backups, and message-backup runs.
The three separate RCS markers and pairing-session file were preserved. No new setup/password was
entered and **Erase All Local Gator Data** was not used.

An initial expectation that the deletion-observation table would stay empty was contradicted by
four rows. Investigation established that all four observation timestamps were newer than both
the retained backup observations and backup preparation. Startup composes the Apple Messages read
path even during first-run setup; its watcher records current **Recently Deleted** observations
before filtering event fanout (`backend.ts`, `composeReadPath.ts`, `IMessageListener.ts`, and
`DeletionObservationStore.ts`). These were newly reconstructed observations, not retained reset-owned
credentials. The corrected reset check passed; no product-code change was required.

One normal stop ended the reset app and all five observed bundle processes at
**13945 / 13947 / 13948 / 13951 / 13968**, without force kill. After confirming no state handles or
transient runtime entries remained, the fresh backup was copied into a new private restoration
stage. All **nine** staged SQLite stores passed immutable read-only `quick_check`, without omitting
nonempty WAL transactions. The reset state was preserved exactly as **237** files at
`config-reset-20260930.a54dCL/reset-state`; the staged **234**-file backup was then published at the
absent canonical state path. No restore was merged into existing live state. The restored inventory
matches the fresh backup identity recorded above, and the retained backup remains unchanged.
Private roots remain **0700** and the recovery receipt **0600**; all recovery copies are retained.

The unchanged installed app was relaunched normally. Bounded recovery checks at
`2026-10-01T02:21:53Z` passed: **23** selected settings, **three** RCS markers, all **32** credential-
authority records (excluding mutable last-used timestamps), the shared-password verifier, and the
encrypted credential records match the fresh backup. Reviewed table counts also match. The app
**16686**, daemon **16694**, and RCS process **16708** have the expected ownership. Local ping is
**HTTP 200** and unauthenticated server-info is **HTTP 401**. No reviewed vault-failure marker appeared
in the **238** new startup-log bytes; this is supporting evidence, not proof that every encrypted
secret has been decrypted. Ping is liveness only; neither ping nor unauthorized rejection proves
full enabled-service readiness or positive phone authentication.

- [x] Independently verify the owner-performed reset and first-run facts without completing new setup.
- [x] Preserve reset state, restore the exact fresh whole-state backup while stopped, relaunch the
      matching installed artifact, and verify bounded settings/credential/RCS preservation and ownership.
- [x] Obtain a fresh owner **Home → Service Status → Refresh status** result and establish required
      enabled-service readiness within the owner-report/source-inference scope recorded below.
      Under the owner-approved ordering exception, restore only the dedicated staging tunnel,
      confirm normal authentication/reconnect with the existing phone without replacing its
      credentials, and verify staging/production reachability before closing reset recovery acceptance.

At this restoration checkpoint, staging ingress remained disabled/unloaded and its public ping was
**HTTP 502**; production ping remained **HTTP 200**. The same-account Keychain data key was neither
read nor changed. No production process/Caddy change, native-helper rebuild/reinjection,
OS-security change, new test, test-suite run, phone action, or source-code change occurred through
this restoration checkpoint. Gator was running again, but
app-control access remained denied, so the owner supplied the subsequent dashboard result. Positive
phone authentication, enabled-service readiness, staging resumption, and reset acceptance were still
pending at this checkpoint; the final scoped acceptance below resolves them. Aggregate FP-032,
versioned-upgrade, and hard-crash acceptance remain separate unproven gates.

**Owner dashboard follow-up (2026-09-30; healthy reported before phone authentication):**
In response to the request for **Home → Service Status → Refresh status**, the owner reported
**healthy**. This is owner-reported dashboard evidence: exact Overall/Readiness values and individual
rows were not separately supplied, and denied app-control access was not bypassed. It is not an
independently captured full health response or a claim that every stored secret has been decrypted.
A bounded read-only check at `2026-10-01T02:33:44Z` confirmed unchanged staging plist identity,
the exact staging job still disabled/absent, retained app/daemon/RCS ownership, local ping **200**,
unauthenticated server-info **401**, public staging **502**, and production ping **200**.

- [x] Record the owner's fresh healthy dashboard report and recheck isolation, liveness, and
      unauthorized-request rejection without changing services or credentials.
- [x] Obtain owner approval to adjust the recorded authentication-before-ingress order: reopen only
      the dedicated staging tunnel for one normal existing-phone reconnect, and re-isolate on
      authentication/readiness failure. Complete that authentication check without exporting phone
      credentials, creating replacements, changing the saved phone URL/account, or extracting a
      local-admin capability. Production remains untouched; aggregate FP-032 stays open.

**Reset-recovery acceptance (2026-09-30; scoped Reset App and restoration complete):**
The owner explicitly approved reopening only **gator-next** for one normal phone reconnect, with
re-isolation on failure. An initial preflight stopped with **Exact staging SSH command gate failed**
before any enable/bootstrap: the checked argument omitted the saved remote-loopback binding prefix.
Inspection confirmed `127.0.0.1:2284:127.0.0.1:1234`; the check was corrected, not the plist. Only
`gui/501/com.munkledata.gator-caddy-tunnel` was then enabled and bootstrapped. Its unchanged **0600**
plist launched `/usr/bin/ssh` at PID **21694**. Staging ping became **200**, unauthenticated staging
server-info remained **401**, and production/local ping remained **200**.

The connected, unlocked Samsung retained **Gator 0.1.58 / version code 79**. One ordinary foreground
of its existing installed app, with a wake request, produced fresh successful authentication:
the sole unrevoked credential linked to the retained registered phone gained a new Unix-ms last-used
time **174 ms** after foregrounding. Exactly **one of five** active credentials recorded use during
the reconnect window. The source writes that timestamp only after a presented bearer matches its
one-way verifier and is not revoked (`DeviceCredentialStore.ts:251-266,412-420`); this is positive
authentication evidence, not cached-chat or public-ping evidence. All **32** credential-authority
records, excluding mutable last-used timestamps, and the shared-password verifier still match the
fresh backup. No password/bearer/Keychain data key was read or exported, no private phone store was
read, and no credential was issued/revoked or saved phone account/URL changed. A specific HTTP
operation's success and exercise of every unused stored secret are not separately claimed.

The owner reported refreshed dashboard **Healthy**. Reviewed health aggregation sets
`ready=false` only with **Degraded** or **Unhealthy**, and the two dashboard badges use that same
result (`adminOperations.ts:77-109,1488-1525`; `ServiceHealthPanel.tsx:87-92`). Required-service
**Ready** therefore follows from the owner's Healthy report. This is an explicitly source-derived
inference, not an independently observed Ready badge or captured per-service health response.
Final bounded checks at `2026-10-01T03:24:02Z` passed: **23** selected settings and **three** RCS
markers still match the fresh backup, installed app/daemon/RCS ownership is retained, the exact SSH
tunnel is running, staging/local/production ping is **200**, and unauthenticated staging server-info
is **401**.

- [x] Accept scoped configuration-reset recovery: actual first-run reset, verified stopped whole-
      state restoration, credential/settings/RCS preservation, owner-reported health with the
      reviewed readiness inference, positive existing-phone authentication, and exact staging recovery.
- [x] Retain the fresh backup, matching app, preserved reset state, and private recovery receipt.
      No recovery material was deleted; production/Caddy, OS security, native helpers, and unrelated
      services were unchanged. No rebuild, new test, or test-suite sweep was required for this step.

This closes only the **Reset App / same-account restore** drill. Aggregate FP-032 remains open for
the separate versioned-upgrade and genuine hard-crash gates; local ad-hoc behavior is not release
notarization or production-artifact acceptance.

**Genuine daemon hard-crash check (2026-09-30; RCS recovery failed, manually recovered):**
The owner approved one real daemon crash and recovery check, with a fresh stopped whole-state
backup and protected staging. Preflight confirmed the exact owned app/daemon/RCS chain, no queued
or sending scheduled work, no configured external certificate/key paths, startup/Keep Awake off,
loopback-only Gator listeners, no direct Tailscale Serve mapping to port 1234, and FileVault on.
An additional matching launchd label was the ordinary macOS application job for the verified app,
not another watchdog; its ownership was reviewed before any stop. Only the exact dedicated staging
tunnel was disabled/booted out. Production remained **200** while staging intentionally became **502**.

The fresh private recovery directory is
`/Users/munkle/Library/Application Support/gator-state-backups/daemon-hard-crash-20260930.JicseY/`.
Normal shutdown ended all original installed-bundle processes **16686 / 16689 / 16690 / 16694 /
16708 / 16710**, with no open state handles or transient entries before copying. Its stopped
`server-state` matches **234** regular files and **34** directories; all **nine** inventoried stores
passed immutable read-only `quick_check`, with no nonempty WAL omitted. The retained **486**-file/link
`Gator.app` matches the unchanged installed `2026-09-30T23:06:57Z` build. State inventory SHA-256 is
`319094baac5a06581d58339fabc5c0ef8072b5ed0d8cce8b67bb2b00a904ef8a`; app inventory remains
`01808d6cfc20157347dd0cdc5e28ff905afd411c3994978224d7ea93c2faef04`. Private roots are **0700**
and `crash-recovery-checkpoint.json` **0600**. Earlier reset/recovery copies were retained untouched.

The same app was relaunched at **25383 → 25389 → 25402** and its process/port/socket ownership
reverified. At `2026-10-01T03:57:34.574Z`, exactly one operator command **`kill -KILL 25389`**
targeted the owned daemon, not the app or RCS child. This actual signal is the hard-crash proof;
Electron's separately recorded exit code **9** is not substituted for it. The app remained **25383**,
the old daemon exited, and replacement daemon **25626** was observed under the same app within
**737 ms**. The fixed startup classification recorded **500 ms** backoff, attempt **1**.

Automatic full process recovery **failed** within the **45,188 ms** observation window. Old RCS
**25402** survived with parent **1**, still holding **127.0.0.1:8099**; no live owned RCS replacement
was present at the final observation. The stale refresh-socket entry was automatically replaced
with a different inode and retained owner **501 / 0600** permissions. Local ping was **200**, but
that did not make the missing RCS replacement healthy. Source review of that build confirmed the
native RCS process had no parent-lifetime/EOF guard: it waited for signals or HTTP listener errors;
a new child could not bind
the old orphan's occupied port. No manual cleanup occurred before recording this failure, and no
second operator crash signal was sent. The aggregate lifecycle checkbox remains open.

Read-only post-crash integrity checks passed for **seven** live databases, including all four
server stores. Chromium **DIPS** and **SharedStorage** returned **database is locked (5)**, not a
corruption result. Manual recovery then normally stopped app **25383** and sent **SIGTERM** only
to the exact reverified orphan **25402**. The post-crash state was copied while all installed
processes, state handles, and transient entries were absent. Its first publication gate failed with
**Post-crash evidence changed during validation**; the exact failed subgate was not retained, so no
cause is inferred. Fresh independent checks found no processes/handles and byte-identical source
and staging state. All **nine** stopped copied SQLite stores then passed immutable checks; source
and copy stayed unchanged through the revalidated publication gates. No unsafe copy was published.

The verified **234**-file / **34**-directory post-crash state is retained as `post-crash-state`,
inventory SHA-256 `dc8cd508b85b1edcf9a282a3b223a5f10f6a5f0bf7a1385c7537a450d82ea3de`.
All **23** selected settings, **32** credential-authority records (excluding mutable last-used
timestamps), password verifier/encrypted credential records, and **three** RCS markers still match
the fresh pre-crash backup. Canonical state was neither reset nor restored; no credentials or
Keychain data key were created, deleted, exported, or replaced.

The unchanged app was manually relaunched at **26662 → 26668 → 26682**. All failed-trial processes
are absent; one RCS process owns the sole loopback port, and its refresh socket remains owner-safe.
Local ping is **200**, unauthenticated server-info **401**, and production ping **200**. At this
checkpoint staging remains disabled/absent with public ping **502** until the owner refreshes full
Home service status; denied app-control access was not bypassed. Manual service recovery does not
convert the failed automatic recovery into a pass.

- [x] Preserve a fresh matching app/state backup, isolate staging, and exercise exactly one genuine
      daemon SIGKILL with fixed process/respawn evidence; record the observed RCS orphan failure.
- [x] Restore the normal app/daemon/RCS process chain safely, retain verified post-crash evidence,
      and confirm database/settings/credential/RCS-marker preservation without resetting or
      restoring canonical state.
- [ ] Obtain fresh recovered dashboard health/readiness and restore only the original staging tunnel;
      retain production reachability and all recovery material. This verification is now tracked
      against the repaired local build below; no original-build dashboard pass is inferred.
- [x] Repair native RCS parent-loss handling, rebuild the verified native payload/manifest and local
      app, then pass one repaired-build hard-crash check. Implemented scope: an explicit existing stdin
      lifeline, native EOF handling armed before blocking startup, immediate admission close,
      and a short independent exit deadline. The reviewed implementation retains the listening port
      through session cleanup to prevent simultaneous old/new writers. Preserve normal graceful
      shutdown and standalone mode. Owner approval and the repaired-build result are recorded below;
      no source edit, rebuild, new test, broad suite, phone action, helper reinjection, or OS-security
      change occurred during the original failed-trial checkpoint above.

Genuine automatic hard-crash acceptance, versioned-upgrade acceptance, and aggregate FP-032 remain
open. The preceding scoped Reset App recovery remains complete; this is a distinct observed fault.

**RCS parent-lifetime repair (2026-09-30; packaged process/data checks passed, dashboard pending):**
The owner approved the scoped fix, local rebuild/reversible replacement, focused checks, and one
genuine repaired-build daemon crash retest. BBD explicitly keeps all three stdio pipes and supplies
`BBD_RCS_PARENT_LIFETIME=stdin-eof`. Before potentially blocking session startup, the native child
watches stdin for EOF/read failure. Parent loss closes HTTP admission and cancels requests, then
drains handlers and shuts down the bridge while retaining the listening port as a cross-process
session-writer fence. Logging is suppressed into the dead parent pipes. An independent **3-second**
exit deadline bounds hung startup/cleanup; forced containment does not guarantee in-flight work or
a final session save. Standalone opt-out and the normal signal-shutdown path are unchanged.

Focused verification passed: the Go watcher/ping-validation selection under **Go 1.25.14**
(`PASS; 0.054s`), **four** selected Node contract/stop tests, BBD type-check, **12** existing native
manifest checks, and one nonpublishing local `package:smoke` build/verification. No broad suite or
phone test ran. The frozen native source/module/license/README copy stayed private and no vendored
dependencies were added to the working tree. The ARM64 payload was built offline from its pinned
vendored graph using the directly verified cached Go 1.25.14 executable; tracked source payload
SHA-256 is `0b94a57147e19c63a4ee87461a3fda368da3e962cbbc5807501cca530de81a91`, **13,938,306** bytes.
Only the RCS manifest size/hash/source-binary hash changed in this step; the helper/zrok entries,
module hashes and pinned recipe were preserved. Cached npm **11.19.0** was provided to nested
commands by a temporary build-only link after bundled npm **11.17.0** failed the version gate.

The new local ad-hoc ARM64 **2.0.15** artifact was built at `2026-10-01T05:13:27Z`, commit
`75537204bfe72da8740ad09544d9dc156bc77017`, explicitly **sourceDirty: true**, on macOS **27.0.1
(26A434)** with Node **24.19.0** and Electron **42.10.1**. Full package verification, staged/installed
strict app seals, and complete staged/installed inventory equality passed. The installed app's
**486**-file/link inventory is `1b0ad79e86c948dc595e0a853748c9639d4ebc15d30e4ce232293d0e7106f89f`.
The reviewed Messages helper was neither rebuilt nor changed: its installed SHA-256 remains
`4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3`. This is not a versioned
upgrade, frozen release candidate, notarization, or production deployment.

Recovery material is retained under
`/Users/munkle/Library/Application Support/gator-state-backups/rcs-parent-lifetime-20260930.4R3CPG/`.
`Gator.app` is the verified old app copy; `replaced-Gator.app` retains the exact moved old artifact.
`server-state` preserves the initial stopped **239**-file state including its **4,152**-byte/one-frame
configuration WAL; five owner-owned **0644** cache/stale-runtime files were enclosed by the source
**0700** root. Backup permissions alone were normalized, with complete byte/structure equality and
unchanged source verified. The stale DevTools marker was never used for UI access. An initial
stopped-source metadata read used immutable mode before the nonempty-WAL gate rejected that
attempt; its result was discarded, not used for acceptance. Final SQLite integrity/authority
acceptance ran on separate private verification copies: WAL-aware read-only for a nonempty WAL and
immutable read-only only when WAL was absent/empty. Two absent-WAL Chromium stores initially
returned **unable to open database file (14)** with plain read-only opening; the final scoped modes
passed all **nine** stores without changing the raw backup or canonical state.

An initial staging path assertion expected an extra `bbd/dist` component and failed before any app
swap. The old app was briefly relaunched, then normally stopped again. The corrected path is
`Contents/Resources/bbd/daemon-entry.cjs`; a fresh **234**-file `pre-install-refreshed-state` and its
separate validation copy were retained, with all nine checks/preserved authorities passing.
The local app swap was reversible and left canonical state unchanged before launch. Full private
details, intermediate safety-gate errors, hashes and process identities are in the owner-only
**0600** `parent-lifetime-checkpoint.json`; all backup roots remain **0700** on FileVault.

The repaired build launched at **53828 → 53834 → 53847**. After immediate target/parent/executable
verification, exactly one operator **`kill -KILL 53834`** was sent at `2026-10-01T05:36:14.683Z`.
In the **20,151 ms** observation, app **53828** survived, old RCS **53847** was absent within
**594 ms**, replacement daemon **54363** was observed within **1,139 ms**, and owned RCS **54380**
within **1,686 ms**. One replacement RCS owned the sole **127.0.0.1:8099** listener; old daemon/RCS
were absent. The refresh socket automatically changed inode while retaining **501 / 0600**.
The fixed startup receipt recorded exit code **9**, **500 ms** backoff and attempt **1**; the
actual SIGKILL remains the signal proof. No manual RCS cleanup was used to obtain this pass.

A subsequent normal stop retained a complete **234**-file / **34**-directory `post-crash-state`
plus separate verification copy. All **nine** copied databases passed; all **44** configuration
keys, **five** non-config vault/verifier rows, **32** credential-authority records (excluding mutable
last-used timestamps), **one** registered push authority/encrypted-key envelope, and **three** RCS
markers match the pre-crash baseline. Matching ciphertext is not a claim of complete secret
decryption. Canonical state was neither reset nor restored; no credential or Keychain mutation,
OS-security change, production/Caddy modification, or second operator SIGKILL occurred.

Final normal relaunch is **54870 → 54875 → 54887**: earlier trial processes are absent, one owned
RCS listener and owner-safe refresh socket are present, local ping **200**, no-auth server-info
**401**, and production ping **200**. Staging deliberately remains disabled/unloaded with **502**.
Automatic process recovery and scoped preservation pass; full recovered dashboard/readiness and
reopening only the original staging tunnel still await the owner's fresh Home status. App-control
denial was not bypassed. The separate versioned-upgrade gate and aggregate FP-032 remain open.

**Post-reboot startup recovery (2026-10-01; current Home Healthy, staging restored):**
After the owner reported a frozen Mac and a forced restart, the installed shell failed to start its
backend. The two retained startup failures identified **service ordinal 11**, the Messages helper
transport, before RCS startup. Two old Messages rendezvous artifacts remained, but their private
ownership receipt was absent. The ownership preflight rejects that combination rather than
overwriting unproven shared artifacts. The same old RCS refresh-socket inode had changed filesystem
device number from **16777232** to **16777229** across reboot. This is consistent with a stale
receipt mismatch, but the original Messages receipt was no longer available to prove that cause.
The macOS reset report records a forced power-off, not the cause of the freeze; no new relevant
panic/Gator/RCS crash report established that cause.

The owner approved preserving and moving only the two verified inactive Messages artifacts aside,
then checking startup. They were moved by same-filesystem rename into the private **0700** folder
`/Users/munkle/Library/Application Support/gator-state-backups/helper-startup-recovery-20261001.TitZNU/`.
The original socket inode and handshake bytes/hash are retained; the private **0600**
`recovery-checkpoint.json` records exact identities, guards, and outcomes. No message/configuration
database, credential, Keychain entry, helper payload, or macOS security setting was reset or changed.

A different local **2.0.15**, **sourceDirty: true** build dated `2026-10-01T06:13:03Z` was found
installed, still at commit `75537204bfe72da8740ad09544d9dc156bc77017`. Its replacement/launch actor
was not established. This recovery did not replace it or launch a second instance. Its **486**
files/links were stable across two complete inventories, strict signature verification passed, and
no app write handle was observed. The packaged helper and RCS payload hashes remain unchanged
from the prior repair. This checkpoint's acceptance applies to this **06:13** artifact, not
retroactively to the earlier **05:13** crash-test artifact.

Gator was already running when the final runtime check began, with ownership chain
**23816 → 23822 → 23836**. The daemon owns **127.0.0.1:1234**, its RCS child owns the sole
**127.0.0.1:8099** listener, and new **501 / 0600** Messages socket/handshake artifacts match every
field in their complete new receipt, including the handshake hash. Daemon-scoped `lsof -U`
confirms the Messages and refresh sockets are open by the daemon; the earlier pathname-only
probe was insufficient to establish Unix-socket ownership. Local ping returned **200**, no-auth
server-info **401**, and no new startup failure was recorded. The owner subsequently confirmed
that Home says **Healthy**; that dashboard evidence is owner-reported, not independently observed
through the previously denied app-control interface.

Only the unchanged dedicated staging job was enabled and bootstrapped after that confirmation.
Loading succeeded, but the public test URL stayed **502** during one bounded connection check.
Its SSH log reports **Operation timed out** on port **22**; the saved target is a private Tailscale
address and a read-only status check returned **BackendState: Stopped**, **Self.Online: false**.
Local Gator and production remained **200**. Only the exact staging job was then disabled and
booted out again, returning it to its prior disabled/unloaded state. No production/Caddy route,
unrelated SSH process, VPN configuration, or app process was changed.

The owner subsequently approved bringing the existing Tailscale connection online and reopening
only the saved test tunnel. `tailscale up` with **no settings flags** returned **0**, required no
new login, and settled at **Running / Self.Online: true**, with **zero** health warnings. No reset,
forced reauthentication, new route/DNS/exit-node options, or new credentials were requested.
The same unchanged dedicated staging plist was enabled and bootstrapped successfully; its current
owner-owned SSH process is **31380**. The first public test ping returned **200**, test no-auth
server-info returned **401**, and local/production pings both returned **200**. The installed build
is still the accepted **06:13** artifact. This closes this scoped recovery/test-connection checkpoint,
not the separate durable-reboot or aggregate FP-032 gates.

- [x] Recover current local startup while preserving the two conflicting Messages artifacts.
- [x] Record current process/socket ownership and the owner's Home **Healthy** confirmation.
- [x] Restore the dedicated staging connection after the existing Tailscale connection is running;
      verify test ping **200**, test no-auth server-info **401**, and production ping **200**.
- [x] Implement and verify source-level recovery for complete helper ownership receipts when the
      mounted filesystem's temporary device number changes; focused evidence is recorded below.
- [x] Build/install the ownership repair and verify normal packaged startup, authenticated Messages
      helper loading, and exact complete v2 ownership records (2026-10-02 checkpoint below).
- [ ] Verify automatic recovery across an actual Mac reboot; normal startup and the source checks
      are not automatic-reboot acceptance. No reboot was part of this installation.

The freeze's cause remains unknown. Earlier genuine crash evidence remains bound to the **05:13**
artifact; versioned-upgrade acceptance and aggregate FP-032 remain open. All prior app/state
recovery material is retained. No new tests, broad suite, build, phone action, or message send ran
during that one-time startup/test-connection recovery.

**Durable helper ownership source repair (2026-10-01 source checkpoint; installation below):**
With the owner's approval, the shared ownership receipt now writes **v2** identities containing a
persistent filesystem **VolumeUUID**. Only this proven volume binding replaces the persisted
temporary device-number comparison. Inode, owner, full mode, link count, size, birth time, and
handshake SHA-256 checks remain strict. Live-operation device, timestamp, no-symlink, descriptor,
and pinned-parent race checks are retained. Existing **v1** receipts remain strictly device-bound;
a changed-device v1 receipt is preserved, not silently promoted or used to delete shared files.

Volume discovery uses fixed `/bin/df -P -I` and `/usr/sbin/diskutil info -plist` commands, with
`/usr/bin/plutil` converting bounded plist bytes from stdin to JSON on stdout. This avoids an
ESM-only parser dependency in the CommonJS Electron shell without changing packaging configuration.
The exact disk device and canonical mount point must agree; device-number equality alone is
insufficient on this Mac because its root and Data views share that number. Discovery has a monotonic **3-second**
operation-local budget and bounded output. Missing, ambiguous, changed, or unavailable identity
grants no cleanup authority. There is no process-wide device-to-UUID authority cache. Ordinary
health/dashboard ownership checks use the active generation's strict live device/file identity
without launching volume-discovery commands.

Daemon cleanup now preserves both shared artifacts and the private ownership receipt when either
path conflicts, including an unreceipted handshake beside a socket-only receipt. It removes a
receipt only after both shared paths are positively absent. Handshake volume identity is checked
before creating handshake bytes. The shell's intentional **Delete all data** flow uses the same
v2 artifact matching without broadening its deletion boundaries: mismatched shared artifacts remain
untouched, while the owner's explicitly erased private Gator state follows its existing policy.

Required verification only: the final focused ownership file passed **11 / 11** checks in **460 ms**;
the selected privacy-erase checks passed **3 / 3** in **522 ms**, using isolated fixtures rather
than real application data or Keychain operations. TypeScript checks for **admin-contract**,
**bbd**, and **server** returned **0**, and the scoped diff whitespace check passed. A read-only
probe exercised the actual resolver on this Mac: real Messages-parent UUID resolution and its
recheck passed, an incorrect live device was refused, and root/Data volumes remained distinct;
the final combined probe finished in **400 ms**. Independent review identified and corrected the
health-poll disk-probe slowdown before final verification.

At this source checkpoint, the accepted **06:13** installed app, existing test tunnel, production,
OS security settings, and all recovery material were left untouched. No build, install, restart,
reboot, crash injection, phone action, or broad test suite ran in this phase. A later packaged
startup check must publish the new v2 receipts before packaged acceptance can be recorded.
The existing crash windows between socket creation and receipt publication, and between handshake
creation and receipt extension, remain explicit limits: unknown or incompletely receipted files
still require safe recovery rather than automatic deletion. The Mac freeze's cause, the separate
versioned-upgrade gate, and aggregate **FP-032** remain open.

**Ownership repair packaged installation (2026-10-02; normal startup accepted):**
The owner approved building and replacing the local app, preserving its data, and checking startup.
The existing `package:smoke` pipeline passed with pinned **Node 24.19.0**, cached **npm 11.19.0**,
**Electron 42.10.1**, and the local-compatible ad-hoc signing profile. Full package verification
ended with `verified packaged app`. No broad test suite or repeat of the prior focused source
tests was needed. The reviewed helper SHA-256 remains
`4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3`.

The installed **2.0.15 / ARM64** artifact was built at **2026-10-02T17:41:34Z**, from base commit
`75537204bfe72da8740ad09544d9dc156bc77017`, with **sourceDirty: true**. A content inventory of
**1,092** repository source/input files was unchanged before building, after building, and after
installation; the digest was
`f6f7bc278bc79dd5a96500dc92bea7ea25f0f9fe7d41a8229003d2e37e3ca7c1` before this ledger update.
All **486** staged and installed files/links matched the candidate's bytes, modes, and link targets.
Strict app-signature verification passed after staging and after installation.

The exact original app process **23816** received one normal **SIGTERM** quit request; all of its
Gator/daemon/RCS processes exited. A transient macOS Spotlight read of `GPUCache/data_1` initially
blocked the stopped-state check; it ended naturally, and no indexer was killed or guard weakened.
The complete **234**-file offline state copy matched the unchanged canonical state byte-for-byte.
All **nine** SQLite databases passed `quick_check` on a separate verification copy. The prior
**06:13** installed app and this matching state backup are retained together under the private
**0700** directory:
`/Users/munkle/Library/Application Support/gator-state-backups/ownership-repair-20261002.VRfVHD/`.
The historical generated **05:13** package, generated server output, and all earlier recovery
material are also retained. No app data, credentials, or Keychain entries were cleared or restored.

Normal launch at **2026-10-02T17:47:05Z** produced the owned chain **18124 → 18134 → 18156**.
The daemon owns the loopback API and Messages/refresh Unix sockets; its RCS child owns the loopback
**8099** listener. Private startup output records one `private-api helper authenticated`, with
no handshake rejection, timeout, or lifecycle rollback. The retained startup-error log did not
grow. The new complete **v2** Messages receipt matches the live socket and handshake's persistent
volume identity, current device number, inode, owner, mode, link count, size, birth time, and
handshake SHA-256. Shared artifacts and the private receipt remain owner-only **0600**.

Local and existing public test pings returned **200**; both protected server-info routes without
credentials returned **401**. Production ping remained **200**. The test tunnel, production routes,
and OS security settings were unchanged. The private **0600** `install-checkpoint.json` and startup
logs retain installation evidence. These checks accept this artifact's normal startup and helper
authentication, not aggregate dashboard readiness, message delivery, a real reboot, or versioned
upgrade/rollback acceptance. The Mac freeze's cause and the documented partial-publication crash
windows remain unresolved; aggregate **FP-032** remains open.

**Reviewed-candidate local replacement (2026-10-02, 21:40 UTC):** The clean reviewed source
`6be3991104a29b598fd803e9b543e99f84d578ef` produced the local-compatible ARM64 2.0.15 app at
**21:27:20Z**. Its first package check rejected legitimate CSS from the shared Mantine chunk.
The two-file verifier correction in the isolated review worktree follows Vite's static-import
graph for both CSS and module preloads, while still rejecting missing or unrelated/lazy-only
entry assets. **13 focused checks passed**, and the corrected verifier accepted the already-built
package; no application source was changed or rebuilt for that correction. These focused results
did not themselves constitute a new full-suite run. The later **22:00–22:02 UTC** final FP-003 gate
above separately passes on the committed verifier correction.
The verifier-only correction is preserved locally as commit
`adcbae808372c86f8f1abd1abbeb65946616a696` on `review/fp-002-20261002`; the commit's secret guard
passed without bypass, and the isolated worktree is clean. No commit was merged into the active
dirty master checkout or pushed. The installed application still identifies its actual `6be39911`
build source, not this later verification-tool commit.

After direct handoff from the RN session, the owner refreshed the old installed app's Service
Status and reported **Healthy**. Only its exactly identified shell was gracefully stopped; all
owned processes and open state handles were required to close. The fresh **234**-file stopped-state
copy matched exactly, and all **nine** SQLite databases passed `quick_check` on a separate copy.
The exact prior app and its matching data are retained in the private **0700** directory:
`/Users/munkle/Library/Application Support/gator-state-backups/fp032-local-20261002.YKUf5S/`.
Its private `install-checkpoint.json` records both artifact digests, the stopped-state digest,
and the phase-by-phase installation evidence. No data or credentials were cleared.

The installed candidate's **466**-file/link inventory matches the staged package, with full-tree
digest `cc258f2c7cd5d8494e80297af42e97d685ccb05e16f6eb587658b099fc58e30f`; its deep/strict signature
check passed. The prior artifact's digest is
`43f4a951315d8486469bd5f88d19559c524cbe620489a0b49c8b2094d952e9b1`. The reviewed Messages helper
remains byte-identical. Normal launch at **21:40:26Z** produced the owned chain
**60177 → 60183 → 60205**, one helper-authenticated record, and a loopback liveness response
`{"ok":true}`. The retained startup-error log did not grow; the fresh stderr log contains one
native NSStringEncoding compatibility warning. This checkpoint proves backed-up same-version
replacement and normal process/helper startup. The owner initially reported an unhealthy iMessage
availability helper, then confirmed **Healthy after refresh** on this same installed candidate.
That is owner-observed normal-startup health, not an independently captured readiness panel or
post-crash evidence. No helper, credential, or OS-security change was made to obtain the recovery.

**Single reviewed-candidate hard-crash check (2026-10-02, 21:49 UTC):** After the RN session confirmed
a server-only interruption window, preflight found no pending/sending scheduled messages or active
message backups. Exact executable, owner, parent, start-time, and listener checks bound the target
to daemon **60183**. One **SIGKILL** was issued at **21:49:46.110Z**, without targeting the shell or
Messages. The original shell **60177** survived and automatically recovered the owned chain
**60177 → 62957 → 62991** in **2,439 ms**. The old daemon/RCS were absent; the replacement daemon
and RCS owned the sole API/RCS listeners, and public liveness returned `{"ok":true}`. No manual
process cleanup or second crash was used to obtain this result.

Before/after hashes match for configuration rows, credential-authority rows excluding mutable
last-used fields, and registered-device rows excluding last-active fields. The installed app digest
is unchanged. These are scoped preservation checks, not a new whole-state database integrity check
or complete secret-decryption claim. The matching prior app/data backup and private checkpoint are
retained. The server interruption window was released; the RN session retains exclusive Samsung
control and its 180-second wake keeper. In response to the explicit fresh post-crash Service Status
refresh request, the owner subsequently confirmed **Healthy and Ready**. This closes the same-build
crash-recovery health check with owner-observed dashboard evidence; it is not an independent UI
capture or new per-feature delivery test.

**Current FP-032 acceptance summary (reconciled 2026-10-02):** The former combined lifecycle checkbox
hid separately completed checks. The list below carries forward only each dated checkpoint's actual
scope; it does not reassign an older pass to the latest artifact. Two acceptance gaps remain here:
versioned upgrade and the new ownership repair's actual reboot recovery. The original freeze's cause
is still unknown. The single `6be39911` crash check and fresh owner **Healthy and Ready** report
close that artifact's automatic process recovery, scoped preservation, and recovered health check.

**Upgrade prerequisite audit (2026-10-02; local history only):** Older Gator releases do exist:
`1fffcb9b` identifies **2.0.13** and records production deployment; `a341170b` identifies **2.0.14**;
`bbee62fa` identifies a pre-remediation **2.0.15** boundary. The historical production audit also
records an older 2.0.15 installation without source metadata. Version labels alone therefore cannot
identify a trustworthy upgrade baseline. The inspected local fixtures contain no release-pinned
older app plus matching database snapshot; the retained local app backups are all 2.0.15 builds.
Existing FP-019 synthetic migration checks do not replace this packaged-upgrade gate. Next input:
select the applicable older **Gator** baseline and a trusted matching snapshot, or explicitly agree
on the narrower scope of a reconstructed, source-pinned fixture. This does not reopen old Flutter
or BlueBubbles compatibility, authorize production access, or permit running a vulnerable old app
against current user data. No app or database was changed for this audit.

- [x] Record the exact macOS version, hardware model/architecture, prior installed app version, and
      local candidate app-tree content digest before the remaining lifecycle tests. The initial
      launch/health smoke check preceded this digest, as recorded above.
- [x] Verify local packaged launch and same-version replacement on this Apple Silicon Mac without
      clearing existing state; the 2026-10-02 **17:47** checkpoint records normal startup, helper
      authentication, exact v2 ownership records, and retained matching app/data backups. The
      **21:40** reviewed-candidate replacement has its separately bounded checkpoint above.
- [ ] Verify a versioned upgrade from the applicable prior-release configuration/database without
      clearing existing state. Replacing one 2.0.15 build with another does not close this check.
- [x] Verify Auto Start's file creation/removal, actual next-login launch, and restoration to off.
      The 2026-09-30 **Actual Start on Login** checkpoint proves job/app PID equality before any
      manual app launch, preservation, and liveness; full post-login dashboard readiness was not captured.
- [x] Verify Keep Awake acquires/releases its own macOS power assertions and restores the preference;
      the 2026-09-30 checkpoint excludes lid-close, forced-sleep, and all-power-source claims.
- [x] Verify dashboard close/reopen and actual tray **Open Gator**; direct tray acceptance is the
      owner's 2026-09-30 observation, not a Finder substitute. The Gator tray artwork was also accepted.
- [x] Verify an ordinary Full Restart, settings preservation, and access to the recovered dashboard;
      the dated check does not establish its immediate automatic window-return timing.
- [x] Verify unexpected graceful daemon exit/respawn, ownership/preservation, and ordinary saved-session
      reconnect without operator refresh on the repaired startup build. The conditional expired-session
      Firefox fallback was covered in focused checks, not triggered by a live Google rejection.
- [x] Verify real Terminal-owned desktop restart, settings/pairing preservation, and owner-observed
      visible output; the 2026-09-30 Terminal checkpoint includes verified process handoff and readiness.
- [x] Verify Reset App, stopped whole-state restoration, preservation, existing-phone authentication,
      and staging recovery with retained backups. Health is owner-reported, with the documented
      source-derived readiness inference in the 2026-09-30 reset-recovery checkpoint.
- [x] Verify repaired-build daemon SIGKILL process recovery and scoped data preservation on the
      **2026-10-01T05:13:27Z** artifact and, separately, the clean `6be39911` artifact at **2026-10-02
      21:49 UTC**. The original orphan-process failure remains recorded separately.
- [x] Complete recovered dashboard/enabled-service health on the same identified hard-crash artifact.
      The clean `6be39911` artifact passed process/preservation recovery, followed by the owner's
      explicit fresh post-crash **Healthy and Ready** report on 2026-10-02. This does not retroactively
      complete the older artifact's missing dashboard observation.
- [ ] Verify the v2 helper-ownership repair after an actual Mac reboot; this is the same open reboot
      gate recorded in the ownership-repair checklist above, not an additional feature or test.
- [x] Test permission-status refresh and direct System Settings links for Contacts, Full Disk Access,
      Automation, and Notifications (also Accessibility), within the installed checkpoint's scope.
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

The checkbox promised automatic behavior that no daemon or Electron runtime implemented. The manual
**Restart via Terminal** control remains on the Logs page. The 2026-09-30 inspection found its ordinary-
relaunch alias, which the later FP-032 implementation/installed checkpoint above replaces with a real,
confirmed Terminal-owned desktop launch. The owner confirmed visible live output at that checkpoint.
Do not restore the automatic checkbox without implementing and testing its separate promise.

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
- [x] the local FP-003 source gate passes on one frozen exact commit: final verifier-fix commit
      `adcbae80`, with its unchanged-source aggregate recorded on 2026-10-02; the installed
      application's `6be39911` source has its earlier separate full pass. FP-003's live
      FP-031/FP-032 acceptance remains open;
- [ ] the owner approves the final feature matrix for this backlog. Production approval, signing,
      notarization, and publication remain solely in the paused release plan.
