import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryScheduledMessageStore } from "../src/scheduled/ScheduledMessage";
import { Scheduler } from "../src/scheduled/Scheduler";
import { buildScheduledOperations } from "../src/api/operations/scheduledOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: "GUID" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
    }
    isConnected(): boolean {
        return true;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}
class FakeRunner implements AppleScriptRunner {
    async run(): Promise<string> {
        return "";
    }
}
const senderWith = (t: PrivateApiTransport) => new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent);

test("scheduler sends only due messages and marks them sent", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "due", scheduledFor: 1000 });
    await store.create({ chatGuid: "c", text: "future", scheduledFor: 100_000 });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5000 });

    assert.equal(await scheduler.tick(), 1);
    const all = await store.list();
    assert.equal(all.find(m => m.text === "due")!.status, "sent");
    assert.equal(all.find(m => m.text === "future")!.status, "pending");
    assert.equal(transport.requests[0]!.action, "send-message");

    // a second tick at the same time sends nothing new
    assert.equal(await scheduler.tick(), 0);
});

test("a send failure marks the message failed (and is not retried as pending)", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
    const transport = new FakeTransport();
    transport.response = { error: "boom" };
    await new Scheduler(store, senderWith(transport), silent, { now: () => 1000 }).tick();
    const msg = (await store.list())[0]!;
    assert.equal(msg.status, "failed");
    assert.equal(msg.error, "boom");
});

test("overlapping ticks claim each due row exactly once (no double-send) (audit F11)", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "one", scheduledFor: 0 });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 1000 });

    // Two ticks racing the same due set: the claim must let exactly one of them send.
    const [a, b] = await Promise.all([scheduler.tick(), scheduler.tick()]);
    assert.equal(a + b, 1, "exactly one tick sent the row");
    assert.equal(transport.requests.length, 1, "the message was sent exactly once");
    assert.equal((await store.list())[0]!.status, "sent");
});

test("claim is a one-shot pending->sending transition", async () => {
    const store = new InMemoryScheduledMessageStore();
    const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
    assert.equal(await store.claim(m.id), true, "first claim wins");
    assert.equal(await store.claim(m.id), false, "second claim loses (already sending)");
    assert.equal((await store.get(m.id))!.status, "sending");
});

test("resetStuck recovers crash-orphaned 'sending' rows to 'pending' (audit F11)", async () => {
    const store = new InMemoryScheduledMessageStore();
    const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
    await store.claim(m.id); // simulate a crash mid-send: row left in 'sending'
    assert.equal((await store.get(m.id))!.status, "sending");

    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 1000 });
    await scheduler.start(); // start() runs resetStuck()
    scheduler.stop();
    assert.equal((await store.get(m.id))!.status, "pending", "the orphaned row is sendable again");

    // And it now actually sends on the next tick.
    assert.equal(await scheduler.tick(), 1);
    assert.equal((await store.get(m.id))!.status, "sent");
});

