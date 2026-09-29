import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { buildActionOperations, type ChatBackReader } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender } from "../src/messaging/MessageSender";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import {
    HelperIMessageMentionSender,
    IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES,
    IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES,
    IMessageMentionInvalidTargetError,
    IMessageMentionOutcomeUnknownError,
    IMessageMentionRejectedError,
    IMessageMentionUnavailableError,
    type IMessageMentionRequest,
    type IMessageMentionSender
} from "../src/private-api/IMessageMentionSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-mention-test", { level: "fatal" });
const auth = { password: "pw" };
const context = { logger };
const chatGuid = "iMessage;+;mention-group";
const validInput: IMessageMentionRequest = {
    chatGuid,
    message: "Hi @Ada and @Bob",
    mentions: [
        { start: 3, length: 4, address: "ada@example.test" },
        { start: 12, length: 4, address: "+15551234567" }
    ]
};

class DisabledBroadTransport implements PrivateApiTransport {
    requests: TransportRequest[] = [];

    send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return Promise.reject(new PrivateApiTransportError("not_dispatched", "broad transport disabled"));
    }

    isConnected(): boolean {
        return false;
    }

    onEvent(): void {}

    stop(): Promise<void> {
        return Promise.resolve();
    }
}

function durableCache(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-mention-idempotency-"));
    const cache = new IdempotencyCache<unknown>({
        persistence: new SqliteIdempotencyStore<unknown>(path.join(root, "send.db"))
    });
    t.after(() => {
        cache.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    return cache;
}

function exactGroupReader(overrides: Partial<ChatBackReader> = {}): ChatBackReader {
    return {
        getChatByGuid: guid =>
            guid === chatGuid ? { ROWID: 7, guid, service_name: "iMessage", style: 43 } : undefined,
        getParticipants: rowIds =>
            new Map(
                rowIds.includes(7)
                    ? [
                          [
                              7,
                              [
                                  { ROWID: 10, id: "ada@example.test", service: "iMessage" },
                                  { ROWID: 11, id: "+15551234567", service: "iMessage" }
                              ]
                          ]
                      ]
                    : []
            ),
        ...overrides
    };
}

function mentionOperation(
    sender: IMessageMentionSender,
    idempotency: IdempotencyCache<unknown>,
    chatReader: ChatBackReader = exactGroupReader()
) {
    const broad = new DisabledBroadTransport();
    const operations = buildActionOperations({
        sender: new MessageSender(broad, new AppleScriptFallback({ run: async () => "" }, logger), logger),
        imessageMention: sender,
        idempotency,
        chatReader
    });
    return {
        broad,
        operation: operations.find(candidate => candidate.name === "send-imessage-mention")!
    };
}

test("narrow iMessage mention emits only the exact dedicated helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageMentionSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: "new-mention-guid" };
            }
        },
        true
    );

    assert.deepEqual(await sender.sendMention(validInput), { guid: "new-mention-guid" });
    assert.deepEqual(requests, [
        {
            request: { action: "send-narrow-mention", data: validInput },
            timeoutMs: 5_000
        }
    ]);

    const controlsAllowed = {
        chatGuid,
        message: "@Ada\tline\nline\r",
        mentions: [{ start: 0, length: 4, address: "ada@example.test" }]
    };
    assert.deepEqual(await sender.sendMention(controlsAllowed), { guid: "new-mention-guid" });
});

