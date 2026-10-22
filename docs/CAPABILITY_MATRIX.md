# Gator capability matrix

This document explains how to read Gator's capability matrix. It is not a second list of feature
truth values. The browser-safe ordered catalog in
[`packages/admin-contract/src/capabilities.ts`](../packages/admin-contract/src/capabilities.ts) is
the canonical source for identifiers, labels, maturity, transports, listener scope, supported
architectures, and packaged/headless modes.

The daemon combines that catalog with current process and build facts in
[`packages/bbd/src/api/capabilityMatrix.ts`](../packages/bbd/src/api/capabilityMatrix.ts). Authenticated
clients read the strict result from `GET /api/v1/server/capabilities`. The dashboard displays that
exact response on the Home page and uses it to gate capability-owned controls.

## Stable identifiers

The version-1 identifiers are:

```text
messaging.imessage.read
messaging.imessage.private_api
messaging.rcs
contacts.read
findmy.read
findmy.key_import
notifications.delivery
scheduling.messages
webhooks.delivery
backup.messages
remote_access.lan
remote_access.tls
remote_access.zrok
system.auto_start
system.keep_awake
deployment.headless
release.x64
release.auto_update
```

These strings are stable protocol identifiers, not display text. Consult the shared catalog—not a
copied documentation table—for each identifier's current maturity and scope.

## Maturity and live validation

`status` describes product maturity:

- `implemented`: the production source path exists, but no claim of real-host validation is implied.
- `experimental`: the production path exists but still has known platform, packaging, or evidence risk.
- `live_verified`: dated real-host evidence exists for the advertised scope.
- `unsupported`: the product intentionally does not provide the capability.
- `deferred`: work is intentionally postponed behind a named prerequisite.

`liveValidation` is derived from `status`, so it cannot drift independently:

- `live_verified` becomes `verified`;
- `implemented` and `experimental` become `pending`; and
- `unsupported` and `deferred` become `not_applicable`.

Do not promote a catalog entry to `live_verified` based only on unit tests, builds, mocks, or source
review. It requires dated evidence from the relevant real Mac and deployment/listener scope.

## Current runtime availability

Maturity is not the same as availability. Every response also reports the daemon's current:

- platform and process architecture;
- deployment mode (`packaged`, `electron_development`, or `headless`);
- primary listener exposure (`loopback` or `all_interfaces`); and
- presence of the local desktop-admin authority.

The daemon then sets each entry to `available` or `unavailable`. An unavailable entry carries one
stable reason: unsupported platform or architecture, wrong deployment mode, missing local-admin
authority, missing runtime dependency, intentional lack of support, or deferral.

Runtime dependencies are read from their owners. Examples include the live chat-database read path,
attached RCS sidecar, owner-validated Zrok binary, and desktop app executable. The legacy
all-purpose Private API entry (`messaging.imessage.private_api`) is statically `unsupported`: the
opaque historical helpers are retired, and an unavailable runtime dependency cannot promote it.
Auto Start is packaged-only: a development Electron executable cannot be saved as a working
next-login Gator command.

The dashboard must not replace those facts with browser platform detection or hard-coded guesses.

The legacy Private API entry does not describe the reviewed Messages helper. On an Apple Silicon Mac
with macOS 26 or later and System Integrity Protection fully disabled, Gator checks that one helper
against the app's native-binary manifest each time it starts, then injects it into Messages
automatically. There is no setting to turn this off. The helper's narrow commands are listed in
`HELPER_ACTIONS_BY_ROLE` in
[`packages/bbd/src/private-api/PrivateApiTransport.ts`](../packages/bbd/src/private-api/PrivateApiTransport.ts),
are available while the verified helper is connected, and are reported by `GET /api/v1/server/info`,
not by this matrix.

The matrix is shared presentation and admission metadata, not a replacement for a subsystem's richer
live status. RCS, Private API, and Zrok controls continue to use their owner-specific status/result
contracts as the final authority after admission. Version 1 directly gates LAN activation, Find My
key import, Zrok activation, and enabling or reapplying Auto Start; each privileged action also
requires the local desktop bridge. Cleanup remains available when safe: an operator can switch away
from Zrok or choose and apply **Do Not Auto Start** even when the corresponding enable action is
unavailable.

The dashboard refreshes the snapshot after authoritative configuration changes and also offers
**Refresh matrix** for runtime-only changes. The displayed timestamp makes the snapshot boundary
explicit; subsystem status panels may be newer and remain authoritative for their own controls.

## Transport and listener vocabulary

Transport values describe the implementation boundary:

- `rest`: authenticated HTTP operation;
- `socket`: authenticated Socket.IO event or operation;
- `electron_bridge`: the closed preload/main-process admin bridge; and
- `daemon_process`: a supervised helper, sidecar, or daemon-owned background process.

Listener values describe where the network surface is mounted:

- `local_primary`: the primary listener, including local desktop-admin authority where required; and
- `public_api`: the restricted API/socket/media surface used by TLS or remote-access listeners.

An empty transport or listener list is intentional for an unsupported or deferred capability.

## Auto-update guardrail

`release.auto_update` remains explicitly deferred until
[`REL-02` in the Release Plan](../RELEASE_PLAN_2026-09-12.md)
proves a safe, signed, reproducible release path. Do not add an updater control or change that status
merely because a packaging library exposes updater APIs.

## Changing the matrix

Change the shared catalog first. Then update daemon fact derivation and any capability-owned UI gate
in the same review. A schema-version change is required if identifiers are added, removed, reordered,
or their wire meaning changes. Documentation should continue pointing to the catalog instead of
copying mutable maturity or availability values.
