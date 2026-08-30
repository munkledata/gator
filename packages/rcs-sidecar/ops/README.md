# RCS scheduled refresh artifacts

These files define the optional production-host job that asks Gator to refresh its RCS Google
session every 15 minutes. They are versioned and tested here, but they are not installed or reloaded
automatically by an application build.

| Repository file | Operator-installed path |
|---|---|
| `gator-rcs-refresh.py` | `~/bin/gator-rcs-refresh.py` |
| `com.gator.rcs-refresh.plist` | `~/Library/LaunchAgents/com.gator.rcs-refresh.plist` |

## Security and data flow

The helper is intentionally credential-blind:

1. It validates and connects to the current user's
   `~/Library/Application Support/gator-server/rcs-refresh.sock` Unix socket.
2. It sends exactly `RCS-REFRESH/1` and no caller-supplied data.
3. The daemon checks the enabled/pairing policy, reads only `google.com` and true Google-subdomain
   cookies from Firefox, and either applies them to the running sidecar or stages them for recovery.
4. The daemon returns only a version, a result from a fixed vocabulary, and a `stale` boolean.

The socket's directory is owner-only (`0700`) and the socket is `0600`. The helper validates type,
owner, mode, and inode before using it. There is deliberately no process-list, HTTP, admin-token,
cookie, or fallback transport. An older daemon therefore produces a safe `unavailable` result
instead of making the helper search for a broader credential.

When the daemon reports stale Firefox cookies, the helper preserves the existing best-effort
Firefox reload. Its cooldown marker now lives under `~/Library/Caches/Gator`, with a `0700`
directory and `0600` no-follow file. Logs contain only fixed results and live in the owner's
`~/Library/Logs/gator-rcs-refresh.log` file with mode `0600`; launchd output goes to `/dev/null`.

Routine refresh requires a normal (non-private) Firefox profile signed in to
`messages.google.com`. Private windows do not persist the cookie database that the daemon reads.

## Test locally

```bash
python3 packages/rcs-sidecar/ops/test_gator_rcs_refresh.py
node --test scripts/rcs-refresh-boundary.test.mjs
```

The Python suite uses temporary local sockets and files. It does not read a real Firefox profile,
contact a daemon, or invoke AppleScript.

## Operator-controlled migration

First install and restart a Gator build that provides the owner-only socket. Then inspect the plist:
its checked-in `ProgramArguments` path targets the production account `/Users/bubbles`; change that
single argument when installing for a different account. `ProgramArguments` is an argument array,
so paths containing spaces are passed directly without shell parsing.

```bash
install -m 0700 packages/rcs-sidecar/ops/gator-rcs-refresh.py ~/bin/gator-rcs-refresh.py
install -m 0600 packages/rcs-sidecar/ops/com.gator.rcs-refresh.plist \
  ~/Library/LaunchAgents/com.gator.rcs-refresh.plist
plutil -lint ~/Library/LaunchAgents/com.gator.rcs-refresh.plist
launchctl bootout gui/$(id -u)/com.gator.rcs-refresh 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.rcs-refresh.plist
python3 ~/bin/gator-rcs-refresh.py
tail -5 ~/Library/Logs/gator-rcs-refresh.log
```

A healthy live refresh ends with `refresh result=applied stale=false` (or `staged` while the RCS
sidecar is restarting). `disabled`, `unpaired`, `missing-cookies`, and `unavailable` are safe failure
states to diagnose in the dashboard. No deployment or LaunchAgent reload is performed by the test
suite or repository changes; production verification remains an explicit operator step.
