import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMessageBackupStatusEvent, parseNewLogEvent, MESSAGE_BACKUP_STRING_MAX_LENGTH } from "../src/index";

test("log text permits empty messages while preserving the UTF-8 byte bound", () => {
    for (const message of ["", "x", "x".repeat(16 * 1024), "é".repeat(8 * 1024)]) {
        assert.deepEqual(parseNewLogEvent({ message, type: "info" }), { message, type: "info" });
    }
    for (const message of ["x".repeat(16 * 1024 + 1), "é".repeat(8 * 1024 + 1), null, false, 1]) {
        assert.equal(parseNewLogEvent({ message, type: "info" }), null);
    }
    assert.equal(parseNewLogEvent({ message: "", type: "" }), null, "log type remains nonempty");
});
test("backup success events preserve an empty bounded snapshot label without weakening run identity", () => {
    const event = {
        state: "success",
        runId: "run-1",
        trigger: "manual",
        finishedAt: 1,
        snapshotName: "",
        snapshotBytes: 0,
        chatsExported: 0,
        chatsSkipped: 0,
        attachmentsCopied: 0,
        attachmentsMissing: 0,
        bytesCopied: 0
    };
    assert.deepEqual(JSON.parse(JSON.stringify(parseMessageBackupStatusEvent(event))), event);
    assert.equal(
        parseMessageBackupStatusEvent({ ...event, snapshotName: "x".repeat(MESSAGE_BACKUP_STRING_MAX_LENGTH + 1) }),
        null
    );
    assert.equal(parseMessageBackupStatusEvent({ ...event, runId: "" }), null);
});
