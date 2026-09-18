# @bluebubbles/bbd — the headless daemon

`bbd` is the headless BlueBubbles/Gator daemon. It holds **nearly all of the backend
logic**: the legacy monolithic `Server()` god-object was strangled into this package,
and the `@bluebubbles/server` Electron app is now a thin shell that
`utilityProcess.fork()`s `dist/daemon-entry.cjs`. `daemon-entry.ts` translates the
shell-provided environment into `startBbdBackend()` options. `backend.ts` is the
current, explicit composition root; it passes dependencies and an ordered service
list directly to the daemon lifecycle.

The exact runtime path is the Electron
[entrypoint](../server/src/main.ts) → [daemon entrypoint](src/daemon-entry.ts) →
[backend composition root](src/backend.ts). Operations are collected in the
[registry](src/api/registry.ts), then exposed by the
[Fastify adapter](src/api/fastifyAdapter.ts) and
[Socket.IO adapter](src/api/socketAdapter.ts). The dashboard currently calls those
HTTP operations through its [admin API client](../ui/src/lib/apiClient.ts).

## What's here

### The daemon (feature areas)

| Area                                                            | What it does                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/` + `api/operations/`                                      | The unified API: 23 operation modules on one `OperationRegistry`. Fastify mounts all descriptors; Socket.IO mounts the compatible subset and omits REST-only descriptors and `/api/v1/admin/*`. Manual binary/multipart routes, the local UI, and OAuth are mounted separately.                      |
| `data/imessage/`                                                | Read-only access to the Mac's `chat.db` — column-projected readers (messages, chats, handles, attachments, stats) plus the change-detection cursor/listener. A missing database degrades read operations to empty/zero results.                                                                      |
| `private-api/`                                                  | Fail-closed compatibility source for the versioned helper protocol. The package contains exactly one reviewed Messages-only helper dylib as an inert admitted artifact; production constructs no injector and starts no helper transport. FaceTime and historical helpers remain excluded. Supported writes use AppleScript or the RCS sidecar.                    |
| `serialize/`                                                    | Turns rows into the frozen v1 wire DTOs and fans a message out **once** to three sinks (Socket.IO / push registry / webhook) via `messageFanout.ts`; the push registry routes to FCM or Web Push.                                                                                                    |
| `notifications/`                                                | Push: hand-rolled **FCM HTTP v1** (RS256 JWT on `node:crypto`) and **Web Push** (VAPID), with dead-target pruning.                                                                                                                                                                                   |
| `networking/`                                                   | Remote access: Cloudflare **Dynamic DNS**, a **zrok** tunnel, and built-in **TLS** including auto-renewing Let's Encrypt via the Cloudflare dns-01 challenge (`networking/acme/`).                                                                                                                   |
| `scheduled/`                                                    | The server's own scheduled-message store + scheduler (recurring and editable). Plain scheduled text uses AppleScript. Upgrade handling preserves/removes existing attachment state, but creating/replacing or delivering scheduled attachments is unavailable because the admitted Messages helper remains inert and its runtime is disabled.                      |
| `rcs/`                                                          | The RCS bridge: supervises the Go sidecar, consumes its event stream, caches, and maps RCS ↔ v1/iMessage shapes.                                                                                                                                                                                     |
| `findmy/`                                                       | Find My friends/devices, including the cache-decryption pipeline (`findmy/decrypt/`).                                                                                                                                                                                                                |
| `webhooks/`, `backups/`, `contacts/`, `facetime/`, `messaging/` | Webhook delivery (with SSRF guard), theme/settings backup store, contacts + avatars, messaging/send-idempotency, and fail-closed historical FaceTime endpoints. FaceTime control is unavailable because no FaceTime helper is admitted and the Private API runtime remains disabled.                  |
| `message-backup/`                                               | Automatic message/attachment backup: dated `chat.db` snapshots (SQLite online-backup API), per-conversation JSON exports, and incremental attachment copies to a local folder or a self-mounted SMB share. See `docs/MESSAGE_BACKUP.md`. **Distinct from `backups/`** (client theme/settings blobs). |
| `data/config-db/`                                               | The SQLite config store (Drizzle + better-sqlite3), with cloud credentials vaulted into the macOS Keychain. If Keychain access is unavailable, existing plaintext state is preserved rather than destructively redacted, and the daemon reports the degraded vault.                                  |
| `recovery/`                                                     | Process-local stability leases for destructive app repair. See the [repair snapshot protocol](../../docs/REPAIR_SNAPSHOT.md).                                                                                                                                                                        |

Bundled to CommonJS with esbuild (`npm run build` → `dist/daemon-entry.cjs`, which the shell forks).

### Core foundation

Under all of that sits a dependency-free, unit-tested core — the primitives that broke the
legacy server's structural problems:

| Module                              | Replaces / fixes in the legacy server                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `core/bus.ts`                       | `emitMessage()` multiplexer + duplicated `startChatListeners` fan-out → one typed `EventBus`               |
| `core/logger.ts`                    | `Logger → Server` circular dependency → logging is an interface passed explicitly to its consumers         |
| `core/lifecycle.ts`                 | Linear `try/catch-and-continue` startup with no rollback → ordered start + rollback                        |
| `core/result.ts`                    | Swallowed exceptions / half-initialized state → explicit `Result<T,E>`                                     |
| `host-platform/capabilities.ts`     | 65+ scattered `isMin*` version checks → one capability registry                                            |
| `host-platform/electron-adapter.ts` | Process paths and shutdown behind `HostPlatform`; production uses the Electron-free `HeadlessHostPlatform` |

## The Electron boundary

`bbd` has no runtime Electron dependency. The Electron shell owns app/window state
and sends host-specific paths and settings to the child daemon. `eslint.config.mjs`
forbids importing `electron` except for a reserved adapter escape hatch, and
production uses `HeadlessHostPlatform` for process signals and default macOS paths.

## Composition and lifecycle

`backend.ts` orchestrates named `composeBackend*` parents whose feature composers
construct services, stores, and operation adapters from explicit dependencies. The
root retains the load-bearing ordered service list. `Daemon` owns its logger and
headless-host defaults; `Daemon` and `Supervisor` start that list and roll back
already-started services if a later start fails. Repeated shutdown requests share one
stop operation. Shutdown first stops accepting config-driven work, then walks the list
in reverse; event-drain barriers allow accepted fan-out work to settle before its HTTP,
socket, and persistence dependencies close.

Some features intentionally degrade without taking down the whole daemon. For
example, a missing `chat.db` disables the read watcher while other APIs stay up.
The unauthenticated `/api/v1/health` route is liveness only: a handled request returns
HTTP 200 with exactly `{ ok: true }`, without readiness or subsystem details. On the
primary listener, REST-only `GET /api/v1/admin/health` uses the Electron main process's
trusted local-admin authority to collect the configured services that expose health
reporters. Its diagnostic HTTP 200 response contains `ready`, aggregate `state`, and
per-service results even when the daemon is not ready; the shared server password is
not sufficient for this operation. There is no machine-oriented HTTP 503 readiness
endpoint, health-polling watchdog, or operational metrics endpoint, and stop-only
adapters are not represented as health reporters merely because they occupy a service
slot.

### Listener boundaries

| Listener           | Bind and surfaces                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary HTTP       | Loopback by default; an explicit LAN URL/`bindAll` choice may bind `0.0.0.0`. Serves REST, eligible Socket.IO operations, manual media/upload routes, health, the unauthenticated static admin UI, the loopback-guarded OAuth callback, and the local-admin-token-guarded OpenAPI document. |
| Built-in TLS       | Binds `0.0.0.0` only when enabled. Serves API, Socket.IO, manual media/upload routes, and health; never the UI or OAuth callback.                                                                                                                                                           |
| zrok tunnel target | Separate loopback listener proxied by zrok. Serves the same API-only surface as TLS; never the UI or OAuth callback.                                                                                                                                                                        |

Admin-path operation descriptors are REST-only. The socket adapter deliberately
skips `/api/v1/admin/*`; local-admin checks still apply independently at execution.

### Resource ownership

| Resource                                                                                         | Current owner                                                                                                                                                                               | Startup and teardown boundary                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App window, tray, native navigation policy, and daemon child process                             | Electron [entrypoint](../server/src/main.ts)                                                                                                                                                | Electron creates these after app readiness and terminates the child while quitting.                                                                                                              |
| Fatal process handlers and the top-level backend handle                                          | [daemon entrypoint](src/daemon-entry.ts) plus `HeadlessHostPlatform`                                                                                                                        | The entrypoint owns fatal-error reporting; the host is the single SIGTERM/SIGINT owner and invokes the daemon's idempotent stop operation before exiting.                                        |
| HTTP, TLS, tunnel, and Socket.IO listeners                                                       | Service wrappers in [backend composition](src/backend.ts)                                                                                                                                   | The [supervisor](src/core/lifecycle.ts) starts them in dependency order, rolls back partial startup, and stops them in reverse order.                                                            |
| Schedulers, backup jobs, upload sweeper, Find My refresh, DDNS, zrok, and RCS children/listeners | Their feature service, registered by [backend composition](src/backend.ts)                                                                                                                  | Each service owns its timer/process/socket and exposes `start()`/`stop()` to the supervisor. The historical Private API transport is not registered.                                             |
| Accepted domain-event work and configuration listeners                                           | [event bus](src/core/bus.ts) plus drain barriers in [backend composition](src/backend.ts)                                                                                                   | Config listeners quiesce before dependencies stop; accepted domain fan-out drains before HTTP/socket and persistence dependencies close.                                                         |
| Application `config.db` and its configuration, schedule, webhook, and backup stores              | [`composeApplicationConfig`](src/config/composeApplicationConfig.ts) and its `ApplicationDatabase`                                                                                          | One eagerly opened connection is borrowed by the stores. Its supervised service stops after every borrower, and the composer exposes immediate cleanup for failures before Supervisor ownership. |
| Read-only `chat.db`, writable `rcs.db`, and the two send-idempotency databases                   | [`composeChatDatabase`](src/data/imessage/composeChatDatabase.ts), [`composeRcsCache`](src/rcs/composeRcsCache.ts), and [`composeSendIdempotency`](src/messaging/composeSendIdempotency.ts) | Each feature owns its exact database handle or handle pair, supplies the supervised close at the dependency-safe slot, and exposes idempotent emergency cleanup for composition failure.         |

### Contract boundaries

The mobile-facing v1 DTOs and envelope bytes in
[`@bluebubbles/protocol`](../protocol/src/v1/index.ts) are compatibility-frozen.
The same package retains the versioned internal
[helper framing contract](../protocol/src/helper/index.ts) for admission checks and focused
compatibility coverage. The packaged Messages-only helper remains inert: production composition
does not receive its path, inject a dylib, or start that transport. FaceTime and historical helper
artifacts are not admitted.
New dashboard operations instead define evolving Zod input/output/error schemas next
to their handlers under [`api/operations/`](src/api/operations). The HTTP and socket
adapters validate those schemas at runtime. Dashboard routes additionally share their
browser-safe request and response contracts with the UI through `@bluebubbles/admin-contract`.

### Local API document

The dashboard's **API & Webhooks** page can download the current OpenAPI 3.0 JSON generated by
the running daemon. Registry operations come from their Zod request, response, error, auth, and
example contracts. Binary streams, multipart uploads, health JSON, and the OAuth callback are
listed separately as reviewed manual Fastify routes, so the document does not falsely describe
them as ordinary v1 JSON-envelope operations.

`GET /api/v1/openapi.json` is mounted only on the primary listener and requires the Electron
shell's per-boot `x-bbd-local-auth` token. The shared server password is insufficient, and the
route is absent from both public TLS and zrok tunnel listeners. The document advertises bearer
header authentication for compatible remote API calls. It does not advertise the reusable
server-password query aliases; its only query credential is the short-lived `downloadGrant` on the
five concealed read routes described below.

### Private API artifact admission and current behavior

The package contains exactly one reviewed Messages-only helper dylib for artifact admission, but it
is inert. Production passes no helper path, constructs no injector, and starts no
helper transport or socket. FaceTime helpers and every historical helper binary remain excluded.
Saved `enablePrivateApi` and `enableFtPrivateApi` values cannot start the admitted artifact and remain
readable only so an upgrade can clear them.
`GET /api/v1/server/info` therefore always reports `private_api: false`,
`supports_imessage_text_with_attachment: false`, `supports_send_contact: false`, and
`supports_icloud_account: false`. Enabling the reviewed artifact remains separately scoped
post-remediation product work; its presence in the package is not runtime authority and is not a
reason to weaken this fail-closed boundary.

The supported behavior matrix is:

| Boundary | Exact current behavior |
| --- | --- |
| Existing-chat iMessage text | `POST /api/v1/message/text` sends plain text through AppleScript. Subject, effect, reply, mention, attributed-body, or an explicit `method: "private-api"` requires the disabled helper runtime and fails closed; it is never silently downgraded. |
| Scheduled sends | `POST /api/v1/scheduled-message` creates plain AppleScript text schedules. `PUT /api/v1/scheduled-message/:id` can remove a legacy attachment pair and convert a compatible row to AppleScript, but cannot add or replace attachment/subject/effect/reply fidelity or select the Private API method. Other saved helper-dependent rows fail closed and may be deleted/re-created as plain text. |
| RCS sidecar | When live `rcs` is advertised, the server supports RCS text, one-recipient new chat, attachments/streamed media with optional text, contact cards, supported reactions, start-typing, and mark-read through `/api/v1/message/text`, `/api/v1/chat/new`, `/api/v1/message/attachment`, `/api/v1/message/attachment/upload`, `/api/v1/message/contact`, `/api/v1/message/react`, `/api/v1/chat/:guid/typing`, and `/api/v1/chat/:guid/read`. Combined media-plus-text additionally requires `supports_rcs_text_with_attachment`. RCS stop-typing, mark-unread, edit, unsend, group mutation, and remote deletion remain unsupported. |
| Local client state | The supported boundary keeps local read/unread state and local chat/message removal. These changes are not proof of a Messages-on-Mac mutation. Current-client remediation must prevent an iMessage helper call; supported RCS mark-read remains a separate remote action. |
| Helper-only iMessage messaging | New chat, attachment/upload/contact send, reactions, remote typing/read/unread, edit, unsend, remote chat/message deletion, and non-plain text fidelity are unavailable. The retained route shapes are `/api/v1/chat/new`, `/api/v1/message/attachment`, `/api/v1/message/attachment/upload`, `/api/v1/message/contact`, `/api/v1/message/react`, `/api/v1/chat/:guid/typing`, `/api/v1/chat/:guid/read`, `/api/v1/chat/:guid/unread`, `/api/v1/message/:guid/edit`, `/api/v1/message/:guid/unsend`, `DELETE /api/v1/chat/:guid`, and `DELETE /api/v1/message/:guid`; an iMessage target fails closed. |
| Helper-only iMessage group control | `PUT /api/v1/chat/:guid`, `POST /api/v1/chat/:guid/participant/:action`, `POST /api/v1/chat/:guid/leave`, and `POST`/`DELETE /api/v1/chat/:guid/icon` are retained compatibility shapes but cannot rename a group, add/remove a participant, leave, or set/remove a group photo. |
| Helper-only lookup/account | `GET /api/v1/handle/availability/imessage`, `GET /api/v1/icloud/account`, and `POST /api/v1/icloud/account/alias` cannot perform iMessage reachability, account lookup, or send-from-alias changes. |
| FaceTime | `POST /api/v1/facetime/:uuid/answer`, `/api/v1/facetime/:uuid/leave`, `/api/v1/facetime/link`, and `/api/v1/facetime/call` are retained compatibility shapes and fail closed. Incoming helper events are also absent. |

Clients must treat `private_api: false` as authoritative: do not show or call helper-only controls,
do not infer availability from a saved local preference, and do not retry by selecting an old server
or old client. The current supported client is Gator RN; the old Flutter app and old BlueBubbles
Server are outside this release's compatibility boundary.

Reusable `?password=`, `?guid=`, and `?token=` credentials are permanently rejected. Socket.IO also
rejects all query credentials, `auth.guid`, and attempts to reuse the shared password through
`auth.token`. Retired aliases produce at most one fixed, redacted warning per alias, even when a
supported higher-priority credential succeeds. `server-info.legacy_query_auth` is retained for wire
compatibility but is always false; its removal date is `2026-09-13`. Shared-password clients must use
`Authorization: Bearer` for HTTP and Socket.IO `auth.password`; a scoped device bearer uses the same
HTTP header and the dedicated Socket.IO `auth.token` field.

The shared password is a single authentication factor. Existing shorter persisted values remain
readable for upgrade compatibility, but every new config write must contain at least 15 Unicode
characters. The dashboard applies the same code-point rule and recommends a long generated password
or passphrase without character-class composition requirements.

### Attachment upload compatibility

`POST /api/v1/message/attachment` remains available for small legacy base64-in-JSON requests, but
the complete JSON body—including base64 expansion and envelope fields—shares the 1 MiB API limit.
Do not retry an oversized request at that endpoint. Upgrade the client and send supported attachment
transports as `multipart/form-data` to `POST /api/v1/message/attachment/upload`; text fields must
precede the file part. The legacy endpoint returns a stable 413 `payload_too_large` error naming this
migration path so external API consumers can distinguish an outdated upload method from a transient
server failure. The generated local OpenAPI document remains authoritative for the multipart fields,
authentication, size limits, and currently available transport capabilities.

The streamed upload accepts additive `text`, `selectedMessageGuid`, and `partIndex` fields. `text` is
nonempty and limited to 65,536 UTF-8 bytes. The legacy `subject` alias shares that byte limit because
RCS treats it as media text. A reply GUID is nonempty and limited to 1,024 UTF-8 bytes; its part is a
canonical decimal integer from 0 through 10,000 and defaults to 0 when omitted. RCS supports media
plus `text` but not reply metadata. The retained iMessage request schema accepts reply metadata, but
the runtime cannot dispatch any iMessage attachment because the admitted helper remains inert and
its runtime is disabled. Clients must require both the matching service capability
(`rcs` or `private_api`) and `supports_rcs_text_with_attachment` or
`supports_imessage_text_with_attachment`; a lone combined-send flag is never transport authority.

Current iMessage reads also advertise `supports_message_part_topology`. `messagePartTopology`
preserves actual Apple part ids, surviving part order, and attachment GUID ownership. An owner may
refer to a retracted original part that is absent from `currentParts`. Consumers may classify a
partial retraction only when `complete` is true; lean hydration, malformed/oversized metadata, or an
attachment mismatch in either direction emits `complete: false`. The contract allows at most 128
original/current parts, 256 ownership rows, and 1,024 UTF-8 bytes per GUID. Retraction projection
removes stale aggregate text, subject, rich-link metadata, retracted attachment DTOs, and retracted
revision bodies. An incomplete projection clears every content-bearing field rather than guessing.

### Scoped device credentials

`server-info.supports_scoped_device_credentials` advertises the server foundation for locally
approved, per-device credentials. The local dashboard's **Devices → Paired Client Credentials**
section can issue one. The bearer is displayed once; SQLite stores only a domain-separated SHA-256
verifier of 32 random bytes. Copy the bearer directly into a client version that supports this
capability. Current clients that have not adopted the capability must continue using the shared
password during the migration.

If issuance cannot be confirmed, refresh the credential list before retrying. The database commit
may have succeeded even though the one-time response was lost; revoke any unexpected never-used
record because its bearer cannot be recovered.

A normal credential receives an explicit closed set of non-admin scopes: server metadata, message
read/write, its own push registration, personal-data reads, client backup state, and error-report
upload. Operations without an explicit device scope fail closed. In particular, a paired client
cannot change server configuration, manage webhooks, read dashboard logs, issue another credential,
list other push devices, or register/remove a push row under another device ID.

The shared short-lived download-link mint endpoint covers both message media and contact avatars,
so a deliberately reduced credential must carry both `messages:read` and `personal-data:read` to
mint any such link. Direct authenticated routes still enforce their narrower resource scope.

Use `Authorization: Bearer <device credential>` for HTTP and
`auth: { token: "<device credential>" }` for Socket.IO. Revoking the credential in the dashboard
invalidates later HTTP/socket operations, disconnects every matching live socket, removes its push
row when possible, and suppresses that row during fanout even if physical cleanup was interrupted.
Socket event producers select explicit per-scope rooms, while dashboard-only compatibility
broadcasts do not enter device rooms. A managed push row likewise receives only event classes
authorized by its active credential. Push rows with no credential record retain the shared-password
compatibility behavior.
The dashboard shows approximate last use (written at most once per minute) and the newest 1,024
credential records, with active records first; it can never retrieve an issued bearer again. Older
revoked records can fall outside that view, but their database tombstones remain authoritative so a
restored stale push row cannot silently revive. A download grant minted immediately before
revocation remains usable only for its existing maximum 120-second lifetime.

The **API & Webhooks** table also shows approximate webhook last use. That time means a matched
delivery attempt settled and is written at most once per minute; it is not proof that the endpoint
received or accepted the event. Deleting a webhook stops new matching admissions, while an attempt
already admitted before deletion may finish.

### Per-device FCM payload encryption

`server-info.supports_fcm_device_encryption` advertises the versioned registration extension. A
key-aware FCM client generates 32 random bytes locally, keeps that key in its platform-secure
storage, and registers its canonical unpadded base64url form with:

```json
{
    "name": "Example phone",
    "provider": "fcm",
    "token": "firebase-registration-token",
    "pushEncryption": {
        "type": "AEAD_GCM_V2_DEVICE",
        "key": "<43-character canonical base64url key>"
    }
}
```

Registration is complete only when the response repeats
`pushEncryptionType: "AEAD_GCM_V2_DEVICE"`. The server encrypts its persisted key copy with the
existing Keychain-backed data-key vault and never exposes it through the device-list API. Repeating
registration with a new key rotates it; omitting the extension preserves an enrolled key. Devices
without a supported key receive only the event type and an empty JSON object, never a plaintext or
password-derived message preview.

For `AEAD_GCM_V2_DEVICE`, the FCM `data` value is standard base64 of
`0x02 || iv(12) || tag(16) || ciphertext`. AES-256-GCM uses the registered 32-byte key directly,
and the plaintext FCM event type is authenticated as additional data so it cannot be changed without
invalidating the frame.

Authenticated clients can use HTTP Bearer auth or the appropriate Socket.IO credential field to mint a scoped URL
with `POST /api/v1/download-grants`. The returned URL is relative, bound to one concealed resource,
and valid for at most 120 seconds. It may be replayed for `GET`, `HEAD`, and byte-range reads until
expiry so media players can probe and resume, but a daemon restart or server-password rotation
invalidates it early. Treat the `downloadGrant` query value as a temporary secret: never log, share,
or paste the URL into support material, and redact `downloadGrant` from reverse-proxy logs.

### Attachment download compatibility

An attachment may render inline only when its declared MIME type is in the current passive-media
allowlist **and** its leading bytes match the recognized file signature for that type:

- Images: `image/avif`, `image/bmp`, `image/gif`, `image/heic`, `image/heif`, `image/jpeg`,
  `image/png`, `image/tiff`, and `image/webp`.
- Audio: `audio/aac`, `audio/flac`, `audio/mp4`, `audio/mpeg`, `audio/ogg`, `audio/wav`,
  `audio/webm`, `audio/x-m4a`, and `audio/x-wav`.
- Video: `video/3gpp`, `video/mp4`, `video/quicktime`, and `video/webm`.

A missing, unknown, active, or signature-mismatched type is returned as
`application/octet-stream` with `Content-Disposition: attachment`. The response also uses
`nosniff`, a sandboxed `default-src 'none'` content-security policy, private no-store caching, and
no referrer. Clients must therefore handle a forced download even when sender or database metadata
claims an inline type; they must not infer safety from a filename or MIME string alone. The
authoritative implementation and signature rules are in
[`attachmentContentPolicy.ts`](src/api/attachmentContentPolicy.ts).

## Logging note

The core depends on the `Logger` _interface_, not on any concrete logger. In production the
daemon registers a **console logger** (`createConsoleLogger`) whose sink feeds an in-memory
`LogBuffer`; `LogBuffer.onPush` emits authenticated `new-log` updates. A rotating file sink always
persists warnings/errors/fatal lines and includes lower levels when `persistLogs` is enabled.
Keeping the logger interface independent from those sinks breaks the former Logger/Server cycle and
lets tests capture output. `logger.ts` also recursively redacts secret-keyed structured values before
they reach a sink.

## Develop

```bash
npm run typecheck   # tsc --noEmit
npm run test        # node:test via tsx (test/**/*.test.ts)
npm run lint        # eslint (incl. the Electron-boundary rule)
```
