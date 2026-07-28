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

/** Build a listener over a one-shot fixture stream; returns the captured sinks + a stop(). */
function runFixture(lines: string[], dir: string) {
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: unknown }> = [];
    const relayed: Array<{ event: string; data: unknown }> = [];
    const notifyCalls: string[] = [];
    const bridgeDown: Array<{ alertType: string; title: string; body: string }> = [];
    const sendErrors: Array<{ guid: string; chatGuid: string; error: number }> = [];
    const prefetched: string[] = [];

    let eventsCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const u = String(url);
        if (u.includes("/events")) {
            eventsCalls += 1;
            const body = eventsCalls === 1 ? fixtureStream(lines) : pendingStream(opts?.signal);
            return { ok: true, body } as unknown as Response;
        }
        return { ok: true, json: async () => ({ messages: [] }) } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data }),
            webhook: () => {},
            notify: type => {
                notifyCalls.push(type);
            },
            relayEvent: (event, data) => {
                relayed.push({ event, data });
            },
            sendError: (guid, chatGuid, error) => {
                sendErrors.push({ guid, chatGuid, error });
            }
        },
        notifyBridgeDown: info => {
            bridgeDown.push(info);
        },
        prefetchMedia: id => prefetched.push(id),
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });
    listener.start();
    return { cache, emitted, relayed, notifyCalls, bridgeDown, sendErrors, prefetched, stop: () => listener.stop() };
}

function msgLine(over: Record<string, unknown>): string {
    return JSON.stringify({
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
        attachments: [],
        ...over
    });
}

