#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Ask the local Gator daemon to refresh RCS credentials.

This scheduled helper is deliberately credential-blind. It sends one fixed request to an
owner-only Unix socket and accepts one small, fixed-shape result. The Gator daemon—not this
process—reads Firefox, builds the cookie header, and talks to the RCS sidecar.
"""

import datetime
import json
import os
import socket
import stat
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
SOCKET_PATH = os.path.join(HOME, "Library", "Application Support", "gator-server", "rcs-refresh.sock")
LOG = os.path.join(HOME, "Library", "Logs", "gator-rcs-refresh.log")
NUDGE_STAMP = os.path.join(HOME, "Library", "Caches", "Gator", "rcs-firefox-nudge")

REQUEST = b"RCS-REFRESH/1\n"
RESPONSE_VERSION = 1
MAX_RESPONSE_BYTES = 1_024
SOCKET_TIMEOUT_S = 70
NUDGE_COOLDOWN_S = 30 * 60
MAX_LOG_BYTES = 1024 * 1024

RESULTS = frozenset(
    (
        "applied",
        "staged",
        "disabled",
        "unpaired",
        "missing-cookies",
        "unavailable",
        "busy",
        "invalid-request",
        "shutting-down",
    )
)
SUCCESS_RESULTS = frozenset(("applied", "staged"))


class RefreshProtocolError(Exception):
    """Internal fixed-protocol failure. Its prose is never written to logs."""


def _current_uid():
    if not hasattr(os, "geteuid"):
        raise RefreshProtocolError("ownership checks unavailable")
    return os.geteuid()


def _no_follow_flags(flags):
    no_follow = getattr(os, "O_NOFOLLOW", None)
    if no_follow is None:
        raise RefreshProtocolError("no-follow file opens unavailable")
    return flags | no_follow | getattr(os, "O_CLOEXEC", 0)


def _same_identity(left, right):
    return left.st_dev == right.st_dev and left.st_ino == right.st_ino


def _assert_owned_directory(info, private):
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != _current_uid():
        raise RefreshProtocolError("directory ownership rejected")
    if private and stat.S_IMODE(info.st_mode) != 0o700:
        raise RefreshProtocolError("directory mode rejected")


def _assert_owned_file(info):
    if not stat.S_ISREG(info.st_mode) or info.st_uid != _current_uid() or info.st_nlink != 1:
        raise RefreshProtocolError("file ownership rejected")


def _open_verified_directory(directory, create=False, private=False):
    if create:
        os.makedirs(directory, mode=0o700, exist_ok=True)
    before = os.lstat(directory)
    _assert_owned_directory(before, False)
    descriptor = os.open(
        directory,
        _no_follow_flags(os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)),
    )
    try:
        opened = os.fstat(descriptor)
        after = os.lstat(directory)
        _assert_owned_directory(opened, False)
        _assert_owned_directory(after, False)
        if not _same_identity(before, opened) or not _same_identity(opened, after):
            raise RefreshProtocolError("directory identity changed")
        if private:
            os.fchmod(descriptor, 0o700)
            _assert_owned_directory(os.fstat(descriptor), True)
        return descriptor
    except Exception:
        os.close(descriptor)
        raise


def log(message):
    """Append one internally-generated line without following a planted log symlink."""
    descriptor = None
    directory_descriptor = None
    try:
        directory = os.path.dirname(LOG)
        directory_descriptor = _open_verified_directory(directory, create=True)
        descriptor = os.open(
            os.path.basename(LOG),
            _no_follow_flags(os.O_WRONLY | os.O_APPEND | os.O_CREAT),
            0o600,
            dir_fd=directory_descriptor,
        )
        info = os.fstat(descriptor)
        _assert_owned_file(info)
        os.fchmod(descriptor, 0o600)
        if info.st_size > MAX_LOG_BYTES:
            os.ftruncate(descriptor, 0)
        stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        os.write(descriptor, "[{}] {}\n".format(stamp, message).encode("utf-8", "strict"))
    except Exception:
        # launchd captures no output. Logging is best-effort and never weakens the refresh boundary.
        pass
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if directory_descriptor is not None:
            os.close(directory_descriptor)


def _validated_socket_identity(socket_path):
    directory = os.path.dirname(socket_path)
    directory_descriptor = _open_verified_directory(directory, private=True)
    try:
        before = os.lstat(socket_path)
        if (
            not stat.S_ISSOCK(before.st_mode)
            or before.st_uid != _current_uid()
            or stat.S_IMODE(before.st_mode) != 0o600
        ):
            raise RefreshProtocolError("socket ownership rejected")
        return before
    finally:
        os.close(directory_descriptor)


def _unique_json_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise RefreshProtocolError("duplicate response field rejected")
        value[key] = item
    return value


def _validate_response(raw):
    try:
        payload = json.loads(
            raw.decode("utf-8", "strict"),
            object_pairs_hook=_unique_json_object,
        )
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RefreshProtocolError("response encoding rejected") from error
    if not isinstance(payload, dict) or set(payload) != {"version", "result", "stale"}:
        raise RefreshProtocolError("response shape rejected")
    if type(payload["version"]) is not int or payload["version"] != RESPONSE_VERSION:
        raise RefreshProtocolError("response version rejected")
    if not isinstance(payload["result"], str) or payload["result"] not in RESULTS:
        raise RefreshProtocolError("response value rejected")
    if type(payload["stale"]) is not bool:
        raise RefreshProtocolError("response stale flag rejected")
    return payload


def trigger_refresh():
    """Send the fixed request and return a validated fixed-vocabulary response."""
    before = _validated_socket_identity(SOCKET_PATH)
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        client.settimeout(SOCKET_TIMEOUT_S)
        client.connect(SOCKET_PATH)
        after = os.lstat(SOCKET_PATH)
        if not _same_identity(before, after):
            raise RefreshProtocolError("socket identity changed")
        client.sendall(REQUEST)
        client.shutdown(socket.SHUT_WR)
        chunks = []
        total = 0
        while True:
            chunk = client.recv(min(4_096, MAX_RESPONSE_BYTES + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > MAX_RESPONSE_BYTES:
                raise RefreshProtocolError("response too large")
        return _validate_response(b"".join(chunks))
    finally:
        client.close()


def _marker_age_seconds():
    directory = os.path.dirname(NUDGE_STAMP)
    directory_descriptor = _open_verified_directory(directory, create=True, private=True)
    descriptor = None
    try:
        try:
            descriptor = os.open(
                os.path.basename(NUDGE_STAMP),
                _no_follow_flags(os.O_RDONLY),
                dir_fd=directory_descriptor,
            )
        except FileNotFoundError:
            return None
        info = os.fstat(descriptor)
        _assert_owned_file(info)
        os.fchmod(descriptor, 0o600)
        info = os.fstat(descriptor)
        if stat.S_IMODE(info.st_mode) != 0o600:
            raise RefreshProtocolError("marker mode rejected")
        return max(0, time.time() - info.st_mtime)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        os.close(directory_descriptor)


def _record_nudge():
    directory = os.path.dirname(NUDGE_STAMP)
    directory_descriptor = _open_verified_directory(directory, create=True, private=True)
    descriptor = None
    try:
        descriptor = os.open(
            os.path.basename(NUDGE_STAMP),
            _no_follow_flags(os.O_WRONLY | os.O_CREAT),
            0o600,
            dir_fd=directory_descriptor,
        )
        info = os.fstat(descriptor)
        _assert_owned_file(info)
        os.fchmod(descriptor, 0o600)
        os.utime(descriptor, None)
        return True
    except Exception:
        return False
    finally:
        if descriptor is not None:
            os.close(descriptor)
        os.close(directory_descriptor)


def nudge_firefox():
    """Rate-limited, best-effort reload of Firefox's front tab after bbd reports staleness."""
    try:
        age = _marker_age_seconds()
    except Exception:
        log("firefox nudge result=unavailable")
        return
    if age is not None and age < NUDGE_COOLDOWN_S:
        return
    try:
        recorded = _record_nudge()
    except Exception:
        recorded = False
    if not recorded:
        log("firefox nudge result=unavailable")
        return

    script = (
        'tell application "System Events" to tell process "Firefox" '
        'to keystroke "r" using command down'
    )
    try:
        result = subprocess.run(
            ["/usr/bin/osascript", "-e", script],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=False,
        )
        log("firefox nudge result={}".format("applied" if result.returncode == 0 else "unavailable"))
    except Exception:
        log("firefox nudge result=unavailable")


def main():
    try:
        outcome = trigger_refresh()
    except Exception:
        outcome = {"result": "unavailable", "stale": False}

    if outcome["stale"]:
        nudge_firefox()
    log(
        "refresh result={} stale={}".format(
            outcome["result"],
            "true" if outcome["stale"] else "false",
        )
    )
    return 0 if outcome["result"] in SUCCESS_RESULTS else 1


if __name__ == "__main__":
    sys.exit(main())
