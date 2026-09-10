# Gator Server

Gator Server is the macOS backend for the BlueBubbles app ecosystem. It reads your Mac's
iMessage database and exposes it to BlueBubbles clients (phone apps, browsers) over a local
HTTP + Socket.IO API — with push notifications, webhooks, scheduled messages, and contacts.
For off-LAN access it provides a Dynamic DNS (Cloudflare A-record) updater, zrok, and built-in
TLS — self-signed, an auto-renewing Let's Encrypt cert (Cloudflare dns-01), or your own cert
(or bring your own reverse proxy). It is a fork of, and wire-compatible with, BlueBubbles Server.

## Architecture

The repo is an npm workspace (`packages/*`). The original monolithic `Server()` god-object has
been strangled into a **headless daemon**; the Electron app is now a thin shell around it.

| Package                 | Role                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@bluebubbles/protocol` | **Frozen v1 wire contracts** shared by every client. Byte-stable — thousands of deployed clients depend on it, so treat it as an API contract, not editable code.                                                                                                                                                                                                                                                     |
| `@bluebubbles/bbd`      | The **headless daemon** — all backend logic. Reads the iMessage `chat.db`, uses the supported AppleScript and RCS write paths, runs the unified API (Fastify + Socket.IO), notifications (FCM / Web Push), the scheduler, webhooks, contacts, FaceTime/FindMy, Dynamic DNS + zrok for remote access, and a SQLite config store (Drizzle). Also serves the built UI as static files. Bundled to CommonJS with esbuild. |
| `@bluebubbles/server`   | The **Electron shell** (`src/main.ts` + `src/preload.ts`). It `utilityProcess.fork()`s the bbd daemon, opens a window pointed at the local server, and provides the menu-bar tray plus a few host-only IPC actions (open Finder/System Settings, relaunch, reset). Packaged with electron-builder.                                                                                                                    |
| `@bluebubbles/ui`       | The **renderer** — a React + Mantine SPA built with Vite. The supported runtime is the sandboxed Electron window; the shell injects a per-boot session credential only for reviewed same-origin requests. A plain browser does not receive that credential.                                                                                                                                                           |

Data flow:

```
Electron renderer  ⇄  authenticated HTTP / Socket.IO  ⇄  bbd daemon  ⇄  chat.db · AppleScript / RCS · FCM · DDNS / zrok
```

The daemon is a headless process boundary, but it is shipped only as a resource inside the supported
Electron application. The incomplete standalone Node SEA prototype has been retired: there is no
supported separate daemon executable, installer, LaunchAgent artifact, or release workflow.

## Recent additions

Parity/quality features restored from upstream BlueBubbles feature requests (details live in code —
config keys are documented on the Zod schema in `packages/bbd/src/config/configSchema.ts`, wire
fields on the frozen contracts in `packages/protocol/src/v1/entities.ts`):

| Feature                            | What it does                                                                                                                                                                                                                                                                                                      | Where                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Image dimensions** (#132)        | Image attachments now carry `height`/`width` (read from the file via `sips`, images-only, cached) so clients can size a bubble before downloading.                                                                                                                                                                | `AttachmentV1`, `data/imessage/attachmentDimensions.ts`                |
| **Send idempotency** (#190)        | Text, attachment, contact, new-chat, streamed-upload, and scheduled sends use durable request fingerprints. A confirmed result replays for a bounded time; an in-flight or uncertain outcome never expires automatically or redispatches. Clients must honor `error.retryable` instead of retrying every failure. | `messaging/IdempotencyCache.ts`, `messaging/SqliteIdempotencyStore.ts` |
| **File logging** (#86)             | A rolling file always preserves warnings/errors/fatal events in the folder opened by "Open Log Location"; `persistLogs` additionally includes lower-level entries that reach the buffer.                                                                                                                          | `core/fileLogSink.ts`, config `persistLogs`                            |
| **Live "Hide Dock Icon"** (#105)   | Toggling Hide Dock Icon now shows/hides the Dock immediately instead of only at the next launch.                                                                                                                                                                                                                  | `host-platform/shellSettings.ts`, shell `main.ts`                      |
| **Scheduled attachments** (#557)   | Schedule a message with a file attachment (or attachment-only). Bytes are stored server-side and sent when the message fires; only the file name rides the wire.                                                                                                                                                  | `scheduled/*`, `ScheduledMessageV1.attachmentName`                     |
| **Contact-card send** (2026-07-17) | `send-contact` (POST `/api/v1/message/contact`) takes structured contact fields, builds a vCard 3.0 server-side, and sends it through the normal attachment pipeline (iMessage or RCS). Feature-detected via `supports_send_contact`.                                                                             | `messaging/vcard.ts`, `actionOperations.ts`, `ContactCardV1`           |

**chat.db schema-gap features (2026-07-16)** — newer-macOS data the read path used to drop is now
on the wire (all additive; full plan + per-phase record in `SCHEMA_GAPS_PLAN.md`, implemented with
48 new bbd tests and an adversarial review): unsend visibility (`dateRetracted`), per-part **edit
history** (`messageSummaryInfo`, parsed from the binary plist), **Genmoji** identity + alt text on
attachments, per-chat **last-read** timestamps, corrected `item_type`/`group_action_type` constants
(SharePlay, background changed/removed), Apple **Send Later** rows suppressed from live events with
cursor-safety, and **deletion detection** — a new `message-deleted` event plus a
`supports_message_deleted` capability flag on server-info. The companion app handles ordinary
deletion tombstones, but its lossless full-repair path is not complete; see `FEATURE-08` in
`REMEDIATION_PLAN_2026-08-03.md` and the [repair snapshot protocol](docs/REPAIR_SNAPSHOT.md).

## Prerequisites

- **Node.js 24.19.0 and npm 11.19.0** (see `.nvmrc` and `packageManager`; the native addons —
  better-sqlite3, node-mac-contacts, node-mac-permissions — build cleanly on this pinned toolchain)
- **Apple Silicon Mac running macOS 15 or later** (Intel development/runtime is unsupported; the
  daemon reads the local Messages database and uses ARM64 macOS-only native modules)
- **Git** and **Git LFS** (`brew install git-lfs` on macOS)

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
```

### Push notifications setup

Push uses Firebase Cloud Messaging (FCM HTTP v1). There is no manual `google-services.json`
step — open **Settings → Notifications** in the app and run the in-app Firebase auto-setup,
which signs you in with Google (OAuth) and provisions the Firebase project and credentials for
you. Clients pick up the resulting config automatically.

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
4. **zrok** — a zrok share is also supported as an alternative ingress. Enroll the local zrok
   profile outside Gator first; the daemon then runs the bundled `zrok share` command and publishes
   the resulting public URL without placing an enrollment token in child-process arguments or environment.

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
exits without building or publishing. A separate manual GitHub workflow can build a Developer-ID-
signed, notarized, stapled candidate only from a protected stable tag after the exact commit passes
the complete CI graph. It attests a fixed artifact set and creates a draft release; the draft must
remain unpublished until the runbook's hosted-policy and clean-Mac acceptance gates are recorded.
Packaging configuration lives in `packages/server/scripts/electron-builder-config.js`; the bbd daemon
bundle and the native modules it needs at runtime are shipped via `extraResources`.

**Explicit versioning.** The artifact-producing `build` command never edits source manifests. Before
a release, run `npm run release:version -- X.Y.Z`; omitting `X.Y.Z`
deliberately advances the current patch version. The command keeps all six `package.json` files
and their `package-lock.json` entries in lockstep, then asks you to review, commit, and tag that
single version diff. Build artifacts from that clean, already-versioned commit so rerunning a build
cannot silently change its version. The lockstep and no-build-mutation rules are covered by the root
tests in `scripts/bump-version.test.mjs`.

### Updating and Gatekeeper

There is no in-app auto-updater and no currently supported public production artifact. Every local
package uses explicit ad-hoc signing and is never notarized. Only the protected tag workflow may use
Developer ID and Apple notarization credentials. A Gatekeeper refusal does not mean a build is safe
to deploy. Do not bypass Gatekeeper for a production install. Upgrade, rollback, state-backup, signature,
notarization, and Gatekeeper verification requirements are maintained in the
[operator and release runbook](docs/OPERATOR_RUNBOOK.md).

## Wire protocol

The client-facing request/response envelope and event formats live in **`packages/protocol`**
(`v1`). This contract is frozen for backwards compatibility, so changes there must be additive
and non-breaking.
