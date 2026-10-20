import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Logger, LogLevel } from "../src/core/logger";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { RcsListener } from "../src/rcs/RcsListener";
import { classifyRcsSidecarConversation } from "../src/rcs/rcsConversationClassification";

// classifyRcsSidecarConversation checks each conversation the RCS sidecar sends (stream frames, the
// reconciler's conversation lists and the conversation new-chat creates) before bbd uses it. This
// file tests its rules for every field the cache store saves, and one test checks that the store
// saves and reads back each listed conversation the boundary accepts. The cache store and the
// message classifier accept a conversation id only when isRcsSourceId does, so the boundary uses the
// same rule: the store never refuses a conversation the boundary let through for its id.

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

const PRIVATE_CANARY = "PRIVATE_RCS_CONVERSATION_CANARY_2fd8";

/** A sidecar conversation with one field taken out. */
function withoutField(field: string): Record<string, unknown> {
    const value = sidecarConversation("missing-field");
    delete value[field];
    return value;
}

/**
 * Conversations the boundary refuses, each with one thing wrong. The cache store does not check
 * these again when it saves a conversation: it checks only the id.
 */
const REFUSED_CONVERSATIONS: [string, unknown][] = [
    ["null", null],
    ["an array", []],
    ["a string", "conversation"],
    ["an object with only inherited fields", Object.create(sidecarConversation("inherited")) as unknown],
    ["an object with another prototype", Object.assign(Object.create({}), sidecarConversation("c")) as unknown],
    ["a numeric type", { ...sidecarConversation("c"), type: 7 }],
    ["an object name", { ...sidecarConversation("c"), name: { PRIVATE_CANARY } }],
    ["participants as a string", { ...sidecarConversation("c"), participants: PRIVATE_CANARY }],
    ["a numeric participant", { ...sidecarConversation("c"), participants: ["+15550100000", 7] }],
    ["a participants list with a hole", { ...sidecarConversation("c"), participants: new Array(1) }],
    ["isGroup as a number", { ...sidecarConversation("c"), isGroup: 1 }],
    ["an object snippet", { ...sidecarConversation("c"), lastMessageSnippet: { PRIVATE_CANARY } }],
    ["a negative timestamp", { ...sidecarConversation("c"), lastMessageTimestampMs: -1 }],
    ["a fractional timestamp", { ...sidecarConversation("c"), lastMessageTimestampMs: 1.5 }],
    ["an unsafe timestamp", { ...sidecarConversation("c"), lastMessageTimestampMs: Number.MAX_SAFE_INTEGER + 1 }],
    ["unread as a string", { ...sidecarConversation("c"), unread: "false" }],
    ...["type", "name", "participants", "isGroup", "lastMessageSnippet", "lastMessageTimestampMs", "unread"].map(
        (field): [string, unknown] => [`no ${field}`, withoutField(field)]
    )
];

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

test("the boundary refuses a malformed conversation", () => {
    const accepted = REFUSED_CONVERSATIONS.filter(
        ([, value]) => classifyRcsSidecarConversation(value) !== undefined
    ).map(([label]) => label);
    assert.deepEqual(accepted, []);
});

test("the boundary refuses a conversation accessor or Proxy without running it", () => {
    let reads = 0;
    const trap = (): never => {
        reads += 1;
        throw new Error(PRIVATE_CANARY);
    };
    const accessor = sidecarConversation("accessor");
    Object.defineProperty(accessor, "participants", { enumerable: true, get: trap });
    const proxy = new Proxy(sidecarConversation("proxy"), {
        get: trap,
        getPrototypeOf: trap,
        getOwnPropertyDescriptor: trap
    });
    const participantsProxy = {
        ...sidecarConversation("participants-proxy"),
        participants: new Proxy(["+15550100000"], { get: trap, getOwnPropertyDescriptor: trap })
    };
    const accepted = [accessor, proxy, participantsProxy].filter(
        value => classifyRcsSidecarConversation(value) !== undefined
    );
    assert.equal(accepted.length, 0);
    assert.equal(reads, 0, "accessors and Proxy traps never ran");
});

test("the boundary copies only the fields it knows, without reading an unknown one", () => {
    let reads = 0;
    const participants = ["+15550100000"];
    const value: Record<string, unknown> = { ...sidecarConversation("additive"), type: "FUTURE_TYPE", participants };
    Object.defineProperty(value, "unrelated", {
        enumerable: true,
        get: () => {
            reads += 1;
            throw new Error(PRIVATE_CANARY);
        }
    });
    const conversation = classifyRcsSidecarConversation(value);
    participants.push(PRIVATE_CANARY);
    assert.equal(reads, 0, "the unknown field is never read");
    assert.deepEqual(conversation, {
        conversationID: "additive",
        providerEpoch: PROVIDER_EPOCH,
        type: "FUTURE_TYPE",
        name: "Example",
        participants: ["+15550100000"],
        isGroup: false,
        lastMessageSnippet: "hi",
        lastMessageTimestampMs: 1_000,
        unread: false
    });
});

test("the cache store saves and reads back each listed conversation the boundary accepts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-conversation-id-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    try {
        // A conversation the boundary accepts must save without an error and read back, or bbd would
        // lose a chat the sidecar sent correctly. Every id from both tables is tried, so this also
        // fails if the boundary lets through an id that the store refuses or cannot read back.
        const lost: string[] = [];
        for (const [label, id] of [...ACCEPTED_IDS, ...REFUSED_IDS]) {
            const conversation = classifyRcsSidecarConversation(sidecarConversation(id));
            if (!conversation) continue;
            try {
                store.upsertConversation(conversation);
                const read = store.getConversation(conversation.conversationID);
                const listed = store.listConversations().some(item => item.conversationID === id);
                if (read?.conversationID !== id || !listed) lost.push(label);
            } catch {
                lost.push(label);
            }
        }
        assert.deepEqual(lost, []);

        const edge = classifyRcsSidecarConversation({
            ...sidecarConversation("edge-values"),
            type: "",
            name: "",
            participants: ["+15550100000", ""],
            isGroup: true,
            lastMessageSnippet: "",
            lastMessageTimestampMs: Number.MAX_SAFE_INTEGER,
            unread: true
        });
        assert.ok(edge, "the boundary accepts the edge values");
        store.upsertConversation(edge);
        const { providerEpoch: _notSaved, ...expected } = edge;
        assert.deepEqual(store.getConversation("edge-values"), expected, "every saved field reads back unchanged");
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