test("narrow iMessage mention rejects widened text, addresses, and unsafe UTF-16 ranges", async t => {
    const invalid: Array<{ name: string; input: unknown }> = [
        { name: "one-to-one chat", input: { ...validInput, chatGuid: "iMessage;-;+15551234567" } },
        { name: "blank message", input: { ...validInput, message: " \t\n\r " } },
        { name: "disallowed C0", input: { ...validInput, message: "bad\u0001text" } },
        { name: "disallowed C1", input: { ...validInput, message: "bad\u0085text" } },
        {
            name: "oversized message",
            input: { ...validInput, message: "a".repeat(IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES + 1) }
        },
        {
            name: "unsorted ranges",
            input: { ...validInput, mentions: [validInput.mentions[1], validInput.mentions[0]] }
        },
        {
            name: "overlapping ranges",
            input: {
                ...validInput,
                mentions: [validInput.mentions[0], { start: 6, length: 3, address: "+15551234567" }]
            }
        },
        {
            name: "boolean index",
            input: { ...validInput, mentions: [{ start: false, length: 4, address: "ada@example.test" }] }
        },
        {
            name: "split surrogate pair",
            input: { ...validInput, message: "x😀y", mentions: [{ start: 2, length: 1, address: "ada@example.test" }] }
        },
        {
            name: "split composed character",
            input: {
                ...validInput,
                message: "e\u0301!",
                mentions: [{ start: 0, length: 1, address: "ada@example.test" }]
            }
        },
        {
            name: "blank mention label",
            input: {
                ...validInput,
                message: "Hi    there",
                mentions: [{ start: 3, length: 3, address: "ada@example.test" }]
            }
        },
        {
            name: "non-exact address",
            input: { ...validInput, mentions: [{ start: 3, length: 4, address: " ada@example.test" }] }
        },
        {
            name: "oversized address",
            input: {
                ...validInput,
                mentions: [{ start: 3, length: 4, address: "a".repeat(IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES + 1) }]
            }
        },
        { name: "extra request field", input: { ...validInput, subject: "widening" } },
        {
            name: "extra range field",
            input: {
                ...validInput,
                mentions: [{ start: 3, length: 4, address: "ada@example.test", displayName: "Ada" }]
            }
        }
    ];

    for (const fixture of invalid) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageMentionSender(
                {
                    isConnected: () => true,
                    send: async () => {
                        calls += 1;
                        return { identifier: "must-not-send" };
                    }
                },
                true
            );
            await assert.rejects(
                sender.sendMention(fixture.input as IMessageMentionRequest),
                IMessageMentionInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("narrow iMessage mention maps only exact helper refusals as definitely rejected", async () => {
    let response: TransportResponse = {
        error: "definite helper rejection",
        extra: { errorCode: "INVALID_HELPER_REQUEST" }
    };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageMentionSender(
        {
            isConnected: () => true,
            send: async () => {
                calls += 1;
                if (failure) throw failure;
                return response;
            }
        },
        true
    );

    await assert.rejects(sender.sendMention(validInput), IMessageMentionRejectedError);
    response = { error: "mention dispatch outcome unknown" };
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    response = { error: "definite helper rejection", identifier: "possibly-sent-guid" };
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    response = {
        error: "definite helper rejection",
        extra: { errorCode: "INVALID_HELPER_REQUEST", unexpected: true }
    };
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    response = { error: "" };
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    response = {};
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    response = { identifier: "new-mention-guid", data: {} };
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.sendMention(validInput), IMessageMentionUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.sendMention(validInput), IMessageMentionOutcomeUnknownError);
    assert.equal(calls, 9, "each user request dispatches at most once");

    const disabled = new HelperIMessageMentionSender({ isConnected: () => true, send: async () => ({}) }, false);
    await assert.rejects(disabled.sendMention(validInput), IMessageMentionUnavailableError);
});

test("a contradictory helper reply tombstones the key and never dispatches the mention twice", async t => {
    const cache = durableCache(t);
    let helperCalls = 0;
    const sender = new HelperIMessageMentionSender(
        {
            isConnected: () => true,
            send: async () => {
                helperCalls += 1;
                return { error: "request refused", identifier: "possibly-sent-guid" };
            }
        },
        true
    );
    const operation = mentionOperation(sender, cache).operation;
    const request = {
        input: { ...validInput, tempGuid: "mention-contradictory-reply" },
        credential: "pw"
    };

    const first = await executeOperation(operation, request, context, auth);
    const replay = await executeOperation(operation, request, context, auth);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(helperCalls, 1);
});

test("mention route is authenticated, REST-only, query-free, durable, and replay-safe", async t => {
    const cache = durableCache(t);
    const requests: TransportRequest[] = [];
    const sender = new HelperIMessageMentionSender(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: "new-mention-guid" };
            }
        },
        true
    );
    const fixture = mentionOperation(sender, cache);
    const operation = fixture.operation;
    const input = { ...validInput, tempGuid: "mention-attempt-1" };

    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/message/mention");
    assert.equal(operation.auth, true);
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.input.safeParse({ ...input, subject: "not admitted" }).success, false);

    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), { logger, auth });
    try {
        const unauthenticated = await app.inject({ method: "POST", url: operation.path, payload: input });
        assert.equal(unauthenticated.statusCode, 401);

        const query = await app.inject({
            method: "POST",
            url: `${operation.path}?tempGuid=query-value`,
            headers: { authorization: "Bearer pw" },
            payload: input
        });
        assert.equal(query.statusCode, 400);

        const first = await app.inject({
            method: "POST",
            url: operation.path,
            headers: { authorization: "Bearer pw" },
            payload: input
        });
        const replay = await app.inject({
            method: "POST",
            url: operation.path,
            headers: { authorization: "Bearer pw" },
            payload: input
        });
        assert.equal(first.statusCode, 200);
        assert.deepEqual(first.json().data, { guid: "new-mention-guid", viaPrivateApi: true });
        assert.deepEqual(replay.json(), first.json());
    } finally {
        await app.close();
    }

    assert.deepEqual(requests, [{ action: "send-narrow-mention", data: validInput }]);
    assert.deepEqual(fixture.broad.requests, []);
});