test("RcsListener: reaction snapshots diff into add + remove reaction messages (iMessage assoc shape)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-react-"));
    const lines = [
        msgLine({}), // no reactions
        msgLine({ reactions: [{ emoji: "❤️", sender: "+15551234567" }] }), // add ❤️
        msgLine({ reactions: [] }) // remove ❤️
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.emitted.filter(e => (e.data as { associatedMessageType?: string }).associatedMessageType).length >= 2);
        const reactions = h.emitted
            .filter(e => e.event === "new-message")
            .map(e => e.data as { associatedMessageGuid?: string; associatedMessageType?: string; guid: string; handle?: { address: string } | null })
            .filter(d => d.associatedMessageType);
        assert.equal(reactions.length, 2, "one add, one remove reaction fanned out");
        // ADD: love, targeting rcs-m1, with the reactor handle.
        assert.equal(reactions[0]!.associatedMessageType, "love");
        assert.equal(reactions[0]!.associatedMessageGuid, "rcs-m1");
        assert.equal(reactions[0]!.handle?.address, "+15551234567");
        // REMOVE reuses the SAME guid so the app flips the row to "-love" (drops the badge).
        assert.equal(reactions[1]!.associatedMessageType, "-love");
        assert.equal(reactions[1]!.guid, reactions[0]!.guid, "stable reaction guid across add→remove");
        // Reactions never push.
        assert.deepEqual(h.notifyCalls, ["new-message"], "only the base message pushed, not the reactions");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener eagerly prefetches each arriving attachment's media (by mediaID)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-prefetch-"));
    const lines = [
        msgLine({
            messageID: "pm1",
            attachments: [{ mediaID: "vid-1", mimeType: "image/jpeg", fileName: "a.jpg", decryptionKey: "a2V5" }]
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.prefetched.includes("vid-1"));
        assert.deepEqual(h.prefetched, ["vid-1"], "prefetch fired once for the arriving attachment's mediaID");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a down-alert fires ONE bridge-down push, deduped per type until recovery", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-down-"));
    const lines = [
        JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT" }), // down → push #1
        JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT" }), // same type → deduped (no push)
        JSON.stringify({ kind: "alert", alertType: "BROWSER_ACTIVE" }), // recovery → clears the latch
        JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT" }), // down again → push #2
        JSON.stringify({ kind: "alert", alertType: "PHONE_RESPONDING_AGAIN" }) // recovery (no push)
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.bridgeDown.length >= 2);
        assert.equal(h.bridgeDown.length, 2, "one push per down-transition (repeat deduped, recovery re-arms)");
        assert.equal(h.bridgeDown[0]!.alertType, "GAIA_LOGGED_OUT");
        assert.match(h.bridgeDown[0]!.body, /re-authenticate/i);
        // Every alert (including the deduped/recovery ones) still relays to the socket unchanged.
        assert.equal(h.emitted.filter(e => e.event === RCS_ALERT_EVENT).length, 5, "all alerts relay to socket");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a typing line relays as the iMessage-shaped typing-indicator event", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-typing-"));
    const lines = [
        JSON.stringify({ kind: "typing", conversationID: "conv1", isTyping: true, sender: "+15551234567" }),
        JSON.stringify({ kind: "typing", conversationID: "conv1", isTyping: false, sender: "+15551234567" })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.relayed.length >= 2);
        assert.equal(h.relayed[0]!.event, "typing-indicator");
        assert.deepEqual(h.relayed[0]!.data, { guid: "RCS;-;conv1", display: true });
        assert.deepEqual(h.relayed[1]!.data, { guid: "RCS;-;conv1", display: false });
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an OUTBOUND message reaching 'read' fans out updated-message with dateRead/isRead", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-read-"));
    const lines = [
        msgLine({ messageID: "out1", senderIsMe: true, sender: "me", status: "delivered", statusRaw: "OUTGOING_DELIVERED" }),
        msgLine({ messageID: "out1", senderIsMe: true, sender: "me", status: "read", statusRaw: "OUTGOING_DISPLAYED" })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.cache.getMessage("out1")?.status === "read");
        const updated = h.emitted.find(e => e.event === "updated-message");
        assert.ok(updated, "read transition emits updated-message");
        const dto = updated!.data as { isRead: boolean; dateRead: number | null; isFromMe: boolean };
        assert.equal(dto.isFromMe, true);
        assert.equal(dto.isRead, true, "read receipt flows into isRead");
        assert.equal(dto.dateRead, 2000, "dateRead carried (message timestamp — sidecar has no separate read ts)");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an OUTBOUND 'failed' frame raises message-send-error (by tmpID) and is NOT fanned out as a message", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-fail-"));
    const lines = [
        msgLine({
            messageID: "out-f1",
            senderIsMe: true,
            sender: "me",
            tmpID: "temp-photo-1",
            status: "failed",
            statusRaw: "OUTGOING_FAILED_GENERIC"
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.sendErrors.length >= 1);
        assert.equal(h.sendErrors.length, 1, "exactly one send-error surfaced");
        assert.equal(h.sendErrors[0]!.guid, "temp-photo-1", "keyed by the app's tmpID so the optimistic bubble matches");
        assert.ok(h.sendErrors[0]!.error > 0, "carries a non-zero error code");
        // Must NOT ALSO surface as a normal message (that would read as 'sent').
        const asMessage = h.emitted.filter(e => e.event === "new-message" || e.event === "updated-message");
        assert.equal(asMessage.length, 0, "a failed send is never fanned out as a new/updated message");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a later 'failed' update with no tmpID resolves via the remembered messageID→tmpID map", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-failmap-"));
    const lines = [
        // First frame carries the tmpID (libgm echoes it once); it is remembered.
        msgLine({ messageID: "out-f2", senderIsMe: true, sender: "me", tmpID: "temp-photo-2", status: "sending", statusRaw: "OUTGOING_SENDING" }),
        // Later status-only failure omits the tmpID — must still resolve to temp-photo-2.
        msgLine({ messageID: "out-f2", senderIsMe: true, sender: "me", status: "failed", statusRaw: "OUTGOING_FAILED_TOO_LARGE" })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.sendErrors.length >= 1);
        assert.equal(h.sendErrors[0]!.guid, "temp-photo-2", "failure matched to the bubble via the remembered tmpID");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an INBOUND 'failed' frame is NOT a send error (falls through to normal fanout)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-infail-"));
    const lines = [
        // Incoming download failure: senderIsMe=false → not an outbound send error.
        msgLine({ messageID: "in-f1", senderIsMe: false, status: "failed", statusRaw: "INCOMING_DOWNLOAD_FAILED" })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.emitted.some(e => e.event === "new-message"));
        assert.equal(h.sendErrors.length, 0, "an inbound failure is not reported as a send error");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: malformed lines (non-JSON, missing ids) are skipped without stalling the stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-malformed-"));
    const lines = [
        "not json", // #handleLine JSON.parse throws → skipped
        JSON.stringify({ noKind: true }), // kind is not a string → skipped
        msgLine({ messageID: undefined, conversationID: undefined }), // #ingestMessage early-returns (no ids)
        msgLine({ messageID: "good-1" }) // a well-formed frame that must STILL be ingested after the garbage
    ];
    const h = runFixture(lines, dir);
    try {
        // The trailing valid frame lands: proves the read loop survived the bad lines.
        await waitFor(() => h.cache.getMessage("good-1") != null);
        assert.ok(h.cache.getMessage("good-1"), "the valid frame after the garbage was ingested");
        // Nothing was upserted for the id-less frame (nor could the garbage lines produce rows).
        assert.equal(h.cache.countMessages("conv1"), 1, "only the well-formed frame produced a row");
        // Exactly one fanout for the one good message; the bad lines emitted nothing.
        const newMsgs = h.emitted.filter(e => e.event === "new-message");
        assert.equal(newMsgs.length, 1, "only the well-formed frame fanned out");
        assert.equal((newMsgs[0]!.data as { guid: string }).guid, "rcs-good-1");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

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
        assert.deepEqual(
            notifyCalls,
            ["new-message", "updated-message"],
            "fresh insert pushes (wakes + notifies); a status update pushes too now, but as a silent status sync (the app writes delivered/read to its DB with no notification for updated-message)"
        );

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

/**
 * Phase 1 regression guard: ONE wedged backfill page must not disable history recovery.
 *
 * `#fetchPage` used to `fetch` with no AbortSignal, and `fetch` waits forever. The page is
 * awaited by `#backfillOne`, which runs inside `#backfill`'s `#backfilling` boolean — and a
 * `finally` cannot run if the `await` before it never returns. So a single conversation
 * whose page the phone never answered left `#backfilling` stuck true for the life of the
 * process: every later conversation in that sweep, and every later sweep, was skipped
 * silently. No error, no log, no crash.
 *
 * The test reproduces exactly that shape — conv1's page hangs, conv2's is fine — and
 * asserts conv2 is still reached. Without the timeout this test does not fail fast; it
 * hangs, which is the point.
 */
test("RcsListener: a hung backfill page times out instead of wedging the whole sweep", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-hang-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));

    const conv = (id: string) => ({
        conversationID: id,
        type: "RCS",
        name: id,
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "hi",
        lastMessageTimestampMs: 1000,
        unread: false
    });
    const ready = [JSON.stringify({ kind: "ready", conversations: [conv("hang1"), conv("ok2")] })];

    let hangAttempts = 0;
    const signalsSeen: Array<AbortSignal | undefined> = [];
    let eventsCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const u = String(url);
        if (u.includes("/events")) {
            eventsCalls += 1;
            return { ok: true, body: eventsCalls === 1 ? fixtureStream(ready) : pendingStream(opts?.signal) } as unknown as Response;
        }
        signalsSeen.push(opts?.signal);
        if (u.includes("hang1")) {
            hangAttempts += 1;
            // A phone that never answers: resolve only when OUR timeout aborts, exactly as
            // a real fetch does (rejects with a TimeoutError once the signal fires).
            return await new Promise<Response>((_resolve, reject) => {
                opts?.signal?.addEventListener("abort", () => {
                    const err = new Error("The operation was aborted due to timeout");
                    err.name = "TimeoutError";
                    reject(err);
                });
            });
        }
        return { ok: true, json: async () => ({ messages: [] }) } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {}, notify: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5,
        backfillPageTimeoutMs: 50
    });

    try {
        listener.start();

        // THE ASSERTION: the sweep got past the conversation that never answered.
        await waitFor(() => cache.getCursor("ok2")?.backfilledComplete === true, 5000);
        assert.equal(
            cache.getCursor("ok2")?.backfilledComplete,
            true,
            "the second conversation must still be backfilled after the first one's page hung"
        );

        assert.ok(hangAttempts >= 1, "the hanging page was actually requested");
        assert.ok(
            signalsSeen.length > 0 && signalsSeen.every(s => s instanceof AbortSignal),
            "every backfill page request must carry an AbortSignal — an unsignalled fetch waits forever"
        );

        // The wedged conversation is left un-finalised (no `backfilledComplete`), so a later
        // sweep retries it. Marking it complete would be the same "give up permanently on a
        // transient failure" mistake the whole plan exists to remove.
        assert.notEqual(cache.getCursor("hang1")?.backfilledComplete, true, "a timed-out conversation must stay retryable");
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
