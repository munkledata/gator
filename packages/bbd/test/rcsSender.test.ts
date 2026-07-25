import { test } from "node:test";
import assert from "node:assert/strict";
import { buildActionOperations, type RcsChatCache } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { isRetryableRcsSendError, rcsSendErrorCode, RcsSender, RcsSendError } from "../src/rcs/RcsSender";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import type { RcsSidecarConversation } from "../src/rcs/rcsTypes";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: "GUID-1", data: { chatGuid: "iMessage;-;+15550001111" } };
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
        return {
            ok: status >= 200 && status < 300,
            status,
            json: async () => json
        } as unknown as Response;
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
}

const source = () => ({ baseUrl: () => "http://127.0.0.1:8099", secret: "SECRET-1" });

function setup(opts: {
    rcsEnabled?: boolean;
    fetchImpl?: typeof fetch;
    cache?: RcsChatCache;
    rcsReady?: () => boolean;
    idempotency?: IdempotencyCache<SendResult>;
    onRcsSendError?: (tempGuid: string, chatGuid: string, errorCode: number, retryable?: boolean) => void;
} = {}) {
    const transport = new FakeTransport();
    const runner = new FakeRunner();
    const sender = new MessageSender(transport, new AppleScriptFallback(runner, silent), silent);
    const rcsSender = new RcsSender({ source, logger: silent, fetchImpl: opts.fetchImpl });
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        rcsSender,
        rcsCache: opts.cache,
        rcsEnabled: () => opts.rcsEnabled ?? true,
        rcsReady: opts.rcsReady,
        idempotency: opts.idempotency,
        onRcsSendError: opts.onRcsSendError
    });
    return { transport, runner, by: (n: string) => list.find(o => o.name === n)! };
}

test("send-message on an RCS guid calls the sidecar /send with the right body + bearer, acks the tmpID", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({
        json: { status: "SUCCESS", tmpID: "temp-abc", messageID: "", type: "RCS" }
    }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "RCS;-;conv1", text: "hi there", tempGuid: "temp-abc" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "temp-abc");
    assert.equal((r.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send");
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.auth, "Bearer SECRET-1");
    assert.deepEqual(calls[0]!.body, { conversationID: "conv1", text: "hi there", tmpID: "temp-abc" });
});

test("send-message on an iMessage guid still hits the MessageSender unchanged (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "iMessage;-;+15551234567", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-message");
    // The sidecar was never touched.
    assert.equal(calls.length, 0);
});

test("send-message on an RCS guid is NOT routed when rcsEnabled is false (falls back to iMessage)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ rcsEnabled: false, fetchImpl });
    // With RCS disabled the RCS guid falls through to the MessageSender (which the fake accepts).
    await executeOperation(
        by("send-message"),
        { input: { chatGuid: "RCS;-;conv1", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(transport.requests[0]!.action, "send-message");
    assert.equal(calls.length, 0);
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
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /FAILURE_4/);
});

test("send-message RCS: an HTTP error from the sidecar maps to the standard error envelope (500)", async () => {
    const { fetchImpl } = makeFetch(() => ({ status: 502, json: { error: "phone offline" } }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "RCS;-;conv1", text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /502.*phone offline/);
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
            : { json: { status: "SUCCESS", tmpID: "t", messageID: "", type: "RCS" } }
    );
    const cached: RcsSidecarConversation[] = [];
    const cache: RcsChatCache = { upsertConversation: c => cached.push(c) };
    const { by } = setup({ fetchImpl, cache });
    const r = await executeOperation(
        by("new-chat"),
        { input: { addresses: ["+15559998888"], message: "hello", service: "RCS" }, credential: "pw" },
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

test("new-chat with service iMessage is unaffected by RCS routing (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("new-chat"),
        { input: { addresses: ["+15551234567"], message: "hi", service: "iMessage" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "iMessage;-;+15550001111");
    assert.equal(calls.length, 0);
});

test("mark-chat-read / typing on an RCS guid route to the sidecar (real routes), NOT the Private API", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true } }));
    const { transport, by } = setup({ fetchImpl });
    const read = await executeOperation(by("mark-chat-read"), { input: { guid: "RCS;-;conv1" }, credential: "pw" }, ctx, auth);
    const startT = await executeOperation(by("start-typing"), { input: { guid: "RCS;-;conv1" }, credential: "pw" }, ctx, auth);
    const stopT = await executeOperation(by("stop-typing"), { input: { guid: "RCS;-;conv1" }, credential: "pw" }, ctx, auth);
    assert.equal(read.status, 200);
    assert.equal((read.data as { read: boolean }).read, true);
    assert.equal((startT.data as { typing: boolean }).typing, true);
    assert.equal((stopT.data as { typing: boolean }).typing, false);
    // No Private-API transport calls (would be an error on an RCS guid).
    assert.equal(transport.requests.length, 0);
    // Real sidecar routes: mark-read, then typing start, then typing stop (start-only: still POSTs false).
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/mark-read");
    assert.deepEqual(calls[0]!.body, { conversationID: "conv1" });
    assert.equal(calls[1]!.url, "http://127.0.0.1:8099/typing");
    assert.deepEqual(calls[1]!.body, { conversationID: "conv1", typing: true });
    assert.equal(calls[2]!.url, "http://127.0.0.1:8099/typing");
    assert.deepEqual(calls[2]!.body, { conversationID: "conv1", typing: false });
    assert.equal(calls[1]!.auth, "Bearer SECRET-1");
});

