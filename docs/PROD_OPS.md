# Gator prod ops runbook

> **Historical, host-specific record:** this file preserves operational history for one deployment.
> It is not the generic or current release procedure, and its embedded addresses, paths, and commands
> must not be copied to another host without review. Use
> [OPERATOR_RUNBOOK.md](OPERATOR_RUNBOOK.md) for the repository-controlled install, recovery,
> containment, log-handling, and release boundaries.

Operational notes for the production Gator host — the auto-relaunch watchdog, Caddy access
logging, and the public landing page. These live **on the prod Mac**, not in the app build,
so they survive DMG reinstalls and are managed here.

**Prod host:** `bubbles@192.168.1.11` (home LAN) or `bubbles@100.88.163.43` (Tailscale —
tailnet name `bubbless-macbook-pro`, reachable from anywhere). Use the Tailscale address when
you're off the home network. First connect to a new address may need
`ssh -o StrictHostKeyChecking=accept-new`.

> **Backend port:** `localhost:1235`, **verified on this host 2026-07-17** (`lsof` shows the
> daemon LISTENing plain-HTTP on 1235 and `/api/v1/ping` answers there; nothing on 1234). Note
> this is a per-host _setting_, not the code default — a fresh install defaults `socketPort` to
> **1234** (1235 is the default TLS port in `configSchema.ts`); this prod host is configured to 1235.

---

## 1. Gator auto-relaunch watchdog

**Why it exists:** Gator has no built-in auto-start. If it quits, the user logs out, or it
crashes, it stays down until someone reopens it (this caused a multi-hour outage on 2026-07-08).
The watchdog reopens it automatically within ~30 seconds.

**What it is:** a LaunchAgent that runs a tiny script every 30 s. The script:

