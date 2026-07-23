# RCS bridge — operations runbook

The RCS bridge relays SMS/RCS from Google Messages into the Gator server via a Go
sidecar (`packages/rcs-sidecar/`) that embeds `libgm` and pairs as a companion device
(the same mechanism as messages.google.com/web). This runbook covers pairing, the
routine cookie refresh, failure modes, and keeping the protocol library current.

Design + phased build history: `bluebubbles-rn/docs/RCS_BRIDGE_PLAN.md`.

## Prerequisites (on the Android phone)

- **Google Messages must be the default SMS app** and have **RCS chats turned on**
  (Messages → Settings → RCS chats).
- **Device pairing set to "Google Account pairing"**: Messages → Settings → Device
  pairing → **Google Account pairing** (NOT the old QR mode — Google removed QR pairing
  in ~May 2026; the bridge only supports account pairing).
- The phone must **stay online** (data/Wi-Fi, battery optimization off for Messages).
  Everything relays through the phone — offline phone = no messages. Keep it on a charger.

## First-time pairing

Pairing needs Google account cookies captured from a browser, plus one emoji tap on the
phone. Do it from the **server dashboard** ("Google Messages (RCS)" page).

1. Enable the bridge if it's off (config `rcsEnabled`, or the dashboard's enable button).
2. On the phone, open Messages → Settings → Device pairing → **Google Account pairing**
   and leave that screen up.
3. On the Mac, open a **Firefox Private Window** (Firefox avoids Chrome's Device-Bound
   Session Credentials, which cryptographically bind cookies to the browser and make an
   exported copy useless).
4. Go to **messages.google.com/web** and sign in fully (you should see your conversations).
5. Open **DevTools → Network** (F12) → right-click any request to **messages.google.com**
   → **Copy → Copy as cURL**.
6. Paste that into the dashboard's pairing box → **Start pairing**.
7. When the page shows a **large emoji**, tap the matching emoji on the phone.
8. Status flips to **Paired / Connected**. In Firefox, **close the private window WITHOUT
   logging out** (logging out invalidates the captured cookies).

The paired session is one JSON blob (`libgm.AuthData`) persisted beside `config.db`
(`rcs-session.json`, vaulted). It survives restarts indefinitely — the sidecar reconnects
with the saved Tachyon token, no re-pair needed. The Tachyon token auto-refreshes ~1h
before expiry.

## Routine: cookie re-authentication (the #1 recurring task)

Google cookies rotate/expire far faster than the pairing itself. The symptom is the
bridge going **paired: true, connected: false** (a `GAIA_LOGGED_OUT` / auth-expired
alert), and it surfaces as:

- Dashboard: a "Session expired — re-authenticate" panel on the RCS page.
- RN app: the Server Health screen shows "RCS bridge disconnected — re-authenticate on
  the server dashboard," and a push notification fires once on disconnect.

**Fix — no re-pair, no emoji, ~15 seconds:**

1. Re-capture cookies exactly as in pairing steps 3–5 (Firefox private → messages.google.com
   /web → sign in → Copy as cURL).
2. Paste into the dashboard's **re-authenticate** box (NOT "Start pairing"). This calls the
   sidecar's `POST /reauth-cookies`, which swaps the live cookies (`AuthData.SetCookies`)
   and reconnects (`Client.Reconnect`) reusing the existing session — no phone interaction.
3. Status returns to **Connected** within a couple of seconds.

If the bridge is fully **unpaired** (never paired, or you hit Unpair), re-auth returns
`409 not paired` — run the full pairing flow instead.

### Automated refresh (prod) + the token-decoy gotcha

On the prod host a LaunchAgent (`com.gator.rcs-refresh`, every 15 min) runs
`gator-rcs-refresh.py` to do the above automatically: scrape the Firefox cookies, read
Gator's per-boot admin token from its process args, and `POST /reauth-cookies`. Both the
script and the plist are versioned + tested under
[`packages/rcs-sidecar/ops/`](../packages/rcs-sidecar/ops/).

