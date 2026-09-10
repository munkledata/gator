import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { Operation } from "../src/api/Operation";
import { executeOperation } from "../src/api/execute";
import { buildRecoveryOperations, withRepairSnapshotPageFence } from "../src/api/operations/recoveryOperations";
import { createConsoleLogger } from "../src/core/logger";
import {
    readRepairSnapshotSource,
    RepairSnapshotError,
    RepairSnapshotFence
} from "../src/recovery/RepairSnapshotFence";

const TOKENS = [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
    "00000000-0000-4000-8000-000000000003",
    "00000000-0000-4000-8000-000000000004",
    "00000000-0000-4000-8000-000000000005"
];

function completePage(fence: RepairSnapshotFence, owner: string, token: string): void {
    fence.preparePage(owner, token)();
}

test("repair snapshot fence accepts one unchanged crawl and rejects stale or RCS-backed authority", () => {
    const now = 1_800_000_000_000;
    let dataVersion = 7;
    let configRevision = 3;
    let deletionHead = 0n;
    let deletionPrepared = false;
    let rcsEnabled = false;
    let tokenIndex = 0;
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => dataVersion,
        readConfigAuthority: () => ({ generation: "boot-a", revision: configRevision }),
        prepareDeletionLedger: () => {
            if (deletionPrepared) return;
            deletionHead += 1n;
            deletionPrepared = true;
        },
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: deletionHead }),
        readRcsEnabled: () => rcsEnabled,
        now: () => now,
        generateToken: () => TOKENS[tokenIndex++]!,
        ttlMs: 60_000
    });

    const stable = fence.begin("device:a");
    assert.equal(stable.expiresAt, now + 60_000);
    assert.doesNotThrow(() => completePage(fence, "device:a", stable.token));
    assert.doesNotThrow(() => fence.finish("device:a", stable.token));
    assert.throws(
        () => fence.finish("device:a", stable.token),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_invalid"
    );

    const unbound = fence.begin("device:a");
    assert.throws(
        () => fence.finish("device:a", unbound.token),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_unbound"
    );

    const changed = fence.begin("device:a");
    completePage(fence, "device:a", changed.token);
    dataVersion += 1;
    assert.throws(
        () => fence.finish("device:a", changed.token),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_changed"
    );

    dataVersion -= 1;
    configRevision += 1;
    const configLease = fence.begin("device:a");
    completePage(fence, "device:a", configLease.token);
    configRevision += 1;
    assert.throws(
        () => fence.finish("device:a", configLease.token),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_changed"
    );

    configRevision -= 1;
    const deletionLease = fence.begin("device:a");
    const completeDeletionPage = fence.preparePage("device:a", deletionLease.token);
    deletionHead += 1n;
    assert.throws(
        completeDeletionPage,
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_changed"
    );
    assert.throws(
        () => fence.finish("device:a", deletionLease.token),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_invalid"
    );

    rcsEnabled = true;
    assert.throws(
        () => fence.begin("device:a"),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_rcs_active"
    );
});

test("repair snapshot capacity reserves slots for another owner", () => {
    let tokenIndex = 0;
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => 1,
        readConfigAuthority: () => ({ generation: "boot-capacity", revision: 1 }),
        prepareDeletionLedger: () => undefined,
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false,
        generateToken: () => TOKENS[tokenIndex++]!,
        maxActive: 3,
        maxActivePerOwner: 2
    });

    fence.begin("device:a");
    fence.begin("device:a");
    assert.throws(
        () => fence.begin("device:a"),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_capacity"
    );
    assert.doesNotThrow(() => fence.begin("device:b"));
});

test("repair snapshot lifetime starts after deletion-ledger preparation", () => {
    let now = 1_800_000_000_000;
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => 1,
        readConfigAuthority: () => ({ generation: "boot-clock", revision: 1 }),
        prepareDeletionLedger: () => {
            now += 120_000;
        },
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false,
        now: () => now,
        generateToken: () => TOKENS[1]!,
        ttlMs: 60_000
    });

    const lease = fence.begin("device:a");
    assert.equal(lease.expiresAt, now + 60_000);
    assert.doesNotThrow(() => completePage(fence, "device:a", lease.token));
});

