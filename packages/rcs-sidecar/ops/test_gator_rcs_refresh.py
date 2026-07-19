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


if __name__ == "__main__":
    _tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in _tests:
        t()
        print(f"ok  {t.__name__}")
    print(f"\nall {len(_tests)} refresh-script tests passed")