test("create/list/delete operations", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const by = (n: string) => ops.find(o => o.name === n)!;

    const created = await executeOperation(
        by("create-scheduled-message"),
        { input: { chatGuid: "c", text: "hi", scheduledFor: 9_999_999_999_999 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(created.status, 200);
    const id = (created.data as { id: string }).id;

    const listed = await executeOperation(by("list-scheduled-messages"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((listed.data as { scheduledMessages: unknown[] }).scheduledMessages.length, 1);

    const del = await executeOperation(by("delete-scheduled-message"), { input: { id }, credential: "pw" }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, true);
    assert.equal((await store.list()).length, 0);
});

test("create-scheduled-message validates input", async () => {
    const ops = buildScheduledOperations({ store: new InMemoryScheduledMessageStore() });
    const op = ops.find(o => o.name === "create-scheduled-message")!;
    // Zod path: scheduledFor is required, so omitting it is a 400 before the handler runs.
    assert.equal((await executeOperation(op, { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth)).status, 400);
});

test("create-scheduled-message: business-rule guard 400s (not 500) for a valid time but missing chatGuid / no content", async () => {
    const ops = buildScheduledOperations({ store: new InMemoryScheduledMessageStore() });
    const op = ops.find(o => o.name === "create-scheduled-message")!;
    // These pass the Zod schema (scheduledFor present & positive) and reach normalizeCreate's
    // business guard, which throws { status: 400 }. Before the execute.ts status-honoring fix this
    // surfaced as a 500; assert the intended 400 + the distinctive guard message so a regression is caught.
    const missingChat = await executeOperation(op, { input: { scheduledFor: 9_999_999_999_999, text: "hi" }, credential: "pw" }, ctx, auth);
    assert.equal(missingChat.status, 400);
    assert.match(missingChat.error?.message ?? "", /chatGuid and either text or an attachment/);

    const noContent = await executeOperation(op, { input: { scheduledFor: 9_999_999_999_999, chatGuid: "c" }, credential: "pw" }, ctx, auth);
    assert.equal(noContent.status, 400);
    assert.match(noContent.error?.message ?? "", /chatGuid and either text or an attachment/);
});

test("nextScheduledFor: fixed spans and calendar months/years; null for non-recurring", async () => {
    const { nextScheduledFor } = await import("../src/scheduled/ScheduledMessage");
    const base = Date.UTC(2026, 0, 15, 12, 0, 0); // 2026-01-15T12:00:00Z
    assert.equal(nextScheduledFor(base, { type: "recurring", interval: 2, intervalType: "hourly" }), base + 2 * 3_600_000);
    assert.equal(nextScheduledFor(base, { type: "recurring", interval: 3, intervalType: "daily" }), base + 3 * 86_400_000);
    assert.equal(nextScheduledFor(base, { type: "recurring", interval: 1, intervalType: "weekly" }), base + 604_800_000);
    // Monthly/yearly are calendar-aware (same day-of-month / month-of-year).
    assert.equal(nextScheduledFor(base, { type: "recurring", interval: 1, intervalType: "monthly" }), new Date(base).setMonth(new Date(base).getMonth() + 1) && Date.UTC(2026, 1, 15, 12, 0, 0));
    assert.equal(nextScheduledFor(base, { type: "recurring", intervalType: "yearly", interval: 1 }), Date.UTC(2027, 0, 15, 12, 0, 0));
    // Non-recurring / one-time → null (the scheduler then marks it sent).
    assert.equal(nextScheduledFor(base, { type: "once" }), null);
    assert.equal(nextScheduledFor(base, undefined), null);
});

test("a recurring message repeats: after sending it re-arms as pending at the next occurrence", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid: "c",
        text: "daily standup",
        scheduledFor: 1000,
        schedule: { type: "recurring", interval: 1, intervalType: "daily" }
    });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5000 });

    assert.equal(await scheduler.tick(), 1);
    const after = await store.get(created.id);
    // NOT terminal: it's pending again, advanced ~1 day, with sentAt recorded.
    assert.equal(after!.status, "pending", "recurring message re-arms instead of going 'sent'");
    assert.equal(after!.scheduledFor, 1000 + 86_400_000);
    assert.equal(after!.sentAt, 5000);
    // A second tick at the same time does nothing (it's now in the future).
    assert.equal(await scheduler.tick(), 0);
});

test("recurring catch-up: a long-off server skips to the next FUTURE occurrence (no burst)", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid: "c",
        text: "hourly",
        scheduledFor: 0,
        schedule: { type: "recurring", interval: 1, intervalType: "hourly" }
    });
    const transport = new FakeTransport();
    // "now" is ~3.5h after the first due time; the next fire should be the 4th hour, not the 1st.
    const now = 3 * 3_600_000 + 1_800_000;
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => now });
    await scheduler.tick();
    const after = await store.get(created.id);
    assert.equal(after!.status, "pending");
    assert.equal(after!.scheduledFor, 4 * 3_600_000, "advanced past every missed occurrence to the next future one");
});

test("scheduler carries send fidelity (subject/effect/reply/partIndex) into the send", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({
        chatGuid: "c",
        text: "hi",
        scheduledFor: 1000,
        subject: "Subject!",
        effectId: "com.apple.MobileSMS.expressivesend.impact",
        selectedMessageGuid: "reply-to",
        partIndex: 2
    });
    const transport = new FakeTransport();
    await new Scheduler(store, senderWith(transport), silent, { now: () => 5000 }).tick();
    const data = transport.requests[0]!.data as Record<string, unknown>;
    assert.equal(data.subject, "Subject!");
    assert.equal(data.effectId, "com.apple.MobileSMS.expressivesend.impact");
    assert.equal(data.selectedMessageGuid, "reply-to");
    assert.equal(data.partIndex, 2);
});

test("scheduler honors the stored send method: apple-script bypasses the Private API even when connected", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "am", scheduledFor: 1000, method: "apple-script" });
    const transport = new FakeTransport(); // isConnected() === true
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5000 });

    assert.equal(await scheduler.tick(), 1);
    // The dialog's Private API toggle used to be ignored; now apple-script forces the fallback, so
    // the connected transport is never called.
    assert.equal(transport.requests.length, 0, "apple-script must not call the Private API");
    assert.equal((await store.list())[0]!.status, "sent");
});

test("scheduler honors the stored send method: private-api routes through the helper", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "pa", scheduledFor: 1000, method: "private-api" });
    const transport = new FakeTransport();
    await new Scheduler(store, senderWith(transport), silent, { now: () => 5000 }).tick();
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "send-message");
});

