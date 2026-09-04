import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { buildActionOperations, type RcsChatCache } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { isRetryableRcsSendError, rcsSendErrorCode, RcsSender, RcsSendError } from "../src/rcs/RcsSender";
import { parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import type { RcsSidecarConversation } from "../src/rcs/rcsTypes";
import { createConsoleLogger } from "../src/core/logger";
import type { Logger } from "../src/core/logger";
import { RcsMediaDispatchGate } from "../src/api/attachmentUploadRoutes";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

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
        wireRcsSender?: boolean;
        idempotency?: IdempotencyCache<SendResult>;
        onRcsSendError?: (
            tempGuid: string,
            chatGuid: string,
            errorCode: number,
            retryable?: boolean,
            attemptGuid?: string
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

    const malformedConversation = { ...compatibleConversation, conversationID: "", participants: [privateCanary] };
    const { calls, fetchImpl } = makeFetch(() => ({ json: malformedConversation }));
    const cached: RcsSidecarConversation[] = [];
    const { by } = setup({ fetchImpl, cache: { upsertConversation: conversation => cached.push(conversation) } });
    const result = await executeOperation(
        by("new-chat"),
        {
            input: { addresses: [privateCanary], message: privateCanary, service: "RCS" },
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

test("send-message on an RCS guid sends one attempt envelope and keeps the app tempGuid", async () => {
    const { calls, fetchImpl } = makeFetch(call => ({
        json: { status: "SUCCESS", tmpID: call.body?.["tmpID"], messageID: "", type: "RCS" }
    }));
    const idempotency = new IdempotencyCache<SendResult>();
    const { by } = setup({ fetchImpl, idempotency });
    const request = {
        input: {
            chatGuid: "RCS;-;conv1",
            text: "hi there",
            tempGuid: "temp-abc"
        },
        credential: "pw"
    };
    try {
        const first = await executeOperation(by("send-message"), request, ctx, auth);
        const replay = await executeOperation(by("send-message"), request, ctx, auth);
        assert.equal(first.status, 200);
        assert.equal((first.data as { guid: string }).guid, "temp-abc");
        assert.equal((replay.data as { guid: string }).guid, "temp-abc");
        assert.equal((first.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
        assert.equal(calls.length, 1, "the same tempGuid reuses one admitted physical attempt");
        assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send");
        assert.equal(calls[0]!.method, "POST");
        assert.equal(calls[0]!.auth, "Bearer SECRET-1");
        assert.equal(calls[0]!.body?.["conversationID"], "conv1");
        assert.equal(calls[0]!.body?.["text"], "hi there");
        const correlation = parseRcsAttemptCorrelation(calls[0]!.body?.["tmpID"]);
        assert.equal(correlation?.tempGuid, "temp-abc");
        assert.ok(correlation?.attemptGuid, "the wire correlation owns an immutable attempt id");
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
    assert.equal(transport.requests[0]!.action, "send-message");
    // The sidecar was never touched.
    assert.equal(calls.length, 0);
});

const IDEMPOTENT_RCS_TARGET_CASES = [
    {
        name: "send-message",
        input: { chatGuid: "RCS;-;conv1", text: "hi", tempGuid: "unavailable-text" }
    },
    {
        name: "new-chat",
        input: {
            addresses: ["+15551234567"],
            message: "hi",
            service: "rCs",
            tempGuid: "unavailable-new-chat"
        }
    },
    {
        name: "send-attachment",
        input: {
            chatGuid: "RCS;-;conv1",
            name: "note.txt",
            data: "QQ==",
            tempGuid: "unavailable-attachment"
        }
    },
    {
        name: "send-contact",
        input: { chatGuid: "RCS;-;conv1", firstName: "Ada", tempGuid: "unavailable-contact" }
    }
] as const;

const RCS_TARGET_CASES = [
    ...IDEMPOTENT_RCS_TARGET_CASES,
    {
        name: "send-reaction",
        input: { chatGuid: "RCS;-;conv1", messageGuid: "rcs-message-1", reactionType: "love" }
    },
    {
        name: "start-typing",
        input: { guid: "RCS;-;conv1" }
    },
    {
        name: "mark-chat-read",
        input: { guid: "RCS;-;conv1" }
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

test("active idempotent RCS targets keep the single pre-idempotency route decision", async () => {
    const conversation: RcsSidecarConversation = {
        conversationID: "conv-active",
        type: "RCS",
        name: "",
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { fetchImpl } = makeFetch(call =>
        call.url.endsWith("/conversations")
            ? { json: conversation }
            : { json: { status: "SUCCESS", tmpID: call.body?.["tmpID"] ?? "active-route", type: "RCS" } }
    );
    let readinessChecks = 0;
    const idempotency = new IdempotencyCache<SendResult>();
    const harness = setup({
        fetchImpl,
        idempotency,
        rcsReady: () => {
            readinessChecks += 1;
            return true;
        }
    });

    try {
        for (const fixture of IDEMPOTENT_RCS_TARGET_CASES) {
            const response = await executeOperation(
                harness.by(fixture.name),
                { input: fixture.input, credential: "pw" },
                ctx,
                auth
            );
            assert.equal(response.status, 200, `${fixture.name}: ${JSON.stringify(response)}`);
        }
        assert.equal(readinessChecks, 4, "each idempotent RCS request classifies readiness exactly once");
    } finally {
        idempotency.close();
    }
});

test("send-message RCS: a non-SUCCESS sidecar status maps to the standard error envelope (500)", async () => {
    const { fetchImpl } = makeFetch(() => ({
        json: { status: "FAILURE_4", tmpID: "t", messageID: "", type: "SMS" }
    }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "RCS;-;conv1", text: "hi" }, credential: "pw" },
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
        { input: { chatGuid: "RCS;-;conv1", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["phone offline"]);
});

test("new-chat with service RCS creates via the sidecar, caches it, and returns an RCS;-; chat", async () => {
    const conv: RcsSidecarConversation = {
        conversationID: "conv-new",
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
    const cache: RcsChatCache = { upsertConversation: c => cached.push(c) };
    const { by } = setup({ fetchImpl, cache });
    const r = await executeOperation(
        by("new-chat"),
        {
            input: { addresses: ["+15559998888"], message: "hello", service: "RCS" },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "RCS;-;conv-new");
    // Created via the sidecar, cached, and the initial message was sent.
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/conversations");
    assert.deepEqual(calls[0]!.body, { address: "+15559998888" });
    assert.equal(cached.length, 1);
    assert.equal(cached[0]!.conversationID, "conv-new");
    assert.ok(calls.some(c => c.url.endsWith("/send")));
});

test("idempotent RCS new-chat persists only its minimal guid replay", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-rcs-new-chat-idempotency-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    const conv: RcsSidecarConversation = {
        conversationID: "conv-private",
        type: "RCS",
        name: "Private Group Name",
        participants: ["+15559998888"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false
    };
    const { fetchImpl } = makeFetch(call =>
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
    const idempotency = new IdempotencyCache<SendResult>({
        persistence: new SqliteIdempotencyStore<SendResult>(dbPath)
    });

    try {
        const { by } = setup({ fetchImpl, idempotency });
        const response = await executeOperation(
            by("new-chat"),
            {
                input: {
                    addresses: ["+15559998888"],
                    message: "private initial message",
                    service: "RCS",
                    tempGuid: "new-chat-private"
                },
                credential: "pw"
            },
            ctx,
            auth
        );
        assert.equal(response.status, 200);
    } finally {
        idempotency.close();
    }

    try {
        const db = new Database(dbPath, { readonly: true });
        try {
            const row = db.prepare("SELECT value_json FROM send_idempotency").get() as {
                value_json: string;
            };
            assert.deepEqual(JSON.parse(row.value_json), {
                guid: "RCS;-;conv-private"
            });
            assert.doesNotMatch(row.value_json, /15559998888|Private Group Name|private initial message/);
        } finally {
            db.close();
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("new-chat with service iMessage is unaffected by RCS routing (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("new-chat"),
        {
            input: {
                addresses: ["+15551234567"],
                message: "hi",
                service: "iMessage"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "iMessage;-;+15550001111");
    assert.equal(calls.length, 0);
});

test("RCS read/start-typing use real routes while unsupported stop-typing and unread fail honestly", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true } }));
    const { transport, by } = setup({ fetchImpl });
    const read = await executeOperation(
        by("mark-chat-read"),
        { input: { guid: "RCS;-;conv1" }, credential: "pw" },
        ctx,
        auth
    );
    const startT = await executeOperation(
        by("start-typing"),
        { input: { guid: "RCS;-;conv1" }, credential: "pw" },
        ctx,
        auth
    );
    const stopT = await executeOperation(
        by("stop-typing"),
        { input: { guid: "RCS;-;conv1" }, credential: "pw" },
        ctx,
        auth
    );
    const unread = await executeOperation(
        by("mark-chat-unread"),
        { input: { guid: "RCS;-;conv1" }, credential: "pw" },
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
                chatGuid: "RCS;-;conv1",
                reactionType: "love",
                messageGuid: "rcs-m42"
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
                chatGuid: "RCS;-;conv1",
                reactionType: "-laugh",
                messageGuid: "rcs-m42"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(add.status, 200);
    assert.equal((add.data as { guid: string }).guid, "rcs-m42");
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
                chatGuid: "RCS;-;conv1",
                reactionType: "sticker",
                messageGuid: "rcs-m42"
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
                chatGuid: "RCS;-;conv1",
                reactionType: "love",
                messageGuid: "rcs-m42"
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

test("send-reaction on an iMessage guid still hits the MessageSender unchanged (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        {
            input: {
                chatGuid: "iMessage;-;+15551234567",
                reactionType: "like",
                messageGuid: "p:0/GUID-9"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(transport.requests[0]!.action, "send-reaction");
    assert.equal(transport.requests[0]!.data!.reactionType, "like");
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
                chatGuid: "RCS;-;conv1",
                name: "photo.jpg",
                data: "AAAA",
                subject: "look!",
                tempGuid: "t-9"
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

test("isRetryableRcsSendError only retries a proven pre-dispatch connection refusal", () => {
    assert.equal(isRetryableRcsSendError(new RcsSendError("sidecar_connection_refused", "x")), true);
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
        chatGuid: "RCS;-;conv-1",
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
        chatGuid: "RCS;-;conv-1",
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
        chatGuid: "RCS;-;conv-1",
        text: "hello",
        tempGuid: "tmp-text-ambiguous"
    };

    const first = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const second = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);

    assert.equal(first.status, 500);
    assert.equal(second.status, 500);
    assert.equal(calls.length, 1, "the second request replays the retained rejection without dispatching again");
});
