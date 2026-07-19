# rcs-sidecar/ops — prod host cookie-refresh

These are the **prod-host** artifacts that keep the RCS bridge's Google auth alive
automatically (no manual cookie paste). They live here so the fix below is versioned
and testable; on the prod Mac they are deployed to the paths shown.

| Repo file | Deployed to (prod host) |
|---|---|
| `gator-rcs-refresh.py` | `~/bin/gator-rcs-refresh.py` |
| `com.gator.rcs-refresh.plist` | `~/Library/LaunchAgents/com.gator.rcs-refresh.plist` |

## What it does

The LaunchAgent runs the script on a `StartInterval` (900s / 15 min). Each run:
1. reads the Google cookies from the logged-in **Firefox** profile (`cookies.sqlite`,
   copied to dodge the WAL lock),
2. reads Gator's per-boot admin token from its process args (never on disk), and
3. `POST`s the cookies to the sidecar's `/api/v1/rcs/reauth-cookies`, which swaps the
   live cookies and reconnects — keeping the bridge `connected:true`.

Requires Firefox running with a **normal (non-private)** window logged into
messages.google.com. Healthy log line (`~/Library/Logs/gator-rcs-refresh.log`):
`reauth OK (HTTP 200) ...connected:true`.

## The token-decoy bug (fixed 2026-07-18)

Gator's command line carries **short decoy `bbd-local-auth=` fragments before the real
~64-char token**. The old extractor took the *first* match
(`grep -o 'bbd-local-auth=[a-f0-9]*' | head -1`), so it returned a 2-char decoy →
`"no Gator local-auth token"` → cookies stopped refreshing → the bridge silently went
`connected:false` and **all RCS sends failed**. The fix (`gator_local_auth_token`) takes
the **longest** `bbd-local-auth=<value>` match. Regression test:
`test_gator_rcs_refresh.py` (hermetic — mocks `ps`).

```bash
python3 test_gator_rcs_refresh.py          # or: python3 -m pytest
```

## Deploy / reload on the prod host

```bash
cp gator-rcs-refresh.py ~/bin/gator-rcs-refresh.py
cp com.gator.rcs-refresh.plist ~/Library/LaunchAgents/
launchctl bootout  gui/$(id -u)/com.gator.rcs-refresh 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.rcs-refresh.plist
python3 ~/bin/gator-rcs-refresh.py         # run once now; expect "reauth OK ... connected:true"
```
