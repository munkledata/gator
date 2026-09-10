import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { z } from "zod";
import { defineOperation } from "../src/api/Operation";
import { mountFastify } from "../src/api/fastifyAdapter";
import {
    buildRecoveryOperations,
    REPAIR_SNAPSHOT_HEADER,
    withRepairSnapshotPageFence
} from "../src/api/operations/recoveryOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { RepairSnapshotFence } from "../src/recovery/RepairSnapshotFence";

const PASSWORD = "repair-test-password";
const TOKENS = [
    "00000000-0000-4000-8000-000000000011",
    "00000000-0000-4000-8000-000000000012",
    "00000000-0000-4000-8000-000000000013",
    "00000000-0000-4000-8000-000000000014"
];

test("HTTP repair pages require a valid process-local token before finish can succeed", async () => {
    let tokenIndex = 0;
    let pageReads = 0;
    let nextPageOutcome: "success" | "throw" | "invalid-output" = "success";
    const fence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => true,
        readChatDataVersion: () => 1,
        readConfigAuthority: () => ({ generation: "boot-http", revision: 1 }),
        prepareDeletionLedger: () => undefined,
        readDeletionAuthority: () => ({ epoch: TOKENS[0]!, head: 0n }),
        readRcsEnabled: () => false,
        generateToken: () => TOKENS[tokenIndex++]!
    });
    const chatPage = defineOperation({
        name: "get-chats",
        method: "POST",
        path: "/api/v1/chat/query",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ chats: z.array(z.unknown()) }).strict(),
        handler: () => {
            pageReads += 1;
            const outcome = nextPageOutcome;
            nextPageOutcome = "success";
            if (outcome === "throw") throw new Error("synthetic page failure");
            if (outcome === "invalid-output") {
                return { chats: "invalid" } as unknown as { chats: unknown[] };
            }
            return { chats: [] };
        }
    });
    const registry = new OperationRegistry()
        .registerAll(withRepairSnapshotPageFence([chatPage], fence))
        .registerAll(buildRecoveryOperations(fence));
    assert.equal(registry.get("repair-snapshot")?.restOnly, true);
    const app = Fastify();
    mountFastify(app, registry, {
        logger: createConsoleLogger("repair-http-test", { level: "fatal" }),
        auth: { password: PASSWORD }
    });
    const auth = { authorization: `Bearer ${PASSWORD}` };
    const begin = async (): Promise<string> => {
        const response = await app.inject({
            method: "POST",
            url: "/api/v1/sync/repair-snapshot",
            headers: auth,
            payload: { action: "begin" }
        });
        assert.equal(response.statusCode, 200);
        return response.json().data.token as string;
    };
    const finish = (token: string) =>
        app.inject({
            method: "POST",
            url: "/api/v1/sync/repair-snapshot",
            headers: auth,
            payload: { action: "finish", token }
        });

    try {
        const unbound = await begin();
        assert.equal(
            (await app.inject({ method: "POST", url: "/api/v1/chat/query", headers: auth, payload: {} })).statusCode,
            200
        );
        assert.equal((await finish(unbound)).json().error.type, "repair_snapshot_unbound");

        for (const outcome of ["throw", "invalid-output"] as const) {
            const failed = await begin();
            nextPageOutcome = outcome;
            const failedPage = await app.inject({
                method: "POST",
                url: "/api/v1/chat/query",
                headers: { ...auth, [REPAIR_SNAPSHOT_HEADER]: failed },
                payload: {}
            });
            assert.equal(failedPage.statusCode, 500);
            assert.equal(failedPage.headers[REPAIR_SNAPSHOT_HEADER], undefined);
            const rejectedRetry = await app.inject({
                method: "POST",
                url: "/api/v1/chat/query",
                headers: { ...auth, [REPAIR_SNAPSHOT_HEADER]: failed },
                payload: {}
            });
            assert.equal(rejectedRetry.statusCode, 409);
            assert.equal(rejectedRetry.json().error.type, "repair_snapshot_invalid");
            assert.equal((await finish(failed)).json().error.type, "repair_snapshot_invalid");
        }

        const bound = await begin();
        const page = await app.inject({
            method: "POST",
            url: "/api/v1/chat/query",
            headers: { ...auth, [REPAIR_SNAPSHOT_HEADER]: bound },
            payload: {}
        });
        assert.equal(page.statusCode, 200);
        assert.equal(page.headers[REPAIR_SNAPSHOT_HEADER], bound);
        assert.equal((await finish(bound)).statusCode, 200);

        const readsBeforeInvalid = pageReads;
        const invalidPage = await app.inject({
            method: "POST",
            url: "/api/v1/chat/query",
            headers: {
                ...auth,
                [REPAIR_SNAPSHOT_HEADER]: "00000000-0000-4000-8000-000000000099"
            },
            payload: {}
        });
        assert.equal(invalidPage.statusCode, 409);
        assert.equal(invalidPage.json().error.type, "repair_snapshot_invalid");
        assert.equal(pageReads, readsBeforeInvalid);
    } finally {
        await app.close();
    }
});