test("mention route fails closed on target and participant proof", async t => {
    const cache = durableCache(t);
    let sends = 0;
    const sender: IMessageMentionSender = {
        isConnected: () => true,
        sendMention: async () => {
            sends += 1;
            return { guid: "new-mention-guid" };
        }
    };
    const execute = async (tempGuid: string, reader: ChatBackReader, input = validInput) => {
        const operation = mentionOperation(sender, cache, reader).operation;
        return await executeOperation(operation, { input: { ...input, tempGuid }, credential: "pw" }, context, auth);
    };

    const wrongStyle = await execute("mention-wrong-style", {
        ...exactGroupReader(),
        getChatByGuid: guid => ({ ROWID: 7, guid, service_name: "iMessage", style: 45 })
    });
    assert.equal(wrongStyle.status, 400);
    assert.equal(wrongStyle.error?.type, "imessage_mention_invalid_target");

    const malformedRowId = await execute("mention-bad-rowid", {
        ...exactGroupReader(),
        getChatByGuid: guid => ({ ROWID: "7", guid, service_name: "iMessage", style: 43 })
    });
    assert.equal(malformedRowId.status, 503);
    assert.equal(malformedRowId.error?.type, "imessage_mention_unavailable");

    const malformedParticipants = await execute("mention-bad-participants", {
        ...exactGroupReader(),
        getParticipants: () =>
            new Map([
                [
                    7,
                    [
                        { id: "ada@example.test", service: "iMessage" },
                        { id: "+15551234567", service: "SMS" }
                    ]
                ]
            ])
    });
    assert.equal(malformedParticipants.status, 503);
    assert.equal(malformedParticipants.error?.type, "imessage_mention_unavailable");

    const nonmember = await execute("mention-nonmember", exactGroupReader(), {
        ...validInput,
        message: "Hi @Eve",
        mentions: [{ start: 3, length: 4, address: "eve@example.test" }]
    });
    assert.equal(nonmember.status, 400);
    assert.equal(nonmember.error?.type, "imessage_mention_invalid_target");
    assert.equal(sends, 0);
});

test("mention route requires persistent idempotency and tombstones an unknown dispatch", async t => {
    const memoryOnly = new IdempotencyCache<unknown>();
    t.after(() => memoryOnly.close());
    let calls = 0;
    const sender: IMessageMentionSender = {
        isConnected: () => true,
        sendMention: async () => {
            calls += 1;
            throw new IMessageMentionOutcomeUnknownError();
        }
    };
    const unavailable = await executeOperation(
        mentionOperation(sender, memoryOnly).operation,
        { input: { ...validInput, tempGuid: "mention-memory-only" }, credential: "pw" },
        context,
        auth
    );
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "idempotency_persistence_unavailable");
    assert.equal(calls, 0);

    const durable = durableCache(t);
    const operation = mentionOperation(sender, durable).operation;
    const request = { input: { ...validInput, tempGuid: "mention-unknown" }, credential: "pw" };
    const first = await executeOperation(operation, request, context, auth);
    const replay = await executeOperation(operation, request, context, auth);
    assert.equal(first.status, 500);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(calls, 1, "an ambiguous mention is never dispatched twice");
});
