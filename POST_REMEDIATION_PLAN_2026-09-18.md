# Gator Post-Remediation Product Plan

> **Created:** 2026-09-18
> **Status:** POST-01 signed Messages artifact admission complete; read-only vertical slice is next
> **Scope:** Product capabilities intentionally deferred from remediation, not release gates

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
- narrowly harden and authenticate the required SIP-disabled process boundary without disabling AMFI;
- advertise each capability only when its complete runtime path is available; and
- retain the current fail-closed behavior until the replacement passes required Mac and phone checks.

Implementation sequence after remediation:

1. Audit the retained helper source and protocol, choose repair versus a replacement service, and
   record a small file-level implementation plan.
2. Build and verify the trusted native boundary before enabling any server route.
3. Restore server operations in small capability groups with focused contract tests.
4. Restore the matching current-Gator controls, including real group-photo selection/upload.
5. Run only the required packaged-Mac and physical-phone acceptance checks for each restored group.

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
- The current server still fails closed: helper startup/injection is disconnected and all related
  advertised capabilities remain false. One exact reviewed Messages artifact is now packaged but
  inert; FaceTime and all historical helper binaries remain excluded.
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
- Attributed text uses different field names on the two sides; attachment captions and scheduled
  attachments are only partial paths. These capability contracts remain disabled until their
  vertical slices are repaired and exercised.
- The macOS-11+ Xcode projects now target macOS 26 and have no application-copy or process-kill build
  phases. The admitted Messages binary was built from a clean source checkpoint in a temporary tree;
  no build step wrote into `/Applications`.
- An earlier audit compile had unexpectedly replaced the retired BlueBubbles app's dormant FaceTime
  helper with an ad-hoc-signed `arm64e` build (`e45a13ad...`). That unadmitted file remains local audit
  material only and is neither packaged nor used by this plan.

The SIP requirement is a real product constraint, not an implementation detail. IMCore must run inside
Messages because Apple's `imagent` rejects callers without Apple-private entitlements. The retained
and Swift designs therefore inject code into Messages and require System Integrity Protection (SIP)
to be disabled. A standalone process would additionally require disabling AMFI and is less safe. No
SIP-enabled implementation for the required capabilities was found, and SIP is currently disabled on
this Mac. **Owner decision (2026-09-18):** accept a narrowly hardened SIP-disabled design for this
single-user Mac. This exception does not authorize disabling AMFI or weakening the current fail-closed
runtime before the exact helper build and protocol boundary pass admission.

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
4. [ ] **Restore one read-only vertical slice first.** Use helper health/capabilities followed by
   `check-imessage-availability` to prove helper, server, API, and current-client capability reporting
   without sending or mutating a message.
5. [ ] **Restore mutations in bounded groups.** Do plain sends/new chats, then attachments/rich messaging,
   message actions, group operations/photos, and FaceTime last. Expose each current-Gator control only
   after its full path works. Each group gets contract/build checks plus one required packaged-Mac and
   physical-phone acceptance pass, not a new broad test suite.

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

- The Messages build-safety changes are checkpointed in helper commit
  `b0b535c`, and the reviewed protocol-v3 Messages source is checkpointed at
  `872669801fc4e4acf6b5ef4ffbd50f5c25164e68`. Dirty FaceTime work and the two-helper convenience
  script were intentionally excluded from those commits.
- The checkpoint is preserved in the complete verified, Git-LFS-tracked repository bundle
  `provenance/bluebubbles-helper/bluebubbles-helper-872669801fc4e4acf6b5ef4ffbd50f5c25164e68.bundle`, SHA-256
  `fd229e97b0be2a8384de5c29eb63893efa4b94e18940aa339f07429115e9f0fe`.
  This is the durable source of truth because the reviewed local continuation is not published by
  the historical upstream remote.
- A clean archive of that commit reproduced the locked CocoaPods graph and built with Xcode 27.0
  (`27A266a`) and CocoaPods 1.17.0. The unsigned `arm64e` output has SHA-256
  `7914b26d3fd00b1fb09a5ee6eac839bafd72ff8deca05705214eb81a33e8e396`, macOS minimum 26.0,
  SDK 27.0, install name `@rpath/BlueBubblesHelper.dylib`, and Mach-O UUID
  `0F42E702-059D-3297-A916-52BB411660D7`.
- The admitted source artifact was explicitly signed with certificate SHA-1
  `250D123DD98D8292B2CB88D9224F9CF88496494D`. `codesign` reports the actual Team ID as
  `L7FS2LN3TW` (the `85Z9TE23F3` suffix in the certificate display name is not its Team ID), a valid
  signature, no hardened-runtime flag, and no entitlements. Its signed SHA-256 is
  `a7d017f86cc4cce8e9b1af264ef7a6ceef40a8f4c387686b96497a01351a78d5`.
- The native manifest, runtime admission policy, Git/LFS boundary, helper Apache-2.0 license, bundled
  CocoaAsyncSocket 7.6.5 Public-Domain-or-BSD-3-Clause license, and package rules admit only
  `private-api/macos11/BlueBubblesHelper.dylib`. FaceTime, macOS-10, local-audit, and arbitrary helper
  files remain rejected.
- Under exact Node 24.19.0, the five focused admission/package test files passed **87/87**. The server
  typecheck and package-scoped lint passed. The required `package:smoke` build then copied exactly one
  Private API file, re-signed it under the local ad-hoc hardened-runtime package policy with empty
  entitlements, refreshed its sealed manifest hash to
  `52416b2f6d2c3d0689a4c08a73a40ce656b3fab4b99d743dd3a8de87f2a35078`, and verified the complete app.
- The package was not installed or launched. Production composition still supplies no helper path,
  constructs no injector, starts no helper transport, and advertises no helper capability. A live
  `vmmap` check of Messages found no BlueBubbles helper mapping after the package verification.
- Final provenance/legal correction checks passed **19/19** focused manifest/runtime tests and
  **53/53** packaged-app verifier tests. A fresh local `package:smoke` run included and hash-verified
  the CocoaAsyncSocket license, kept the source bundle outside the application package, sealed the
  same three native payloads, and verified the complete app.

Done when:

- [x] The retained helper source/protocol was audited and a repair plan was recorded.
- [x] The local-only helper commits are preserved in a hash-pinned, verified complete Git bundle in
      this repository.
- [x] The owner accepted the narrowly scoped SIP-disabled design; AMFI must remain enabled.
- [ ] Every required capability has an explicit supported or deliberately redesigned implementation.
- [x] No unverified historical binary is packaged, loaded, or injected.
- [ ] Server capability reporting matches the real available runtime.
- [ ] Current Gator exposes and successfully exercises each restored capability.
- [ ] Required security, packaged-Mac, and physical-phone evidence is recorded without private data.
