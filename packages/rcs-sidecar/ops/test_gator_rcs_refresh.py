#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""
Tests for gator-rcs-refresh.py's token extraction.

Regression guard for the 2026-07-18 prod outage: Gator's command line carries
SHORT decoy `bbd-local-auth=` fragments *before* the real ~64-char token, so the
old `grep -o 'bbd-local-auth=[a-f0-9]*' | head -1` returned a 2-char decoy and the
reauth POST failed with "no Gator local-auth token" — the cookie scrape silently
stopped and RCS went `connected:false`. The fix picks the LONGEST match.

Hermetic: `subprocess.run` (the `ps` call) is mocked, so no live Gator is needed.
Run:  python3 test_gator_rcs_refresh.py   (or: python3 -m pytest)
"""
import importlib.util
import pathlib
from unittest import mock

# The script's filename has hyphens, so import it by path under a valid module name.
# Its body is guarded by `if __name__ == "__main__"`, so import runs no side effects.
_spec = importlib.util.spec_from_file_location(
    "gator_rcs_refresh", pathlib.Path(__file__).with_name("gator-rcs-refresh.py")
)
refresh = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(refresh)


def _ps(stdout):
    """A fake subprocess.run result carrying the given `ps` stdout."""
    return mock.Mock(stdout=stdout)


def test_picks_the_real_long_token_over_short_decoys():
    real = "a" * 64
    ps_out = (
        "  501 12345 /Applications/Gator.app/Contents/MacOS/Gator --enable-foo "
        "--bbd-local-auth=xy --some-flag=1 --bbd-local-auth=zw "
        "--bbd-local-auth=" + real + " --trailing\n"
        "  777 23456 /usr/bin/ssh bubbles@host\n"
    )
    with mock.patch.object(refresh.subprocess, "run", return_value=_ps(ps_out)):
        assert refresh.gator_local_auth_token() == real


def test_returns_empty_when_no_token_is_present():
    with mock.patch.object(refresh.subprocess, "run", return_value=_ps("no matching procs\n")):
        assert refresh.gator_local_auth_token() == ""


def test_token_is_captured_whole_even_with_symbols_and_equals():
    # The token charset is not guaranteed to be hex; the extractor must take the
    # whole non-space run (regression against the old hex-only [a-f0-9] regex).
    tok = "Ab3=x+/-_" + "Q" * 40  # long, contains '=', '+', '/', '-', '_', upper, digit
    ps_out = "1 1 Gator --bbd-local-auth=" + tok + " --next=arg\n"
    with mock.patch.object(refresh.subprocess, "run", return_value=_ps(ps_out)):
        assert refresh.gator_local_auth_token() == tok


def test_only_decoys_present_returns_the_longest_decoy_not_empty():
    # Defensive: if only short fragments exist, we still return the best available
    # rather than crashing — the reauth POST will fail loudly with a clear log instead.
    ps_out = "1 1 Gator --bbd-local-auth=xy --bbd-local-auth=abc\n"
    with mock.patch.object(refresh.subprocess, "run", return_value=_ps(ps_out)):
        assert refresh.gator_local_auth_token() == "abc"


# ---- Firefox liveness (2026-07-27) ----------------------------------------------------
#
# The user observed the Firefox page "appeared stuck". That is a real failure mode with no
# prior detection: __Secure-1PSIDTS is rotated BY Firefox (~every 10 min) and libgm cannot
# rotate it itself, so a wedged tab freezes the jar while it still looks COMPLETE — which is
# exactly why the pre-existing completeness check could never catch it.


def _cookie_db(tmpdir, rows):
    """Build a minimal Firefox cookies.sqlite with the given (name, value, lastAccessed,
    creationTime) rows, in a fake profile dir, and return the profiles glob for it."""
    import os
    import sqlite3 as _sq
    prof = os.path.join(tmpdir, "abc.default")
    os.makedirs(prof, exist_ok=True)
    db = os.path.join(prof, "cookies.sqlite")
    con = _sq.connect(db)
    con.execute(
        "CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, "
        "lastAccessed INTEGER, creationTime INTEGER)"
    )
    for name, value, la, ct in rows:
        con.execute(
            "INSERT INTO moz_cookies VALUES (?,?,?,?,?)",
            (name, value, ".google.com", la, ct),
        )
    con.commit()
    con.close()
    return os.path.join(tmpdir, "*", "cookies.sqlite")


def _rows(rotating_age_s):
    import datetime as _dt
    now_us = int(_dt.datetime.now().timestamp() * 1_000_000)
    rows = [(c, "v", now_us, now_us) for c in refresh.REQUIRED]
    if rotating_age_s is not None:
        stamp = now_us - int(rotating_age_s * 1_000_000)
        rows.append((refresh.ROTATING, "rot", stamp, stamp))
    return rows


def test_fresh_rotating_cookie_reports_a_small_age():
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        glob_pat = _cookie_db(d, _rows(120))
        with mock.patch.object(refresh, "PROFILE_GLOB", glob_pat):
            jar = refresh.read_google_cookies()
        assert jar["_rotating_age"] < 300, jar["_rotating_age"]
        assert all(c in jar for c in refresh.REQUIRED)


def test_wedged_tab_is_detected_even_though_every_required_cookie_is_present():
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        glob_pat = _cookie_db(d, _rows(refresh.STALE_AFTER_S + 600))
        with mock.patch.object(refresh, "PROFILE_GLOB", glob_pat):
            jar = refresh.read_google_cookies()
        assert jar["_rotating_age"] > refresh.STALE_AFTER_S
        # The completeness check that existed before this would have said "all good".
        assert [c for c in refresh.REQUIRED if c not in jar] == []


def test_absent_rotating_cookie_reports_no_age_rather_than_infinite_staleness():
    # A logged-out jar must not be reported as "Firefox is stuck" — that sends the user to
    # fix the wrong thing. `missing` already describes the real problem.
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        glob_pat = _cookie_db(d, _rows(None))
        with mock.patch.object(refresh, "PROFILE_GLOB", glob_pat):
            jar = refresh.read_google_cookies()
        assert jar["_rotating_age"] is None


def test_nudge_is_rate_limited_so_a_logged_out_firefox_is_not_reloaded_forever():
    import os
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        stamp = os.path.join(d, "nudge")
        open(stamp, "w").close()  # a nudge just happened
        calls = []
        with mock.patch.object(refresh, "NUDGE_STAMP", stamp), \
             mock.patch.object(refresh.subprocess, "run", side_effect=lambda *a, **k: calls.append(a)):
            refresh.nudge_firefox()
        assert calls == [], "a second nudge inside the cooldown must be suppressed"


def test_nudge_runs_when_the_cooldown_has_elapsed():
    import os
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        stamp = os.path.join(d, "nudge")
        open(stamp, "w").close()
        old = os.path.getmtime(stamp) - (refresh.NUDGE_COOLDOWN_S + 60)
        os.utime(stamp, (old, old))
        with mock.patch.object(refresh, "NUDGE_STAMP", stamp), \
             mock.patch.object(refresh.subprocess, "run",
                               return_value=mock.Mock(returncode=0, stderr="")) as run:
            refresh.nudge_firefox()
        assert run.called, "past the cooldown the tab should be reloaded"
        assert "osascript" in run.call_args[0][0][0]


if __name__ == "__main__":
    _tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in _tests:
        t()
        print(f"ok  {t.__name__}")
    print(f"\nall {len(_tests)} refresh-script tests passed")
