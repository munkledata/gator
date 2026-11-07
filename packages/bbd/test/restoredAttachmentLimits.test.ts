import assert from "node:assert/strict";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import {
    DEFAULT_STAGING_QUOTA_BYTES,
    DEFAULT_UPLOAD_TIMEOUT_MS,
    stagingSweepAgeMsForUploadTimeout
} from "../src/api/uploadStaging";
import { createConsoleLogger } from "../src/core/logger";
import {
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES
} from "../src/private-api/restoredAttachmentTypes";

// The owner's Nov 2026 decision: iMessage files of up to 1000 MiB through the FP-006 multi-file route.
const ctx = { logger: createConsoleLogger("restored-attachment-limits", { level: "fatal" }) };
const MIB = 1024 * 1024;
const MINUTE = 60 * 1000;

async function serverInfo(supportsIMessageRestoredFeature?: () => boolean): Promise<Record<string, unknown>> {
    const op = buildCoreOperations({
        configStore: {
            getConfig: () => ({
                enablePrivateApi: false,
                tunnelProvider: "none",
                rcsEnabled: false,
                errorLogIngestionEnabled: false
            })
        } as never,
        configService: {
            snapshot: () => {
                throw new Error("server-info must not read the config snapshot operation");
            }
        },
        version: "1.0.0",
        ...(supportsIMessageRestoredFeature ? { supportsIMessageRestoredFeature } : {})
    }).find(o => o.name === "server-info");
    assert.ok(op);
    const result = await executeOperation(op, { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.data as Record<string, unknown>;
}

test("the multi-file iMessage route takes 1000 MiB per file and 1000 MiB per message", () => {
    assert.equal(IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES, 1000 * MIB);
    assert.equal(IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES, 1000 * MIB);
});

test("server-info states both limits in bytes, whether or not the FP-006 switches are on", async () => {
    for (const gate of [undefined, () => false, () => true]) {
        const info = await serverInfo(gate);
        assert.equal(info.imessage_restored_attachment_max_file_bytes, 1_048_576_000);
        assert.equal(info.imessage_restored_attachment_max_total_bytes, 1_048_576_000);
    }
});

test("a 1000 MiB upload gets 60 minutes, and Messages gets 65 minutes after the hand-off", () => {
    // 1000 MiB in 60 minutes needs about 2.3 Mbit/s from the phone.
    assert.equal(DEFAULT_UPLOAD_TIMEOUT_MS, 60 * MINUTE);
    assert.ok((1000 * MIB * 8) / (DEFAULT_UPLOAD_TIMEOUT_MS / 1000) < 2.4e6);
    // The staged file stays this long after the hand-off, so imagent can upload it to Apple.
    assert.equal(stagingSweepAgeMsForUploadTimeout(DEFAULT_UPLOAD_TIMEOUT_MS), 65 * MINUTE);
});

test("staging has room for several 1000 MiB sends that are still waiting for Messages", () => {
    assert.equal(DEFAULT_STAGING_QUOTA_BYTES, 8 * 1024 * MIB);
    assert.ok(DEFAULT_STAGING_QUOTA_BYTES >= 8 * IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES);
});