1. Relaunches Gator if its **process is gone** (the original behavior), and
2. Since 2026-07-23, also probes the daemon with `curl http://localhost:1235/api/v1/ping`
   (unauthenticated; 1235 is this host's configured `socketPort`, code default 1234) and
   **restarts a running-but-hung Gator** after **3 consecutive** failed probes (~90 s), so a
   momentary stall under load doesn't cause flapping. The failure counter lives in
   `/tmp/gator-watchdog.fails` (auto-resets on success and on reboot). The restart is
   TERM → wait 5 s → KILL, then kills any orphaned listener still holding port 1235 (a
   hard-killed shell can strand a hung daemon helper on the port, which would make every
   relaunch fail to bind) before reopening the app.

Verified 2026-07-23 by `SIGSTOP`-ing the daemon helper on prod: the watchdog logged 3 probe
failures and restored a healthy daemon.

| Piece                                       | Path                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| LaunchAgent                                 | `~/Library/LaunchAgents/com.gator.watchdog.plist`                                                                  |
| Script                                      | `~/bin/gator-watchdog.sh` (historical host file; the repository path is now a quarantined, non-installable marker) |
| Log (one line per relaunch / probe failure) | `~/Library/Logs/gator-watchdog.log`                                                                                |

**Check it's active:**

```bash
launchctl print gui/$(id -u)/com.gator.watchdog | grep -E "state|run interval"
tail ~/Library/Logs/gator-watchdog.log      # see when it last relaunched Gator
```

**Disable it — temporarily (until next login):**

```bash
launchctl bootout gui/$(id -u)/com.gator.watchdog
```

**Disable it — permanently** (bootout + remove the plist so it doesn't reload at login):

```bash
launchctl bootout gui/$(id -u)/com.gator.watchdog 2>/dev/null
rm ~/Library/LaunchAgents/com.gator.watchdog.plist
# optional: rm ~/bin/gator-watchdog.sh
```

**Re-enable it:**

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.watchdog.plist
```

**Change how often it checks:** edit `StartInterval` (seconds) in the plist, then bootout +
bootstrap (above).

**Test the hung-daemon path** (causes ~2 min of downtime — the point is to watch the recovery):
`kill -STOP` the daemon helper (the PID listening on 1235, via `lsof -nP -iTCP:1235 -sTCP:LISTEN`),
then watch `~/Library/Logs/gator-watchdog.log` — expect three "daemon ping failed (n/3)" lines
followed by a restart line, and a healthy ping within ~2.5 min.

---

## 2. Caddy access logging

**Why it exists:** to record every web request that reaches the server (Caddy previously kept
no access log, so there was no way to tell whether anyone hit the exposed dashboard).

**Where the log is:** `~/caddy/logs/access.log` — one JSON line per request, auto-rotated
(10 MB per file, 10 files kept, 90 days). Caddy's own operational log stays in
`~/caddy/logs/caddy.err.log` (access requests are excluded from it).

**Read it:**

```bash
tail -f ~/caddy/logs/access.log                       # live
```

```bash
# who is hitting the server, by source IP (most frequent first)
grep -o '"remote_ip":"[^"]*"' ~/caddy/logs/access.log | sort | uniq -c | sort -rn
```

Your own traffic looks like: LAN `192.168.1.x`, Tailscale `100.x.x.x`, loopback `127.0.0.1`/`::1`
(and `192.168.1.1` is the router when the Mac reaches its own public domain). **Anything else is
an outside visitor.**

**How it's configured:** in the Caddy JSON config `~/caddy/caddyfile.json` —

- the `munkledata` server has `"logs": {}` (turns on access logging), and
- a top-level `"logging"` block routes the `http.log.access` logger to the file above and
  excludes it from the default (stderr) log.

**Disable it:** remove the `"logging"` block **and** the server's `"logs": {}` from
`~/caddy/caddyfile.json`, then reload (see the reload cheatsheet). Config backups are saved as
`~/caddy/caddyfile.json.bak-*`.

---

## 3. Public landing page (dashboard no longer exposed)

**What changed:** `gator.munkledata.com` used to serve the full admin dashboard to the internet.
Now it serves a static landing page for `/` and every non-API path; only `/api/*` and
`/socket.io/*` proxy to the backend (`localhost:1235`). The phone app is unaffected (it only uses
`/api/*` + `/socket.io/*`).

> **Correction (2026-07-30):** this section previously claimed "`/api/v1/admin/*` returns 404".
> That is **not** what the edge config does. It still forwards two historical paths above the 404
> rule, although the daemon no longer implements the command dispatcher:
>
> | Route                        | Public?                       |
> | ---------------------------- | ----------------------------- |
> | `POST /api/v1/admin/command` | proxied, then returns **404** |
> | `GET /api/v1/admin/status`   | **proxied to :1235**          |
> | any other `/api/v1/admin/*`  | static 404                    |
>
> `GET /api/v1/admin/status` remains password-authenticated. First-class `/api/v1/admin/*`
> operations enforce their own authentication and local-admin policy; do not rely on the edge
> path filter as the admin boundary.
>
> **The edge filter is path-only and cannot be the whole defence.** Every operation is also
> published as a Socket.IO event under `/socket.io/*`, which Caddy _does_ forward. As of
> 2026-07-30 the daemon no longer mounts any `/api/v1/admin/` operation as a socket event
> (`ADMIN_PATH_PREFIX` in `packages/bbd/src/api/socketAdapter.ts`), which is what makes the edge
> rule meaningful. See `SECURITY_AUDIT_2026-07-30.md` finding #2.

| Piece             | Path                                                        |
| ----------------- | ----------------------------------------------------------- |
| Landing page HTML | `~/gator-web/index.html`                                    |
| Caddy config      | `~/caddy/caddyfile.json` (the `gator.munkledata.com` route) |

**Reach the admin dashboard privately** (it's no longer on the public URL):

- open the **Gator app window** directly on the Mac, or
- share the Mac's screen (for example macOS Screen Sharing over Tailscale) and use the Gator window
  there. A browser tunnel to port 1235 does not work: the dashboard signs in only inside the Gator
  window (it has no login page), so a plain browser cannot load its data.

**Revert to serving the dashboard publicly** (not recommended): restore a
`~/caddy/caddyfile.json.bak-*` backup and reload.

### Parallel staging endpoint (2026-09-13)

`https://gator-next.munkledata.com` is a separate validation endpoint for the Gator running on
`munkles-macbook-pro`. It leaves `gator.munkledata.com` and the production Gator on this host
unchanged. The staging route applies the same public path restrictions as production, but proxies
the allowed API and Socket.IO paths to Caddy's loopback-only `127.0.0.1:2284` upstream. The local
LaunchAgent at
`/Users/munkle/Library/LaunchAgents/com.munkledata.gator-caddy-tunnel.plist` maintains an SSH reverse
forward from that Caddy-host listener to Gator's loopback-only `127.0.0.1:1234` listener. Gator is not
directly bound to the LAN or Tailscale interface.

The revised route passed Caddy JSON validation and reload, and the remote loopback listener answered
through the reverse forward. Public TLS and `/api/v1/ping` returned 200, the public root continued to
serve the static landing page rather than Gator's private dashboard, authenticated API requests and
Socket.IO upgrades succeeded from the Samsung, and the admin-path filter remained in place. The
bounded Caddy access-log evidence contained no credential query marker or unredacted Authorization
header. This endpoint depends on the staging Mac, its Gator app, the private SSH path, and the local
tunnel LaunchAgent remaining healthy.

**Home-network transport update (2026-10-03):** The local tunnel now connects to
`bubbles@192.168.1.11`, the verified home-network address of the same remote Mac. Its existing SSH
host key matches the previously trusted Tailscale target. Only the SSH destination changed;
strict host-key checking and the loopback-only `127.0.0.1:2284:127.0.0.1:1234` forwarding remain.
Tailscale stays off, as selected by the owner while at home. The public ping returned **200** and
unauthenticated server-info returned **401** after reloading only the tunnel job. The remote
forward was confirmed listening on `127.0.0.1:2284`, and Gator's local listener process did not
change. This address requires home-network reachability; away-from-home access must use an
available, verified route rather than silently enabling Tailscale's saved exit-node setting.
The previous local tunnel plist and verification receipt are retained in
`../gator-mac-prebuild-checks-2026-10-03-q1xfzw6e/`, relative to the repository root.

The exact pre-SSH-tunnel Caddy rollback copy is
`/Users/bubbles/caddy/caddyfile.json.pre-gator-ssh-tunnel-20260913-final`. During rollback, restore
and reload that Caddy configuration **before** stopping or unloading the local tunnel LaunchAgent;
otherwise Caddy will continue sending requests to a listener that has disappeared. Confirm Caddy no
longer targets `127.0.0.1:2284`, then boot out the exact local LaunchAgent label and remove its plist
only if the tunnel is being retired permanently. The rollback copy restores the earlier upstream
configuration, whose reachability must be verified separately before it is relied upon.

---

## 4. Rotating the server password

**Rotate whenever the password may have been exposed.** Reusable query credentials were permanently
removed on **2026-09-13**. The former `BBD_LEGACY_QUERY_AUTH` setting is no longer read or forwarded,
so it cannot restore the retired behavior. Older builds could accept the credential as a URL query
parameter (`?password=` / `?guid=` / `?token=`), and Caddy logs full request URIs. A legacy client
using that form wrote the live password into `~/caddy/logs/access.log` on every request. That is
exactly how it leaked in July 2026 (16,690 plaintext copies across the access archives and
`caddy.err.log`).

Every new password save requires at least 15 Unicode characters because this password is a single
authentication factor. Prefer a long generated value or passphrase and do not add predictable
character substitutions merely to satisfy composition rules. An existing shorter password remains
usable after upgrade, but it cannot be replaced by another value below the current minimum. See
[NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html) for the current single-factor
password requirements.

The authenticated `server-info` response retains `legacy_query_auth: false` and reports
`legacy_query_auth_removal_date: "2026-09-13"` for client compatibility. Retire any client that still
tries query authentication rather than weakening the server to accommodate it.

Short-lived `downloadGrant` URLs are safer than putting the reusable server password in a URL, but
they are still credentials. A grant is a relative URL scoped to one resource for at most 120
seconds, and may be replayed for `GET`, `HEAD`, or range reads until expiry. A Gator restart or
server-password rotation invalidates it early. Never share the URL, and redact the `downloadGrant`
query value from Caddy, proxy, and support logs. Clients should mint grants through authenticated
`POST /api/v1/download-grants` using HTTP Bearer or Socket.IO handshake auth.

**Check whether the current password is in the logs:**

```bash
ssh bubbles@100.88.163.43 'cd ~/caddy/logs; { gzcat access*.gz; cat access.log caddy.err.log; } \
  | grep -c "guid=\|password=\|token=\|downloadGrant="'
```

> Use **`gzcat`**, not `zcat` — on macOS `zcat` expects `.Z` and fails on `.gz` (silently producing
> nothing, which will make a scrub look like it succeeded when it did nothing).

**Rotate it** from the local Gator dashboard on the Mac under **Settings → Connection**, then use
**Save password** and confirm the setting updated. Do not try to recover the local admin capability
from `ps` or the process environment: production transfers it once over a private in-process channel
and intentionally never places it in arguments or environment variables.

On current dashboard-backed builds, the durable save immediately changes new HTTP authentication,
disconnects every existing Socket.IO session admitted by the old shared password across all active
listeners, and invalidates outstanding short-lived download grants. Scoped device-credential
sessions use independent credentials and are not disconnected by a shared-password rotation; review
and revoke those credentials separately when the incident scope requires it.

**Then verify the old one is actually dead:**

```bash
curl -s -o /dev/null -w "old: %{http_code}\n" -H "Authorization: Bearer <OLD>" \
  https://gator.munkledata.com/api/v1/server/info    # want 401
curl -s -o /dev/null -w "new: %{http_code}\n" -H "Authorization: Bearer <NEW>" \
  https://gator.munkledata.com/api/v1/server/info    # want 200
```

Use the `Authorization` header for these checks, never `?password=` — Caddy redacts the header but
logs the query string.

Run the verification immediately after the save. If an old shared-password Socket.IO client remains
connected, treat the installed build as old or unverified: restart Gator to close every session and
investigate before restoring public access. A restart is also a reasonable defense-in-depth step for
a credential-exposure incident, but current source no longer relies on it for ordinary rotation.

**Scrub the old password from the logs afterwards** (rotate first — otherwise you destroy the
evidence while the credential is still live):

```bash
# guard the replace: refuse unless the result is non-empty AND lost exactly the matching lines
printf 'OLD-PASSWORD\n' > /tmp/.pat && chmod 600 /tmp/.pat
for f in ~/caddy/logs/access*.gz; do
  hits=$(gzcat "$f" | grep -c -F -f /tmp/.pat); [ "$hits" -eq 0 ] && continue
  before=$(gzcat "$f" | wc -l); gzcat "$f" | grep -v -F -f /tmp/.pat | gzip > "$f.clean"
  after=$(gzcat "$f.clean" | wc -l)
  [ "$after" -gt 0 ] && [ "$after" -eq $((before - hits)) ] && mv "$f.clean" "$f" || rm -f "$f.clean"
done
# caddy.err.log: truncate-in-place keeps Caddy's open file descriptor valid
grep -v -F -f /tmp/.pat ~/caddy/logs/caddy.err.log > /tmp/.e && cat /tmp/.e > ~/caddy/logs/caddy.err.log
rm -f /tmp/.e /tmp/.pat
```

---

## 5. Secrets at rest (how the FCM key is stored)

**The macOS Keychain cannot hold a secret larger than 96 bytes.** `security` reads the `-w` value
with `getpass(3)`, which caps at 128 characters, discards the rest, and **still exits 0** — so an
oversized write reports success while storing a truncated prefix. Measured:

| raw bytes | base64 | exit | read back                   |
| --------- | ------ | ---- | --------------------------- |
| 96        | 128    | 0    | 96 — intact                 |
| 97        | 132    | 0    | **96 — silently truncated** |
| 1704      | 2272   | 0    | **96 — silently truncated** |

So since 2.0.14: **the Keychain holds one 32-byte data key; `config.db` holds the ciphertext.**
Secrets are AES-256-GCM envelopes in a `secrets` row, separate from the config blob.

```bash
# what is stored (values are ciphertext; nothing sensitive is printed)
ssh bubbles@100.88.163.43 'python3 -c "
import sqlite3,json,os
p=os.path.expanduser(\"~/Library/Application Support/gator-server/config.db\")
rows=dict(sqlite3.connect(\"file:%s?mode=ro\"%p,uri=True).execute(\"select key,value from config\"))
print(sorted(json.loads(rows.get(\"secrets\",\"{}\"))))"'

# there must be NO plaintext key on disk
ssh bubbles@100.88.163.43 'cd ~/Library/Application\ Support/gator-server; \
  cat config.db config.db-wal config.db-shm | strings | grep -c "BEGIN PRIVATE KEY"'   # want 0
```

**If you ever see a non-zero count**, the plaintext is lingering in stale pages. Purge it with the
daemon STOPPED (a VACUUM in WAL mode needs a checkpoint _after_ it, or the main file keeps the old
bytes — this was a real bug fixed in 2.0.15):

```bash
osascript -e 'quit app "Gator"'      # stop first, then:
sqlite3 ~/Library/Application\ Support/gator-server/config.db \
  "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"
chmod 600 ~/Library/Application\ Support/gator-server/config.db*
open -a Gator
```

> **Never delete the `__bbd_secrets_data_key__` Keychain item.** Every envelope is encrypted under
> it. Losing it does not destroy the secrets — the daemon reports them unavailable and leaves the
> ciphertext untouched — but they are unreadable until the key is restored.

---

## Caddy reload cheatsheet

Caddy's TLS uses a Cloudflare token from `~/caddy/.env`, so you must load that env before
validating/reloading or TLS provisioning fails:

```bash
set -a; . ~/caddy/.env; set +a
CADDY=~/caddy/caddy_darwin_arm64_custom
"$CADDY" validate --config ~/caddy/caddyfile.json    # check before applying
"$CADDY" reload   --config ~/caddy/caddyfile.json    # graceful, no dropped connections
```

Caddy runs under the `com.munkledata.caddy` LaunchAgent. The config is native JSON — edits with
`plutil`/Python must keep it valid JSON, and temp files must end in `.json` (or `validate`
mis-parses them as Caddyfile syntax).
