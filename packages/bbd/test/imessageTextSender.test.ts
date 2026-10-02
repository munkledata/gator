import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import type { ResponseFormat } from "@bluebubbles/protocol";
import { buildActionOperations, type ChatBackReader } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import { IdempotencyCache, IdempotencyOutcomeUnknownError } from "../src/messaging/IdempotencyCache";
import { MessageSender } from "../src/messaging/MessageSender";
import {
    HelperIMessageTextSender,
    IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES,
    IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS,
    IMessageTextInvalidTargetError,
    IMessageTextOutcomeUnknownError,
    IMessageTextRejectedError,
    IMessageTextUnavailableError,
    type IMessageTextRequest,
    type IMessageTextSender
} from "../src/private-api/IMessageTextSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-text-test", { level: "fatal" });
const chatGuid = "iMessage;-;+15551234567";
const nativeGuid = "12345678-1234-4234-8234-123456789ABC";
const validInput: IMessageTextRequest = { chatGuid, message: "Ordinary plain text" };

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

function exactChatReader(overrides: Partial<ChatBackReader> = {}): ChatBackReader {
    return {
        getChatByGuid: guid =>
            guid === chatGuid ? { ROWID: 7, guid, service_name: "iMessage", style: 45 } : undefined,
        getParticipants: () => new Map(),
        ...overrides
    };
}

function operations(
    sender: IMessageTextSender,
    idempotency: IdempotencyCache<unknown>,
    chatReader = exactChatReader()
) {
    const broad = new DisabledBroadTransport();
    let appleScriptCalls = 0;
    const all = buildActionOperations({
        sender: new MessageSender(
            broad,
            new AppleScriptFallback(
                {
                    run: async () => {
                        appleScriptCalls += 1;
                        return "";
                    }
                },
                logger
            ),
            logger
        ),
        imessageText: sender,
        idempotency,
        chatReader
    });
    return {
        broad,
        appleScriptCalls: () => appleScriptCalls,
        operation: all.find(candidate => candidate.name === "send-imessage-text")!,
        legacyOperation: all.find(candidate => candidate.name === "send-message")!
    };
}

function directory(t: TestContext): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-plain-text-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test("narrow plain text sends only its fixed frame and rejects widened input before dispatch", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageTextSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: nativeGuid };
            }
        },
        true
    );
    assert.deepEqual(await sender.sendText(validInput), { guid: nativeGuid });
    for (const input of [
        { ...validInput, chatGuid: "iMessage;+;group" },
        { ...validInput, chatGuid: `${chatGuid}\n` },
        { ...validInput, message: " \t\n" },
        { ...validInput, message: "not\0plain" },
        { ...validInput, message: "not\ufffcplain" },
        { ...validInput, message: "\ud800" },
        { ...validInput, message: "a".repeat(IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES + 1) },
        { ...validInput, tempGuid: "never-forwarded" }
    ]) {
        await assert.rejects(sender.sendText(input), IMessageTextInvalidTargetError);
    }
    assert.deepEqual(requests, [
        { request: { action: "send-narrow-plain-message", data: validInput }, timeoutMs: 5_000 }
    ]);
});

