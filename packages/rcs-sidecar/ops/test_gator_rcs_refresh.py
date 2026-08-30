#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Hermetic tests for the credential-blind RCS refresh helper."""

import importlib.util
import json
import os
import pathlib
import socket
import stat
import tempfile
import threading
import time
from unittest import mock

_spec = importlib.util.spec_from_file_location(
    "gator_rcs_refresh", pathlib.Path(__file__).with_name("gator-rcs-refresh.py")
)
refresh = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(refresh)


def _exchange(response):
    """Run one real owner-only Unix-socket exchange and return payload + request bytes."""
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        directory = os.path.join(root, "Application Support")
        os.mkdir(directory, 0o700)
        os.chmod(directory, 0o700)
        socket_path = os.path.join(directory, "refresh.sock")
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(socket_path)
        os.chmod(socket_path, 0o600)
        server.listen(1)
        received = []
        server_errors = []

        def serve():
            try:
                connection, _ = server.accept()
                with connection:
                    chunks = []
                    while True:
                        chunk = connection.recv(4_096)
                        if not chunk:
                            break
                        chunks.append(chunk)
                    received.append(b"".join(chunks))
                    try:
                        connection.sendall(response)
                    except BrokenPipeError:
                        pass
            except Exception as error:
                server_errors.append(error)
            finally:
                server.close()

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        try:
            with mock.patch.object(refresh, "SOCKET_PATH", socket_path):
                result = refresh.trigger_refresh()
        finally:
            thread.join(timeout=2)
        assert not thread.is_alive(), "test socket server did not finish"
        assert server_errors == [], server_errors
        return result, received


def _assert_protocol_error(response):
    try:
        _exchange(response)
    except refresh.RefreshProtocolError:
        return
    raise AssertionError("expected RefreshProtocolError")


def test_valid_socket_response_uses_the_exact_fixed_request():
    response = json.dumps({"version": 1, "result": "applied", "stale": True}).encode() + b"\n"
    payload, received = _exchange(response)
    assert payload == {"version": 1, "result": "applied", "stale": True}
    assert received == [refresh.REQUEST]


def test_oversized_socket_response_is_rejected():
    _assert_protocol_error(b"x" * (refresh.MAX_RESPONSE_BYTES + 1))


def test_unknown_malformed_or_extensible_responses_are_rejected():
    cases = [
        b"not-json\n",
        json.dumps({"version": 1, "result": "PRIVATE_RESULT", "stale": False}).encode(),
        json.dumps({"version": True, "result": "applied", "stale": False}).encode(),
        json.dumps({"version": 1, "result": "applied", "stale": 0}).encode(),
        json.dumps({"version": 1, "result": "applied", "stale": False, "detail": "private"}).encode(),
        b'{"version":1,"result":"applied","result":"staged","stale":false}',
    ]
    for response in cases:
        _assert_protocol_error(response)


def test_socket_validation_rejects_regular_files_and_symlinks():
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        os.chmod(root, 0o700)
        regular = os.path.join(root, "regular")
        with open(regular, "w", encoding="utf-8") as handle:
            handle.write("do-not-connect")
        os.chmod(regular, 0o600)
        link = os.path.join(root, "link")
        os.symlink(regular, link)
        for candidate in (regular, link):
            with mock.patch.object(refresh, "SOCKET_PATH", candidate):
                try:
                    refresh.trigger_refresh()
                except refresh.RefreshProtocolError:
                    pass
                else:
                    raise AssertionError("non-socket refresh path was accepted")


def test_marker_directory_and_file_are_owner_only():
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        marker = os.path.join(root, "Gator Cache", "nudge")
        with mock.patch.object(refresh, "NUDGE_STAMP", marker):
            assert refresh._record_nudge() is True
        assert stat.S_IMODE(os.stat(os.path.dirname(marker)).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(marker).st_mode) == 0o600
        assert os.stat(marker).st_uid == os.geteuid()


def test_marker_symlink_is_rejected_without_overwriting_its_target():
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        marker_dir = os.path.join(root, "cache")
        os.mkdir(marker_dir, 0o700)
        target = os.path.join(root, "victim")
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("keep-me")
        marker = os.path.join(marker_dir, "nudge")
        os.symlink(target, marker)
        with mock.patch.object(refresh, "NUDGE_STAMP", marker):
            assert refresh._record_nudge() is False
        with open(target, encoding="utf-8") as handle:
            assert handle.read() == "keep-me"


def test_firefox_nudge_is_suppressed_inside_the_cooldown():
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        marker = os.path.join(root, "cache", "nudge")
        with mock.patch.object(refresh, "NUDGE_STAMP", marker):
            assert refresh._record_nudge() is True
            with mock.patch.object(refresh.subprocess, "run") as run:
                refresh.nudge_firefox()
        run.assert_not_called()


def test_firefox_nudge_runs_after_the_cooldown_without_shell_or_output_capture():
    with tempfile.TemporaryDirectory(prefix="rcs-refresh-") as root:
        marker = os.path.join(root, "cache", "nudge")
        log_lines = []
        with mock.patch.object(refresh, "NUDGE_STAMP", marker):
            assert refresh._record_nudge() is True
            old = time.time() - refresh.NUDGE_COOLDOWN_S - 60
            os.utime(marker, (old, old))
            with mock.patch.object(refresh, "log", side_effect=log_lines.append), mock.patch.object(
                refresh.subprocess,
                "run",
                return_value=mock.Mock(returncode=0),
            ) as run:
                refresh.nudge_firefox()
        arguments, options = run.call_args
        assert arguments[0][0] == "/usr/bin/osascript"
        assert options["stdin"] is refresh.subprocess.DEVNULL
        assert options["stdout"] is refresh.subprocess.DEVNULL
        assert options["stderr"] is refresh.subprocess.DEVNULL
        assert options["check"] is False
        assert log_lines == ["firefox nudge result=applied"]


def test_main_nudges_on_stale_and_logs_only_fixed_safe_results():
    log_lines = []
    with mock.patch.object(
        refresh,
        "trigger_refresh",
        return_value={"version": 1, "result": "staged", "stale": True},
    ), mock.patch.object(refresh, "nudge_firefox") as nudge, mock.patch.object(
        refresh, "log", side_effect=log_lines.append
    ):
        assert refresh.main() == 0
    nudge.assert_called_once_with()
    assert log_lines == ["refresh result=staged stale=true"]

    private_canary = "/Users/alice/profile SID=secret bearer-token"
    log_lines = []
    with mock.patch.object(refresh, "trigger_refresh", side_effect=RuntimeError(private_canary)), mock.patch.object(
        refresh, "nudge_firefox"
    ) as nudge, mock.patch.object(refresh, "log", side_effect=log_lines.append):
        assert refresh.main() == 1
    nudge.assert_not_called()
    assert log_lines == ["refresh result=unavailable stale=false"]
    assert private_canary not in "\n".join(log_lines)


if __name__ == "__main__":
    _tests = [value for name, value in sorted(globals().items()) if name.startswith("test_") and callable(value)]
    for test_function in _tests:
        test_function()
        print("ok  {}".format(test_function.__name__))
    print("\nall {} refresh-script tests passed".format(len(_tests)))
