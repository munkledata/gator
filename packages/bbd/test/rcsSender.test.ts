import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { buildActionOperations, type RcsChatCache } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import {
    IdempotencyCache,
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError
} from "../src/messaging/IdempotencyCache";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import {
    isRetryableRcsSendError,
    isRcsMediaPreparationTimeout,
    RCS_MEDIA_PREPARATION_TIMEOUT_MS,
    rcsSendErrorCode,
    RcsSender,
    RcsSendError
} from "../src/rcs/RcsSender";
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import { rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsProviderIdentity";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import type { RcsSidecarConversation } from "../src/rcs/rcsTypes";
import { createConsoleLogger } from "../src/core/logger";
import type { Logger } from "../src/core/logger";
import { RcsMediaDispatchGate } from "../src/rcs/rcsMediaDispatchGate";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const STALE_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;
const RCS_CHAT_GUID = rcsChatGuid("conv1", PROVIDER_EPOCH);
const RCS_MESSAGE_GUID = rcsMessageGuid("m42", PROVIDER_EPOCH);

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {
        identifier: "GUID-1",
        data: { chatGuid: "iMessage;-;+15550001111" }
    };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class FakeRunner implements AppleScriptRunner {
    calls: { args: readonly string[] }[] = [];
    async run(_script: string, args: readonly string[]): Promise<string> {
        this.calls.push({ args });
        return "";
    }
}

const fakeChatReader = {
    getChatByGuid: () => undefined,
    getParticipants: () => new Map<number, Record<string, unknown>[]>()
};

/** Records the sidecar HTTP calls the RcsSender makes, and replays a scripted response. */
interface FetchCall {
    url: string;
    method: string;
    auth: string | null;
    body: Record<string, unknown> | null;
}

function makeFetch(script: (call: FetchCall) => { status?: number; json: unknown }) {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const call: FetchCall = {
            url: String(url),
            method: init?.method ?? "GET",
            auth: headers.Authorization ?? null,
            body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
        };
        calls.push(call);
        const { status = 200, json } = script(call);
        const payload = JSON.stringify(json);
        return {
            ok: status >= 200 && status < 300,
            status,
            headers: new Headers({ "content-length": String(Buffer.byteLength(payload, "utf8")) }),
            body: null,
            text: async () => payload
        } as unknown as Response;
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
}

type CapturedLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

interface CapturedLogCall {
    level: CapturedLogLevel;
    args: unknown[];
}

/** Captures the exact argument list so log-hardening tests detect both leaks and extra raw objects. */
class CapturingLogger implements Logger {
    readonly calls: CapturedLogCall[] = [];

    #record(level: CapturedLogLevel, msg: string, args: unknown[]): void {
        this.calls.push({ level, args: [msg, ...args] });
    }

    trace(msg: string, ...args: unknown[]): void {
        this.#record("trace", msg, args);
    }
    debug(msg: string, ...args: unknown[]): void {
        this.#record("debug", msg, args);
    }
    info(msg: string, ...args: unknown[]): void {
        this.#record("info", msg, args);
    }
    warn(msg: string, ...args: unknown[]): void {
        this.#record("warn", msg, args);
    }
    error(msg: string, ...args: unknown[]): void {
        this.#record("error", msg, args);
    }
    fatal(msg: string, ...args: unknown[]): void {
        this.#record("fatal", msg, args);
    }
    child(): Logger {
        return this;
    }
}

function assertSafeLogCalls(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the canary must exercise at least one retained logger call");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive a reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

const source = () => ({
    baseUrl: () => "http://127.0.0.1:8099",
    secret: "SECRET-1"
});

function setup(
    opts: {
        rcsEnabled?: boolean;
        fetchImpl?: typeof fetch;
        cache?: RcsChatCache;
        rcsReady?: () => boolean;
        rcsProviderEpoch?: () => string | undefined;
        wireRcsSender?: boolean;
        idempotency?: IdempotencyCache<SendResult>;
        onRcsSendError?: (
            tempGuid: string,
            chatGuid: string,
            errorCode: number,
            retryable?: boolean,
            attemptGuid?: string,
            clientAttemptGeneration?: number
        ) => void;
    } = {}
) {
    const transport = new FakeTransport();
    const runner = new FakeRunner();
    const attachmentStager = new FakeAttachmentStager();
    const sender = new MessageSender(transport, new AppleScriptFallback(runner, silent), silent, attachmentStager);
    const rcsSender = new RcsSender({
        source,
        logger: silent,
        fetchImpl: opts.fetchImpl
    });
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        ...(opts.wireRcsSender === false ? {} : { rcsSender }),
        rcsCache: opts.cache,
        rcsEnabled: () => opts.rcsEnabled ?? true,
        rcsMediaDispatchGate: new RcsMediaDispatchGate(),
        rcsReady: opts.rcsReady,
        rcsProviderEpoch: opts.rcsProviderEpoch ?? (() => PROVIDER_EPOCH),
        idempotency: opts.idempotency,
        onRcsSendError: opts.onRcsSendError
    });
    return {
        transport,
        runner,
        attachmentStager,
        by: (n: string) => list.find(o => o.name === n)!
    };
}

class FailOnIdempotencyConsult extends IdempotencyCache<SendResult> {
    runCalls = 0;

    override run(..._args: Parameters<IdempotencyCache<SendResult>["run"]>): Promise<SendResult> {
        this.runCalls += 1;
        return Promise.reject(new Error("unavailable RCS targets must not consult idempotency"));
    }
}

test("RcsSender caps and drains every sidecar response body", { timeout: 1_000 }, async () => {
    const privateCanary = "PRIVATE_RCS_RESPONSE_BODY_7c31";
    const maxBytes = 64 * 1024;
    const acceptedJson = JSON.stringify({ status: "SUCCESS", tmpID: "tmp-exact", type: "RCS" });
    const exactLimitBody = acceptedJson + " ".repeat(maxBytes - Buffer.byteLength(acceptedJson, "utf8"));
    let exactResponse: Response | undefined;
    const exactSender = new RcsSender({
        source,
        logger: silent,
        fetchImpl: (async () => {
            exactResponse = new Response(exactLimitBody);
            return exactResponse;
        }) as typeof fetch
    });

    assert.equal((await exactSender.sendText("conv", "text", "tmp-exact")).status, "SUCCESS");
    assert.equal(exactResponse?.bodyUsed, true, "the exact 64 KiB boundary is consumed successfully");

    const logger = new CapturingLogger();
    const records: { response: Response; cancelCount: number }[] = [];
    const oversizedBytes = new TextEncoder().encode(privateCanary + "x".repeat(maxBytes + 1));
    const fetchImpl = (async () => {
        const record = { response: undefined as unknown as Response, cancelCount: 0 };
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(oversizedBytes);
            },
            cancel() {
                record.cancelCount += 1;
            }
        });
        record.response = new Response(stream, { status: records.length === 6 ? 502 : 200 });
        records.push(record);
        return record.response;
    }) as typeof fetch;
    const sender = new RcsSender({ source, logger, fetchImpl });
    const oversizedSuccesses: (() => Promise<unknown>)[] = [
        () => sender.sendText(privateCanary, privateCanary, privateCanary),
        () => sender.getOrCreateConversation(privateCanary),
        () =>
            sender.sendMedia(privateCanary, privateCanary, privateCanary, privateCanary, privateCanary, privateCanary),
        () => sender.sendReaction(privateCanary, privateCanary, privateCanary, "add"),
        () => sender.markRead(privateCanary, privateCanary),
        () => sender.setTyping(privateCanary, true)
    ];

    for (const run of oversizedSuccesses) {
        await assert.rejects(run, (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, "invalid_response");
            assert.equal(error.message.includes(privateCanary), false);
            return true;
        });
    }
    await assert.rejects(sender.sendText(privateCanary, privateCanary, privateCanary), (error: unknown) => {
        assert.ok(error instanceof RcsSendError);
        assert.equal(error.status, "http_502");
        assert.equal(error.message.includes(privateCanary), false);
        return true;
    });

    assert.equal(records.length, 7);
    for (const record of records) {
        assert.equal(record.response.bodyUsed, true);
        assert.equal(record.cancelCount, 1, "each oversized stream is canceled exactly once");
    }
    assertSafeLogCalls(logger, [privateCanary]);
});