**Gotcha — caused a silent prod outage on 2026-07-18:** Gator's command line carries
short *decoy* `bbd-local-auth=` fragments *before* the real ~64-char token. The extractor
MUST pick the **longest** `bbd-local-auth=<value>` match. An older `... | head -1` grabbed
a 2-char decoy, logged `no Gator local-auth token`, and the cookie scrape silently stopped
— so the bridge sat `connected:false` and every RCS send failed with no obvious cause. See
`ops/README.md`; the fix is regression-tested in `ops/test_gator_rcs_refresh.py`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `paired:true, connected:false`, auth-expired alert | Google cookies expired (most common) | Cookie re-auth (above) |
| `connected:false` for a long time; refresh log says `no Gator local-auth token` | The auto-refresh couldn't read Gator's admin token (token-decoy bug, or Gator restarted) | Check `~/Library/Logs/gator-rcs-refresh.log`; ensure `ops/gator-rcs-refresh.py` picks the LONGEST `bbd-local-auth=` match; run it once by hand |
| `connected:false` right after pairing, HTTP 401 on start | Cookies were stale/Chrome-DBSC-bound at capture | Re-capture in Firefox private, don't log out |
| `ErrNoDevicesFound` during pairing | Phone not in "Google Account pairing" mode | Switch the phone's Device pairing mode, retry |
| `ErrHadMultipleDevices` | Multiple phones on the Google account | Known libgm edge case; ensure the intended phone is the primary paired device |
| `PhoneNotResponding` / phone-offline alert | Phone offline/asleep/battery-optimized | Bring the phone online; disable battery optimization for Messages; keep on charger |
| No new messages but connected | Phone offline, or RCS off on the phone | Check phone connectivity + RCS chats enabled |
| Sidecar process not running | Crash / disabled | `RcsSidecarService` auto-restarts (capped backoff); check server logs; confirm `rcsEnabled` |
| Reactions from your OTHER Google surfaces look like they're from the peer | libgm can't always resolve `me` for reaction senders | Cosmetic, documented limitation |

Notes:
- **History depth** is bounded by the phone's local Messages database; the server cache
  (`rcs.db`) accretes forward from the pairing day.
- **Typing is start-only** (libgm has no stop-typing wire message) and **reactions are
  full-state snapshots** the server diffs — both are libgm-level constraints, not bugs.

## Keeping libgm current (monthly)

Google evolves the private protocol; mautrix-gmessages tracks it on a monthly release
train (tagged ~mid-month). The bridge pins a specific version. To bump:

```bash
cd packages/rcs-sidecar
go get -u go.mau.fi/mautrix-gmessages@latest   # or a specific tag, e.g. @v0.2605.0
go mod tidy
go build ./... && go vet ./...
```

Then re-run the sidecar smoke test (pair a throwaway session or reuse a live one) and
watch for changed event shapes or method signatures. If a bump changes the normalized
event/message shape, update `normalize.go` and the bbd `RcsListener`/`rcsMapping` mappers
in lockstep. The sidecar is isolated — a broken bump never takes down iMessage; just pin
back to the last-good version.

## Architecture quick map