test("send-reaction on an RCS guid maps the tapback → emoji + add/remove and targets the sidecar message id", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true, success: true } }));
    const { transport, by } = setup({ fetchImpl });
    const add = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "RCS;-;conv1", reactionType: "love", messageGuid: "rcs-m42" }, credential: "pw" },
        ctx,
        auth
    );
    const remove = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "RCS;-;conv1", reactionType: "-laugh", messageGuid: "rcs-m42" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(add.status, 200);
    assert.equal((add.data as { guid: string }).guid, "rcs-m42");
    assert.equal(remove.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send-reaction");
    assert.deepEqual(calls[0]!.body, { conversationID: "conv1", messageID: "m42", emoji: "❤️", action: "add" });
    assert.deepEqual(calls[1]!.body, { conversationID: "conv1", messageID: "m42", emoji: "😂", action: "remove" });
    // The iMessage Private API was never touched.
    assert.equal(transport.requests.length, 0);
});

test("send-reaction RCS: an unrepresentable tapback (no RCS emoji) is rejected by the guard, never dialed", async () => {
    // A tapback with no RCS-emoji representation (e.g. a "sticker" tapback) must be rejected by the
    // resolveOutboundReaction guard BEFORE any sidecar call — not surface as a downstream fetch error.
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true, success: true } }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "RCS;-;conv1", reactionType: "sticker", messageGuid: "rcs-m42" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /cannot represent tapback/);
    // The guard fired pre-flight: the sidecar and Private API were never touched.
    assert.equal(calls.length, 0);
    assert.equal(transport.requests.length, 0);
});

test("send-reaction RCS: a sidecar success:false rejection maps to the standard error envelope (500)", async () => {
    // The sidecar acked the HTTP request (ok) but Google Messages rejected the reaction (success:false);
    // the success-flag guard must throw so the op reports failure, not silently ack a dropped reaction.
    const { calls, fetchImpl } = makeFetch(() => ({ json: { ok: true, success: false } }));
    const { by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "RCS;-;conv1", reactionType: "love", messageGuid: "rcs-m42" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /not accepted by Google Messages/);
    // It did reach the sidecar (unlike the guard case), then rejected on the success flag.
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "http://127.0.0.1:8099/send-reaction");
});

test("send-reaction on an iMessage guid still hits the MessageSender unchanged (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "iMessage;-;+15551234567", reactionType: "like", messageGuid: "p:0/GUID-9" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(transport.requests[0]!.action, "send-reaction");
    assert.equal(transport.requests[0]!.data!.reactionType, "like");
    assert.equal(calls.length, 0);
});