test("RcsSender sends the admitted provider epoch on every sidecar mutation request", async () => {
    const calls: Array<{ path: string; providerEpoch: string | null }> = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        calls.push({ path: url.pathname, providerEpoch: headers.get("X-Gator-Provider-Epoch") });

        let body: unknown;
        if (url.pathname === "/conversations") {
            body = {
                conversationID: "conv",
                providerEpoch: PROVIDER_EPOCH,
                type: "RCS",
                name: "",
                participants: ["+15550001111"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 0,
                unread: false
            };
        } else if (url.pathname === "/send-reaction") {
            body = { ok: true, success: true };
        } else if (url.pathname === "/mark-read" || url.pathname === "/typing") {
            body = { ok: true };
        } else {
            body = { status: "SUCCESS", tmpID: "tmp", type: "RCS" };
        }
        return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" }
        });
    }) as typeof fetch;
    const sender = new RcsSender({ source, logger: silent, fetchImpl });

    await sender.sendText("conv", "hello", "tmp", PROVIDER_EPOCH);
    await sender.sendMedia("conv", "", "photo.jpg", "image/jpeg", "QQ==", "tmp", PROVIDER_EPOCH);
    await sender.getOrCreateConversation("+15550001111", PROVIDER_EPOCH);
    await sender.sendReaction("conv", "message", "👍", "add", PROVIDER_EPOCH);
    await sender.markRead("conv", undefined, PROVIDER_EPOCH);
    await sender.setTyping("conv", true, PROVIDER_EPOCH);

    assert.deepEqual(
        calls,
        ["/send", "/send-media", "/conversations", "/send-reaction", "/mark-read", "/typing"].map(path => ({
            path,
            providerEpoch: PROVIDER_EPOCH
        }))
    );
});

test("RcsSender admits only semantically valid sidecar success bodies", async () => {
    const privateCanary = "PRIVATE_RCS_RESPONSE_SHAPE_b914";
    const senderFor = (json: unknown, logger: Logger = silent): RcsSender =>
        new RcsSender({ source, logger, fetchImpl: makeFetch(() => ({ json })).fetchImpl });

    const compatibleSend = await senderFor({ status: "SUCCESS", tmpID: "", extra: privateCanary }).sendText(
        "conv",
        "text",
        "caller-tmp"
    );
    assert.deepEqual(compatibleSend, { status: "SUCCESS", tmpID: "caller-tmp", type: "" });

    const compatibleConversation = {
        conversationID: "conv-valid",
        type: "UNKNOWN",
        name: "",
        participants: [],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false,
        additive: privateCanary
    };
    assert.deepEqual(await senderFor(compatibleConversation).getOrCreateConversation("address"), {
        conversationID: "conv-valid",
        type: "UNKNOWN",
        name: "",
        participants: [],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    });

    const malformedCases: { name: string; run: () => Promise<unknown> }[] = [
        {
            name: "non-object send reply",
            run: () => senderFor(null).sendText("conv", "text", "tmp")
        },
        {
            name: "mismatched send correlation",
            run: () =>
                senderFor({ status: "SUCCESS", tmpID: "different", type: "RCS" }).sendText("conv", "text", "canonical")
        },
        {
            name: "media reply without a minted correlation",
            run: () => senderFor({ status: "SUCCESS", type: "RCS" }).sendMedia("conv", "", "a", "x/y", "QQ==")
        },
        {
            name: "conversation with malformed participants",
            run: () =>
                senderFor({ ...compatibleConversation, participants: ["valid", 7] }).getOrCreateConversation("address")
        },
        {
            name: "contradictory reaction result",
            run: () => senderFor({ ok: true, success: false }).sendReaction("conv", "message", "emoji", "add")
        }
    ];
    for (const scenario of malformedCases) {
        await assert.rejects(
            scenario.run,
            (error: unknown) =>
                error instanceof RcsSendError &&
                error.status === "invalid_response" &&
                error.message === "RCS bridge returned an invalid response body",
            scenario.name
        );
    }

    await assert.rejects(
        senderFor({ status: "FAILURE_3" }).sendText("conv", "text", "tmp"),
        (error: unknown) => error instanceof RcsSendError && error.status === "FAILURE_3"
    );
    await assert.rejects(
        senderFor({ ok: false, success: false }).sendReaction("conv", "message", "emoji", "remove"),
        (error: unknown) => error instanceof RcsSendError && error.status === "reaction_failed"
    );

    const logger = new CapturingLogger();
    await assert.rejects(
        senderFor({ status: privateCanary }, logger).sendText(privateCanary, privateCanary, privateCanary),
        (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, "send_failed");
            assert.equal(error.message.includes(privateCanary), false);
            return true;
        }
    );
    assertSafeLogCalls(logger, [privateCanary]);

    const malformedConversation = {
        ...compatibleConversation,
        conversationID: "",
        providerEpoch: PROVIDER_EPOCH,
        participants: [privateCanary]
    };
    const { calls, fetchImpl } = makeFetch(() => ({ json: malformedConversation }));
    const cached: RcsSidecarConversation[] = [];
    const { by } = setup({
        fetchImpl,
        cache: {
            upsertConversation: conversation => cached.push(conversation),
            mintOutboundTmpId: () => undefined,
            openOutboundSendRecord: () => undefined,
            closeOutboundSendRecord: () => false
        }
    });
    const result = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: [privateCanary],
                message: privateCanary,
                service: "RCS",
                providerEpoch: PROVIDER_EPOCH
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assertGenericInternalError(result, [privateCanary]);
    assert.equal(calls.length, 1, "an invalid conversation cannot dispatch the initial send");
    assert.equal(cached.length, 0, "an invalid conversation cannot reach the cache");
});

test("RcsSender requires truthful mark-read and typing acknowledgements", async () => {
    const privateCanary = "PRIVATE_RCS_AUX_ACK_2d60";
    const senderFor = (json: unknown, status = 200): RcsSender =>
        new RcsSender({ source, logger: silent, fetchImpl: makeFetch(() => ({ status, json })).fetchImpl });

    await senderFor({ ok: true, additive: privateCanary }).markRead("conv", "message");
    await senderFor({ ok: true, additive: privateCanary }).setTyping("conv", true);

    const malformedCases: { name: string; run: () => Promise<void> }[] = [
        { name: "mark-read missing ok", run: () => senderFor({}).markRead("conv") },
        { name: "mark-read negative ok", run: () => senderFor({ ok: false }).markRead("conv") },
        { name: "mark-read coerced ok", run: () => senderFor({ ok: 1 }).markRead("conv") },
        { name: "typing scalar", run: () => senderFor(true).setTyping("conv", true) },
        { name: "typing array", run: () => senderFor([{ ok: true }]).setTyping("conv", false) }
    ];
    for (const scenario of malformedCases) {
        await assert.rejects(
            scenario.run,
            (error: unknown) =>
                error instanceof RcsSendError &&
                error.status === "invalid_response" &&
                error.message === "RCS bridge returned an invalid response body",
            scenario.name
        );
    }

    const malformedJsonFetch = (async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () => `<html>${privateCanary}</html>`
    })) as unknown as typeof fetch;
    await assert.rejects(
        new RcsSender({ source, logger: silent, fetchImpl: malformedJsonFetch }).setTyping("conv", true),
        (error: unknown) =>
            error instanceof RcsSendError &&
            error.status === "invalid_response" &&
            !error.message.includes(privateCanary)
    );

    await assert.rejects(
        senderFor({ ok: false, error: privateCanary }, 502).markRead("conv"),
        (error: unknown) => error instanceof RcsSendError && error.status === "http_502"
    );
});