test("create-scheduled-message accepts the dashboard's NESTED shape (payload + schedule)", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const by = (n: string) => ops.find(o => o.name === n)!;

    // The dashboard dialog sends { payload: { chatGuid, message, ... }, scheduledFor, schedule }.
    const r = await executeOperation(
        by("create-scheduled-message"),
        {
            input: {
                type: "send-message",
                payload: { chatGuid: "iMessage;-;+1555", message: "hello", method: "private-api", subject: "S" },
                scheduledFor: 99_000,
                schedule: { type: "recurring", interval: 2, intervalType: "weekly" }
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const created = r.data as { chatGuid: string; text: string; schedule?: { intervalType?: string }; subject?: string };
    assert.equal(created.chatGuid, "iMessage;-;+1555", "chatGuid lifted out of payload (was silently dropped before)");
    assert.equal(created.text, "hello", "payload.message mapped to text");
    assert.equal(created.subject, "S");
    assert.equal(created.schedule?.intervalType, "weekly", "the recurring schedule is no longer discarded");
});

test("create-scheduled-message still accepts the flat API shape", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const r = await executeOperation(
        ops.find(o => o.name === "create-scheduled-message")!,
        { input: { chatGuid: "c", text: "flat", scheduledFor: 1000 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { text: string }).text, "flat");
});

test("update-scheduled-message edits in place (keeps id) and 404s an unknown id", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const created = await store.create({ chatGuid: "c", text: "old", scheduledFor: 1000 });

    const r = await executeOperation(
        ops.find(o => o.name === "update-scheduled-message")!,
        { input: { id: created.id, text: "new", scheduledFor: 2000 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const updated = r.data as { id: string; text: string; scheduledFor: number };
    assert.equal(updated.id, created.id);
    assert.equal(updated.text, "new");
    assert.equal(updated.scheduledFor, 2000);

    const missing = await executeOperation(
        ops.find(o => o.name === "update-scheduled-message")!,
        { input: { id: "no-such-id", text: "x" }, credential: "pw" },
        ctx,
        auth
    );
    // Updating an unknown id must return the promised 404 (the handler throws { status: 404 }),
    // not a generic 500. A loose `!= 200` here would pass on the wrong status and hide the bug.
    assert.equal(missing.status, 404);
    assert.match(missing.error?.message ?? "", /no such scheduled message/);
});

// ── Scheduled attachments (#557) ─────────────────────────────────────────────────────
test("scheduler sends a scheduled attachment (file) with text as a follow-up caption (#557)", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({
        chatGuid: "c",
        text: "here's the pic",
        scheduledFor: 1000,
        attachmentName: "photo.jpg",
        attachmentData: Buffer.from("fake-image-bytes").toString("base64")
    });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5000 });

    assert.equal(await scheduler.tick(), 1);
    // The file first, then the caption text.
    assert.deepEqual(transport.requests.map(r => r.action), ["send-attachment", "send-message"]);
    assert.equal((transport.requests[0]!.data as { attachmentName: string }).attachmentName, "photo.jpg");
    assert.equal((await store.list())[0]!.status, "sent");
});

test("an attachment-only scheduled message (empty text) sends just the file", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({
        chatGuid: "c",
        text: "",
        scheduledFor: 1000,
        attachmentName: "clip.mp4",
        attachmentData: Buffer.from("bytes").toString("base64")
    });
    const transport = new FakeTransport();
    await new Scheduler(store, senderWith(transport), silent, { now: () => 5000 }).tick();
    assert.deepEqual(transport.requests.map(r => r.action), ["send-attachment"]);
});

test("attachment bytes stay off the domain object + wire, but are fetchable for the send", async () => {
    const store = new InMemoryScheduledMessageStore();
    const b64 = Buffer.from("secret-bytes").toString("base64");
    const created = await store.create({ chatGuid: "c", text: "", scheduledFor: 1000, attachmentName: "a.png", attachmentData: b64 });
    // The domain object exposes the NAME but never the bytes.
    assert.equal(created.attachmentName, "a.png");
    assert.equal((created as unknown as Record<string, unknown>).attachmentData, undefined);
    assert.equal(((await store.list())[0] as unknown as Record<string, unknown>).attachmentData, undefined);
    // The bytes remain retrievable server-side for the actual send...
    assert.equal(await store.getAttachmentData(created.id), b64);
    // ...and are dropped when the message is deleted.
    await store.delete(created.id);
    assert.equal(await store.getAttachmentData(created.id), undefined);
});

test("create-scheduled-message accepts an attachment (empty text allowed) and never returns the bytes", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const by = (n: string) => ops.find(o => o.name === n)!;
    const r = await executeOperation(
        by("create-scheduled-message"),
        { input: { chatGuid: "c", scheduledFor: 9_999_999_999_999, attachmentName: "photo.jpg", attachmentData: "Zm9v" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const data = r.data as Record<string, unknown>;
    assert.equal(data.attachmentName, "photo.jpg");
    assert.equal(data.attachmentData, undefined, "base64 bytes must never ride the wire");
    assert.equal(await store.getAttachmentData(data.id as string), "Zm9v", "bytes stored server-side for the send");
});
