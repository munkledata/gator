# RCS bridge — operations runbook

For general incident containment, password/device revocation, Keychain recovery, safe log handling,
and release/rollback boundaries, use the [operator runbook](OPERATOR_RUNBOOK.md). Sections below
explicitly labeled “prod” preserve host-specific operational history and are not generic install
instructions.

The RCS bridge relays SMS/RCS from Google Messages into the Gator server via a Go
sidecar (`packages/rcs-sidecar/`) that embeds `libgm` and pairs as a companion device
(the same mechanism as messages.google.com/web). This runbook covers pairing, the
routine cookie refresh, failure modes, and keeping the protocol library current.

The packaged app starts the reviewed `gator-rcs` executable directly. A source or headless launch
must likewise build the sidecar and provide that executable through `BBD_RCS_BIN`; `go run` and
other wrapper commands are intentionally unsupported because Gator could not prove that a wrapper's
compiled child exited before a privacy erase.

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

The paired session is one JSON blob (`libgm.AuthData`) persisted beside `config.db` as
`rcs-session.json`. It is sensitive owner-only plaintext JSON, not Keychain-vaulted ciphertext: the
file is `0600` beneath Gator's `0700` state directory, and FileVault is the supported protection for
offline disk access. A stopped whole-state backup also contains this credential, so encrypt and
restrict every backup and never copy or share the session file by itself. It survives restarts
indefinitely — the sidecar reconnects with the saved Tachyon token, no re-pair needed. The Tachyon
token auto-refreshes ~1h before expiry.

## RCS cache at-rest decision

Gator does not add a second application-level encryption layer to the refetchable RCS message and
media cache in this remediation. The cache database and media remain plaintext to the Gator process
inside its owner-only state boundary; use macOS FileVault when protection from offline disk access is
required. Gator bounds message and media retention, securely replaces the logical SQLite cache and
removes its WAL/SHM companions during unpair, and includes the complete Gator-owned cache/media roots
in **Erase all local Gator data**.

This is an explicit trade-off, not a claim that file permissions encrypt content. Adding SQLCipher or
another page-encryption layer would introduce a new native database dependency, Keychain-coupled boot
failure mode, and large migration that would need resumable recovery. Because this cache can be
re-fetched after pairing, the supported recovery today is purge-and-refetch through Unpair or the
full privacy erase. Revisit application-level cache encryption only as a separately designed,
resumable storage migration with measured packaged-build and recovery evidence.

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

A password-authenticated client can also send an empty `POST /api/v1/rcs/reauth-now` request. The
daemon then reads its own normal Firefox profile; no Google credential crosses the client boundary.
This is a trigger, not a pairing bypass: disabled, explicitly unpaired, and incomplete Firefox
sessions fail without changing the pairing policy.

Gator reads only the cookies of normal Firefox tabs, not container tabs or private windows, so
the server's messages.google.com tab must be a normal tab.

### Automated refresh

Gator copies Firefox's Google cookies to the sidecar by itself: one minute after it starts, then
every 5 minutes. Each run is the same action as `POST /api/v1/rcs/reauth-now`: it checks the pairing
policy, reads Firefox, and applies the cookies, or stages them while the sidecar restarts. A run that
falls due while RCS is off, or while the previous run is still going, is skipped. A run whose
identity cookies are unchanged does not contact Google, so the 5-minute cadence adds no Google
traffic.

Each run writes one info line, `rcs scheduled refresh; result=applied` (the other results are
`staged`, `unpaired`, `missing-cookies` and `unavailable`). bbd.log keeps info lines only with
`persistLogs`, so a run whose result turns from working (`applied` or `staged`) to failing, or back,
also writes one warning: `rcs scheduled refresh failing; result=missing-cookies`, and later
`rcs scheduled refresh recovered; result=applied`. A healthy refresh writes no warning; the first
run after a start warns only when it fails.

When a run finds Firefox's cookies stale (Firefox stopped renewing them, usually because its Google
tab is stuck), Gator presses Command-R through System Events, at most once every 30 minutes, and
warns `rcs scheduled refresh found stale Firefox cookies; nudge=applied` (`nudge=unavailable` when
macOS did not allow it). macOS gives that keystroke to whichever app is in front, which on the
production Mac is normally Firefox.