test(
    "RcsSender bounds raw media preparation without releasing its physical resource early",
    { timeout: 1_000 },
    async () => {
        const preparationTimeoutMs = 20;
        const timeoutMessage = "RCS media preparation timed out before dispatch; delivery was not attempted";
        assert.equal(RCS_MEDIA_PREPARATION_TIMEOUT_MS, 12 * 60_000);
        assert.throws(
            () => new RcsSender({ source, logger: silent, mediaPreparationTimeoutMs: 0 }),
            /mediaPreparationTimeoutMs must be an integer/
        );
        assert.throws(
            () =>
                new RcsSender({
                    source,
                    logger: silent,
                    mediaPreparationTimeoutMs: RCS_MEDIA_PREPARATION_TIMEOUT_MS + 1
                }),
            /mediaPreparationTimeoutMs must be an integer/
        );

        const { calls, fetchImpl } = makeFetch(call => ({
            json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], type: "RCS" }
        }));
        const sender = new RcsSender({
            source,
            logger: silent,
            fetchImpl,
            mediaPreparationTimeoutMs: preparationTimeoutMs
        });
        let resolveRawPreparation!: (dataBase64: string) => void;
        let preparationSignal: AbortSignal | undefined;
        let beforeDispatchCalls = 0;
        const timedOut = sender.sendPreparedMedia({
            conversationID: "conv-timeout",
            text: "",
            fileName: "timeout.jpg",
            mimeType: "image/jpeg",
            tmpID: "tmp-timeout",
            prepareDataBase64: async (_assertCurrent, signal) => {
                preparationSignal = signal;
                return new Promise<string>(resolve => {
                    resolveRawPreparation = resolve;
                });
            },
            beforeDispatch: () => {
                beforeDispatchCalls += 1;
            }
        });
        let preparationSettled = false;
        let resourcePhysicalSettled = false;
        void timedOut.preparation.then(
            () => {
                preparationSettled = true;
            },
            () => {
                preparationSettled = true;
            }
        );
        void timedOut.physical.then(
            () => {
                resourcePhysicalSettled = true;
            },
            () => {
                resourcePhysicalSettled = true;
            }
        );

        const timeoutError = await timedOut.outcome.then(
            () => assert.fail("a never-settling raw loader must hit the preparation deadline"),
            (error: unknown) => error
        );
        assert.ok(timeoutError instanceof RcsSendError);
        assert.equal(timeoutError.status, "media_preparation_timeout");
        assert.equal(timeoutError.message, timeoutMessage);
        assert.equal(rcsSendErrorCode(timeoutError), 503);
        assert.equal(isRetryableRcsSendError(timeoutError), true);
        assert.equal(isRcsMediaPreparationTimeout(timeoutError), true);
        assert.equal(isRcsMediaPreparationTimeout({ status: "media_preparation_timeout" }), false);
        assert.ok(preparationSignal);
        assert.equal(preparationSignal.aborted, true, "the loader receives deadline cancellation");
        assert.equal(beforeDispatchCalls, 0);
        assert.equal(calls.length, 0, "a preparation timeout cannot reach fetch");
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(preparationSettled, false, "cleanup still waits for the raw source-touching loader");
        assert.equal(resourcePhysicalSettled, false, "media capacity still waits for the raw loader");
        // Stop's drain waits only for the attempt's own work, which the deadline already ended.
        await assert.doesNotReject(sender.stop(), "stop does not wait for the detached raw loader");

        resolveRawPreparation("QUFB");
        await assert.rejects(
            timedOut.preparation,
            (error: unknown) =>
                error instanceof RcsSendError &&
                error.status === "media_preparation_timeout" &&
                error.message === timeoutMessage
        );
        await assert.rejects(
            timedOut.physical,
            (error: unknown) => error instanceof RcsSendError && error.status === "media_preparation_timeout"
        );
        assert.equal(beforeDispatchCalls, 0, "late loader settlement cannot regain dispatch authority");
        assert.equal(calls.length, 0);

        sender.start();
        let fastPreparationSignal: AbortSignal | undefined;
        const fast = sender.sendPreparedMedia({
            conversationID: "conv-fast",
            text: "",
            fileName: "fast.jpg",
            mimeType: "image/jpeg",
            tmpID: "tmp-fast",
            prepareDataBase64: async (_assertCurrent, signal) => {
                fastPreparationSignal = signal;
                return "QUFB";
            }
        });
        assert.equal((await fast.outcome).status, "SUCCESS");
        await fast.preparation;
        await fast.physical;
        await new Promise<void>(resolve => setTimeout(resolve, preparationTimeoutMs * 2));
        assert.ok(fastPreparationSignal);
        assert.equal(fastPreparationSignal.aborted, false, "fast success clears its preparation timer");
        assert.equal(calls.length, 1);
    }
);

test("a request issued for one sidecar child is never sent once the next child has started", async () => {
    let childGeneration = 4;
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], type: "RCS" }
    }));
    const sender = new RcsSender({
        source: () => ({ ...source(), admissionGeneration: () => childGeneration }),
        logger: silent,
        fetchImpl
    });
    let releasePayload!: (dataBase64: string) => void;
    const held = sender.sendPreparedMedia({
        conversationID: "conv-held",
        text: "",
        fileName: "held.jpg",
        mimeType: "image/jpeg",
        tmpID: "tmp-held",
        prepareDataBase64: () =>
            new Promise<string>(resolve => {
                releasePayload = resolve;
            })
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    // The next child starts while the payload is still being read.
    childGeneration += 1;
    releasePayload("QUFB");
    const error = await held.outcome.then(
        () => assert.fail("a request issued for the previous child must not be sent"),
        (rejection: unknown) => rejection
    );
    assert.ok(error instanceof RcsSendError);
    assert.equal(error.status, "sender_stopped_not_dispatched");
    assert.equal(isRetryableRcsSendError(error), true, "a dropped request was provably never sent");
    assert.equal(calls.length, 0);

    const fresh = await sender.sendText("conv-fresh", "hello", "tmp-fresh");
    assert.equal(fresh.tmpID, "tmp-fresh", "a request issued for the new child goes out");
    assert.equal(calls.length, 1);
});

test("nothing is sent while no sidecar child has reported its port", async () => {
    let secret = "";
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], type: "RCS" }
    }));
    const sender = new RcsSender({
        source: () => ({ baseUrl: () => "http://127.0.0.1:0", secret }),
        logger: silent,
        fetchImpl
    });

    const error = await sender.sendText("conv1", "hello", "tmp-1").then(
        () => assert.fail("no request may leave before a child holds the port"),
        (rejection: unknown) => rejection
    );
    assert.ok(error instanceof RcsSendError);
    assert.equal(error.status, "sender_stopped_not_dispatched");
    assert.equal(isRetryableRcsSendError(error), true);
    assert.equal(calls.length, 0, "no bearer-less request reaches the network");

    secret = "SECRET-2";
    assert.equal((await sender.sendText("conv1", "hello", "tmp-2")).tmpID, "tmp-2");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.auth, "Bearer SECRET-2");
});

test("stop cancels an admitted request and stays finite when the transport ignores its abort", async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return await new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;
    const sender = new RcsSender({ source, logger: silent, fetchImpl, stopDrainMs: 20 });

    void sender.sendText("conv1", "hello", "tmp-1").catch(() => undefined);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(signal?.aborted, false);

    await assert.rejects(sender.stop(), /RCS sender shutdown did not complete/);
    assert.equal(signal?.aborted, true, "stop aborts the request it admitted");
    await assert.rejects(
        sender.sendText("conv1", "after stop", "tmp-2"),
        (error: unknown) => error instanceof RcsSendError && error.status === "sender_stopped_not_dispatched"
    );
});

test("send-message on an RCS guid sends one attempt envelope and keeps the app tempGuid", async () => {
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], messageID: "", type: "RCS" }
    }));
    const idempotency = new IdempotencyCache<SendResult>();
    const { by } = setup({ fetchImpl, idempotency });
    const request = {
        input: {
            chatGuid: RCS_CHAT_GUID,
            text: "hi there",
            tempGuid: "temp-abc",
            clientAttemptGeneration: 3
        },
        credential: "pw"
    };
    try {
        const first = await executeOperation(by("send-message"), request, ctx, auth);
        const replay = await executeOperation(by("send-message"), request, ctx, auth);
        const firstData = first.data as SendResult;
        const replayData = replay.data as SendResult;
        assert.equal(first.status, 200);
        assert.equal(firstData.guid, "temp-abc");
        assert.equal(replayData.guid, "temp-abc");
        assert.equal(firstData.viaPrivateApi, false);
        assert.equal(calls.length, 1, "the same tempGuid reuses one admitted physical attempt");
        assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send");
        assert.equal(calls[0]!.method, "POST");
        assert.equal(calls[0]!.auth, "Bearer SECRET-1");
        assert.equal(calls[0]!.body?.["conversationID"], "conv1");
        assert.equal(calls[0]!.body?.["text"], "hi there");
        const correlation = parseRcsAttemptCorrelation(calls[0]!.body?.["tmpID"]);
        assert.equal(correlation?.tempGuid, "temp-abc");
        assert.ok(correlation?.attemptGuid, "the wire correlation owns an immutable attempt id");
        assert.equal(correlation.clientAttemptGeneration, 3);
        assert.equal(firstData.attemptGuid, correlation.attemptGuid);
        assert.equal(firstData.clientAttemptGeneration, 3);
        assert.deepEqual(replayData, firstData, "idempotent replay returns the same public attempt id");
        assert.equal(Object.hasOwn(firstData, "tmpID"), false, "the opaque sidecar correlation stays private");
    } finally {
        idempotency.close();
    }
});

test("send-message on an RCS guid sends the cache's short tmp id when it mints one", async () => {
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], messageID: "", type: "RCS" }
    }));
    const idempotency = new IdempotencyCache<SendResult>();
    const minted: Array<Parameters<RcsChatCache["mintOutboundTmpId"]>[0]> = [];
    const { by } = setup({
        fetchImpl,
        idempotency,
        cache: {
            upsertConversation: () => undefined,
            mintOutboundTmpId: input => {
                minted.push(input);
                return "tmp_000000000041";
            },
            openOutboundSendRecord: () => undefined,
            closeOutboundSendRecord: () => false
        }
    });
    try {
        const sent = await executeOperation(
            by("send-message"),
            {
                input: { chatGuid: RCS_CHAT_GUID, text: "short", tempGuid: "temp-op-short", clientAttemptGeneration: 1 },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(sent.status, 200);
        assert.equal(calls[0]!.body?.["tmpID"], "tmp_000000000041");
        assert.equal(minted[0]?.conversationId, "conv1");
        assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "temp-op-short");
        assert.deepEqual(minted[0]?.content, { text: "short" }, "the words it sends are recorded for linking");
        assert.equal((sent.data as SendResult).guid, "temp-op-short", "the app still gets its own temp guid back");
    } finally {
        idempotency.close();
    }
});

