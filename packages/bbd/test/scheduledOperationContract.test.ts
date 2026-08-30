import assert from "node:assert/strict";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { generateOpenApi } from "../src/api/openapi";
import {
    buildScheduledOperations,
    DeleteScheduledMessageInputSchema,
    ScheduledMessageResultSchema
} from "../src/api/operations/scheduledOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryScheduledMessageStore } from "../src/scheduled/ScheduledMessage";

const UUID = "842b9cf8-4278-4ed1-98d8-c085bdb7874e";
const auth = { password: "pw" };
const quietLogger = createConsoleLogger("scheduled-contract-test", { level: "fatal" });
const SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE =
    "Scheduled message delivery could not be confirmed. Check the conversation before trying again.";
const LEGACY_ERROR_CANARIES = [
    "UNREVIEWED_LEGACY_SCHEDULED_ERROR",
    "/Users/private/Library/Messages/chat.db",
    "password=scheduled-secret",
    "Bearer scheduled-bearer-secret"
] as const;

test("scheduled operation results expose frozen fields and replace legacy stored errors with reviewed guidance", async () => {
    const store = new InMemoryScheduledMessageStore({ now: () => 1_234, genId: () => UUID });
    const operations = buildScheduledOperations({ store, now: () => 1_000 });
    const byName = (name: string) => operations.find(operation => operation.name === name)!;

    const created = await executeOperation(
        byName("create-scheduled-message"),
        {
            input: { chatGuid: "iMessage;-;+15551234567", text: "Later", scheduledFor: 5_000 },
            credential: "pw"
        },
        { logger: quietLogger },
        auth
    );
    assert.equal(created.status, 200);
    assert.equal((created.data as { scheduledFor: number }).scheduledFor, 5_000, "time stays numeric Unix ms");
    assert.equal(
        Object.hasOwn(created.data as object, "createdAt"),
        false,
        "persistence bookkeeping is deliberately not part of ScheduledMessageV1"
    );

    await store.claim(UUID, 5_000);
    await store.markFailed(UUID, 5_000, `delivery rejected: ${LEGACY_ERROR_CANARIES.join(" | ")}`);
    const listed = await executeOperation(
        byName("list-scheduled-messages"),
        { input: {}, credential: "pw" },
        { logger: quietLogger },
        auth
    );
    assert.equal(listed.status, 200);
    const listedMessage = (
        listed.data as { scheduledMessages: Array<Record<string, unknown> & { error?: string }> }
    ).scheduledMessages[0]!;
    assert.deepEqual(listedMessage, {
        id: UUID,
        chatGuid: "iMessage;-;+15551234567",
        text: "Later",
        scheduledFor: 5_000,
        status: "failed",
        method: "apple-script",
        error: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
    });
    for (const canary of LEGACY_ERROR_CANARIES) {
        assert.equal(listedMessage.error!.includes(canary), false, `the list response must omit: ${canary}`);
    }

    const corruptPending = await store.get(UUID);
    assert.ok(corruptPending);
    corruptPending.status = "pending";
    corruptPending.error = `stale pending error: ${LEGACY_ERROR_CANARIES.join(" | ")}`;
    const relisted = await executeOperation(
        byName("list-scheduled-messages"),
        { input: {}, credential: "pw" },
        { logger: quietLogger },
        auth
    );
    assert.equal(relisted.status, 200);
    const relistedMessage = (
        relisted.data as { scheduledMessages: Array<Record<string, unknown> & { error?: string }> }
    ).scheduledMessages[0]!;
    assert.deepEqual(relistedMessage, {
        id: UUID,
        chatGuid: "iMessage;-;+15551234567",
        text: "Later",
        scheduledFor: 5_000,
        status: "pending",
        method: "apple-script"
    });
    const relistedJson = JSON.stringify(relistedMessage);
    for (const canary of LEGACY_ERROR_CANARIES) {
        assert.equal(relistedJson.includes(canary), false, `a corrupt pending-row error must omit: ${canary}`);
    }
});

test("the scheduled result contract rejects malformed UUID/time output with a safe typed 500", async () => {
    const logs: string[] = [];
    const store = new InMemoryScheduledMessageStore({ genId: () => UUID });
    const corrupt = await store.create({ chatGuid: "c", text: "later", scheduledFor: 5_000 });
    (corrupt as unknown as { scheduledFor: unknown }).scheduledFor = "tomorrow";
    const operation = buildScheduledOperations({ store }).find(item => item.name === "list-scheduled-messages")!;

    const response = await executeOperation(
        operation,
        { input: {}, credential: "pw" },
        {
            logger: createConsoleLogger("scheduled-contract-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            })
        },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /list-scheduled-messages.*output schema/);
    assert.doesNotMatch(logs[0]!, /tomorrow/);

    assert.equal(ScheduledMessageResultSchema.safeParse({
        id: "legacy-row-1",
        chatGuid: "c",
        text: "later",
        scheduledFor: 5_000,
        status: "pending"
    }).success, false, "production results require UUID-backed ids");
    assert.equal(
        DeleteScheduledMessageInputSchema.safeParse({ id: "legacy-row-1" }).success,
        true,
        "the v1 lookup boundary still accepts historic non-empty string ids"
    );
});

test("strict OpenAPI documents every scheduled CRUD input, result, example, and domain error", () => {
    const operations = buildScheduledOperations({ store: new InMemoryScheduledMessageStore(), now: () => 0 });
    assert.equal(operations.length, 5);
    assert.ok(operations.every(operation => operation.outputSchema), "every first-class scheduled operation is typed");

    const document = generateOpenApi(
        new OperationRegistry().registerAll(operations),
        { title: "Scheduled Contract Test", version: "1.0.0" }
    ) as Record<string, any>;
    const collection = document.paths["/api/v1/scheduled-message"];
    const item = document.paths["/api/v1/scheduled-message/{id}"];

    const createRequest = collection.post.requestBody.content["application/json"];
    assert.equal(createRequest.schema.properties.scheduledFor.type, "integer");
    assert.equal(createRequest.examples["one-time-message"].value.scheduledFor, 1_800_000_000_000);
    const createResult = collection.post.responses["200"].content["application/json"];
    assert.equal(createResult.schema.properties.data.properties.id.format, "uuid");
    assert.equal(createResult.schema.properties.data.properties.scheduledFor.type, "integer");
    assert.equal(createResult.schema.properties.data.additionalProperties, false);
    assert.equal(createResult.examples["one-time-message"].value.data.status, "pending");
    assert.equal(
        collection.post.responses["400"].content["application/json"].examples.invalid_scheduled_message.value.error.type,
        "invalid_scheduled_message"
    );

    assert.equal(item.put.parameters[0].schema.type, "string");
    assert.equal(
        item.put.responses["404"].content["application/json"].examples.scheduled_message_not_found.value.error.type,
        "scheduled_message_not_found"
    );
    assert.equal(
        item.put.responses["409"].content["application/json"].examples.scheduled_message_not_editable.value.error.type,
        "scheduled_message_not_editable"
    );
    assert.equal(
        item.delete.responses["409"].content["application/json"].examples.scheduled_message_in_flight.value.error.type,
        "scheduled_message_in_flight"
    );
    assert.equal(collection.get.responses["200"].content["application/json"].schema.properties.data.type, "object");
    assert.equal(collection.delete.responses["200"].content["application/json"].schema.properties.data.properties.removed.type, "integer");
});
