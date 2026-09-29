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
    areValidIMessageFormattedRanges,
    HelperIMessageFormattedSender,
    IMESSAGE_FORMATTED_MAX_RANGES,
    IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES,
    IMessageFormattedInvalidTargetError,
    IMessageFormattedOutcomeUnknownError,
    IMessageFormattedRejectedError,
    IMessageFormattedUnavailableError,
    type IMessageFormattedRequest,
    type IMessageFormattedSender
} from "../src/private-api/IMessageFormattedSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-formatted-test", { level: "fatal" });
const auth = { password: "pw" };
const context = { logger };
const chatGuid = "iMessage;-;+15551234567";
const validInput: IMessageFormattedRequest = {
    chatGuid,
    message: "Bold and styled",
    textFormatting: [
        { start: 0, length: 4, styles: ["bold", "italic"] },
        { start: 9, length: 6, styles: ["underline", "strikethrough"] }
    ]
};

test("narrow formatted iMessage permits bounded whitespace style ranges", () => {
    assert.equal(
        areValidIMessageFormattedRanges("A B C", [
            { start: 1, length: 1, styles: ["underline"] },
            { start: 3, length: 1, styles: ["strikethrough"] }
        ]),
        true
    );
});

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

function durableCache(t: TestContext): IdempotencyCache<unknown> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-formatted-idempotency-"));
    const cache = new IdempotencyCache<unknown>({
        persistence: new SqliteIdempotencyStore<unknown>(path.join(root, "send.db"))
    });
    t.after(() => {
        cache.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    return cache;
}

function exactChatReader(overrides: Partial<ChatBackReader> = {}): ChatBackReader {
    return {
        getChatByGuid: guid =>
            guid === chatGuid ? { ROWID: 7, guid, service_name: "iMessage", style: 45 } : undefined,
        getParticipants: () => new Map(),
        ...overrides
    };
}

function formattedOperation(
    sender: IMessageFormattedSender,
    idempotency: IdempotencyCache<unknown>,
    chatReader: ChatBackReader = exactChatReader()
) {
    const broad = new DisabledBroadTransport();
    const operations = buildActionOperations({
        sender: new MessageSender(broad, new AppleScriptFallback({ run: async () => "" }, logger), logger),
        imessageFormatted: sender,
        idempotency,
        chatReader
    });
    return {
        broad,
        operation: operations.find(candidate => candidate.name === "send-imessage-formatted-message")!
    };
}

test("narrow formatted iMessage emits only the exact dedicated helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageFormattedSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: "new-formatted-guid" };
            }
        },
        true
    );

    assert.deepEqual(await sender.sendFormatted(validInput), { guid: "new-formatted-guid" });
    assert.deepEqual(requests, [
        {
            request: { action: "send-narrow-formatted-message", data: validInput },
            timeoutMs: 5_000
        }
    ]);
});

test("narrow formatted iMessage rejects widened and unsafe ranges before dispatch", async t => {
    const longMessage = "a".repeat(IMESSAGE_FORMATTED_MAX_RANGES + 1);
    const invalid: Array<{ name: string; input: unknown }> = [
        { name: "group chat", input: { ...validInput, chatGuid: "iMessage;+;group" } },
        { name: "blank message", input: { ...validInput, message: " \t\n\r " } },
        { name: "disallowed control", input: { ...validInput, message: "bad\u0001text" } },
        {
            name: "oversized text",
            input: {
                ...validInput,
                message: "a".repeat(IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES + 1),
                textFormatting: [{ start: 0, length: 1, styles: ["bold"] }]
            }
        },
        { name: "extra subject", input: { ...validInput, subject: "not admitted" } },
        { name: "empty formatting", input: { ...validInput, textFormatting: [] } },
        {
            name: "too many ranges",
            input: {
                ...validInput,
                message: longMessage,
                textFormatting: Array.from({ length: IMESSAGE_FORMATTED_MAX_RANGES + 1 }, (_, start) => ({
                    start,
                    length: 1,
                    styles: ["bold"]
                }))
            }
        },
        {
            name: "overlap",
            input: {
                ...validInput,
                textFormatting: [
                    { start: 0, length: 4, styles: ["bold"] },
                    { start: 3, length: 4, styles: ["italic"] }
                ]
            }
        },
        {
            name: "split grapheme",
            input: {
                ...validInput,
                message: "A👍🏽B",
                textFormatting: [{ start: 1, length: 2, styles: ["bold"] }]
            }
        },
        {
            name: "duplicate style",
            input: { ...validInput, textFormatting: [{ start: 0, length: 4, styles: ["bold", "bold"] }] }
        },
        {
            name: "noncanonical style order",
            input: { ...validInput, textFormatting: [{ start: 0, length: 4, styles: ["italic", "bold"] }] }
        },
        {
            name: "unknown style",
            input: { ...validInput, textFormatting: [{ start: 0, length: 4, styles: ["shadow"] }] }
        }
    ];

    for (const fixture of invalid) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageFormattedSender(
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
                sender.sendFormatted(fixture.input as IMessageFormattedRequest),
                IMessageFormattedInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("formatted sender distinguishes exact rejection, unavailable, and unknown outcomes", async () => {
    let response: TransportResponse = {
        error: "invalid formatted request",
        extra: { errorCode: "INVALID_HELPER_REQUEST" }
    };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageFormattedSender(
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

    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedRejectedError);
    response = { error: "formatted message dispatch outcome unknown" };
    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedOutcomeUnknownError);
    response = { error: "invalid formatted request", identifier: "possibly-sent-guid" };
    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedOutcomeUnknownError);
    response = { identifier: "new-formatted-guid", data: {} };
    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.sendFormatted(validInput), IMessageFormattedOutcomeUnknownError);
    assert.equal(calls, 6, "each user request dispatches at most once");

    const disabled = new HelperIMessageFormattedSender({ isConnected: () => true, send: async () => ({}) }, false);
    await assert.rejects(disabled.sendFormatted(validInput), IMessageFormattedUnavailableError);
});

