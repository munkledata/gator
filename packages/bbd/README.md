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

| Area                                                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api/` + `api/operations/`                                      | The unified API: the operation modules register on one `OperationRegistry`. Fastify mounts all descriptors; Socket.IO mounts the compatible subset and omits REST-only descriptors and `/api/v1/admin/*`. Manual binary/multipart routes, the local UI, and OAuth are mounted separately.                                                                                                                                                                                                                                    |
| `data/imessage/`                                                | Read-only access to the Mac's `chat.db` — column-projected readers (messages, chats, handles, attachments, stats) plus the change-detection cursor/listener. A missing database degrades read operations to empty/zero results.                                                                                                                                                                                                                                                                                    |
| `private-api/`                                                  | One manifest-verified Messages helper serves narrow, separately gated commands. `HELPER_ACTIONS_BY_ROLE` in [`PrivateApiTransport.ts`](src/private-api/PrivateApiTransport.ts) lists every command Gator may send it; the transport refuses any other. Its raw transport is not shared: FaceTime, historical helpers, broad helper mutations, and helper events other than typing indicators remain disconnected. Untargeted plain text on `POST /api/v1/message/text` uses AppleScript; RCS uses its sidecar.     |
| `serialize/`                                                    | Turns rows into the frozen v1 wire DTOs and fans a message out **once** to three sinks (Socket.IO / push registry / webhook) via `messageFanout.ts`; the push registry routes to FCM or Web Push.                                                                                                                                                                                                                                                                                                                  |
| `notifications/`                                                | Push: hand-rolled **FCM HTTP v1** (RS256 JWT on `node:crypto`) and **Web Push** (VAPID), with dead-target pruning.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `networking/`                                                   | Remote access: Cloudflare **Dynamic DNS**, a **zrok** tunnel, and built-in **TLS** including auto-renewing Let's Encrypt via the Cloudflare dns-01 challenge (`networking/acme/`).                                                                                                                                                                                                                                                                                                                                 |
| `scheduled/`                                                    | The server's own scheduled-message store + scheduler. Plain scheduled text uses AppleScript. A separate live gate admits one-time JPEG/PNG/PDF attachments of at most 512 KiB to existing one-to-one iMessage chats, optionally with a same-message caption. Scheduled file edits/repeats and legacy helper fidelity remain unavailable.                                                                                                                                                                           |
| `rcs/`                                                          | The RCS bridge supervises the Go sidecar, consumes epoch-stamped events, binds its cache to exact phone-plus-pairing authority, emits epoch-qualified v1 chat/message/media identifiers, and rejects stale reads or effects when pairing authority changes.                                                                                                                                                                                                                                                        |
| `findmy/`                                                       | Find My friends/devices, including the cache-decryption pipeline (`findmy/decrypt/`).                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `webhooks/`, `backups/`, `contacts/`, `facetime/`, `messaging/` | Webhook delivery (with SSRF guard), theme/settings backup store, contacts + avatars, messaging/send-idempotency, and fail-closed historical FaceTime endpoints. FaceTime control is unavailable because no FaceTime helper is admitted and broad Private API mutations remain disabled.                                                                                                                                                                                                                            |
| `message-backup/`                                               | Automatic message/attachment backup: dated `chat.db` snapshots (SQLite online-backup API), per-conversation JSON exports, and incremental attachment copies to a local folder or a self-mounted SMB share. See `docs/MESSAGE_BACKUP.md`. **Distinct from `backups/`** (client theme/settings blobs).                                                                                                                                                                                                               |
| `data/config-db/`                                               | The SQLite config store (Drizzle + better-sqlite3), with cloud credentials vaulted into the macOS Keychain. If Keychain access is unavailable, existing plaintext state is preserved rather than destructively redacted, and the daemon reports the degraded vault.                                                                                                                                                                                                                                                |
| `recovery/`                                                     | Process-local stability leases for destructive app repair. See the [repair snapshot protocol](../../docs/REPAIR_SNAPSHOT.md).                                                                                                                                                                                                                                                                                                                                                                                      |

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

| Resource                                                                                              | Current owner                                                                                                                                                                               | Startup and teardown boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App window, tray, native navigation policy, and daemon child process                                  | Electron [entrypoint](../server/src/main.ts)                                                                                                                                                | Electron creates these after app readiness and terminates the child while quitting.                                                                                                                                                                                                                                                                                                                                                                                                             |
| Fatal process handlers and the top-level backend handle                                               | [daemon entrypoint](src/daemon-entry.ts) plus `HeadlessHostPlatform`                                                                                                                        | The entrypoint owns fatal-error reporting; the host is the single SIGTERM/SIGINT owner and invokes the daemon's idempotent stop operation before exiting.                                                                                                                                                                                                                                                                                                                                       |
| HTTP, TLS, tunnel, and Socket.IO listeners                                                            | Service wrappers in [backend composition](src/backend.ts)                                                                                                                                   | The [supervisor](src/core/lifecycle.ts) starts them in dependency order, rolls back partial startup, and stops them in reverse order.                                                                                                                                                                                                                                                                                                                                                           |
| Schedulers, backup jobs, upload sweeper, Find My refresh, DDNS, zrok, RCS, and narrow Messages helper | Their feature service, registered by [backend composition](src/backend.ts)                                                                                                                  | Each service owns its timer/process/socket and exposes `start()`/`stop()` to the supervisor. The helper socket admits only the commands listed in `HELPER_ACTIONS_BY_ROLE` in [`PrivateApiTransport.ts`](src/private-api/PrivateApiTransport.ts); every other mutation transport stays disconnected.                                                                                                                                                                                            |
| Accepted domain-event work and configuration listeners                                                | [event bus](src/core/bus.ts) plus drain barriers in [backend composition](src/backend.ts)                                                                                                   | Config listeners quiesce before dependencies stop; accepted domain fan-out drains before HTTP/socket and persistence dependencies close.                                                                                                                                                                                                                                                                                                                                                        |
| Application `config.db` and its configuration, schedule, webhook, and backup stores                   | [`composeApplicationConfig`](src/config/composeApplicationConfig.ts) and its `ApplicationDatabase`                                                                                          | One eagerly opened connection is borrowed by the stores. Its supervised service stops after every borrower, and the composer exposes immediate cleanup for failures before Supervisor ownership.                                                                                                                                                                                                                                                                                                |
| Read-only `chat.db`, writable `rcs.db`, and the two send-idempotency databases                        | [`composeChatDatabase`](src/data/imessage/composeChatDatabase.ts), [`composeRcsCache`](src/rcs/composeRcsCache.ts), and [`composeSendIdempotency`](src/messaging/composeSendIdempotency.ts) | Each feature owns its exact database handle or handle pair, supplies the supervised close at the dependency-safe slot, and exposes idempotent emergency cleanup for composition failure.                                                                                                                                                                                                                                                                                                        |

### Contract boundaries

The mobile-facing v1 DTOs and envelope bytes in
[`@bluebubbles/protocol`](../protocol/src/v1/index.ts) are frozen at the current Gator
server/client boundary; retaining them does not promise old-client product compatibility.
The same package retains the versioned internal
[helper framing contract](../protocol/src/helper/index.ts) for admission checks and focused
compatibility coverage. Production may start only the reviewed Messages helper after Electron and
daemon identity gates pass. Its narrow consumers are separately gated and may send only the commands
listed in `HELPER_ACTIONS_BY_ROLE` in [`PrivateApiTransport.ts`](src/private-api/PrivateApiTransport.ts);
generic mutation consumers never receive its live transport. The exact-part-zero plain-text reply
consumer passed local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25
with one send and no retry.
FaceTime and historical helper artifacts are not admitted.
New dashboard operations instead define evolving Zod input/output/error schemas next
to their handlers under [`api/operations/`](src/api/operations). The HTTP and socket
adapters validate those schemas at runtime. Dashboard routes additionally share their
browser-safe request and response contracts with the UI through `@bluebubbles/admin-contract`.

Negotiated message-state synchronization adds durable delete/restore ordering, authenticated
continuations, and Apple-only snapshot repair without changing the legacy delete-only contract.
The [synchronization contract](../../docs/SYNCHRONIZATION.md) covers epoch changes, retention,
the independent rollback witness, and client recovery. This path reports unavailable source proof
as an error instead of treating an empty degraded reader as a complete snapshot.

### Local API document

The packaged desktop dashboard's **API & Webhooks** page can download the current OpenAPI 3.0 JSON
generated by the running daemon. Registry operations come from their Zod request, response, error, auth, and
example contracts. Binary streams, multipart uploads, health JSON, and the OAuth callback are
listed separately as reviewed manual Fastify routes, so the document does not falsely describe
them as ordinary v1 JSON-envelope operations.

`GET /api/v1/openapi.json` is mounted only on the primary listener and requires the Electron
shell's per-boot `x-bbd-local-auth` token. The shared server password is insufficient, and the
route is absent from both public TLS and zrok tunnel listeners. The document advertises bearer
header authentication for compatible remote API calls. It does not advertise the reusable
server-password query aliases; its only query credential is the short-lived `downloadGrant` on the
five concealed read routes described below.

Integrations that previously called the removed generic admin dispatcher must use the
[complete command migration and compatibility table](../../docs/ADMIN_COMMAND_MIGRATION.md). The
table records all 65 implemented command strings, the dashboard's eight historical false-success
strings, current typed replacements, local-only authorization changes, explicit retirements, and
the separately owned follow-up decisions. A 404 from `/api/v1/admin/command` is final and must not
trigger a compatibility fallback.

### Private API artifact admission and current behavior

The package contains exactly one reviewed Messages-only helper dylib. On Apple Silicon macOS 26 or
later with SIP fully disabled, Electron may pass its manifest-verified path and digest to the daemon,
which starts one role-bound socket and injector for the helper's narrow, separately gated commands.
`HELPER_ACTIONS_BY_ROLE` in [`PrivateApiTransport.ts`](src/private-api/PrivateApiTransport.ts) is the
complete list of commands Gator may send to a helper; the transport refuses any other command before
writing it to the socket.
FaceTime helpers and every historical helper binary remain excluded. Saved `enablePrivateApi` and
`enableFtPrivateApi` values do not control these narrow gates and cannot enable other mutations.
`GET /api/v1/server/info` always reports `private_api: false`,
`supports_imessage_text_with_attachment: false`, and `supports_icloud_account: false`. Its separate
`supports_imessage_availability`,
`supports_imessage_account_status`, `supports_imessage_alias_change`,
`supports_imessage_new_chat`, `supports_imessage_attachment_upload`,
`supports_imessage_reactions`, `supports_imessage_replies`, `supports_imessage_scheduled_attachment`,
`supports_imessage_read_state`, `supports_imessage_typing`, `supports_imessage_voice_upload`, and
`supports_send_contact`, plus the separate edit, unsend, effect, mention, formatted-message,
remote-delete, and group-control flags require the verified artifact and a live authenticated
helper; there is no per-command switch. The flags for commands that carry a file (attachments,
voice, scheduled attachments, contact cards, and location) also require Gator's exact attachment
staging folder. `supports_imessage_pdf_attachment_upload` and
`supports_imessage_attachment_caption_upload` are true only while
`supports_imessage_attachment_upload` is. The caption flag permits one plain-text caption with the file in
the same message; it does not enable the broad `supports_imessage_text_with_attachment` mode. Broad
helper transport, unlisted event streams, and broad mutation selectors remain unavailable.

The supported behavior matrix is:

| Boundary                              | Exact current behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing-chat iMessage text           | `POST /api/v1/message/text` sends untargeted plain text through AppleScript. Only while `supports_imessage_replies` is live, the same route may instead send one nonblank plain-text reply of at most 65,536 UTF-8 bytes to exact part zero of a stored message in a proven existing one-to-one iMessage chat. That reply is dispatched once, requires a fresh helper acknowledgement, and an uncertain result is never replayed automatically or manually. Subject, other target/part shapes, groups, or an explicit `method: "private-api"` fail closed on this route; effects, mentions, and formatted text use their own narrow endpoints and gates. One live reply passed local packaged-Mac and physical-Samsung development-client acceptance on 2026-09-25 with one send and no retry; the phone showed the quoted original and Delivered. |
| Scheduled sends                       | `POST /api/v1/scheduled-message` creates plain AppleScript text schedules or, only under `supports_imessage_scheduled_attachment`, one-time `narrow-attachment` schedules for one JPEG/PNG/PDF of at most 512 KiB to an existing one-to-one iMessage, optionally with a same-message caption. A captioned PNG passed local Mac/Samsung send acceptance on 2026-09-20. Scheduled attachment edits/repeats and legacy helper fidelity remain unavailable. `PUT` may still remove a legacy attachment pair and convert a compatible row to plain text.                                                                                                                                                                                                                                                                        |
| RCS sidecar                           | When live `rcs`, `supports_rcs_epoch_qualified_ids: true`, and a valid non-null `rcs_provider_epoch` are advertised together, the server supports RCS text, one-recipient new chat, attachments/streamed media with optional text, contact cards, supported reactions, start-typing, and mark-read through the listed routes. Current RCS reads and effects use epoch-qualified chat, message, and media identifiers; every sidecar provider-id effect carries exactly one matching `X-Gator-Provider-Epoch`. Legacy, malformed, or stale identifiers fail before cache lookup, sidecar work, or iMessage fallback. Combined media-plus-text additionally requires `supports_rcs_text_with_attachment`. RCS stop-typing, mark-unread, edit, unsend, group mutation, and remote deletion remain unsupported.                |
| Local client state                    | The supported boundary keeps local read/unread state and local chat/message removal. These changes are not proof of a Messages-on-Mac mutation. The current client must not turn a local-only action into an unsupported helper call; supported RCS mark-read remains a separate remote action.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Narrow iMessage new chat              | `POST /api/v1/chat/new` may create one-to-one plain iMessage chats only when `supports_imessage_new_chat` is live. Group and rich-text new-chat requests remain unavailable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Narrow iMessage attachment upload     | `POST /api/v1/message/attachment/upload` may send one JPEG/PNG image or PDF of at most 10 MiB to an existing one-to-one iMessage chat only when `supports_imessage_attachment_upload` is live. PDF additionally requires `supports_imessage_pdf_attachment_upload`. One nonblank plain-text caption of at most 65,536 UTF-8 bytes may accompany the file only when `supports_imessage_attachment_caption_upload` is live. One captioned PDF was verified delivered from the Samsung development client on 2026-09-20; this is not Play-installed release proof. The legacy JSON route, other file types, and attachment-reply metadata remain unavailable for iMessage. Scheduled files, plain-text replies, and contact cards use their smaller separate routes.                                                          |
| Narrow iMessage contact card          | `POST /api/v1/message/contact` may generate one vCard 3.0 of at most 64 KiB for a proven existing one-to-one iMessage chat only while `supports_send_contact` is live. It requires durable retry ownership, retains a confirmed acknowledgement for 90 days, and never automatically or manually replays an uncertain handoff. Captions, effects, replies, arbitrary vCard fields, groups, and SMS targets fail closed. One card passed local packaged-Mac and physical-Samsung development-client delivery/render/open acceptance on 2026-09-25; this is not Play-installed release proof.                                                                                                                                                                                                                                |
| Narrow iMessage reactions             | `POST /api/v1/message/react` may add or remove one of six classic tapbacks on an exact part-zero message in an existing one-to-one iMessage only when `supports_imessage_reactions` is live. One Like/add-and-remove passed local Mac/Samsung acceptance on 2026-09-20. Emoji, groups, and ambiguous multipart targets fail closed. When `supports_imessage_reaction_temp_guid` is advertised, an iMessage tapback may carry an optional `tempGuid` retry key in the send idempotency ledger: a repeat replays the first answer, a different body under the same key is `409 idempotency_key_reused`, a maybe-sent outcome stays `500 idempotency_outcome_unknown` and is never re-sent, and a `tempGuid` on an RCS chat is `400 idempotency_key_invalid`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Narrow iMessage typing and read state | `POST`/`DELETE /api/v1/chat/:guid/typing` and `POST /api/v1/chat/:guid/read` or `/unread` require their separate live flags and an exact existing one-to-one iMessage chat. Local Mac/Samsung read/unread state acceptance passed; typing start/stop passed local dispatch acceptance, while peer-visible outgoing and incoming-Samsung display remain unproved.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Other helper-only iMessage messaging  | Exact-part-zero recent edit/unsend, allowlisted one-to-one effects, bounded style-43 group mentions, and `POST /api/v1/message/formatted` are available only under their separate live capability flags. Formatted messages permit only bounded, non-overlapping bold, italic, underline, and strikethrough ranges in an exact existing one-to-one iMessage chat. `POST /api/v1/message/:guid/remote-delete` is a separately gated, whole-message-only path for an exact existing one-to-one or group iMessage chat; it is distinct from Unsend, accepts no part index, and never retries automatically. Both are on for the exact admitted helper, while runtime advertisement still requires that helper to authenticate. Whole-chat or individual-part remote deletion, subjects, arbitrary attributed bodies, and richer reply shapes remain unavailable. |

A live `rcs` bit alone is not RCS identity authority. Current clients must also require
`supports_rcs_epoch_qualified_ids` and a valid non-null `rcs_provider_epoch`, and must revalidate the
captured epoch before publishing a delayed result.
| Helper-only iMessage group control | Exact style-43 iMessage group rename, JPEG/PNG photo set/removal, exact-roster participant add/removal, and one-shot leave use dedicated routes only while their matching live capability is advertised. The retired broad group-mutation gateway remains unavailable. |
| Read-only iMessage availability | Authenticated `POST /api/v1/handle/availability/imessage` accepts one bounded E.164 phone number or email address in its JSON body only when `supports_imessage_availability` is live. It cannot select another helper action. |
| Narrow iMessage account controls | Authenticated `GET /api/v1/imessage/account/status` provides bounded read-only account status only when `supports_imessage_account_status` is live. `POST /api/v1/imessage/account/alias` requires `messages:write`, `supports_imessage_alias_change`, current vetted-list membership, one fixed dispatch, and a fresh active-alias readback. The legacy `GET /api/v1/icloud/account` and `POST /api/v1/icloud/account/alias` routes remain retired. |
| FaceTime | Plain-link, one-target call-start, exact-call answer, and exact-call leave source paths use fixed commands on a separate authenticated narrow transport. Their independent production gates remain false until an exact helper artifact is reviewed and packaged; current answer/leave dispatches can report only outcome-unknown. Incoming helper events remain absent. |

Clients must treat `private_api: false` as authoritative for broad helper mutations, while checking
each narrow capability flag for its exact availability, new-chat, attachment-upload, reaction, reply,
scheduled-attachment, account-status, alias-change, typing/read-state, voice-upload, contact-card,
edit/unsend, effect/mention, formatted-message, remote-delete, or exact-group operation;
PDF additionally requires its PDF flag. Do not infer any capability from a saved local preference or
retry through an old server/client. The current
supported client is Gator RN;
the old Flutter app and old BlueBubbles Server are outside this release's compatibility boundary.

### Remote restart compatibility

Remote restart is permanently retired. Current Gator RN is the only supported client; the old
Flutter app, old BlueBubbles Server, and older clients that exposed restart controls are outside the
supported boundary. Gator provides no network replacement for restarting Messages, Private API or
services, or the server process. In particular, do not restore or call:

- `restart-imessage`, `soft-restart`, or `hard-restart` through
  `POST /api/v1/admin/command`;
- the legacy typed `/mac/imessage/restart`, `/server/restart/soft`, or
  `/server/restart/hard` routes; or
- the Firebase/Firestore `nextRestart` compatibility mechanism.

The removed HTTP routes return 404. Treat that result as permanent and non-retryable: do not fall
back to the generic dispatcher, an old server, URL-query password authentication, or a Firebase
write. A write accepted by an old Firebase project is not a Gator restart acknowledgement because
current Gator has no matching listener.

Remove those calls, controls, background actions, and retry paths from integrations. For an
operator-initiated restart, open the Electron desktop application on the server Mac and use its
local **Debug & Logs → Manage** actions, such as **Restart Services** or **Full Restart**; **Restart
via Terminal** is also available under the local debug actions. These controls cross the closed
Electron shell bridge and require local confirmation. They are not remote APIs and must not be
re-created through a browser, mobile client, proxy exception, or reusable credential.

Release notes that include this compatibility change should state:

> Remote restart from clients is removed. Restart iMessage, Restart Private API/Services, Restart
> Server, the legacy typed restart routes, and Firebase `nextRestart` are unsupported. Use the Gator
> desktop application on the server Mac. Requests to removed restart routes return a permanent 404
> and should not be retried.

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
the narrow iMessage path rejects reply, subject, and audio fields. It accepts only one JPEG/PNG image
or PDF of at most 10 MiB for an existing one-to-one chat when `supports_imessage_attachment_upload`
is live; PDF additionally requires `supports_imessage_pdf_attachment_upload`. One nonblank `text`
caption of at most 65,536 UTF-8 bytes travels with that file in a single iMessage only when
`supports_imessage_attachment_caption_upload` is live. Other file types and the legacy JSON iMessage
route remain unavailable. RCS media-plus-text requires live `rcs`,
`supports_rcs_text_with_attachment`, and a current epoch-qualified chat/media owner. A combined-send
flag alone is never transport or provider-epoch authority. The broad
`supports_imessage_text_with_attachment` flag remains false.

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

Webhook administration is intentionally limited to that packaged desktop dashboard on the server
Mac. Shared-password clients, scoped device credentials, and remote browsers cannot list, create,
update, or delete webhooks. Signing secrets are write-only: responses expose only whether a secret is
configured. New or changed destinations must be public HTTPS URLs without credentials; localhost,
`.local`, private/LAN/link-local addresses, mixed public/private DNS answers, mismatched connected
peers, and redirects fail closed. There is no LAN opt-in. Legacy unsafe rows remain visible for
repair or deletion but are not dispatched. The dashboard labels rows that visibly fail the
registration-time URL guard; DNS and connected-peer checks remain authoritative at send time. The
original BlueBubbles localhost/plain-HTTP webhook guide is not a supported Gator workflow.

The **API & Webhooks** table also shows **Last delivered**: the approximate time of the latest
delivery the receiver accepted (HTTP 2xx), written at most once per minute. A time saved by an
older version can be from an attempt that failed; the next accepted delivery replaces it. A webhook
that keeps failing writes one warning to the log when it starts failing and one info line when it
recovers, and the webhook service shows as degraded meanwhile. Deleting a webhook stops new
matching admissions, while an attempt already admitted before deletion may finish.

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
`LogBuffer`. Its one owned subscriber writes the rotating file and forwards safe live entries only
through the daemon-parent/Electron-preload bridge to the packaged dashboard. It is not an HTTP or
Socket.IO log channel, and remote clients cannot fetch the memory buffer or retained files. The file
sink always persists warnings/errors/fatal lines and includes lower levels when `persistLogs` is
enabled. Keeping the logger interface independent from those sinks breaks the former Logger/Server
cycle and lets tests capture output. `logger.ts` also recursively redacts secret-keyed structured
values before they reach a sink.

## Develop

```bash
npm run typecheck   # tsc --noEmit
npm run test        # node:test via tsx (test/**/*.test.ts)
npm run lint        # eslint (incl. the Electron-boundary rule)
```
