# Reviewed Private API helper boundary

Gator's package rules admit one exact, source-reviewed Messages artifact:
`private-api/macos11/BlueBubblesHelper.dylib`. It is built from BlueBubbles helper revision
`46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8`, which is also the pinned source checkpoint. It
speaks the role-bound helper protocol v3, contains only
`arm64e` code, and requires macOS 26 or newer. The native manifest pins its bytes, build metadata,
`@rpath/BlueBubblesHelper.dylib` install name, helper and CocoaAsyncSocket licenses, and Apple
Development Team ID `L7FS2LN3TW` with the hardened-runtime flag and no entitlements.

Earlier admitted artifacts passed the live protocol-v3 handshake, one-to-one new-chat, and
existing-chat JPEG/PNG and PDF acceptance. The current FP-006 artifact, SHA-256
`8bf5b306ff5e0f4b245713944c5d82c7de525c8202c8f0009ae5984eca908ef7`, is source-reviewed,
built, signed, and admission-reviewed at its exact 676016-byte size, Mach-O UUID
`9F27618F-985C-33E4-B27C-F1ABABC36A6B`. Its verified unsigned build has
SHA-256 `a545b3ee75151fe3a3af720a56c666544774deaa847299c5dd14492331cc0f93`.
It keeps every reviewed command and adds the FP-006 restore commands described in the helper's
`FP006-CONTRACT.md`, including the exact group create and group name removal commands; the
reviewed group commands also accept `any;+;` addresses through one stricter group proof. Its
FP-006 attachment caps are 1000 MiB per file and 1000 MiB per message, and its one-to-one lookup
also finds a chat held under its other spelling (`any;-;X` or `iMessage;-;X`) or not yet loaded,
such as a note-to-self chat. It also adds `send-narrow-group-formatted-message`, formatted text to an exact existing iMessage group, and its source no longer holds the macOS 10 or FaceTime helpers. The helper validator passed 348 checks with zero failures, and all 134
checked native selectors resolved on macOS 27.2. Nothing about these bytes is device-proven yet:
every FP-006 server capability stays off by default until its sender exists and a live check in a
throwaway group passes. The preceding `49514a1...` artifact's package, installation, and fresh
Messages loading checks remain bound to its own bytes. Helper health alone is not
overall server readiness.

This replacement preserves independently gated edit, unsend, effects, mentions, group rename, group
photo set/removal, participant add/removal, and group-leave commands without admitting the helper's
legacy generic mutation paths. It retains a bounded `send-narrow-formatted-message` command for one
existing one-to-one iMessage chat and only the `bold`, `italic`, `underline`, and `strikethrough`
styles. It also retains `delete-narrow-whole-message` for one exact stored message in an existing
one-to-one or group iMessage chat; that command accepts no part index or whole-chat deletion and never
retries an uncertain post-dispatch result. Edit and unsend are restricted to exact part zero of recent
eligible owner-sent plain text in an exact one-to-one iMessage chat. Effects use a fixed Apple effect
allowlist. Mentions require a loaded style-43 iMessage group and an existing roster member. Group
rename, photo, and membership changes require an exact group; photo bytes must be a privately staged
JPEG or PNG, and participant mutations require exact before/after roster agreement. Group leave is
one-shot. Every path requires its private selector before dispatch and reports post-invocation
uncertainty as non-retryable. Build, signature, source, and admission review pass. The formatted-message
and whole-message remote-delete commands are on for the exact admitted helper. Package verification establishes
byte identity, not live feature behavior; independent installation/authenticated-loading checks
passed, and matching ordinary-phone-send acceptance remains open. The preceding `859636d...` artifact was packaged,
installed, and authenticated locally. Its Mac/Samsung Play v79 checks accepted edit, effects,
formatted server sync, whole-message deletion, and current-location delivery/rendering; Unsend was
rejected before dispatch. Those historical passes do not prove the new replacement's live behavior.

