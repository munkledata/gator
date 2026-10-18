import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Logger, LogLevel } from "../src/core/logger";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { RcsListener } from "../src/rcs/RcsListener";
import { classifyRcsSidecarConversation } from "../src/rcs/rcsConversationClassification";
import type { RcsSidecarConversation } from "../src/rcs/rcsTypes";

// classifyRcsSidecarConversation checks each conversation the RCS sidecar sends (stream frames and
// the reconciler's conversation lists) before bbd uses it. The cache store, the sender and the
// message classifier accept a conversation id only when isRcsSourceId does, so the boundary uses
// the same rule: the store never refuses a conversation the boundary let through for its id.

const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;

// Special characters are built from their code points, so this file stays plain ASCII.
const char = (code: number): string => String.fromCharCode(code);
const NEWLINE = char(0x0a);
/** Two UTF-16 code units, four UTF-8 bytes. */
const PHONE_EMOJI = String.fromCodePoint(0x1f4f1);
/** One UTF-16 code unit, two UTF-8 bytes. */
const E_ACUTE = char(0xe9);

/** Ids isRcsSourceId accepts. The store keeps them, so the boundary must let them through. */
const ACCEPTED_IDS: [string, string][] = [
    ["a numeric id", "221"],
    ["delimiters and an emoji", `raw.id/with;-;${PHONE_EMOJI}`],
    ["1,024 characters", "a".repeat(1_024)],
    ["1,024 UTF-8 bytes of emoji", PHONE_EMOJI.repeat(256)],
    ["1,024 UTF-8 bytes of two-byte characters", E_ACUTE.repeat(512)],
    // A space is not a control character, so the store keeps this id and the boundary must too.
    ["a single space", " "]
];

/** Ids isRcsSourceId refuses. The store would refuse them, so the boundary refuses them first. */
const REFUSED_IDS: [string, unknown][] = [
    ["an empty string", ""],
    ["1,025 characters", "a".repeat(1_025)],
    ["1,026 UTF-8 bytes in 513 characters", E_ACUTE.repeat(513)],
    ["1,028 UTF-8 bytes of emoji", PHONE_EMOJI.repeat(257)],
    ["a tab", `conv${char(0x09)}1`],
    ["a newline", `conv${NEWLINE}1`],
    ["a NUL character", `conv${char(0x00)}1`],
    ["a DEL character", `conv${char(0x7f)}`],
    ["a C1 control character", `conv${char(0x85)}`],
    ["a lone high surrogate", `conv${char(0xd800)}`],
    ["a lone low surrogate", `${char(0xdc00)}conv`],
    ["a number", 221],
    ["null", null]
];

/** A sidecar conversation that the boundary accepts whenever it accepts the id. */
function sidecarConversation(conversationID: unknown): Record<string, unknown> {
    return {
        conversationID,
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Example",
        participants: ["+15550100000"],
        isGroup: false,
        lastMessageSnippet: "hi",
        lastMessageTimestampMs: 1_000,
        unread: false
    };
}

async function waitFor(condition: () => boolean, ms = 1_000): Promise<void> {
    const start = Date.now();
    while (!condition() && Date.now() - start < ms) await new Promise(resolve => setTimeout(resolve, 5));
}

// Each table test lists every id that breaks the rule, so one failure names all of them.

test("the boundary accepts a conversation id that isRcsSourceId accepts", () => {
    const refused = ACCEPTED_IDS.filter(
        ([, id]) => classifyRcsSidecarConversation(sidecarConversation(id))?.conversationID !== id
    ).map(([label]) => label);
    assert.deepEqual(refused, []);
});

test("the boundary refuses a conversation id that isRcsSourceId refuses", () => {
    const accepted = REFUSED_IDS.filter(
        ([, id]) => classifyRcsSidecarConversation(sidecarConversation(id)) !== undefined
    ).map(([label]) => label);
    assert.deepEqual(accepted, []);
});

test("the boundary and the cache store accept exactly the same conversation ids", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-conversation-id-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    try {
        const disagreements: string[] = [];
        for (const [label, id] of [...ACCEPTED_IDS, ...REFUSED_IDS]) {
            const value = sidecarConversation(id);
            const admitted = classifyRcsSidecarConversation(value) !== undefined;
            let stored = true;
            try {
                store.upsertConversation(value as unknown as RcsSidecarConversation);
            } catch (error) {
                assert.equal((error as Error).message, "invalid RCS conversation snapshot", label);
                stored = false;
            }
            if (admitted !== stored) disagreements.push(label);
        }
        assert.deepEqual(disagreements, []);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener skips a frame whose conversation id the store would refuse, without a handler error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-conversation-id-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const logs: { level: LogLevel; message: string }[] = [];
    const record =
        (level: LogLevel) =>
        (message: string): void => {
            logs.push({ level, message });
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    // One stream: a conversation frame with a bad id, a ready frame with one bad id next to a good
    // one, then a valid conversation frame that shows the stream kept going.
    const frames = [
        { kind: "conversation", ...sidecarConversation(`conv${NEWLINE}1`) },
        { kind: "ready", conversations: [sidecarConversation("ready-1"), sidecarConversation("a".repeat(1_025))] },
        { kind: "conversation", ...sidecarConversation("after-bad-frames") }
    ];
    let eventCalls = 0;
    let pageCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (!String(url).endsWith("/events")) {
            // A history page request. Only an accepted ready frame starts one.
            pageCalls += 1;
            return {
                ok: true,
                json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
            } as unknown as Response;
        }
        eventCalls += 1;
        return {
            ok: true,
            body: new ReadableStream<Uint8Array>({
                start(controller) {
                    const text = frames.map(frame => JSON.stringify(frame)).join(NEWLINE) + NEWLINE;
                    controller.enqueue(new TextEncoder().encode(text));
                    opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                }
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        identityReady: () => true,
        acceptsIdentity: (_phoneId, providerEpoch) => providerEpoch === PROVIDER_EPOCH,
        currentPhoneId: () => "test-phone",
        currentProviderEpoch: () => PROVIDER_EPOCH,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await waitFor(() => cache.getConversation("after-bad-frames") !== undefined);
        // Give a stream that wrongly ended time to reconnect (the reconnect delay is 5 ms).
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(cache.getConversation("after-bad-frames"), "the frame after the bad ones was stored");
        assert.equal(cache.getConversation("ready-1"), undefined, "a ready frame with one bad id stores none of it");
        assert.equal(pageCalls, 0, "the refused ready frame starts no history backfill");
        assert.equal(eventCalls, 1, "the stream stayed open");
        assert.deepEqual(logs, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            { level: "debug", message: "rcs-listener: stream frame skipped; classification=invalid-conversation" },
            { level: "debug", message: "rcs-listener: stream frame skipped; classification=invalid-ready" }
        ]);
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
