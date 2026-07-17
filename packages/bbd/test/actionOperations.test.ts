import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { buildActionOperations, buildMentionParts } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { RcsSendError } from "../src/rcs/RcsSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import type { SendResult } from "../src/messaging/MessageSender";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: "GUID-1" };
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

// Minimal chat reader: one known chat with a single participant, for the group-mutation
// read-back. Unknown guids return undefined (→ NotFoundError → 404).
const fakeChatReader = {
    getChatByGuid(guid: string) {
        return guid === "c" ? { ROWID: 1, guid: "c", display_name: "Group" } : undefined;
    },
    getParticipants(rowIds: number[]) {
        const m = new Map<number, Record<string, unknown>[]>();
        if (rowIds.includes(1)) m.set(1, [{ ROWID: 10, id: "+15551234567" }]);
        return m;
    }
};

function setup(connected = true) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const runner = new FakeRunner();
    const sender = new MessageSender(transport, new AppleScriptFallback(runner, silent), silent);
    const list = buildActionOperations({ sender, chatReader: fakeChatReader });
    return { transport, runner, by: (n: string) => list.find(o => o.name === n)! };
}

test("send-message routes to the Private API and returns the GUID", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-message");
});

test("send-reaction / edit / unsend / typing / read map to the right actions", async () => {
    const { transport, by } = setup();
    await executeOperation(by("send-reaction"), { input: { chatGuid: "c", messageGuid: "m", reactionType: "love" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("start-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("stop-typing"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("mark-chat-read"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("edit-message"), { input: { guid: "m", chatGuid: "c", editedText: "new" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("unsend-message"), { input: { guid: "m", chatGuid: "c" }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-reaction", "start-typing", "stop-typing", "mark-chat-read", "edit-message", "unsend-message"]
    );
});

test("send-reaction forwards an emoji tapback glyph to the helper", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "c", messageGuid: "m", reactionType: "emoji", reactionEmoji: "🎉" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(transport.requests[0]!.action, "send-reaction");
    assert.equal((transport.requests[0]!.data as { reactionEmoji?: string }).reactionEmoji, "🎉");
});

test("send-reaction rejects an emoji tapback with no glyph (400)", async () => {
    const { by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "c", messageGuid: "m", reactionType: "emoji" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
});

test("send-reaction rejects a glyph on a classic tapback (400) — no silent override", async () => {
    const { by } = setup();
    const r = await executeOperation(
        by("send-reaction"),
        { input: { chatGuid: "c", messageGuid: "m", reactionType: "love", reactionEmoji: "🎉" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
});

test("group management maps to the right helper actions and returns the updated chat", async () => {
    const { transport, by } = setup();
    const rn = await executeOperation(by("rename-chat"), { input: { guid: "c", displayName: "New" }, credential: "pw" }, ctx, auth);
    assert.equal(rn.status, 200);
    assert.equal((rn.data as { chat: { guid: string } }).chat.guid, "c");

    const add = await executeOperation(by("update-participant"), { input: { guid: "c", action: "add", address: "+15550001111" }, credential: "pw" }, ctx, auth);
    assert.equal(add.status, 200);
    const rm = await executeOperation(by("update-participant"), { input: { guid: "c", action: "remove", address: "+15550001111" }, credential: "pw" }, ctx, auth);
    assert.equal(rm.status, 200);

    const lv = await executeOperation(by("leave-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(lv.status, 200);
    assert.equal((lv.data as { left: boolean }).left, true);

    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["set-display-name", "add-participant", "remove-participant", "leave-chat"]
    );
});

test("group mutation on an unknown chat is a 404", async () => {
    const { by } = setup();
    const r = await executeOperation(by("rename-chat"), { input: { guid: "nope", displayName: "x" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 404);
});

test("update-participant rejects a bad action", async () => {
    const { by } = setup();
    const r = await executeOperation(by("update-participant"), { input: { guid: "c", action: "banana", address: "a" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});

test("fidelity actions fail cleanly when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(by("send-reaction"), { input: { chatGuid: "c", messageGuid: "m", reactionType: "love" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
});

test("send-message falls back to AppleScript for plain text when not connected", async () => {
    const { runner, by } = setup(false);
    const r = await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { viaPrivateApi: boolean }).viaPrivateApi, false);
    assert.deepEqual(runner.calls[0]!.args, ["c", "hi"]);
});

test("action operations require auth and validate input", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("send-message"), { input: { chatGuid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("send-reaction"), { input: { chatGuid: "c" }, credential: "pw" }, ctx, auth)).status, 400);
});

// --- Feature B: @mentions via send-multipart ---

test("buildMentionParts splits text around two mentions into gap + mention runs", () => {
    // "Hey @Alice and @Bob!"  — indices: @Alice = [4,10), @Bob = [15,19)
    const text = "Hey @Alice and @Bob!";
    const parts = buildMentionParts(text, [
        { start: 4, length: 6, address: "+15550001111" },
        { start: 15, length: 4, address: "bob@example.com" }
    ]);
    assert.deepEqual(parts, [
        { partIndex: 0, text: "Hey " },
        { partIndex: 0, text: "@Alice", mention: "+15550001111" },
        { partIndex: 0, text: " and " },
        { partIndex: 0, text: "@Bob", mention: "bob@example.com" },
        { partIndex: 0, text: "!" }
    ]);
});

test("buildMentionParts sorts by start and skips empty gaps (mention at index 0)", () => {
    // Mention at the very start (no leading gap) + out-of-order input.
    const parts = buildMentionParts("@Bob hi @Alice", [
        { start: 8, length: 6, address: "alice@x.com" },
        { start: 0, length: 4, address: "+1999" }
    ]);
    assert.deepEqual(parts, [
        { partIndex: 0, text: "@Bob", mention: "+1999" },
        { partIndex: 0, text: " hi " },
        { partIndex: 0, text: "@Alice", mention: "alice@x.com" }
    ]);
});

test("send-message WITH mentions routes to send-multipart with the built parts", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-message"),
        {
            input: {
                chatGuid: "c",
                text: "Hey @Alice",
                mentions: [{ start: 4, length: 6, address: "+15550001111" }],
                tempGuid: "t-1"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests[0]!.action, "send-multipart");
    const data = transport.requests[0]!.data as Record<string, unknown>;
    assert.equal(data.chatGuid, "c");
    assert.equal(data.tempGuid, "t-1");
    assert.deepEqual(data.parts, [
        { partIndex: 0, text: "Hey " },
        { partIndex: 0, text: "@Alice", mention: "+15550001111" }
    ]);
});

test("send-message WITHOUT mentions (or an empty array) stays on the plain send-message path", async () => {
    const { transport, by } = setup();
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "hi", mentions: [] }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["send-message", "send-message"]
    );
});

// --- send-contact: server-built vCard shipped through the send-attachment pipeline ---

/** The attachment name the transport received for a `send-attachment` request. */
function sentAttachmentName(transport: FakeTransport): string {
    const req = transport.requests.find(r => r.action === "send-attachment")!;
    return (req.data as { attachmentName: string }).attachmentName;
}

/**
 * Wrap a transport so it snapshots the on-disk attachment bytes DURING the send — sendAttachment
 * deletes the temp file in a `finally`, so the file is gone by the time the op returns.
 */
function captureVcf(transport: FakeTransport): () => string {
    let vcf = "";
    const orig = transport.send.bind(transport);
    transport.send = async req => {
        const fp = (req.data as { filePath?: string }).filePath;
        if (fp) vcf = await fs.readFile(fp, "utf8");
        return orig(req);
    };
    return () => vcf;
}

test("send-contact builds a vCard and routes it through send-attachment", async () => {
    const { transport, by } = setup();
    const vcfOf = captureVcf(transport);
    const r = await executeOperation(
        by("send-contact"),
        {
            input: {
                chatGuid: "c",
                firstName: "Ada",
                lastName: "Lovelace",
                organization: "Analytical Engine",
                phones: [{ number: "+15551234567", label: "cell" }],
                emails: [{ address: "ada@example.com", label: "work" }]
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { guid: string }).guid, "GUID-1");
    // It reached the SAME helper action the raw attachment send uses.
    assert.equal(transport.requests[0]!.action, "send-attachment");
    // Filename derived + sanitized from the contact name.
    assert.equal(sentAttachmentName(transport), "Ada_Lovelace.vcf");
    // The bytes materialized to a temp .vcf whose contents are a real vCard 3.0.
    const vcf = vcfOf();
    assert.ok(vcf.startsWith("BEGIN:VCARD\r\nVERSION:3.0\r\n"));
    assert.ok(vcf.includes("FN:Ada Lovelace"));
    assert.ok(vcf.includes("ORG:Analytical Engine"));
    assert.ok(vcf.includes("TEL;TYPE=CELL:+15551234567"));
    assert.ok(vcf.includes("EMAIL;TYPE=WORK:ada@example.com"));
    assert.ok(vcf.endsWith("END:VCARD\r\n"));
});

test("send-contact accepts a phone-only contact (name derived from the number)", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(
        by("send-contact"),
        { input: { chatGuid: "c", phones: [{ number: "+15551234567" }] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(sentAttachmentName(transport), "15551234567.vcf");
});

test("send-contact rejects an empty contact (400) — no name, org, phone, or email", async () => {
    const { by } = setup();
    const r = await executeOperation(by("send-contact"), { input: { chatGuid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});

test("send-contact requires auth (401)", async () => {
    const { by } = setup();
    const r = await executeOperation(by("send-contact"), { input: { chatGuid: "c", firstName: "Ada" } }, ctx, auth);
    assert.equal(r.status, 401);
});

test("send-contact fails cleanly (500, requires-PA) when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(
        by("send-contact"),
        { input: { chatGuid: "c", firstName: "Ada" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
});

test("send-contact dedups a retried tempGuid — the card is sent once", async () => {
    const { transport, by } = setupIdempotent();
    const input = { chatGuid: "c", firstName: "Ada", tempGuid: "ct-1" };
    const r1 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    const r2 = await executeOperation(by("send-contact"), { input, credential: "pw" }, ctx, auth);
    assert.equal((r1.data as { guid: string }).guid, "GUID-1");
    assert.equal((r2.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not send twice");
});

// --- Feature A: group-icon REMOVE operation (SET is the multipart route in groupIconRoutes.ts) ---

test("remove-group-icon maps to update-group-photo with an EMPTY filePath (removes)", async () => {
    const { transport, by } = setup();
    const r = await executeOperation(by("remove-group-icon"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { removed: boolean }).removed, true);
    assert.equal(transport.requests[0]!.action, "update-group-photo");
    assert.deepEqual(transport.requests[0]!.data, { chatGuid: "c", filePath: "" });
});

test("remove-group-icon requires auth", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("remove-group-icon"), { input: { guid: "c" } }, ctx, auth)).status, 401);
});

// --- Batch 4: mark-unread + delete-chat + delete-message (destructive, Private-API-only) ---

test("mark-chat-unread / delete-chat / delete-message map to the right helper actions", async () => {
    const { transport, by } = setup();
    const u = await executeOperation(by("mark-chat-unread"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(u.status, 200);
    assert.equal((u.data as { unread: boolean }).unread, true);

    const dc = await executeOperation(by("delete-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(dc.status, 200);
    assert.equal((dc.data as { deleted: boolean }).deleted, true);

    const dm = await executeOperation(by("delete-message"), { input: { guid: "m", chatGuid: "c", partIndex: 1 }, credential: "pw" }, ctx, auth);
    assert.equal(dm.status, 200);
    assert.equal((dm.data as { deleted: boolean }).deleted, true);

    assert.deepEqual(
        transport.requests.map(r => r.action),
        ["mark-chat-unread", "delete-chat", "delete-message"]
    );
    // delete-message carries chatGuid + messageGuid (from :guid) + partIndex.
    assert.deepEqual(transport.requests[2]!.data, { chatGuid: "c", messageGuid: "m", partIndex: 1 });
});

test("delete-message requires chatGuid (400); the destructive ops require auth (401)", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("delete-message"), { input: { guid: "m" }, credential: "pw" }, ctx, auth)).status, 400);
    assert.equal((await executeOperation(by("delete-chat"), { input: { guid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("mark-chat-unread"), { input: { guid: "c" } }, ctx, auth)).status, 401);
    assert.equal((await executeOperation(by("delete-message"), { input: { guid: "m", chatGuid: "c" } }, ctx, auth)).status, 401);
});

test("delete ops fail cleanly (500, requires-PA) when the helper isn't connected", async () => {
    const { by } = setup(false);
    const r = await executeOperation(by("delete-chat"), { input: { guid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
});

// --- RCS send-attachment: immediate-ack + async failure reporting (the photo phantom-failure fix) ---

const RCS_GUID = "RCS;-;+15557654321";

/** Build the ops with a controllable fake RcsSender + a captured onRcsSendError. */
function setupRcs(sendMedia: () => Promise<unknown>) {
    const transport = new FakeTransport();
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const sendErrors: Array<{ tempGuid: string; chatGuid: string; code: number }> = [];
    let sendMediaCalls = 0;
    const rcsSender = {
        sendMedia: (...args: unknown[]) => {
            sendMediaCalls += 1;
            void args;
            return sendMedia();
        }
    } as unknown as Parameters<typeof buildActionOperations>[0]["rcsSender"];
    const list = buildActionOperations({
        sender,
        chatReader: fakeChatReader,
        rcsSender,
        rcsEnabled: () => true,
        onRcsSendError: (tempGuid, chatGuid, code) => sendErrors.push({ tempGuid, chatGuid, code })
    });
    return { by: (n: string) => list.find(o => o.name === n)!, sendErrors, calls: () => sendMediaCalls };
}

/** Let queued microtasks/timers flush so a background .catch can run. */
const flush = () => new Promise(r => setTimeout(r, 10));

test("send-attachment (RCS, with tempGuid) acks IMMEDIATELY without awaiting the send", async () => {
    // sendMedia never settles during the request — a real slow photo relay. The op must still return.
    let settle: () => void = () => {};
    const h = setupRcs(() => new Promise<unknown>(res => { settle = () => res({ status: "SUCCESS", tmpID: "temp-1", type: "RCS" }); }));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "temp-1" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 200, "acks 200 even though the send has not settled");
    assert.equal((res.data as { guid: string }).guid, "temp-1", "acks back the tempGuid immediately");
    assert.equal(h.calls(), 1, "the send was dispatched");
    assert.equal(h.sendErrors.length, 0, "no failure reported yet");
    settle(); // complete the background send as success
    await flush();
    assert.equal(h.sendErrors.length, 0, "a successful background send reports NO error");
});

test("send-attachment (RCS, with tempGuid): a background send FAILURE surfaces as message-send-error", async () => {
    const err = new RcsSendError("http_502", "sidecar 502");
    const h = setupRcs(() => Promise.reject(err));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v", tempGuid: "temp-2" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 200, "still acks 200 immediately (failure comes async)");
    await flush();
    assert.equal(h.sendErrors.length, 1, "the background failure was reported");
    assert.equal(h.sendErrors[0]!.tempGuid, "temp-2", "keyed by tempGuid so the app flips the right bubble");
    assert.equal(h.sendErrors[0]!.code, 502, "http_502 → error code 502");
});

test("send-attachment (RCS, NO tempGuid): stays synchronous so a failure still 500s", async () => {
    const h = setupRcs(() => Promise.reject(new RcsSendError("FAILURE_2", "google rejected")));
    const res = await executeOperation(
        h.by("send-attachment"),
        { input: { chatGuid: RCS_GUID, name: "pic.jpg", data: "Zm9v" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(res.status, 500, "without a tempGuid the send stays synchronous and the failure 500s");
    assert.equal(h.sendErrors.length, 0, "no async message-send-error on the synchronous path");
});

// ── Idempotency: a retried send (same tempGuid) must not send twice (#190/#673) ──────
function setupIdempotent() {
    const transport = new FakeTransport();
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const idempotency = new IdempotencyCache<SendResult>();
    const list = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency });
    return { transport, by: (n: string) => list.find(o => o.name === n)! };
}

test("send-message dedups a retried tempGuid — the transport sends once, same ack both times", async () => {
    const { transport, by } = setupIdempotent();
    const input = { chatGuid: "c", text: "hi", tempGuid: "t-1" };
    const r1 = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    const r2 = await executeOperation(by("send-message"), { input, credential: "pw" }, ctx, auth);
    assert.equal((r1.data as { guid: string }).guid, "GUID-1");
    assert.equal((r2.data as { guid: string }).guid, "GUID-1");
    assert.equal(transport.requests.length, 1, "the same tempGuid must not send twice");
});

test("send-message WITHOUT a tempGuid is never deduped (sends each time)", async () => {
    const { transport, by } = setupIdempotent();
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "a" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("send-message"), { input: { chatGuid: "c", text: "a" }, credential: "pw" }, ctx, auth);
    assert.equal(transport.requests.length, 2);
});

test("two CONCURRENT retries of the same tempGuid collapse to a single send", async () => {
    const transport = new FakeTransport();
    let release!: (v: TransportResponse) => void;
    transport.send = async (req: TransportRequest): Promise<TransportResponse> => {
        transport.requests.push(req);
        return new Promise<TransportResponse>(res => {
            release = res;
        });
    };
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const list = buildActionOperations({ sender, chatReader: fakeChatReader, idempotency: new IdempotencyCache<SendResult>() });
    const op = list.find(o => o.name === "send-message")!;
    const input = { chatGuid: "c", text: "hi", tempGuid: "t-9" };
    const p1 = executeOperation(op, { input, credential: "pw" }, ctx, auth);
    const p2 = executeOperation(op, { input, credential: "pw" }, ctx, auth);
    await new Promise(r => setTimeout(r, 10)); // let both requests reach the cache
    release({ identifier: "GUID-9" });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal((r1.data as { guid: string }).guid, "GUID-9");
    assert.equal((r2.data as { guid: string }).guid, "GUID-9");
    assert.equal(transport.requests.length, 1, "only one send should reach the transport");
});