The preceding artifact's dedicated current-location command accepts only one canonical
server-generated vCard in an existing one-to-one iMessage chat; its local Mac/Samsung Play v79
delivery and live-card rendering checks passed. The previous artifact's separately gated caption path
passed one local Mac/Samsung
development-client delivery check on 2026-09-20: one outgoing message contained the caption and one
linked PDF attachment. The prior attachment-only PDF send was verified delivered on 2026-09-19. This
prior replacement added only `send-narrow-reaction`: a classic tapback add/remove on an exact part-zero
target in an existing one-to-one iMessage chat, with fresh reaction acknowledgement checks. Its
separate local acceptance gate has since passed, as has the read-only account-status gate. The
current replacement preserves vetted send-from-alias changes, bounded typing start/stop and incoming
typing events, narrow voice attachment upload, and fail-closed read-state acknowledgement. It also
waits through macOS 27's bounded three-second IMCore cancel window before confirming STOP. Alias
change is enabled only through its independent vetted-alias gate and passed one local
packaged-Mac/Samsung switch, fresh readback, restoration, and fresh readback on 2026-09-25.
Read-state is enabled only behind its separate exact-target live gate and has passed local
packaged-Mac/Samsung state acceptance; typing still has a peer-visible exchange gate.
An earlier replacement also added a distinct 64 KiB server-generated vCard command for an existing
one-to-one iMessage chat. One card passed local packaged-Mac and physical-Samsung development-client
delivery/render/open acceptance on 2026-09-25; it does not widen the generic attachment action or
establish Play-installed release acceptance.
The preceding revision added a separate `send-narrow-reply` command for nonblank plain text up to
64 KiB, exact part zero, and a stored target in an existing one-to-one iMessage chat. The current
revision preserves that boundary and independently rejects whitespace-only or NUL-containing text
and Boolean values masquerading as numeric part zero. It repeats membership checks around lookup,
sends once, validates fresh thread readback, and reports an outcome-unknown result that must not be
retried automatically. On 2026-09-25, one live reply passed local packaged-Mac and physical-Samsung
development-client acceptance with one send and no retry; the phone showed the quoted original and
Delivered.

None of these checks establish complete Developer-ID or Play-installed release acceptance or enable
broader helper mutations.

Production packaging may replace this exact Apple Development signature only through the reviewed
`developer-id-resign-v1` transform. The signer retains a stable snapshot of these exact bytes across
signing and requires identically normalized private copies of the source and final helper to match.
The outer-sealed native manifest records that comparison plus the final Developer-ID bytes and
signature properties. Package verification independently repeats the comparison and binds the
recorded helper and outer fingerprints to their actual leaf certificates; runtime requires the
complete sealed record. Host tests cover the fail-closed policy, but a real signed, notarized,
installed, and launched candidate is still required for release acceptance.

Local packages use the separate `local-adhoc-resign-v1` transform. It replaces only the packaged
helper's signature, requires the same source-to-final content comparison, and records the final
bytes in the outer-sealed manifest. The helper must have a valid ad-hoc signature with hardened
runtime in both local forms; it keeps its exact identifier and no entitlements. The record has two
outer forms, both with hardened runtime: an ad-hoc outer app (the `local-compatible` profile), or
an outer app signed with one Apple Development certificate (the `local-apple-development` profile),
whose exact certificate the package verifier pins. Certificate metadata for the helper, mixed local/Developer-ID records,
incomplete proof, and later byte changes are rejected. The tracked Apple Development-signed source
and its provenance remain unchanged.
This signing form passed isolated AMFI-on signature validation on macOS 27.0.1 with the existing
anonymous helper snapshot. It does not briefly expose the launch copy through a filename.
Credentials still use the separate anonymous descriptor.
It does not establish Developer-ID compatibility or replace live Messages connection verification.

The reviewed launcher writes file descriptor 4 as exact ASCII
`48-lowercase-hex-secret:canonical-decimal-launcherPID`; the helper verifies the Unix-socket peer PID
and effective user ID, then matches that peer PID to the inherited launcher PID. This avoids the
`getppid()` call denied by the Messages sandbox on macOS 27 without weakening the existing peer check.
Other helper mutations, general helper events, FaceTime, and public reinjection remain disabled and
unadvertised. The previously accepted, separately gated one-to-one new-chat and attachment paths
remain distinct.

The admission is deliberately path-specific. Every FaceTime helper, older Messages helper, and other
Private API dylib remains excluded from packaging, the native manifest, and Git tracking. Historical
copies may stay only below the ignored `private-api/local-audit/` directory for local inspection;
they are not approved dependencies or runtime inputs. Git LFS tracks only the exact admitted Messages
path and does not itself establish trust.

Any replacement binary or source revision requires a new source, build, protocol, signing,
entitlement, and process-boundary review. A checksum alone proves byte identity, not safe behavior.

The exact reviewed source and its complete history are stored in the repository at
`provenance/bluebubbles-helper/bluebubbles-helper-46e4af0ee23b3cebc0ef6d9ce55df7f367a626a8.bundle`.
Its historical upstream is `https://github.com/BlueBubblesApp/bluebubbles-helper.git`; the admitted
revision is a local continuation and is not claimed to be published by that remote.
