# Gator Server

Gator Server is the macOS backend for the current Gator client. It reads your Mac's iMessage
database and exposes it over a local HTTP + Socket.IO API—with push notifications, webhooks,
scheduled messages, and contacts.
For off-LAN access it provides a Dynamic DNS (Cloudflare A-record) updater, zrok, and built-in
TLS — self-signed, an auto-renewing Let's Encrypt cert (Cloudflare dns-01), or your own cert
(or bring your own reverse proxy). It began as a BlueBubbles Server fork and retains selected frozen
v1 wire shapes, but old BlueBubbles servers and clients are not a supported compatibility target.

## Architecture

The repo is an npm workspace (`packages/*`). The original monolithic `Server()` god-object has
been strangled into a **headless daemon**; the Electron app is now a thin shell around it.

| Package                 | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@bluebubbles/protocol` | **Frozen v1 wire contracts** retained at the current server/client boundary. Treat these byte-stable shapes as API contracts, not editable implementation details; retaining a shape does not promise old-client feature compatibility.                                                                                                                                                                                                                                                |
| `@bluebubbles/bbd`      | The **headless daemon** — all backend logic. Reads the iMessage `chat.db`, uses AppleScript, RCS, and narrowly gated Messages-helper paths, runs the unified API (Fastify + Socket.IO), notifications (FCM / Web Push), the scheduler, webhooks, contacts, Find My, Dynamic DNS + zrok for remote access, and a SQLite config store (Drizzle). FaceTime routes remain fail-closed compatibility endpoints. Also serves the built UI as static files. Bundled to CommonJS with esbuild. |
| `@bluebubbles/server`   | The **Electron shell** (`src/main.ts` + `src/preload.ts`). It `utilityProcess.fork()`s the bbd daemon, opens a window pointed at the local server, and provides the menu-bar tray plus a few host-only IPC actions (open Finder/System Settings, relaunch, reset). Packaged with electron-builder.                                                                                                                                                                                     |
| `@bluebubbles/ui`       | The **renderer** — a React + Mantine SPA built with Vite. The supported runtime is the sandboxed Electron window; the shell injects a per-boot session credential only for reviewed same-origin requests. A plain browser does not receive that credential.                                                                                                                                                                                                                            |

Data flow:

```
Electron renderer  ⇄  authenticated HTTP / Socket.IO  ⇄  bbd daemon  ⇄  chat.db · AppleScript / RCS · FCM · DDNS / zrok
```

The daemon is a headless process boundary, but it is shipped only as a resource inside the supported
Electron application. The incomplete standalone Node SEA prototype has been retired: there is no
supported separate daemon executable, installer, LaunchAgent artifact, or release workflow.

One reviewed Messages helper is admitted for independently gated iMessage availability, read-only
account status, vetted send-from-alias changes, one-to-one plain new chats, existing-chat JPEG/PNG/PDF
and M4A uploads, optional attachment captions, classic part-zero reactions, exact-part-zero
plain-text replies, one-time bounded scheduled attachments, generated contact cards, typing, and
read/unread state. The current artifact also carries separately gated recent edit/unsend,
allowlisted one-to-one effects, bounded formatted text and group mentions, exact-chat whole-message
Mac-history deletion, and exact-group rename, photo, participant, and leave commands. The dated
local Mac/Samsung Play checks passed Edit, effects, formatted server sync, whole-message deletion,
and immediate location delivery; Unsend and the deferred group checks remain open. The new reviewed
Unsend helper repair is packaged, installed, and authenticated locally; its fresh-device check
remains pending. Each operation
requires its matching live capability; PDF and captions require
additional format-specific flags. The accepted local slices and their remaining peer-visible or
release gates are recorded in [POST-01](docs/archive/POST_REMEDIATION_PLAN_2026-09-18.md). The reply slice passed
local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25 with one send
and no retry. The formatted-message and whole-message-delete commands are on for the exact
admitted helper, but still fail closed unless that helper authenticates at runtime. Untargeted
existing-chat plain iMessage text still uses AppleScript. Supported RCS
actions use the reviewed sidecar only when server information advertises live `rcs`,
`supports_rcs_epoch_qualified_ids: true`, and a valid non-null `rcs_provider_epoch`. Current public
RCS chat, message, and media identifiers carry that epoch, and every provider-id sidecar effect
carries exactly one matching `X-Gator-Provider-Epoch`. Legacy, malformed, or stale public
identifiers—and missing, malformed, duplicate, or stale epoch headers—fail closed before provider
effects. Broad `private_api` and `supports_imessage_text_with_attachment` remain false. Other
attachment types, arbitrary attributed-message shapes, whole-chat or individual-part deletion,
FaceTime, and unlisted helper-dependent features remain unavailable.

## Recent implementation notes

Recent parity, quality, and retirement work is summarized below. A retained route or data model is not
proof that every transport can perform the action; the live capability flags and narrow helper
gates above remain authoritative. Config keys are documented on the Zod schema in
`packages/bbd/src/config/configSchema.ts`, and wire fields in `packages/protocol/src/v1/entities.ts`.

| Feature                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Where                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Image dimensions** (#132)             | Image attachments now carry `height`/`width` (read from the file via `sips`, images-only, cached) so clients can size a bubble before downloading.                                                                                                                                                                                                                                                                                                                        | `AttachmentV1`, `data/imessage/attachmentDimensions.ts`                |
| **Send idempotency** (#190)             | Supported text, attachment, contact, new-chat, streamed-upload, and scheduled dispatches use durable request fingerprints. A confirmed result replays for a bounded time; an in-flight or uncertain outcome never expires automatically or redispatches. This does not make a retired transport available; clients must honor `error.retryable`.                                                                                                                          | `messaging/IdempotencyCache.ts`, `messaging/SqliteIdempotencyStore.ts` |
| **File logging** (#86)                  | A rolling file always preserves warnings/errors/fatal events in the folder opened by "Open Log Location"; `persistLogs` additionally includes lower-level entries that reach the buffer.                                                                                                                                                                                                                                                                                  | `core/fileLogSink.ts`, config `persistLogs`                            |
| **Live "Hide Dock Icon"** (#105)        | Toggling Hide Dock Icon now shows/hides the Dock immediately instead of only at the next launch.                                                                                                                                                                                                                                                                                                                                                                          | `host-platform/shellSettings.ts`, shell `main.ts`                      |
| **Narrow scheduled attachments** (#557) | Plain scheduled text uses AppleScript. A separate live gate admits one-time JPEG/PNG/PDF schedules up to 512 KiB for existing one-to-one iMessage chats, optionally with a same-message caption. Legacy helper fidelity, scheduled file edits, and repeating file schedules remain unavailable.                                                                                                                                                                           | `scheduled/*`, `ScheduledMessageV1.attachmentName`                     |
| **Contact-card send**                   | `send-contact` (POST `/api/v1/message/contact`) takes structured fields and builds vCard 3.0 server-side. RCS keeps its media path. A separate live `supports_send_contact` gate admits one generated card up to 64 KiB only for a proven existing one-to-one iMessage chat. One card passed local packaged-Mac and physical-Samsung development-client delivery/render/open acceptance on 2026-09-25; this is not Play-installed release proof.                          | `messaging/vcard.ts`, `IMessageContactSender.ts`, `sendOperations.ts`  |
| **Narrow iMessage replies**             | While `supports_imessage_replies` is live, `POST /api/v1/message/text` may send one nonblank plain-text reply of at most 64 KiB to exact part zero of a stored message in a proven one-to-one iMessage chat. It sends once and never automatically or manually replays an uncertain handoff. One live reply passed local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25 with no retry; the phone showed the quoted original and Delivered. | `IMessageReplySender.ts`, `sendOperations.ts`                          |

**chat.db schema-gap features (2026-07-16)** — newer-macOS data the read path used to drop is now
on the wire (all additive; full plan + per-phase record in
[`docs/archive/SCHEMA_GAPS_PLAN.md`](docs/archive/SCHEMA_GAPS_PLAN.md), implemented with
48 new bbd tests and an adversarial review): unsend visibility (`dateRetracted`), per-part **edit
history** (`messageSummaryInfo`, parsed from the binary plist), **Genmoji** identity + alt text on
attachments, per-chat **last-read** timestamps, corrected `item_type`/`group_action_type` constants
(SharePlay, background changed/removed), Apple **Send Later** rows suppressed from live events with
cursor-safety, and **deletion detection** — a new `message-deleted` event plus a
`supports_message_deleted` capability flag on server-info. The companion app handles ordinary
deletion tombstones and durable missed-deletion repair. Its live-verified boundary and explicitly
deferred recovery/hard-delete cases are recorded under `FEATURE-08` in
`REMEDIATION_PLAN_2026-08-03.md` and the [repair snapshot protocol](docs/REPAIR_SNAPSHOT.md).

## Prerequisites

- **Node.js 24.19.0 and npm 11.19.0** (see `.nvmrc` and `packageManager`; the native addons —
  better-sqlite3, node-mac-contacts, node-mac-permissions — build cleanly on this pinned toolchain)
- **Apple Silicon Mac running macOS 15 or later** (Intel development/runtime is unsupported; the
  daemon reads the local Messages database and uses ARM64 macOS-only native modules)
- **Git** and **Git LFS** (`brew install git-lfs` on macOS)
- **Go 1.26.10 or newer** and **Python 3**: `npm test` also runs the RCS sidecar's Go tests
  (`packages/rcs-sidecar/go.mod` sets the Go version) and one Python test file

> Use **npm**, not Yarn — Yarn can hit native-build errors on this project.

## Development

```bash
git lfs install --skip-repo             # one-time: register LFS filters without replacing repo hooks
git clone git@github.com:munkledata/gator.git
cd gator
git lfs pull                            # download the retained native payloads
nvm use                                # Node 24.19.0 (optional, if you use nvm)
corepack enable npm                    # make `npm` follow packageManager
corepack install                       # install the pinned npm 11.19.0

npm ci --ignore-scripts                # install the exact locked workspaces
npm run hooks:install                  # explicitly activate this repo's checked-in Git hooks
npm rebuild better-sqlite3 --ignore-scripts=false  # build the Node ABI used by daemon tests
node node_modules/electron/install.js  # download Electron's own app, checked against the locked
                                       # checksums (npm ci never does)

# One-time: build the two things the Electron shell expects to exist —
npm run build-ui                       # build the UI and copy it where the daemon serves it
npm run build-bbd                      # bundle the daemon the shell forks (dist/daemon-entry.cjs)

npm run start                          # launch the Electron shell; it rebuilds its native modules,
                                       # forks the daemon, and opens the authenticated bundled UI
```

This repository owns its Git hooks through Husky. Because install-time scripts are disabled,
`npm run hooks:install` explicitly activates the checked-in checkout, merge, commit, and push
bridges under `.husky`; they call the installed `git-lfs` hooks and fail clearly if Git LFS is
unavailable, without letting Git LFS replace the repo hooks.

The root start command is the supported integrated development path. After a UI change, rerun
`npm run build-ui` and restart Electron. The standalone Vite command is useful only for isolated UI
work with mocks or fixtures; a plain browser cannot authenticate to the live daemon:

```bash
npm run start -w @bluebubbles/ui       # isolated Vite UI on http://localhost:3000
```

### Testing

`bbd` holds the daemon's test suite (the bulk of the backend logic), but `ui` and `protocol`
have their own suites too:

```bash
npm test                              # all root, protocol, daemon, UI, Go, and Python tests
npm run check                         # tests plus every typecheck, lint, build, and UI size budget
npm run typecheck -w @bluebubbles/bbd
npm test -w @bluebubbles/bbd           # tsx --test over packages/bbd/test
npm test -w @bluebubbles/ui            # Vitest (jsdom + Testing Library), 70% coverage floor
npm test -w @bluebubbles/protocol      # tsx --test over the frozen v1 wire contract
npm run package:smoke                  # assemble/verify an unpacked app with ad-hoc signing; never publish
npm run package:local-signed           # like package:smoke, but signed with the project owner's Apple Development certificate (GATOR_SIGN_ID=<SHA-1>; the Team ID is pinned); never publish
```

### Push notifications setup

Push uses Firebase Cloud Messaging (FCM HTTP v1). A phone accepts a push only when Gator sends it
with a service account from the same Firebase project the phone app was built with (that app's
`google-services.json`). The supported setup:

1. In the Firebase console, open the phone app's project.
2. Open **Project settings → Service accounts → Generate new private key**.
3. In Gator, open **Notifications** and upload the downloaded JSON file.

**Set up automatically with Google** creates a Google project named "Gator", or reuses one with that
name. It helps only if the phone app is built from that project, because pushes from any other
project are rejected (FCM answers `403 SENDER_ID_MISMATCH`). It also replaces a service account
that is already saved.

### Reaching your server remotely

To reach the server from outside your LAN:

1. **Dynamic DNS** — the daemon includes a Cloudflare A-record updater that keeps a hostname
   pointed at your current public IP. Configure it under the remote-access settings.
2. **Built-in TLS (HTTPS)** — enable TLS and the daemon serves HTTPS directly on its TLS port.
   The separate primary plain-HTTP listener remains loopback by default, but an explicit LAN
   connection mode can bind it to all interfaces independently. Three cert modes:
    - **`self-signed`** (default) — generated on demand; clients must trust it manually.
    - **`letsencrypt`** — a real, auto-renewing Let's Encrypt certificate obtained via the
      **Cloudflare dns-01 challenge**, reusing the same Cloudflare API token + zone as Dynamic
      DNS. Works behind NAT with no inbound port 80; renews ahead of expiry and hot-reloads the
      listener with no restart. Set your custom domain + an ACME account email and issue from
      the remote-access settings.
    - **`custom`** — point `tlsCertPath` / `tlsKeyPath` at your own cert/key.
3. **Bring your own reverse proxy** — alternatively terminate HTTPS yourself (Caddy, nginx,
   Traefik) and forward to the daemon's primary HTTP listener (normally loopback unless LAN mode is selected).
4. **zrok (open public URLs only)** — Gator can start a non-reserved public share from a zrok v2
   profile enrolled outside Gator. It does not enroll profiles or manage reserved/static URLs. The
   assigned URL may change whenever the share stops or Gator restarts; update each client's server
   address when it changes. Legacy reserved or ambiguous state is disabled locally during upgrade
   while the remote reservation is left untouched; follow the
   [operator runbook](docs/OPERATOR_RUNBOOK.md#migrate-legacy-zrok-state-or-remove-zrok) before cleanup
   or re-enabling zrok.

On the same LAN, clients can simply connect to the Mac's LAN address.

## Building a local package

Local production publishing is blocked. The commands below create local development and
verification artifacts only; they do not produce a supported production release. Follow the
[operator and release runbook](docs/OPERATOR_RUNBOOK.md) for the current safety boundaries and
release gates.

```bash
npm run release:version -- 2.0.16  # prepare a deliberate version change first
# review and commit the version diff, then tag that commit
npm run build      # builds the UI (Vite) → copies it into the shell, then builds and
                   # packages the Electron app via electron-builder
```

The packaged artifacts land in `./dist` (e.g. `Gator-<version>-arm64.dmg`). Gator supports Apple
Silicon Macs only: every supported package is ARM64 and requires macOS 15 or later. `npm run release`
exits without building or publishing. The GitHub workflows that once built a notarized candidate were
retired on 2026-11-06: GitHub Actions is disabled for this repository and stays so, and the retired
design lives only in git history. Production runs local signed builds, deployed by
[docs/PROD_OPS.md](docs/PROD_OPS.md) section 0 after the local gate (`npm run check`, the browser
suite, and `npm run check:security`).
Packaging configuration lives in `packages/server/scripts/electron-builder-config.js`; the bbd daemon
bundle and the native modules it needs at runtime are shipped via `extraResources`.

**Explicit versioning.** The artifact-producing `build` command never edits source manifests. Before
a release, run `npm run release:version -- X.Y.Z`; omitting `X.Y.Z`
deliberately advances the current patch version. The command keeps all six `package.json` files
and their `package-lock.json` entries in lockstep, then asks you to review, commit, and tag that
single version diff. Build artifacts from that clean, already-versioned commit so rerunning a build
cannot silently change its version. The lockstep and no-build-mutation rules are covered by the root
tests in `scripts/bump-version.test.mjs`.

### Threat model

The production Mac is a single-user machine that the owner alone logs into. Programs running under
that same macOS account are inside the trust boundary: the Keychain vault key is readable by any
same-user process by design, so the code does not try to defend one same-user process from another.
The boundaries that matter are the network (the shared password, scoped device credentials, and the
per-boot local-admin token that only loopback callers can present), the Electron renderer (the
bridge policy in `packages/server/src/rendererBridgePolicy.ts`), and file ownership and modes.
Accepted residual: link previews for messages from saved contacts are fetched automatically, so the
link's server learns the Mac's public address and roughly when the message was viewed.

### Updating and Gatekeeper

There is no in-app auto-updater and no currently supported public production artifact. Production
release work remains paused under the [owner's local release plan](RELEASE_PLAN_2026-09-12.md).
The chosen production path is a locally built, signed and notarized candidate with a separate manual
upload. The supported local production wrapper and exact-candidate acceptance are still pending.
Local packaging is never notarized: `npm run package:smoke` uses ad-hoc signing, and
`npm run package:local-signed` signs with the project owner's Apple Development certificate (the
build pins its Team ID) so that macOS privacy grants survive reinstalls. There is no hosted release
workflow any more.

A Gatekeeper refusal does not mean a build is safe to deploy. Do not bypass Gatekeeper for a
production install. Current capability limits, backup/restore, signatures and upgrade/rollback
requirements are maintained in the [operator runbook](docs/OPERATOR_RUNBOOK.md). Review repairs are
tracked in the [feature-preservation follow-ups](docs/archive/REMEDIATION_FEATURE_PRESERVATION_FOLLOWUPS.md); dated acceptance records apply only to their
recorded server, helper and client bytes.

## Wire protocol

The client-facing request/response envelope and event formats live in **`packages/protocol`**
(`v1`). This contract remains frozen at the current Gator server/client boundary, so changes must be
additive and non-breaking unless a deliberately versioned replacement is introduced. That wire
stability does not make old BlueBubbles clients or servers supported products.
