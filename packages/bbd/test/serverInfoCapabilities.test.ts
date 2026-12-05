import { test } from "node:test";
import assert from "node:assert/strict";
import { executeOperation } from "../src/api/execute";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { createConsoleLogger } from "../src/core/logger";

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

test("server-info capabilities report the live helper and RCS state", async () => {
    const info = await serverInfo(
        {
            supportsIMessageNewChat: () => true,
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
    for (const key of Object.keys(info)) {
        assert.equal(/^supports_imessage_(?!text_with_attachment$)|^supports_send_contact$/.test(key), false, key);
    }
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