test("formatted route is authenticated, query-free, durable, replay-safe, and bypasses the broad sender", async t => {
    const cache = durableCache(t);
    const requests: TransportRequest[] = [];
    const sender = new HelperIMessageFormattedSender(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: "new-formatted-guid" };
            }
        },
        true
    );
    const fixture = formattedOperation(sender, cache);
    const operation = fixture.operation;
    const input = { ...validInput, tempGuid: "formatted-attempt-1" };

    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/message/formatted");
    assert.equal(
        operation.errors?.some(error => error.type === "imessage_formatted_message_outcome_unknown"),
        false,
        "the public route exposes the durable idempotency outcome, not an unreachable helper type"
    );
    assert.equal(
        operation.errors?.some(error => error.type === "idempotency_outcome_unknown"),
        true
    );
    assert.equal(operation.auth, true);
    assert.equal(operation.restOnly, true);
    assert.equal(operation.rejectHttpQuery, true);
    assert.equal(operation.input.safeParse({ ...input, effectId: "not-admitted" }).success, false);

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
        assert.deepEqual(first.json().data, { guid: "new-formatted-guid", viaPrivateApi: true });
        assert.deepEqual(replay.json(), first.json());

        const mismatch = await app.inject({
            method: "POST",
            url: operation.path,
            headers: { authorization: "Bearer pw" },
            payload: {
                ...input,
                message: "Changed",
                textFormatting: [{ start: 0, length: 7, styles: ["bold"] }]
            }
        });
        assert.equal(mismatch.statusCode, 409);
        assert.equal(mismatch.json().error.type, "idempotency_key_reused");
    } finally {
        await app.close();
    }

    assert.deepEqual(requests, [{ action: "send-narrow-formatted-message", data: validInput }]);
    assert.deepEqual(fixture.broad.requests, []);
});

test("formatted route proves style 45, requires persistent idempotency, and tombstones unknown sends", async t => {
    let sends = 0;
    const sender: IMessageFormattedSender = {
        isConnected: () => true,
        sendFormatted: async () => {
            sends += 1;
            throw new IMessageFormattedOutcomeUnknownError();
        }
    };

    const memoryOnly = new IdempotencyCache<unknown>();
    t.after(() => memoryOnly.close());
    const noPersistence = await executeOperation(
        formattedOperation(sender, memoryOnly).operation,
        { input: { ...validInput, tempGuid: "formatted-memory-only" }, credential: "pw" },
        context,
        auth
    );
    assert.equal(noPersistence.status, 503);
    assert.equal(noPersistence.error?.type, "idempotency_persistence_unavailable");
    assert.equal(sends, 0);

    const durable = durableCache(t);
    const wrongStyle = await executeOperation(
        formattedOperation(sender, durable, {
            ...exactChatReader(),
            getChatByGuid: guid => ({ ROWID: 7, guid, service_name: "iMessage", style: 43 })
        }).operation,
        { input: { ...validInput, tempGuid: "formatted-wrong-style" }, credential: "pw" },
        context,
        auth
    );
    assert.equal(wrongStyle.status, 400);
    assert.equal(wrongStyle.error?.type, "imessage_formatted_message_invalid_target");
    assert.equal(sends, 0);

    const operation = formattedOperation(sender, durable).operation;
    const request = { input: { ...validInput, tempGuid: "formatted-unknown" }, credential: "pw" };
    const first = await executeOperation(operation, request, context, auth);
    const replay = await executeOperation(operation, request, context, auth);
    assert.equal(first.status, 500);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(sends, 1, "an ambiguous formatted send is never dispatched twice");
});
