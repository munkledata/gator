#!/usr/bin/env python3
"""
Gator RCS cookie auto-refresh.

Reads the Google session cookies from a logged-in Firefox profile and hands them to
Gator's RCS "re-authenticate" endpoint, so the RCS bridge stays connected without any
manual copy/paste. Runs on a schedule (via a LaunchAgent) and is a no-op-safe when
Firefox isn't logged in or Gator isn't running.

Requires: a NORMAL (non-private) Firefox window logged into messages.google.com, kept
open. Private windows never persist cookies to disk, so they can't be read here.
"""
import datetime
import glob
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

HOME = os.path.expanduser("~")
PROFILE_GLOB = f"{HOME}/Library/Application Support/Firefox/Profiles/*/cookies.sqlite"
GATOR = "http://127.0.0.1:1235"
LOG = f"{HOME}/Library/Logs/gator-rcs-refresh.log"
REQUIRED = ("SID", "HSID", "SSID", "APISID", "SAPISID")


def log(msg: str) -> None:
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, "a") as f:
        f.write(f"[{datetime.datetime.now():%Y-%m-%d %H:%M:%S}] {msg}\n")


def read_google_cookies() -> dict:
    """Return {name: value} for all *.google.com cookies across Firefox profiles."""
    best: dict = {}
    for db in glob.glob(PROFILE_GLOB):
        tmp = tempfile.mkdtemp()
        try:
            dst = os.path.join(tmp, "c.sqlite")
            shutil.copy(db, dst)  # copy so Firefox's live lock/WAL doesn't block us
            for ext in ("-wal", "-shm"):
                if os.path.exists(db + ext):
                    shutil.copy(db + ext, dst + ext)
            con = sqlite3.connect(dst)
            rows = con.execute(
                "SELECT name, value FROM moz_cookies WHERE host LIKE '%google.com'"
            ).fetchall()
            con.close()
            cmap = {name: value for name, value in rows}  # last write wins per name
            # Prefer the profile that actually holds the auth cookies.
            if sum(c in cmap for c in REQUIRED) > sum(c in best for c in REQUIRED):
                best = cmap
        except Exception as e:  # a locked/corrupt profile shouldn't kill the run
            log(f"skip profile {db}: {e}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    return best


def gator_local_auth_token() -> str:
    """The per-boot admin token, read from Gator's own process args (never on disk).

    Gator's command line carries SHORT decoy 'bbd-local-auth=' fragments alongside the
    real token, so grabbing the first match (head -1) returned a 2-char decoy and the
    reauth POST failed with 'no Gator local-auth token'. Match every occurrence and pick
    the LONGEST value (the real ~64-char token) — robust to ordering and token charset."""
    out = subprocess.run(
        "ps -Aww -o command",
        shell=True, capture_output=True, text=True,
    ).stdout
    tokens = re.findall(r"bbd-local-auth=(\S+)", out)
    return max(tokens, key=len) if tokens else ""


def main() -> int:
    cookies = read_google_cookies()
    if not cookies:
        log("no google cookies found — is Firefox open + logged into messages.google.com (normal window)?")
        return 1
    missing = [c for c in REQUIRED if c not in cookies]
    if missing:
        log(f"missing required cookies {missing} — Firefox not fully logged into Google")
        return 1

    token = gator_local_auth_token()
    if not token:
        log("no Gator local-auth token — is Gator running (launched from Finder)?")
        return 1

    header = "; ".join(f"{k}={v}" for k, v in cookies.items())
    body = json.dumps({"cookies": header}).encode()
    req = urllib.request.Request(
        f"{GATOR}/api/v1/rcs/reauth-cookies",
        data=body, method="POST",
        headers={"x-bbd-local-auth": token, "Content-Type": "application/json"},
    )
    try:
        resp = urllib.request.urlopen(req, timeout=25)
        payload = resp.read().decode()[:200]
        log(f"reauth OK (HTTP {resp.status}) {payload}")
        return 0
    except urllib.error.HTTPError as e:
        log(f"reauth FAILED (HTTP {e.code}): {e.read().decode()[:200]}")
        return 1
    except Exception as e:
        log(f"reauth error: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
