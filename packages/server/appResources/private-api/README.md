# Retired Private API helper payloads

Gator does not package, load, or inject any file from this directory. Historical dylibs may remain
in a developer checkout only as local audit material. Repository ignore rules cover untracked
`*.dylib` files below this tree and the complete `private-api/local-audit/` directory. The local-audit
directory is a convenient place for related untracked provenance notes or inspection output; it must
not contain credentials or anything needed to build or run the product.

Ignored audit copies are not approved dependencies. The package configuration excludes the complete
`private-api` tree, the signed native manifest does not declare it, and the package verifier rejects
the directory if it appears in a product. Git LFS is reserved for the two approved native payloads
named in the repository's `.gitattributes`; moving an opaque helper into LFS would not make it trusted.

The payloads were retired because their exact source revisions and reproducible build inputs are not
available. A SHA-256 digest can detect changed bytes; it cannot establish what opaque code does. The
production Electron and headless entrypoints therefore expose no resource-directory input, and
production composition constructs no injector and never starts its compatibility transports. No
handshake or socket is published for a separately injected helper to use. Private API status remains
safely unavailable while the AppleScript send path and read-only fallbacks remain available.

A future helper is a new security review, not a checksum update. Reintroduction requires pinned and
published source, reproducible ARM64 build inputs, an authenticated protocol version owned by both
sides, exact path and descriptor-bound byte verification, an approved signer and Team ID policy,
per-helper entitlement review, and a separate privileged process boundary so an Internet-facing
daemon does not load or inject the helper directly.

Historical upstream project: https://github.com/BlueBubblesApp/bluebubbles-helper
