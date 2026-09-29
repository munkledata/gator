import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { StatsSnapshotV1 } from "@bluebubbles/protocol";
import {
    AdminDashboardOperations,
    STATISTICS_SNAPSHOT_FIXTURE
} from "@bluebubbles/admin-contract";
import { buildStatsOperations, statsRangeStartUnixMs } from "../src/api/operations/statsOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { generateOpenApi } from "../src/api/openapi";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("stats-test", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const NOW = new Date(2026, 7, 4, 18, 30, 0, 0);

test("local-calendar ranges resolve to six distinct inclusive boundaries", () => {
    assert.equal(statsRangeStartUnixMs("all-time", NOW), null);
    assert.equal(statsRangeStartUnixMs("today", NOW), new Date(2026, 7, 4).getTime());
    assert.equal(statsRangeStartUnixMs("7-days", NOW), new Date(2026, 6, 29).getTime());
    assert.equal(statsRangeStartUnixMs("30-days", NOW), new Date(2026, 6, 6).getTime());
    assert.equal(statsRangeStartUnixMs("180-days", NOW), new Date(2026, 1, 6).getTime());
    assert.equal(statsRangeStartUnixMs("365-days", NOW), new Date(2025, 7, 5).getTime());
});

test("snapshot operation passes one exact range cutoff to the reader and returns it on the wire", async () => {
    const seen: Array<number | null> = [];
    const [operation] = buildStatsOperations({
        now: () => NOW,
        stats: {
            snapshot(after) {
                const normalizedAfter = after ?? null;
                seen.push(normalizedAfter);
                return {
                    after: normalizedAfter,
                    messageCount: 12,
                    chatCount: 4,
                    handleCount: 6,
                    attachmentCount: 11,
                    imageCount: 5,
                    videoCount: 2,
                    locationCount: 1,
                    topGroup: "Family",
                    bestFriend: "Ada"
                };
            }
        }
    });
    assert.ok(operation);
    assert.equal(operation.name, AdminDashboardOperations.getStatisticsSnapshot.name);
    assert.equal(operation.method, AdminDashboardOperations.getStatisticsSnapshot.method);
    assert.equal(operation.path, AdminDashboardOperations.getStatisticsSnapshot.path);
    assert.equal(operation.input, AdminDashboardOperations.getStatisticsSnapshot.inputSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.getStatisticsSnapshot.outputSchema);
    assert.strictEqual(operation.examples?.[0]?.output, STATISTICS_SNAPSHOT_FIXTURE);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, undefined);

    const response = await executeOperation(
        operation!,
        { input: { range: "7-days" }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    assert.deepEqual(seen, [new Date(2026, 6, 29).getTime()]);
    assert.deepEqual(response.data as StatsSnapshotV1, {
        range: "7-days",
        after: new Date(2026, 6, 29).getTime(),
        messageCount: 12,
        chatCount: 4,
        handleCount: 6,
        attachmentCount: 11,
        imageCount: 5,
        videoCount: 2,
        locationCount: 1,
        topGroup: "Family",
        bestFriend: "Ada"
    });
});

test("snapshot route accepts ordinary password and local-admin authentication", async () => {
    const operations = buildStatsOperations({
        now: () => NOW,
        stats: { snapshot: () => ({ ...STATISTICS_SNAPSHOT_FIXTURE, range: undefined } as never) }
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger: silent,
        auth: { password: "pw", localToken: "local-token" },
        allowLocalAdmin: true
    });

    try {
        const denied = await app.inject({
            method: "POST",
            url: AdminDashboardOperations.getStatisticsSnapshot.path,
            payload: { range: "30-days" }
        });
        assert.equal(denied.statusCode, 401);

        for (const headers of [
            { authorization: "Bearer pw" },
            { "x-bbd-local-auth": "local-token" }
        ]) {
            const response = await app.inject({
                method: "POST",
                url: AdminDashboardOperations.getStatisticsSnapshot.path,
                headers,
                payload: { range: "30-days" }
            });
            assert.equal(response.statusCode, 200);
            assert.deepEqual(response.json().data, {
                ...STATISTICS_SNAPSHOT_FIXTURE,
                after: new Date(2026, 6, 6).getTime()
            });
        }
    } finally {
        await app.close();
    }
});

test("snapshot operation explicitly projects eleven public fields and owns the cutoff", async () => {
    const [operation] = buildStatsOperations({
        now: () => NOW,
        stats: {
            snapshot: () => ({
                range: "PRIVATE_STATS_RANGE_CANARY",
                after: null,
                messageCount: 12,
                chatCount: 4,
                handleCount: 6,
                attachmentCount: 11,
                imageCount: 5,
                videoCount: 2,
                locationCount: 1,
                topGroup: "Family",
                bestFriend: "Ada",
                databasePath: "/Users/alice/Library/Messages/chat.db"
            } as never)
        }
    });
    const response = await executeOperation(
        operation!,
        { input: { range: "7-days" }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, {
        range: "7-days",
        after: new Date(2026, 6, 29).getTime(),
        messageCount: 12,
        chatCount: 4,
        handleCount: 6,
        attachmentCount: 11,
        imageCount: 5,
        videoCount: 2,
        locationCount: 1,
        topGroup: "Family",
        bestFriend: "Ada"
    });
    assert.deepEqual(Reflect.ownKeys(response.data as object), [
        "range", "after", "messageCount", "chatCount", "handleCount", "attachmentCount", "imageCount",
        "videoCount", "locationCount", "topGroup", "bestFriend"
    ]);
});

test("snapshot operation rejects unknown, missing, numeric, and extra input before reading chat.db", async () => {
    let reads = 0;
    const [operation] = buildStatsOperations({
        stats: {
            snapshot(after) {
                reads += 1;
                return {
                    after: after ?? null,
                    messageCount: 0,
                    chatCount: 0,
                    handleCount: 0,
                    attachmentCount: 0,
                    imageCount: 0,
                    videoCount: 0,
                    locationCount: 0,
                    topGroup: "N/A",
                    bestFriend: "N/A"
                };
            }
        }
    });

    for (const input of [
        { range: "week" },
        {},
        { range: 7 },
        { range: "today", privateCanary: "PRIVATE_STATS_INPUT_CANARY" }
    ]) {
        const response = await executeOperation(operation!, { input, credential: "pw" }, ctx, auth);
        assert.equal(response.status, 400);
        assert.equal(response.error?.type, "validation");
    }
    assert.equal(reads, 0);
});

test("snapshot operation contains malformed reader output as a contract error", async () => {
    const [operation] = buildStatsOperations({
        stats: {
            snapshot(after) {
                return {
                    after: after ?? null,
                    messageCount: -1,
                    chatCount: 0,
                    handleCount: 0,
                    attachmentCount: 0,
                    imageCount: 0,
                    videoCount: 0,
                    locationCount: 0,
                    topGroup: "private malformed group",
                    bestFriend: "N/A"
                };
            }
        }
    });
    const logs: string[] = [];
    const response = await executeOperation(
        operation!,
        { input: { range: "today" }, credential: "pw" },
        {
            logger: createConsoleLogger("stats-contract-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            })
        },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.doesNotMatch(JSON.stringify(response), /private malformed group|messageCount|topGroup/);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-statistics-snapshot.*output schema/);
    assert.doesNotMatch(logs[0]!, /private malformed group|messageCount|topGroup/);
});

test("snapshot operation requires authentication", async () => {
    const [operation] = buildStatsOperations({
        stats: {
            snapshot(after) {
                return {
                    after: after ?? null,
                    messageCount: 0,
                    chatCount: 0,
                    handleCount: 0,
                    attachmentCount: 0,
                    imageCount: 0,
                    videoCount: 0,
                    locationCount: 0,
                    topGroup: "N/A",
                    bestFriend: "N/A"
                };
            }
        }
    });
    const response = await executeOperation(operation!, { input: { range: "today" } }, ctx, auth);
    assert.equal(response.status, 401);
});

test("statistics OpenAPI publishes an exact bounded password-or-local contract", () => {
    const document = generateOpenApi(
        new OperationRegistry().registerAll(buildStatsOperations({
            stats: { snapshot: () => STATISTICS_SNAPSHOT_FIXTURE }
        })),
        { title: "Statistics Contract Test", version: "1.0.0" }
    ) as Record<string, any>;
    const operation = document.paths[AdminDashboardOperations.getStatisticsSnapshot.path].post;
    const input = operation.requestBody.content["application/json"].schema;
    const output = operation.responses["200"].content["application/json"].schema.properties.data;

    assert.deepEqual(operation.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.equal(input.additionalProperties, false);
    assert.deepEqual(input.required, ["range"]);
    assert.deepEqual(input.properties.range.enum, [
        "all-time", "today", "7-days", "30-days", "180-days", "365-days"
    ]);
    assert.equal(output.additionalProperties, false);
    assert.deepEqual(output.required, [
        "range", "after", "messageCount", "chatCount", "handleCount", "attachmentCount", "imageCount",
        "videoCount", "locationCount", "topGroup", "bestFriend"
    ]);
    for (const count of [
        "messageCount", "chatCount", "handleCount", "attachmentCount", "imageCount", "videoCount",
        "locationCount"
    ]) {
        assert.equal(output.properties[count].minimum, 0);
        assert.equal(output.properties[count].maximum, Number.MAX_SAFE_INTEGER);
    }
    assert.equal(output.properties.after.minimum, 0);
    assert.equal(output.properties.after.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(output.properties.after.nullable, true);
    assert.equal(output.properties.topGroup.maxLength, 2_048);
    assert.equal(output.properties.bestFriend.maxLength, 2_048);
});