- **`packages/rcs-sidecar/`** — Go daemon embedding libgm (AGPL, separate program at
  arm's-length IPC). Loopback HTTP + bearer. Routes: pairing, `/reauth-cookies`, `/status`,
  conversations/messages, `/send`, `/send-media`, `/send-reaction`, `/mark-read`, `/typing`,
  `/media`, and the `/events` NDJSON stream.
- **`packages/bbd/src/rcs/`** — `RcsSidecarService` (spawn/health/restart supervision),
  `RcsListener` (single `/events` consumer → `rcs.db` cache + fanout to socket/webhook/FCM),
  `RcsSender` (outbound routing), `rcsMapping`/`rcsReactions` (RCS ↔ v1/iMessage shapes),
  `RcsCacheStore`.
- **`packages/bbd/src/api/operations/`** — `rcsOperations` (admin pairing/reauth/status),
  and the RCS branches in `readOperations`/`actionOperations` (guid prefix `RCS;-;`).
- **`packages/ui/`** — the "Google Messages (RCS)" dashboard page (pairing + reauth).
- RCS rides the frozen v1 API with `RCS;-;<id>` chat guids and `service:"RCS"`, so the RN
  app serves/sends RCS through its existing pipeline; `query-messages` stays iMessage-only.

## Send reliability (2026-07-22 hardening)

The full design lives in the app repo (`bluebubbles-rn/docs/RCS_SEND_RELIABILITY.md`); this is
the ops-relevant summary of what the server half now does.

**Sidecar (deployed to prod 2026-07-22, hot-swap; backup
`gator-rcs.bak-pre-rcs-hardening-0722`):**
- Media uploads self-heal expired tokens like texts do. libgm's `StartUploadMedia` returns
  UNTYPED `"unexpected status code 401"` strings that `isAuthError` couldn't see, so an
  expired-token picture send 502'd with no refresh while a text on the same token recovered.
  `classifyUploadError` (bridge.go) re-tags them; `withReauthRetry` now covers media for real.
- Send-class ops run a pre-flight reconnect when the long-poll is OBSERVED dead
  (`ensureConnectedForSend`) — previously such sends hung to the 30s `rpcTimeout` and died with
  a non-retryable 502.
- `/send-media` accepts a 160 MiB JSON body (base64 of Google's ~100 MB media limit); all
  other routes keep the 64 MiB cap. Before, the shared cap silently limited media to ~48 MB
  with an opaque "invalid JSON body" 400.

**bbd (ships with the next Gator build):**
- `RcsSender` calls carry timeouts (5 min send / 12 min media / 60 s aux) and wrap transport
  failures into typed `RcsSendError`s: `sidecar_unreachable` → error code 503,
  `timeout` → 504 (previously a bare "fetch failed" → generic code 1).
- Every RCS send path pre-flights `RcsSidecarService.isRunning()` — a send during a
  supervisor-restart window returns a fast `503 { type: "bridge_unavailable", retryable: true }`
  envelope (new `BridgeUnavailableError` in execute.ts) instead of an ECONNREFUSED 500.
- RCS media over 100 MB → `413 { type: "media_too_large", retryable: false }` BEFORE the
  whole-file base64 read (also an OOM guard; the 2 GiB multipart cap is for iMessage).
- The streamed upload route is now idempotent by client `tempGuid` (shares the send ops'
  `IdempotencyCache`, TTL raised to 10 min to cover the app's full retry-backoff ladder): a
  retry whose first attempt actually dispatched replays the ack instead of sending the picture
  twice.
- `message-send-error` now carries **`retryable: true`** for SEND-PHASE failures (transport /
  bridge-down / sidecar 5xx — nothing reached Google, so a client re-send can't duplicate);
  delivery-phase `failed` frames from RcsListener stay non-retryable. On a background
  send-phase failure the cached immediate-ack is **evicted** first, so the app's same-tempGuid
  retry re-dispatches instead of replaying a stale success.
- Protocol envelope additions (additive, backward-compatible): statuses 413 + 503, and an
  optional `error.retryable` boolean.

**Diagnosing a send failure now:** a 503 `bridge_unavailable` = sidecar child restarting
(supervisor relaunches with backoff); error code 503/504 on `message-send-error` = sidecar
unreachable/wedged; 413 = the file is over Google's media cap (permanent — don't retry the
same file); `connected:false` on `/status` still means cookie/long-poll trouble → the reauth
flow above. Prod's Caddy has NO explicit timeouts/body caps configured, and its access log
showed zero `/api/v1/message` 502s — an app-visible 502 most likely originates at the zrok
tunnel frontend (backend unreachable) or a Gator restart window, not Caddy.