test("plain text acknowledges only a native UUID and keeps uncertain outcomes non-retryable", async () => {
    let response: TransportResponse = {
        error: "plain message was not dispatched",
        extra: { dispatchState: "not_dispatched" }
    };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageTextSender(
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
    await assert.rejects(sender.sendText(validInput), IMessageTextRejectedError);
    for (const uncertain of [
        { error: "plain message dispatch outcome unknown", extra: { dispatchState: "outcome_unknown" } },
        { error: "unreviewed private detail", extra: { dispatchState: "not_dispatched" } },
        { identifier: "temp-not-a-native-guid" },
        { identifier: nativeGuid, data: {} },
        { error: "plain message was not dispatched", extra: { dispatchState: "not_dispatched", widened: true } }
    ]) {
        response = uncertain;
        await assert.rejects(sender.sendText(validInput), IMessageTextOutcomeUnknownError);
    }
    failure = new PrivateApiTransportError("not_dispatched", "not sent");
    await assert.rejects(sender.sendText(validInput), IMessageTextUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.sendText(validInput), IMessageTextOutcomeUnknownError);
    assert.equal(calls, 8, "each request attempts the fixed transport at most once");
    await assert.rejects(
        new HelperIMessageTextSender({ isConnected: () => true, send: async () => ({}) }, false).sendText(validInput),
        IMessageTextUnavailableError
    );
});

test("plain text route preserves exact correlation across restart without changing AppleScript", async t => {
    const root = directory(t);
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory: root,
        ttlMs: 60_000
    });
    const requests: TransportRequest[] = [];
    const sender = new HelperIMessageTextSender(
        {
            isConnected: () => true,
            send: async request => {
                requests.push(request);
                return { identifier: nativeGuid };
            }
        },
        true
    );
    const input = { ...validInput, tempGuid: "temp-plain-attempt" };
    try {
        const fixture = operations(sender, runtime.send);
        const app = Fastify();
        mountFastify(app, new OperationRegistry().register(fixture.operation), { logger, auth: { password: "pw" } });
        try {
            assert.equal(
                (await app.inject({ method: "POST", url: fixture.operation.path, payload: input })).statusCode,
                401
            );
            assert.equal(
                (
                    await app.inject({
                        method: "POST",
                        url: `${fixture.operation.path}?tempGuid=query`,
                        headers: { authorization: "Bearer pw" },
                        payload: input
                    })
                ).statusCode,
                400
            );
            assert.equal(
                (
                    await app.inject({
                        method: "POST",
                        url: fixture.operation.path,
                        headers: { authorization: "Bearer pw" },
                        payload: { ...input, method: "apple-script" }
                    })
                ).statusCode,
                400
            );
            const first = await app.inject({
                method: "POST",
                url: fixture.operation.path,
                headers: { authorization: "Bearer pw" },
                payload: input
            });
            assert.equal(first.statusCode, 200);
            assert.deepEqual(first.json().data, { guid: nativeGuid, tempGuid: input.tempGuid, viaPrivateApi: true });
        } finally {
            await app.close();
        }
        assert.deepEqual(fixture.broad.requests, []);
        assert.equal(fixture.appleScriptCalls(), 0);
        runtime.close();
        runtime = composeSendIdempotency({ directory: root, ttlMs: 60_000 });
        const reopened = operations(sender, runtime.send);
        const replay = await executeOperation(
            reopened.operation,
            { input, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.deepEqual(replay.data, { guid: nativeGuid, tempGuid: input.tempGuid, viaPrivateApi: true });
        const changed = await executeOperation(
            reopened.operation,
            { input: { ...input, message: "Different" }, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.equal(changed.error?.type, "idempotency_key_reused");
        assert.equal(requests.length, 1);
        const legacy = await executeOperation(
            reopened.legacyOperation,
            { input: { chatGuid, text: "Explicit fallback", method: "apple-script" }, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.deepEqual(legacy.data, { viaPrivateApi: false });
        assert.equal(reopened.appleScriptCalls(), 1);
        assert.equal(requests.length, 1, "legacy AppleScript never secretly selects the new helper");
    } finally {
        runtime?.close();
    }
});

test("plain text admission fails closed and unknown native sends stay held across restart", async t => {
    const root = directory(t);
    let now = 1_800_000_000_000;
    let runtime: ReturnType<typeof composeSendIdempotency> | undefined = composeSendIdempotency({
        directory: root,
        ttlMs: 60_000,
        now: () => now
    });
    let sends = 0;
    const sender: IMessageTextSender = {
        isConnected: () => true,
        sendText: async () => {
            sends += 1;
            throw new IMessageTextOutcomeUnknownError();
        }
    };
    try {
        const memory = new IdempotencyCache<unknown>();
        try {
            const refusal = await executeOperation(
                operations(sender, memory).operation,
                { input: { ...validInput, tempGuid: "temp-memory" }, credential: "pw" },
                { logger },
                { password: "pw" }
            );
            assert.equal(refusal.error?.type, "idempotency_persistence_unavailable");
        } finally {
            memory.close();
        }
        for (const [service_name, style] of [
            ["iMessage", 43],
            ["SMS", 45]
        ] as const) {
            const refusal: ResponseFormat = await executeOperation(
                operations(
                    sender,
                    runtime.send,
                    exactChatReader({ getChatByGuid: guid => ({ guid, service_name, style }) })
                ).operation,
                { input: { ...validInput, tempGuid: `temp-invalid-${service_name}` }, credential: "pw" },
                { logger },
                { password: "pw" }
            );
            assert.equal(refusal.error?.type, "imessage_plain_text_invalid_target");
        }
        assert.equal(sends, 0);
        const input = { ...validInput, tempGuid: "temp-unknown" };
        const first = await executeOperation(
            operations(sender, runtime.send).operation,
            { input, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.equal(first.status, 500);
        assert.equal(first.error?.type, "idempotency_outcome_unknown");
        assert.equal(first.error?.retryable, false);
        runtime.close();
        now += IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS + 1;
        runtime = composeSendIdempotency({ directory: root, ttlMs: 60_000, now: () => now });
        const replay = await executeOperation(
            operations(sender, runtime.send).operation,
            { input, credential: "pw" },
            { logger },
            { password: "pw" }
        );
        assert.equal(replay.error?.type, "idempotency_outcome_unknown");
        assert.equal(sends, 1);
        let unexpectedCalls = 0;
        const unexpected: IMessageTextSender = {
            isConnected: () => true,
            sendText: async () => {
                unexpectedCalls += 1;
                throw new Error("unexpected post-dispatch fault");
            }
        };
        const unexpectedInput = { ...validInput, tempGuid: "temp-unexpected" };
        const unexpectedOperation = operations(unexpected, runtime.send).operation;
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const unknown = await executeOperation(
                unexpectedOperation,
                { input: unexpectedInput, credential: "pw" },
                { logger },
                { password: "pw" }
            );
            assert.equal(unknown.error?.type, "idempotency_outcome_unknown");
        }
        assert.equal(unexpectedCalls, 1, "unexpected post-dispatch errors also retain the key");
        await assert.rejects(
            runtime.send.run("temp-owned", "owner-proof", async () => ({
                guid: nativeGuid,
                tempGuid: "temp-foreign",
                viaPrivateApi: true
            })),
            IdempotencyOutcomeUnknownError
        );
    } finally {
        runtime?.close();
    }
});
