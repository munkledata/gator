# Reviewed Private API helper boundary

Gator packages one exact, source-reviewed Messages artifact:
`private-api/macos11/BlueBubblesHelper.dylib`. It is built from BlueBubbles helper revision
`6ac7253597044d556feed0872971e98ff000be43`, speaks the role-bound helper protocol v3, contains only
`arm64e` code, and requires macOS 26 or newer. The native manifest pins its bytes, build metadata,
`@rpath/BlueBubblesHelper.dylib` install name, helper and CocoaAsyncSocket licenses, and Apple
Development Team ID `L7FS2LN3TW` with the hardened-runtime flag and no entitlements.

Earlier admitted artifacts passed the live protocol-v3 handshake, one-to-one new-chat, and
existing-chat JPEG/PNG and PDF acceptance. The current artifact, SHA-256
`a879c7eda40d28131f9b2d397fd8b4019a346f7772c741aa032d2bf83ed7492c`, is source-reviewed,
built, signed, and admitted at its exact 580064-byte size. Its verified unsigned build has SHA-256
`198294c75a14457695e0c102b65ce472c317f50ef5f9c9dce0ee00fa73389343`.

This replacement adds independently gated edit, unsend, effects, mentions, group rename, group
photo set/removal, participant add/removal, and group-leave commands without admitting the helper's
legacy generic mutation paths. Edit and unsend are restricted to exact part zero of recent eligible
owner-sent plain text in an exact one-to-one iMessage chat. Effects use a fixed Apple effect
allowlist. Mentions require a loaded style-43 iMessage group and an existing roster member. Group
rename, photo, and membership changes require an exact group; photo bytes must be a privately staged
JPEG or PNG, and participant mutations require exact before/after roster agreement. Group leave is
one-shot. Every path requires its private selector before dispatch and reports post-invocation
uncertainty as non-retryable. Build, signature, source, and admission checks pass; live Mac and
Samsung acceptance remains pending for these commands.

The preceding artifact's dedicated current-location command accepts only one canonical
server-generated vCard in an existing one-to-one iMessage chat; live delivery acceptance remains
pending. The previous artifact's separately gated caption path passed one local Mac/Samsung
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

None of these checks establish Developer-ID or Play-installed release acceptance or enable broader
helper mutations.

Production packaging may replace this exact Apple Development signature only through the reviewed
`developer-id-resign-v1` transform. The signer retains a stable snapshot of these exact bytes across
signing and requires identically normalized private copies of the source and final helper to match.
The outer-sealed native manifest records that comparison plus the final Developer-ID bytes and
signature properties. Package verification independently repeats the comparison and binds the
recorded helper and outer fingerprints to their actual leaf certificates; runtime requires the
complete sealed record. Host tests cover the fail-closed policy, but a real signed, notarized,
installed, and launched candidate is still required for release acceptance.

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
`provenance/bluebubbles-helper/bluebubbles-helper-6ac7253597044d556feed0872971e98ff000be43.bundle`.
Its historical upstream is `https://github.com/BlueBubblesApp/bluebubbles-helper.git`; the admitted
revision is a local continuation and is not claimed to be published by that remote.
