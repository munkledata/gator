# @bluebubbles/bbd — the headless daemon

`bbd` is the headless BlueBubbles/Gator daemon. It holds **nearly all of the backend
logic**: the legacy monolithic `Server()` god-object was strangled into this package,
and the `@bluebubbles/server` Electron app is now just a thin shell that
`utilityProcess.fork()`s it. `compose.ts` exports `composeCore()`, which wires the
container the daemon boots from (`bootstrap/daemon.ts` → `backend.ts`).

## What's here

### The daemon (feature areas)

| Area | What it does |
|---|---|
| `api/` + `api/operations/` | The unified API: Fastify HTTP + Socket.IO, with ~13 operation modules (read, action, admin, contacts, findmy, facetime, backup, scheduled, webhook, handle, rcs, core) on one `OperationRegistry` mounted on **both** REST and socket. Also serves the built UI as static files (`staticUi.ts`) and the Firebase OAuth callback. |
| `data/imessage/` | Read-only access to the Mac's `chat.db` — column-projected, degrade-never-throw readers (messages, chats, handles, attachments, stats) + the change-detection cursor/listener. |
| `private-api/` | The **write path** — drives the bundled BlueBubblesHelper dylib over a chmod-0600 Unix socket; validates helper event frames before relay. |
| `serialize/` | Turns rows into the frozen v1 wire DTOs and fans a message out **once** to three sinks (Socket.IO / FCM / webhook) via `messageFanout.ts`. |
| `notifications/` | Push: hand-rolled **FCM HTTP v1** (RS256 JWT on `node:crypto`) and **Web Push** (VAPID), with dead-target pruning. |
| `networking/` | Remote access: Cloudflare **Dynamic DNS**, a **zrok** tunnel, and built-in **TLS** including auto-renewing Let's Encrypt via the Cloudflare dns-01 challenge (`networking/acme/`). |
| `scheduled/` | The server's own scheduled-message store + scheduler (recurring, edit, attachments). |
| `rcs/` | The RCS bridge: supervises the Go sidecar, consumes its event stream, caches, and maps RCS ↔ v1/iMessage shapes. |
| `findmy/` | Find My friends/devices, including the cache-decryption pipeline (`findmy/decrypt/`). |
| `webhooks/`, `backups/`, `contacts/`, `facetime/`, `messaging/` | Webhook delivery (with SSRF guard), theme/settings backup store, contacts + avatars, FaceTime, and send-idempotency. |
| `message-backup/` | Automatic message/attachment backup: dated `chat.db` snapshots (SQLite online-backup API), per-conversation JSON exports, and incremental attachment copies to a local folder or a self-mounted SMB share. See `docs/MESSAGE_BACKUP.md`. **Distinct from `backups/`** (client theme/settings blobs). |
| `data/config-db/` | The SQLite config store (Drizzle + better-sqlite3), with cloud credentials vaulted into the macOS Keychain. |

Bundled to CommonJS with esbuild (`npm run build` → `dist/daemon-entry.cjs`, which the shell forks).

### Core foundation

Under all of that sits a dependency-free, unit-tested core — the primitives that broke the
legacy server's structural problems:

| Module | Replaces / fixes in the legacy server |
|---|---|
| `core/container.ts` | The global `Server()` god-object (74 files, ~25 nullable fields) → typed DI |
| `core/bus.ts` | `emitMessage()` multiplexer + duplicated `startChatListeners` fan-out → one typed `EventBus` |
| `core/logger.ts` | `Logger → Server` circular dependency → logging is an injectable interface |
| `core/disposables.ts` | Leaked timers (e.g. the never-cleared 150s `msgCheckInterval`) → tracked teardown |
| `core/lifecycle.ts` | Linear `try/catch-and-continue` startup with no rollback → ordered start + rollback |
| `core/result.ts` | Swallowed exceptions / half-initialized state → explicit `Result<T,E>` |
| `host-platform/capabilities.ts` | 65+ scattered `isMin*` version checks → one capability registry |
| `host-platform/electron-adapter.ts` | `import { app } from "electron"` everywhere → the single sanctioned Electron boundary (lint-enforced) |

## The Electron boundary

`eslint.config.mjs` forbids importing `electron` anywhere except
`src/host-platform/electron-adapter.ts`. That one rule is what keeps the eventual
"de-Electron → launchd LaunchAgent" step a packaging change instead of a rewrite —
the headless implementation (`HeadlessHostPlatform`) already works today.

## Logging note

The core depends on the `Logger` *interface*, not on any concrete logger. In production the
daemon registers a **console logger** (`createConsoleLogger`) whose sink tees every line into an
in-memory ring buffer (`LogBuffer`, surfaced to the app's log stream) and, when `persistLogs` is
on, into a rotating on-disk file (`createFileLogSink`). Keeping the core logger-agnostic is
deliberate: it makes logging a seam the UI/alerts subscribe to (via the bus) rather than something
logging reaches back into. `logger.ts` also runs a recursive redactor so secret-ish keys never
reach a sink.

## Develop

```bash
npm run typecheck   # tsc --noEmit
npm run test        # node:test via tsx (test/**/*.test.ts)
npm run lint        # eslint (incl. the Electron-boundary rule)
```
