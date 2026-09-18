# Reviewed Private API helper boundary

Gator packages one exact, source-reviewed Messages artifact:
`private-api/macos11/BlueBubblesHelper.dylib`. It is built from BlueBubbles helper revision
`872669801fc4e4acf6b5ef4ffbd50f5c25164e68`, speaks the role-bound helper protocol v3, contains only
`arm64e` code, and requires macOS 26 or newer. The native manifest pins its bytes, build metadata,
`@rpath/BlueBubblesHelper.dylib` install name, Apache-2.0 license, and Apple Development Team ID
`L7FS2LN3TW` with no entitlements.

Packaged does not mean active. Production helper injection and helper transport startup remain
disabled, so this dylib is inert: Gator does not load it, inject it into Messages, or publish a helper
socket. Packaging it now establishes a reviewable, byte-pinned input for the later controlled
activation step without silently enabling Private API behavior.

The admission is deliberately path-specific. Every FaceTime helper, older Messages helper, and other
Private API dylib remains excluded from packaging, the native manifest, and Git tracking. Historical
copies may stay only below the ignored `private-api/local-audit/` directory for local inspection;
they are not approved dependencies or runtime inputs. Git LFS tracks only the exact admitted Messages
path and does not itself establish trust.

Any replacement binary or source revision requires a new source, build, protocol, signing,
entitlement, and process-boundary review. A checksum alone proves byte identity, not safe behavior.

Reviewed source: https://github.com/BlueBubblesApp/bluebubbles-helper/tree/872669801fc4e4acf6b5ef4ffbd50f5c25164e68