test("send-message on an iMessage guid still hits the MessageSender unchanged (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        {
            input: { chatGuid: "iMessage;-;+15551234567", text: "hi" },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(Object.hasOwn(r.data as object, "attemptGuid"), false);
    assert.equal(transport.requests[0]!.action, "send-message");
    // The sidecar was never touched.
    assert.equal(calls.length, 0);
});

const IDEMPOTENT_RCS_TARGET_CASES = [
    {
        name: "send-message",
        input: {
            chatGuid: RCS_CHAT_GUID,
            text: "hi",
            tempGuid: "unavailable-text",
            clientAttemptGeneration: 1
        }
    },
    {
        name: "new-chat",
        input: {
            addresses: ["+15551234567"],
            message: "hi",
            service: "rCs",
            providerEpoch: PROVIDER_EPOCH,
            tempGuid: "unavailable-new-chat",
            clientAttemptGeneration: 1
        }
    },
    {
        name: "send-attachment",
        input: {
            chatGuid: RCS_CHAT_GUID,
            name: "note.txt",
            data: "QQ==",
            tempGuid: "unavailable-attachment",
            clientAttemptGeneration: 1
        }
    },
    {
        name: "send-contact",
        input: {
            chatGuid: RCS_CHAT_GUID,
            firstName: "Ada",
            tempGuid: "unavailable-contact",
            clientAttemptGeneration: 1
        }
    }
] as const;

const RCS_TARGET_CASES = [
    ...IDEMPOTENT_RCS_TARGET_CASES,
    {
        name: "send-reaction",
        input: { chatGuid: RCS_CHAT_GUID, messageGuid: RCS_MESSAGE_GUID, reactionType: "love" }
    },
    {
        name: "start-typing",
        input: { guid: RCS_CHAT_GUID }
    },
    {
        name: "mark-chat-read",
        input: { guid: RCS_CHAT_GUID }
    }
] as const;