test("send-attachment on an RCS guid routes to /send-media with an inferred MIME + acks the tmpID", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { status: "SUCCESS", tmpID: "t-9", messageID: "", type: "RCS" } }));
    const { transport, by } = setup({ fetchImpl });
    const r = await executeOperation(
        by("send-attachment"),
        {
            input: { chatGuid: "RCS;-;conv1", name: "photo.jpg", data: "AAAA", subject: "look!", tempGuid: "t-9" },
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
    assert.deepEqual(calls[0]!.body, {
        conversationID: "conv1",
        text: "look!",
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        dataBase64: "AAAA",
        tmpID: "t-9"
    });
    assert.equal(transport.requests.length, 0);
});

test("send-attachment on an iMessage guid is unaffected by RCS routing (regression)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: {} }));
    const { transport, by } = setup({ fetchImpl });
    await executeOperation(
        by("send-attachment"),
        { input: { chatGuid: "iMessage;-;+15551234567", name: "a.png", data: "AAAA" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(transport.requests[0]!.action, "send-attachment");
    assert.equal(calls.length, 0);
});

// ---- transport-failure typing + retryable classification (Step 4/5 hardening) ----

test("sidecar unreachable (fetch rejects) → typed RcsSendError, code 503, retryable", async () => {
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
        assert.equal(isRetryableRcsSendError(e), true);
    }
});

test("timeout abort (TimeoutError rejection) → typed RcsSendError 'timeout', code 504, retryable", async () => {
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
        assert.equal(isRetryableRcsSendError(e), true);
    }
});

test("isRetryableRcsSendError: transport/5xx retryable; 4xx, Google rejections, and foreign errors not", () => {
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_502", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_500", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("timeout", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("sidecar_unreachable", "x")), true);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_400", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("http_409", "x")), false);
    assert.equal(isRetryableRcsSendError(new RcsSendError("FAILURE_3", "x")), false);
    assert.equal(isRetryableRcsSendError(new Error("boom")), false);
});

test("rcsReady:false → an RCS send-message fails FAST with 503 bridge_unavailable (retryable)", async () => {
    const { calls, fetchImpl } = makeFetch(() => ({ json: { status: "SUCCESS", tmpID: "t", type: "RCS" } }));
    const { by } = setup({ fetchImpl, rcsReady: () => false });
    const r = await executeOperation(
        by("send-message"),
        { input: { chatGuid: "RCS;-;conv-9", text: "hello", tempGuid: "tmp-9" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 503);
    assert.equal(r.error?.type, "bridge_unavailable");
    assert.equal(r.error?.retryable, true);
    assert.equal(calls.length, 0); // failed pre-flight — never dialed the dead sidecar
});

test("send-attachment (JSON op) background failure EVICTS the cached ack so a same-tempGuid retry re-dispatches", async () => {
    // The immediate-ack path resolves the idempotency key with a synthetic success BEFORE the
    // relay runs; on relay failure the entry must be evicted or the app's retry (same tempGuid,
    // within TTL) replays the stale ack and the picture silently never sends.
    const { calls, fetchImpl } = makeFetch(() => ({ status: 502, json: { error: "bridge sad" } }));
    const reported: { tempGuid: string; errorCode: number; retryable?: boolean }[] = [];
    const { by } = setup({
        fetchImpl,
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: (tempGuid, _chatGuid, errorCode, retryable) =>
            void reported.push({ tempGuid, errorCode, retryable })
    });
    const input = { chatGuid: "RCS;-;conv-1", name: "pic.jpg", data: "QUFB", tempGuid: "tmp-json-1" };

    const first = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);
    assert.equal(first.status, 200);
    assert.equal((first.data as { guid: string }).guid, "tmp-json-1"); // immediate ack

    // Await the async failure report — a sidecar 502 is send-phase → retryable:true.
    for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
    assert.deepEqual(reported, [{ tempGuid: "tmp-json-1", errorCode: 502, retryable: true }]);
    assert.equal(calls.length, 1);

    // Retry with the SAME tempGuid: the evict must let it re-dispatch (a second sidecar call).
    const second = await executeOperation(by("send-attachment"), { input, credential: "pw" }, ctx, auth);
    assert.equal(second.status, 200);
    for (let i = 0; i < 100 && reported.length < 2; i++) await new Promise(r => setImmediate(r));
    assert.equal(calls.length, 2);
});
