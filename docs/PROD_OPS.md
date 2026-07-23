# Gator prod ops runbook

Operational notes for the production Gator host — the auto-relaunch watchdog, Caddy access
logging, and the public landing page. These live **on the prod Mac**, not in the app build,
so they survive DMG reinstalls and are managed here.

**Prod host:** `bubbles@192.168.1.11` (home LAN) or `bubbles@100.88.163.43` (Tailscale —
tailnet name `bubbless-macbook-pro`, reachable from anywhere). Use the Tailscale address when
you're off the home network. First connect to a new address may need
`ssh -o StrictHostKeyChecking=accept-new`.

> **Backend port:** `localhost:1235`, **verified on this host 2026-07-17** (`lsof` shows the
> daemon LISTENing plain-HTTP on 1235 and `/api/v1/ping` answers there; nothing on 1234). Note
> this is a per-host *setting*, not the code default — a fresh install defaults `socketPort` to
> **1234** (1235 is the default TLS port in `configSchema.ts`); this prod host is configured to
> 1235.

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

| Piece | Path |
|-------|------|
| LaunchAgent | `~/Library/LaunchAgents/com.gator.watchdog.plist` |
| Script | `~/bin/gator-watchdog.sh` (versioned copy: `docs/ops/gator-watchdog.sh` in this repo) |
| Log (one line per relaunch / probe failure) | `~/Library/Logs/gator-watchdog.log` |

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
`/socket.io/*` proxy to the backend (`localhost:1235`), and `/api/v1/admin/*` returns 404. The
phone app is unaffected (it only uses `/api/*` + `/socket.io/*`).

| Piece | Path |
|-------|------|
| Landing page HTML | `~/gator-web/index.html` |
| Caddy config | `~/caddy/caddyfile.json` (the `gator.munkledata.com` route) |

**Reach the admin dashboard privately** (it's no longer on the public URL):
- open the **Gator app window** directly on the Mac, or
- tunnel over SSH/Tailscale: `ssh -L 1235:localhost:1235 bubbles@100.88.163.43`, then open
  `http://localhost:1235` in your browser.

**Revert to serving the dashboard publicly** (not recommended): restore a
`~/caddy/caddyfile.json.bak-*` backup and reload.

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
