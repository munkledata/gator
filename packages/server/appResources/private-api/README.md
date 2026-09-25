# Reviewed Private API helper boundary

Gator packages one exact, source-reviewed Messages artifact:
`private-api/macos11/BlueBubblesHelper.dylib`. It is built from BlueBubbles helper revision
`4a18c827e56027428ac5371c76369b6bbca3e939`, speaks the role-bound helper protocol v3, contains only
`arm64e` code, and requires macOS 26 or newer. The native manifest pins its bytes, build metadata,
`@rpath/BlueBubblesHelper.dylib` install name, helper and CocoaAsyncSocket licenses, and Apple
Development Team ID `L7FS2LN3TW` with the hardened-runtime flag and no entitlements.

Earlier admitted artifacts passed the live protocol-v3 handshake, one-to-one new-chat, and
existing-chat JPEG/PNG and PDF acceptance. The current artifact, SHA-256
`75fee2fe775ca4966450e92d1a0fd54846d9bf360e4db7f2af2312a6e24e9521`, is source-reviewed,
built, and signed for packaging. The previous artifact's separately gated caption path passed one local Mac/Samsung
development-client delivery check on 2026-09-20: one outgoing message contained the caption and one
linked PDF attachment. The prior attachment-only PDF send was verified delivered on 2026-09-19. This
prior replacement added only `send-narrow-reaction`: a classic tapback add/remove on an exact part-zero
target in an existing one-to-one iMessage chat, with fresh reaction acknowledgement checks. Its
separate local acceptance gate has since passed, as has the read-only account-status gate. The
current replacement preserves vetted send-from-alias changes, bounded typing start/stop and incoming
typing events, narrow voice attachment upload, and fail-closed read-state acknowledgement. It also
waits through macOS 27's bounded three-second IMCore cancel window before confirming STOP. Alias
mutation remains off. Read-state is enabled only behind its separate exact-target live gate and has
passed local packaged-Mac/Samsung state acceptance; typing still has a peer-visible exchange gate.
None of these checks establish Developer-ID or Play-installed release acceptance or enable broader
helper mutations.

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
`provenance/bluebubbles-helper/bluebubbles-helper-4a18c827e56027428ac5371c76369b6bbca3e939.bundle`.
Its historical upstream is `https://github.com/BlueBubblesApp/bluebubbles-helper.git`; the admitted
revision is a local continuation and is not claimed to be published by that remote.
