# gator-rcs — production RCS/SMS/MMS bridge sidecar

A standalone Go binary (Prompt 2 of `docs/RCS_BRIDGE_PLAN.md`) that embeds
[`go.mau.fi/mautrix-gmessages`](https://github.com/mautrix/gmessages) **v0.2610.0**
(libgm) to pair with Google Messages on an Android phone as a companion device and
expose a **loopback-only HTTP API** to the Gator (`bbd`) Node server.

It is the productized successor to `spike/` (which stays as the throwaway
Phase-0 reference). This binary is supervised by bbd (Prompt 3); it holds no
config beyond env vars and does no DB work.

## AGPL-3.0-or-later

This binary links libgm, so the combined program is **AGPL-3.0-or-later** (see `LICENSE`).
It is a **separate program** from the Node server / RN app — it shares no code and
talks only over HTTP (arm's-length IPC). Never import this package into the TS code.

## Environment contract (supplied by the parent supervisor)

| Var                    | Required | Meaning                                                                                                                                                                                                                                |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BBD_RCS_PORT`         | yes      | TCP port to bind on `127.0.0.1`. bbd always uses `8099`; `0` lets the OS choose a port (tests and manual runs only).                                                                                                                   |
| `BBD_RCS_SECRET`       | yes      | Bearer token required on **every** request (constant-time compared)                                                                                                                                                                    |
| `BBD_RCS_SESSION_FILE` | yes      | Path to the `AuthData` JSON session. Its parent must be a real directory (not a symlink) at mode `0700`, and the file itself is never read through a symlink. The file may not exist yet (boots unpaired). Each save writes a `0600` temporary file beside it, syncs it and renames it over the old one. |
| `BBD_RCS_LOG_LEVEL`    | no       | `trace\|debug\|info\|warn\|error` (default `info`)                                                                                                                                                                                     |
| `BBD_RCS_PARENT_LIFETIME` | no    | `stdin-eof` makes stdin a supervisor-owned lifetime pipe. Keep its write end open while supervising; EOF or a read error triggers bounded shutdown. Absent/other values preserve standalone behavior. |

Binds **loopback only** (127.0.0.1) by listen address, not just a check. Graceful
shutdown on SIGINT/SIGTERM: stop accepting → wait up to 30 s for requests already
accepted → disconnect libgm → flush session → close `/events` subscribers.

The bbd supervisor opts into `BBD_RCS_PARENT_LIFETIME=stdin-eof` with a dedicated
stdin pipe. It sends no commands or secrets on this pipe. If the supervisor dies,
the sidecar immediately stops HTTP admission and cancels requests. Its HTTP
listener remains bound while it drains handlers and shuts down the bridge,
including the final session save. This port ownership
prevents a replacement child from opening the same session while the old child
still writes it; newly arriving requests receive 503. Only after that cleanup
completes are the listener and HTTP connections closed.
An independent **3-second** exit deadline prevents a blocked startup or cleanup
from leaving an orphan that occupies the replacement sidecar's port. A forced
deadline exit is containment, not a guarantee that in-flight work completed or
that a final session save ran. This watcher is armed before session startup and
suppresses logging after parent loss because stdout/stderr belonged to that parent.
Normal SIGINT/SIGTERM shutdown and manual standalone invocation are unchanged.

Right after it binds, and before it starts the Google session, the sidecar prints exactly one
line on stdout: `GATOR_RCS_LISTENING_PORT=<port>`. bbd reads that line from its own child's
stdout pipe and sends nothing to the port (no bearer, no cookies, no `/status` probe) until it
arrives. Any program can bind a free loopback port, so without this line bbd could not tell its
child from a program that grabbed 8099 first. Now, when another program holds the port, the child
fails to bind, prints nothing and exits, and bbd sends that program nothing. bbd also makes a new
`BBD_RCS_SECRET` for every child, so a bearer seen by anything else is useless against the next
child. The port stays fixed at 8099 on purpose: it is the fence described above.

Left for later: if gator-rcs crashes unexpectedly, a request bbd started in the same few
milliseconds can reach a program that grabs the freed port. Its bearer is useless, but its body
(message text, a media key, or Google cookies during a replay) is exposed. Serving the API on a
Unix socket inside the owner-only state folder would close this.

## HTTP API

All routes require `Authorization: Bearer $BBD_RCS_SECRET`. Requests and responses are JSON except
for the raw-byte media response and the NDJSON event stream; errors are `{"error": "..."}` with a
proper status code (400 validation, 401 auth, 404 not found, 409 conflict, 500 panic, 502 upstream
libgm/phone error).

Provider-id effects additionally require exactly one `X-Gator-Provider-Epoch` header matching the
current `providerEpoch` from `/status`. This applies to `POST /conversations`, `/send`, `/send-media`,
`/send-reaction`, `/mark-read`, `/typing`, and `/media/{mediaID}`. A missing, malformed, duplicate,
or stale header returns fixed `409 provider epoch mismatch` before mutation admission, body parsing,
or provider work.

| Method + path                                       | Purpose                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /pair/start`                                  | body `{"cookies":"<raw header OR copy-as-cURL>"}` → starts Gaia pairing in the background; emoji surfaces on `/pair/status`. Returns 202. **503** if a request accepted earlier (for example a stalled media transfer) is still running after 30 s: nothing changes, and bbd restarts the sidecar and retries once. |
| `GET /pair/status`                                  | `{"state":"idle\|awaiting_cookies\|pairing\|awaiting_emoji\|paired\|failed","emoji":"...","lastError":"..."}`                                                                                                                                                                                                  |
| `POST /unpair`                                      | disconnect, delete session file, reset to unpaired. **503** under the same stuck-request condition as `/pair/start` (nothing is deleted).                                                                                                                                                                      |
| `POST /reauth-cookies`                              | body `{"cookies":"<raw header OR copy-as-cURL>"}` → refresh an **already-paired** session's Google cookies WITHOUT re-pairing (no emoji). `{"ok":true,"connected":bool}`. **409** if unpaired (use `/pair/start`), **400** on empty/blank cookies, **502** if the reconnect fails. See "Cookie re-auth" below. |
| `GET /status`                                       | `{"paired","connected","state","phoneID","providerEpoch","lastPhoneResponse","phoneResponding","browserActive"}` — bbd health-polls this. `connected` is gated on the session being fully settled with durable pairing identity, not just libgm's raw long-poll state — see "Status consistency" below.        |
| `GET /conversations?count=25`                       | array of normalized conversations                                                                                                                                                                                                                                                                              |
| `GET /conversations/{id}/messages?count=50&cursor=` | `{"providerEpoch":"gpe1_...", "messages":[...], "cursor":"<opaque, for older history>"}`, oldest→newest. The top-level epoch also binds an empty page/cursor to the pairing that produced it.                                                                                                                  |
| `POST /send`                                        | body `{"conversationID","text","tmpID"?}` → `{"status","tmpID","messageID":"","type"}`                                                                                                                                                                                                                         |
| `POST /conversations`                               | body `{"address":"+1801..."}` → normalized conversation (start a chat with a new number)                                                                                                                                                                                                                       |
| `POST /send-media`                                  | body `{"conversationID","text"?,"fileName","mimeType","dataBase64","tmpID"?}` → like `/send`                                                                                                                                                                                                                   |
| `POST /send-reaction`                               | body `{"conversationID","messageID","emoji","action":"add\|remove\|switch"}` → `{"ok","success"}`. Maps `emoji` through libgm `MakeReactionData` (unicode→GM `EmojiType`, else `CUSTOM`). SIM attached for add/switch, omitted for remove (matches connector).                                                 |
| `POST /mark-read`                                   | body `{"conversationID","messageID"?}` → `{"ok":true}`. `messageID` optional — defaults to the conversation's latest message (libgm `MarkRead(convID, msgID)` needs a concrete id).                                                                                                                            |
| `POST /typing`                                      | body `{"conversationID","typing":bool}` → `{"ok":true}`. **`typing:false` is a no-op** — libgm has no stop-typing wire message (`SetTyping` hard-codes started); GM auto-expires the indicator recipient-side.                                                                                                 |
| `POST /media/{mediaID}`                             | body `{"key":"<padded standard-or-URL-safe base64>","mimeType":"<optional type>"}` → streams decrypted attachment bytes without putting the key in a URL; MIME defaults to `application/octet-stream`                                                                                                          |
| `GET /events`                                       | long-lived **NDJSON** stream; one normalized event per line + a heartbeat every ~20s                                                                                                                                                                                                                           |

### Normalized shapes (the stable contract — see `normalize.go`)

Conversation:

```json
{"conversationID","providerEpoch":"gpe1_...","type":"SMS|RCS|UNKNOWN","name","participants":["..."],
 "isGroup":false,"lastMessageSnippet","lastMessageTimestampMs":0,"unread":false}
```

`participants` lists the members other than the owner, each by name, else number, else participant
id. Google's hidden members are left out while at least one visible member remains (see
`docs/RCS_RUNBOOK.md`, "Hidden members and Google's notices").

Message:

```json
{"messageID","conversationID","sender","senderIsMe":false,"text","timestampMs":0,
 "type":"SMS|MMS|RCS","status":"sending|sent|delivered|read|failed|received",
 "statusRaw":"OUTGOING_COMPLETE","isOld":false,"tmpID":"<opaque send correlation>",
 "phoneID":"<paired phone identity on live events>","providerEpoch":"gpe1_...",
 "attachments":[{"mediaID","partID":"<Google's id for the message part; omitted when none>",
                 "mimeType","fileName","sizeBytes":0,"decryptionKey":"<b64>"}],
 "reactions":[{"emoji":"👍","sender":"<participantID>"}]}
```

Event line (`GET /events`): `{"kind":"message|conversation|typing|alert|ready|heartbeat", ...payload}`
where a `message` line carries the message shape above, `alert` carries
`{"alertType":"...","providerEpoch":"gpe1_..."}`, `ready` carries
`{"sessionID","providerEpoch","conversations":[...]}`, and `heartbeat` carries `{"timestampMs"}`.

`tmpID` is an optional opaque correlation value. `/send` and `/send-media` pass the caller's value
to libgm unchanged, and normalized outbound message/status frames return it when Google/libgm does.
The sidecar must not parse, truncate, or regenerate this value; BBD owns its contents and limits.
Live message events also carry the current `phoneID`, using the persisted destination-registration
UUID for Gaia sessions (with the established source-id fallback for older/QR sessions) and stamped
while the bridge holds the matching session-generation lock. Backfill responses omit it. This is
physical-phone and correlation evidence only: it must not scope provider ids because the same phone
can be re-paired. `providerEpoch` is the authoritative namespace described below.

`providerEpoch` is the durable namespace for Google-owned conversation, message, and media ids. It
is `gpe1_` plus raw-base64url SHA-256 of the fixed domain
`gator-google-provider-epoch-v1\0` and libgm's persisted raw `PairingID` UUID bytes. It survives a
restart and cookie re-auth, but changes on every successful re-pair even when `phoneID` identifies
the same physical phone. The raw pairing UUID is never exposed. A legacy/incomplete session with no
`PairingID` emits an explicit empty epoch and remains `connected:false`; it must be re-paired rather
than receiving a startup-generated identity. REST reads capture the epoch before awaiting libgm and
reject with 409 if that exact client/generation/epoch stops being current. Live identity events are
stamped while the matching session-generation lock is held.

An admitted provider-id effect holds a namespace lease through completion. Successful re-pair waits
for admitted prior-epoch effects to drain before replacing the epoch; a cancelled drain leaves the
current epoch authoritative.

**Reactions are message-embedded (a full snapshot, not deltas).** libgm delivers
reactions inside the message (`Message.reactions`), so they ride the normalized
`message` event's `reactions` array — there is NO separate `reaction` event kind.
The array is the message's **current** reaction set (one entry per emoji×participant);
a removed reaction just disappears from the next `message` update. Consumers wanting
add/remove events must diff against their own prior state. Emoji resolution mirrors
the connector: standard GM types map to unicode (👍😍😂😮😥😠👎🤔😢😡❤️), `CUSTOM`
keeps its unicode string, `EMOTIFY` surfaces as `":custom:"`.

**Typing** line: `{"kind":"typing","conversationID","providerEpoch","typingType":"STARTED_TYPING|STOPPED_TYPING","isTyping":bool,"sender":"<number>"}`.

**Read receipts / delivery status** are NOT a separate event — they flow as the
`status` field of a re-delivered `message` line advancing `sent→delivered→read`
(`read` = GM `OUTGOING_DISPLAYED`/`INCOMING_DISPLAYED`). There is no `dateRead`
signal in libgm; the parent derives read-time from when the `read` status arrives.

## Cookie re-auth (the #1 operational failure mode)

Google cookies expire. When they do, libgm's long-poll starts returning 401/403
(`ReceiveMessagesURLGoogle`) and the session goes `connected:false` — but it is
still **paired** (Browser/Mobile identity + Tachyon token intact). `POST
/reauth-cookies` recovers it by swapping in fresh cookies **without re-pairing**
(no emoji tap):

1. Capture fresh cookies the same way as pairing (incognito login to
   messages.google.com, DBSC off / Firefox, close WITHOUT logging out) and paste
   the raw `Cookie:` header or a devtools "Copy as cURL" — same parser as
   `/pair/start`.
2. `POST /reauth-cookies {"cookies":"..."}`. The bridge calls
   `AuthData.SetCookies(map)` (swaps the live cookie set under libgm's
   `CookiesLock`) then `Client.Reconnect()` (closes the stale long-poll and
   re-runs `Connect()` — token refresh + a fresh long-poll — reusing the saved
   Tachyon token, refresh key, and Browser/Mobile identity). This is exactly what
   libgm itself does after a successful pairing, so it is a pure cookie swap, not
   a re-pair.
3. The updated `AuthData` (now carrying the fresh cookies) is persisted
   atomically at mode `0600`, same save path as pairing/token-refresh.

Returns `{"ok":true,"connected":bool}`. The reconnect's long-poll is spawned
asynchronously, so the handler waits up to ~2.5s for it to open and reports the
best-known state; `GET /status` reflects the fully settled value shortly after.
Only valid when already paired — an unpaired bridge returns **409** (`not paired
— pair first via /pair/start`). **Cookie values are never logged.**

### Send-time auth resilience (`withReauthRetry`)

Two failure modes made sends intermittently fail with a "couldn't get a fresh
token" 500 even though the credentials were fine. Both are handled on the send
path, so no cookie re-paste is needed:

- **Slow long-poll after a token refresh.** When a send hits an expired Tachyon
  token, `withReauthRetry` reconnects (reusing stored cookies) and retries. The
  refreshed long-poll can take longer than one settle window to re-establish
  (slow network, host waking from sleep), so a single retry raced a not-yet-live
  session and failed — "works on the next send." It now retries up to
  `maxPostRefreshAttempts` (3) times, re-awaiting the connection to settle before
  each attempt, and stops early on success, on a non-auth error, or once it has
  retried against a _live_ session and still hit an auth error (cookies/token
  genuinely dead — retrying can't help).
- **Reconnect churn from the scheduled cookie scrape.** `POST /reauth-cookies`
  used to `Client.Reconnect()` on _every_ call, opening a brief `connected:false`
  window each time — during which sends fail. It now **skips the reconnect when
  the incoming cookies are unchanged AND the session is already connected** (the
  common case: a frequent scrape re-POSTs identical cookies, since Google rotates
  them over hours). It still reconnects when disconnected, so an unchanged-cookie
  scrape remains the way a dead long-poll gets recovered.

## Status consistency (connected vs paired)

`GET /status` derives `connected` from the session being **fully settled**, not
from libgm's raw long-poll flag. Root cause: libgm opens the long-poll _during_
the Gaia handshake (`StartGaiaPairing` spawns `doLongPoll` to receive the
UKEY2/emoji events), so `client.IsConnected()` flips `true` several seconds
before pairing actually completes — while `Browser` is still nil and `phoneID`
is still `""`. A naive `connected` therefore briefly reported `connected:true`
with an EMPTY `phoneID` during the emoji-tap window, before `/pair/status`
flipped to `paired`. `connected` is now gated on `paired` (Browser populated), a non-empty
`phoneID`, and a non-empty `providerEpoch` published only after the new session is durably saved.
This prevents the long-poll/PairSuccessful callbacks from exposing a usable-looking session before
its id namespace is committed. Modern resumed sessions are unchanged; a legacy saved session that
lacks `PairingID` deliberately stays disconnected until it is re-paired.

## Smoke test (no re-pair needed — reuse a paired session)

```bash
rcs_test_dir="$(mktemp -d)"                        # mktemp creates a private 0700 directory
cp spike/session.json "$rcs_test_dir/rcs-session.json" # never mutate spike/session.json
chmod 600 "$rcs_test_dir/rcs-session.json"
BBD_RCS_PORT=8099 BBD_RCS_SECRET=testsecret \
  BBD_RCS_SESSION_FILE="$rcs_test_dir/rcs-session.json" go run .
# then, in another shell:
curl -H 'Authorization: Bearer testsecret' localhost:8099/status
curl -H 'Authorization: Bearer testsecret' 'localhost:8099/conversations?count=10'
curl -N -H 'Authorization: Bearer testsecret' localhost:8099/events   # heartbeats
```

Do NOT smoke-test `/send`, `/send-media`, or `/pair/*` — sending texts real
contacts and pairing mutates state (both are user-driven).

## Files

- `main.go` — env, loopback bind, graceful shutdown, AGPL notice.
- `bridge.go` — libgm wrapper: session load/save, pair state machine, event hub, all operations.
- `server.go` — HTTP router, bearer auth, panic recovery, handlers.
- `normalize.go` — protobuf → stable JSON mapping.
- `cookies.go` — cookie parsing (ported from the spike).
