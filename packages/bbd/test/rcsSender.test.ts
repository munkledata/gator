import { test } from "node:test";
import assert from "node:assert/strict";
import { buildActionOperations, type RcsChatCache } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { RcsSender } from "../src/rcs/RcsSender";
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
        rcsEnabled: () => opts.rcsEnabled ?? true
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
