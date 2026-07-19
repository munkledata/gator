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

| Package | Role |
| --- | --- |
| `@bluebubbles/protocol` | **Frozen v1 wire contracts** shared by every client. Byte-stable — thousands of deployed clients depend on it, so treat it as an API contract, not editable code. |
| `@bluebubbles/bbd` | The **headless daemon** — all backend logic. Reads the iMessage `chat.db`, drives the private-API write path, runs the unified API (Fastify + Socket.IO), notifications (FCM / Web Push), the scheduler, webhooks, contacts, FaceTime/FindMy, Dynamic DNS + zrok for remote access, and a SQLite config store (Drizzle). Also serves the built UI as static files. Bundled to CommonJS with esbuild. |
| `@bluebubbles/server` | The **Electron shell** (`src/main.ts` + `src/preload.ts`). It `utilityProcess.fork()`s the bbd daemon, opens a window pointed at the local server, and provides the menu-bar tray plus a few host-only IPC actions (open Finder/System Settings, relaunch, reset). Packaged with electron-builder. |
| `@bluebubbles/ui` | The **renderer** — a React + Mantine SPA built with Vite. It runs "as a browser pointed at localhost": it talks to the daemon over HTTP/Socket exactly as a phone would. |

Data flow:

```
UI (renderer)  ⇄  HTTP / Socket.IO  ⇄  bbd daemon  ⇄  chat.db · private API · FCM · DDNS / zrok
```

The Electron shell only hosts the window and the daemon process — so the eventual fully-headless
build is just "stop forking the daemon, start it as a LaunchAgent."

## Recent additions

Parity/quality features restored from upstream BlueBubbles feature requests (details live in code —
config keys are documented on the Zod schema in `packages/bbd/src/config/configSchema.ts`, wire
fields on the frozen contracts in `packages/protocol/src/v1/entities.ts`):

