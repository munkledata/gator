# Gator operator and release runbook

This is the canonical repository-controlled runbook for Gator operations. It describes what the
current source supports; it is not evidence that a production Mac or release artifact has passed a
drill. Host-specific history remains in [PROD_OPS.md](PROD_OPS.md) and must not be copied as a
generic procedure.

## Start here

- **Ownership:** the Electron desktop shell owns the daemon process; the daemon owns its supervised
  listeners, stores and RCS sidecar. The dashboard uses the typed administration contract. Keep
  privileged desktop actions inside the local bridge; an ordinary phone credential is not an
  administration credential.
- **Recovery:** a message archive is for reading exported messages and attachments. A stopped
  application-state backup preserves configuration, credentials, provider identity, schedules and
  send receipts. Encrypted configuration additionally needs its matching macOS Keychain material.
  Neither backup substitutes for the other; never restore an archive over the live Messages database.
- **When something fails:** inspect the dashboard's service status and local diagnostics first.
  If Gator will not start at all, see [Gator won't start](#gator-wont-start). If Gator runs but
  Service Status shows a row as Degraded or Unhealthy, see
  [Gator is running but Service Status shows Degraded or Unhealthy](#gator-is-running-but-service-status-shows-degraded-or-unhealthy).
  Preserve a stopped matching app/state copy before upgrade or rollback. An unknown send outcome is
  not permission to retry; unknown configuration writes must settle before later writes proceed.
- **Host boundary:** use the dedicated host/account described below. The accepted SIP/boot settings
  and same-user access assumptions are explicit exceptions, not protections Gator supplies.
  `rcs-session.json` is sensitive owner-only plaintext and remains sensitive in backups.
- **Current capability and release decisions:** use the
  [feature follow-ups](archive/REMEDIATION_FEATURE_PRESERVATION_FOLLOWUPS.md),
  [product plan](archive/POST_REMEDIATION_PLAN_2026-09-18.md) and
  [paused local release plan](../RELEASE_PLAN_2026-09-12.md). Dated device passes apply only to their
  recorded artifacts. Source checks do not establish physical-device or clean-Mac acceptance.
- **Maintenance:** the repository maintainer owns weekly and pre-candidate dependency/advisory
  review under the [dependency policy](DEPENDENCY_SECURITY_POLICY.md).

## Current production status

Production release work remains **paused**. The owner-selected authority is the
[local release plan](../RELEASE_PLAN_2026-09-12.md): build/sign/notarize locally, retain candidate
verification evidence, then upload manually as a separate owner action. The GitHub workflows (hosted builds,
attestations, draft releases) were retired on 2026-11-06; GitHub Actions is disabled for this
repository, and their design stays in git history before that date. A supported local production wrapper and exact-candidate
acceptance remain pending.

`npm run release`, `npm run release-server`, and the package-level release command fail closed.
Local packages are never notarized and are not production evidence. `npm run package:smoke` and
`npm run build:equivalence` use an explicit ad-hoc identity. `npm run package:local-signed` signs
with one exact Apple Development certificate, named by its SHA-1 in `GATOR_SIGN_ID` (no identity is
discovered), so a server owner's macOS privacy grants survive reinstalls. The script and the
signing hook also pin the project owner's Team ID, so a certificate from another team needs that
pin changed first. It is not Developer ID signing and does not satisfy `REL-02`. The manual
`Production release candidate` workflow was retired on 2026-11-06 with the other GitHub workflows;
the description below is kept only as history of that design. Do not
bypass Gatekeeper for installation.

`@bluebubbles/bbd` is bundled as the Electron application's internal daemon resource. The former
standalone Node SEA prototype and its disabled upload workflow are retired; there is no supported
separate daemon executable or headless release artifact.

The remediation-owned DOC-03 runbook and incident-drill scope is complete. Trusted Developer-ID
execution, clean-Mac acceptance, production-like installation, and matching binary-and-state rollback
remain mandatory release gates under `REL-02` and `RELEASE-05`.

### Private API artifact admission (narrowly gated Messages slices)

Gator packages exactly one reviewed Messages-only Private API dylib.
The signed native manifest pins that file's reviewed source and binary identity, and package
verification rejects every other Private API payload. On Apple Silicon macOS 26 or later with SIP
fully disabled, Electron may hand the exact verified path and digest to one daemon-owned injector and
socket for separately gated availability, read-only account status, vetted send-from-alias change,
one-to-one new-chat, existing-chat unstyled one-to-one text with exact message-ID acknowledgement,
JPEG/PNG/PDF and M4A upload, optional captions, classic part-zero
reactions, exact-part-zero plain-text replies, one-time bounded scheduled attachments, generated
contact cards, typing, read/unread state, recent part-zero edit/unsend, allowlisted effects, bounded
formatted messages and group mentions, exact-group rename/photo/participant/leave actions, and exact
whole-message deletion from Mac history. Every slice has its own live gate. Helper admission does not
require AMFI bypass flags or inspect `kern.bootargs`. Passing the platform, macOS, SIP, and integrity
checks permits a load attempt; it does not establish that macOS will load the helper. Verify the
authenticated helper connection before treating any dependent capability as available.

The current repository artifact is the FP-006 helper built from, and pinned at, source revision
`46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8`: signed SHA-256
`8bf5b306ff5e0f4b245713944c5d82c7de525c8202c8f0009ae5984eca908ef7`, unsigned SHA-256
`a545b3ee75151fe3a3af720a56c666544774deaa847299c5dd14492331cc0f93`, size 676016 bytes, Mach-O
UUID `9F27618F-985C-33E4-B27C-F1ABABC36A6B`. Its complete source bundle has SHA-256
`96f71bd9a5df6c5aadfa11d82c0726a28078fd475f44649a31904bce80454bd2`. It keeps every reviewed
command, adds the FP-006 restore commands and the exact group create and group name removal
commands, and lets reviewed group commands accept `any;+;` addresses through a stricter
exact-group proof. Its FP-006 attachment caps are 1000 MiB per file and 1000 MiB per message,
and its one-to-one lookup also finds a chat held under its other spelling (`any;-;X` or
`iMessage;-;X`) or not yet loaded, such as a note-to-self chat. It also adds `send-narrow-group-formatted-message`, formatted text to an exact existing iMessage group, and its source no longer holds the macOS 10 or FaceTime helpers. The helper validator passed 348
checks with zero failures and all 134 checked selectors resolved; source review and Apple Development signature verification
passed. No package, installation, or live check has run against these bytes yet; every FP-006
capability still defaults to off.

The preceding
repository artifact is signed helper SHA-256
`4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3` from source revision
`49514a1c4b4b1b273c0a3eab3bb329e8ed769465`. It adds only the fixed narrow unstyled-text command
for a proven existing one-to-one iMessage chat. It returns the actual native object's canonical UUID
after one dispatch, rather than guessing identity from message text or timing. The explicit server
route does not redirect AppleScript requests. Unknown dispatch outcomes have durable nonexpiring
tombstones and must not be retried or routed through another transport. Success receipts expire after
90 days; that expiry is not permission to resend stale interrupted phone work. Source review,
Messages-only build, Apple Development signature verification, 200 existing helper validation checks,
23 relevant selectors, 12 focused existing admission checks, 7 focused server checks, and
server/protocol typechecks passed. The local Gator 2.0.15 package built at
`2026-09-30T00:06:23Z` from base `75537204...` with `sourceDirty: true` passed full package and
strict app-signature verification. Its manifest SHA-256 is
`a445cc69e1f08b76e4e702aaec3eea1218063a10452563c2e6a04633907e0d3e`.
The package is now installed in `/Applications/Gator.app`; its strict app seal passed and all
486 copied files/links matched the package's bytes, file modes, and link targets. The previous app
and stopped whole-state backup are recoverably preserved together under
`/Users/munkle/Library/Application Support/gator-state-backups/plain-identity-20260929.SNAbYhzN`;
all nine copied SQLite stores passed immutable read-only `quick_check`. Fresh Messages authenticated
the new helper, and refreshed injector/availability-helper health is HEALTHY. Local/public ping
returned HTTP 200; overall readiness remains NOT READY because of separate degraded/unhealthy RCS
state. No AMFI change, reinjection, or new credential was needed. The matching physical Samsung
ordinary-send/cold-reopen/Unsend check remains open. The installed Play 0.1.58 / code 79 has no new
client path, and its signing certificate differs from the local bundle's upload certificate; do not
uninstall it or erase its data
to work around that mismatch. This is not clean-release or matching-device acceptance.

The preceding Unsend checkpoint used signed helper SHA-256
`6b76db925eba8678e21cd626625530d9d959e543d94150818030702c23ef4e16` from source revision
`c4741a5b84db6de8b67902b47d53fab72b7f9b26`. Source review, the Messages-only build, Apple
Development signature, and admission review passed. The existing validator passed 186 checks with
zero failures and both new runtime selectors resolved. The replacement fixes narrow Unsend's
macOS 27 history guard, requiring zero previous edits and an unedited-part flag; all other guards and
single-dispatch/non-retryable outcome semantics remain unchanged. Release diagnostics contain only
constant stage/outcome strings. Local Gator package verification and installation in
`/Applications/Gator.app` passed for these exact bytes. Strict app-signature verification passed;
all 893 installed files matched the package, with manifest SHA-256
`8e76138f86dfb9636f04054c9ae9110329de981a731c8fc7c13cbf9b9363c849`. The local Gator 2.0.15
package was built at `2026-09-29T21:07:29Z` from server base
`75537204bfe72da8740ad09544d9dc156bc77017`, truthfully recording `sourceDirty: true`, with
Node 24.19.0, npm 11.19.0, and Electron 42.10.1. Fresh Messages loaded and authenticated the helper;
the injector and availability-helper health reporters were healthy. Local/public ping returned HTTP
200, but overall readiness at this replacement checkpoint was NOT READY because of unrelated
degraded/unhealthy RCS readiness. At that original checkpoint the fresh Mac/Samsung Unsend check
had not run. The later server-only correction build at `2026-09-29T21:28:26Z` with the same helper
passed exact part-zero Unsend and cold-reopen acceptance, as recorded in the root post-remediation
plan. Those later results are not live acceptance of the new `49514a1...` artifact.

The replaced app and its stopped whole-state backup are recoverably preserved together under
`/Users/munkle/Library/Application Support/gator-state-backups/unsend-20260929.1o3wAN1Q`.
All nine inventoried SQLite databases, including `Shared Dictionary/db`, returned `quick_check: ok`.

The preceding `859636d...` artifact, signed SHA-256
`0bc83bca0fc4e151d75ebe8e8f900762d013b7a5f4e45ea70232f7c252ad2c12`, was previously installed
in `/Applications/Gator.app` and passed package/signature checks and authenticated helper loading.
Its local Mac/Samsung Play v79 checks accepted edit, effects, formatted server sync, whole-message
deletion, and current-location delivery/rendering; Unsend was rejected before dispatch. The
[dated device checkpoint](archive/POST_REMEDIATION_PLAN_2026-09-18.md) records the applicable build and
evidence. These historical passes are not live acceptance of the new replacement; the new installation
and loading were checked independently above.
The earlier 2026-09-28 app and stopped-state backup remains recoverable under
`~/Library/Application Support/gator-state-backups/post01-messages-20260928.C6Q5ar/`.
The FaceTime helper and all historical helper binaries remain excluded.
The generic Messages mutation transport, unlisted helper mutations and event consumers, and the public
reinjection operation stay disconnected.

Earlier source activation followed a live protocol-v3 handshake. That activated local package passed
full verification, both helper health reporters, exact capability reporting, and one authenticated
POST availability request whose address remained only in its JSON body on the owner-approved host.
Local Mac/Samsung development-client acceptance previously covered one-to-one new-chat, JPEG/PNG and
PDF uploads, an optional same-message caption, classic reactions, one-time scheduled attachments, and
read-only account status. One fresh PNG and one fresh PDF send from the Samsung development client
were verified delivered in the local Mac's existing one-to-one
iMessage chat on 2026-09-19; this is not Play-installed release proof or acceptance of broader
helper mutations. On 2026-09-20, one captioned 1,667-byte PDF sent from the Samsung development
client was delivered as exactly one iMessage with one PDF attachment in Mac Messages. The optional
caption is limited to 65,536 UTF-8 bytes in the same message and requires
`supports_imessage_attachment_caption_upload` in addition to the attachment capability; PDF still
requires `supports_imessage_pdf_attachment_upload`. Broad `private_api` and
`supports_imessage_text_with_attachment` remain false. This is local development-client acceptance,
not Play-installed release proof.

Typing and narrow M4A voice upload are on for the exact admitted helper in the locally verified package.
On 2026-09-20 the physical Samsung development client sent one voice note to the owner-approved
existing one-to-one iMessage chat. Mac Messages recorded one outgoing M4A audio message without
error and showed Delivered; the Samsung also showed Delivered and advanced playback to 0:03.
There was no retry. This is local development-client acceptance of the narrow voice path, not
Play-installed release proof. On 2026-09-24 a one-character, unsent Samsung draft proved the local
typing path: the helper recorded START then STOP, Apple Messages logged both its start and cancel
dispatches, the composer returned to empty, and the chat database count and latest row were unchanged.
Typing is still not fully accepted because the remote participant has not visibly confirmed the
outgoing indicator appears/clears, and that participant has not typed to prove the Samsung's incoming
bubble appears/clears. The independent vetted send-from-alias gate passed one local Mac/Samsung
switch/readback and restoration/readback on 2026-09-25. Broad Private API and FaceTime remain OFF.

The Developer-ID helper transform is now implemented at the source/host-test boundary. Production
signing holds a stable snapshot of the exact reviewed Apple Development-signed input across the
signing operation, then requires a deterministic canonical comparison with the final helper. The
outer-sealed manifest records that result with the final hash, size, identifier, actual leaf
certificate, Team ID, hardened runtime, empty entitlements, strict verification, and secure
timestamp. Package verification independently repeats the comparison, extracts both actual leaf
certificates, and authenticates the app seal again after resource inspection. Runtime accepts
transformed bytes only through the complete record; merely changing the helper or self-asserting
matching certificate text still fails closed. No real Developer-ID package was built for this
checkpoint, so signing, notarization, clean installation, helper admission/handshake, and Current
Location on that release candidate remain mandatory release proof. Do not treat the selected local
Play v79 checks, local ad-hoc package, or host mocks
as that proof.

Local-compatible packaging applies `local-adhoc-resign-v1` to the reviewed helper. The
`local-apple-development` profile re-signs the helper the same way, ad-hoc, under the same
`local-adhoc-resign-v1` record; the Messages helper is the only part that stays ad-hoc. The outer
app and every other nested part carry the Apple Development certificate, and the package verifier
pins that exact certificate. The signing hook and package verifier
independently prove that the helper's code is unchanged (only its signature differs from the
reviewed file), require the actual local app/helper signing profile, and bind the final helper
digest to the sealed manifest. This preserves
the launcher's anonymous helper and credential descriptors. On the AMFI-enabled macOS 27.0.1 test
host, first validating the Apple Development-signed helper after unlinking its launch file fails;
an ad-hoc-signed copy passes the isolated signature check. That diagnostic does not prove a live
Messages connection or a Developer-ID release. Require **Connected** on the installed candidate
and record the host's SIP and library-validation settings separately from its AMFI setting.

Gator never changes SIP, AMFI, or library validation itself. Earlier acceptance on the September
2026 single-user test host used fully disabled SIP and these NVRAM boot arguments:
`amfi_get_out_of_my_way=1 amfi_allow_any_signature=1 -arm64e_preview_abi ipc_control_port_options=0`.
They weaken code-signature enforcement systemwide. `amfi_get_out_of_my_way=1` also makes macOS
refuse every privacy prompt for Gator without showing it, and System Settings may not list Gator's
privacy entries at all (see [Grant macOS Contacts permission](#grant-macos-contacts-permission)).
This records that host's configuration, not a current application prerequisite or evidence that
AMFI must be disabled. Other hosts use other values, so read the host's own value with
`nvram boot-args` before changing anything. Gator no longer blocks
admission when those flags are absent. A successful authenticated connection on the actual host is
still required; removing the policy check alone does not prove AMFI-enabled compatibility. Do not
change host protections or attempt manual injection without a separate review.
Gator continues to use AppleScript for untargeted existing-chat plain iMessage text; only the exact
part-zero reply shape uses its separate helper gate. An older saved enable setting still cannot
activate broad helper mutations; use the dashboard to turn that stale setting off.

To check the current helper, open **Home** or **Settings** and find **Messages Helper**. Its
**Connected** badge means the helper has authenticated with Gator. **Waiting for connection**,
**Not listening**, and **Unavailable** do not indicate a connected helper; **Unknown** means the
status could not be read or the server predates this status field. Use **Refresh Messages helper
status** to take a new snapshot. The separate **Legacy Private API** section describes the retired
mode, and a **Healthy / Optional** service row alone does not prove a helper connection.

For an Internet-facing Gator server, use a dedicated Mac or at least a dedicated macOS user account.
Keeping the server separate limits how much personal data and system access could be exposed if it is
compromised.

These gates do not restore general attachment types or the legacy generic richer-message controls.
Dedicated paths admit only the fixed effect allowlist, bounded group mentions, four-style formatted
messages, and the exact part-zero reply shape; arbitrary subjects, attributed bodies, target shapes,
and formatting remain unavailable. Exact-group changes and exact whole-message deletion likewise use
their own narrow gates and do not admit part deletion or whole-chat deletion. Broader events and
FaceTime remain separately scoped POST-01 work and require their own acceptance.

### macOS code-signing entitlement boundaries

Gator does not give every Electron subprocess the outer application's permissions. The package
signer assigns an exact policy by process role, and package verification rejects a signed artifact
whose outer app or reviewed nested code carries a different policy:

| Signed role                                                                                                                                            | Allowed entitlements                   | Feature reason                                                                                                                            | Security cost                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Outer Gator app and generic Gator utility helper                                                                                                       | JIT, Apple Events automation, Contacts | The outer app hosts Electron; the generic helper runs `bbd`, which owns the reviewed Contacts and plain-text Messages automation paths.   | JIT permits generated executable code. Apple Events can command Messages. Contacts exposes the user's address book after macOS consent. |
| Renderer and GPU helpers                                                                                                                               | JIT only                               | Their V8/Chromium work needs executable code generation, but they do not own Contacts or Apple Events access.                             | A compromised helper can generate executable code inside its own process.                                                               |
| Plugin helper                                                                                                                                          | None                                   | Gator does not launch a utility process with Electron's `allowLoadingUnsignedLibraries` option and has no reviewed Plugin-helper feature. | No entitlement exception is accepted merely because Electron ships this dormant helper.                                                 |
| Electron/framework libraries, crash handler, updater frameworks, native Node bindings, the narrowly gated Messages helper dylib, RCS sidecar, and zrok | None                                   | They do not independently own a reviewed entitlement-dependent operation.                                                                 | No entitlement-specific weakening is accepted.                                                                                          |

There are three signing profiles. Local ad-hoc packages use the default `local-compatible`
profile. Local packages signed with one exact Apple Development certificate
(`npm run package:local-signed`) use `local-apple-development`. Both local profiles add disabled
library validation only to the outer app and generic utility helper, because an ad-hoc identity may
otherwise reject Electron libraries signed under a different code requirement. The Apple
Development profile keeps that exception for now, so its runtime behavior matches the ad-hoc
package. That exception permits loading code outside the normal same-team library boundary, so it
is not a release entitlement. A notarized release must set `GATOR_SIGNING_PROFILE=developer-id`;
that profile requires a certificate identity and omits the exception. Package verification
identifies the actual Developer ID signature and rejects a release artifact that still carries
disabled library validation, regardless of the build environment's claimed profile.

The app is not sandboxed, so `com.apple.security.files.user-selected.read-write` granted no useful
boundary and has been removed. Full Disk Access and Accessibility are macOS Transparency, Consent,
and Control (TCC) privacy grants, not code-signing entitlements. Full Disk Access remains necessary
for Messages database access. Accessibility is used only for optional best-effort Find My window
hiding; it is not needed by the read-only helper availability slice. Grant Contacts or Automation only
when the corresponding feature is used. Both are granted only by answering a macOS prompt, and a
Mac that boots with `amfi_get_out_of_my_way=1` never shows one, so there they need the
[one-time AMFI-on window](#one-time-amfi-on-window-for-privacy-grants).

Do not replace the scoped signer with one inherited entitlement plist. Any future process that
needs another entitlement must identify the exact executable role and operation, document why an
existing process boundary cannot own it, and add an exact packaged-artifact assertion. A final
Developer-ID-signed ARM64 package must prove these assignments, launch the Electron window and
daemon, load the dashboard, exercise Contacts, and complete a plain-text send before `REL-02` can
close. That exact-artifact repetition was transferred from the `SEC-13` remediation item (closed
2026-09-15, reopened 2026-10-10; see `REMEDIATION_PLAN_2026-08-03.md`); it remains a mandatory
release gate rather than being waived. Those actions exercise the retained
JIT, Contacts, and Apple Events requirements; the Plugin helper has no accepted feature requirement
or entitlement.

## Know which data you are handling

| Data                            | Current boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gator application state         | `~/Library/Application Support/gator-server`. This includes configuration, cursors, RCS state/cache, idempotency databases, generated certificates, and caches. A production entrypoint asks macOS to apply a best-effort Time Machine exclusion, so an operator must not assume this state is backed up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Vaulted credentials             | Ciphertext is stored in `config.db`; one data-encryption key is stored separately in the macOS login Keychain. Both are required. The shared server password is represented only by a one-way verifier, not a recoverable value. Incompatible legacy recovery tables are deleted and the database is compacted during migration so their former plaintext is not retained. Treat `config.db` and its non-vaulted settings as sensitive state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Google Messages pairing session | `rcs-session.json` contains sensitive owner-only plaintext JSON, not Keychain-vaulted ciphertext. It is a single-link `0600` file beneath the `0700` Gator state root; use FileVault for offline-disk protection, and treat every stopped whole-state backup as containing the same live Google credential.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Custom certificate files        | A custom certificate or private key may live outside Gator's state directory. Back it up and protect it according to the operator's certificate policy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Apple Messages data             | `~/Library/Messages` is owned by macOS. Gator reads it; this runbook never replaces Apple's live `chat.db`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Gator message archive           | The optional archive described in [MESSAGE_BACKUP.md](MESSAGE_BACKUP.md) contains snapshots, JSON exports, and copied attachments. It is not an application-state backup and has no in-app restore.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Logs                            | When Gator runs as the desktop app, the rolling `bbd.log` files and `startup-error.log` are in `~/Library/Logs/Gator`, and **Debug & Logs → Manage → Open Log Location** opens that folder. They are separate from the application-state directory and receive their own best-effort exclusion.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Imported Find My keys           | New imports live under `~/Library/Application Support/gator-server/FindMyKeys`, inside Gator's owner-only state root. The former `bluebubbles-server/FindMyKeys` location is a shared BlueBubbles compatibility path: Gator neither imports from nor deletes it automatically.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Narrow Private API state        | Gator may inject one exact reviewed Messages helper only for separately gated availability, account status, vetted send-from-alias change, one-to-one new-chat, existing-chat unstyled text with exact canonical message-ID acknowledgement, JPEG/PNG/PDF and M4A voice upload, optional captions, classic reactions, exact-part-zero plain-text replies, one-time scheduled attachments, generated contact cards, typing, read/unread state, recent part-zero edit/unsend, allowlisted effects, bounded formatted messages and group mentions, exact-group rename/photo/participant/leave actions, and exact whole-message deletion from Mac history. Format-specific behavior and each mutation require their matching live capabilities. The reply path passed local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25 with one send and no retry; the phone showed the quoted original and Delivered. The preceding `859636d...` artifact passed selected historical local Mac/Samsung Play v79 checks. The preceding `c4741a5...` build passed scoped Unsend and cold-reopen acceptance. The current `7b5d0e1...` FP-006 artifact passed source, validator, and signature review only; every FP-006 capability stays off until its live check passes. The preceding `49514a1...` plain-text identity artifact passed package review, installation, and authenticated loading. Broad or unlisted Messages mutations, helper events, FaceTime, historical helpers, and public reinjection remain disabled. Role receipts live under Gator's private state, and attachment staging remains isolated under the exact `bluebubbles-helper/uploads/gator-server` child. |

Attachment staging remains isolated under the exact `bluebubbles-helper/uploads/gator-server` child.

These are ordinary sticky `tmutil addexclusion` exclusions, not fixed-path `-p` exclusions. Each
production startup checks the current directory and reapplies the exclusion only when needed, because
deleting and recreating a directory creates a new inode. Tests and embedded backend callers do not
change Time Machine settings: only the two production bbd entrypoints explicitly enable the bounded
exclusion helper. Exclusion failure remains nonfatal, so a live-Mac acceptance run must verify each
effective path with `tmutil isexcluded` without recording a private home path in shared evidence.
Startup exclusions apply only to the exact named live roots. An operator-created stopped-state backup
outside those roots has its own Time Machine status and must be checked separately; inclusion is not
encryption and is not proof of an off-device backup.

## Install, upgrade, and rollback boundary

There is no automatic upgrade channel or in-app updater. Development setup is documented in the
[root README](../README.md#development). A package produced by `npm run build` or
`npm run package:smoke` is an ad-hoc local verification artifact, and one produced by
`npm run package:local-signed` is a local Apple Development-signed package that is not notarized.
Never pass either kind to the trusted installer.

### Moving from an Intel Mac

Gator has no Intel/x64 or universal package, so its ARM64 package is not an in-place upgrade for an
Intel installation. Move to an Apple Silicon Mac running macOS 15 or later, perform a fresh Gator
install and setup, then reconfigure the server and external services and re-pair its clients. Keep the
old Intel installation stopped and retain its complete stopped-state backup until the new host passes
the required health checks.

Do not copy `config.db` by itself: its vaulted credential ciphertext depends on a separate data key
in the original account's login Keychain. The restore procedure below is for matching state and
Keychain material under its stated account boundary; it is not a generic cross-Mac whole-state
migration procedure. Without a separately reviewed migration of both boundaries, configure the new
host from scratch.

This installer path applied to candidates built by the hosted workflow retired on 2026-11-06; it is
kept for reference. For such a candidate, download its seven fixed draft assets and verify
`SHA256SUMS` plus the GitHub attestations before installation. Run the installer as the logged-in
account that will launch Gator, not as root; it asks for `sudo` only for protected staging and the
`/Applications` swap:

```bash
GATOR_EXPECTED_TEAM_ID="ABCDEFGHIJ"
GATOR_RELEASE_ASSETS="/path/to/downloaded-release-assets"
GATOR_RELEASE_REPOSITORY="OWNER/REPOSITORY"
GATOR_RELEASE_TAG="vX.Y.Z"
GATOR_RELEASE_COMMIT="0123456789abcdef0123456789abcdef01234567" # approved release record
(
  cd "$GATOR_RELEASE_ASSETS"
  shasum -a 256 -c SHA256SUMS
  GATOR_ATTESTATION_POLICY=(
    --repo "$GATOR_RELEASE_REPOSITORY"
    --signer-workflow "$GATOR_RELEASE_REPOSITORY/.github/workflows/main.yml"
    --signer-digest "$GATOR_RELEASE_COMMIT"
    --source-ref "refs/tags/$GATOR_RELEASE_TAG"
    --source-digest "$GATOR_RELEASE_COMMIT"
    --deny-self-hosted-runners
  )
  while read -r digest subject; do
    [ -n "$digest" ]
    gh attestation verify "$subject" "${GATOR_ATTESTATION_POLICY[@]}" \
      --predicate-type 'https://slsa.dev/provenance/v1'
  done < SHA256SUMS
  gh attestation verify SHA256SUMS "${GATOR_ATTESTATION_POLICY[@]}" \
    --predicate-type 'https://slsa.dev/provenance/v1'
  gh attestation verify "Gator-$GATOR_RELEASE_TAG-arm64.dmg" \
    "${GATOR_ATTESTATION_POLICY[@]}" --predicate-type 'https://cyclonedx.org/bom'
)
GATOR_EXPECTED_TEAM_ID="$GATOR_EXPECTED_TEAM_ID" \
  bash packages/server/scripts/install-gator.sh \
    "$GATOR_RELEASE_ASSETS/Gator-$GATOR_RELEASE_TAG-arm64.dmg"
```

Keep `gator-rcs-corresponding-source.tar.gz` available beside every distributed DMG. It contains the
same-tag sidecar source, vendored Go dependencies, exact offline build command, and a checksummed
internal inventory; the retired workflow rejected it unless that offline build matched the tracked
sidecar. `npm run check:security` performs that same rebuild-and-compare proof locally today.

Use the approved public Developer Team ID, not a value copied from the candidate itself. The
installer validates the DMG and contained app independently, mounts read-only, pins the ARM64
architecture, bundle/signature identifier, Team ID, Developer ID authority, secure timestamp,
notarization staple, and Gatekeeper result, then stages a root-owned copy. The installed tree is
also marked user-immutable, so the logged-in administrator cannot replace it through the otherwise
writable `/Applications` directory without the trusted installer's explicit `sudo` step. The
installer moves an existing app to a private rollback location and restores and relaunches it
automatically if final identity, permissions, or launch checks fail. It never clears quarantine.
Remote deployment uses a private random directory, SSH key authentication, and an interactive
`sudo` prompt; unattended root filesystem access is not supported.

Before a future approved upgrade:

1. Record the installed version, source commit, architecture, macOS version, enabled ingress
   methods, and the time of the change.
2. Quit Gator and take the offline state backup below. Verify the separate message archive if it is
   part of the recovery objective.
3. Keep the previous app artifact and the matching pre-upgrade state backup together. Do not run an
   older binary against state already changed by a newer version; backward database compatibility is
   not guaranteed.
4. Define a health check before changing anything: local dashboard, authenticated API, send/receive,
   notifications, and any enabled RCS or remote-ingress path.

A rollback means restoring both the previous app artifact and its matching offline state. Preserve
the failed post-upgrade state for diagnosis first. This production rollback procedure remains
unproven until the production-like `REL-02` install/rollback drill passes.

For a deliberate rollback, never let the older app open the newer state. With Gator and every
watchdog stopped, preserve the post-upgrade state at a unique owner-only path and leave the canonical
state path absent. Reinstall the previously verified DMG with the installer from its reviewed tagged
commit, using the same approved Team ID as above:

```bash
GATOR_PREVIOUS_DMG="/path/to/Gator-vX.Y.Z-arm64.dmg"
GATOR_PREVIOUS_INSTALLER="/path/to/reviewed-tag/packages/server/scripts/install-gator.sh"
GATOR_EXPECTED_TEAM_ID="ABCDEFGHIJ" \
  bash "$GATOR_PREVIOUS_INSTALLER" "$GATOR_PREVIOUS_DMG"
```

Quit the freshly started previous app, then use the restore procedure below with its matching
pre-upgrade backup and verify every enabled health check before restoring public ingress. Preserve
the temporary fresh state and the failed post-upgrade state until the rollback is accepted.

### Old configuration databases

Gator no longer converts two kinds of credentials that only a few 2026 builds saved. Production's own
`config.db` is past both, so this matters only if you open an older copy of `config.db`, for example
from an old backup.

**A shared password saved only in its old encrypted form** (by a build from 2026-08-30 to
2026-09-09). Gator refuses to start, and `bbd.log` shows
`config vault found a shared password saved in an old encrypted form; result=startup-aborted; recovery=open-once-with-gator-2.0.17`.
Gator leaves the encrypted password untouched, so the copy can still be converted. Opening it still
updates its database format and removes the retired zrok token, as any Gator from 2.0.17 on would.

1. Quit Gator and take the [offline application-state backup](#offline-application-state-backup).
2. Install the newest Gator from 2.0.17 to 2.0.25 that you have, preferably 2.0.25, with the
   installer command from the rollback steps above. Unlike a rollback, leave this copy in place so
   that release opens it.
3. Start it once on the Mac whose login Keychain holds this copy's data key, with the Keychain
   unlocked, so it converts the password. Quit it, then reinstall the current version.
4. If that release starts with its saved credentials locked (`bbd.log` shows
   `config vault data-key acquisition failed` or `config vault unavailable`), set a new shared
   password in its Settings instead, then quit it and reinstall the current version.

This is the one exception to the rule against running an older Gator on state that a newer one has
changed. It is safe here because Gator 2.0.17 to 2.0.25 use the same database migrations (v1-v15)
as this version, and this version left the password untouched.

**Credentials kept only in the old `bluebubbles-server` Keychain service** (a `config.db` from
before 2026-07-30). Gator starts, but those credentials (for example the Firebase OAuth client
secret or the Cloudflare token) are blank: enter them again in Settings. To bring them back instead,
take a copy that no Gator newer than 2.0.25 has opened and open it once with a release from 2.0.17
to 2.0.25, as in steps 1 to 3 above, on the Mac whose login Keychain holds those items.

## Liveness and optional watchdog health

Gator's built-in **Auto Start** setting controls whether the packaged app is launched at the next
login. It does not detect a running-but-unresponsive process. An operator who requires automatic
hang recovery may install a separate per-user `launchd` watchdog, but that watchdog is host
configuration—not part of the Gator artifact—and must be reviewed for the exact app path and port.

Use the unauthenticated loopback liveness route for the watchdog. The example port is the fresh-
install default; replace it with the host's configured plain-HTTP port. Keep a short request deadline
so an unresponsive daemon cannot also hang its watchdog.

```bash
GATOR_PORT="1234"
curl --fail --silent --show-error --max-time 5 \
  "http://127.0.0.1:${GATOR_PORT}/api/v1/ping"
# Expected exact body: {"status":200,"message":"Success","data":{"pong":true}}
```

`/api/v1/ping` and `/api/v1/health` prove only that the HTTP process can answer a minimal request.
They deliberately do not expose subsystem details. `GET /api/v1/admin/health` is the richer
aggregate, but it is restricted to the Electron shell's per-boot local-admin capability. Do not
copy that capability into a watchdog file or weaken the route to make it scriptable. Review the
dashboard's service status and alerts separately for RCS, notifications, TLS, a public tunnel, and
disabled Private API compatibility state that still needs cleanup. A service is required for that
installation whenever the operator has enabled or configured it; a disabled service is optional.
Failure of an enabled service is an incident, but it should not automatically restart an otherwise
healthy iMessage server.

The repository keeps a non-executable quarantine marker at
[`docs/ops/gator-watchdog.sh`](ops/gator-watchdog.sh) so links to the old host-specific incident
artifact fail safely. It exits without monitoring or recovery and contains none of the former kill
logic. Do not copy, install, source, or derive a watchdog from that file. If this installation needs
an external watchdog, create and review a host-owned implementation against all of these rules:

1. Replace its app path, port, log path, counter-file names, and LaunchAgent label for the target
   account. Never copy addresses or paths from `PROD_OPS.md`.
2. Run it as the same logged-in user as Gator. Do not use a system LaunchDaemon or root; those
   contexts have different Keychain and macOS privacy permissions.
3. Require multiple consecutive failed liveness probes before restart (the reviewed example uses
   three 30-second failures) and clear the counter after a successful probe. This delay prevents a
   brief busy period from causing a restart loop.
4. Stop or restart only a `launchd` job or exact process identity that the watchdog itself owns and
   has revalidated. Never use `pkill -f`, process-name matching, or `lsof | xargs kill` listener
   cleanup; a port number does not prove process ownership.
5. Keep the watchdog log owner-only and record only timestamps and fixed health states—never URLs
   containing grants, passwords, configuration rows, tokens, or raw daemon output.
6. Count the app as gone only when two checks at least 25 seconds apart both find no main process:
   Gator's own Full Restart and its Terminal restart briefly have none. Reopen it only when no
   process from the app bundle is left, nothing answers on its port, and its state folder exists. A
   missing state folder means an erase or a restore is under way, and opening the app would create
   fresh state.
7. Bound every recovery: stop after a few reopens a day, with one fixed log line that asks for a
   person. A watchdog that also restarts a hung app must give a newly started app a few minutes
   before failed probes count, signal one exact main process at most once with `SIGTERM`, and never
   escalate to `SIGKILL`.

For an installed per-user watchdog, this read-only check shows whether `launchd` knows the job and
whether recent probes failed. Substitute the deployed label and log path.

```bash
GATOR_WATCHDOG_LABEL="com.example.gator.watchdog"
GATOR_WATCHDOG_LOG="$HOME/Library/Logs/gator-watchdog.log"
launchctl print "gui/$(id -u)/${GATOR_WATCHDOG_LABEL}" | \
  grep -E 'state|run interval|last exit code'
tail -n 50 "$GATOR_WATCHDOG_LOG"
```

A production-like acceptance drill must record the exact artifact/commit, macOS version, port,
watchdog configuration checksum, failure threshold, timestamps, and sanitized result. In a planned
maintenance window, suspend only the exact daemon process long enough to cross the configured
threshold, observe the expected failed-probe count and bounded restart, and confirm a fresh liveness
response plus every enabled service afterward. Keep the process identifier and private paths out of
shared evidence. If automatic recovery fails or flaps, disable the watchdog, resume/reopen Gator
manually, and treat that result as a release blocker rather than increasing kill scope.

A watchdog that only reopens a missing app, and never stops or signals a process, is accepted with
a quit drill instead: quit the app normally, observe the empty checks and one bounded reopen, then
confirm a fresh liveness response plus every enabled service.

## Gator won't start

If Gator's background service cannot start, Gator shows **Gator couldn't start**, names the part that
failed, and closes. Nothing is deleted. Gator does not retry a failed first start by itself, so it
stays off until you reopen it.

1. Click **Open Log Folder** in that box, or open `~/Library/Logs/Gator` in Finder
   (**Go → Go to Folder**). In the newest `bbd.log`, find the last line that contains
   `bbd backend failed to start`, for example
   `bbd backend failed to start; result=exiting; part=settings; error=SqliteError; sqlite=SQLITE_BUSY; details=omitted`.
   For `part=services`, a line shortly above it names the service, for example
   `lifecycle: service transition; phase=start; outcome=failed-rollback; serviceOrdinal=20; service=http; code=EADDRINUSE errno=-48`.
   `startup-error.log` in the same folder repeats the part. These startup lines contain only fixed
   labels and codes, but treat every log as private.
2. Two checks find most data-folder problems. Gator refuses links, and items owned by another user,
   inside its data folder (a common cause is starting Gator once with `sudo`):

    ```bash
    GATOR_STATE="$HOME/Library/Application Support/gator-server"
    find "$GATOR_STATE" -maxdepth 2 -type l ! -name 'Singleton*'   # links Gator will not follow
    find "$GATOR_STATE" ! -user "$USER"                           # items owned by someone else
    ```

    The `Singleton*` links belong to the Electron shell and are normal. Put the real folder back where
    a link was, and change ownership only for items you recognize.

3. Find the part in the table, apply the fix, and reopen Gator. If nothing fits, quit Gator, take the
   [offline application-state backup](#offline-application-state-backup), and keep the logs before
   changing anything else. Never delete `config.db`, the Keychain data key, `cursor.json` or
   `message-state-witness/anchor.json` to get past a startup error.

| `part=` | What Gator was setting up | What to do |
| --- | --- | --- |
| `data-folders` | the data folder and `cache/private-temp` | Run the step 2 checks. A common cause is moving `cache` to another disk and leaving a link in its place. |
| `settings` | `config.db` and the Keychain-protected credentials | `sqlite=SQLITE_BUSY` or `SQLITE_LOCKED`: quit any other Gator, BlueBubbles, database browser or `sqlite3` window that has `config.db` open. `SQLITE_FULL` or `code=ENOSPC`: free disk space. `SQLITE_CORRUPT` or `SQLITE_NOTADB`: follow [Restore or rollback application state](#restore-or-rollback-application-state). `SQLITE_READONLY`, `code=EACCES` or `code=EPERM`: run the step 2 ownership check. No code, right after installing an older Gator: reinstall the newer one, because an older version cannot open newer state ([Install, upgrade, and rollback boundary](#install-upgrade-and-rollback-boundary)). An earlier line that contains `result=startup-aborted` means a check of the saved credentials failed: see [macOS Keychain failure](#macos-keychain-failure). If that line is `config vault found a shared password saved in an old encrypted form; result=startup-aborted; recovery=open-once-with-gator-2.0.17`, the `config.db` is too old for this version instead: see [Old configuration databases](#old-configuration-databases). |
| `messages-database` | reading Apple's `chat.db` | A missing or unreadable `chat.db` no longer stops Gator. Run the step 2 checks, then keep the logs and report the line. |
| `helper` | attachment staging and the Messages helper | Run the step 2 checks. |
| `send-history` | Contacts and Find My | A damaged or unopenable `send-idempotency.db` or `scheduled-send-idempotency.db` no longer stops Gator: see the `send-idempotency` row under [Gator is running but Service Status shows Degraded or Unhealthy](#gator-is-running-but-service-status-shows-degraded-or-unhealthy). For this part, run the step 2 checks; otherwise keep the logs and report the line. |
| `message-sync` | message-sync bookkeeping in `config.db` | Same as `settings` (usually a full disk, or `config.db` held open by another app). |
| `notifications`, `scheduled-messages`, `runtime-setup` | push, webhooks, the RCS database and media cache, scheduled sends, message backup, remote access, the web server | Run the step 2 checks (for example a linked `cache/rcs-media`). Otherwise keep the logs and report the line. |
| `services` | starting the background services | `service=http` with `code=EADDRINUSE`: another app is using Gator's port. Run `lsof -nP -iTCP:<port> -sTCP:LISTEN` with your port and quit that app, or wait a minute if an old Gator is still closing. `service=application-database`: see `settings`. Anything else: keep the logs and report the line. |
| `unknown`, `not-reported`, or no part | before the service could name a step | A `startup-error.log` line that ends with `part=not-reported` means the background service stopped before it could name a part. Read `startup-error.log`. Reinstall the same Gator version if it mentions a missing or changed bundled file. |

### Gator is running but Service Status shows Degraded or Unhealthy

Some parts can fail without stopping Gator. **Home → Service Status** then shows that row as Degraded
(or Unhealthy), and Readiness may say Not ready. The dashboard shows only each row's name, its status
badge and whether it is required. The reason is one line in `bbd.log`, written when the problem
starts (and usually another when it clears). Unless the table says the row recovers by itself, fix
the cause, then quit and reopen Gator (or use **Debug & Logs → Manage → Full Restart**).

| Row | `bbd.log` line starts with | Meaning and fix |
| --- | --- | --- |
| `read-path` | `message sync is unavailable` | The message-sync stream for phones is off. Reading and delivering messages still work, and Gator retries on every poll. If it lasts more than a minute, quit and reopen Gator. If the line comes back after that, run `ls -l "$HOME/Library/Application Support/gator-server/message-state-witness/anchor.json"`: it must be one normal file you own, with link count 1, under 1 KB. Only if it is a link, has a link count above 1, belongs to another user, or is larger: quit Gator, move it into a dated backup folder, and reopen. Phones then re-sync their message history once. Do not move it for any other reason (see [Synchronization after an application-state restore](#synchronization-after-an-application-state-restore)). |
| `read-path` | `read path: cursor.json could not be used` | Gator skipped messages already in `chat.db` instead of sending them again. Messages that arrived while it was off, or in its first few seconds after starting, were not pushed or sent to webhooks (phones still fetch them on their next sync). Nothing to fix unless `read path: cursor.json could not be saved` follows (see the next row). A missing `cursor.json` is handled the same way and logs `read path: no saved cursor.json` instead (normal on a new install), so deleting `cursor.json` never helps. |
| `read-path` | `read path: cursor.json could not be saved` | Gator cannot save its place in `chat.db`, usually because the disk is full. New messages are still sent once each, but if Gator restarts before this clears, the messages since the last save are sent once more. If `cursor.json` was never saved (for example a new install on a full disk), a restart skips them instead, as for a missing file. Free disk space. Otherwise quit Gator, then in the data folder (`~/Library/Application Support/gator-server`) run `cp cursor.json cursor.json.new && mv cursor.json.new cursor.json` (fixes a second hard link) or `sudo chown "$USER" cursor.json` (fixes another owner), and reopen. Gator retries on every poll and logs `read path: cursor.json saved again` when it clears. |
| `chat-database` and `read-path` (Unhealthy) | `backend: read path degraded; source=chat-database` | `outcome=unavailable`: Gator could not open `chat.db`. Grant Full Disk Access, then reopen Gator. On a Mac that boots with `amfi_get_out_of_my_way=1`, do not change Full Disk Access: keep the logs and get it reviewed (see [One-time AMFI-on window for privacy grants](#one-time-amfi-on-window-for-privacy-grants)). `outcome=unreadable`: Gator opened `chat.db` but could not read it. Quit and reopen Gator; if it repeats, keep the logs and report it. Never edit `chat.db`. |
| `application-database` | `config vault` | Saved credentials are locked, so features that need them (for example push, DDNS, zrok and SMB) and credential changes stop working. Unlock the login Keychain, then quit and reopen Gator. See [macOS Keychain failure](#macos-keychain-failure). |
| `send-idempotency` | `send history:` | A line that says `aged out` is routine housekeeping (old failed-send and legacy rows were removed, with counts only) and needs nothing. Otherwise the line names the file; the other file keeps working. `send-idempotency.db`: sends from phones are refused (the phone shows an error) until it is fixed; receiving messages and pushes still work. `scheduled-send-idempotency.db`: scheduled messages wait (they stay pending, and `scheduler: paused because` follows) and all overdue ones send right after the fix, so first check **Scheduled Messages** and delete any that should no longer go out, while Gator still runs. Gator opens these files only when it starts, so quit and reopen Gator after any fix below. Fix anything the step 2 checks of [Gator won't start](#gator-wont-start) found first. Then go by the line's code. `sqlite=SQLITE_BUSY` or `SQLITE_LOCKED`, `SQLITE_FULL` or `code=ENOSPC`, and `SQLITE_READONLY`, `code=EACCES` or `code=EPERM`: the same fixes as the `settings` row of [Gator won't start](#gator-wont-start), for the named file. No code, right after installing an older Gator: reinstall the newer one. Otherwise, in the data folder (`~/Library/Application Support/gator-server`) run `ls -l send-idempotency.db scheduled-send-idempotency.db`. If the link count (the second column) is above 1 for the named file, quit Gator, run `cp send-idempotency.db send-idempotency.db.new && mv send-idempotency.db.new send-idempotency.db` (for the scheduled file, put `scheduled-` in front of each name), and reopen. This keeps the send history. Only if none of this applies, treat it as a damaged file (for example `sqlite=SQLITE_CORRUPT`): quit Gator, move only the named file and its `-journal` file, if there is one, into a new dated folder (do not delete them), leave the other file where it is, and reopen. Gator then forgets which recent sends it already handled, so a phone that retries one could send it twice (for the scheduled file, a scheduled message that was interrupted mid-send could go out twice). Check in Messages before resending anything a phone shows as failed. |
| `webhook-dispatcher` | `webhooks: startup checks did not finish` | Stored webhooks are unchanged, but webhooks may not send. Unlock the Keychain (or quit other apps that hold `config.db` open), then quit and reopen Gator. |
| `webhook-dispatcher` | `webhook delivery failed` | At least one webhook's latest delivery failed, usually because its receiver answered with something other than HTTP 2xx (for example 401 after a token change) or could not be reached. A legacy URL that **API & Webhooks** marks as blocked fails every time. Gator does not say which webhook it is: on **API & Webhooks**, look for a row marked as blocked, or one whose **Last delivered** is **Never** or has stopped moving. Fix the receiver or the URL, or delete the webhook. The row recovers by itself: each webhook that accepts a delivery again logs `webhook delivery recovered` (`failing_webhooks=` counts the ones still failing), and a deleted webhook stops counting at the next event. Restarting Gator only hides the problem: Gator forgets which webhooks failed, so the row shows Healthy until the next event sent to a broken webhook fails again. |
| (none; often with `application-database`) | `webhook store list failed` | Saved webhooks could not be read, so events are not sent to webhooks. Logged once; `webhook store list recovered` follows when it clears. Usually the login Keychain is locked: unlock it, and if the line does not clear, quit and reopen Gator. |
| `notification-warm-up` | `push: saved device credentials could not be read` or `push: the saved server installation id could not be read` | A row in `config.db` is damaged, so pushes are paused (or V3 encrypted pushes are skipped). Gator checks again on every push and logs a `... can be read again` line when it clears. Until then, **Devices → Send Test Notification** may wrongly say that no devices are registered. If it does not clear, quit Gator and restore the latest offline application-state backup. Never edit `config.db` while Gator runs. |
| `upload-staging-sweeper` | `upload staging check failed` | Gator cannot use its upload staging folder, `~/Library/Containers/com.apple.MobileSMS/Data/Library/Application Support/bluebubbles-helper/uploads/gator-server`, so it refuses photo, file, voice, contact card, location and group photo sends until the folder is fixed. A scheduled attachment that comes due meanwhile is marked failed; send it again after the fix. The line ends with a code or with `details=omitted`: `code=EEXIST` means a file is where the folder belongs, `code=EACCES` or `code=EPERM` means Gator may not open or create it, and `details=omitted` usually means the path is a link or belongs to another user. Quit Gator and run `ls -ld "$HOME/Library/Containers/com.apple.MobileSMS/Data/Library/Application Support/bluebubbles-helper/uploads/gator-server"` in Terminal. It must be a real folder (not a link) that you own: in the line it prints, a folder starts with `d`, a link starts with `l`, and the third column is the owner. Move anything else that is there into a dated backup folder (do not delete it), then reopen Gator, which recreates the folder. If the folder cannot be created at all, grant Full Disk Access (on a Mac that boots with `amfi_get_out_of_my_way=1`, keep the logs and get it reviewed instead). When the fix worked, Service Status shows `upload-staging-sweeper` Healthy after you reopen Gator. If the folder is fixed while Gator keeps running, Gator notices at its next 5-minute check and logs `upload staging check passed`. An extra item inside one upload folder no longer causes this row; see `upload staging cleanup incomplete`. |
| `private-api-helper-injector` | `helper injection paused after repeated crashes` | Messages crashed five times in a row at launch with the helper. Gator tries again after 30 seconds, 2 minutes and 10 minutes. If `helper injection disabled for this run` follows, quit and reopen Gator. If this keeps happening after a macOS update, the helper needs an update. |
| `rcs-retention` | `rcs retention: a newer table could not be pruned` | The hourly RCS cleanup could not prune the short tmp id or attachment parts table in `rcs.db` (only a damaged or tampered file causes this). The rest of the cleanup still ran, and RCS keeps working. The row shows Degraded, or Unhealthy if the media cleanup fails at the same time. Gator logs `rcs retention: newer tables are pruned again` when a later pass succeeds. Otherwise quit and reopen Gator, and if the row stays Degraded or Unhealthy, keep the logs and report the line. The row also shows Degraded, with no line, while any other RCS cleanup fails (Unhealthy while both the metadata and the media cleanup fail); it retries every hour, so do the same only if that lasts. |
| (stays Healthy) | `scheduler: stored scheduled messages could not be read and are skipped` | Some scheduled messages saved by an older version cannot be read. They are hidden and never sent; the others keep sending. Remove them with **Scheduled Messages → Delete All** (this also removes the valid ones), or leave them. |
| (stays Healthy) | `scheduler: a due message waits` | Attachment uploads or the send history were busy when a scheduled message came due, so nothing was sent yet. Gator tries again every 15 seconds for up to 15 minutes after its time, then marks it failed. A later scheduled message to the same chat may go out before it. Nothing to do unless it ends up failed; then send it again. |
| (stays Healthy) | `upload staging cleanup incomplete` | Gator could not inspect or delete some upload folders (`failed_count=` says how many) inside the upload staging folder named in the `upload-staging-sweeper` row. One line on its own can be harmless (a folder that was being deleted at that moment); act only when it appears on two or more 5-minute checks in a row. Sends keep working; only those folders stay. The usual cause is an extra item in a `gator-upload-*` or `gator-icon-*` folder (each may hold only one file), often a Finder `.DS_Store`, or an item with one of those names that is not a real folder you own. Look in Terminal, because opening the folder in Finder can itself create a `.DS_Store`: `ls -la "$HOME/Library/Containers/com.apple.MobileSMS/Data/Library/Application Support/bluebubbles-helper/uploads/gator-server"/gator-*` lists each folder, and each must show exactly one file besides `.` and `..`. Remove only the extra item, or move a wrongly named item into a dated backup folder. Gator can keep running: the line stops at the next 5-minute check, and Gator deletes each fixed folder by itself within about 40 minutes. A folder from a send that was handed to Messages keeps a little upload space reserved until then (or until Gator restarts); only hundreds of them could make sends fail. |
| (stays Healthy) | `rcs cache: a newer table could not be emptied` | An unpair (`clear=unpair`) or a new phone or pairing (`clear=new-pairing`) could not empty the short tmp id or attachment parts table in `rcs.db` first (only a damaged or tampered file causes this). Gator still replaced `rcs.db` with a new file, so nothing from before is used again. Keep the logs and report the line. |
| (stays Healthy) | (none) | Every photo, file and voice send fails on the phone while nothing else is uploading, and Service Status still shows Healthy (the phone says the server rejected the upload before dispatch, or that delivery may have occurred; a scheduled attachment logs `scheduler: a due message waits` and is marked failed after 15 minutes). First check free disk space: run `df -h ~` in Terminal and look at the Avail column. Gator refuses an upload that would leave less than 1 GiB free, so if space is that low, free some up and send again. If there is enough space, the cause is in Gator: it counts upload slots and staging space in memory, and it frees an upload slot by itself once that slot has been held for 40 minutes, so if this lasts longer than 40 minutes, a send failed to give back its staging space, which stays counted until Gator restarts. Check in Messages that nothing went out, quit and reopen Gator, and report it with the logs. |
| `scheduler` | `scheduler: a waiting message could not be put back in the queue` | A scheduled message that was waiting for busy uploads or a busy send history could not be returned to the queue. Nothing was sent. It stays in Sending, where it cannot be edited or deleted, until Gator restarts; other scheduled messages keep sending. Quit and reopen Gator: startup puts it back in the queue and it sends then, possibly late. |

## Offline application-state backup

The following example uses only synthetic destinations. Choose an owner-only encrypted destination
and substitute its path. First inventory and boot out every operator-installed watchdog so nothing
can relaunch Gator during the copy; only then change the confirmation variable to `yes`. The
parenthesized block runs in a fail-closed subshell, so a failed gate cannot fall through to the
publication rename.

The block never opens the live databases; their integrity checks run on the copy. It asks Gator to
quit only while Gator still runs. Over SSH, stop Gator yourself first with `kill -TERM` and the ID of
the process that `ps -axo pid=,comm=` lists as `/Applications/Gator.app/Contents/MacOS/Gator`
(Gator 2.0.15 and later treat that as a normal quit), because AppleScript started over SSH can wait
for a permission prompt on the Mac's screen. Then wait until
`/usr/bin/pgrep -f '^/Applications/Gator\.app/'` prints nothing before you run the block.

```bash
(
  set -euo pipefail

  GATOR_STATE_DIR="$HOME/Library/Application Support/gator-server"
  GATOR_BACKUP_DIR="/Volumes/ExampleBackup/Gator/state-YYYYMMDD-HHMMSS"
  # Change this to yes only after inventorying and booting out every operator-installed watchdog.
  GATOR_WATCHDOG_DISABLED_CONFIRMED="no"

  path_is_absent() {
    test ! -e "$1" && test ! -L "$1"
  }

  move_directory_exact() {
    local source="$1" destination="$2" source_identity
    test -d "$source" && test ! -L "$source" || {
      echo "Move source is not a direct directory: ${source}" >&2
      return 2
    }
    source_identity="$(/usr/bin/stat -f '%d:%i' "$source")" || return 2
    path_is_absent "$destination" || {
      echo "Move destination is no longer absent: ${destination}" >&2
      return 2
    }
    if /bin/mv -n "$source" "$destination"; then
      if path_is_absent "$source" && test -d "$destination" && test ! -L "$destination" &&
        test "$(/usr/bin/stat -f '%d:%i' "$destination")" = "$source_identity"
      then
        return 0
      fi
    elif test -d "$source" && test ! -L "$source" && path_is_absent "$destination" &&
      test "$(/usr/bin/stat -f '%d:%i' "$source")" = "$source_identity"
    then
      echo "Directory move failed without changing either path" >&2
      return 1
    fi
    echo "CRITICAL: directory move ended in an ambiguous state; inspect both exact paths" >&2
    return 2
  }

  assert_private_root() {
    local directory="$1"
    test -d "$directory" && test ! -L "$directory" || return 1
    test "$(/usr/bin/stat -f '%u' "$directory")" = "$(/usr/bin/id -u)" || return 1
    test "$(/usr/bin/stat -f '%Lp' "$directory")" = "700" || return 1
  }

  assert_private_nonsymlink_tree() {
    local directory="$1" first_link
    assert_private_root "$directory" || return 1
    first_link="$(/usr/bin/find "$directory" -type l -print -quit)" || return 1
    test -z "$first_link" || {
      echo "Gator state contains an unexpected symbolic link" >&2
      return 1
    }
  }

  # Print each lsof line that should stop this block. Spotlight's indexer (a process whose name
  # starts with mdworker) may read a file for a moment. A read-only handle (a numbered descriptor
  # ending in r, such as 3r) cannot change the state, so only those lines are skipped. Every
  # other line, including an lsof warning, is printed.
  blocking_state_handles() {
    /usr/bin/awk '
      NF == 0 || ($1 == "COMMAND" && $2 == "PID") { next }
      $1 ~ /^mdworker/ && $4 ~ /^[0-9]+r$/ { next }
      { print }'
  }

  assert_gator_stopped() {
    local state_root="$1" entry lsof_output lsof_status=0 open_handles pgrep_status
    if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
      echo "Gator still has an installed-bundle process" >&2
      return 1
    else
      pgrep_status=$?
    fi
    test "$pgrep_status" -eq 1 || {
      echo "The Gator process check itself failed" >&2
      return 1
    }
    # lsof also exits 1 when it finds open files, so its output decides.
    lsof_output="$(/usr/sbin/lsof -nP +D "$state_root" 2>&1)" || lsof_status=$?
    test "$lsof_status" -le 1 || {
      echo "The state-handle check itself failed" >&2
      return 1
    }
    open_handles="$(printf '%s\n' "$lsof_output" | blocking_state_handles)" || return 1
    test -z "$open_handles" || {
      echo "Gator state still has an open handle:" >&2
      printf '%s\n' "$open_handles" | /usr/bin/head -n 5 >&2
      return 1
    }
    # rcs-refresh.sock belonged to the retired cookie-refresh helper. Gator no longer creates it,
    # so a leftover one from an older version is harmless and can be deleted.
    for entry in SingletonCookie SingletonLock SingletonSocket; do
      if test -e "${state_root}/${entry}" || test -L "${state_root}/${entry}"; then
        echo "Gator still has a transient runtime entry: ${entry}" >&2
        return 1
      fi
    done
  }

  assert_gator_database_files() {
    local directory="$1" database database_path
    for database in \
      config.db \
      rcs.db \
      send-idempotency.db \
      scheduled-send-idempotency.db \
      Cookies \
      DIPS \
      "Trust Tokens"
    do
      database_path="${directory}/${database}"
      test -f "$database_path" && test ! -L "$database_path" || {
        echo "Missing or unsafe Gator database: ${database}" >&2
        return 1
      }
      test "$(/usr/bin/stat -f '%u' "$database_path")" = "$(/usr/bin/id -u)" || return 1
      test "$(/usr/bin/stat -f '%l' "$database_path")" = "1" || return 1
    done
  }

  verify_gator_databases() {
    local directory="$1" database result database_path
    assert_gator_database_files "$directory"
    for database in \
      config.db \
      rcs.db \
      send-idempotency.db \
      scheduled-send-idempotency.db \
      Cookies \
      DIPS \
      "Trust Tokens"
    do
      database_path="${directory}/${database}"
      result="$(/usr/bin/sqlite3 -nofollow -safe -batch -bail "$database_path" \
        'PRAGMA query_only=ON; PRAGMA quick_check;')" || return 1
      test "$result" = "ok" || {
        echo "Gator database check failed: ${database}" >&2
        return 1
      }
    done
  }

  test "$GATOR_WATCHDOG_DISABLED_CONFIRMED" = "yes" || {
    echo "Inventory and disable every operator-installed Gator watchdog first" >&2
    exit 1
  }
  assert_private_root "$GATOR_STATE_DIR"
  GATOR_STATE_DIR="$(/bin/realpath "$GATOR_STATE_DIR")"
  GATOR_BACKUP_PARENT="$(/usr/bin/dirname "$GATOR_BACKUP_DIR")"
  GATOR_BACKUP_NAME="$(/usr/bin/basename "$GATOR_BACKUP_DIR")"
  test -d "$GATOR_BACKUP_PARENT"
  GATOR_BACKUP_PARENT="$(/bin/realpath "$GATOR_BACKUP_PARENT")"
  test "$(/usr/bin/stat -f '%u' "$GATOR_BACKUP_PARENT")" = "$(/usr/bin/id -u)"
  test "$(/usr/bin/stat -f '%Lp' "$GATOR_BACKUP_PARENT")" = "700"
  test "$GATOR_BACKUP_NAME" != "." && test "$GATOR_BACKUP_NAME" != ".."
  GATOR_BACKUP_DIR="${GATOR_BACKUP_PARENT}/${GATOR_BACKUP_NAME}"
  GATOR_BACKUP_STAGE="${GATOR_BACKUP_DIR}.incomplete"
  case "${GATOR_BACKUP_DIR}/" in
    "${GATOR_STATE_DIR}/"*) echo "Backup destination cannot be inside live state" >&2; exit 1 ;;
  esac
  path_is_absent "$GATOR_BACKUP_DIR" || {
    echo "Backup destination already exists" >&2
    exit 1
  }
  path_is_absent "$GATOR_BACKUP_STAGE" || {
    echo "Backup staging path already exists" >&2
    exit 1
  }
  # Ask Gator to quit only while it still runs. Over SSH, stop it first with
  # kill -TERM <Gator main PID> (Gator 2.0.15 and later treat that as a normal quit) and wait until
  # it has exited, because AppleScript started over SSH can wait for a permission prompt on the
  # Mac's screen.
  if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
    /usr/bin/osascript -e 'tell application id "com.gator.server" to quit'
  fi
  for attempt in {1..20}; do
    assert_gator_stopped "$GATOR_STATE_DIR" >/dev/null 2>&1 && break
    /bin/sleep 1
  done
  assert_gator_stopped "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_STATE_DIR"
  assert_gator_database_files "$GATOR_STATE_DIR"

  /usr/bin/install -d -m 700 "$GATOR_BACKUP_STAGE"
  /usr/bin/ditto "$GATOR_STATE_DIR" "$GATOR_BACKUP_STAGE"
  assert_gator_stopped "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_BACKUP_STAGE"
  /bin/chmod -RN "$GATOR_BACKUP_STAGE"
  /bin/chmod -R u+rwX,go-rwx "$GATOR_BACKUP_STAGE"
  # Check the databases only in the copy. Opening a database, even read-only, can create -wal/-shm
  # files beside it that Spotlight then opens.
  verify_gator_databases "$GATOR_BACKUP_STAGE"
  assert_gator_stopped "$GATOR_STATE_DIR"
  if move_directory_exact "$GATOR_BACKUP_STAGE" "$GATOR_BACKUP_DIR"; then
    :
  else
    exit $?
  fi
  echo "Stopped-state backup verified and published"
)
```

Every `PRAGMA quick_check` on the copy must return exactly `ok`. The checks run only on the copy
because opening a database, even read-only, can create `-wal`/`-shm` files beside it, and Spotlight
may then open them. The live folder gets file-structure checks only. The open-handle check allows
only read-only handles held by Spotlight's indexer (`mdworker`); any other process, any writable
handle, or any `lsof` warning still stops the backup. `-wal`/`-shm` files beside the copy's
databases belong to the copy, so keep them.

The seven names in the example are the layout Gator requires from 2.0.17 on. 2.0.17 moves to
Electron 44.7.0 (Chromium 152), which no longer has Chromium's Shared Storage feature, so a new state
folder never contains `SharedStorage`. A folder used under Electron 42 may still hold an unused
`SharedStorage` file, because Electron 44 does not delete it. Like `Shared Dictionary/db` and
Electron 44's `declarative_performance_observer.db`, it is copied with the folder but not required or
checked. (The stopped copy taken before the 2.0.16 install on 2026-10-10 passed the eight checks of
that time, which still included `SharedStorage`.) When a release changes Electron, list the SQLite
files in a finished copy and, in both the backup and the restore block, add any new name and remove
any name that release no longer creates. If the block refuses because a database is missing, list
the files in the stopped live folder instead (the second command); `file` reads only the first bytes
of each file and does not open the databases:

```bash
find "/Volumes/ExampleBackup/Gator/state-YYYYMMDD-HHMMSS" -type f -exec /usr/bin/file {} + | grep 'SQLite 3.x database'
find "$HOME/Library/Application Support/gator-server" -type f -exec /usr/bin/file {} + | grep 'SQLite 3.x database'
```

A successful copy does not prove vaulted credentials can be decrypted: the original login-Keychain
data key must still be present. Never delete or replace the Gator secrets data-key item while
diagnosing a backup.

The `.incomplete` directory prevents an interrupted or failed check from looking like a completed
backup. Rename it only after all seven checks pass. If any process, open handle (other than
Spotlight's brief read-only reads), transient runtime entry, missing database, or database check
remains, stop and preserve the incomplete copy for diagnosis; do not upgrade or overwrite the last
known-good backup.

Do not copy only `config.db` while leaving its `-wal`/`-shm` files or neighboring state from another
point in time. Back up the whole directory while the app is stopped. Back up custom certificate/key
paths separately, if configured. The message archive has its own destination and lifecycle.

## Restore or rollback application state

Restore only a complete, stopped-state backup to the same macOS account with the matching Keychain.
First move the current state aside so recovery is reversible; never merge a backup into a live state
directory. Inventory and boot out every operator-installed watchdog before changing the confirmation
variable to `yes`. The retained restore source receives file-structure checks only. Database
integrity checks run on the fresh staging copy so SQLite cannot create or update coordination files
beside the retained source. The live state that is moved aside is not opened either, so a damaged
database there cannot block the restore.

```bash
(
  set -euo pipefail

  GATOR_STATE_DIR="$HOME/Library/Application Support/gator-server"
  GATOR_RESTORE_SOURCE="/Volumes/ExampleBackup/Gator/state-YYYYMMDD-HHMMSS"
  # Change this to yes only after inventorying and booting out every operator-installed watchdog.
  GATOR_WATCHDOG_DISABLED_CONFIRMED="no"

  path_is_absent() {
    test ! -e "$1" && test ! -L "$1"
  }

  move_directory_exact() {
    local source="$1" destination="$2" source_identity
    test -d "$source" && test ! -L "$source" || {
      echo "Move source is not a direct directory: ${source}" >&2
      return 2
    }
    source_identity="$(/usr/bin/stat -f '%d:%i' "$source")" || return 2
    path_is_absent "$destination" || {
      echo "Move destination is no longer absent: ${destination}" >&2
      return 2
    }
    if /bin/mv -n "$source" "$destination"; then
      if path_is_absent "$source" && test -d "$destination" && test ! -L "$destination" &&
        test "$(/usr/bin/stat -f '%d:%i' "$destination")" = "$source_identity"
      then
        return 0
      fi
    elif test -d "$source" && test ! -L "$source" && path_is_absent "$destination" &&
      test "$(/usr/bin/stat -f '%d:%i' "$source")" = "$source_identity"
    then
      echo "Directory move failed without changing either path" >&2
      return 1
    fi
    echo "CRITICAL: directory move ended in an ambiguous state; inspect both exact paths" >&2
    return 2
  }

  assert_private_root() {
    local directory="$1"
    test -d "$directory" && test ! -L "$directory" || return 1
    test "$(/usr/bin/stat -f '%u' "$directory")" = "$(/usr/bin/id -u)" || return 1
    test "$(/usr/bin/stat -f '%Lp' "$directory")" = "700" || return 1
  }

  assert_private_nonsymlink_tree() {
    local directory="$1" first_link
    assert_private_root "$directory" || return 1
    first_link="$(/usr/bin/find "$directory" -type l -print -quit)" || return 1
    test -z "$first_link" || {
      echo "Gator state contains an unexpected symbolic link" >&2
      return 1
    }
  }

  # Print each lsof line that should stop this block. Spotlight's indexer (a process whose name
  # starts with mdworker) may read a file for a moment. A read-only handle (a numbered descriptor
  # ending in r, such as 3r) cannot change the state, so only those lines are skipped. Every
  # other line, including an lsof warning, is printed.
  blocking_state_handles() {
    /usr/bin/awk '
      NF == 0 || ($1 == "COMMAND" && $2 == "PID") { next }
      $1 ~ /^mdworker/ && $4 ~ /^[0-9]+r$/ { next }
      { print }'
  }

  assert_gator_stopped() {
    local state_root="$1" entry lsof_output lsof_status=0 open_handles pgrep_status
    if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
      echo "Gator still has an installed-bundle process" >&2
      return 1
    else
      pgrep_status=$?
    fi
    test "$pgrep_status" -eq 1 || {
      echo "The Gator process check itself failed" >&2
      return 1
    }
    # lsof also exits 1 when it finds open files, so its output decides.
    lsof_output="$(/usr/sbin/lsof -nP +D "$state_root" 2>&1)" || lsof_status=$?
    test "$lsof_status" -le 1 || {
      echo "The state-handle check itself failed" >&2
      return 1
    }
    open_handles="$(printf '%s\n' "$lsof_output" | blocking_state_handles)" || return 1
    test -z "$open_handles" || {
      echo "Gator state still has an open handle:" >&2
      printf '%s\n' "$open_handles" | /usr/bin/head -n 5 >&2
      return 1
    }
    # rcs-refresh.sock belonged to the retired cookie-refresh helper. Gator no longer creates it,
    # so a leftover one from an older version is harmless and can be deleted.
    for entry in SingletonCookie SingletonLock SingletonSocket; do
      if test -e "${state_root}/${entry}" || test -L "${state_root}/${entry}"; then
        echo "Gator still has a transient runtime entry: ${entry}" >&2
        return 1
      fi
    done
  }

  assert_gator_database_files() {
    local directory="$1" database database_path
    for database in \
      config.db \
      rcs.db \
      send-idempotency.db \
      scheduled-send-idempotency.db \
      Cookies \
      DIPS \
      "Trust Tokens"
    do
      database_path="${directory}/${database}"
      test -f "$database_path" && test ! -L "$database_path" || {
        echo "Missing or unsafe Gator database: ${database}" >&2
        return 1
      }
      test "$(/usr/bin/stat -f '%u' "$database_path")" = "$(/usr/bin/id -u)" || return 1
      test "$(/usr/bin/stat -f '%l' "$database_path")" = "1" || return 1
    done
  }

  verify_gator_databases() {
    local directory="$1" database result database_path
    assert_gator_database_files "$directory"
    for database in \
      config.db \
      rcs.db \
      send-idempotency.db \
      scheduled-send-idempotency.db \
      Cookies \
      DIPS \
      "Trust Tokens"
    do
      database_path="${directory}/${database}"
      result="$(/usr/bin/sqlite3 -nofollow -safe -batch -bail "$database_path" \
        'PRAGMA query_only=ON; PRAGMA quick_check;')" || return 1
      test "$result" = "ok" || {
        echo "Gator database check failed: ${database}" >&2
        return 1
      }
    done
  }

  test "$GATOR_WATCHDOG_DISABLED_CONFIRMED" = "yes" || {
    echo "Inventory and disable every operator-installed Gator watchdog first" >&2
    exit 1
  }
  assert_private_root "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_RESTORE_SOURCE"
  GATOR_STATE_DIR="$(/bin/realpath "$GATOR_STATE_DIR")"
  GATOR_RESTORE_SOURCE="$(/bin/realpath "$GATOR_RESTORE_SOURCE")"
  GATOR_PREVIOUS_STATE="${GATOR_STATE_DIR}.pre-restore-YYYYMMDD-HHMMSS"
  GATOR_RESTORE_STAGE="${GATOR_STATE_DIR}.restore-incomplete-YYYYMMDD-HHMMSS"
  case "${GATOR_RESTORE_SOURCE}/" in
    "${GATOR_STATE_DIR}/"*) echo "Restore source cannot be inside live state" >&2; exit 1 ;;
  esac
  case "${GATOR_STATE_DIR}/" in
    "${GATOR_RESTORE_SOURCE}/"*) echo "Live state cannot be inside restore source" >&2; exit 1 ;;
  esac
  path_is_absent "$GATOR_PREVIOUS_STATE" || {
    echo "Previous-state preservation path already exists" >&2
    exit 1
  }
  path_is_absent "$GATOR_RESTORE_STAGE" || {
    echo "Restore staging path already exists" >&2
    exit 1
  }
  assert_gator_database_files "$GATOR_RESTORE_SOURCE"

  # Ask Gator to quit only while it still runs. Over SSH, stop it first with
  # kill -TERM <Gator main PID> (Gator 2.0.15 and later treat that as a normal quit) and wait until
  # it has exited, because AppleScript started over SSH can wait for a permission prompt on the
  # Mac's screen.
  if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
    /usr/bin/osascript -e 'tell application id "com.gator.server" to quit'
  fi
  for attempt in {1..20}; do
    assert_gator_stopped "$GATOR_STATE_DIR" >/dev/null 2>&1 && break
    /bin/sleep 1
  done
  assert_gator_stopped "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_STATE_DIR"

  /usr/bin/install -d -m 700 "$GATOR_RESTORE_STAGE"
  /usr/bin/ditto "$GATOR_RESTORE_SOURCE" "$GATOR_RESTORE_STAGE"
  assert_gator_stopped "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_STATE_DIR"
  assert_private_nonsymlink_tree "$GATOR_RESTORE_STAGE"
  /bin/chmod -RN "$GATOR_RESTORE_STAGE"
  /bin/chmod -R u+rwX,go-rwx "$GATOR_RESTORE_STAGE"
  verify_gator_databases "$GATOR_RESTORE_STAGE"
  # A copied witness cannot prove that this restored ledger is the latest history.
  # Discard only the staged copy so startup creates a new synchronization epoch.
  /bin/rm -f "$GATOR_RESTORE_STAGE/message-state-witness/anchor.json"
  assert_gator_stopped "$GATOR_STATE_DIR"
  if move_directory_exact "$GATOR_STATE_DIR" "$GATOR_PREVIOUS_STATE"; then
    :
  else
    exit $?
  fi
  if move_directory_exact "$GATOR_RESTORE_STAGE" "$GATOR_STATE_DIR"; then
    :
  else
    GATOR_MOVE_STATUS=$?
    test "$GATOR_MOVE_STATUS" -eq 1 || exit "$GATOR_MOVE_STATUS"
    if move_directory_exact "$GATOR_PREVIOUS_STATE" "$GATOR_STATE_DIR"; then
      :
    else
      GATOR_RECOVERY_STATUS=$?
      echo "CRITICAL: restore publication and automatic rollback both failed" >&2
      exit "$GATOR_RECOVERY_STATUS"
    fi
    echo "Restore publication failed; original state was put back" >&2
    exit 1
  fi
  /usr/bin/open /Applications/Gator.app
  echo "Verified restore published; validate health before deleting either retained state"
)
```

The structural source check and separate staging copy keep the retained backup out of the SQLite and
publication paths and prevent a partial copy from becoming live state. Rename the current state only
after the source has all seven safe database files and the staging copy passes all seven integrity
checks. If the staging rename fails cleanly with its source unchanged and the live path still absent,
the publication block attempts an exact automatic rollback. If that recovery move fails, it stops
critical with the preserved state retained. An ambiguous move result stops for manual inspection and
never moves preserved state into an existing live path. After restart, verify local authentication
and each enabled service before restoring public ingress.

If startup, credential hydration, or service validation fails after publication, use a unique failed-
restore path and move the current restored state there before putting the preserved original back.
The following fail-closed block is for the exact `GATOR_PREVIOUS_STATE` created above; never move that
directory into an existing live-state directory.

```bash
(
  set -euo pipefail

  GATOR_STATE_DIR="$HOME/Library/Application Support/gator-server"
  GATOR_PREVIOUS_STATE="${GATOR_STATE_DIR}.pre-restore-YYYYMMDD-HHMMSS"
  # Change this to yes only after inventorying and booting out every operator-installed watchdog.
  GATOR_WATCHDOG_DISABLED_CONFIRMED="no"

  path_is_absent() {
    test ! -e "$1" && test ! -L "$1"
  }

  move_directory_exact() {
    local source="$1" destination="$2" source_identity
    test -d "$source" && test ! -L "$source" || {
      echo "Move source is not a direct directory: ${source}" >&2
      return 2
    }
    source_identity="$(/usr/bin/stat -f '%d:%i' "$source")" || return 2
    path_is_absent "$destination" || {
      echo "Move destination is no longer absent: ${destination}" >&2
      return 2
    }
    if /bin/mv -n "$source" "$destination"; then
      if path_is_absent "$source" && test -d "$destination" && test ! -L "$destination" &&
        test "$(/usr/bin/stat -f '%d:%i' "$destination")" = "$source_identity"
      then
        return 0
      fi
    elif test -d "$source" && test ! -L "$source" && path_is_absent "$destination" &&
      test "$(/usr/bin/stat -f '%d:%i' "$source")" = "$source_identity"
    then
      echo "Directory move failed without changing either path" >&2
      return 1
    fi
    echo "CRITICAL: directory move ended in an ambiguous state; inspect both exact paths" >&2
    return 2
  }

  assert_nonsymlink_tree() {
    local directory="$1" first_link
    first_link="$(/usr/bin/find "$directory" -type l -print -quit)" || return 1
    test -z "$first_link"
  }

  # Print each lsof line that should stop this block. Spotlight's indexer (a process whose name
  # starts with mdworker) may read a file for a moment. A read-only handle (a numbered descriptor
  # ending in r, such as 3r) cannot change the state, so only those lines are skipped. Every
  # other line, including an lsof warning, is printed.
  blocking_state_handles() {
    /usr/bin/awk '
      NF == 0 || ($1 == "COMMAND" && $2 == "PID") { next }
      $1 ~ /^mdworker/ && $4 ~ /^[0-9]+r$/ { next }
      { print }'
  }

  assert_gator_stopped() {
    local state_root="$1" entry lsof_output lsof_status=0 open_handles pgrep_status
    if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
      echo "Gator still has an installed-bundle process" >&2
      return 1
    else
      pgrep_status=$?
    fi
    test "$pgrep_status" -eq 1 || {
      echo "The Gator process check itself failed" >&2
      return 1
    }
    # lsof also exits 1 when it finds open files, so its output decides.
    lsof_output="$(/usr/sbin/lsof -nP +D "$state_root" 2>&1)" || lsof_status=$?
    test "$lsof_status" -le 1 || {
      echo "The state-handle check itself failed" >&2
      return 1
    }
    open_handles="$(printf '%s\n' "$lsof_output" | blocking_state_handles)" || return 1
    test -z "$open_handles" || {
      echo "Gator state still has an open handle:" >&2
      printf '%s\n' "$open_handles" | /usr/bin/head -n 5 >&2
      return 1
    }
    # rcs-refresh.sock belonged to the retired cookie-refresh helper. Gator no longer creates it,
    # so a leftover one from an older version is harmless and can be deleted.
    for entry in SingletonCookie SingletonLock SingletonSocket; do
      if test -e "${state_root}/${entry}" || test -L "${state_root}/${entry}"; then
        echo "Gator still has a transient runtime entry: ${entry}" >&2
        return 1
      fi
    done
  }

  test "$GATOR_WATCHDOG_DISABLED_CONFIRMED" = "yes" || {
    echo "Inventory and disable every operator-installed Gator watchdog first" >&2
    exit 1
  }
  test -d "$GATOR_STATE_DIR" && test ! -L "$GATOR_STATE_DIR"
  test -d "$GATOR_PREVIOUS_STATE" && test ! -L "$GATOR_PREVIOUS_STATE"
  test "$(/usr/bin/stat -f '%u' "$GATOR_STATE_DIR")" = "$(/usr/bin/id -u)"
  test "$(/usr/bin/stat -f '%u' "$GATOR_PREVIOUS_STATE")" = "$(/usr/bin/id -u)"
  test "$(/usr/bin/stat -f '%Lp' "$GATOR_STATE_DIR")" = "700"
  test "$(/usr/bin/stat -f '%Lp' "$GATOR_PREVIOUS_STATE")" = "700"
  GATOR_STATE_DIR="$(/bin/realpath "$GATOR_STATE_DIR")"
  GATOR_PREVIOUS_STATE="$(/bin/realpath "$GATOR_PREVIOUS_STATE")"
  GATOR_FAILED_RESTORE="${GATOR_STATE_DIR}.failed-restore-YYYYMMDD-HHMMSS"
  case "${GATOR_PREVIOUS_STATE}/" in
    "${GATOR_STATE_DIR}/"*) echo "Previous state cannot be inside live state" >&2; exit 1 ;;
  esac
  case "${GATOR_STATE_DIR}/" in
    "${GATOR_PREVIOUS_STATE}/"*) echo "Live state cannot be inside previous state" >&2; exit 1 ;;
  esac
  path_is_absent "$GATOR_FAILED_RESTORE" || {
    echo "Failed-restore preservation path already exists" >&2
    exit 1
  }

  # Ask Gator to quit only while it still runs. Over SSH, stop it first with
  # kill -TERM <Gator main PID> (Gator 2.0.15 and later treat that as a normal quit) and wait until
  # it has exited, because AppleScript started over SSH can wait for a permission prompt on the
  # Mac's screen.
  if /usr/bin/pgrep -f '^/Applications/Gator\.app/' >/dev/null; then
    /usr/bin/osascript -e 'tell application id "com.gator.server" to quit'
  fi
  for attempt in {1..20}; do
    assert_gator_stopped "$GATOR_STATE_DIR" >/dev/null 2>&1 && break
    /bin/sleep 1
  done
  assert_gator_stopped "$GATOR_STATE_DIR"
  assert_nonsymlink_tree "$GATOR_STATE_DIR"
  assert_nonsymlink_tree "$GATOR_PREVIOUS_STATE"
  assert_gator_stopped "$GATOR_STATE_DIR"
  if move_directory_exact "$GATOR_STATE_DIR" "$GATOR_FAILED_RESTORE"; then
    :
  else
    exit $?
  fi
  if move_directory_exact "$GATOR_PREVIOUS_STATE" "$GATOR_STATE_DIR"; then
    :
  else
    GATOR_MOVE_STATUS=$?
    test "$GATOR_MOVE_STATUS" -eq 1 || exit "$GATOR_MOVE_STATUS"
    if move_directory_exact "$GATOR_FAILED_RESTORE" "$GATOR_STATE_DIR"; then
      :
    else
      GATOR_RECOVERY_STATUS=$?
      echo "CRITICAL: original-state restore and failed-state recovery both failed" >&2
      exit "$GATOR_RECOVERY_STATUS"
    fi
    echo "Original-state restore failed; failed restored state was put back" >&2
    exit 1
  fi
  # Explicit rollback is another known restore, even when the old profile included a witness.
  /bin/rm -f "$GATOR_STATE_DIR/message-state-witness/anchor.json"
  /usr/bin/open /Applications/Gator.app
  echo "Original state restored; retain the failed restored state for diagnosis"
)
```

A backup moved to a different account or Mac will not decrypt vaulted credentials unless the
original Keychain data key was migrated through an approved macOS Keychain process.

**Reset Gator is not a restore tool.** It deletes selected configuration database files and the
message cursor, then returns to first-run setup. It does not import a message archive, prove secure
erasure, or replace an incident backup.

### Synchronization after an application-state restore

The negotiated message-state stream keeps a small owner-only rollback witness at
`message-state-witness/anchor.json` under the application-state directory. Normal restart preserves
its ledger identity. A missing witness or a database/witness mismatch creates a new ledger epoch
(history identity), so clients must complete a provider-scoped snapshot before resuming events.
The restore and explicit rollback blocks above discard only the witness in the state being
activated. Preserve the retained backup and all other databases and key material.

Always discard this witness before the first launch after a known whole-profile or filesystem
restore, including restoration tools outside this runbook. Copying both an old database and its
matching witness can look like an ordinary restart. An authenticated client cursor can expose some
such rollbacks, but a cursor from the shared prefix cannot; backup exclusions alone are not proof.
Never delete the witness during ordinary operation or use repeated deletion to bypass an I/O error.

If the Apple Messages database file is replaced while Gator is running, synchronization becomes
unavailable until restart. The reopened file gets a new provider identity, and the client repairs
only Apple Messages history (including SMS). This identity tracks the local database file, not an
independently verified Apple account. RCS remains additive and local deletion receipts remain in
force. No automatic event pruning is enabled. Protocol details, recovery limits, and the explicit
local-admin cleanup boundary are in [SYNCHRONIZATION.md](SYNCHRONIZATION.md).

**Erase All Local Gator Data is a separate destructive action.** It uses a native macOS confirmation,
strictly stops the daemon, closes the renderer/session writers, and then runs in two steps. Step one,
in the quitting app: write a pending marker
(`~/Library/Application Support/.gator-server.privacy-erase-pending-v1`), rename every target to a
tombstone beside it (`.<name>.gator-privacy-erase-pending-v1`), delete the exact accounts owned by
Keychain service `com.gator.server`, and quit. Step two, at the next launch while the marker exists:
delete the tombstones, delete the Keychain items again, clear the marker, and start as a new install.
The targets are a closed allowlist built from Electron's own paths and fixed macOS conventions:
Gator's `gator-server` application-state root; its logs, session/crash/preferences/cache data; the
exact `bluebubbles-helper/uploads/gator-server` staging child and the legacy
`gator-upload-*`/`gator-icon-*` version-4 UUID children of the shared helper folders (never the
shared parents themselves); and the built-in `~/Library/LaunchAgents/com.gator.server.plist`.
Renaming moves a symbolic link itself and deletion never follows one, so a link left in a Gator
folder cannot pull another location into the erase. Another process running as the same macOS user
is not something the erase defends against (owner decision, November 2026).

If step one stops before the marker is written (for example the daemon did not confirm a clean stop,
or the login Keychain cannot be read), nothing has been deleted and the dialog says so. If it stops
afterwards (a crash, or a locked Keychain), the marker remains and the next launch finishes the same
erase before any daemon starts; if that also fails, Gator shows the same fixed dialog and quits
without starting a daemon, and the marker and remaining tombstones stay for the next attempt. Unlock
the login Keychain for Keychain failures. Filesystem failures need a look at permissions and disk
health; the shared Messages helper folder sits inside the Messages container, which Full Disk Access
covers.

The erase deliberately preserves Apple Messages, Contacts, and Find My data; macOS TCC privacy
grants such as Full Disk Access, Contacts, and Automation (revoke those separately in System
Settings); the legacy
`bluebubbles-server` state directory and Keychain service; selected Find My import sources; custom
certificate/key paths, Find My import sources, and exported message backups when they are outside a
Gator-owned root; Zrok enrollment; the Gator app bundle; signing
identities; Time Machine or offline backups; and operator-installed watchdog/RCS-refresh scripts,
plists, logs, and counters. If a Gator build from 2026-07-30 to 2026-08-29 ever ran on this Mac, its
data key also stays in that `bluebubbles-server` service, because Gator never deletes that service's
items, so a later Gator on the same Mac can still open a `config.db` backup that uses that key, even
one taken before the erase. To make such backups unreadable, also delete that one item by hand in
Keychain Access (service `bluebubbles-server`, account `__bbd_secrets_data_key__`). A watchdog can
relaunch Gator and create fresh state, so disable an operator-managed watchdog first when the goal
is for Gator to remain stopped. For the shared Private
API socket names, Gator keeps a path-free receipt containing the socket's exact filesystem identity.
Gator's own shutdown removes a shared file only while it still matches that receipt, and a privacy
erase starts only after that shutdown has finished cleanly; the erase itself never deletes these
shared files. Missing, malformed, or mismatched evidence preserves the shared file rather than
guessing ownership in a directory shared with BlueBubbles. Older Gator versions also wrote a
handshake file (`handshake.json`, or `handshake-ft.json` for FaceTime) in the shared helper folder;
current Gator never reads, writes or deletes it, even when an old receipt names it. The disabled
runtime launches no Messages or FaceTime process and never issues the old blanket process-name kill.

New sensitive scratch work is created beneath Gator's erased `cache/private-temp` root. Older builds
used randomized macOS temporary directories for Find My plaintext snapshots, Firefox cookie
snapshots, image transforms, and certificate-request private keys. Ordinary cleanup removed them,
but a crash or power loss could have left an old randomized directory whose ownership cannot now be
proved without risking another application's data. The built-in erase therefore preserves such
unprovable legacy OS-temp remnants; inspect them only through a separately reviewed forensic cleanup.

This is logical application-level deletion, not forensic block erasure. The erase writes no log; a
failure shows only the fixed dialog text, never a path, account value, or secret.

## Built-in self-signed TLS certificate compatibility

Built-in self-signed TLS material lives in the owner-only `certs` directory with mode `0700` and the
owner-only `self-signed-material.json` record with mode `0600`. The certificate and private key publish
together in one record. The self-signed record is authoritative whenever it exists. Only when that
record is absent does Gator read the legacy `key.pem` and `cert.pem` files. Ordinary reuse does not
create the self-signed record, and a new generation does not rewrite or delete the legacy PEM files.

The self-signed certificate covers `localhost`, `127.0.0.1`, and the configured TLS domain. When
that domain is blank, Gator instead uses the server-address host. A matching pair is reused only
when its certificate is genuinely self-signed, currently valid, has more than 30 days remaining,
and its SAN set exactly matches the required identities with no additional identities. Otherwise Gator
rotates the complete record. Older LibreSSL builds
use a SAN-capable configuration fallback; Gator never persists a CN-only certificate. This rotation changes the certificate fingerprint,
so clients that pin or manually trust it must establish trust again.
These self-signed identity and expiry checks run only when startup or fallback acquires certificate
material. There is no live self-signed renewal timer, so an already-running listener does not rotate
its certificate merely because the 30-day acquisition window is reached.

Stop Gator, then back up and restore the matching whole `certs` directory as part of the matching
application-state backup. Do not combine a record from one backup with legacy PEM files from another.
The record contains raw PEM strings in JSON; JSON is not encryption, so the record and its backups
remain private-key material. Self-signed TLS owns `self-signed-material.json`. ACME owns the distinct
`acme-account.pem`, `le-material.json`, and legacy `le-key.pem` and `le-cert.pem` names. They stay in
the same `certs` directory and use the same stopped whole-directory backup. Self-signed generation
does not rewrite any of those ACME-named files. Only configured custom certificate paths may live
outside Gator state and require a separate matching backup.

Downgrading has a compatibility risk: an older version does not understand the record and may read
stale legacy PEM files instead. That can rotate the certificate seen by clients and require trust to
be established again. Restore the matching whole stopped-state backup rather than copying individual
certificate files between generations.

## Built-in Let's Encrypt and custom-certificate identity policy

Gator's built-in Let's Encrypt client uses Cloudflare DNS-01 and therefore accepts DNS names only.
The issuance action rejects an IP address before it rewrites issuance settings or begins ACME,
account-key, or Cloudflare work. The shared TLS-domain setting may still hold an IP for self-signed
mode. Let’s Encrypt IP certificates require a different challenge and short-lived certificate
profile that this client does not implement. The [Let’s Encrypt IP-certificate documentation](https://letsencrypt.org/2025/07/01/issuing-our-first-ip-address-certificate)
specifically limits IP validation to HTTP-01 or TLS-ALPN-01. Use the built-in self-signed mode or
supply a custom certificate when clients connect by IP address.

For a custom certificate, Gator verifies that the private key matches the leaf certificate and that
the leaf is currently within its validity dates. Gator does not choose one configured hostname as
authoritative in custom mode: a custom certificate may intentionally cover several DNS names or IP
addresses. The operator must ensure its SANs (the certificate's covered identities), chain, trust,
key usage, and remaining lifetime satisfy every connecting client and must rotate the files before
expiry. A mismatch is expected to be rejected by a correctly validating client.

Normal completion, failure, and timeout handling removes certificate scratch directories only after
the exact OpenSSL child has physically settled. A hard process crash can still leave an owner-only
`.self-signed-*` directory under `certs` or a `gator-csr-*` directory under `cache/private-temp`; the
latter may contain a generated private key. Gator deliberately does not sweep discovered directories
on its next startup. The daemon library has no data-root lease shared by every Electron and direct
headless entrypoint, so a new process cannot prove that another process is not using a matching name.
Age, name, contents, or PID alone are not sufficient ownership proof.

The full Gator privacy erase removes the owned user-data root, including both scratch locations, only
after the daemon has confirmed a clean stop. Do not recursively delete a discovered
directory while Gator may be running. A future automatic reaper first needs one process-wide
data-root lease plus verified existing-child-directory open/removal primitives; until then, retaining
an owner-only crash remnant is safer than deleting another process's live certificate work.

## Find My key backup and compatibility

New Find My imports use an owner-only `FindMyKeys` directory with mode `0700` and an owner-only
`findmy-material.json` record with mode `0600`. All three stored values publish together in one record.
That record is authoritative whenever it exists. Only when that record is absent does Gator read the
three legacy key files. Ordinary reads do not create the record. An import does not rewrite or delete
legacy key contents as a cleanup or dual write.

The directory is now `~/Library/Application Support/gator-server/FindMyKeys`. Gator does not
automatically copy from or erase `~/Library/Application Support/bluebubbles-server/FindMyKeys`,
because that old path may belong to a concurrently installed BlueBubbles app. After upgrading from a
build that used the shared path, re-import the extractor output through the Gator dashboard. This is
an intentional ownership boundary, not evidence that the old BlueBubbles files were deleted.

Stop Gator, then back up and restore the matching whole `FindMyKeys` directory. Do not copy, edit,
or restore one key file independently. The record uses canonical padded base64 strings.
Base64 is an encoding, not encryption. The file and every backup still contain sensitive key
material and require owner-only encrypted storage.

Downgrading has a compatibility risk: an older version does not understand the record and may read
stale legacy files instead. Restore the complete matching directory backup when rolling back, and
verify Find My status and decryption before discarding either state generation.

## Socket.IO client compatibility

Upgrade every first-party client to **0.1.42 or later** before deploying this server cutover. Client
0.1.42 uses `socket.io-client` 4.8.3 and Engine.IO 4; Engine.IO 3 connections are no longer accepted.
Every handshake must supply exactly one valid `Host`. `Origin` may be absent, preserving the native
React Native WebSocket handshake; when present, including for browser clients, it must be one valid
`http` or `https` origin whose host, including any port, matches `Host`. A missing, malformed, or
duplicated `Host`, and a malformed, duplicated, or cross-host `Origin`, are rejected before Socket.IO
reserves connection capacity.

Each listener accepts at most 64 Socket.IO connections and closes a connection that has not signed in
within 10 seconds. One client address may hold at most 8 connections that have not signed in yet;
behind Caddy, this is the address Caddy writes in `X-Forwarded-For`. Further handshakes from that
address get HTTP 403 (polling) or 400 (WebSocket) until one of those connections signs in or closes,
and clients retry automatically. Signed-in connections never count. Only local requests that carry no
`X-Forwarded-For` header at all, such as the local dashboard's, are not limited per address. Requests
whose `X-Forwarded-For` bbd cannot use (a junk entry, more than 32 entries, more than 4 KB, or only
loopback addresses) are limited too: they all share one allowance of 8. A flood from many addresses
can still fill the 64 slots: per-address limits, here or at the proxy, only raise how many addresses
that takes. This limit also assumes IPv4: one IPv6 machine usually owns a whole /64 block of
addresses, so revisit it before Gator is published over IPv6 (an AAAA record). Closing the gap fully
needs the phone app to sign in before it opens a Socket.IO connection, which is a phone-app change.

Authentication finishes before the client receives `connect`. Missing, invalid, locked-out, or revoked
credentials produce `connect_error`; clients must not wait for a later `unauthorized` event.
Use the stable `data.code` for admission recovery, rather than parsing the human-readable message:

- `AUTH_REQUIRED`: missing, invalid, revoked or superseded credentials. Stop automatic retries and
  require credential recovery.
- `AUTH_RATE_LIMITED`: the shared password guess budget is locked. `retryAfterMs: 60000` requests a
  conservative one-minute delay; it is not an exact remaining lockout measurement.
- `AUTH_UNAVAILABLE`: authentication storage failed or the bounded password verifier is busy. A
  client may retry connection admission with bounded backoff. Busy verification still consumes the
  existing guess budget.

Namespace rejection disables Socket.IO's automatic retry. Any explicit retry must belong to the
current connection/credential generation and stop after credential rejection, replacement or logout.
The optional correlated diagnostic envelope remains generic; the admission code governs this
connection-only recovery. Send the first operation only after `connect`, including after a reconnect.
Reconnecting must not replay application operations. A transport timeout does not prove a send failed:
retain the original attempt identity and reconcile its outcome before retrying uncertain work.

## Password rotation and device revocation

Prefer a separate scoped credential for each client version that advertises support. In the local
dashboard, open **Devices → Paired Client Credentials**, enter a device name, and choose **Create
Credential**. Electron asks for native confirmation. Copy the returned bearer immediately over a
trusted channel: Gator retains only its one-way verifier and cannot display it again. The client uses
it as an HTTP Bearer or as Socket.IO `auth.token`; do not put it in a URL, screenshot, ticket, or log.
If creation cannot be confirmed, refresh before retrying and revoke any unexpected never-used entry:
the database commit may have succeeded even though its unrecoverable one-time response was lost.

The credential carries normal client capabilities but no configuration, webhook, log, or credential-
management authority. Choose **Revoke** beside a lost or retired client. Revocation immediately
invalidates later requests, disconnects its live sockets, and suppresses future push fanout even if
the dashboard reports that stale push-row cleanup was incomplete. A previously minted download URL
can survive only until its existing maximum 120-second expiry. Clients that do not yet support
`server-info.supports_scoped_device_credentials` must remain on the shared-password migration path
below.

Scoped sockets receive events only through rooms matching their active capabilities. Managed push
rows likewise receive only event classes permitted by the active credential; a failed authority read
suppresses the fanout. Legacy push rows with no credential record retain shared-password compatibility.

The normal profile includes both message and personal-data read access. A deliberately reduced
profile needs both scopes to mint a short-lived download URL because the single mint endpoint serves
message media and contact-avatar targets; direct authenticated reads keep their individual scope.

The dashboard displays active credentials first and bounds the visible history to the newest 1,024
records. Older revoked entries may fall outside that view, but their database tombstones remain in
force so restoring an old push row does not restore its delivery authority. Push work admitted just
before revocation may finish; later fanout excludes the revoked device.

Webhook administration is available only in the packaged Gator desktop app on the server Mac.
Remote browsers, shared-password clients, and scoped device credentials cannot list, create, update,
or delete webhooks. On **API & Webhooks**, a signing secret is accepted only when it is created or
replaced; it is never displayed again. The table exposes only whether one is configured. If a secret
is lost, replace it in the desktop app and update the receiver.

New and edited webhook destinations must use a publicly resolvable HTTPS URL with no embedded
credentials. Plain HTTP, localhost, `.local`, private/LAN/link-local addresses, mixed public/private
DNS answers, a connection to an address outside the validated DNS set, and redirects are rejected.
Gator does not provide a LAN-webhook opt-in. Public self-hosting remains possible behind a valid
public hostname and HTTPS endpoint. Unsafe destinations retained from an older installation remain
visible so they can be repaired or deleted, but delivery is blocked. The dashboard labels URLs that
visibly fail the registration-time rule; DNS and connected-peer failures still block delivery even
when the hostname itself looks valid. The old upstream localhost webhook-server guide is not
compatible with Gator.

On **API & Webhooks**, **Last delivered** is the approximate time of the latest delivery the
receiver accepted (HTTP 2xx). It is updated at most once per minute. A time saved by an older
version can be from an attempt that failed; the next accepted delivery replaces it. A webhook that
keeps failing writes one warning to the log when it starts failing and one info line when it
recovers, and the webhook service shows as degraded meanwhile (**Home → Service Status**; see
[Gator is running but Service Status shows Degraded or Unhealthy](#gator-is-running-but-service-status-shows-degraded-or-unhealthy)).
Deleting a webhook prevents new matching work, but an attempt already admitted before deletion may
finish.

The remote API and Socket.IO surface use one shared server password as a single authentication
factor. Every new password save must contain at least 15 Unicode characters; use a long generated
password or passphrase, with no forced mix of uppercase, lowercase, numbers, or symbols. Existing
shorter passwords remain readable so an upgrade cannot lock out an installation, but the next
password change must meet the new minimum. Rotate it from the local dashboard under
**Settings → Connection**, use the **Save password** button, and confirm the setting updated before
continuing. This follows the single-factor length and no-composition-rule guidance in
[NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html). Then:

1. Confirm a connected client admitted by the old shared password is disconnected when the save
   commits. Current dashboard-backed builds revoke those sessions across every active listener.
   Restart Gator to close sockets if the installed build is old or unverified, or as defense in depth
   after an exposure incident; scoped device-credential sessions must be reviewed and revoked
   separately.
2. Confirm an old-password client cannot reconnect and one deliberately updated client can.
3. Update every retained client over a trusted channel. Never place a password in a URL query string;
   use the client's password field or an `Authorization: Bearer` header.

Query-string password compatibility was permanently removed on **2026-09-13**. Confirm
`server-info.legacy_query_auth` is false and keep every shared-password client on HTTP Bearer auth or
Socket.IO `auth.password`. Scoped device credentials use Socket.IO `auth.token`; that field never
accepts the shared password. Retired aliases emit fixed `legacy authentication transport observed`
warnings containing no credential, URL, client address, or request identifier. There is no runtime
switch to restore query authentication. Never copy a live query URL into a ticket or log.

For attachment bytes, attachment metadata, RCS media, contact avatars, and chat backgrounds, a
client should authenticate with HTTP Bearer auth or Socket.IO `auth.password`, then mint a relative
resource URL through `POST /api/v1/download-grants`. Each `downloadGrant` is scoped to one resource
and expires after at most 120 seconds. `GET`, `HEAD`, and range requests may replay that URL until it
expires; restarting Gator or rotating the server password invalidates it sooner. The URL is still a
credential: never share or log it, and configure every reverse proxy and support-log export to
redact the `downloadGrant` query value.

The **Remove notification registration** action beside one device removes only that saved push target;
**Devices → Manage → Clear notification registrations** removes every saved push-notification registration. Neither
action revokes scoped API access, disconnects sockets, rotates the shared password, or unpairs RCS.
Use the adjacent credential list to revoke a scoped client. A legacy client with the current shared
password can register again; for a lost legacy client, rotate the password, restart Gator, remove its
registration (or clear all registrations), and reconnect only retained clients.

If Google Messages credentials may be exposed, use the unpair/recovery guidance in
[RCS_RUNBOOK.md](RCS_RUNBOOK.md#failure-modes). Do not paste cookie material into tickets, chat, or
logs.

## Grant macOS Contacts permission

Only the packaged Gator desktop app on the server Mac may initiate the macOS Contacts privacy prompt.
This is intentional: a remote browser, the shared server password, or a scoped device credential
must not make native privacy prompts appear on the Mac. Authenticated clients may read permission
status, but a remote request to open the prompt is refused.

After first-run setup, open **Contacts** in the desktop app, choose **Permissions → Request
Permission**, and approve the macOS prompt. If the status is already **Denied**, enable Gator under
**System Settings → Privacy & Security → Contacts**, return to Gator, and choose **Permissions →
Refresh Permission Status**. The supported Gator phone app's Contacts permission is separate: it
controls reading the phone's address book and never grants or prompts for Contacts access on the Mac.

**No prompt on a Mac with AMFI turned off.** If the Mac starts with `amfi_get_out_of_my_way=1` in
its boot arguments (check with `nvram boot-args`; the production Mac does, for the Messages
helper), macOS refuses every privacy prompt for Gator without showing anything, and Gator cannot
change that. Request Permission then simply leaves the status unchanged or **Denied**, and switching
Gator on in System Settings cannot create a missing grant either. The macOS privacy log shows why:

```bash
/usr/bin/log show --info --last 10m --style compact --predicate 'process == "tccd"' | grep -E 'prompt policy|Policy disallows'
```

(Type the full `/usr/bin/log` path: zsh has an unrelated built-in `log` command.) Lines such as
`CS_PLATFORM_BINARY set but not AppleSigned; prompt policy is Deny.` and `Policy disallows prompt
for Sub:{com.gator.server} … kTCCServiceAddressBook denied` confirm it. On such a Mac, never run
`tccutil reset` for Gator outside the window below: it deletes a grant that only another window can
create again.

Contacts on the Mac is optional. Without it, messages still send and arrive; only the Mac's contact
details, such as names, are missing (a phone app may show names from its own address book), and
`bbd.log` gets a `contacts load failed` line for each contacts request. Plan the window below only
for a grant the server actually uses.

### One-time AMFI-on window for privacy grants

The window turns AMFI on for one start-up, so that macOS shows Gator's privacy prompts, and then
turns it off again. Plan 20 to 30 minutes at the Mac's own keyboard, with its administrator
password. There are two restarts, and Gator is offline for about 10 to 15 minutes. With FileVault
on, each restart waits at the unlock screen until someone types the password at the keyboard;
screen sharing does not work until then.

Do it only once a build signed with a stable certificate is installed. macOS stores each grant with
the app's designated requirement, which `codesign -d -r- /Applications/Gator.app` prints. Later
builds keep the grant as long as they print the same requirement; for a certificate-signed build it
names the certificate holder rather than one build's code. An ad-hoc build, a certificate with a
different name, or a move to Developer ID changes the requirement, so the grant stops applying. It
stays stored, and is expected to apply again when a build with the old requirement returns (not
yet tested). Every ad-hoc build counts as a new app, so a window spent on one is wasted at the next
install. If a signed build was rolled back because it could not send without the Automation grant,
install the next signed build at the start of the same visit and then begin at step 1; sending stays
down from that install until step 7.

Run the commands below in bash (type `bash` first in each Terminal window). Before the window:

- Decide every answer in advance, and keep the answer card below next to the Mac.
- Never swap in, roll back or open any other Gator build while AMFI is on. Another build could
  answer a prompt and replace the stored entry.
- Leave entries that already work, such as Full Disk Access and Accessibility, alone.
- Never click Don't Allow by reflex: on a Mac that boots with AMFI off, it can most likely be undone
  only in another window.
- Turn off every operator-installed watchdog so that it stays off across both restarts. For a
  per-user `launchd` job, run `launchctl disable`, then `launchctl bootout`. It must not open Gator
  before step 6 or during step 11. Turn it back on after step 12 (`launchctl enable`, then
  `launchctl bootstrap`).

**Answer card.** It applies to any macOS dialog during the window, even before step 7. Read the
title first. Prompts raised inside Messages may also appear as coming from Gator.

| Dialog                                                   | Answer                                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| "Gator" would like to access your contacts               | **Allow**                                                                                            |
| "Gator" wants access to control "Messages"               | **OK**                                                                                               |
| "Gator" wants access to control "System Events"          | **Don't Allow** is recommended: Gator uses it only to hide the Messages and Find My windows it opens |
| "Gator" would like to access your Focus status           | **Don't Allow** (Gator does not need it)                                                             |
| "Gator" would like to access data from other apps        | **Allow** only if you use Find My in Gator; otherwise **Don't Allow**                                |
| "Gator" would like to find devices on your local network | **Allow** only if you back up to a network share; otherwise **Don't Allow**                          |
| Anything else, or you are unsure                         | Leave it open, take a photo, and ask                                                                 |

1. **Record the current settings.**

    ```bash
    hostname
    nvram boot-args | tee "$HOME/boot-args-before-amfi-window.txt"
    sysctl -n kern.bootargs
    csrutil status
    codesign --verify --deep --strict /Applications/Gator.app && echo "seal ok"
    codesign -d --verbose=4 /Applications/Gator.app 2>&1 | grep -E '^(Authority|TeamIdentifier)='
    ```

    Expect the server's own host name; `boot-args`, a tab, and a value that includes
    `amfi_get_out_of_my_way=1`; the same value from `sysctl`; the SIP status; `seal ok`; and the
    certificate's `Authority=` lines with its `TeamIdentifier`. Also write the boot-args value on
    paper. Stop if the two values differ (the NVRAM setting changed since the last start-up), if
    the seal check fails (with AMFI on, a broken seal could stop Gator from starting), or if the
    app is ad-hoc (no `Authority=` line). If the value holds other AMFI or signature words, such as
    `amfi_allow_any_signature=1`, get the step 3 value reviewed before going on.

2. **Note the normal state.** In the Gator window, note every **Home → Service Status** row, the
   **Messages Helper** badge, the Google Messages page (Paired and Connected or not) and the
   Contacts status. Then run:

    ```bash
    stat -f %z ~/Library/Logs/Gator/startup-error.log
    grep -c 'contacts load failed' ~/Library/Logs/Gator/bbd.log
    ```

3. **Turn AMFI on for the next start-up.** Set the step 1 value with only the word
   `amfi_get_out_of_my_way=1` removed. For example, when step 1 printed
   `-arm64e_preview_abi amfi_get_out_of_my_way=1`:

    ```bash
    sudo nvram boot-args="-arm64e_preview_abi"
    nvram boot-args
    ```

    The second line must print `boot-args`, a tab, and the new value, without
    `amfi_get_out_of_my_way`. Never use `nvram -c`: it clears every NVRAM setting.

4. **Quit Gator and restart.** Quit from Gator's menu bar icon; then
   `ps -axww -o pid=,comm= | grep -F /Applications/Gator.app/` must print nothing. Restart from the
   Apple menu, unlock FileVault at the keyboard, and log in.
5. **Check that AMFI is on.** `sysctl -n kern.bootargs` must not contain `amfi_get_out_of_my_way`.
   If it does, the change did not take: go to step 10 and restore. Then, without restarting (AMFI is
   still off), run `open /Applications/Gator.app`, do the step 12 checks, and stop.
6. **Open Gator** with `open /Applications/Gator.app`, then menu bar icon → Open Gator. Expect
   dialogs within seconds, and answer each from the card. For example, about 5 seconds after Gator
   starts Messages, it asks System Events to hide the Messages window. While AMFI is on, the
   Messages Helper may not connect (Private API features are then off for these minutes), Messages
   may quit and reopen a few times, and `chat-database` may show Unhealthy if the Full Disk Access
   entry was made for another signature. Gator still starts, and these should clear after step 11;
   do not try to fix them.

    If Gator does not start (no menu bar icon after 2 minutes, a "Gator couldn't start" box, or a
    macOS "can't be opened" dialog), do not click Open Anyway and do not change any security
    setting. Save the evidence below, go straight to steps 10, 11 and 12, and get it reviewed before
    trying again:

    ```bash
    tail -5 ~/Library/Logs/Gator/startup-error.log
    ls -t ~/Library/Logs/DiagnosticReports | head -5
    /usr/bin/log show --last 10m --style compact --predicate 'process == "amfid"' | tail -20
    ```

7. **Make the grants in the Gator desktop window** (a browser cannot raise a prompt).
    - **Contacts**, if the server uses them: choose **Contacts → Permissions → Refresh Permission
      Status**. If it says **Not Determined**, choose **Request Permission** and click **Allow**. If
      it says **Denied**, run `tccutil reset AddressBook com.gator.server` (safe now, because AMFI
      is on), then choose **Refresh Permission Status**, which should now say **Not Determined**,
      then **Request Permission**, and click **Allow**. Refresh again: it must say **Authorized**.
      If no dialog appears even now, and the tccd log command above still shows
      `prompt policy is Deny`, AMFI is not really on: go to step 10.
    - **One test message, always:** send one new short plain-text message from the phone into an
      existing chat. If "Gator wants access to control Messages" appears, click **OK** within 30
      seconds. After 30 seconds Gator gives up and marks that send's outcome as unknown: never
      resend it; write a new one. If the message does not arrive and no dialog appeared, wait a
      minute (Messages may be restarting) and send one more new message. If that also fails with no
      dialog, an earlier answer may be stored: run `tccutil reset AppleEvents com.gator.server` (safe
      now, because AMFI is on; it also clears Gator's System Events answer, so answer that dialog
      again from the card), send one new message, and click **OK**. If it still fails, note it and
      carry on; step 12 tests sending again.
    - **Any other dialog:** answer from the card.
8. **Check before restoring.** If you granted Contacts, **System Settings → Privacy & Security →
   Contacts** shows Gator switched on, and the dashboard says **Authorized**. The tccd log command
   above shows no `prompt policy is Deny` line from after the restart. Write down every dialog that
   appeared and how you answered it, and whether the step 7 test message arrived.
9. **Optional: record anything else AMFI refused.**

    ```bash
    /usr/bin/log show --last 30m --style compact --predicate 'process == "amfid"' | grep -iE 'denied|not valid|unsatisfied' | tail -20
    ```

10. **Restore exactly the saved value.** Build it from the file saved in step 1 rather than
    retyping it:

    ```bash
    sudo nvram "boot-args=$(cut -f2- "$HOME/boot-args-before-amfi-window.txt")"
    nvram boot-args | diff "$HOME/boot-args-before-amfi-window.txt" - && echo restored
    ```

    The second line must print `restored`. If it does not, do **not** restart: run the first line
    again, and if it still does not print `restored`, get help before restarting.

11. **Quit Gator and restart again.** Unlock FileVault, log in, and run
    `open /Applications/Gator.app`. Open no other Gator build.
12. **After-checks, with AMFI off again.**

    ```bash
    sysctl -n kern.bootargs
    stat -f %z ~/Library/Logs/Gator/startup-error.log
    grep -c 'contacts load failed' ~/Library/Logs/Gator/bbd.log
    ```

    Expect the step 1 value; a `startup-error.log` no bigger than in step 2; Contacts still
    **Authorized**, if you granted it; the Messages Helper **Connected** again (allow a minute; if it
    is still not Connected after 10 minutes, quit and reopen Gator once); Service Status and Google
    Messages as in step 2; if you granted Contacts, a `contacts load failed` count that stops growing
    when the phone loads contacts; and one new test message arriving.

    Whether a grant made with AMFI on keeps working once AMFI is off again has not been tested yet,
    so this step is that test. If a grant that worked during the window no longer works (Contacts
    was **Authorized** in step 8 but is not now, or a test message arrived in step 7 but a new one
    does not arrive now), or `chat-database` is still Unhealthy, do not press Request Permission, do
    not run `tccutil`, and do not switch anything in System Settings, Full Disk Access included. Save
    the evidence, finish the other checks, and get it reviewed before changing any privacy setting:

    ```bash
    /usr/bin/log show --info --last 15m --style compact --predicate 'process == "tccd"' | grep -E 'AddressBook|AppleEvents|Failed to match|prompt policy' > "$HOME/amfi-window-tccd.txt"
    wc -l "$HOME/amfi-window-tccd.txt"
    ```

    If only Contacts stopped working, Gator works as it did before the window, just without the
    Mac's contact names. Sending is different. If the test message does not arrive (whether or not
    one arrived in step 7), wait a minute and send one more; if that also fails, quit and reopen
    Gator once and send another. If it still fails, the server cannot send: treat it as an outage,
    roll back to the previous build if one is kept, and get help at once. Do the same if
    `chat-database` is still Unhealthy after one quit and reopen, because Gator then reads no new
    messages. Either way, leave AMFI off for now, and treat running the server with AMFI on as its
    own, separately tested change.

If macOS itself does not start normally after step 4 or step 11, hold the power button until the
startup options appear, choose **Options**, and enter the administrator password. Open **Utilities
→ Terminal**, run `nvram boot-args="<the value written on paper in step 1>"` (this is expected to
work from Recovery on Apple silicon), and restart. Never run `csrutil enable` or `csrutil clear`
there. After the restart, unlock FileVault, log in, run `open /Applications/Gator.app`, and do the
step 12 checks.

## macOS Keychain failure

Typical signals are a `bbd.log` line that starts with `config vault` (for example
`config vault unavailable; encrypted credentials could not be loaded`), **Home → Service Status**
showing `application-database` as Degraded, or a retryable `secret_storage_unavailable` error that
says "Unlock the macOS login Keychain, then quit and reopen Gator." while saving a credential. (A
`config vault found a shared password saved in an old encrypted form` line is not a Keychain
problem: see [Old configuration databases](#old-configuration-databases).) During that state:

- existing ciphertext is preserved;
- encrypted cloud, push, DDNS, zrok, and SMB credentials may be unavailable for that run;
- webhooks may stop sending until Gator restarts, but a saved webhook signing secret no longer stops
  Gator from starting;
- unrelated public settings can still be saved; and
- new, changed, or cleared credentials fail closed instead of falling back to plaintext.

Unlock the login Keychain, quit Gator, and reopen it so the startup availability probe runs again.
Do not repeatedly overwrite credentials, delete `config.db`, delete the Keychain data key, or use
Reset as the first response. Preserve the logs and state backup before further changes.

If the data key was lost or replaced, the stored ciphertext cannot be decrypted even though it is
still intact. Restore the matching Keychain through an approved macOS recovery process or rebuild
the configuration from first-run setup after preserving evidence. This repository has no automated
Keychain-key export or cross-Mac secret restore.

## Enroll the bundled zrok v2 profile

Gator uses zrok v2.0.4 and requires macOS 15 or newer. zrok v2 stores its profile in `~/.zrok2`; it
does not read or migrate an existing v1 `~/.zrok` profile. Enroll v2 once before selecting Zrok in
the dashboard. Gator does not request, store, or forward the enrollment token.

The upstream CLI still requires the enable token as a positional argument. The following zsh form
keeps the secret out of shell history, but it is briefly visible in the `zrok2` process arguments;
run it only on the trusted server Mac and do not capture the process list while it runs. Adjust the
app path if Gator is installed somewhere other than `/Applications`:

```zsh
ZROK2_BIN="/Applications/Gator.app/Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok"
read -rs "ZROK2_TOKEN?zrok v2 enable token: "
printf '\n'
"$ZROK2_BIN" enable "$ZROK2_TOKEN" --headless
unset ZROK2_TOKEN ZROK2_BIN
```

Selecting Zrok then starts an open, public, headless share owned directly by Gator. It does not use
a separately running zrok agent, mutate profile names, or reuse retired reserved-share settings. The
provider assigns a non-reserved URL, which may change whenever the share stops or Gator restarts.

On upgrade, Gator removes obsolete `zrokToken`/`zrok_token` fields and encrypted envelopes from the
active configuration database and physically compacts that database. Interrupted cleanup retries on
startup. Gator never stored these tokens in its own Keychain service, so this cleanup changes
nothing there (a privacy erase still deletes any entries with those account names). Gator
intentionally neither reads nor deletes matching entries in the older shared `bluebubbles-server`
Keychain service because a coexisting BlueBubbles installation may own them. Existing external
backups are not rewritten; age them out through the normal backup-retention process. The supported
public-share workflow does not depend on any of these retired locations.

## Migrate legacy zrok state or remove zrok

Stopping Gator's current share, disabling the local zrok v2 environment, and deleting a remote share
are separate actions. Deleting local configuration does not prove that a remote share or old
reservation was released.

1. Record the current client URL and enough non-secret account/share information to identify resources
   you own. Do not capture enrollment/account credentials or run `zrok status --secrets` in logs or
   screenshots. A share token identifies a remote resource and is required for exact deletion, but it
   should still be handled as sensitive operational data.
2. Configure and verify the replacement ingress, update clients to its URL, and confirm connectivity
   before removing a still-needed zrok URL.
3. In **Settings → Connection → Proxy Setup**, choose **LAN URL**, use **Disable Zrok**, and confirm
   that Gator reports the current share stopped.
4. Before disabling the local v2 environment, inspect it and list its shares with the trusted bundled
   CLI. The JSON form is preferred when identifying an exact full share token:

    ```zsh
    ZROK2_BIN="/Applications/Gator.app/Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok"
    "$ZROK2_BIN" status
    "$ZROK2_BIN" list shares --json
    ```

    If `status` reports that no v2 environment is enabled, stop this v2 procedure. Do not enroll v2
    merely to clean up a v1 resource; use the account and trusted tooling that own the v1 reservation.

5. Only after matching the owning account and exact full token, delete an unneeded v2 remote share.
   This is destructive and cannot be inferred from a partial-token match:

    ```zsh
    read -rs "ZROK2_SHARE_TOKEN?Exact v2 share token to delete: "
    printf '\n'
    "$ZROK2_BIN" delete share "$ZROK2_SHARE_TOKEN"
    unset ZROK2_SHARE_TOKEN
    ```

6. If this Mac will no longer use that v2 environment, disable it last, then remove the temporary
   shell variable:

    ```zsh
    "$ZROK2_BIN" disable
    unset ZROK2_BIN
    ```

The bundled v2 CLI cannot establish ownership of an old v1 reservation. Inspect or remove that
resource through the same trusted account and zrok version that created it. Preserve evidence and
leave any unknown or shared resource untouched until ownership and impact are clear.

## Disable public exposure

For routine containment in the local dashboard:

1. Under **Settings → Connection → Proxy Setup**, choose **LAN URL**. If zrok is active, use
   **Disable Zrok** and confirm the share stopped. This leaves the separately enrolled local zrok
   profile and any old remote reservation unchanged; clean them up separately with the procedure
   above.
2. In **TLS / HTTPS**, turn off **Serve HTTPS (TLS) for remote clients**, then restart Gator because
   listener-setting changes take effect after restart.
3. Turn off **Keep a Cloudflare DNS record pointed at this server** if it is enabled. This stops Gator
   updating the record; it does not delete the existing DNS record or close a port.
4. Disable any router port-forward, firewall exception, Caddy/nginx/other reverse proxy, or third-party
   tunnel separately. Those controls are outside this repository.

LAN URL intentionally binds the plain HTTP listener to the Mac's network interfaces, so devices on
the LAN may still connect. For complete network isolation, disconnect or firewall the host. Verify
containment from an external network as well as locally for every deployment. The dated 2026-09-16
owned-ingress teardown is the remediation drill, not proof for a future production deployment.

## Collect and redact logs safely

Server diagnostics are local to the Mac. Gator has no remote `get-logs`, `/server/logs`, live-log
Socket.IO stream, or server-log export API. Open **Debug & Logs** in the Gator desktop app and use
**Open Log Location** to collect retained files through Finder. When the dashboard cannot open (for
example because Gator will not start), open `~/Library/Logs/Gator` in Finder (**Go → Go to Folder**)
instead; it holds the rolling `bbd.log` files and `startup-error.log`. A phone's
**Settings → App Logs** contains that phone's bounded client diagnostics; it is not a copy of the Mac
server logs.

Warnings, errors, and fatal events are written to rotating owner-only `bbd.log` files. The logger
redacts values in structured objects whose keys look secret, but already-interpolated strings cannot
be reliably scrubbed. Treat every log as sensitive.

1. Note the incident time and timezone before restarting anything.
2. Use **Open Log Location** (or `~/Library/Logs/Gator` in Finder) and copy the relevant generations
   into a new owner-only support folder. Preserve the originals unchanged.
3. Search the copy for likely credentials without printing matching lines:

    ```bash
    GATOR_SUPPORT_DIR="$HOME/Desktop/gator-support-YYYYMMDD-HHMMSS"
    chmod -R u+rwX,go-rwx "$GATOR_SUPPORT_DIR"
    rg -l -i \
      'authorization|bearer|password|token|secret|cookie|[?&](guid|password|token|downloadGrant)=' \
      "$GATOR_SUPPORT_DIR"
    ```

4. In a local editor, redact credential values (including every `downloadGrant` query value), Google
   cookies, email addresses, phone numbers, message content, attachment names, filesystem paths,
   public IPs, and hostnames not needed for the diagnosis. Re-run the search and manually inspect the
   result before sharing.
5. Share only the minimum redacted copy through an approved channel. Never attach `config.db`, its
   sidecars, `rcs-session.json`, idempotency databases, private keys, a Keychain export, or an entire
   application-state directory to a support request.

**Clear Logs** permanently removes the dashboard's retained memory entries, app-owned rotating and
startup log files, and stored client error reports. Preserve incident evidence first. It does not
remove unrelated application state or copies already exported to a shell, support folder, or CI
artifact.

## Incident-response checklist

1. **Record:** time, version/commit, macOS version, symptoms, affected clients, and enabled ingress.
2. **Preserve:** copy logs and take a stopped-state backup before Reset, reinstall, or cleanup.
3. **Contain:** disable zrok, built-in TLS, DDNS updates, and external ingress as applicable.
4. **Revoke:** revoke affected scoped access credentials, rotate the shared server password, and
   unpair or rotate third-party credentials whose exposure is plausible. Remove affected notification
   registrations separately; removing a push target does not revoke API access.
5. **Recover:** unlock/restart for Keychain failures; follow [RCS recovery](RCS_RUNBOOK.md#failure-modes);
   use [message-backup recovery boundaries](MESSAGE_BACKUP.md#restore-notes) for archived content.
6. **Verify:** check local health first, then retained clients, then each deliberately restored public
   path. Confirm revoked credentials and the old shared password cannot reconnect, and removed
   notification registrations no longer receive pushes.
7. **Review:** retain a timeline, root cause, exact recovery evidence, and follow-up owner. Never put
   secrets in the incident record.

### Historical Firebase configuration review hold — SECRET-01

The October 2 full-history secret scan retains one unresolved candidate at commit
`6fc58afb88d9ca41ae75b4cfc8bc8c39d2586f4b`,
`swift/Fixtures/http/get_api_v1_fcm_client-5baa61-200.json:55`. The candidate value's SHA-256 is
`f4f55feecde0059320d37adb8af851bb42482f23380fe7d5fae631aa2c8bba49`; do not copy the value into an
issue, log or command. It is historical Android Firebase client configuration, absent from current
application source. Firebase client API keys can be intentionally public, but this file does not
prove that the owning project's API restrictions or retirement make this particular key safe.

**Owner action:** use the owning Google Cloud/Firebase account to identify the key privately and
verify its API restrictions and current enabled/deleted state against the
[Firebase API key guidance](https://firebase.google.com/docs/projects/api-keys). Read-only project
metadata access with the available account returned permission denied/project unavailable on
October 2, so the review could not establish those facts. No request authenticated with this key,
credential change, or live Firebase data access was performed. Keep the exact historical finding
visible until the owner records either verified public restricted configuration or appropriate
retirement/rotation evidence. This is an unresolved classification hold, not a proven private-key
compromise and not permission to rewrite history or rotate a production credential automatically.

## Packaged Mac accessibility acceptance

This checklist is required before a production release, but it is deliberately **unexecuted** until
an exact packaged artifact is available in a graphical macOS session. Completing repository tests or
reviewing this document is not evidence that the checklist passed. Record the artifact version and
commit, macOS version, test date, and operator with the results; keep private messages, contacts,
account names, paths, and credentials out of screenshots and notes.

- Use VoiceOver for first-run setup, every route, and every critical admin action, including Home,
  Devices, Contacts, Scheduled Messages, Message Backup, Webhooks, RCS, Notifications/FCM/Web Push,
  Alerts, Logs, Local API/OpenAPI, and Settings controls. Confirm headings, landmarks, labels,
  progress, status, and errors are announced meaningfully and that polling does not create repeated
  noisy announcements.
- Complete every critical admin action with the keyboard only. Record the
  Tab/Shift+Tab/arrow/Enter/Space/Escape path, visible focus, skip-link behavior, menu and drawer
  operation, and any unreachable action or keyboard trap.
- At 200% zoom, review every route plus representative dialogs, menus, errors, loading states, and
  wide tables. No primary action, status, or error may be clipped, obscured, or available only by
  document-level horizontal scrolling.
- Enable **Reduce Motion** in macOS and repeat walkthrough transitions, refresh/loading indicators,
  drawer navigation, and dialog interactions. Motion must be removed or reduced without hiding
  progress or completion state.
- For every representative modal and native-confirmation handoff, prove initial focus, contained
  forward/reverse traversal, Escape behavior where cancellation is allowed, and focus return to the
  persistent opener after close, rejection, or completion.
- Exercise the packaged Electron window at its 900-pixel minimum width, then exercise the browser UI
  at 320 and 390 pixels. Confirm the mobile drawer, tables' named scroll regions, dialogs, forms, and
  primary actions remain visible and keyboard reachable without document-level overflow.

Any serious or critical accessibility defect blocks the release. Record a reproducible follow-up for
every failure and rerun the affected flow on the corrected exact artifact. This checklist becomes
acceptance evidence only after its dated results are attached to the release record; unchecked or
partially run exact-artifact items remain `REL-02`/`RELEASE-05` release-acceptance work. Any genuinely
unavoidable exception must record its owner, reason, and expiry date; an unexplained or open-ended
exception is a release blocker.

## Release verification checklist

These commands are required evidence, not a claim that the current checkout passes. Run them on the
exact reviewed commit with Node 24.23.0 and npm 11.19.0. Any failure blocks the artifact.

The following hosted-workflow description is **history**: the workflows were deleted on 2026-11-06
(GitHub Actions is disabled for this repository and the owner chose not to pay for it). It records the
design that `git show production/2026-11-06-2.0.50:.github/workflows/main.yml` still holds. That
workflow was manual-only. A dispatch rejects branches,
unprotected tags, prerelease spellings, tags whose version differs from any reviewed manifest, and
tagged commits that are not reachable from the protected default branch. The exact tagged commit must
pass the complete reusable CI graph before the signing job can enter the protected `production`
environment. The signing job rejects anything except an ARM64 macOS 15 runner with Node 24.23.0,
uses `--publish never`, and notarizes/staples both the final app and the final signed DMG. Same-ref
attempts are serialized and never cancel an older attempt; an ordinary push cannot invoke the graph.

Authority is deliberately split across jobs:

| Job                    | Maximum GitHub token permission                                                        | Credentials or result                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Validate protected tag | `contents: read`                                                                       | No secrets; exports only validated tag, version, and commit.                                                                                                                             |
| Reusable complete CI   | `contents: read`                                                                       | No inherited release secrets.                                                                                                                                                            |
| Build/sign/notarize    | `contents: read`                                                                       | Protected `production` environment owns the Apple material; uploads one seven-day internal candidate artifact.                                                                           |
| Attest                 | `contents: read`, `id-token: write`, `attestations: write`, `artifact-metadata: write` | Attests all six checksummed files plus `SHA256SUMS`, and binds the CycloneDX dependency SBOM to the DMG.                                                                                 |
| Create draft           | `contents: write`, `attestations: read`                                                | Pins every attestation to this workflow, protected tag, exact commit, and a GitHub-hosted runner; re-peels the live tag; then creates a draft release last. It has no Apple credentials. |

Electron Builder has no publishing provider and every package invocation says `--publish never`.
The draft job uploads only the DMG, dependency SBOM, final native-binary manifest, embedded build
metadata, release-evidence manifest, `gator-rcs-corresponding-source.tar.gz`, and `SHA256SUMS`. It
does not regenerate or rename them after attestation. A workflow failure cannot create a public
release; a partial upload can leave only a draft, which the owner must inspect and deliberately
delete before retrying.

If the hosted alternative were ever restored from history, these settings would have to be completed
and recorded first:

1. Commit the reviewed workflows, then require the exact **Required CI gate** check in branch
   protection or a repository ruleset. Require pull requests and prevent an unreviewed direct push
   from replacing the workflow that defines the check.
2. Protect stable `vX.Y.Z` tags and create the `production` environment. Require an independent
   reviewer and restrict deployments to that protected tag rule. Store only these environment
   secrets: `GATOR_DEVELOPER_ID_P12_BASE64`, `GATOR_DEVELOPER_ID_P12_PASSWORD`, and
   `GATOR_NOTARY_API_KEY_P8_BASE64`. Store the public identifiers as environment variables:
   `GATOR_APPLE_TEAM_ID`, `GATOR_NOTARY_KEY_ID`, and `GATOR_NOTARY_ISSUER_ID`.
3. Capture one clean hosted run plus deliberately failing missing-secret, wrong-Team-ID, unprotected-
   tag, architecture, notarization, and cleanup runs. Record the commit/ref, runner image and
   `uname -m`, Node architecture, job durations, required-check result, draft URL, artifact digest,
   and proof that no failure created a public release or retained signing material.
4. If the GitHub plan does not permit private-repository branch/ruleset or environment protections,
   keep the hosted alternative disabled. A local candidate follows the separate local release gates;
   an unenforced status badge is not verification evidence.

Freeze the candidate before running the merge boundary. Prefer a dedicated review worktree, as
exercised for FP-002 on 2026-10-02; other sessions may keep working in their original checkout.
Stop every editor, agent, watcher, and other process that can write the candidate's source;
then capture both the exact commit and the complete dirty-state record
outside the checkout. After the final command, capture them again. A changed commit or any status
difference invalidates the entire run even when every command printed green; do not splice results
from before and after a source change.

```bash
candidate_evidence_dir="$(mktemp -d /tmp/gator-candidate-verify.XXXXXX)"
candidate_sha="$(git rev-parse HEAD)"
git status --porcelain=v1 --untracked-files=all > "$candidate_evidence_dir/status.before"

# Run the verification block below without any concurrent source writer.

test "$(git rev-parse HEAD)" = "$candidate_sha"
git status --porcelain=v1 --untracked-files=all > "$candidate_evidence_dir/status.after"
cmp "$candidate_evidence_dir/status.before" "$candidate_evidence_dir/status.after"
```

Preserve the candidate SHA and both status files with the verification record. Start clean and also
compare a content inventory before and after the run: unchanged dirty-status letters alone do not
prove unchanged file contents. Any candidate source edit invalidates the run. FP-002 now preserves
the reviewed source in local `review/fp-002-20261002`; resolve its exact current SHA before testing.
Its changed-file lint used existing dependency links, not a clean dependency installation or the
FP-003 aggregate gate. Use candidate-local dependencies for that later gate.

```bash
nvm use
node --version
corepack enable npm
corepack install
npm --version
npm ci --ignore-scripts
npm rebuild better-sqlite3 --ignore-scripts=false
node node_modules/electron/install.js
npm run check
npm run build:equivalence
npm run check:security
node --test scripts/native-binary-manifest.test.mjs scripts/native-binary-runtime.test.mjs scripts/package-smoke-security.test.mjs scripts/verify-packaged-app.test.mjs scripts/operator-runbook.test.mjs
```

The next command re-enables only the reviewed `better-sqlite3` rebuild needed by the Node checks.
`node node_modules/electron/install.js` downloads Electron's own binary and checks it against the
checksums in the locked `electron` package; `npm ci` never downloads it, and the package check runs
that binary. `npm run build:equivalence` runs the exact
nonpublishing `package:smoke` path twice on the same host under one fixed `SOURCE_DATE_EPOCH`, then
compares the complete unpacked applications. Each underlying build remains ARM64 and uses an
explicit ad-hoc identity with `--publish never`. This proves only same-host unpacked-app
repeatability under those fixed inputs. It is not Developer ID signing, DMG-byte reproducibility,
notarization, stapling, or Gatekeeper evidence and does not establish production trust. It covers
only the ad-hoc path: an app built with `npm run package:local-signed` is never one of the compared
builds, so its content is not proven equal to them. The signing
job creates a run-specific owner-only temporary directory, a random-password auto-locking keychain,
and exact P12/API-key files. It never grants `security import -A`, immediately removes the imported
P12, restores the original keychain search list, locks/deletes the temporary keychain, unlinks the
API key, and fails the job if cleanup or its absence check fails. Developer ID distribution uses no
provisioning profile, so the workflow creates and deletes none.

### Signed native-payload acceptance

For the transferred PKG-06 signed-host check, use the exact clean, downloaded candidate throughout:

1. Authenticate the outer app's Developer ID, Team ID, secure timestamp, notarization staple, and
   Gatekeeper result before trusting its native manifest.
2. Verify the outer-signature-sealed manifest and confirm its RCS and zrok entries select the exact
   packaged absolute paths, SHA-256 values, thin ARM64 architecture, empty entitlements, and the same
   Team ID as the outer app. Confirm the Messages helper record binds the exact reviewed source
   hash/size to the final ARM64e Developer-ID hash/size, empty entitlements, secure timestamp, and
   the same approved certificate and Team ID as the outer app.
3. Launch through the supported installed entrypoint and confirm runtime admission selects those same
   manifest-bound paths; changing either payload or the manifest must make verification fail.
4. Verify the final checksum, complete build/dependency SBOM, corresponding-source, and provenance
   subjects under RELEASE-05. The SBOM must contain the exact locked Electron, `better-sqlite3`,
   `node-mac-contacts`, and `node-mac-permissions` versions, but it is not an artifact-exact runtime
   inventory; the signed native manifest owns the exact shipped-native inventory.
5. This release advertises zrok, so exercise the supported v2 path on the exact clean candidate: use
   a profile enrolled outside Gator, start an open public non-reserved share, verify authenticated
   client access through its assigned URL, verify the dashboard and OAuth callback are not publicly
   exposed, then disable the share and confirm public reachability ends. The owner-selected Caddy
   deployment is a separate deployment fact and does not waive this candidate acceptance.

Before a candidate can be distributed, the release owner must record all of the following:

- a clean, reviewed, versioned commit with the complete verification graph passing on that exact
  commit; local logs are the evidence;
- an explicit, reviewed version change created before the artifact build;
- complete native-binary provenance and a reviewed SBOM, including final packaged-signature evidence
  for the bundled zrok v2 release and live public-tunnel compatibility evidence for the advertised
  open-public-share path;
- Developer ID signatures for the outer app and every required nested executable, with the exact
  per-role entitlement assignments above;
- successful Apple notarization and stapling, followed by Gatekeeper assessment on a clean Mac;
- architecture/capability checks proving the only advertised target is a thin ARM64 build, every
  enabled native feature has its reviewed ARM64 payload, and the Private API inventory contains only
  the reviewed narrowly gated Messages helper while FaceTime, historical, and arbitrary helpers are absent;
- install, upgrade, state restore, rollback, and public-ingress tests on production-like Macs; and
- checksums and provenance for the final bytes; verify GitHub attestations too if the optional
  hosted alternative produced the candidate; and
- explicit owner approval for the separate manual upload of the exact verified bytes without rebuilding.

Local artifact-inspection commands for a trusted candidate include the following synthetic paths.
They must all succeed before installation, but cannot substitute for the notarization record and
live drills above. The `gh attestation` commands applied only to a candidate built by the retired
hosted workflow; the signature and Gatekeeper checks apply to local candidates.

```bash
GATOR_APP="/path/to/Gator.app"
GATOR_DMG="/path/to/Gator-vX.Y.Z-arm64.dmg"
GATOR_REPOSITORY="OWNER/REPOSITORY"
GATOR_TAG="vX.Y.Z"
GATOR_COMMIT="0123456789abcdef0123456789abcdef01234567"
gh attestation verify "$GATOR_DMG" --repo "$GATOR_REPOSITORY" \
  --signer-workflow "$GATOR_REPOSITORY/.github/workflows/main.yml" \
  --signer-digest "$GATOR_COMMIT" --source-ref "refs/tags/$GATOR_TAG" \
  --source-digest "$GATOR_COMMIT" --deny-self-hosted-runners \
  --predicate-type 'https://slsa.dev/provenance/v1'
gh attestation verify "$GATOR_DMG" --repo "$GATOR_REPOSITORY" \
  --signer-workflow "$GATOR_REPOSITORY/.github/workflows/main.yml" \
  --signer-digest "$GATOR_COMMIT" --source-ref "refs/tags/$GATOR_TAG" \
  --source-digest "$GATOR_COMMIT" --deny-self-hosted-runners \
  --predicate-type 'https://cyclonedx.org/bom'
codesign --verify --strict --verbose=2 "$GATOR_DMG"
spctl --assess --type open --context context:primary-signature --verbose=4 "$GATOR_DMG"
xcrun stapler validate "$GATOR_DMG"
codesign --verify --deep --strict --verbose=2 "$GATOR_APP"
spctl --assess --type execute --verbose=4 "$GATOR_APP"
xcrun stapler validate "$GATOR_APP"
```

### Signing credential rotation and legacy cleanup

For planned rotation, create the replacement Developer ID certificate and restricted App Store
Connect API key first, replace the local wrapper's protected inputs (or the three protected hosted
secrets if that alternative is used), update the three public identifiers
if they changed, and build a new version/tag. After the replacement candidate passes the complete
checklist, revoke the old certificate/API key in Apple's portals and remove every exported copy.
For suspected compromise, stop local signing and any optional `production` environment immediately,
remove the affected signing inputs, revoke both credentials at Apple, preserve sanitized evidence, and do
not resume until a new key/certificate and new tagged candidate pass. Never place a P12, private key,
password, API-key contents, or Keychain export in a ticket, log, release asset, or repository secret.

The Apple Development certificate used by `npm run package:local-signed` is valid for one year.
Renew it in Xcode (Settings → Accounts → Manage Certificates) before it expires, and use the new
certificate's SHA-1 in `GATOR_SIGN_ID`. Before deploying the first build signed with it, compare
that build's `codesign -d -r-` line with the line saved from the previous signed build. macOS
privacy grants follow that line, which names the certificate holder rather than the certificate's
SHA-1, so a renewed certificate with the same name is expected to keep them. If the line changed,
the grants stop applying: plan an [AMFI-on window](#one-time-amfi-on-window-for-privacy-grants) if
the server boots with AMFI off, and deploy with the `GATOR_ALLOW_SIGNATURE_CHANGE=yes` override of
[swap.sh](ops/deploy/swap.sh) on purpose. Retire the old certificate only after the renewed build
is installed. If its private key may be exposed, revoke the certificate, stop building with it,
and make a new one before the next signed build.

Older developer machines may still contain the retired self-signed identity at
`~/Library/Keychains/gator-signing.keychain-db` and raw material under `~/.gator-signing` (including
an unencrypted private key, P12, and password files). Current source never reads or unlocks either
location, and `local-apple-development` accepts only the exact certificate SHA-1 in `GATOR_SIGN_ID`:
never use the self-signed identity for it. After a certificate-signed app (Apple Development or
Developer ID) is installed on every former server, its matching rollback window has expired, and
every old local artifact is retired, delete that exact keychain with `security delete-keychain`,
which also takes it off the keychain search list. Then move the exact `.gator-signing` directory to
an approved recoverable quarantine, and permanently remove it and its backups under the
organization's retention policy. Do this on every former build host. A self-signed certificate has
no central revocation service, so removing all private-key/P12 copies, old app artifacts, Keychain
entries, and obsolete macOS privacy entries is the revocation procedure. On a Mac that boots with
AMFI off, change Gator's Full Disk Access and Automation entries only inside an
[AMFI-on window](#one-time-amfi-on-window-for-privacy-grants). Do not delete the login Keychain or
any broader Keychains directory.

Until the chosen local release gates and exact-candidate acceptance conditions are met, keep production
release work paused and
do not install by bypassing Gatekeeper. The broader dependency and binary policy is documented in
[DEPENDENCY_SECURITY_POLICY.md](DEPENDENCY_SECURITY_POLICY.md). The completed `DOC-03` remediation
scope is recorded in [REMEDIATION_PLAN_2026-08-03.md](archive/REMEDIATION_PLAN_2026-08-03.md). `REL-01`,
`CI-03`, `REL-02`, and `RELEASE-05` remain open and are tracked separately in
[RELEASE_PLAN_2026-09-12.md](../RELEASE_PLAN_2026-09-12.md).
