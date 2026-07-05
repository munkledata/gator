import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RcsListener, RCS_ALERT_EVENT } from "../src/rcs/RcsListener";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const encoder = new TextEncoder();

/** A stream that emits the fixture lines then closes (simulates one `/events` connection). */
function fixtureStream(lines: string[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(lines.join("\n") + "\n"));
            controller.close();
        }
    });
}

/** A stream that stays open until the fetch is aborted (so the reconnect loop parks, not spins). */
function pendingStream(signal?: AbortSignal): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        }
    });
}

const FIXTURE = [
    JSON.stringify({
        kind: "ready",
        conversations: [
            {
                conversationID: "conv1",
                type: "RCS",
                name: "Alice",
                participants: ["+15551234567"],
                isGroup: false,
                lastMessageSnippet: "hi",
                lastMessageTimestampMs: 1000,
                unread: false
            }
        ]
    }),
    JSON.stringify({ kind: "alert", alertType: "PHONE_NOT_RESPONDING" }),
    JSON.stringify({
        kind: "message",
        messageID: "m1",
        conversationID: "conv1",
        sender: "+15551234567",
        senderIsMe: false,
        text: "hello",
        timestampMs: 2000,
        type: "RCS",
        status: "received",
        statusRaw: "INCOMING_COMPLETE",
        isOld: false,
        attachments: []
    }),
    JSON.stringify({
        kind: "message",
        messageID: "m1",
        conversationID: "conv1",
        sender: "+15551234567",
        senderIsMe: false,
        text: "hello",
        timestampMs: 2000,
        type: "RCS",
        status: "read",
        statusRaw: "INCOMING_DISPLAYED",
        isOld: false,
        attachments: []
    }),
    JSON.stringify({ kind: "heartbeat", timestampMs: 3000 })
];

async function waitFor(pred: () => boolean, ms = 1000): Promise<void> {
    const start = Date.now();
    while (!pred() && Date.now() - start < ms) await new Promise(r => setTimeout(r, 5));
}

test("RcsListener ingests a fixture /events sequence: cache upserts + fanout + rcs-alert", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-listener-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));

    const emitted: Array<{ event: string; data: unknown }> = [];
    const webhookCalls: string[] = [];
    const notifyCalls: string[] = [];

    let eventsCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const u = String(url);
        if (u.includes("/events")) {
            eventsCalls += 1;
            const body = eventsCalls === 1 ? fixtureStream(FIXTURE) : pendingStream(opts?.signal);
            return { ok: true, body } as unknown as Response;
        }
        // Backfill messages page: empty → backfill for the conversation completes immediately.
        return { ok: true, json: async () => ({ messages: [] }) } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data }),
            webhook: type => {
                webhookCalls.push(type);
            },
            notify: type => {
                notifyCalls.push(type);
            }
        },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        // Wait until the second message (the `read` update) has landed in the cache.
        await waitFor(() => cache.getMessage("m1")?.status === "read");

        // (a) cache upserts — idempotent by messageID, conversation cached from the ready snapshot.
        assert.equal(cache.countMessages("conv1"), 1, "the two m1 frames collapsed to one row");
        assert.equal(cache.getMessage("m1")?.status, "read", "status advanced to the latest frame");
        assert.equal(cache.getConversation("conv1")?.name, "Alice", "ready snapshot upserted the conversation");

        // (b) a fanout sink is invoked — new-message then updated-message, routed by chatGuid.
        const msgEvents = emitted.filter(e => e.event === "new-message" || e.event === "updated-message");
        assert.deepEqual(msgEvents.map(e => e.event), ["new-message", "updated-message"], "first sight new, re-delivery update");
        const first = msgEvents[0]?.data as { guid: string; chatGuid: string };
        assert.equal(first.guid, "rcs-m1");
        assert.equal(first.chatGuid, "RCS;-;conv1", "top-level chatGuid so the app can route");
        assert.ok(webhookCalls.includes("new-message") && webhookCalls.includes("updated-message"), "webhook sink got both");
        assert.deepEqual(notifyCalls, ["new-message"], "push fires only for the fresh insert, not the update");

        // (c) alert forwarded unchanged (preserves Prompt-4 behavior).
        const alert = emitted.find(e => e.event === RCS_ALERT_EVENT);
        assert.ok(alert, "rcs-alert emitted");
        assert.equal((alert?.data as { alertType: string }).alertType, "PHONE_NOT_RESPONDING");

        // backfill ran and marked the conversation complete (empty page = end of phone history).
        await waitFor(() => cache.getCursor("conv1")?.backfilledComplete === true);
        assert.equal(cache.getCursor("conv1")?.backfilledComplete, true, "backfill marked complete");
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
