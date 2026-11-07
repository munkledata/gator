import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMessageBackupStatusEvent, MESSAGE_BACKUP_STRING_MAX_LENGTH } from "../src/index";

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