The phone's `reauth-now` request is limited to one accepted call a minute. A call inside that
minute gets the usual retryable 503 ("The RCS bridge is temporarily unavailable. Try again in a
moment.").

The refresh ran every 15 minutes until 2026-10-14. Firefox renews Google's short-lived sign-in
cookies about every 10 minutes, so Gator's copy sometimes went stale first: from Oct 8 to Oct 14
about one run in eight was followed, 10 to 15 minutes later, by a few minutes of 401 errors
(`RCS cookies expired`, `Fatal listen error`) that the next run cleared. If such errors come back,
turn on `persistLogs` and compare their times with the `rcs scheduled refresh` lines before
changing anything else.

**Retired: the refresh LaunchAgent.** Before this timer, a LaunchAgent (`com.gator.rcs-refresh`)
ran `~/bin/gator-rcs-refresh.py` every 5 minutes, and that helper asked the daemon for the refresh
over a socket. Gator no longer opens the socket, so the old job can only write
`refresh result=unavailable` to `~/Library/Logs/gator-rcs-refresh.log`. After the first deploy that
has the timer, remove it once on the production Mac (that log then stops growing; keep it as a
record or delete it):

```bash
launchctl bootout gui/$(id -u)/com.gator.rcs-refresh
rm ~/Library/LaunchAgents/com.gator.rcs-refresh.plist ~/bin/gator-rcs-refresh.py
```

On the production Mac, a second job looks after that Firefox window itself: it opens Firefox when
it has closed and restarts it about once an hour, so that waiting Firefox and Messages updates
install, and its settings file keeps Mozilla's update and promo pages from opening in front of
Messages. See [PROD_OPS section 6](PROD_OPS.md#6-firefox-restart-job).

## Failure modes

| Symptom                                                                   | Cause                                                                                                     | Fix                                                                                                                                 |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `paired:true, connected:false`, auth-expired alert                        | Google cookies expired (most common)                                                                      | Cookie re-auth (above)                                                                                                              |
| bbd.log warns `rcs scheduled refresh failing; result=unavailable`         | The sidecar was not running or did not take the cookies                                                   | Nothing if a `recovered` line follows within a few runs; otherwise check the sidecar rows below and the dashboard's RCS page       |
| bbd.log warns `rcs scheduled refresh failing; result=unpaired` or `missing-cookies` | The daemon intentionally refused a credential read, or Firefox is not fully signed in             | Pair RCS if it was unpaired; keep a normal Firefox profile signed in to messages.google.com                                         |
| bbd.log warns `Firefox's Google sign-in changed since the last refresh`   | Firefox's Google sign-in changed: you signed in again, or another Google account is now signed in         | Nothing if you just signed in again yourself. Otherwise open messages.google.com in the server's normal Firefox window, sign the other account out, and sign in to the Google account RCS is paired with; the next refresh (Gator runs one every 5 minutes) applies it. Re-pairing alone won't hold, because every refresh reads that window, so re-pair only if RCS still fails after that |
| `connected:false` right after pairing, HTTP 401 on start                  | Cookies were stale/Chrome-DBSC-bound at capture                                                           | Re-capture in Firefox private, don't log out                                                                                        |
| `ErrNoDevicesFound` during pairing                                        | Phone not in "Google Account pairing" mode                                                                | Switch the phone's Device pairing mode, retry                                                                                       |
| `ErrHadMultipleDevices`                                                   | Multiple phones on the Google account                                                                     | Known libgm edge case; ensure the intended phone is the primary paired device                                                       |
| `PhoneNotResponding` / phone-offline alert                                | Phone offline/asleep/battery-optimized                                                                    | Bring the phone online; disable battery optimization for Messages; keep on charger                                                  |
| No new messages but connected                                             | Phone offline, or RCS off on the phone                                                                    | Check phone connectivity + RCS chats enabled                                                                                        |
| Sidecar process not running                                               | Crash / disabled                                                                                          | `RcsSidecarService` auto-restarts (capped backoff); check server logs; confirm `rcsEnabled`                                         |
| Health says `rcs sidecar has not reported its loopback port yet`          | Bundled `gator-rcs` is older than bbd (never prints `GATOR_RCS_LISTENING_PORT`)                           | Rebuild and re-pin `gator-rcs` from `packages/rcs-sidecar`                                                                          |
| bbd.log shows `rcs sidecar: Failed to bind loopback listener`; health says `rcs sidecar restart is pending` or `repeatedly failed to start` | Another program (possibly another macOS account's) holds 127.0.0.1:8099                                   | Run `lsof -nP -iTCP:8099 -sTCP:LISTEN` and quit that program; RCS retries by itself (quit and reopen Gator to retry at once)        |
| Reactions from your OTHER Google surfaces look like they're from the peer | libgm can't always resolve `me` for reaction senders                                                      | Cosmetic, documented limitation                                                                                                     |

Notes:

- **History depth** is bounded by the phone's local Messages database; the server cache
  (`rcs.db`) accretes forward from the pairing day.
- **Typing is start-only** (libgm has no stop-typing wire message) and **reactions are
  full-state snapshots** the server diffs — both are libgm-level constraints, not bugs.
- **Reaction shape on the socket and webhooks:** only the six glyphs Gator sends for its classic
  tapbacks (❤️ 👍 👎 😂 ‼️ ❓) relay as classic types ("love"/"-love", …). Any other emoji relays as
  `associatedMessageType` "emoji"/"-emoji" plus `associatedMessageEmoji` (the glyph). Removing such
  an emoji also sends the classic removal ("-like", "-love", …) that older servers used for it, so
  badges relayed before the change still clear. Removals are relayed before adds.

## Corresponding Source and offline rebuild

The hosted releases retired on 2026-11-06 included `gator-rcs-corresponding-source.tar.gz` beside the
DMG; local builds make no archive (the source is this repository at the release commit, as the
dashboard's RCS page says). The archive
contains the exact tagged main-module Go source, `go.mod`, `go.sum`, the AGPL-3.0-or-later license,
build instructions, and vendored dependency source. It deliberately excludes retained binaries,
`ops/`, and `spike/`.

After extraction, use the Go patch version recorded in `SOURCE-MANIFEST.json` and run its exact
offline command from the archive root:

```bash
GOTOOLCHAIN=local GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 \
  go build -mod=vendor -trimpath -buildvcs=false -o gator-rcs .
```

`npm run check:security` performs this build from the committed source and byte-compares the result
with the tracked ARM64 sidecar (the retired workflow did the same before importing signing
credentials and attested the archive with the other release subjects). Keep the source asset available for as long as its matching binary is distributed.

## Keeping libgm current (monthly)

Google evolves the private protocol; mautrix-gmessages tracks it on a monthly release
train (tagged ~mid-month). The bridge pins a specific version. To bump:

```bash
cd packages/rcs-sidecar
go get -u go.mau.fi/mautrix-gmessages@latest   # or a specific tag, e.g. @v0.2610.0
go mod tidy
go build ./... && go vet ./...
```

Then re-run the sidecar smoke test (pair a throwaway session or reuse a live one) and
watch for changed event shapes or method signatures. If a bump changes the normalized
event/message shape, update `normalize.go` and the bbd `RcsListener`/`rcsMapping` mappers
in lockstep. The sidecar is isolated — a broken bump never takes down iMessage; just pin
back to the last-good version.

When gator-rcs next changes, also reword a comment that the release after 2.0.37 left as it was,
so that the helper binary stayed byte-identical: the comment on `report()` in
`packages/rcs-sidecar/fullsize.go` still mentions bbd's hourly own-frame summary, which that
release removed. (The comment on `TmpID` in `packages/rcs-sidecar/normalize.go`, which says libgm
echoes our tmpID back on our own message frames, is true again since Gator 2.0.51 sends UUIDs; see
"How a send links to its copy" below.)

## Architecture quick map

- **`packages/rcs-sidecar/`** — Go daemon embedding libgm (AGPL-3.0-or-later) as a separate
  supervised process over loopback HTTP with a bearer credential. Routes: pairing, `/reauth-cookies`, `/status`,
  conversations/messages, `/send`, `/send-media`, `/send-reaction`, `/mark-read`, `/typing`,
  `/media`, and the `/events` NDJSON stream. bbd sends the sidecar nothing until the child reports
  on its own stdout (`GATOR_RCS_LISTENING_PORT=<port>`) that it holds its port, and each child
  gets a new bearer.
- **`packages/bbd/src/rcs/`** — `RcsSidecarService` (spawn/health/restart supervision),
  `composeRcsControlRuntime` (wiring, and the 5-minute Firefox cookie refresh),
  `RcsListener` (single `/events` consumer → `rcs.db` cache + fanout to socket/webhook/FCM),
  `RcsSender` (outbound routing), `rcsMapping`/`rcsReactions` (RCS ↔ v1/iMessage shapes),
  `RcsCacheStore`.
- **`packages/bbd/src/api/operations/`** — `rcsOperations` (admin pairing/reauth/status),
  the RCS branches in `readOperations`, `sendOperations`, `chatOperations` and
  `messageChangeOperations` (guid prefix `RCS;-;`), and `scheduledOperations`, which refuses to
  schedule a message for an RCS chat.
- **`packages/ui/`** — the "Google Messages (RCS)" dashboard page (pairing + reauth).
- RCS rides the frozen v1 API with `RCS;-;<id>` chat guids and `service:"RCS"`, so the RN
  app serves/sends RCS through its existing pipeline; `query-messages` stays iMessage-only.

### Hidden members and Google's notices (from the release after 2.0.47)

- **Hidden members.** Google adds hidden ("fake") members to some chats. One-to-one business
  chats can carry a hidden copy of the owner, so the owner's own name showed in their titles.
  - The sidecar leaves hidden members out of `participants`, as mautrix-gmessages does. It does so
    only while at least one visible member other than the owner remains, so a chat whose other
    members are all hidden keeps them.
  - Each conversation refresh (about every 5 minutes) replaces a chat's saved member list, so
    existing chats correct themselves after the next refresh.
  - A one-to-one chat's `chatIdentifier` is its first member, so it can change too; its guid does not.
- **Google's notices.** Google sends protocol and setup notices as messages, for example "Texting
  with X (SMS/MMS)" when a one-to-one chat moves to SMS. The app showed them as texts the owner had
  sent.
  - bbd still stores them, because the catch-up sweep stops where it finds messages it already holds.
  - bbd never sends them to the app: not as a chat preview, not in a chat's message pages, and not
    as a live or recovered message event or push.
  - The list is mautrix-gmessages' `shouldIgnoreStatus`: 11 statuses hidden in one-to-one chats only,
    and 9 hidden in every chat. It lives in `packages/bbd/src/rcs/rcsHiddenNotices.ts`.
  - The server does not remove copies a phone stored before this release.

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
- Staged RCS media has a separate 12-minute pre-dispatch deadline for reading and encoding local
  bytes. Cancellation is best effort, but the sender-generation fence permanently prevents a late
  loader from reaching the sidecar. The streamed endpoint returns the fixed retryable
  `media_preparation_timeout` 503 only when the exact pre-dispatch timeout remains authoritative and
  durable idempotency cleanup succeeds. If that cleanup cannot be persisted, the non-retryable
  `idempotency_outcome_unknown` response takes precedence.
- The streamed upload route is idempotent by client `tempGuid` and shares the client-send ledger.
  Reservations are committed to an owner-only SQLite file before dispatch. In-flight,
  crash-interrupted, and ambiguous records do **not** expire; only a confirmed result receives the
  bounded replay TTL. Most confirmed sends from the app (RCS, the app's iMessage text route,
  attachments, replies, new chats and other actions) keep a 90-day replay window; only an
  iMessage text sent through `/message/text` (group chats) keeps the 15-minute default. The shared
  client-send ledger holds 65,536 entries.
  When it is full, Gator forgets the oldest confirmed sends first to make room, so a phone retrying
  a send that old could send it twice; it refuses new sends (`idempotency_capacity_exhausted`) only
  when every entry is an unfinished or unknown send. A retry therefore replays a
  confirmed/provisional acknowledgement or returns `idempotency_outcome_unknown` with
  `retryable: false` instead of sending the picture twice. A key reused for different content
  returns `409 idempotency_key_reused`.
- Each admitted RCS send receives one server-owned UUID attempt identity. BBD combines that identity
  with the logical `tempGuid` in an attempt envelope. The sidecar's `tmpID` is a fresh UUID, the
  shape the native app uses; `rcs.db` keeps the envelope it stands for in `rcs_outbound_tmp_ids`,
  bound to the pairing and conversation, and the cache resolves the id Google echoes on our own
  frames back to that envelope (see "How a send links to its copy" below). Gator 2.0.31 to 2.0.50
  sent a short Google-shaped id instead (`tmp_` and 12 random digits), which Google never echoed: on
  2026-10-28 the temporary own-frame diagnostic (in Gator 2.0.32 to 2.0.37) found no tmpID on any of
  our own frames, live or swept. If that table cannot be written, the send carries the envelope
  itself, as before, and its copy does not link (the RCS cache's health detail counts such sends,
  but no screen or log shows a health detail).
  A later frame naming the exact attempt of the same send replaces its bare stored temp id, never a
  different send's correlation. A live frame then tells the app with a push, and a reconcile sweep
  tells an app that is connected at the time; a history backfill only stores it, and the app sees it
  with the message's next update.
  - A `failed` frame whose short id this server never minted (a send made on the phone itself, or in
    another Google Messages web session) is reported under the message's own guid, so the app marks
    that message failed instead of matching nothing.
  - Google can leave its "is me" flag unset on our own frames (bbd's store already allowed for
    that in history sweeps). bbd therefore treats a frame with an outgoing status as ours: a named
    `OUTGOING_` status, or a code from 1 to 99 that arrives as digits because the helper's library
    does not know it. That is the one part of upstream's rule bbd follows: unlike upstream, it keeps
    the frame's own flag for `INCOMING_` statuses, tombstones, `STATUS_UNKNOWN` and
    `MESSAGE_DELETED`, and has no participant-id fallback. Gator 2.0.32 and 2.0.33 store such a
    frame as an incoming message; the release after 2.0.33 fixes this. That did not stop the
    duplicates, because Google did not echo the short tmpID those builds sent (see above).
  - From the release after 2.0.33, a message bbd still holds as ours stays ours, for live frames,
    history backfill and sweeps alike. On 2.0.33 and older, a later live or backfill frame without
    IsMe could flip one back to incoming (sweeps were already guarded).
  - Limits of the direction rule, left for later:
    - The listener still uses each frame's own flag, not the stored one, for its per-frame info line
      (`fromMe=`), its read-back fallback, and its send-failure and attempt checks, live and
      recovered. In practice only the send-failure check matters.
    - A later live or backfill frame without IsMe whose status is not outgoing still replaces a
      message's delivered or read status, as before. A sweep keeps the higher status; only
      `failed` ranks above it.
    - A sweep that turns an older message stored as incoming into ours, and changes nothing else,
      fixes `rcs.db` but does not tell the app; when the same write also changes its status, text
      or attempt, the app hears about it. Otherwise a row stored as incoming before the release
      after 2.0.33 reaches the app as ours only with a later live update or a chat reload.
    - A live `failed` frame of a send made elsewhere now counts as ours by its status. If it
      carries a tmpID that is neither a UUID nor Google's short shape, the failure can be reported
      under that id rather than under the message's guid; an unknown UUID or short id goes to the
      message's guid, as above. Nothing has been seen to trigger this.
    - A live or backfill `MESSAGE_DELETED` frame for a message bbd no longer holds (for example one
      retention removed) is stored as a new, empty message, incoming when it has no IsMe, and a live
      one reaches the app; sweeps skip such frames. Nothing has been seen to trigger this.
  - `rcs.db` commits with SQLite's NORMAL durability, which survives a crash of Gator but can lose
    the last commits on a power cut or kernel panic. A send made just before one can lose its tmp id
    row after the message went to Google; its copy then links to nothing (a duplicate bubble), and a
    later failure of it is not matched to its bubble.
  - Rollback: Gator 2.0.50 and older read an echoed UUID as a plain temp id (2.0.30 and older keep
    no tmp id table at all). RCS sends made in the minutes before a rollback to one of them can
    therefore show twice, and one that later fails can keep showing as sent; check those chats on the
    phone. After rolling forward, the next frame of such a send looks the saved UUID up and restores
    its attempt, as long as the older build made no unpair or re-pair.
- Each attachment from the sidecar also carries Google's id for its part of the message (`partID`,
  Google's ActionMessageID). Google can give a part a new `mediaID` later, most often when the phone
  re-uploads a picture this server sent. The part id is expected to stay the same across that
  re-upload, but upstream proves this only for received media (its media-change detection skips our
  own messages); the counts below confirm it for our own sends. `rcs.db` records which part each
  media id belongs to in `rcs_attachment_parts`, in the order this build first saw them, for the
  pairing the cache is bound to. A message then lists one picture per part, under the media id the
  part was first seen with, and a download by that name fetches the part's newest media that has its
  decryption key; a replayed frame that names an older media this build already recorded changes
  nothing. When a message gets its first part, a single picture with no recorded part joins it only
  if the frame has exactly one media, new to the store, with a part id and the same MIME type; a
  picture the message already had never takes another in. One case remains: a message with one
  picture that has no recorded part (stored by an older build, or by this build when no valid part id
  arrived or the part write failed), whose later frame brings only a different, new picture of the
  same type. The two become one attachment under the older picture's name, which then downloads the
  new picture. Rows from another pairing or of a removed message are ignored, and retention and
  unpair delete them. If a part cannot be read or written, the picture is stored and listed as
  before; a database failure that ends the whole write is reported as itself.
  - A picture the app already shows twice stays twice; only pictures sent after the upgrade show the
    fix.
  - An older Gator ignores the table and lists every stored media. After a rollback, any message
    whose picture this build merged shows a second picture as soon as the older build sends that
    message again, and the app keeps it after rolling forward. A picture whose media id changes while
    the older build runs can show twice again too, as it can when a live update goes out while the
    cache cannot be read.
  - Check it after a deploy with counts only, on a read-only copy of the owner's `rcs.db`
    (`sqlite3 -readonly`), after sending some pictures; only about 4 of 27 sent pictures ever got a
    second media id, so one sent picture showing once proves little. The first query prints two
    counts of (message, part) groups that collected more than one media id: own above 0 shows that a
    re-upload of our send kept its part (received can also come from a thumbnail giving way to the
    full picture). The second counts our own messages since the deploy that still list more than one
    picture; with single-picture sends it must be 0. Replace the deploy time (ms since 1970, UTC):

    ```sql
    SELECT 'part groups with more than one media id: own, received',
           COALESCE(SUM(m.sender_is_me = 1), 0), COALESCE(SUM(m.sender_is_me = 0), 0) FROM (
        SELECT message_id, part_id FROM rcs_attachment_parts
        WHERE provider_epoch = (SELECT v FROM rcs_meta WHERE k = 'provider_epoch')
        GROUP BY message_id, part_id HAVING COUNT(DISTINCT media_id) > 1
    ) g JOIN rcs_messages m ON m.id = g.message_id;
    SELECT 'own messages since deploy listing more than one picture', COUNT(*) FROM (
        SELECT m.id,
               (SELECT COUNT(DISTINCT p.part_id) FROM rcs_attachment_parts p
                 JOIN rcs_attachments a ON a.message_id = p.message_id AND a.media_id = p.media_id
                 WHERE p.message_id = m.id AND a.mime_type LIKE 'image/%'
                   AND p.provider_epoch = (SELECT v FROM rcs_meta WHERE k = 'provider_epoch'))
             + (SELECT COUNT(*) FROM rcs_attachments a
                 WHERE a.message_id = m.id AND a.mime_type LIKE 'image/%'
                   AND NOT EXISTS (SELECT 1 FROM rcs_attachment_parts p
                                    WHERE p.message_id = a.message_id AND p.media_id = a.media_id
                                      AND p.provider_epoch = (SELECT v FROM rcs_meta WHERE k = 'provider_epoch'))) AS listed
        FROM rcs_messages m
        WHERE m.sender_is_me = 1 AND m.ts_ms >= 1700000000000
    ) WHERE listed > 1;
    ```

- The sidecar atomically stamps each live message event with the paired
  phone's persisted destination-registration UUID as `phoneID` (with a legacy/QR source-id fallback);
  the first valid `(phoneID, messageID)` correlation is stored in `rcs.db`, so later status-only
  frames and a BBD restart retain the same attempt identity without racing `/status`.
  A re-paired phone cannot inherit an older phone's message-id correlation. Duplicate requests replay
  the existing reservation; an authoritative delivery failure releases only that exact generation,
  even if the original send promise settles later. That allows a genuine retry to reserve a new
  attempt without letting a delayed old failure evict it. Unpair pause clears both the durable cache
  rows and the listener's volatile correlation map before a new session can resume.
  The first upgraded run of a Gaia session may replace the older account source id with its physical
  destination UUID; the reconciler treats that as a phone change and performs a conservative one-time
  watermark reset/resweep rather than comparing message ids from uncertain namespaces.
- JSON attachment, contact-card, new-chat, and scheduled sends use the same fail-closed model.
  Scheduled occurrences use a separate owner-only database, so a client-selected `tempGuid` cannot
  collide with an internal scheduled-part key. If either database cannot be opened or validated at
  startup, Gator keeps running but never sends without it: sends that need `send-idempotency.db`
  are refused with 503 `idempotency_persistence_unavailable`, scheduled messages wait (they stay
  pending) while `scheduled-send-idempotency.db` is unavailable, and the `send-idempotency` row
  shows Degraded (see that row in OPERATOR_RUNBOOK.md).
- `message-send-error` carries **`retryable: true`** only for a proven pre-dispatch refusal
  (currently loopback `ECONNREFUSED`). Timeouts, resets, and sidecar HTTP errors are ambiguous:
  the send may have reached Google, so they are non-retryable and replace the provisional ack with
  an outcome-unknown tombstone for future retries.
  Synchronous RCS and iMessage/AppleScript sends similarly retain ambiguous failures. The dormant
  Private API transport code retains its historical socket-close and acknowledgement-timeout
  classification, but production starts no helper socket and cannot dispatch through that path.
  Delivery-phase `failed` frames from RcsListener also stay non-retryable.
- Attempt-aware `message-send-error` fanout reuses one DTO across authenticated socket, webhook, and
  FCM. FCM delivery requires `messages:write` and stays normal priority because it corrects message
  state rather than displaying a new-message alert. Legacy temp-only failures remain socket/webhook
  only because the app cannot safely deduplicate those copies across transports.
- Detached RCS media dispatch is limited to one maximum-size encoded payload at a time, so peak
  raw/base64/JSON memory stays at one file. A staged multipart upload waits for that slot in the
  order uploads finish staging, unless its key already has a recorded attempt (it is then answered
  from that record without waiting): at most 4 uploads wait, each for at most 40 seconds counted
  from when it joins the line, after returning their ordinary upload slot so a queued RCS file never
  holds up iMessage uploads. The wait comes before the idempotency reservation, so a refusal, a
  restart, or a client hang-up that reaches bbd (Gator's "Cancel Sending") while waiting leaves no
  record, and the upload is admitted again after its wait. A full line, the time limit, or shutdown
  (which closes the line before listeners drain) gives the same typed, retryable 503
  `rcs_dispatch_busy`, and bbd logs which one as `attachment rcs upload refused; cause=line_full`,
  `cause=wait_limit` or `cause=closed`. Because each upload's 40 seconds start when it joins the
  line, a later file of a share of large files can still be refused after waiting; Gator retries
  it. Gator's uploader stops waiting 60 seconds after it finishes sending, and a background retry
  allows 60 seconds for its whole attempt, so a long upload plus a long wait can instead end as a
  client timeout and a later retry. Retries reuse the key, so the file is still sent once. JSON RCS
  sends (attachment, contact) never wait: they get that 503 whenever the slot is taken or anyone
  waits, so while a multi-file share keeps the line busy they are refused, for roughly as long as
  its relays take. bbd does not log why such a JSON send was refused. Gator sends RCS contact cards
  this way, and its send-retry queue sends a refused contact card again later. A share of four
  documents into an RCS chat (Gator 0.1.63 against 2.0.30, 2026-10-22) sent all four in share
  order, none refused. If a
  preparation deadline or sender lifecycle transition settles the HTTP caller while a raw loader
  ignores cancellation, the route releases its ordinary upload slot and hands cleanup off without
  waiting for that loader. A lifecycle detach keeps its original lifecycle or generic response and
  is never mislabeled as a preparation timeout. The staging-byte reservation and media-dispatch
  capacity remain charged until raw work physically settles. Cleanup stays bound to the originally
  captured directory identity; a same-path replacement is never adopted or deleted. If the original
  folder cannot be removed but still passes its safety check, its staging bytes stay charged until
  the age-based cleanup deletes it. If the path no longer holds the original folder, the folder
  fails its safety check, or that hand-off to the age-based cleanup fails, the bytes are released at
  once and the folder is left to the age-based cleanup.
- Protocol envelope additions (additive, backward-compatible): statuses 409 + 413 + 503, and an
  optional `error.retryable` boolean; RCS `message-send-error` may also carry top-level
  `attemptGuid`.

**Attempt-correlation evidence boundary:** host tests prove encoding, duplicate replay, phone-scoped
sticky cache recovery, re-pair isolation, exact-generation release, authorization, and byte-identical
socket/webhook/FCM DTOs. A crash after Google accepts `/send` but before BBD persists its first
correlated message frame is still unprovable because the sidecar has no durable outbound spool or
acknowledgement containing the real message id. Correlation follows the cache's 90-day/50,000-message
retention bounds, so an exceptionally late status after its row is pruned falls back to a non-exact
socket/webhook event rather than risking cross-attempt FCM deduplication. `tmpID` rows follow the
same age and count bounds and are cleared on unpair or a new pairing. Production showed on
2026-11-06 that Google echoes the UUID `tmpID` on its copy of a text (see "How a send links to its
copy" below); a paired phone must still prove it for a picture and a captioned picture, and that the
matching FCM error reaches the app. Do not treat host mocks as that native/service evidence.

### How a send links to its copy

Google answers a send with a status only, never a message id, and its copy of our message reaches
bbd as a message of its own. Since Gator 2.0.51 that copy carries back the UUID `tmpID` the send
carried: production logged the first echo on 2026-11-06, 3 seconds after an RCS text from the
Samsung's Gator app, and that hour's counts showed the send linked by its echo and a text from
Google Messages on the phone correctly left unlinked. bbd links a copy to its send by that id alone:

- **Minting.** Every RCS send mints its UUID, and keeps the attempt envelope it stands for in
  `rcs_outbound_tmp_ids`, before its hand-off to gator-rcs: a text right before it, a file before
  its bytes are read, so even a copy that arrives while the send call is still running finds it.
  This covers texts, the first text of a new chat, JSON attachments and streamed uploads, in
  one-to-one and group chats alike. RCS has no reply path (a reply target is refused), and
  reactions carry no tmpID. gator-rcs puts the one id on the single Google request of a text, a
  file, or a file with its caption.
- **Linking.** Every frame of ours bbd stores, live, replayed, from a history backfill or a sweep,
  is looked up by its tmpID, only inside the pairing and conversation it was sent in. A copy that
  carries one of ours reaches the app with `tempGuid`, `attemptGuid` and `clientAttemptGeneration`,
  and the app swaps its sending bubble for it; a first frame that is already a failure reaches the
  app as `message-send-error` under the app's temp id. A copy of an attempt that failed and was
  retried names that attempt, never the retry. A message without one of our tmpIDs (typed in Google
  Messages on the phone, for example) stays a message of its own, whatever its words.
- **A file whose background send fails.** The app is answered as soon as a file is handed to
  gator-rcs, and the send finishes in the background. If it then fails with an unknown result (a
  502, a 504, a timeout or a lost answer) when Google's copy, carrying the tmpID, is already stored,
  bbd does not tell the app it failed: the file reached Google, and the app already shows it as
  sent. A refused connection proves the file never left, so that failure is still reported. A text
  needs none of this: its failure is the answer to the app's own request.
- **What can still show twice:** a send whose tmpID could not be kept (it carries its long attempt
  envelope instead, which Google does not carry back; the RCS cache's health detail counts such
  sends) and a copy that Google returns without the tmpID. Production proved the echo for a text.
  Pictures and captioned pictures are expected to behave the same, because gator-rcs sends them the
  same way and upstream's own bridge matches every send it makes by this id alone, but they still
  need a device check. Google returns a captioned picture as two messages, the caption and then the
  picture (device check of 2.0.38 on 2026-10-29); if both carry the tmpID, both reach the app under
  the send's ids.
- **Upgrade and rollback.** From 2.0.38 until Google's echo replaced it, bbd also linked a copy to
  its send by a fingerprint of its words and the time, in four more columns of
  `rcs_outbound_tmp_ids` and a second "caption record" row for a captioned file. The first start of
  a build without it drops those columns and caption rows; every other row stays, so the copy of a
  send made just before the upgrade still links. A rollback to one of those builds adds the columns
  back at its own start and links by words again while it runs; rolling forward drops them again.
  The hourly `rcs: send linking in the last hour` line and the one-time `rcs: Google echoed our tmp
  id` line are gone with it.
- **Checking it:** ten quick identical texts from the Samsung's Gator app each show as sent exactly
  once, and so do a picture and a picture with a caption (round 6's device check). In the owner's
  counts-only check10, the `linked=` column shows `yes` for sends from the app and `no` for a text
  sent from Google Messages on the phone.

### Large pictures: full-size requests (from the release after 2.0.34)

- Google sends a large picture (above roughly 21 KB) as a preview first. The full picture comes only
  after a client asks for it (libgm `GetFullSizeImage`), and it arrives as an update of the same
  message, under the same part. Before this release, gator-rcs dropped the preview and never asked,
  so large pictures were stored with no file. Background: `docs/RCS_FULL_SIZE_PICTURES.md`.
- gator-rcs asks once per message part per helper run, in the background:
    - always, for a new live frame;
    - for a swept, backfilled or replayed message, only when it is from the last 30 days;
    - one request at a time, at least 30 seconds apart, a waiting live request first, and at most
      30 in any rolling hour, of which at most 20 for swept, backfilled or replayed messages,
      because each request makes the phone upload one full picture. The limits start afresh with
      each helper run;
    - each request is one call with a 5-second deadline and no token-refresh retry, so it never
      delays shutdown. A request that failed, timed out or hit an auth error is asked again once,
      the next time a frame, sweep or backfill shows the part at least an hour after the failure.
- Previews are never stored or shown. When the full picture arrives, bbd counts it as a change: the
  app gets it as an update with a silent push, and a sweep reports it to the app.
- Upstream asks only for incoming and phone-sent pictures. Whether the phone answers for a picture
  sent from Gator is proven only by the device check below.
- From the release after 2.0.37, a picture sent from the app links to the server's copy (see "How a
  send links to its copy" above), so it shows once. When its full picture arrives, the server stores
  it under the same message, and the app keeps showing its own copy of the picture, so it does not
  download it. Before that, large pictures the owner sent showed twice, as small ones did, which the
  owner accepted.
- Pictures that are already lost come back only if their message is re-read, it is from the last 30
  days, and the phone still has the full image. After a deploy these re-reads can queue up to 20
  requests an hour. The re-reads are:
    - both sweeps, the daily deep sweep (the newest 50 messages of every known conversation) and the
      sweep of a conversation with new activity, which run only with `rcsReconcileEnabled` on (off by
      default);
    - a backfill page;
    - Google's replay of older messages after a reconnect.
- bbd.log gets one counts line per hour, and only in an hour when something was counted. The counts
  of the hour so far are also written when the helper stops. It is a warning, so it is there without
  `persistLogs`. The fields appear in alphabetical order:
  `rcs sidecar: RCS picture parts in the last hour; fullsize_arrived_incoming=0; fullsize_arrived_own=1; fullsize_deduped=0; fullsize_failed=0; fullsize_limited=0; fullsize_requested=1; fullsize_timed_out=0; fullsize_too_old=0; parts_full=2; parts_inline=0; parts_not_ready=0; parts_preview=1`
    - `parts_*` count the media parts of each frame by kind, so a message seen in three frames
      counts three times:
        - `full`: has a full media id;
        - `preview`: has only a preview id;
        - `inline`: carries its bytes inline, which is not supported;
        - `not_ready`: has neither id yet.
    - Request outcomes:
        - `fullsize_requested`: Google answered the request;
        - `fullsize_failed`: the request returned an error;
        - `fullsize_timed_out`: no answer came within the call deadline. Requests made during the
          reconnect that follows the first cookie refresh after a start can time out this way.
    - `fullsize_arrived_own` and `fullsize_arrived_incoming` count full pictures that arrived after
      a request, for our own messages and for other people's.
    - `fullsize_deduped` counts parts already asked about in this run.
    - `fullsize_limited` counts parts over the hourly cap or with a full queue; they are asked again
      when seen later.
    - `fullsize_too_old` counts swept or replayed parts from messages older than 30 days.
- Device check after a deploy (from the release after 2.0.37, when a picture sent from the app links
  to its copy):
    - Wait 5 minutes after the helper starts, so that one cookie refresh has run. The "Cookie
      reauth applied" line is info level, so bbd.log does not keep it by default.
    - From the Gator app, send one ~1 MB JPEG to the self-chat. It passes when it shows as one
      bubble that reaches Delivered and the counts-only check8 on `rcs.db` confirms that its message
      has a stored part (`files=` with a size above 0 and `parts=1`). The size check8 prints is the
      one Google declares in the frame and may differ from the served size; the declared size is a
      label, not a measurement. No download of this picture is expected: the app keeps showing its
      own copy, so the Caddy access log shows no GET of its attachment.
    - To check the download route as well, send one ~1 MB JPEG from Google Messages on the paired
      phone, at least 30 minutes after the last picture sent from the app in that chat (a picture's
      own copy carries no words, so it can take the record of a picture the app sent, with a
      caption or without, whose copy has not arrived). The app has no copy of it, so it downloads
      it: the Caddy access log shows a GET of
      `/api/v1/rcs/attachment/<id>/download` answered 200 with a response size above 0 and at least
      about the size of the full picture, much larger than a preview of about 21 KB. The app
      downloads by itself only when automatic downloads are on, the picture is at most 5 MiB and the
      Wi-Fi-only setting allows it; otherwise tap the picture. Print sizes in kilobytes with a
      decimal point, such as `1083.0 kB`, because a phone-number mask hides any run of 7 or more
      digits, so byte counts of 1 MB and more do not show.
    - The next counts line should show `fullsize_requested` ≥ 1 and `fullsize_arrived_own` ≥ 1
      (each large own picture whose full version arrived in that hour counts once). If
      `fullsize_requested` rises but `fullsize_arrived_own` stays 0, the phone does not send the full
      picture for our own sends.
    - If large pictures still arrive without a file while `parts_preview=0`, the preview
      explanation is wrong for them. Look at `parts_not_ready` and `parts_inline`; either one needs
      a different fix.
    - If `fullsize_failed` or `fullsize_timed_out` is above 0, look for "Phone not responding"
      lines.
- A full picture arrives under a new media id, so the app gets one silent push for it even when
  nothing new shows on screen yet. That is expected.

### Recovering idempotency capacity

Unknown/crash records deliberately consume one of 65,536 bounded client-send slots indefinitely
(scheduled sends have a separate 4,096-slot ledger). There is no automatic or public clear endpoint
because deleting an unresolved record can send the same message twice. Confirmed sends no longer
fill the ledger (Gator forgets the oldest confirmed sends first to make room), so this error now
means it is full of unfinished or unknown sends. If the server reports
`idempotency_capacity_exhausted`:

1. Stop Gator and back up `send-idempotency.db` and `scheduled-send-idempotency.db` from the daemon's
   application-data directory.
2. Correlate the affected key with Messages/Google Messages history and the originating client's
   outgoing queue. Keep any row whose delivery cannot be proved.
3. Remove a row only when delivery is proven not to have happened, or after disabling every client
   retry that could reuse it. For a scheduled key, also verify that its occurrence is already
   terminal in the scheduled-message store.
4. Restart Gator and retain the backup until normal sends have been verified.

This is intentionally an expert recovery procedure. A future operator tool should perform the same
checks rather than exposing an unsafe “clear all” button.

**Diagnosing a send failure now:** a 503 `bridge_unavailable` = sidecar child restarting
(supervisor relaunches with backoff). A 503 `media_preparation_timeout` means the 12-minute local
preparation deadline expired before dispatch and durable cleanup proved the same key safe to retry.
`idempotency_outcome_unknown` means that proof failed; do not automatically reuse that key. A
lifecycle or generic failure during staging can mean shutdown or replacement detached the HTTP
caller and is intentionally not reported as a preparation timeout. Error code 503/504 on
`message-send-error` = sidecar unreachable/wedged; 413 = the file is over Google's media cap
(permanent — don't retry the same file). The HTTP response can finish while a cancellation-ignoring
loader still retains staging and media capacity; identity-bound cleanup will not claim a same-path
replacement. `connected:false` on `/status` still means cookie/long-poll trouble → the reauth flow
above. Prod's Caddy has NO explicit timeouts/body caps configured, and its access log showed zero
`/api/v1/message` 502s — an app-visible 502 most likely originates at the zrok tunnel frontend
(backend unreachable) or a Gator restart window, not Caddy.