async function assertRcsTargetsFailClosed(
    setupOptions: NonNullable<Parameters<typeof setup>[0]>,
    expected: { type: "rcs_unavailable" | "bridge_unavailable"; message: string }
): Promise<void> {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const idempotency = new FailOnIdempotencyConsult();
    const harness = setup({ ...setupOptions, fetchImpl, idempotency });

    for (const fixture of RCS_TARGET_CASES) {
        const response = await executeOperation(
            harness.by(fixture.name),
            { input: fixture.input, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(response.status, 503, fixture.name);
        assert.equal(response.error?.type, expected.type, fixture.name);
        assert.equal(response.error?.retryable, true, fixture.name);
        assert.equal(response.error?.message, expected.message, fixture.name);
    }

    assert.equal(harness.transport.requests.length, 0, "RCS identities never reach the iMessage helper");
    assert.equal(harness.runner.calls.length, 0, "RCS identities never reach AppleScript");
    assert.equal(harness.attachmentStager.staged.length, 0, "RCS identities never enter iMessage staging");
    assert.equal(calls.length, 0, "availability failures never dial the RCS sidecar");
    assert.equal(idempotency.runCalls, 0, "availability failures never consult or mutate idempotency");
}

test("disabled RCS targets fail closed instead of falling through to iMessage", async () => {
    await assertRcsTargetsFailClosed(
        { rcsEnabled: false },
        {
            type: "rcs_unavailable",
            message: "The RCS bridge is temporarily unavailable. Try again in a moment."
        }
    );
});

test("unwired RCS targets fail closed instead of falling through to iMessage", async () => {
    await assertRcsTargetsFailClosed(
        { rcsEnabled: true, wireRcsSender: false },
        {
            type: "rcs_unavailable",
            message: "The RCS bridge is temporarily unavailable. Try again in a moment."
        }
    );
});

test("legacy and stale RCS identities fail before sidecar or iMessage effects", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const idempotency = new FailOnIdempotencyConsult();
    const harness = setup({ fetchImpl, idempotency });
    const cases = [
        {
            name: "legacy chat",
            operation: "send-message",
            input: { chatGuid: "RCS;-;conv1", text: "hi", tempGuid: "legacy-chat-send" }
        },
        {
            name: "stale chat",
            operation: "send-message",
            input: {
                chatGuid: rcsChatGuid("conv1", STALE_PROVIDER_EPOCH),
                text: "hi",
                tempGuid: "stale-chat-send"
            }
        },
        {
            name: "legacy message",
            operation: "send-reaction",
            input: { chatGuid: RCS_CHAT_GUID, messageGuid: "rcs-m42", reactionType: "love" }
        },
        {
            name: "stale message",
            operation: "send-reaction",
            input: {
                chatGuid: RCS_CHAT_GUID,
                messageGuid: rcsMessageGuid("m42", STALE_PROVIDER_EPOCH),
                reactionType: "love"
            }
        }
    ] as const;

    try {
        for (const fixture of cases) {
            const response = await executeOperation(
                harness.by(fixture.operation),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, 503, fixture.name);
            assert.equal(response.error?.type, "bridge_unavailable", fixture.name);
            assert.equal(response.error?.retryable, true, fixture.name);
        }
    } finally {
        idempotency.close();
    }

    assert.equal(calls.length, 0, "rejected provider identities never dial the RCS sidecar");
    assert.equal(harness.transport.requests.length, 0, "rejected RCS identities never reach iMessage");
    assert.equal(harness.runner.calls.length, 0, "rejected RCS identities never reach AppleScript");
    assert.equal(harness.attachmentStager.staged.length, 0, "rejected RCS identities never stage media");
    assert.equal(idempotency.runCalls, 0, "rejected provider identities do not reserve idempotency keys");
});

test("active idempotent RCS targets keep the single pre-idempotency route decision", async () => {
    const conversation: RcsSidecarConversation = {
        conversationID: "conv-active",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "",
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { calls, fetchImpl } = makeFetch(call =>
        call.url.endsWith("/conversations")
            ? { json: conversation }
            : { json: { status: "SUCCESS", tmpID: call.body?.["tmpID"] ?? "active-route", type: "RCS" } }
    );
    let readinessChecks = 0;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-active-idempotency-"));
    const idempotency = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    const harness = setup({
        fetchImpl,
        idempotency: idempotency.send as IdempotencyCache<SendResult>,
        rcsReady: () => {
            readinessChecks += 1;
            return true;
        }
    });
    const expectedReadinessChecks = {
        "send-message": 2,
        "new-chat": 4,
        "send-attachment": 3,
        "send-contact": 3
    } as const;

    try {
        for (const fixture of IDEMPOTENT_RCS_TARGET_CASES) {
            const firstNewCall = calls.length;
            const checksBeforeRequest = readinessChecks;
            const response = await executeOperation(
                harness.by(fixture.name),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, 200, `${fixture.name}: ${JSON.stringify(response)}`);
            const correlation = calls
                .slice(firstNewCall)
                .map(call => parseRcsAttemptCorrelation(call.body?.["tmpID"]))
                .find(candidate => candidate?.attemptGuid);
            assert.ok(correlation?.attemptGuid, `${fixture.name}: one exact attempt reaches the sidecar`);
            assert.equal(correlation.clientAttemptGeneration, 1, fixture.name);
            const data = response.data as Record<string, unknown>;
            assert.equal(data["attemptGuid"], correlation.attemptGuid, fixture.name);
            assert.equal(data["clientAttemptGeneration"], 1, fixture.name);
            assert.equal(Object.hasOwn(data, "tmpID"), false, fixture.name);
            assert.equal(
                readinessChecks - checksBeforeRequest,
                expectedReadinessChecks[fixture.name],
                `${fixture.name}: admission and every post-await dispatch boundary recheck readiness`
            );
        }
    } finally {
        idempotency.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("durable RCS replay values remain bound to their database key and attempt token", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-replay-owner-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    const composition = composeSendIdempotency({ directory: dir, ttlMs: 60_000 });
    try {
        await assert.rejects(
            composition.send.run("logical-zero", "request-zero", async lease => ({
                guid: "different-logical-send",
                viaPrivateApi: false,
                attemptGuid: lease.attemptGuid,
                clientAttemptGeneration: 1
            })),
            IdempotencyOutcomeUnknownError
        );
        await assert.rejects(
            composition.send.run("logical-one", "request-one", async lease => ({
                guid: rcsChatGuid("conversation", PROVIDER_EPOCH),
                tempGuid: "different-logical-send",
                attemptGuid: lease.attemptGuid,
                clientAttemptGeneration: 1
            })),
            IdempotencyOutcomeUnknownError
        );
        await composition.send.run("logical-two", "request-two", async lease => ({
            guid: rcsChatGuid("conversation", PROVIDER_EPOCH),
            tempGuid: "logical-two",
            attemptGuid: lease.attemptGuid,
            clientAttemptGeneration: 1
        }));
    } finally {
        composition.close();
    }

    try {
        const db = new Database(dbPath);
        try {
            db.prepare("UPDATE send_idempotency SET token = ? WHERE key = ?").run(
                "00000000-0000-4000-8000-000000000000",
                "logical-two"
            );
        } finally {
            db.close();
        }
        // The tampered row is never replayed. Its file can no longer be loaded, so the whole send
        // history refuses every send (it used to stop Gator at startup instead).
        const reopened = composeSendIdempotency({ directory: dir, ttlMs: 60_000 });
        try {
            assert.equal(reopened.send.isPersistenceAvailable(), false);
            await assert.rejects(
                reopened.send.run("logical-two", "request-two", async () => {
                    throw new Error("a refused send history must not run work");
                }),
                error => error instanceof IdempotencyCacheError && error.type === "idempotency_persistence_unavailable"
            );
        } finally {
            reopened.close();
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("send-message RCS: a non-SUCCESS sidecar status maps to the standard error envelope (500)", async () => {
    const { fetchImpl } = makeFetch(() => ({
        json: { status: "FAILURE_4", tmpID: "t", messageID: "", type: "SMS" }
    }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: RCS_CHAT_GUID, text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["FAILURE_4"]);
});

test("send-message RCS: an HTTP error from the sidecar maps to the standard error envelope (500)", async () => {
    const { fetchImpl } = makeFetch(() => ({
        status: 502,
        json: { error: "phone offline" }
    }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: RCS_CHAT_GUID, text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["phone offline"]);
});

test("attempt-aware RCS new-chat refuses absent and volatile retry ledgers before any effect", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const cached: RcsSidecarConversation[] = [];
    const volatile = new IdempotencyCache<SendResult>();

    try {
        for (const [label, idempotency] of [
            ["absent", undefined],
            ["volatile", volatile]
        ] as const) {
            const harness = setup({
                fetchImpl,
                cache: {
                    upsertConversation: conversation => cached.push(conversation),
                    mintOutboundTmpId: () => undefined,
                    openOutboundSendRecord: () => undefined,
                    closeOutboundSendRecord: () => false
                },
                ...(idempotency ? { idempotency } : {})
            });
            const response = await executeOperation(
                harness.by("new-chat"),
                {
                    input: {
                        addresses: ["+15559998888"],
                        message: "hello",
                        service: "RCS",
                        providerEpoch: PROVIDER_EPOCH,
                        tempGuid: `share-new-chat-${label}`,
                        clientAttemptGeneration: 1
                    },
                    credential: "pw"
                },
                ctx,
                auth
            );
            assert.equal(response.status, 503, label);
            assert.equal(response.error?.type, "idempotency_persistence_unavailable", label);
            assert.equal(harness.transport.requests.length, 0, label);
        }
    } finally {
        volatile.close();
    }

    assert.equal(calls.length, 0, "the sidecar cannot create a conversation or send the initial message");
    assert.equal(cached.length, 0, "the rejected conversation cannot reach the shared RCS cache");
});

test("new-chat with service RCS creates via the sidecar, caches it, and returns an RCS;-; chat", async () => {
    const conv: RcsSidecarConversation = {
        conversationID: "conv-new",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "",
        participants: ["+15559998888"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { calls, fetchImpl } = makeFetch(call =>
        call.url.endsWith("/conversations")
            ? { json: conv }
            : {
                  json: {
                      status: "SUCCESS",
                      tmpID: call.body?.["tmpID"],
                      messageID: "",
                      type: "RCS"
                  }
              }
    );
    const cached: RcsSidecarConversation[] = [];
    const cache: RcsChatCache = {
        upsertConversation: c => cached.push(c),
        mintOutboundTmpId: () => undefined,
        openOutboundSendRecord: () => undefined,
        closeOutboundSendRecord: () => false
    };
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-new-chat-direct-"));
    const idempotency = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    try {
        const { by } = setup({
            fetchImpl,
            cache,
            idempotency: idempotency.send as IdempotencyCache<SendResult>
        });
        const r = await executeOperation(
            by("new-chat"),
            {
                input: {
                    addresses: ["+15559998888"],
                    message: "hello",
                    service: "RCS",
                    providerEpoch: PROVIDER_EPOCH,
                    tempGuid: "new-chat-direct",
                    clientAttemptGeneration: 2
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(r.status, 200);
        assert.equal((r.data as { guid: string }).guid, rcsChatGuid("conv-new", PROVIDER_EPOCH));
        // Created via the sidecar, cached, and the initial message was sent.
        assert.equal(calls[0]!.url, "http://127.0.0.1:8099/conversations");
        assert.deepEqual(calls[0]!.body, { address: "+15559998888" });
        assert.equal(cached.length, 1);
        assert.equal(cached[0]!.conversationID, "conv-new");
        const sendCall = calls.find(c => c.url.endsWith("/send"));
        assert.ok(sendCall);
        const correlation = parseRcsAttemptCorrelation(sendCall.body?.["tmpID"]);
        assert.equal((r.data as { tempGuid?: string }).tempGuid, correlation?.tempGuid);
        assert.equal((r.data as { attemptGuid?: string }).attemptGuid, correlation?.attemptGuid);
        assert.equal(correlation?.clientAttemptGeneration, 2);
        assert.equal((r.data as { clientAttemptGeneration?: number }).clientAttemptGeneration, 2);
        assert.equal(Object.hasOwn(r.data as object, "tmpID"), false);
    } finally {
        idempotency.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("new-chat's first message carries the cache's short tmp id", async () => {
    const conv: RcsSidecarConversation = {
        conversationID: "conv-new-short",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "",
        participants: ["+15559998877"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { calls, fetchImpl } = makeFetch(call =>
        call.url.endsWith("/conversations")
            ? { json: conv }
            : { json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], messageID: "", type: "RCS" } }
    );
    const minted: Array<Parameters<RcsChatCache["mintOutboundTmpId"]>[0]> = [];
    const cache: RcsChatCache = {
        upsertConversation: () => undefined,
        mintOutboundTmpId: input => {
            minted.push(input);
            return "tmp_000000000051";
        },
        openOutboundSendRecord: () => undefined,
        closeOutboundSendRecord: () => false
    };
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-new-chat-short-"));
    const idempotency = composeSendIdempotency({ directory, ttlMs: 5 * 60_000 });
    try {
        const { by } = setup({ fetchImpl, cache, idempotency: idempotency.send as IdempotencyCache<SendResult> });
        const r = await executeOperation(
            by("new-chat"),
            {
                input: {
                    addresses: ["+15559998877"],
                    message: "hello",
                    service: "RCS",
                    providerEpoch: PROVIDER_EPOCH,
                    tempGuid: "new-chat-short",
                    clientAttemptGeneration: 1
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(r.status, 200);
        assert.equal(calls.find(c => c.url.endsWith("/send"))?.body?.["tmpID"], "tmp_000000000051");
        assert.equal(minted[0]?.conversationId, "conv-new-short", "minted for the conversation it sends to");
        assert.equal(parseRcsAttemptCorrelation(minted[0]?.correlation)?.tempGuid, "new-chat-short");
        assert.deepEqual(minted[0]?.content, { text: "hello" }, "the first text is recorded for linking");
    } finally {
        idempotency.close();
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test("new-chat rejects missing or stale provider epochs before any effect", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const cached: RcsSidecarConversation[] = [];
    const idempotency = new FailOnIdempotencyConsult();
    const harness = setup({
        fetchImpl,
        cache: {
            upsertConversation: conversation => cached.push(conversation),
            mintOutboundTmpId: () => undefined,
            openOutboundSendRecord: () => undefined,
            closeOutboundSendRecord: () => false
        },
        idempotency
    });
    const baseInput = {
        addresses: ["+15559998888"],
        message: "hello",
        service: "RCS",
        tempGuid: "new-chat-provider-epoch",
        clientAttemptGeneration: 1
    };

    try {
        const missing = await executeOperation(
            harness.by("new-chat"),
            { input: baseInput, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(missing.status, 400);

        const stale = await executeOperation(
            harness.by("new-chat"),
            { input: { ...baseInput, providerEpoch: STALE_PROVIDER_EPOCH }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(stale.status, 503);
        assert.equal(stale.error?.type, "bridge_unavailable");
        assert.equal(stale.error?.retryable, true);
    } finally {
        idempotency.close();
    }

    assert.equal(calls.length, 0, "invalid new-chat epochs never dial the RCS sidecar");
    assert.equal(cached.length, 0, "invalid new-chat epochs never populate the RCS cache");
    assert.equal(harness.transport.requests.length, 0, "invalid new-chat epochs never reach iMessage");
    assert.equal(idempotency.runCalls, 0, "invalid new-chat epochs do not reserve idempotency keys");
});

test("new-chat with service RCS rejects multiple addresses instead of silently dropping recipients", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { by, transport, runner } = setup({ fetchImpl });
    const response = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: ["+15550001111", "+15550002222"],
                message: "hello",
                service: "RCS",
                providerEpoch: PROVIDER_EPOCH
            },
            credential: "pw"
        },
        ctx,
        auth
    );

    assert.equal(response.status, 400);
    assert.deepEqual(calls, []);
    assert.deepEqual(transport.requests, []);
    assert.deepEqual(runner.calls, []);
});

test("RCS success survives restart and >15m, replaying the original attempt for a new client generation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-new-chat-idempotency-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    let now = 10_000;
    const conv: RcsSidecarConversation = {
        conversationID: "conv-private",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Private Group Name",
        participants: ["+15559998888"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { calls, fetchImpl } = makeFetch(call =>
        call.url.endsWith("/conversations")
            ? { json: conv }
            : {
                  json: {
                      status: "SUCCESS",
                      tmpID: call.body?.["tmpID"],
                      messageID: "",
                      type: "RCS"
                  }
              }
    );
    const firstComposition = composeSendIdempotency({
        directory: dir,
        ttlMs: 15 * 60_000,
        now: () => now
    });

    const request = {
        input: {
            addresses: ["+15559998888"],
            message: "private initial message",
            service: "RCS",
            providerEpoch: PROVIDER_EPOCH,
            tempGuid: "new-chat-private",
            clientAttemptGeneration: 1
        },
        credential: "pw"
    };
    let firstData: Record<string, unknown> | undefined;

    try {
        const { by } = setup({
            fetchImpl,
            idempotency: firstComposition.send as IdempotencyCache<SendResult>
        });
        const response = await executeOperation(by("new-chat"), request, ctx, auth);
        assert.equal(response.status, 200);
        firstData = response.data as Record<string, unknown>;
    } finally {
        firstComposition.close();
    }

    {
        const db = new Database(dbPath, { readonly: true });
        try {
            const row = db.prepare("SELECT value_json, expires_at FROM send_idempotency").get() as {
                value_json: string;
                expires_at: number;
            };
            assert.deepEqual(JSON.parse(row.value_json), firstData);
            assert.equal(firstData?.["tempGuid"], "new-chat-private");
            assert.equal(typeof firstData?.["attemptGuid"], "string");
            assert.equal(firstData?.["clientAttemptGeneration"], 1);
            assert.ok(
                row.expires_at >= now + 90 * 24 * 60 * 60 * 1000,
                "RCS success uses the 90-day correlation horizon instead of the 15-minute default"
            );
            assert.doesNotMatch(row.value_json, /15559998888|Private Group Name|private initial message/);
        } finally {
            db.close();
        }
    }

    now += 16 * 60_000;
    const replayComposition = composeSendIdempotency({
        directory: dir,
        ttlMs: 15 * 60_000,
        now: () => now
    });
    try {
        const callsBeforeReplay = calls.length;
        const { by } = setup({
            fetchImpl,
            idempotency: replayComposition.send as IdempotencyCache<SendResult>
        });
        const replay = await executeOperation(
            by("new-chat"),
            {
                ...request,
                input: { ...request.input, clientAttemptGeneration: 2 }
            },
            ctx,
            auth
        );
        assert.equal(replay.status, 200);
        assert.deepEqual(replay.data, firstData);
        assert.equal(
            (replay.data as Record<string, unknown>)["clientAttemptGeneration"],
            1,
            "durable replay returns the generation that owns the retained physical attempt"
        );
        assert.equal(calls.length, callsBeforeReplay, "restart replay does not dial the sidecar again");
    } finally {
        replayComposition.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("iMessage new-chat without a retry ledger fails closed without routing to RCS", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { by, transport } = setup({ fetchImpl });
    const r = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: ["+15551234567"],
                message: "hi",
                service: "iMessage",
                tempGuid: "imessage-without-ledger"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "idempotency_persistence_unavailable");
    assert.equal(transport.requests.length, 0);
    assert.equal(calls.length, 0);
});

test("RCS read/start-typing use real routes while unsupported stop-typing and unread fail honestly", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true } }));
    const { transport, by } = setup({ fetchImpl });
    const read = await executeOperation(
        by("mark-chat-read"),
        { input: { guid: RCS_CHAT_GUID }, credential: "pw" },
        ctx,
        auth
    );
    const startT = await executeOperation(
        by("start-typing"),
        { input: { guid: RCS_CHAT_GUID }, credential: "pw" },
        ctx,
        auth
    );
    const stopT = await executeOperation(
        by("stop-typing"),
        { input: { guid: RCS_CHAT_GUID }, credential: "pw" },
        ctx,
        auth
    );
    const unread = await executeOperation(
        by("mark-chat-unread"),
        { input: { guid: RCS_CHAT_GUID }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(read.status, 200);
    assert.equal((read.data as { read: boolean }).read, true);
    assert.equal((startT.data as { typing: boolean }).typing, true);
    assert.equal(stopT.status, 400);
    assert.equal(stopT.error?.type, "unsupported_rcs_action");
    assert.equal(stopT.error?.retryable, false);
    assert.equal(stopT.error?.message, "Stopping typing is not supported for RCS.");
    assert.equal(unread.status, 400);
    assert.equal(unread.error?.type, "unsupported_rcs_action");
    assert.equal(unread.error?.retryable, false);
    assert.equal(unread.error?.message, "Marking a chat unread is not supported for RCS.");
    // No Private-API transport calls (would be an error on an RCS guid).
    assert.equal(transport.requests.length, 0);
    // Only the two capabilities the sidecar really implements reach it.
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/mark-read");
    assert.deepEqual(calls[0]!.body, { conversationID: "conv1" });
    assert.equal(calls[1]!.url, "http://127.0.0.1:8099/typing");
    assert.deepEqual(calls[1]!.body, { conversationID: "conv1", typing: true });
    assert.equal(calls[1]!.auth, "Bearer SECRET-1");

    const disabled = setup({ rcsEnabled: false });
    for (const name of ["stop-typing", "mark-chat-unread"] as const) {
        const response = await executeOperation(
            disabled.by(name),
            { input: { guid: "RCS;-;conv-disabled" }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(response.status, 400, `${name} stays unsupported when RCS is disabled`);
        assert.equal(response.error?.type, "unsupported_rcs_action");
    }
    assert.equal(disabled.transport.requests.length, 0, "RCS guids never reach the iMessage helper");
});

test("send-reaction on an RCS guid maps the tapback → emoji + add/remove and targets the sidecar message id", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({
        json: { ok: true, success: true }
    }));
    const { transport, by } = setup({ fetchImpl });
    const add = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: RCS_CHAT_GUID,
                reactionType: "love",
                messageGuid: RCS_MESSAGE_GUID
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    const remove = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: RCS_CHAT_GUID,
                reactionType: "-laugh",
                messageGuid: RCS_MESSAGE_GUID
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(add.status, 200);
    assert.equal((add.data as { guid: string }).guid, RCS_MESSAGE_GUID);
    assert.equal(remove.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send-reaction");
    assert.deepEqual(calls[0]!.body, {
        conversationID: "conv1",
        messageID: "m42",
        emoji: "❤️",
        action: "add"
    });
    assert.deepEqual(calls[1]!.body, {
        conversationID: "conv1",
        messageID: "m42",
        emoji: "😂",
        action: "remove"
    });
    // The iMessage Private API was never touched.
    assert.equal(transport.requests.length, 0);
});

test("send-reaction RCS: an unrepresentable tapback (no RCS emoji) is rejected by the guard, never dialed", async () => {
    // A tapback with no RCS-emoji representation (e.g. a "sticker" tapback) must be rejected by the
    // resolveOutboundReaction guard BEFORE any sidecar call — not surface as a downstream fetch error.
    const { calls, fetchImpl } = makeFetch(() => ({
        json: { ok: true, success: true }
    }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: RCS_CHAT_GUID,
                reactionType: "sticker",
                messageGuid: RCS_MESSAGE_GUID
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
    assert.equal(r.error?.type, "unsupported_rcs_reaction");
    assert.equal(r.error?.retryable, false);
    assert.equal(r.error?.message, "This tapback is not supported for RCS.");
    // The guard fired pre-flight: the sidecar and Private API were never touched.
    assert.equal(calls.length, 0);
    assert.equal(transport.requests.length, 0);
});

test("send-reaction RCS: a sidecar success:false rejection maps to the standard error envelope (500)", async () => {
    // The sidecar acked the HTTP request (ok) but Google Messages rejected the reaction (success:false);
    // the success-flag guard must throw so the op reports failure, not silently ack a dropped reaction.
    const { calls, fetchImpl } = makeFetch(() => ({
        json: { ok: true, success: false }
    }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: RCS_CHAT_GUID,
                reactionType: "love",
                messageGuid: RCS_MESSAGE_GUID
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["not accepted by Google Messages"]);
    // It did reach the sidecar (unlike the guard case), then rejected on the success flag.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send-reaction");
});

test("send-reaction on an iMessage guid never falls through to RCS or the broad helper", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                reactionType: "like",
                messageGuid: "GUID-9",
                partIndex: 0
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    // This fixture's chat.db has no such chat, so the exact-chat proof refuses it first (A03).
    assert.equal(r.status, 400);
    assert.equal(r.error?.type, "imessage_reaction_invalid_target");
    assert.equal(transport.requests.length, 0);
    assert.equal(calls.length, 0);
});

test("send-attachment on an RCS guid routes to /send-media with an inferred MIME + logical ack", async () => {
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], messageID: "", type: "RCS" }
    }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-attachment"),
        {
            input: {
                chatGuid: RCS_CHAT_GUID,
                name: "photo.jpg",
                data: "AAAA",
                subject: "look!",
                tempGuid: "t-9",
                clientAttemptGeneration: 5
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "t-9");
    assert.equal((r.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send-media");
    const body = calls[0]!.body;
    assert.ok(body);
    const { tmpID, ...bodyWithoutCorrelation } = body;
    assert.deepEqual(bodyWithoutCorrelation, {
        conversationID: "conv1",
        text: "look!",
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        dataBase64: "AAAA"
    });
    const correlation = parseRcsAttemptCorrelation(tmpID);
    assert.equal(correlation?.tempGuid, "t-9");
    assert.ok(correlation?.attemptGuid);
    assert.equal(correlation?.clientAttemptGeneration, 5);
    assert.equal((r.data as SendResult).clientAttemptGeneration, 5);
    assert.equal(transport.requests.length, 0);
});

test("send-attachment on an iMessage guid is unaffected by RCS routing (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    await executeOperation(
        by("send-attachment"),
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                name: "a.png",
                data: "AAAA"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(transport.requests[0]!.action, "send-attachment");
    assert.equal(calls.length, 0);
});

// ---- SEC-11 sender log privacy canaries ----

test("RcsSender success/start logs retain only fixed operation labels and safe counts", async () => {
    const privateCanary = "PRIVATE_RCS_SUCCESS_CANARY_1f6d";
    const privateUrlCanary = "PRIVATE_RCS_URL_CANARY_8b31";
    const privateSecretCanary = "PRIVATE_RCS_SECRET_CANARY_990a";
    const logger = new CapturingLogger();
    const { calls, fetchImpl } = makeFetch(call => {
        if (call.url.endsWith("/send-reaction")) return { json: { ok: true, success: true } };
        if (call.url.endsWith("/mark-read") || call.url.endsWith("/typing")) return { json: { ok: true } };
        if (call.url.endsWith("/conversations")) {
            return {
                json: {
                    conversationID: privateCanary,
                    type: "RCS",
                    name: privateCanary,
                    participants: [privateCanary],
                    isGroup: false,
                    lastMessageSnippet: privateCanary,
                    lastMessageTimestampMs: 0,
                    unread: false
                }
            };
        }
        return { json: { status: "SUCCESS", tmpID: privateCanary, type: "RCS" } };
    });
    const privateSource = () => ({
        baseUrl: () => `https://${privateUrlCanary}.invalid/private`,
        secret: privateSecretCanary
    });
    const sender = new RcsSender({ source: privateSource, logger, fetchImpl });
    const text = `message-${privateCanary}`;
    const caption = `caption-${privateCanary}`;
    const fileName = `file-${privateCanary}.jpg`;
    const media = `base64-${privateCanary}`;

    await sender.sendText(privateCanary, text, privateCanary);
    await sender.getOrCreateConversation(privateCanary);
    await sender.sendMedia(privateCanary, caption, fileName, `image/${privateCanary}`, media, privateCanary);
    await sender.sendReaction(privateCanary, privateCanary, `emoji-${privateCanary}`, "switch");
    await sender.markRead(privateCanary, privateCanary);
    await sender.setTyping(privateCanary, true);

    assert.equal(calls.length, 6);
    assert.ok(
        calls.every(call => JSON.stringify(call.body).includes(privateCanary)),
        "canary must reach every request body"
    );
    assert.ok(
        calls.every(call => call.url.includes(privateUrlCanary)),
        "private URL must reach fetch"
    );
    assert.ok(
        calls.every(call => call.auth === `Bearer ${privateSecretCanary}`),
        "private bearer must reach fetch"
    );

    const logs = assertSafeLogCalls(logger, [privateCanary, privateUrlCanary, privateSecretCanary]);
    for (const operation of [
        "send-text",
        "create-conversation",
        "send-media",
        "send-reaction",
        "mark-read",
        "typing"
    ]) {
        assert.match(logs, new RegExp(`operation=${operation}`));
    }
    assert.match(logs, new RegExp(`text_chars=${text.length}(?:\\s|$)`));
    assert.match(logs, new RegExp(`caption_chars=${caption.length}(?:\\s|$)`));
    assert.match(logs, new RegExp(`filename_chars=${fileName.length}(?:\\s|$)`));
    assert.match(logs, new RegExp(`media_base64_chars=${media.length}(?:\\s|$)`));
    assert.match(logs, /action=switch/);
    assert.match(logs, /message_target=explicit/);
    assert.match(logs, /state=start/);
});

test("RcsSender transport failures omit raw errors while retaining safe classification metadata", async () => {
    const cases: {
        name: string;
        errorName: string;
        code?: string;
        expectedStatus: string;
        expectedLog: RegExp;
        preservesDetail: boolean;
    }[] = [
        {
            name: "timeout",
            errorName: "TimeoutError",
            expectedStatus: "timeout",
            expectedLog: /transport timeout; operation=send timeout_ms=300000; details=omitted/,
            preservesDetail: false
        },
        {
            name: "connection refusal",
            errorName: "TypeError",
            code: "ECONNREFUSED",
            expectedStatus: "sidecar_connection_refused",
            expectedLog: /transport=connection_refused; code=ECONNREFUSED/,
            preservesDetail: false
        },
        {
            name: "general fetch failure",
            errorName: "TypeError",
            code: "ECONNRESET",
            expectedStatus: "sidecar_unreachable",
            expectedLog: /transport=unreachable; code=ECONNRESET/,
            preservesDetail: false
        }
    ];

    for (const scenario of cases) {
        const privateCanary = `PRIVATE_RCS_TRANSPORT_${scenario.name.replaceAll(" ", "_")}_61c4`;
        const logger = new CapturingLogger();
        const attemptedUrls: string[] = [];
        const rejecting = (async (url: unknown) => {
            attemptedUrls.push(String(url));
            const error = new Error(privateCanary) as Error & { code?: string };
            error.name = scenario.errorName;
            if (scenario.code) error.code = scenario.code;
            throw error;
        }) as unknown as typeof fetch;
        const sender = new RcsSender({
            source: () => ({
                baseUrl: () => `https://${privateCanary}.invalid`,
                secret: privateCanary
            }),
            logger,
            fetchImpl: rejecting
        });

        await assert.rejects(sender.sendText(privateCanary, privateCanary, privateCanary), (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, scenario.expectedStatus);
            assert.equal(error.message.includes(privateCanary), scenario.preservesDetail);
            return true;
        });
        assert.equal(attemptedUrls.length, 1);
        assert.ok(attemptedUrls[0]!.includes(privateCanary), "private URL must reach fetch rejection path");
        const logs = assertSafeLogCalls(logger, [privateCanary]);
        assert.match(logs, scenario.expectedLog);
    }
});

test("RcsSender non-2xx logs omit private body detail for every request family", async () => {
    const privateInputCanary = "PRIVATE_RCS_HTTP_INPUT_354a";
    const privateBodyCanary = "PRIVATE_RCS_HTTP_BODY_c9ef";
    const logger = new CapturingLogger();
    const { calls, fetchImpl } = makeFetch(() => ({
        status: 502,
        json: { error: privateBodyCanary }
    }));
    const sender = new RcsSender({ source, logger, fetchImpl });
    const cases: { operation: string; run: () => Promise<unknown> }[] = [
        {
            operation: "send-text",
            run: () => sender.sendText(privateInputCanary, privateInputCanary, privateInputCanary)
        },
        {
            operation: "create-conversation",
            run: () => sender.getOrCreateConversation(privateInputCanary)
        },
        {
            operation: "send-media",
            run: () =>
                sender.sendMedia(
                    privateInputCanary,
                    privateInputCanary,
                    privateInputCanary,
                    privateInputCanary,
                    privateInputCanary,
                    privateInputCanary
                )
        },
        {
            operation: "send-reaction",
            run: () => sender.sendReaction(privateInputCanary, privateInputCanary, privateInputCanary, "add")
        },
        {
            operation: "mark-read",
            run: () => sender.markRead(privateInputCanary, privateInputCanary)
        },
        {
            operation: "typing",
            run: () => sender.setTyping(privateInputCanary, false)
        }
    ];

    for (const scenario of cases) {
        await assert.rejects(scenario.run, (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, "http_502");
            assert.match(error.message, new RegExp(privateBodyCanary));
            return true;
        });
    }

    assert.equal(calls.length, cases.length);
    assert.ok(calls.every(call => JSON.stringify(call.body).includes(privateInputCanary)));
    const logs = assertSafeLogCalls(logger, [privateInputCanary, privateBodyCanary]);
    for (const { operation } of cases) {
        assert.match(logs, new RegExp(`request failed; operation=${operation} http_status=502`));
    }
});

test("RcsSender Google-rejection logs map untrusted statuses to reviewed labels", async () => {
    const privateInputCanary = "PRIVATE_RCS_REJECT_INPUT_b814";
    const privateStatusCanary = "PRIVATE_RCS_REJECT_STATUS_15aa";
    const logger = new CapturingLogger();
    const { calls, fetchImpl } = makeFetch(call =>
        call.url.endsWith("/send-reaction")
            ? { json: { ok: false, success: false, error: privateStatusCanary } }
            : {
                  json: {
                      status: privateStatusCanary,
                      tmpID: privateInputCanary,
                      type: privateStatusCanary
                  }
              }
    );
    const sender = new RcsSender({ source, logger, fetchImpl });

    await assert.rejects(
        sender.sendText(privateInputCanary, privateInputCanary, privateInputCanary),
        (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, "send_failed");
            assert.equal(error.message.includes(privateStatusCanary), false);
            return true;
        }
    );
    await assert.rejects(
        sender.sendMedia(
            privateInputCanary,
            privateInputCanary,
            privateInputCanary,
            privateInputCanary,
            privateInputCanary,
            privateInputCanary
        ),
        (error: unknown) => {
            assert.ok(error instanceof RcsSendError);
            assert.equal(error.status, "send_failed");
            assert.equal(error.message.includes(privateStatusCanary), false);
            return true;
        }
    );
    await assert.rejects(
        sender.sendReaction(privateInputCanary, privateInputCanary, privateInputCanary, "remove"),
        (error: unknown) => error instanceof RcsSendError && error.status === "reaction_failed"
    );

    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => JSON.stringify(call.body).includes(privateInputCanary)));
    const logs = assertSafeLogCalls(logger, [privateInputCanary, privateStatusCanary]);
    assert.match(logs, /operation=send-text result_status=other/);
    assert.match(logs, /operation=send-media result_status=other/);
    assert.match(logs, /operation=send-reaction result_status=rejected/);
});

// ---- transport-failure typing + retryable classification (Step 4/5 hardening) ----

test("an ambiguous sidecar fetch rejection is typed 503 but not automatically retryable", async () => {
    const rejecting = (async () => {
        throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const s = new RcsSender({ source, logger: silent, fetchImpl: rejecting });
    await assert.rejects(
        s.sendText("conv-1", "hi", "tmp-1"),
        (e: unknown) => e instanceof RcsSendError && e.status === "sidecar_unreachable"
    );
    try {
        await s.sendMedia("conv-1", "", "a.jpg", "image/jpeg", "QUFB", "tmp-2");
        assert.fail("expected sendMedia to reject");
    } catch (e) {
        assert.ok(e instanceof RcsSendError && e.status === "sidecar_unreachable");
        assert.equal(rcsSendErrorCode(e), 503);
        assert.equal(isRetryableRcsSendError(e), false);
    }
});

test("timeout abort is typed 504 but not automatically retryable because delivery is ambiguous", async () => {
    const timingOut = (async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
    }) as unknown as typeof fetch;
    const s = new RcsSender({ source, logger: silent, fetchImpl: timingOut });
    try {
        await s.sendText("conv-1", "hi", "tmp-1");
        assert.fail("expected sendText to reject");
    } catch (e) {
        assert.ok(e instanceof RcsSendError && e.status === "timeout");
        assert.equal(rcsSendErrorCode(e), 504);
        assert.equal(isRetryableRcsSendError(e), false);
    }
});

test("isRetryableRcsSendError only classifies proven pre-dispatch failures as retryable", () => {
    assert.equal(isRetryableRcsSendError(new RcsSendError("sidecar_connection_refused", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("media_preparation_timeout", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_504", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_502", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_500", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("timeout", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("sidecar_unreachable", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_400", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_409", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("FAILURE_3", "x")), false);
    assert.equal(isRetryableRcsSendError(new Error("boom")), false);
});

test("ECONNREFUSED is distinguished as a safe pre-dispatch retry", async () => {
    const refused = new TypeError("fetch failed") as TypeError & {
        cause: { code: string };
    };
    refused.cause = { code: "ECONNREFUSED" };
    const rejecting = (async () => {
        throw refused;
    }) as unknown as typeof fetch;
    const s = new RcsSender({ source, logger: silent, fetchImpl: rejecting });
    try {
        await s.sendText("conv-1", "hi", "tmp-refused");
        assert.fail("expected sendText to reject");
    } catch (error) {
        assert.ok(error instanceof RcsSendError && error.status === "sidecar_connection_refused");
        assert.equal(rcsSendErrorCode(error), 503);
        assert.equal(isRetryableRcsSendError(error), true);
    }
});

test("wired but not-ready RCS targets fail fast with bridge_unavailable", async () => {
    await assertRcsTargetsFailClosed(
        { rcsReady: () => false },
        {
            type: "bridge_unavailable",
            message: "the RCS bridge is restarting — retry shortly"
        }
    );
});

test("send-attachment (JSON op) retains an outcome-unknown tombstone after an ambiguous failure", async () => {
    // A sidecar HTTP response arrives after dispatch may have begun. Replace the provisional ack
    // with a fail-closed tombstone so a same-tempGuid retry cannot deliver the picture twice.
    const { calls, fetchImpl } = makeFetch(() => ({
        status: 502,
        json: { error: "bridge sad" }
    }));
    const reported: {
        tempGuid: string;
        errorCode: number;
        retryable?: boolean;
    }[] = [];
    const { by } = setup({
        fetchImpl,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (tempGuid, _chatGuid, errorCode, retryable) =>
            void reported.push({ tempGuid, errorCode, retryable })
    });
    const input = {
        chatGuid: rcsChatGuid("conv-1", PROVIDER_EPOCH),
        name: "pic.jpg",
        data: "QUFB",
        tempGuid: "tmp-json-1"
    };

    const first = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);
    assert.equal(first.status, 200);
    assert.equal((first.data as { guid: string }).guid, "tmp-json-1"); // immediate ack

    // Await the async failure report. An HTTP 502 outcome is ambiguous, so it is not safe to
    // auto-retry and its idempotency entry must remain in place.
    for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
    assert.deepEqual(reported, [{ tempGuid: "tmp-json-1", errorCode: 502, retryable: false }]);
    assert.equal(calls.length, 1);

    // Retry with the SAME tempGuid: report the unknown outcome without a second sidecar call.
    const second = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);
    assert.equal(second.status, 500);
    assert.equal(second.error?.type, "idempotency_outcome_unknown");
    assert.equal(second.error?.retryable, false);
    assert.equal(calls.length, 1);
    assert.equal(reported.length, 1);
});

test("synchronous RCS attachment retains an ambiguous failure instead of redispatching", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({
        status: 502,
        json: { error: "bridge sad" }
    }));
    const { by } = setup({
        fetchImpl,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const input = {
        chatGuid: rcsChatGuid("conv-1", PROVIDER_EPOCH),
        name: "pic.jpg",
        data: "QUFB",
        tempGuid: "tmp-json-sync-unknown"
    };

    const first = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);
    const replay = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 500);
    assert.equal(first.error?.type, "idempotency_outcome_unknown");
    assert.equal(first.error?.retryable, false);
    assert.equal(replay.status, 500);
    assert.equal(replay.error?.type, "idempotency_outcome_unknown");
    assert.equal(calls.length, 1, "the same media request must reach the sidecar only once");
});

test("send-message retains an ambiguous HTTP 504 rejection so a same-tempGuid retry cannot double-send", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({
        status: 504,
        json: { error: "ack timed out" }
    }));
    const { by } = setup({
        fetchImpl,
        idempotency: new IdempotencyCache<SendResult>()
    });
    const input = {
        chatGuid: rcsChatGuid("conv-1", PROVIDER_EPOCH),
        text: "hello",
        tempGuid: "tmp-text-ambiguous"
    };

    const first = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const second = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 500);
    assert.equal(second.status, 500);
    assert.equal(calls.length, 1, "the second request replays the retained rejection without dispatching again");
});