test("repair snapshot begin rejects a chat change during deletion-ledger preparation", () => {
    let dataVersion = 1;
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => dataVersion,
        readConfigAuthority: () => ({ generation: "boot-c", revision: 1 }),
        prepareDeletionLedger: () => {
            dataVersion += 1;
        },
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false
    });

    assert.throws(
        () => fence.begin("shared-password"),
        (error: unknown) => error instanceof RepairSnapshotError && error.type === "repair_snapshot_changed"
    );
});

test("repair snapshot begin distinguishes unavailable chat reads from internal ledger failures", async () => {
    const privateCanary = "PRIVATE_REPAIR_SOURCE_CANARY_5b31";
    const sourceFailures = [
        {
            name: "data-version",
            readChatDataVersion: () => {
                throw new Error(privateCanary);
            },
            prepareDeletionLedger: () => undefined
        },
        {
            name: "deletion-source",
            readChatDataVersion: () => 1,
            prepareDeletionLedger: () =>
                readRepairSnapshotSource(() => {
                    throw new Error(privateCanary);
                })
        }
    ];
    const logger = createConsoleLogger("repair-source-test", { level: "fatal" });

    for (const sourceFailure of sourceFailures) {
        const fence = new RepairSnapshotFence({
            chatDatabaseAvailable: () => true,
            readChatDataVersion: sourceFailure.readChatDataVersion,
            readConfigAuthority: () => ({ generation: "boot-source", revision: 1 }),
            prepareDeletionLedger: sourceFailure.prepareDeletionLedger,
            readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
            readRcsEnabled: () => false
        });
        const operation = buildRecoveryOperations(fence)[0]!;
        const response = await executeOperation(
            operation,
            { input: { action: "begin" }, credential: "pw" },
            { logger },
            { password: "pw" }
        );

        assert.deepEqual(
            response,
            {
                status: 503,
                message: "Service Unavailable",
                error: {
                    message: "chat database is unavailable for full repair",
                    type: "repair_snapshot_unavailable",
                    retryable: false
                }
            },
            sourceFailure.name
        );
        assert.doesNotMatch(JSON.stringify(response), /PRIVATE_/);
    }

    const ledgerFailure = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => 1,
        readConfigAuthority: () => ({ generation: "boot-ledger", revision: 1 }),
        prepareDeletionLedger: () => {
            throw new Error(privateCanary);
        },
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false
    });
    const response = await executeOperation(
        buildRecoveryOperations(ledgerFailure)[0]!,
        { input: { action: "begin" }, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "internal_error");
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_/);
});

test("repair page binding wraps only the three full-crawl operations", async () => {
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => 9,
        readConfigAuthority: () => ({ generation: "boot-b", revision: 1 }),
        prepareDeletionLedger: () => undefined,
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false,
        generateToken: () => TOKENS[0]!
    });
    const operation = (name: string): Operation => ({
        name,
        method: "GET",
        path: `/api/v1/${name}`,
        auth: true,
        input: z.object({}),
        outputSchema: z.string(),
        handler: () => name
    });
    const source = [operation("get-chats"), operation("get-chat-messages"), operation("get-chat")];
    source.push(operation("get-deleted-messages"));
    const wrapped = withRepairSnapshotPageFence(source, fence);

    assert.notEqual(wrapped[0], source[0]);
    assert.notEqual(wrapped[1], source[1]);
    assert.equal(wrapped[2], source[2]);
    assert.notEqual(wrapped[3], source[3]);

    const lease = fence.begin("shared-password");
    let acknowledged: string | undefined;
    const output = await wrapped[0]!.handler(
        {
            logger: {} as never,
            rateLimitKey: "test",
            principal: { kind: "shared-password" },
            repairSnapshotToken: lease.token,
            acknowledgeRepairSnapshotPage: token => {
                acknowledged = token;
            }
        },
        {}
    );
    assert.equal(output, "get-chats");
    assert.equal(acknowledged, lease.token);
    assert.doesNotThrow(() => fence.finish("shared-password", lease.token));
});
