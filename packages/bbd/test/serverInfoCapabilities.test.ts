import { test } from "node:test";
import assert from "node:assert/strict";
import { executeOperation } from "../src/api/execute";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { createConsoleLogger } from "../src/core/logger";
import { IMESSAGE_RESTORED_FEATURES } from "../src/private-api/IMessageRestoredFeatures";

const EPOCH = `gpe1_${Buffer.alloc(32, 7).toString("base64url")}`;

async function serverInfo(deps: Record<string, unknown>, rcsEnabled = false): Promise<Record<string, unknown>> {
    const op = buildCoreOperations({
        configStore: {
            getConfig: () => ({
                enablePrivateApi: false,
                tunnelProvider: "none",
                rcsEnabled,
                errorLogIngestionEnabled: false
            })
        } as never,
        configService: {
            snapshot: () => {
                throw new Error("server-info must not read the config snapshot operation");
            }
        },
        version: "1.0.0",
        ...deps
    }).find(o => o.name === "server-info");
    assert.ok(op);
    const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };
    const result = await executeOperation(op, { input: {}, credential: "pw" }, ctx, { password: "pw" });
    return result.data as Record<string, unknown>;
}

test("server-info capabilities are all closed when nothing is live", async () => {
    const info = await serverInfo({});
    assert.deepEqual(info.capabilities, {
        imessage: { helper: false, files: false, extended: false },
        rcs: { available: false, epoch: null, send_attempt_ownership: false }
    });
});

test("server-info capabilities mirror the live state the per-feature switches report", async () => {
    const info = await serverInfo(
        {
            supportsIMessageNewChat: () => true,
            supportsIMessageReactions: () => true,
            supportsIMessageAttachmentUpload: () => true,
            supportsIMessageRestoredFeature: () => true,
            rcsAvailable: () => true,
            rcsProviderEpoch: () => EPOCH,
            supportsRcsSendAttemptOwnership: () => true
        },
        true
    );
    assert.deepEqual(info.capabilities, {
        imessage: { helper: true, files: true, extended: true },
        rcs: { available: true, epoch: EPOCH, send_attempt_ownership: true }
    });
    // The compact fields must agree with the switches they stand in for.
    assert.equal(info.supports_imessage_new_chat, true);
    assert.equal(info.supports_imessage_reactions, true);
    assert.equal(info.supports_imessage_attachment_upload, true);
    for (const feature of IMESSAGE_RESTORED_FEATURES) assert.equal(info[feature], true);
    assert.equal(info.rcs, true);
    assert.equal(info.rcs_provider_epoch, EPOCH);
});

test("a throwing probe reads as closed, and RCS stays closed while the operator has it off", async () => {
    const boom = (): never => {
        throw new Error("probe failed");
    };
    const info = await serverInfo({
        supportsIMessageNewChat: boom,
        supportsIMessageAttachmentUpload: boom,
        supportsIMessageRestoredFeature: boom,
        rcsAvailable: () => true,
        rcsProviderEpoch: boom,
        supportsRcsSendAttemptOwnership: boom
    });
    assert.deepEqual(info.capabilities, {
        imessage: { helper: false, files: false, extended: false },
        rcs: { available: false, epoch: null, send_attempt_ownership: false }
    });
});
