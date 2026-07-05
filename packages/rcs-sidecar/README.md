# gator-rcs — production RCS/SMS/MMS bridge sidecar

A standalone Go binary (Prompt 2 of `docs/RCS_BRIDGE_PLAN.md`) that embeds
[`go.mau.fi/mautrix-gmessages`](https://github.com/mautrix/gmessages) **v0.2605.0**
(libgm) to pair with Google Messages on an Android phone as a companion device and
expose a **loopback-only HTTP API** to the Gator (`bbd`) Node server.

It is the productized successor to `spike/` (which stays as the throwaway
Phase-0 reference). This binary is supervised by bbd (Prompt 3); it holds no
config beyond env vars and does no DB work.

## AGPL-3.0

This binary links libgm, so the combined program is **AGPL-3.0** (see `LICENSE`).
It is a **separate program** from the Node server / RN app — it shares no code and
talks only over HTTP (arm's-length IPC). Never import this package into the TS code.

## Environment contract (supplied by the parent supervisor)

| Var | Required | Meaning |
|---|---|---|
| `BBD_RCS_PORT` | yes | TCP port to bind on `127.0.0.1` |
| `BBD_RCS_SECRET` | yes | Bearer token required on **every** request (constant-time compared) |
| `BBD_RCS_SESSION_FILE` | yes | Path to the `AuthData` JSON session. May not exist yet (boots unpaired). Persisted atomically at mode `0600` whenever libgm updates it. |
| `BBD_RCS_LOG_LEVEL` | no | `trace\|debug\|info\|warn\|error` (default `info`) |

Binds **loopback only** (127.0.0.1) by listen address, not just a check. Graceful
shutdown on SIGINT/SIGTERM: stop accepting → disconnect libgm → flush session →
close `/events` subscribers.

## HTTP API

All routes require `Authorization: Bearer $BBD_RCS_SECRET`; JSON in/out; errors are
`{"error": "..."}` with a proper status code (400 validation, 401 auth, 404 not
found, 409 conflict, 500 panic, 502 upstream libgm/phone error).

| Method + path | Purpose |
|---|---|
| `POST /pair/start` | body `{"cookies":"<raw header OR copy-as-cURL>"}` → starts Gaia pairing in the background; emoji surfaces on `/pair/status`. Returns 202. |
| `GET /pair/status` | `{"state":"idle\|awaiting_cookies\|pairing\|awaiting_emoji\|paired\|failed","emoji":"...","lastError":"..."}` |
| `POST /unpair` | disconnect, delete session file, reset to unpaired |
| `GET /status` | `{"paired","connected","state","phoneID","lastPhoneResponse","phoneResponding","browserActive"}` — bbd health-polls this |
| `GET /session` | raw `AuthData` blob so bbd can vault it (loopback+bearer only; secret) |
| `GET /conversations?count=25` | array of normalized conversations |
| `GET /conversations/{id}/messages?count=50&cursor=` | `{"messages":[...], "cursor":"<opaque, for older history>"}`, oldest→newest |
| `POST /send` | body `{"conversationID","text","tmpID"?}` → `{"status","tmpID","messageID":"","type"}` |
| `POST /conversations` | body `{"address":"+1801..."}` → normalized conversation (start a chat with a new number) |
| `POST /send-media` | body `{"conversationID","text"?,"fileName","mimeType","dataBase64","tmpID"?}` → like `/send` |
| `POST /send-reaction` | body `{"conversationID","messageID","emoji","action":"add\|remove\|switch"}` → `{"ok","success"}`. Maps `emoji` through libgm `MakeReactionData` (unicode→GM `EmojiType`, else `CUSTOM`). SIM attached for add/switch, omitted for remove (matches connector). |
| `POST /mark-read` | body `{"conversationID","messageID"?}` → `{"ok":true}`. `messageID` optional — defaults to the conversation's latest message (libgm `MarkRead(convID, msgID)` needs a concrete id). |
| `POST /typing` | body `{"conversationID","typing":bool}` → `{"ok":true}`. **`typing:false` is a no-op** — libgm has no stop-typing wire message (`SetTyping` hard-codes started); GM auto-expires the indicator recipient-side. |
| `GET /media/{mediaID}?key=<b64>&mime=<type>` | streams decrypted attachment bytes |
| `GET /events` | long-lived **NDJSON** stream; one normalized event per line + a heartbeat every ~20s |

### Normalized shapes (the stable contract — see `normalize.go`)

Conversation:
```json
{"conversationID","type":"SMS|RCS|UNKNOWN","name","participants":["..."],
 "isGroup":false,"lastMessageSnippet","lastMessageTimestampMs":0,"unread":false}
```
Message:
```json
{"messageID","conversationID","sender","senderIsMe":false,"text","timestampMs":0,
 "type":"SMS|MMS|RCS","status":"sending|sent|delivered|read|failed|received",
 "statusRaw":"OUTGOING_COMPLETE","isOld":false,
 "attachments":[{"mediaID","mimeType","fileName","sizeBytes":0,"decryptionKey":"<b64>"}],
 "reactions":[{"emoji":"👍","sender":"<participantID>"}]}
```
Event line (`GET /events`): `{"kind":"message|conversation|typing|alert|ready|heartbeat", ...payload}`
where a `message` line carries the message shape above, `alert` carries `{"alertType":"..."}`,
`ready` carries `{"sessionID","conversations":[...]}`, and `heartbeat` carries `{"timestampMs"}`.

**Reactions are message-embedded (a full snapshot, not deltas).** libgm delivers
reactions inside the message (`Message.reactions`), so they ride the normalized
`message` event's `reactions` array — there is NO separate `reaction` event kind.
The array is the message's **current** reaction set (one entry per emoji×participant);
a removed reaction just disappears from the next `message` update. Consumers wanting
add/remove events must diff against their own prior state. Emoji resolution mirrors
the connector: standard GM types map to unicode (👍😍😂😮😥😠👎🤔😢😡❤️), `CUSTOM`
keeps its unicode string, `EMOTIFY` surfaces as `":custom:"`.

**Typing** line: `{"kind":"typing","conversationID","typingType":"STARTED_TYPING|STOPPED_TYPING","isTyping":bool,"sender":"<number>"}`.

**Read receipts / delivery status** are NOT a separate event — they flow as the
`status` field of a re-delivered `message` line advancing `sent→delivered→read`
(`read` = GM `OUTGOING_DISPLAYED`/`INCOMING_DISPLAYED`). There is no `dateRead`
signal in libgm; the parent derives read-time from when the `read` status arrives.

## Smoke test (no re-pair needed — reuse a paired session)

```bash
cp spike/session.json /tmp/rcs-session.json        # never mutate spike/session.json
BBD_RCS_PORT=8099 BBD_RCS_SECRET=testsecret \
  BBD_RCS_SESSION_FILE=/tmp/rcs-session.json go run .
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