| Feature | What it does | Where |
| --- | --- | --- |
| **Image dimensions** (#132) | Image attachments now carry `height`/`width` (read from the file via `sips`, images-only, cached) so clients can size a bubble before downloading. | `AttachmentV1`, `data/imessage/attachmentDimensions.ts` |
| **Send idempotency** (#190) | A retried `send-message`/`send-attachment` carrying the same `tempGuid` replays the first ack instead of sending twice — safe client auto-retry. | `messaging/IdempotencyCache.ts` |
| **File logging** (#86) | New `persistLogs` toggle writes a rolling on-disk log to the folder the dashboard's "Open Log Location" button opens (in-memory ring buffer otherwise). | `core/fileLogSink.ts`, config `persistLogs` |
| **Live "Hide Dock Icon"** (#105) | Toggling Hide Dock Icon now shows/hides the Dock immediately instead of only at the next launch. | `host-platform/shellSettings.ts`, shell `main.ts` |
| **Scheduled attachments** (#557) | Schedule a message with a file attachment (or attachment-only). Bytes are stored server-side and sent when the message fires; only the file name rides the wire. | `scheduled/*`, `ScheduledMessageV1.attachmentName` |
| **Contact-card send** (2026-07-17) | `send-contact` (POST `/api/v1/message/contact`) takes structured contact fields, builds a vCard 3.0 server-side, and sends it through the normal attachment pipeline (iMessage or RCS). Feature-detected via `supports_send_contact`. | `messaging/vcard.ts`, `actionOperations.ts`, `ContactCardV1` |

**chat.db schema-gap features (2026-07-16)** — newer-macOS data the read path used to drop is now
on the wire (all additive; full plan + per-phase record in `SCHEMA_GAPS_PLAN.md`, implemented with
48 new bbd tests and an adversarial review): unsend visibility (`dateRetracted`), per-part **edit
history** (`messageSummaryInfo`, parsed from the binary plist), **Genmoji** identity + alt text on
attachments, per-chat **last-read** timestamps, corrected `item_type`/`group_action_type` constants
(SharePlay, background changed/removed), Apple **Send Later** rows suppressed from live events with
cursor-safety, and **deletion detection** — a new `message-deleted` event plus a
`supports_message_deleted` capability flag on server-info. The companion app work is complete in
`bluebubbles-rn` (see its `docs/APP_SERVER_PARITY.md`).

## Prerequisites

- **Node.js 24+** (see `.nvmrc`; the native addons — better-sqlite3, node-mac-contacts,
  node-mac-permissions — build cleanly on Node 24 LTS)
- **macOS** (the daemon reads the local Messages database and uses macOS-only native modules)
- **Git**

> Use **npm**, not Yarn — Yarn can hit native-build errors on this project.

## Development

```bash
git clone git@github.com:munkledata/gator.git
cd gator
nvm use                                # Node 24 (optional, if you use nvm)

npm install                            # installs all workspaces; a postinstall rebuilds the
                                       # native addons against Electron's ABI

# One-time: build the two things the Electron shell expects to exist —
npm run build-ui                       # build the UI and copy it where the daemon serves it
npm run build -w @bluebubbles/bbd      # bundle the daemon the shell forks (dist/daemon-entry.cjs)

npm run start                          # runs the Vite UI dev server (http://localhost:3000) AND
                                       # the Electron shell together (concurrently); the shell forks
                                       # the daemon and opens a window against the locally served UI
```

To launch only the Electron shell (no Vite dev server), or only the UI dev server on its own (e.g.
for hot-reload against an already-running daemon — it talks to the daemon over HTTP/Socket):

```bash
npm run start -w @bluebubbles/server   # just the Electron shell (forks the daemon)
npm run start -w @bluebubbles/ui       # just the Vite dev server on http://localhost:3000
```

### Testing

`bbd` holds the daemon's test suite (the bulk of the backend logic), but `ui` and `protocol`
have their own suites too:

```bash
npm run typecheck -w @bluebubbles/bbd
npm test -w @bluebubbles/bbd           # tsx --test over packages/bbd/test
npm test -w @bluebubbles/ui            # Vitest (jsdom + Testing Library), 70% coverage floor
npm test -w @bluebubbles/protocol      # tsx --test over the frozen v1 wire contract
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
2. **Built-in TLS (HTTPS)** — enable TLS and the daemon serves HTTPS directly on its TLS port
   (the loopback plain-HTTP listener stays local-only). Three cert modes:
   - **`self-signed`** (default) — generated on demand; clients must trust it manually.
   - **`letsencrypt`** — a real, auto-renewing Let's Encrypt certificate obtained via the
     **Cloudflare dns-01 challenge**, reusing the same Cloudflare API token + zone as Dynamic
     DNS. Works behind NAT with no inbound port 80; renews ahead of expiry and hot-reloads the
     listener with no restart. Set your custom domain + an ACME account email and issue from
     the remote-access settings.
   - **`custom`** — point `tlsCertPath` / `tlsKeyPath` at your own cert/key.
3. **Bring your own reverse proxy** — alternatively terminate HTTPS yourself (Caddy, nginx,
   Traefik) and forward to the daemon's loopback HTTP listener.
4. **zrok** — a zrok share is also supported as an alternative ingress (the daemon runs the
   bundled `zrok` binary and publishes the resulting public URL).

On the same LAN, clients can simply connect to the Mac's LAN address.

## Building a release

```bash
npm run build      # builds the UI (Vite) → copies it into the shell, then builds and
                   # packages the Electron app via electron-builder
```

The packaged artifacts land in `./dist` (e.g. `Gator-<version>-arm64.dmg`). `npm run release`
additionally publishes to GitHub. Packaging configuration lives in
`packages/server/scripts/electron-builder-config.js`; the bbd daemon bundle and the native
modules it needs at runtime are shipped via `extraResources`. The default build is **arm64**
(`minimumSystemVersion` 26.0); an Intel build exists as a separate path via `npm run build-x64`
(`packages/server/scripts/build-x64.sh`).

**Automatic version bump.** Every DMG-producing build (`build`, `release`, `build-x64`) first
runs `scripts/bump-version.mjs`, which increments the patch version so each DMG gets a unique
version and filename. It keeps **all five** workspace `package.json` versions **in lockstep** —
root, `packages/server`, `packages/ui`, `packages/bbd`, and `packages/protocol` (electron-builder
reads the version from the server package; the others are kept identical so nothing drifts).
This means a build leaves all five `package.json` files modified — commit them with your change.
The bump logic (including the lockstep guarantee and a guard that all five stay in the set) is
covered by `npm test` at the repo root (`scripts/bump-version.test.mjs`). The synced set is the
`VERSION_FILES` list in `scripts/bump-version.mjs` — add or remove a package there to change it.

### Updating / Gatekeeper

Builds are **ad-hoc signed and not notarized**, so on first launch macOS Gatekeeper may refuse
to open the app ("damaged" / "unidentified developer"). To run it, either right-click the app and
choose **Open**, or clear the quarantine attribute:

```bash
xattr -dr com.apple.quarantine /Applications/Gator.app
```

There is no in-app auto-updater; download new releases from the GitHub releases page.

## Wire protocol

The client-facing request/response envelope and event formats live in **`packages/protocol`**
(`v1`). This contract is frozen for backwards compatibility, so changes there must be additive
and non-breaking.
