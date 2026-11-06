// These tests pin the short tmp id shape (`tmp_` and 12 digits), which stays supported; the UUID
// shape that new sends mint by default since 2.0.51 has its own test ("echoed our tmp id" below).
process.env.BBD_RCS_SHORT_TMP_ID = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { RcsListener, RCS_ALERT_EVENT, type RcsListenerDeps } from "../src/rcs/RcsListener";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { rcsAttachmentGuid } from "../src/rcs/rcsProviderIdentity";
import { createRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";
import { rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsMapping";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { Supervisor, type Service } from "../src/core/lifecycle";

const silent = createConsoleLogger("t", { level: "fatal" });
const encoder = new TextEncoder();
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const REPLACEMENT_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;
const VERIFIED_PHONE_EPOCH = {
    identityReady: () => true,
    acceptsIdentity: (_phoneId: unknown, providerEpoch: unknown) => providerEpoch === PROVIDER_EPOCH,
    currentPhoneId: () => "test-phone",
    currentProviderEpoch: () => PROVIDER_EPOCH
} as const;

interface CapturedRcsLog {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface RcsLogCapture {
    logger: Logger;
    entries: CapturedRcsLog[];
    childBindings: Record<string, unknown>[];
}

const RCS_PRIVATE_LOG_CANARIES = [
    "UNLABELED_RCS_PRIVATE_PROSE",
    "rcs-message-private-id-01J9PRIVATE",
    "rcs-conversation-private-id-01J9PRIVATE",
    "+15551239999",
    "PRIVATE_RCS_MESSAGE_TEXT",
    "PRIVATE_REACTION_CONTENT",
    "rcs-media-private-id-01J9PRIVATE",
    "rcs-cursor-private-01J9PRIVATE",
    "https://private-user:private-pass@rcs-private.invalid/media/private",
    "/Users/private/Library/Messages/Attachments/rcs-private.bin",
    "Bearer rcs-private-bearer",
    "token=rcs-private-token",
    "USER_CONTROLLED_TYPE_CANARY",
    "rcs-private-bearer",
    "rcs-private-token"
] as const;

function rcsPrivateError(label: string, code: string = RCS_PRIVATE_LOG_CANARIES[1]): Error {
    return Object.assign(new Error(`${label}: ${RCS_PRIVATE_LOG_CANARIES.join(" | ")}`), { code, errno: 5 });
}

function makeRcsLogCapture(): RcsLogCapture {
    const entries: CapturedRcsLog[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const record = (level: LogLevel, message: string, args: unknown[]): void => {
        entries.push({ level, message, args });
    };
    const logger: Logger = {
        trace: (message, ...args) => record("trace", message, args),
        debug: (message, ...args) => record("debug", message, args),
        info: (message, ...args) => record("info", message, args),
        warn: (message, ...args) => record("warn", message, args),
        error: (message, ...args) => record("error", message, args),
        fatal: (message, ...args) => record("fatal", message, args),
        child: bindings => {
            childBindings.push(bindings);
            return logger;
        }
    };
    return { logger, entries, childBindings };
}

function assertReviewedRcsLogs(
    capture: RcsLogCapture,
    expected: { level: LogLevel; message: string }[],
    forbidden: readonly string[] = []
): void {
    assert.deepEqual(capture.childBindings, [], "RcsListener does not add dynamic logger bindings");
    assert.deepEqual(
        capture.entries.map(({ level, message }) => ({ level, message })),
        expected
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string", "the reviewed message must be the sole string argument");
        assert.deepEqual(entry.args, [], "RcsListener Logger calls must receive exactly one reviewed string");
        assert.doesNotMatch(entry.message, /[\r\n]/, "reviewed listener logs remain single-line");
    }
    const retained = capture.entries.map(entry => entry.message).join("\n");
    for (const canary of [...RCS_PRIVATE_LOG_CANARIES, ...forbidden]) {
        assert.equal(retained.includes(canary), false, `retained RCS logs must omit: ${canary}`);
    }
}

/** A stream that emits the fixture lines then closes (simulates one `/events` connection). */
function fixtureStream(lines: string[], qualifyProviderEpoch = true): ReadableStream<Uint8Array> {
    const qualifiedLines = lines.map(line => {
        try {
            const value: unknown = JSON.parse(line);
            if (!value || typeof value !== "object" || Array.isArray(value)) return line;
            const record = value as Record<string, unknown>;
            if (
                qualifyProviderEpoch &&
                (record.kind === "message" || record.kind === "typing" || record.kind === "alert") &&
                !Object.hasOwn(record, "providerEpoch")
            ) {
                record.providerEpoch = PROVIDER_EPOCH;
            } else if (
                qualifyProviderEpoch &&
                record.kind === "conversation" &&
                !Object.hasOwn(record, "providerEpoch")
            ) {
                record.providerEpoch = PROVIDER_EPOCH;
            } else if (qualifyProviderEpoch && record.kind === "ready" && Array.isArray(record.conversations)) {
                for (const conversation of record.conversations) {
                    if (
                        conversation &&
                        typeof conversation === "object" &&
                        !Array.isArray(conversation) &&
                        !Object.hasOwn(conversation, "providerEpoch")
                    ) {
                        (conversation as Record<string, unknown>).providerEpoch = PROVIDER_EPOCH;
                    }
                }
            }
            return JSON.stringify(record);
        } catch {
            return line;
        }
    });
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(qualifiedLines.join("\n") + "\n"));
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

/** Build a listener over a one-shot fixture stream; returns the captured sinks + a stop(). */
function runFixture(
    lines: string[],
    dir: string,
    logger: Logger = silent,
    beforeStart?: (cache: RcsCacheStore) => void,
    qualifyProviderEpoch = true,
    extraDeps: Partial<RcsListenerDeps> = {}
) {
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: unknown }> = [];
    const relayed: Array<{ event: string; data: unknown }> = [];
    const notifyCalls: string[] = [];
    const bridgeDown: Array<{ alertType: string; title: string; body: string; providerEpoch: string }> = [];
    const sendErrors: Array<{
        guid: string;
        chatGuid: string;
        error: number;
        attemptGuid?: string;
        clientAttemptGeneration?: number;
    }> = [];
    const prefetched: string[] = [];

    let eventsCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const u = String(url);
        if (u.includes("/events")) {
            eventsCalls += 1;
            const body = eventsCalls === 1 ? fixtureStream(lines, qualifyProviderEpoch) : pendingStream(opts?.signal);
            return { ok: true, body } as unknown as Response;
        }
        return {
            ok: true,
            json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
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
            sendError: (guid, chatGuid, error, attemptGuid, clientAttemptGeneration) => {
                sendErrors.push({
                    guid,
                    chatGuid,
                    error,
                    ...(attemptGuid ? { attemptGuid } : {}),
                    ...(clientAttemptGeneration !== undefined ? { clientAttemptGeneration } : {})
                });
            }
        },
        notifyBridgeDown: info => {
            bridgeDown.push(info);
        },
        prefetchMedia: (messageID, mediaID) => prefetched.push(`${messageID}:${mediaID}`),
        logger,
        fetchImpl,
        reconnectDelayMs: 5,
        ...extraDeps
    });
    beforeStart?.(cache);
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
        providerEpoch: PROVIDER_EPOCH,
        ...over
    });
}

test("RcsListener waits for verified identity and rejects live messages outside that phone epoch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-listener-phone-epoch-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    let phoneId: string | undefined;
    let eventCalls = 0;
    cache.upsertMessage(JSON.parse(msgLine({ messageID: "orphan", conversationID: "orphan-conv" })));
    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        identityReady: () => phoneId !== undefined,
        acceptsIdentity: (candidate, providerEpoch) =>
            phoneId !== undefined && candidate === phoneId && providerEpoch === PROVIDER_EPOCH,
        currentPhoneId: () => phoneId,
        currentProviderEpoch: () => (phoneId === undefined ? undefined : PROVIDER_EPOCH),
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        reconnectDelayMs: 5,
        fetchImpl: (async (_url: unknown, options?: { signal?: AbortSignal }) => {
            eventCalls += 1;
            return {
                ok: true,
                body:
                    eventCalls === 1
                        ? fixtureStream([
                              msgLine({ messageID: "missing-phone" }),
                              msgLine({ messageID: "wrong-phone", phoneID: "phone-old" }),
                              msgLine({ messageID: "right-phone", phoneID: "phone-new" })
                          ])
                        : pendingStream(options?.signal)
            } as unknown as Response;
        }) as typeof fetch
    });

    try {
        listener.start();
        await new Promise(resolve => setTimeout(resolve, 15));
        assert.equal(eventCalls, 0, "a closed identity gate opens no event stream");
        assert.equal(cache.getConversation("orphan-conv"), undefined, "startup repair cannot read an unowned cache");

        phoneId = "phone-new";
        await waitFor(() => cache.getMessage("right-phone") !== undefined);
        assert.equal(cache.getMessage("missing-phone"), undefined);
        assert.equal(cache.getMessage("wrong-phone"), undefined);
        assert.ok(cache.getConversation("orphan-conv"), "orphan repair runs after ownership is verified");
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects a stale provider epoch before cache and fanout effects", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-listener-provider-epoch-"));
    const h = runFixture(
        [
            msgLine({ messageID: "stale-pairing", providerEpoch: REPLACEMENT_PROVIDER_EPOCH }),
            msgLine({ messageID: "current-pairing" })
        ],
        dir
    );
    try {
        await waitFor(() => h.cache.getMessage("current-pairing") !== undefined);
        assert.equal(h.cache.getMessage("stale-pairing"), undefined);
        assert.deepEqual(
            h.emitted
                .filter(event => event.event === "new-message" || event.event === "updated-message")
                .map(event => (event.data as { guid: string }).guid),
            [rcsMessageGuid("current-pairing", PROVIDER_EPOCH)]
        );
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects buffered child frames after request authority is invalidated", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-listener-child-generation-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    let phoneId: string | undefined = "phone-A";
    let oldStream!: ReadableStreamDefaultController<Uint8Array>;
    let eventCalls = 0;
    const conversation = (conversationID: string, name: string) =>
        JSON.stringify({
            kind: "conversation",
            conversationID,
            type: "RCS",
            name,
            participants: ["+15551234567"],
            isGroup: false,
            lastMessageSnippet: "hello",
            lastMessageTimestampMs: 1000,
            unread: false
        });
    const listener = new RcsListener({
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        identityReady: () => phoneId !== undefined,
        acceptsIdentity: (candidate, providerEpoch) =>
            phoneId !== undefined && candidate === phoneId && providerEpoch === PROVIDER_EPOCH,
        currentPhoneId: () => phoneId,
        currentProviderEpoch: () => (phoneId === undefined ? undefined : PROVIDER_EPOCH),
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        reconnectDelayMs: 5,
        fetchImpl: (async (_url: unknown, options?: { signal?: AbortSignal }) => {
            eventCalls += 1;
            if (eventCalls === 1) {
                return {
                    ok: true,
                    body: new ReadableStream<Uint8Array>({
                        start(controller) {
                            oldStream = controller;
                        }
                    })
                } as unknown as Response;
            }
            return {
                ok: true,
                body:
                    eventCalls === 2
                        ? fixtureStream([conversation("phone-B-conversation", "New phone")])
                        : pendingStream(options?.signal)
            } as unknown as Response;
        }) as typeof fetch
    });

    try {
        listener.start();
        await waitFor(() => eventCalls === 1);
        oldStream.enqueue(
            encoder.encode(
                JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT", providerEpoch: PROVIDER_EPOCH }) + "\n"
            )
        );
        await waitFor(() => listener.lastAlert() === "GAIA_LOGGED_OUT");
        assert.equal(listener.lastAlert(), "GAIA_LOGGED_OUT", "the first child owns the initial alert");

        phoneId = undefined;
        listener.invalidateInFlight();
        assert.equal(listener.lastAlert(), null, "a retired child cannot own replacement-phone health state");
        phoneId = "phone-B";
        listener.phoneEpochReady();

        oldStream.enqueue(encoder.encode(conversation("phone-A-buffered", "Old phone") + "\n"));
        oldStream.close();
        await waitFor(() => cache.getConversation("phone-B-conversation") !== undefined);

        assert.equal(cache.getConversation("phone-A-buffered"), undefined);
        assert.equal(cache.getConversation("phone-B-conversation")?.name, "New phone");
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener startup repair and stream logs retain only counts and fixed classifications", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-start-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    cache.upsertMessage(
        JSON.parse(
            msgLine({
                messageID: RCS_PRIVATE_LOG_CANARIES[1],
                conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                sender: RCS_PRIVATE_LOG_CANARIES[3],
                text: RCS_PRIVATE_LOG_CANARIES[4],
                type: "RCS"
            })
        )
    );
    const capture = makeRcsLogCapture();
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body: eventCalls === 1 ? fixtureStream(["NOT_PRIVATE_JSON_FRAME"]) : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("classification=invalid-json")));
        const repaired = cache.getConversation(RCS_PRIVATE_LOG_CANARIES[2]);
        assert.ok(repaired, "startup repaired the orphaned message's conversation");
        assert.equal(repaired!.lastMessageSnippet, RCS_PRIVATE_LOG_CANARIES[4], "repair behavior remains unchanged");
        assertReviewedRcsLogs(capture, [
            { level: "warn", message: "rcs-listener: orphan repair complete; repairedCount=1" },
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            { level: "debug", message: "rcs-listener: stream frame skipped; classification=invalid-json" }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener startup repair and outer-loop failures retain only safe error metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-loop-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    cache.repairOrphanedConversations = () => {
        throw rcsPrivateError("orphan repair private failure");
    };
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => {
            throw rcsPrivateError("outer loop private failure", "EIO");
        },
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("loop crashed")));
        assertReviewedRcsLogs(capture, [
            { level: "error", message: "rcs-listener: orphan repair failed; errno=5" },
            { level: "warn", message: "rcs-listener: loop crashed; code=EIO errno=5" }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener stream failures never retain URLs, tokens, or arbitrary fetch prose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-stream-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    let fetchAttempts = 0;
    const fetchImpl = (async () => {
        fetchAttempts += 1;
        throw rcsPrivateError("stream fetch private failure", "ECONNRESET");
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("stream ended")));
        assert.equal(fetchAttempts, 1, "the stream connection path was reached once before backoff");
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream ended; code=ECONNRESET errno=5" }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener bounds incomplete NDJSON frames and recovers on reconnect", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-event-frame-bound-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_OVERSIZED_RCS_FRAME_94cd";
    const frameMaxBytes = 256;
    const oversizedPrefix = privateCanary + "x".repeat(frameMaxBytes - Buffer.byteLength(privateCanary, "utf8"));
    const releaseReconnect = deferred();
    const emitted: Array<{ event: string; data: unknown }> = [];
    const pushed: string[] = [];
    const prefetched: string[] = [];
    const reconcileEffects: string[] = [];
    let firstStreamCancelCount = 0;
    let eventCalls = 0;

    const exactAlertJson = JSON.stringify({
        kind: "alert",
        alertType: "PHONE_NOT_RESPONDING",
        providerEpoch: PROVIDER_EPOCH,
        additive: "💙"
    });
    const exactAlertBytes = encoder.encode(
        exactAlertJson + " ".repeat(frameMaxBytes - Buffer.byteLength(exactAlertJson, "utf8")) + "\n"
    );
    assert.equal(exactAlertBytes.length, frameMaxBytes + 1);
    const emojiBytes = encoder.encode("💙");
    const emojiStart = exactAlertBytes.findIndex(
        (byte, index) =>
            byte === emojiBytes[0] &&
            emojiBytes.every((emojiByte, offset) => exactAlertBytes[index + offset] === emojiByte)
    );
    assert.ok(emojiStart > 0, "the exact-limit fixture contains the multibyte split point");

    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        if (eventCalls === 1) {
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(oversizedPrefix));
                        controller.enqueue(encoder.encode("!"));
                    },
                    cancel() {
                        firstStreamCancelCount += 1;
                    }
                })
            } as unknown as Response;
        }

        await releaseReconnect.promise;
        return {
            ok: true,
            body: new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(exactAlertBytes.slice(0, emojiStart + 1));
                    controller.enqueue(exactAlertBytes.slice(emojiStart + 1, emojiStart + 3));
                    controller.enqueue(exactAlertBytes.slice(emojiStart + 3));
                    opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                }
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data }),
            webhook: () => {}
        },
        notifyBridgeDown: info => {
            pushed.push(info.alertType);
        },
        prefetchMedia: (messageID, mediaID) => prefetched.push(`${messageID}:${mediaID}`),
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        eventFrameMaxBytes: frameMaxBytes
    });
    listener.setReconcilerHooks({
        hintDiscovery: () => reconcileEffects.push("hint"),
        setThrottled: on => reconcileEffects.push(`throttled:${on}`)
    });

    try {
        listener.start();
        await waitFor(() => firstStreamCancelCount === 1 && eventCalls === 2);
        assert.equal(firstStreamCancelCount, 1, "overflow cancels the exact stream");
        assert.equal(emitted.length, 0);
        assert.equal(pushed.length, 0);
        assert.equal(prefetched.length, 0);
        assert.equal(reconcileEffects.length, 0);
        assert.equal(cache.listConversations().length, 0);
        assert.equal(cache.countMessages("overflow"), 0);

        releaseReconnect.resolve();
        await waitFor(() => emitted.length === 1 && pushed.length === 1);
        assert.deepEqual(emitted, [
            {
                event: RCS_ALERT_EVENT,
                data: { kind: "alert", alertType: "PHONE_NOT_RESPONDING", providerEpoch: PROVIDER_EPOCH }
            }
        ]);
        assert.deepEqual(pushed, ["PHONE_NOT_RESPONDING"]);
        assert.equal(eventCalls, 2, "the exact-limit replacement stream stays connected");
        assertReviewedRcsLogs(
            capture,
            [
                { level: "debug", message: "rcs-listener: stream opened; event=events" },
                { level: "warn", message: "rcs-listener: stream frame rejected; classification=too-large" },
                { level: "debug", message: "rcs-listener: stream opened; event=events" }
            ],
            [privateCanary]
        );
    } finally {
        releaseReconnect.resolve();
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a frame that cannot be stored does not end the stream or drop the frames after it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-frame-failure-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const emitted: Array<{ event: string; data: unknown }> = [];
    cache.upsertConversation = () => {
        throw Object.assign(new Error("PRIVATE_CONVERSATION_CANARY"), { code: "SQLITE_FULL" });
    };
    const conversationFrame = JSON.stringify({
        kind: "conversation",
        conversationID: "conv1",
        type: "RCS",
        name: "Alice",
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "hi",
        lastMessageTimestampMs: 1000,
        unread: false,
        providerEpoch: PROVIDER_EPOCH
    });
    const eventSignals: AbortSignal[] = [];
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventSignals.push(opts!.signal!);
        const first = eventSignals.length === 1;
        return {
            ok: true,
            body: new ReadableStream<Uint8Array>({
                start(controller) {
                    // One chunk: two conversation frames the cache refuses, then a valid message frame.
                    if (first) {
                        const message = msgLine({ messageID: "after-bad-frame" });
                        controller.enqueue(
                            encoder.encode([conversationFrame, conversationFrame, message].join("\n") + "\n")
                        );
                    }
                    opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                }
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: (event, data) => emitted.push({ event, data }), webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await waitFor(() => emitted.some(entry => entry.event === "new-message"));
        // Give a stream that wrongly ended time to reconnect (the reconnect delay is 5 ms).
        await new Promise(resolve => setTimeout(resolve, 30));

        assert.ok(cache.getMessage("after-bad-frame"), "the frame after the failed one was stored");
        assert.deepEqual(
            emitted.filter(entry => entry.event === "new-message").map(entry => (entry.data as { guid: string }).guid),
            [rcsMessageGuid("after-bad-frame", PROVIDER_EPOCH)]
        );
        assert.equal(eventSignals.length, 1, "the stream stayed open instead of reconnecting");
        assertReviewedRcsLogs(
            capture,
            [
                { level: "debug", message: "rcs-listener: stream opened; event=events" },
                {
                    level: "warn",
                    message: "rcs-listener: stream frame failed; classification=handler-error; details=omitted"
                },
                // A second failure on the same stream is not a new warning.
                {
                    level: "debug",
                    message: "rcs-listener: stream frame failed; classification=handler-error; details=omitted"
                },
                {
                    level: "info",
                    message:
                        "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=0"
                },
                { level: "error", message: "rcs-listener: synthetic conversation persist failed; details=omitted" }
            ],
            ["PRIVATE_CONVERSATION_CANARY"]
        );
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(eventSignals[0]!.aborted, true, "stop() still reaches the first request");
});

test("RcsListener: the /events request is released when the stream ends with an error", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-stream-error-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const eventSignals: AbortSignal[] = [];
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventSignals.push(opts!.signal!);
        if (eventSignals.length > 1) return { ok: true, body: pendingStream(opts?.signal) } as unknown as Response;
        return {
            ok: true,
            body: new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode(JSON.stringify({ kind: "heartbeat", timestampMs: 1 }) + "\n"));
                    // The connection then fails part-way through the stream.
                    setTimeout(() => controller.error(new Error("network")), 5);
                }
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await waitFor(() => eventSignals.length === 2);
        assert.equal(eventSignals.length, 2, "the listener reconnected after the error");
        assert.equal(eventSignals[0]!.aborted, true, "the failed request was released");
        assert.equal(eventSignals[1]!.aborted, false, "the new request stays open");
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener stores Google's protocol notices but never sends them to the app live, by mautrix's chat rules", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-hidden-notice-live-"));
    const notice = (messageID: string, conversationID: string, timestampMs: number, statusRaw: string) =>
        msgLine({ messageID, conversationID, timestampMs, statusRaw, senderIsMe: true, text: "Texting with Example (SMS/MMS)" });
    const h = runFixture(
        [
            notice("dm-switch", "conv1", 1000, "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"),
            notice("group-switch", "conv-group", 1100, "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"),
            notice("group-created", "conv-group", 1200, "TOMBSTONE_RCS_GROUP_CREATED"),
            msgLine({ messageID: "after", conversationID: "conv1", timestampMs: 2000 })
        ],
        dir,
        silent,
        cache =>
            cache.upsertConversation({
                conversationID: "conv-group",
                type: "RCS",
                name: "Example Group",
                participants: ["+15550100", "+15550101"],
                isGroup: true,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 1,
                unread: false
            })
    );
    try {
        await waitFor(() =>
            h.emitted.some(e => (e.data as { guid?: string }).guid === rcsMessageGuid("after", PROVIDER_EPOCH))
        );
        const sent = h.emitted
            .filter(e => e.event === "new-message" || e.event === "updated-message")
            .map(e => (e.data as { guid: string }).guid);
        assert.deepEqual(
            sent,
            [rcsMessageGuid("group-switch", PROVIDER_EPOCH), rcsMessageGuid("after", PROVIDER_EPOCH)],
            "the one-to-one switch and the group-created notice are not sent; a group's protocol switch is, as in mautrix"
        );
        assert.deepEqual(h.notifyCalls, ["new-message", "new-message"], "no push for a hidden notice");
        for (const id of ["dm-switch", "group-switch", "group-created", "after"]) {
            assert.ok(h.cache.getMessage(id), `${id} is stored`);
        }
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener never sends a recovered protocol notice to the app", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-hidden-notice-recovered-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {}
        },
        logger: silent
    });
    try {
        listener.fanoutRecovered(
            JSON.parse(
                msgLine({
                    messageID: "recovered-switch",
                    senderIsMe: true,
                    text: "Texting with Example (SMS/MMS)",
                    statusRaw: "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"
                })
            ),
            true
        );
        listener.fanoutRecovered(JSON.parse(msgLine({ messageID: "recovered-text" })), true);
        assert.deepEqual(
            emitted.map(e => e.data.guid),
            [rcsMessageGuid("recovered-text", PROVIDER_EPOCH)]
        );
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a failed conversation lookup still delivers a stored message", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-lookup-failure-"));
    let conversationUpserts = 0;
    const h = runFixture([msgLine({ messageID: "lookup-failed" })], dir, silent, cache => {
        const realGetConversation = cache.getConversation.bind(cache);
        let lookups = 0;
        cache.getConversation = id => {
            lookups += 1;
            if (lookups === 1) throw Object.assign(new Error("PRIVATE_LOOKUP_CANARY"), { code: "SQLITE_IOERR" });
            return realGetConversation(id);
        };
        const realUpsertConversation = cache.upsertConversation.bind(cache);
        cache.upsertConversation = conversation => {
            conversationUpserts += 1;
            realUpsertConversation(conversation);
        };
    });
    try {
        await waitFor(() => h.emitted.some(entry => entry.event === "new-message"));
        const delivered = h.emitted.filter(entry => entry.event === "new-message");
        assert.deepEqual(
            delivered.map(entry => (entry.data as { guid: string; chatGuid: string }).chatGuid),
            [rcsChatGuid("conv1", PROVIDER_EPOCH)]
        );
        assert.equal((delivered[0]!.data as { guid: string }).guid, rcsMessageGuid("lookup-failed", PROVIDER_EPOCH));
        assert.deepEqual(h.notifyCalls, ["new-message"], "the new message is still pushed");
        assert.ok(h.cache.getMessage("lookup-failed"));
        assert.equal(conversationUpserts, 0, "a stand-in from a failed lookup is not saved over the real conversation");
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: reaction snapshots diff into add + remove reaction messages (iMessage assoc shape)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-react-"));
    const lines = [
        msgLine({}), // no reactions
        msgLine({ reactions: [{ emoji: "❤️", sender: "+15551234567" }] }), // add ❤️
        msgLine({ reactions: [] }) // remove ❤️
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(
            () =>
                h.emitted.filter(e => (e.data as { associatedMessageType?: string }).associatedMessageType).length >= 2
        );
        const reactions = h.emitted
            .filter(e => e.event === "new-message")
            .map(
                e =>
                    e.data as {
                        associatedMessageGuid?: string;
                        associatedMessageType?: string;
                        guid: string;
                        handle?: { address: string } | null;
                    }
            )
            .filter(d => d.associatedMessageType);
        assert.equal(reactions.length, 2, "one add, one remove reaction fanned out");
        // ADD: love, targeting rcs-m1, with the reactor handle.
        assert.equal(reactions[0]!.associatedMessageType, "love");
        assert.equal(reactions[0]!.associatedMessageGuid, rcsMessageGuid("m1", PROVIDER_EPOCH));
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

test("RcsListener: a non-classic RCS emoji passes through as an emoji tapback with its glyph", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-react-emoji-"));
    const lines = [
        msgLine({}),
        msgLine({ reactions: [{ emoji: "🎉", sender: "+15551234567" }] }), // add 🎉
        msgLine({ reactions: [] }) // remove 🎉
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(
            () =>
                h.emitted.filter(e => (e.data as { associatedMessageType?: string }).associatedMessageType).length >= 3
        );
        const reactions = h.emitted
            .filter(e => e.event === "new-message")
            .map(e => e.data as { associatedMessageType?: string; associatedMessageEmoji?: string; guid: string })
            .filter(d => d.associatedMessageType);
        // add 🎉, then its removal plus the clear of the "like" an older server relayed it as.
        assert.equal(reactions.length, 3);
        assert.equal(reactions[0]!.associatedMessageType, "emoji");
        assert.equal(reactions[0]!.associatedMessageEmoji, "🎉");
        assert.equal(reactions[1]!.associatedMessageType, "-emoji");
        assert.equal(reactions[1]!.guid, reactions[0]!.guid, "stable reaction guid across add→remove");
        assert.equal(reactions[2]!.associatedMessageType, "-like");
        const legacyId = Buffer.from(reactions[2]!.guid.split(".").pop()!, "base64url").toString("utf8");
        assert.match(legacyId, /^reaction-m1-.+-like$/, "the pre-upgrade Like id is cleared");
        // The id's last segment is the base64url-encoded sidecar id: reaction-<msg>-<reactor>-emoji-<hex>.
        const encodedId = reactions[0]!.guid.split(".").pop()!;
        assert.match(Buffer.from(encodedId, "base64url").toString("utf8"), /^reaction-m1-.+-emoji-1f389$/);
        assert.deepEqual(h.notifyCalls, ["new-message"], "reactions still never push");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a switch between two shades of one emoji ends on the add", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-react-switch-"));
    const lines = [
        msgLine({}),
        msgLine({ reactions: [{ emoji: "👋🏽", sender: "+15551234567" }] }),
        msgLine({ reactions: [{ emoji: "👋🏿", sender: "+15551234567" }] })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(
            () =>
                h.emitted.filter(e => (e.data as { associatedMessageType?: string }).associatedMessageType).length >= 4
        );
        const reactions = h.emitted
            .filter(e => e.event === "new-message")
            .map(e => e.data as { associatedMessageType?: string; associatedMessageEmoji?: string; guid: string })
            .filter(d => d.associatedMessageType);
        const waveGuid = reactions[0]!.guid;
        const forWave = reactions.filter(r => r.guid === waveGuid);
        // add 👋🏽, then the switch: remove 👋🏽 (same id), then add 👋🏿 (same id) — last.
        assert.deepEqual(
            forWave.map(r => r.associatedMessageType),
            ["emoji", "-emoji", "emoji"]
        );
        assert.equal(forWave[forWave.length - 1]!.associatedMessageEmoji, "👋🏿");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener classifies reaction snapshots before live message side effects", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-live-reaction-classification-"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_LIVE_REACTION_CANARY_bf21";
    const validReaction = { emoji: "👍", sender: "+1555" };
    const malformedSnapshots: unknown[] = [
        null,
        {},
        "not-an-array",
        [null],
        [[]],
        [{ sender: "+1555" }],
        [{ emoji: "👍" }],
        [{ emoji: "", sender: "+1555" }],
        [{ emoji: 7, sender: "+1555" }],
        [{ emoji: "👍", sender: 7 }],
        [validReaction, { emoji: { privateCanary }, sender: "+1666" }],
        new Array(1)
    ];
    const malformedLines = malformedSnapshots.map((reactions, index) =>
        msgLine({
            messageID: index === malformedSnapshots.length - 2 ? "kept" : `bad-reaction-${index}`,
            text: privateCanary,
            reactions,
            attachments: [
                {
                    mediaID: `bad-media-${index}`,
                    mimeType: "image/png",
                    fileName: "bad.png"
                }
            ]
        })
    );
    const lines = [
        msgLine({
            messageID: "kept",
            text: "original",
            reactions: [{ emoji: "❤️", sender: "+15551234567" }]
        }),
        ...malformedLines,
        msgLine({
            messageID: "after",
            text: "after malformed frames",
            reactions: [{ emoji: "😂", sender: "  peer  ", unrelated: privateCanary }]
        }),
        msgLine({ messageID: "kept", text: "removed reaction" })
    ];
    const h = runFixture(lines, dir, capture.logger);
    try {
        await waitFor(() => h.cache.getMessage("kept")?.text === "removed reaction", 3_000);
        await waitFor(
            () =>
                h.emitted.filter(
                    entry =>
                        typeof (entry.data as { associatedMessageType?: unknown }).associatedMessageType === "string"
                ).length >= 3,
            3_000
        );

        assert.equal(h.cache.getMessage("kept")?.text, "removed reaction");
        assert.equal(h.cache.getMessage("after")?.text, "after malformed frames");
        assert.equal(h.cache.countMessages("conv1"), 2, "malformed reaction frames never persist their base message");
        for (let index = 0; index < malformedSnapshots.length; index += 1) {
            if (index !== malformedSnapshots.length - 2) {
                assert.equal(h.cache.getMessage(`bad-reaction-${index}`), undefined);
            }
        }
        assert.deepEqual(h.prefetched, [], "malformed frames cannot begin media prefetch");

        const baseEvents = h.emitted.filter(
            entry => typeof (entry.data as { associatedMessageType?: unknown }).associatedMessageType !== "string"
        );
        assert.deepEqual(
            baseEvents.map(entry => entry.event),
            ["new-message", "new-message", "updated-message"]
        );
        const reactionEvents = h.emitted.filter(
            entry => typeof (entry.data as { associatedMessageType?: unknown }).associatedMessageType === "string"
        );
        assert.deepEqual(
            reactionEvents.map(entry => (entry.data as { associatedMessageType: string }).associatedMessageType),
            ["love", "laugh", "-love"],
            "only the two valid snapshots and the missing-field removal produce reaction fanout"
        );
        assert.deepEqual(h.cache.getReactions("kept"), [], "missing reactions retain empty-snapshot semantics");
        assert.deepEqual(h.cache.getReactions("after"), [{ emoji: "😂", sender: "  peer  " }]);
        assert.deepEqual(h.notifyCalls, ["new-message", "new-message", "updated-message"]);

        const skipped = capture.entries.filter(
            entry => entry.message === "rcs-listener: stream frame skipped; classification=invalid-reactions"
        );
        assert.equal(skipped.length, malformedSnapshots.length, "each malformed frame has one fixed diagnostic");
        assert.equal(
            JSON.stringify({
                emitted: h.emitted,
                logs: capture.entries,
                after: h.cache.getReactions("after")
            }).includes(privateCanary),
            false,
            "malformed and additive reaction data is not reflected"
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener eagerly prefetches each arriving attachment by exact message/media pair", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-prefetch-"));
    const lines = [
        msgLine({
            messageID: "pm1",
            attachments: [{ mediaID: "vid-1", mimeType: "image/jpeg", fileName: "a.jpg", decryptionKey: "a2V5" }]
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.prefetched.includes("pm1:vid-1"));
        assert.deepEqual(
            h.prefetched,
            ["pm1:vid-1"],
            "prefetch kept the arriving attachment's exact message/media owner pair"
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a full picture that arrives after its message reaches the app with one silent push", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-late-picture-"));
    const full = {
        mediaID: "media-full",
        partID: "part-1",
        mimeType: "image/png",
        fileName: "picture.png",
        sizeBytes: 1873422,
        decryptionKey: "S0VZ"
    };
    // A large picture's first frames carry only a preview, which gator-rcs does not emit. The full
    // picture comes later with the same status and text, and the last frame repeats it.
    const frame = (attachments: unknown[]) =>
        msgLine({
            messageID: "late-picture",
            senderIsMe: true,
            sender: "me",
            text: "",
            phoneID: "test-phone",
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED",
            attachments
        });
    const h = runFixture([frame([]), frame([full]), frame([full])], dir, silent, cache => {
        cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    });
    try {
        await waitFor(() => h.emitted.filter(entry => entry.event === "updated-message").length >= 2);
        const updates = h.emitted.filter(entry => entry.event === "updated-message");
        for (const update of updates) {
            const attachments = (update.data as { attachments?: unknown[] }).attachments ?? [];
            assert.equal(attachments.length, 1, "each update carries the stored picture");
        }
        // The push follows the emit; wait for it, then long enough for a wrong extra push to show.
        await waitFor(() => h.notifyCalls.length >= 2);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(
            h.notifyCalls,
            ["new-message", "updated-message"],
            "the picture pushes once; the repeat does not"
        );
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
        assert.equal(h.bridgeDown[0]!.providerEpoch, PROVIDER_EPOCH);
        assert.match(h.bridgeDown[0]!.body, /re-authenticate/i);
        // Every alert (including the deduped/recovery ones) still relays to the socket unchanged.
        assert.equal(h.emitted.filter(e => e.event === RCS_ALERT_EVENT).length, 5, "all alerts relay to socket");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects missing and stale alert epochs before relay or push", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-alert-provider-epoch-"));
    const capture = makeRcsLogCapture();
    const lines = [
        JSON.stringify({ kind: "alert", alertType: "PHONE_NOT_RESPONDING" }),
        JSON.stringify({
            kind: "alert",
            alertType: "PHONE_NOT_RESPONDING",
            providerEpoch: REPLACEMENT_PROVIDER_EPOCH
        }),
        JSON.stringify({
            kind: "alert",
            alertType: "PHONE_NOT_RESPONDING",
            providerEpoch: PROVIDER_EPOCH
        })
    ];
    const h = runFixture(lines, dir, capture.logger, undefined, false);
    try {
        await waitFor(() => h.bridgeDown.length === 1);
        assert.deepEqual(
            h.emitted.filter(entry => entry.event === RCS_ALERT_EVENT),
            [
                {
                    event: RCS_ALERT_EVENT,
                    data: {
                        kind: "alert",
                        alertType: "PHONE_NOT_RESPONDING",
                        providerEpoch: PROVIDER_EPOCH
                    }
                }
            ],
            "only the exact current provider epoch reaches authenticated clients"
        );
        assert.deepEqual(
            h.bridgeDown,
            [
                {
                    alertType: "PHONE_NOT_RESPONDING",
                    title: "RCS bridge: phone offline",
                    body: "Your phone stopped responding — check its connection and charge.",
                    providerEpoch: PROVIDER_EPOCH
                }
            ],
            "missing/stale epochs produce zero push while the current push stays stamped"
        );
        assert.equal(
            capture.entries.filter(
                entry => entry.message === "rcs-listener: stream frame skipped; classification=invalid-alert"
            ).length,
            1
        );
        assert.equal(
            capture.entries.filter(
                entry => entry.message === "rcs-listener: stream frame skipped; classification=wrong-provider-epoch"
            ).length,
            1
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a typing line relays as the iMessage-shaped typing-indicator event", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-typing-"));
    // An id of exactly 1,024 characters, the longest isRcsSourceId accepts, still relays.
    const longestId = "a".repeat(1_024);
    const lines = [
        JSON.stringify({ kind: "typing", conversationID: "conv1", isTyping: true, sender: "+15551234567" }),
        JSON.stringify({ kind: "typing", conversationID: "conv1", isTyping: false, sender: "+15551234567" }),
        JSON.stringify({ kind: "typing", conversationID: longestId, isTyping: true, sender: "+15551234567" })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.relayed.length >= 3);
        assert.equal(h.relayed[0]!.event, "typing-indicator");
        assert.deepEqual(h.relayed[0]!.data, { guid: rcsChatGuid("conv1", PROVIDER_EPOCH), display: true });
        assert.deepEqual(h.relayed[1]!.data, { guid: rcsChatGuid("conv1", PROVIDER_EPOCH), display: false });
        assert.deepEqual(h.relayed[2]!.data, { guid: rcsChatGuid(longestId, PROVIDER_EPOCH), display: true });
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener classifies alert and typing frames before public side effects", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-alert-typing-classification-"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_RCS_EVENT_CANARY_5c3a";
    const malformedAlerts = [
        { kind: "alert" },
        { kind: "alert", alertType: "" },
        { kind: "alert", alertType: 7 },
        { kind: "alert", alertType: { privateCanary } }
    ];
    const char = (code: number): string => String.fromCharCode(code);
    const malformedTyping = [
        { kind: "typing", isTyping: true },
        { kind: "typing", conversationID: "", isTyping: true },
        { kind: "typing", conversationID: 7, isTyping: true },
        // Ids isRcsSourceId refuses: 1,025 characters, 1,026 UTF-8 bytes in 513 characters, a tab,
        // a NUL character and a lone surrogate.
        { kind: "typing", conversationID: "a".repeat(1_025), isTyping: true },
        { kind: "typing", conversationID: char(0xe9).repeat(513), isTyping: true },
        { kind: "typing", conversationID: `conv${char(0x09)}1`, isTyping: true },
        { kind: "typing", conversationID: `conv${char(0x00)}1`, isTyping: true },
        { kind: "typing", conversationID: `conv${char(0xd800)}`, isTyping: true },
        { kind: "typing", conversationID: "conv1" },
        { kind: "typing", conversationID: "conv1", isTyping: null },
        { kind: "typing", conversationID: "conv1", isTyping: "true" },
        { kind: "typing", conversationID: "conv1", isTyping: 1 }
    ];
    const lines = [
        ...malformedAlerts.map(frame => JSON.stringify(frame)),
        ...malformedTyping.map(frame => JSON.stringify(frame)),
        JSON.stringify({ kind: "alert", alertType: "FUTURE_ALERT", unrelated: privateCanary }),
        JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT", unrelated: privateCanary }),
        JSON.stringify({
            kind: "typing",
            conversationID: "conv1",
            isTyping: true,
            typingType: "STARTED_TYPING",
            sender: privateCanary
        }),
        JSON.stringify({
            kind: "typing",
            conversationID: "conv1",
            isTyping: false,
            typingType: "STOPPED_TYPING",
            sender: privateCanary
        })
    ];
    const h = runFixture(lines, dir, capture.logger);
    try {
        await waitFor(() => h.relayed.length >= 2 && h.bridgeDown.length >= 1, 3_000);

        assert.deepEqual(
            h.emitted.filter(entry => entry.event === RCS_ALERT_EVENT).map(entry => entry.data),
            [
                { kind: "alert", alertType: "FUTURE_ALERT", providerEpoch: PROVIDER_EPOCH },
                { kind: "alert", alertType: "GAIA_LOGGED_OUT", providerEpoch: PROVIDER_EPOCH }
            ],
            "only detached valid alert fields reach authenticated clients"
        );
        assert.deepEqual(
            h.bridgeDown.map(item => item.alertType),
            ["GAIA_LOGGED_OUT"]
        );
        assert.deepEqual(h.relayed, [
            {
                event: "typing-indicator",
                data: { guid: rcsChatGuid("conv1", PROVIDER_EPOCH), display: true }
            },
            {
                event: "typing-indicator",
                data: { guid: rcsChatGuid("conv1", PROVIDER_EPOCH), display: false }
            }
        ]);
        assert.deepEqual(h.notifyCalls, []);
        assert.equal(h.cache.countMessages(), 0);

        assert.deepEqual(
            capture.entries.filter(entry => entry.message.includes("classification=handler-error")),
            [],
            "a malformed frame is skipped, not logged as a handler error"
        );
        assert.equal(
            capture.entries.filter(
                entry => entry.message === "rcs-listener: stream frame skipped; classification=invalid-alert"
            ).length,
            malformedAlerts.length
        );
        assert.equal(
            capture.entries.filter(
                entry => entry.message === "rcs-listener: stream frame skipped; classification=invalid-typing"
            ).length,
            malformedTyping.length
        );
        assert.equal(
            JSON.stringify({
                emitted: h.emitted,
                relayed: h.relayed,
                bridgeDown: h.bridgeDown,
                logs: capture.entries
            }).includes(privateCanary),
            false,
            "malformed and additive event data is not reflected"
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an OUTBOUND message reaching 'read' fans out updated-message with dateRead/isRead", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-read-"));
    const attemptGuid = "11111111-1111-4111-8111-111111111111";
    const wireTmpId = createRcsAttemptCorrelation("temp-read", attemptGuid, 4).wireTmpId;
    const lines = [
        msgLine({
            messageID: "out1",
            senderIsMe: true,
            sender: "me",
            tmpID: wireTmpId,
            phoneID: "phone-A",
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED"
        }),
        msgLine({
            messageID: "out1",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-A",
            status: "read",
            statusRaw: "OUTGOING_DISPLAYED"
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.cache.getMessage("out1")?.status === "read");
        const updated = h.emitted.find(e => e.event === "updated-message");
        assert.ok(updated, "read transition emits updated-message");
        const dto = updated!.data as {
            isRead: boolean;
            dateRead: number | null;
            isFromMe: boolean;
            tempGuid?: string;
            attemptGuid?: string;
            clientAttemptGeneration?: number;
        };
        assert.equal(dto.isFromMe, true);
        assert.equal(dto.isRead, true, "read receipt flows into isRead");
        assert.equal(dto.dateRead, 2000, "dateRead carried (message timestamp — sidecar has no separate read ts)");
        for (const event of h.emitted.filter(
            entry => entry.event === "new-message" || entry.event === "updated-message"
        )) {
            assert.equal((event.data as Record<string, unknown>)["tempGuid"], "temp-read");
            assert.equal((event.data as Record<string, unknown>)["attemptGuid"], attemptGuid);
            assert.equal((event.data as Record<string, unknown>)["clientAttemptGeneration"], 4);
            assert.equal(Object.hasOwn(event.data as object, "tmpID"), false);
        }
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
        assert.equal(
            h.sendErrors[0]!.guid,
            "temp-photo-1",
            "keyed by the app's tmpID so the optimistic bubble matches"
        );
        assert.ok(h.sendErrors[0]!.error > 0, "carries a non-zero error code");
        // Must NOT ALSO surface as a normal message (that would read as 'sent').
        const asMessage = h.emitted.filter(e => e.event === "new-message" || e.event === "updated-message");
        assert.equal(asMessage.length, 0, "a failed send is never fanned out as a new/updated message");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an exact outbound failure survives a cache write failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-fail-cache-"));
    const attemptGuid = "11111111-1111-4111-8111-111111111111";
    const wireTmpId = createRcsAttemptCorrelation("temp-cache-failure", attemptGuid, 11).wireTmpId;
    const h = runFixture(
        [
            msgLine({
                messageID: "out-cache-failure",
                senderIsMe: true,
                sender: "me",
                tmpID: wireTmpId,
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC"
            })
        ],
        dir,
        silent,
        cache => {
            cache.upsertMessage = () => {
                throw Object.assign(new Error("injected full cache"), { code: "SQLITE_FULL" });
            };
        }
    );
    try {
        await waitFor(() => h.sendErrors.length === 1);
        assert.deepEqual(h.sendErrors, [
            {
                guid: "temp-cache-failure",
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1,
                attemptGuid,
                clientAttemptGeneration: 11
            }
        ]);
        assert.equal(
            h.emitted.filter(event => event.event === "new-message" || event.event === "updated-message").length,
            0
        );
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: an unscoped legacy status-only failure does not reuse a bare messageID correlation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-failmap-"));
    const lines = [
        // An old sidecar supplies no phoneID, so this correlation cannot safely survive a re-pair.
        msgLine({
            messageID: "out-f2",
            senderIsMe: true,
            sender: "me",
            tmpID: "temp-photo-2",
            status: "sending",
            statusRaw: "OUTGOING_SENDING"
        }),
        // The later status-only failure therefore falls back to the real message id.
        msgLine({
            messageID: "out-f2",
            senderIsMe: true,
            sender: "me",
            status: "failed",
            statusRaw: "OUTGOING_FAILED_TOO_LARGE"
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.sendErrors.length >= 1);
        assert.equal(h.sendErrors[0]!.guid, rcsMessageGuid("out-f2", PROVIDER_EPOCH));
        assert.equal(Object.hasOwn(h.sendErrors[0]!, "attemptGuid"), false);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a cache read failure cannot seed an unscoped status-only fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-failmap-unscoped-"));
    const wireTmpId = createRcsAttemptCorrelation("temp-unscoped", "11111111-1111-4111-8111-111111111111").wireTmpId;
    const h = runFixture(
        [
            msgLine({
                messageID: "out-unscoped",
                senderIsMe: true,
                sender: "me",
                tmpID: wireTmpId,
                status: "sending",
                statusRaw: "OUTGOING_SENDING"
            }),
            msgLine({
                messageID: "out-unscoped",
                senderIsMe: true,
                sender: "me",
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC"
            })
        ],
        dir,
        silent,
        cache => {
            cache.getOutboundAttempt = () => {
                throw new Error("injected cache read failure");
            };
        }
    );
    try {
        await waitFor(() => h.sendErrors.length === 1);
        assert.deepEqual(h.sendErrors, [
            {
                guid: rcsMessageGuid("out-unscoped", PROVIDER_EPOCH),
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1
            }
        ]);
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a status-only failure after restart retains the exact physical attempt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-fail-restart-"));
    const attemptGuid = "11111111-1111-4111-8111-111111111111";
    const wireTmpId = createRcsAttemptCorrelation("temp-restart", attemptGuid, 9).wireTmpId;
    const first = runFixture(
        [
            msgLine({
                messageID: "out-restart",
                senderIsMe: true,
                sender: "me",
                tmpID: wireTmpId,
                phoneID: "phone-A",
                status: "sending",
                statusRaw: "OUTGOING_SENDING"
            })
        ],
        dir
    );
    let second: ReturnType<typeof runFixture> | undefined;
    try {
        await waitFor(() => first.cache.getMessage("out-restart") != null);
        await first.stop();
        first.cache.close();

        second = runFixture(
            [
                msgLine({
                    messageID: "out-restart",
                    senderIsMe: true,
                    sender: "me",
                    phoneID: "phone-A",
                    status: "failed",
                    statusRaw: "OUTGOING_FAILED_GENERIC"
                })
            ],
            dir
        );
        await waitFor(() => second!.sendErrors.length === 1);
        assert.deepEqual(second.sendErrors, [
            {
                guid: "temp-restart",
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1,
                attemptGuid,
                clientAttemptGeneration: 9
            }
        ]);
    } finally {
        await first.stop();
        first.cache.close();
        if (second) {
            await second.stop();
            second.cache.close();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a reused message id cannot carry an old phone's attempt into a new phone", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-phone-epoch-"));
    const attemptA = "11111111-1111-4111-8111-111111111111";
    const attemptB = "22222222-2222-4222-8222-222222222222";
    const lines = [
        msgLine({
            messageID: "out-collision",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-A",
            tmpID: createRcsAttemptCorrelation("temp-A", attemptA).wireTmpId,
            status: "sending",
            statusRaw: "OUTGOING_SENDING"
        }),
        msgLine({
            messageID: "out-collision",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-B",
            tmpID: createRcsAttemptCorrelation("temp-B", attemptB).wireTmpId,
            status: "sending",
            statusRaw: "OUTGOING_SENDING"
        }),
        msgLine({
            messageID: "out-collision",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-B",
            status: "failed",
            statusRaw: "OUTGOING_FAILED_GENERIC"
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.sendErrors.length === 1);
        assert.deepEqual(h.sendErrors, [
            {
                guid: "temp-B",
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1,
                attemptGuid: attemptB
            }
        ]);
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a new-phone status frame without correlation fails closed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-phone-epoch-missing-"));
    const lines = [
        msgLine({
            messageID: "out-collision-missing",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-A",
            tmpID: createRcsAttemptCorrelation("temp-A", "11111111-1111-4111-8111-111111111111").wireTmpId,
            status: "sending",
            statusRaw: "OUTGOING_SENDING"
        }),
        msgLine({
            messageID: "out-collision-missing",
            senderIsMe: true,
            sender: "me",
            phoneID: "phone-B",
            status: "failed",
            statusRaw: "OUTGOING_FAILED_GENERIC"
        })
    ];
    const h = runFixture(lines, dir);
    try {
        await waitFor(() => h.sendErrors.length === 1);
        assert.deepEqual(h.sendErrors, [
            {
                guid: rcsMessageGuid("out-collision-missing", PROVIDER_EPOCH),
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1
            }
        ]);
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener clears in-memory attempt fallback across unpair pause and cache erase", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-attempt-unpair-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const sendErrors: Array<{ guid: string; attemptGuid?: string }> = [];
    const wireTmpId = createRcsAttemptCorrelation(
        "temp-before-unpair",
        "11111111-1111-4111-8111-111111111111"
    ).wireTmpId;
    const firstFrame = msgLine({
        messageID: "reused-after-unpair",
        senderIsMe: true,
        sender: "me",
        phoneID: "same-phone",
        tmpID: wireTmpId,
        status: "sending",
        statusRaw: "OUTGOING_SENDING"
    });
    const failedAfterResume = msgLine({
        messageID: "reused-after-unpair",
        senderIsMe: true,
        sender: "me",
        phoneID: "same-phone",
        status: "failed",
        statusRaw: "OUTGOING_FAILED_GENERIC"
    });
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        if (eventCalls === 1) return { ok: true, body: fixtureStream([firstFrame]) } as unknown as Response;
        if (eventCalls === 3) {
            return { ok: true, body: fixtureStream([failedAfterResume]) } as unknown as Response;
        }
        return { ok: true, body: pendingStream(opts?.signal) } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: () => {},
            webhook: () => {},
            sendError: (guid, _chatGuid, _error, attemptGuid) =>
                sendErrors.push({ guid, ...(attemptGuid ? { attemptGuid } : {}) })
        },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await waitFor(() => eventCalls >= 2 && cache.getOutboundAttempt("reused-after-unpair", "same-phone") != null);
        assert.equal(await listener.pauseIngestion(), true);
        cache.clearForUnpair();
        assert.equal(listener.resumeIngestion(), true);

        await waitFor(() => sendErrors.length === 1);
        assert.deepEqual(sendErrors, [{ guid: rcsMessageGuid("reused-after-unpair", PROVIDER_EPOCH) }]);
    } finally {
        await listener.stop();
        cache.close();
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
        assert.equal((newMsgs[0]!.data as { guid: string }).guid, rcsMessageGuid("good-1", PROVIDER_EPOCH));
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects malformed conversation and ready frames without dropping the stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-conversation-frame-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_INVALID_CONVERSATION_FRAME_CANARY";
    const conversation = (id: string) => ({
        conversationID: id,
        providerEpoch: PROVIDER_EPOCH,
        type: "FUTURE_CONVERSATION_TYPE",
        name: id,
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "hi",
        lastMessageTimestampMs: 1_000,
        unread: false,
        latestMessageID: "500",
        status: "FUTURE_CONVERSATION_STATUS",
        futureField: { compatible: true }
    });
    let eventController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let eventCalls = 0;
    let pageCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventCalls += 1;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        eventController = controller;
                        opts?.signal?.addEventListener("abort", () => {
                            try {
                                controller.error(new Error("aborted"));
                            } catch {
                                // The stream may already be closed while test cleanup aborts it.
                            }
                        });
                    }
                })
            } as unknown as Response;
        }
        pageCalls += 1;
        return {
            ok: true,
            json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => eventController !== null);
        const invalidConversation = { ...conversation("invalid-standalone"), participants: [privateCanary, 7] };
        const invalidReady = {
            kind: "ready",
            conversations: [
                conversation("partial-ready-must-not-commit"),
                { ...conversation("invalid-ready"), unread: "false" }
            ]
        };
        eventController!.enqueue(
            encoder.encode(
                [JSON.stringify({ kind: "conversation", ...invalidConversation }), JSON.stringify(invalidReady)].join(
                    "\n"
                ) + "\n"
            )
        );

        await waitFor(
            () => capture.entries.filter(entry => entry.message.includes("classification=invalid-")).length === 2
        );
        assert.equal(cache.getConversation("invalid-standalone"), undefined);
        assert.equal(cache.getConversation("partial-ready-must-not-commit"), undefined);
        assert.equal(cache.getConversation("invalid-ready"), undefined);
        assert.equal(pageCalls, 0, "an invalid ready frame cannot start backfill");
        assert.equal(eventCalls, 1, "invalid frames leave the current stream open");

        eventController!.enqueue(
            encoder.encode(
                [
                    JSON.stringify({ kind: "conversation", ...conversation("valid-standalone") }),
                    JSON.stringify({ kind: "ready", conversations: [conversation("valid-ready")] })
                ].join("\n") + "\n"
            )
        );

        await waitFor(
            () =>
                cache.getConversation("valid-standalone") !== undefined &&
                cache.getCursor("valid-ready")?.backfilledComplete === true
        );
        assert.equal(cache.getConversation("valid-standalone")?.type, "FUTURE_CONVERSATION_TYPE");
        assert.equal(cache.getConversation("valid-ready")?.name, "valid-ready");
        assert.equal(pageCalls, 1, "only the admitted ready conversation starts backfill");
        assert.equal(eventCalls, 1, "later valid frames were processed on the same stream");
        assert.deepEqual(
            capture.entries
                .filter(entry => entry.message.includes("classification=invalid-"))
                .map(entry => entry.message),
            [
                "rcs-listener: stream frame skipped; classification=invalid-conversation",
                "rcs-listener: stream frame skipped; classification=invalid-ready"
            ]
        );
        assert.doesNotMatch(JSON.stringify(capture.entries), new RegExp(privateCanary));
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener logging omits private cache, reaction, and synthetic-conversation details", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-cache-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const conv = (suffix: string) => ({
        conversationID: `${RCS_PRIVATE_LOG_CANARIES[2]}-${suffix}`,
        type: RCS_PRIVATE_LOG_CANARIES[12],
        name: RCS_PRIVATE_LOG_CANARIES[4],
        participants: [RCS_PRIVATE_LOG_CANARIES[3]],
        isGroup: false,
        lastMessageSnippet: RCS_PRIVATE_LOG_CANARIES[4],
        lastMessageTimestampMs: 1,
        unread: false
    });
    for (const suffix of ["cache", "attachment", "reaction-read", "reaction-write"]) {
        cache.upsertConversation(conv(suffix));
    }

    const realUpsertMessage = cache.upsertMessage.bind(cache);
    cache.upsertMessage = message => {
        if (message.messageID.endsWith("-cache")) throw rcsPrivateError("cache upsert private failure", "EACCES");
        return realUpsertMessage(message);
    };
    const realGetReactions = cache.getReactions.bind(cache);
    cache.getReactions = messageId => {
        if (messageId.endsWith("-reaction-read")) throw rcsPrivateError("reaction read private failure", "EIO");
        return realGetReactions(messageId);
    };
    const realReplaceReactions = cache.replaceReactions.bind(cache);
    cache.replaceReactions = (messageId, reactions) => {
        if (typeof messageId === "string" && messageId.endsWith("-reaction-write")) {
            throw rcsPrivateError("reaction write private failure");
        }
        realReplaceReactions(messageId, reactions);
    };
    const realUpsertConversation = cache.upsertConversation.bind(cache);
    cache.upsertConversation = conversation => {
        if (conversation.conversationID.endsWith("-synthetic")) {
            throw rcsPrivateError("synthetic conversation private failure", "EIO");
        }
        realUpsertConversation(conversation);
    };

    const privateMessage = (suffix: string, extra: Record<string, unknown> = {}) =>
        msgLine({
            messageID: `${RCS_PRIVATE_LOG_CANARIES[1]}-${suffix}`,
            conversationID: `${RCS_PRIVATE_LOG_CANARIES[2]}-${suffix}`,
            sender: RCS_PRIVATE_LOG_CANARIES[3],
            text: RCS_PRIVATE_LOG_CANARIES[4],
            type: "RCS",
            ...extra
        });
    const lines = [
        privateMessage("cache"),
        privateMessage("attachment", {
            attachments: [
                {
                    mediaID: RCS_PRIVATE_LOG_CANARIES[6],
                    mimeType: "application/octet-stream",
                    fileName: RCS_PRIVATE_LOG_CANARIES[9],
                    decryptionKey: RCS_PRIVATE_LOG_CANARIES[14]
                }
            ]
        }),
        privateMessage("reaction-read"),
        privateMessage("reaction-write", {
            reactions: [{ emoji: RCS_PRIVATE_LOG_CANARIES[5], sender: RCS_PRIVATE_LOG_CANARIES[3] }]
        }),
        privateMessage("synthetic")
    ];
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body: eventCalls === 1 ? fixtureStream(lines) : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {}
        },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("synthetic conversation persist")));
        assert.ok(
            emitted.some(entry => entry.data.text === RCS_PRIVATE_LOG_CANARIES[4]),
            "synthetic persistence failures do not change the fanned-out product DTO"
        );
        assert.ok(
            emitted.some(entry => entry.data.associatedMessageGuid != null),
            "the reaction is still fanned out before its snapshot write fails"
        );
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            { level: "error", message: "rcs-listener: cache message upsert failed; code=EACCES errno=5" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=1; reactionCount=0"
            },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=0"
            },
            { level: "error", message: "rcs-listener: reaction snapshot read failed; code=EIO errno=5" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=1"
            },
            {
                level: "info",
                message: "rcs-listener: reaction snapshot changed; addedCount=1; removedCount=0"
            },
            { level: "error", message: "rcs-listener: reaction snapshot write failed; errno=5" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=0"
            },
            {
                level: "error",
                message: "rcs-listener: synthetic conversation persist failed; code=EIO errno=5"
            }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener stores and fans out live messages without writing the ingest journal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-listener-no-journal-"));
    const capture = makeRcsLogCapture();
    const h = runFixture(
        [msgLine({ messageID: "j1", text: "first" }), msgLine({ messageID: "j1", text: "edited" })],
        dir,
        capture.logger
    );
    try {
        await waitFor(() => h.emitted.length >= 2);
        assert.deepEqual(
            h.emitted.map(entry => entry.event),
            ["new-message", "updated-message"]
        );
        assert.equal(h.cache.getMessage("j1")?.text, "edited");
        assert.deepEqual(
            capture.entries.filter(entry => entry.level === "warn" || entry.level === "error"),
            []
        );

        await h.stop();
        h.cache.close();
        const raw = new Database(path.join(dir, "rcs.db"), { readonly: true });
        try {
            assert.equal(raw.prepare("SELECT COUNT(*) FROM rcs_ingest_log").pluck().get(), 0);
            assert.equal(raw.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").pluck().get(), "0");
        } finally {
            raw.close();
        }
    } finally {
        await h.stop();
        h.cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener recovered-fanout failures omit message identifiers and preserve later fanout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-recovered-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const message = JSON.parse(
        msgLine({
            messageID: RCS_PRIVATE_LOG_CANARIES[1],
            conversationID: RCS_PRIVATE_LOG_CANARIES[2],
            sender: RCS_PRIVATE_LOG_CANARIES[3],
            text: RCS_PRIVATE_LOG_CANARIES[4],
            type: RCS_PRIVATE_LOG_CANARIES[12]
        })
    );
    const realGetConversation = cache.getConversation.bind(cache);
    cache.getConversation = () => {
        throw rcsPrivateError("recovered fanout private failure");
    };
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {}
        },
        logger: capture.logger
    });

    try {
        listener.fanoutRecovered(message, true);
        assert.equal(emitted.length, 0, "the failed mapping does not emit a partial DTO");

        cache.getConversation = realGetConversation;
        cache.upsertConversation({
            conversationID: RCS_PRIVATE_LOG_CANARIES[2],
            type: RCS_PRIVATE_LOG_CANARIES[12],
            name: RCS_PRIVATE_LOG_CANARIES[4],
            participants: [RCS_PRIVATE_LOG_CANARIES[3]],
            isGroup: false,
            lastMessageSnippet: RCS_PRIVATE_LOG_CANARIES[4],
            lastMessageTimestampMs: 1,
            unread: false
        });
        listener.fanoutRecovered(message, true);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]!.event, "new-message");
        assert.equal(emitted[0]!.data.text, RCS_PRIVATE_LOG_CANARIES[4], "the successful DTO is unchanged");
        assertReviewedRcsLogs(capture, [{ level: "debug", message: "rcs-listener: recovered fanout failed; errno=5" }]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener recovered outbound frames preserve exact ownership and route terminal failures", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-recovered-attempt-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sendErrors: Array<{
        guid: string;
        chatGuid: string;
        error: number;
        attemptGuid?: string;
        clientAttemptGeneration?: number;
    }> = [];
    const attemptGuid = "11111111-1111-4111-8111-111111111111";
    const correlation = createRcsAttemptCorrelation("temp-recovered", attemptGuid, 7);
    const sent = JSON.parse(
        msgLine({
            messageID: "out-recovered",
            conversationID: "conv-recovered",
            sender: "me",
            senderIsMe: true,
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            tmpID: correlation.wireTmpId
        })
    );
    cache.upsertConversation({
        conversationID: "conv-recovered",
        type: "RCS",
        name: "Recovered",
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "hello",
        lastMessageTimestampMs: 2000,
        unread: false
    });
    cache.upsertMessageFromSweep(sent);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {},
            sendError: (guid, chatGuid, error, recoveredAttemptGuid, clientAttemptGeneration) => {
                sendErrors.push({
                    guid,
                    chatGuid,
                    error,
                    ...(recoveredAttemptGuid ? { attemptGuid: recoveredAttemptGuid } : {}),
                    ...(clientAttemptGeneration !== undefined ? { clientAttemptGeneration } : {})
                });
            }
        },
        logger: silent
    });

    try {
        listener.fanoutRecovered(sent, true);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]!.event, "new-message");
        assert.equal(emitted[0]!.data.tempGuid, "temp-recovered");
        assert.equal(emitted[0]!.data.attemptGuid, attemptGuid);
        assert.equal(emitted[0]!.data.clientAttemptGeneration, 7);
        assert.equal(Object.hasOwn(emitted[0]!.data, "tmpID"), false);

        const failed = { ...sent, status: "failed", statusRaw: "OUTGOING_FAILED_GENERIC" };
        cache.upsertMessageFromSweep(failed);
        listener.fanoutRecovered(failed, false);
        assert.deepEqual(sendErrors, [
            {
                guid: "temp-recovered",
                chatGuid: rcsChatGuid("conv-recovered", PROVIDER_EPOCH),
                error: 1,
                attemptGuid,
                clientAttemptGeneration: 7
            }
        ]);
        assert.equal(emitted.length, 1, "a recovered failure is not also fanned out as an ordinary message");
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener recovered outbound frames that carry a short tmp id fan out its exact attempt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-recovered-short-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sendErrors: Array<{
        guid: string;
        chatGuid: string;
        error: number;
        attemptGuid?: string;
        clientAttemptGeneration?: number;
    }> = [];
    const attemptGuid = "12121212-1212-4212-8212-121212121212";
    const correlation = createRcsAttemptCorrelation("temp-recovered-short", attemptGuid, 8);
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    const tmpId = cache.mintOutboundTmpId(
        { providerEpoch: PROVIDER_EPOCH, conversationId: "conv-recovered", correlation: correlation.wireTmpId },
        () => "tmp_000000000081"
    );
    assert.equal(tmpId, "tmp_000000000081");
    // No phone id came with the swept frame, so the store keeps no attempt and the fan-out has to
    // look the short id up itself.
    const sent = JSON.parse(
        msgLine({
            messageID: "out-recovered-short",
            conversationID: "conv-recovered",
            sender: "me",
            senderIsMe: true,
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            tmpID: tmpId
        })
    );
    cache.upsertMessageFromSweep(sent);
    assert.equal(cache.getOutboundAttempt("out-recovered-short", "test-phone"), undefined);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {},
            sendError: (guid, chatGuid, error, recoveredAttemptGuid, clientAttemptGeneration) => {
                sendErrors.push({
                    guid,
                    chatGuid,
                    error,
                    ...(recoveredAttemptGuid ? { attemptGuid: recoveredAttemptGuid } : {}),
                    ...(clientAttemptGeneration !== undefined ? { clientAttemptGeneration } : {})
                });
            }
        },
        logger: silent
    });

    try {
        listener.fanoutRecovered(sent, true);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]!.data.tempGuid, "temp-recovered-short");
        assert.equal(emitted[0]!.data.attemptGuid, attemptGuid);
        assert.equal(emitted[0]!.data.clientAttemptGeneration, 8);

        const failed = { ...sent, status: "failed", statusRaw: "OUTGOING_FAILED_GENERIC" };
        cache.upsertMessageFromSweep(failed);
        listener.fanoutRecovered(failed, false);
        assert.deepEqual(sendErrors, [
            {
                guid: "temp-recovered-short",
                chatGuid: rcsChatGuid("conv-recovered", PROVIDER_EPOCH),
                error: 1,
                attemptGuid,
                clientAttemptGeneration: 8
            }
        ]);
    } finally {
        await listener.stop();
        cache.close();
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
        return {
            ok: true,
            json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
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
        assert.deepEqual(
            msgEvents.map(e => e.event),
            ["new-message", "updated-message"],
            "first sight new, re-delivery update"
        );
        const first = msgEvents[0]?.data as { guid: string; chatGuid: string };
        assert.equal(first.guid, rcsMessageGuid("m1", PROVIDER_EPOCH));
        assert.equal(first.chatGuid, rcsChatGuid("conv1", PROVIDER_EPOCH), "top-level chatGuid so the app can route");
        assert.ok(
            webhookCalls.includes("new-message") && webhookCalls.includes("updated-message"),
            "webhook sink got both"
        );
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

test("RcsListener bounds backfill response bodies before JSON parsing and retries safely", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-backfill-body-bound-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_RCS_BACKFILL_BODY_CANARY_3a91";
    const pageMaxBytes = 8 * 1024;
    const conversation = {
        conversationID: "bounded-page-conv",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Bounded page",
        participants: ["+1555"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    };
    const readyBytes = encoder.encode(JSON.stringify({ kind: "ready", conversations: [conversation] }) + "\n");
    const validMessage = JSON.parse(
        msgLine({
            messageID: "bounded-page-message",
            conversationID: conversation.conversationID,
            text: "bounded response accepted",
            isOld: true
        })
    );
    const paddingMarker = "BACKFILL_PADDING_MARKER";
    const exactTemplate =
        "\uFEFF" + JSON.stringify({ messages: [validMessage], providerEpoch: PROVIDER_EPOCH, padding: paddingMarker });
    const paddingBytes = pageMaxBytes - encoder.encode(exactTemplate).length + paddingMarker.length;
    assert.ok(paddingBytes >= 0, "the exact-limit fixture has room for additive padding");
    const exactPageText = exactTemplate.replace(paddingMarker, "x".repeat(paddingBytes));
    assert.equal(encoder.encode(exactPageText).length, pageMaxBytes);

    const streamedOversizeBytes = encoder.encode(
        privateCanary + "x".repeat(pageMaxBytes + 1 - encoder.encode(privateCanary).length)
    );
    assert.equal(streamedOversizeBytes.length, pageMaxBytes + 1);

    let eventController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let pageCalls = 0;
    let declaredReads = 0;
    let declaredCancels = 0;
    let nonSuccessCancels = 0;
    let streamedCancels = 0;
    let unboundedJsonCalls = 0;
    const emitted: string[] = [];
    const prefetched: string[] = [];
    const warningCount = (): number =>
        capture.entries.filter(entry => entry.message.startsWith("rcs-listener: conversation backfill failed")).length;
    const pushReady = (): void => {
        if (!eventController) throw new Error("event stream was not opened");
        eventController.enqueue(readyBytes);
    };

    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        eventController = controller;
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }

        pageCalls += 1;
        if (pageCalls === 1) {
            const body = {
                getReader() {
                    declaredReads += 1;
                    throw new Error("declared oversized body must not be read");
                },
                cancel() {
                    declaredCancels += 1;
                    return Promise.resolve();
                }
            } as unknown as ReadableStream<Uint8Array>;
            return {
                ok: true,
                status: 200,
                headers: new Headers({ "content-length": String(pageMaxBytes + 1) }),
                body,
                json: async () => {
                    unboundedJsonCalls += 1;
                    return { messages: [] };
                }
            } as unknown as Response;
        }
        if (pageCalls === 2) {
            const body = {
                cancel() {
                    nonSuccessCancels += 1;
                    return Promise.resolve();
                }
            } as unknown as ReadableStream<Uint8Array>;
            return {
                ok: false,
                status: 503,
                headers: new Headers(),
                body,
                json: async () => {
                    unboundedJsonCalls += 1;
                    return { privateCanary };
                }
            } as unknown as Response;
        }
        if (pageCalls === 3) {
            return {
                ok: true,
                status: 200,
                headers: new Headers({ "content-length": "1" }),
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(streamedOversizeBytes);
                    },
                    cancel() {
                        streamedCancels += 1;
                    }
                }),
                json: async () => {
                    unboundedJsonCalls += 1;
                    return { messages: [] };
                }
            } as unknown as Response;
        }
        return new Response(exactPageText, {
            status: 200,
            headers: { "content-length": String(pageMaxBytes) }
        });
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: event => emitted.push(event),
            webhook: () => {}
        },
        prefetchMedia: (messageID, mediaID) => prefetched.push(`${messageID}:${mediaID}`),
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000,
        backfillPageMaxBytes: pageMaxBytes
    });

    try {
        listener.start();
        await waitFor(() => eventController !== null);

        pushReady();
        await waitFor(() => warningCount() === 1 && declaredCancels === 1);
        assert.equal(declaredReads, 0, "a declared oversized body is canceled before reader creation");
        assert.equal(cache.countMessages(conversation.conversationID), 0);
        assert.notEqual(cache.getCursor(conversation.conversationID)?.backfilledComplete, true);

        pushReady();
        await waitFor(() => warningCount() === 2 && nonSuccessCancels === 1);
        assert.equal(cache.countMessages(conversation.conversationID), 0);
        assert.notEqual(cache.getCursor(conversation.conversationID)?.backfilledComplete, true);

        pushReady();
        await waitFor(() => warningCount() === 3 && streamedCancels === 1);
        assert.equal(cache.countMessages(conversation.conversationID), 0);
        assert.notEqual(cache.getCursor(conversation.conversationID)?.backfilledComplete, true);
        assert.deepEqual(emitted, []);
        assert.deepEqual(prefetched, []);
        assert.equal(unboundedJsonCalls, 0, "standard responses never call the unbounded json() path");

        pushReady();
        await waitFor(() => cache.getCursor(conversation.conversationID)?.backfilledComplete === true, 3_000);
        assert.equal(cache.getMessage("bounded-page-message")?.text, "bounded response accepted");
        assert.equal(pageCalls, 4, "each failed page remained retryable until the exact-limit page succeeded");
        assert.equal(unboundedJsonCalls, 0);
        assertReviewedRcsLogs(
            capture,
            [
                { level: "debug", message: "rcs-listener: stream opened; event=events" },
                ...Array.from({ length: 3 }, () => ({
                    level: "warn" as const,
                    message: "rcs-listener: conversation backfill failed; timeoutMs=35000; details=omitted"
                }))
            ],
            [privateCanary]
        );
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects malformed backfill page envelopes without completing or mutating the cursor", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-page-envelope-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_RCS_PAGE_CANARY_70be";
    const conversation = {
        conversationID: "page-conv",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Page",
        participants: ["+1555"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    };
    const validMessage = JSON.parse(
        msgLine({ messageID: "valid-page-message", conversationID: "page-conv", isOld: true })
    );

    let rootAccessorReads = 0;
    const rootAccessor: Record<string, unknown> = {};
    Object.defineProperty(rootAccessor, "messages", {
        enumerable: true,
        get: () => {
            rootAccessorReads++;
            throw new Error(privateCanary);
        }
    });
    let arrayAccessorReads = 0;
    const arrayAccessor: unknown[] = [];
    Object.defineProperty(arrayAccessor, "0", {
        enumerable: true,
        get: () => {
            arrayAccessorReads++;
            throw new Error(privateCanary);
        }
    });
    let cursorAccessorReads = 0;
    const cursorAccessor: Record<string, unknown> = { messages: [] };
    Object.defineProperty(cursorAccessor, "cursor", {
        enumerable: true,
        get: () => {
            cursorAccessorReads++;
            throw new Error(privateCanary);
        }
    });
    const invalidPages: unknown[] = [
        null,
        [],
        {},
        Object.create({ messages: [] }),
        new Proxy({ messages: [] }, {}),
        rootAccessor,
        { messages: null },
        { messages: {} },
        { messages: new Proxy([], {}) },
        { messages: new Array(1) },
        { messages: arrayAccessor },
        { messages: [], cursor: null },
        { messages: [], cursor: "" },
        { messages: [validMessage], cursor: 7 },
        { messages: [validMessage], cursor: { privateCanary } },
        cursorAccessor
    ];

    let additiveReads = 0;
    const validPage: Record<string, unknown> = {
        messages: [validMessage],
        providerEpoch: PROVIDER_EPOCH,
        cursor: "opaque?+/="
    };
    Object.defineProperty(validPage, "unrelated", {
        enumerable: true,
        get: () => {
            additiveReads++;
            throw new Error(privateCanary);
        }
    });

    const releaseValidPage = deferred();
    const releaseFinalPage = deferred();
    const pageUrls: string[] = [];
    let eventsCalls = 0;
    let pageCalls = 0;
    const invalidConversations = invalidPages.map((_, index) => ({
        ...conversation,
        conversationID: `page-conv-invalid-${index}`
    }));
    const ready = JSON.stringify({
        kind: "ready",
        conversations: [...invalidConversations, conversation]
    });
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventsCalls += 1;
            return {
                ok: true,
                body: eventsCalls === 1 ? fixtureStream([ready]) : pendingStream(opts?.signal)
            } as unknown as Response;
        }
        pageCalls += 1;
        pageUrls.push(String(url));
        if (pageCalls <= invalidPages.length) {
            return { ok: true, json: async () => invalidPages[pageCalls - 1] } as unknown as Response;
        }
        if (pageCalls === invalidPages.length + 1) {
            await releaseValidPage.promise;
            return { ok: true, json: async () => validPage } as unknown as Response;
        }
        await releaseFinalPage.promise;
        return {
            ok: true,
            json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => pageCalls >= invalidPages.length + 1, 3_000);
        assert.equal(pageCalls, invalidPages.length + 1);
        assert.equal(cache.countMessages("page-conv"), 0, "malformed envelopes cannot publish page members");
        assert.notEqual(cache.getCursor("page-conv")?.backfilledComplete, true, "history remains retryable");
        assert.equal(rootAccessorReads, 0);
        assert.equal(arrayAccessorReads, 0);
        assert.equal(cursorAccessorReads, 0);
        const malformedWarnings = capture.entries.filter(entry =>
            entry.message.startsWith("rcs-listener: conversation backfill failed")
        );
        assert.equal(malformedWarnings.length, invalidPages.length);
        assert.ok(
            malformedWarnings.every(
                entry =>
                    entry.message === "rcs-listener: conversation backfill failed; timeoutMs=35000; details=omitted"
            ),
            "every malformed envelope has one fixed value-free diagnostic"
        );

        releaseValidPage.resolve();
        await waitFor(() => pageCalls >= invalidPages.length + 2, 3_000);
        assert.equal(pageCalls, invalidPages.length + 2, "the accepted cursor requested one following page");
        assert.equal(cache.getMessage("valid-page-message")?.text, "hello", "a later valid page is retried normally");
        assert.equal(additiveReads, 0, "unrelated page fields are ignored without evaluation");
        assert.equal(
            new URL(pageUrls.at(-1)!).searchParams.get("cursor"),
            "opaque?+/=",
            "a valid opaque cursor reaches the next request unchanged"
        );
        assert.notEqual(cache.getCursor("page-conv")?.backfilledComplete, true);

        releaseFinalPage.resolve();
        await waitFor(() => cache.getCursor("page-conv")?.backfilledComplete === true);
        assert.equal(
            cache.getCursor("page-conv")?.backfilledComplete,
            true,
            "a valid empty page still completes history"
        );
        assert.equal(
            JSON.stringify(capture.entries).includes(privateCanary),
            false,
            "malformed data is never reflected"
        );
    } finally {
        releaseValidPage.resolve();
        releaseFinalPage.resolve();
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener rejects malformed backfill reactions before persistence and retries a valid page", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-backfill-reactions-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const privateCanary = "PRIVATE_BACKFILL_REACTION_CANARY";
    const conversation = {
        conversationID: "reaction-conv",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Reaction",
        participants: ["+1555"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    };
    const attachment = {
        mediaID: "backfill-media",
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
        decryptionKey: "a2V5"
    };
    const malformedMessage = JSON.parse(
        msgLine({ messageID: "backfill-message", conversationID: "reaction-conv", attachments: [attachment] })
    ) as Record<string, unknown>;
    let accessorReads = 0;
    const malformedReaction = { emoji: "🔥" } as Record<string, unknown>;
    Object.defineProperty(malformedReaction, "sender", {
        enumerable: true,
        get: () => {
            accessorReads += 1;
            throw new Error(privateCanary);
        }
    });
    malformedMessage.reactions = [{ emoji: "👍", sender: "+15550001" }, malformedReaction];
    const validMessage = JSON.parse(
        msgLine({
            messageID: "backfill-message",
            conversationID: "reaction-conv",
            attachments: [attachment],
            reactions: [{ emoji: "👍", sender: "+15550001" }]
        })
    );
    const ready = JSON.stringify({ kind: "ready", conversations: [conversation] });
    const releaseRetry = deferred();
    let eventCalls = 0;
    let pageCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventCalls += 1;
            if (eventCalls === 1) return { ok: true, body: fixtureStream([ready]) } as unknown as Response;
            await releaseRetry.promise;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(ready + "\n"));
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }
        pageCalls += 1;
        return {
            ok: true,
            json: async () => ({
                messages: [pageCalls === 1 ? malformedMessage : validMessage],
                providerEpoch: PROVIDER_EPOCH
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10
    });

    try {
        listener.start();
        await waitFor(() =>
            capture.entries.some(entry => entry.message.startsWith("rcs-listener: conversation backfill failed"))
        );
        assert.equal(pageCalls, 1);
        assert.equal(cache.getMessage("backfill-message"), undefined);
        assert.equal(cache.getAttachment("backfill-message", "backfill-media"), undefined);
        assert.deepEqual(cache.getReactions("backfill-message"), []);
        assert.notEqual(cache.getCursor("reaction-conv")?.backfilledComplete, true);
        assert.equal(accessorReads, 0, "the invalid accessor was classified without evaluation");
        assert.equal(JSON.stringify(capture.entries).includes(privateCanary), false);

        releaseRetry.resolve();
        await waitFor(() => cache.getCursor("reaction-conv")?.backfilledComplete === true, 3_000);
        assert.equal(cache.getMessage("backfill-message")?.text, "hello");
        assert.deepEqual(cache.getReactions("backfill-message"), [{ emoji: "👍", sender: "+15550001" }]);
        assert.equal(cache.getAttachment("backfill-message", "backfill-media")?.messageId, "backfill-message");
        assert.equal(pageCalls, 2);
    } finally {
        releaseRetry.resolve();
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener leaves a failed backfill page retryable before cursor or completion", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-backfill-write-retry-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const failedId = `${RCS_PRIVATE_LOG_CANARIES[1]}-backfill-failed`;
    const storedId = `${RCS_PRIVATE_LOG_CANARIES[1]}-backfill-stored`;
    const realUpsertMessage = cache.upsertMessage.bind(cache);
    let rejectFailedMessage = true;
    cache.upsertMessage = message => {
        if (rejectFailedMessage && message.messageID === failedId) {
            throw rcsPrivateError("backfill upsert private failure");
        }
        return realUpsertMessage(message);
    };
    const conversation = {
        conversationID: RCS_PRIVATE_LOG_CANARIES[2],
        providerEpoch: PROVIDER_EPOCH,
        type: RCS_PRIVATE_LOG_CANARIES[12],
        name: RCS_PRIVATE_LOG_CANARIES[4],
        participants: [RCS_PRIVATE_LOG_CANARIES[3]],
        isGroup: false,
        lastMessageSnippet: RCS_PRIVATE_LOG_CANARIES[4],
        lastMessageTimestampMs: 1,
        unread: false
    };
    const backfillMessage = (messageID: string) =>
        JSON.parse(
            msgLine({
                messageID,
                conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                sender: RCS_PRIVATE_LOG_CANARIES[3],
                text: RCS_PRIVATE_LOG_CANARIES[4],
                type: "RCS",
                isOld: true
            })
        );
    let eventCalls = 0;
    let pageCalls = 0;
    const pageUrls: string[] = [];
    const releaseRetry = deferred();
    const readyLine = JSON.stringify({ kind: "ready", conversations: [conversation] });
    cache.setCursor(RCS_PRIVATE_LOG_CANARIES[2], RCS_PRIVATE_LOG_CANARIES[7], false);
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventCalls += 1;
            if (eventCalls === 1) {
                return { ok: true, body: fixtureStream([readyLine]) } as unknown as Response;
            }
            await releaseRetry.promise;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(`${readyLine}\n`));
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }
        pageCalls += 1;
        pageUrls.push(String(url));
        return {
            ok: true,
            json: async () => ({
                messages: [backfillMessage(failedId), backfillMessage(storedId)],
                providerEpoch: PROVIDER_EPOCH
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10
    });

    try {
        listener.start();
        await waitFor(() =>
            capture.entries.some(entry => entry.message.startsWith("rcs-listener: conversation backfill failed"))
        );
        assert.equal(pageCalls, 1, "one bounded backfill page was requested");
        assert.equal(cache.getMessage(failedId), undefined);
        assert.equal(cache.getMessage(storedId), undefined, "later page rows stop after the failed write");
        assert.equal(cache.getCursor(RCS_PRIVATE_LOG_CANARIES[2])?.cursor, RCS_PRIVATE_LOG_CANARIES[7]);
        assert.notEqual(cache.getCursor(RCS_PRIVATE_LOG_CANARIES[2])?.backfilledComplete, true);

        rejectFailedMessage = false;
        releaseRetry.resolve();
        await waitFor(() => cache.getCursor(RCS_PRIVATE_LOG_CANARIES[2])?.backfilledComplete === true, 3_000);
        assert.equal(pageCalls, 2, "the same page is fetched again without an advanced cursor");
        assert.deepEqual(
            pageUrls.map(url => new URL(url).searchParams.get("cursor")),
            [RCS_PRIVATE_LOG_CANARIES[7], RCS_PRIVATE_LOG_CANARIES[7]]
        );
        assert.equal(cache.getMessage(failedId)?.text, RCS_PRIVATE_LOG_CANARIES[4]);
        assert.equal(cache.getMessage(storedId)?.text, RCS_PRIVATE_LOG_CANARIES[4]);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            { level: "debug", message: "rcs-listener: backfill message upsert failed; errno=5" },
            {
                level: "warn",
                message: "rcs-listener: conversation backfill failed; timeoutMs=35000; errno=5"
            },
            { level: "debug", message: "rcs-listener: stream opened; event=events" }
        ]);
    } finally {
        releaseRetry.resolve();
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener conversation backfill failures omit conversation, cursor, URL, and error prose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-backfill-fail-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const conversation = {
        conversationID: RCS_PRIVATE_LOG_CANARIES[2],
        providerEpoch: PROVIDER_EPOCH,
        type: RCS_PRIVATE_LOG_CANARIES[12],
        name: RCS_PRIVATE_LOG_CANARIES[4],
        participants: [RCS_PRIVATE_LOG_CANARIES[3]],
        isGroup: false,
        lastMessageSnippet: RCS_PRIVATE_LOG_CANARIES[4],
        lastMessageTimestampMs: 1,
        unread: false
    };
    let eventCalls = 0;
    let pageCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventCalls += 1;
            return {
                ok: true,
                body:
                    eventCalls === 1
                        ? fixtureStream([JSON.stringify({ kind: "ready", conversations: [conversation] })])
                        : pendingStream(opts?.signal)
            } as unknown as Response;
        }
        pageCalls += 1;
        throw rcsPrivateError("conversation backfill private failure", "EIO");
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000,
        backfillPageTimeoutMs: 50
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("conversation backfill failed")));
        assert.equal(pageCalls, 1, "the per-conversation page path was reached");
        assert.notEqual(cache.getCursor(RCS_PRIVATE_LOG_CANARIES[2])?.backfilledComplete, true);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "warn",
                message: "rcs-listener: conversation backfill failed; timeoutMs=50; code=EIO errno=5"
            }
        ]);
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
        providerEpoch: PROVIDER_EPOCH,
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
            return {
                ok: true,
                body: eventsCalls === 1 ? fixtureStream(ready) : pendingStream(opts?.signal)
            } as unknown as Response;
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
        return {
            ok: true,
            json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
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
        assert.notEqual(
            cache.getCursor("hang1")?.backfilledComplete,
            true,
            "a timed-out conversation must stay retryable"
        );
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener drains a ready snapshot queued behind an active backfill", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-ready-queue-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const firstPageStarted = deferred();
    const releaseFirstPage = deferred();
    const conv = (conversationID: string) => ({
        conversationID,
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: conversationID,
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    });
    const firstConversation = "queued-a";
    const secondConversation = "queued-b";
    const readyFrames = [
        JSON.stringify({ kind: "ready", conversations: [conv(firstConversation)] }),
        JSON.stringify({ kind: "ready", conversations: [conv(firstConversation), conv(secondConversation)] })
    ];
    const pageCalls: string[] = [];
    let activePages = 0;
    let maximumActivePages = 0;
    let eventsCalls = 0;

    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const requestUrl = String(url);
        if (requestUrl.includes("/events")) {
            eventsCalls += 1;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(encoder.encode(readyFrames.join("\n") + "\n"));
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }

        const conversationID = decodeURIComponent(new URL(requestUrl).pathname.split("/").at(-2)!);
        pageCalls.push(conversationID);
        activePages += 1;
        maximumActivePages = Math.max(maximumActivePages, activePages);
        try {
            if (conversationID === firstConversation) {
                firstPageStarted.resolve();
                await releaseFirstPage.promise;
            }
            return {
                ok: true,
                json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
            } as unknown as Response;
        } finally {
            activePages -= 1;
        }
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await firstPageStarted.promise;
        await waitFor(() => cache.getConversation(secondConversation) !== undefined);

        assert.deepEqual(pageCalls, [firstConversation], "the second ready frame queues without overlapping A");
        assert.equal(activePages, 1);
        assert.equal(eventsCalls, 1, "both ready snapshots were admitted on the same live stream");

        releaseFirstPage.resolve();
        await waitFor(() => cache.getCursor(secondConversation)?.backfilledComplete === true);

        assert.deepEqual(pageCalls, [firstConversation, secondConversation], "duplicate A is coalesced before B");
        assert.equal(maximumActivePages, 1, "one serialized worker owns every page request");
        assert.equal(cache.getCursor(firstConversation)?.backfilledComplete, true);
        assert.equal(cache.getCursor(secondConversation)?.backfilledComplete, true);
        assert.equal(eventsCalls, 1, "queued work drains without reconnecting the event stream");
    } finally {
        releaseFirstPage.resolve();
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener preserves an empty backfill page cursor for a later ready", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-empty-page-cursor-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const conversationID = "empty-page-cursor";
    const ready = JSON.stringify({
        kind: "ready",
        conversations: [
            {
                conversationID,
                providerEpoch: PROVIDER_EPOCH,
                type: "RCS",
                name: "Empty page cursor",
                participants: ["+15551234567"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 1,
                unread: false
            }
        ]
    });
    let eventController!: ReadableStreamDefaultController<Uint8Array>;
    let eventsCalls = 0;
    const pageUrls: URL[] = [];
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const requestUrl = String(url);
        if (requestUrl.includes("/events")) {
            eventsCalls += 1;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        eventController = controller;
                        controller.enqueue(encoder.encode(`${ready}\n`));
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }

        pageUrls.push(new URL(requestUrl));
        return {
            ok: true,
            json: async () =>
                pageUrls.length === 1
                    ? { messages: [], cursor: "next-empty-page", providerEpoch: PROVIDER_EPOCH }
                    : { messages: [], providerEpoch: PROVIDER_EPOCH }
        } as unknown as Response;
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await waitFor(() => cache.getCursor(conversationID)?.cursor === "next-empty-page");
        assert.deepEqual(cache.getCursor(conversationID), {
            cursor: "next-empty-page",
            backfilledComplete: false
        });
        assert.equal(pageUrls.length, 1, "the listener stops the zero-progress attempt instead of looping");

        eventController.enqueue(encoder.encode(`${ready}\n`));
        await waitFor(() => cache.getCursor(conversationID)?.backfilledComplete === true);

        assert.equal(pageUrls.length, 2);
        assert.equal(pageUrls[0]!.searchParams.get("cursor"), null);
        assert.equal(pageUrls[1]!.searchParams.get("cursor"), "next-empty-page");
        assert.deepEqual(cache.getCursor(conversationID), { cursor: null, backfilledComplete: true });
        assert.equal(eventsCalls, 1, "continuation uses the existing live stream");
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener retries one coalesced active duplicate after backfill failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-active-retry-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const firstPageStarted = deferred();
    const releaseFailedPage = deferred();
    const conversationID = "active-retry";
    const conversation = {
        conversationID,
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "Active retry",
        participants: ["+15551234567"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    };
    const ready = JSON.stringify({ kind: "ready", conversations: [conversation] });
    const realUpsertConversations = cache.upsertConversations.bind(cache);
    let admittedReadySnapshots = 0;
    cache.upsertConversations = conversations => {
        admittedReadySnapshots += 1;
        realUpsertConversations(conversations);
    };

    let eventController!: ReadableStreamDefaultController<Uint8Array>;
    let eventsCalls = 0;
    let activePages = 0;
    let maximumActivePages = 0;
    const pageCalls: string[] = [];
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        const requestUrl = String(url);
        if (requestUrl.includes("/events")) {
            eventsCalls += 1;
            return {
                ok: true,
                body: new ReadableStream<Uint8Array>({
                    start(controller) {
                        eventController = controller;
                        controller.enqueue(encoder.encode(`${ready}\n`));
                        opts?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                })
            } as unknown as Response;
        }

        pageCalls.push(decodeURIComponent(new URL(requestUrl).pathname.split("/").at(-2)!));
        activePages += 1;
        maximumActivePages = Math.max(maximumActivePages, activePages);
        try {
            if (pageCalls.length === 1) {
                firstPageStarted.resolve();
                await releaseFailedPage.promise;
                return { ok: false, status: 500, body: null } as unknown as Response;
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ messages: [], providerEpoch: PROVIDER_EPOCH })
            } as unknown as Response;
        } finally {
            activePages -= 1;
        }
    }) as unknown as typeof fetch;

    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await firstPageStarted.promise;
        eventController.enqueue(encoder.encode(`${ready}\n${ready}\n`));
        await waitFor(() => admittedReadySnapshots === 3);

        assert.equal(admittedReadySnapshots, 3, "both duplicate ready frames were admitted before failure");
        assert.deepEqual(pageCalls, [conversationID], "duplicates do not overlap the active request");
        assert.equal(activePages, 1);

        releaseFailedPage.resolve();
        await waitFor(() => cache.getCursor(conversationID)?.backfilledComplete === true);

        assert.deepEqual(pageCalls, [conversationID, conversationID], "many active duplicates fund one retry");
        assert.equal(maximumActivePages, 1, "the retry stays behind the failed request");
        assert.equal(cache.getCursor(conversationID)?.backfilledComplete, true);
        assert.equal(eventsCalls, 1, "the retry uses the still-open stream without reconnecting");
    } finally {
        releaseFailedPage.resolve();
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener pause drains a pre-unpair backfill and rejects its stale completion after resume", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-pause-backfill-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const pageStarted = deferred();
    const releasePage = deferred();
    const ready = JSON.stringify({
        kind: "ready",
        conversations: [
            {
                conversationID: "pause-conv",
                type: "RCS",
                name: "Pause",
                participants: ["+1555"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 1,
                unread: false
            }
        ]
    });
    let eventsCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventsCalls += 1;
            return {
                ok: true,
                body: eventsCalls === 1 ? fixtureStream([ready]) : pendingStream(opts?.signal)
            } as unknown as Response;
        }
        pageStarted.resolve();
        // Deliberately ignore the abort signal. The pause must wait for this accepted request, and
        // its generation barrier must reject the late body before any database write.
        await releasePage.promise;
        return {
            ok: true,
            json: async () => ({
                messages: [
                    {
                        messageID: "late-backfill",
                        conversationID: "pause-conv",
                        providerEpoch: PROVIDER_EPOCH,
                        sender: "+1555",
                        senderIsMe: false,
                        text: "MUST_NOT_REPOPULATE",
                        timestampMs: 2,
                        type: "RCS",
                        status: "received",
                        statusRaw: "INCOMING_COMPLETE",
                        isOld: true,
                        attachments: []
                    }
                ],
                providerEpoch: PROVIDER_EPOCH
            })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 5
    });

    try {
        listener.start();
        await pageStarted.promise;

        let pauseSettled = false;
        const pausing = listener.pauseIngestion(1_000).then(result => {
            pauseSettled = true;
            return result;
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(pauseSettled, false, "pause waits for the accepted backfill request to settle");

        releasePage.resolve();
        assert.equal(await pausing, true);
        assert.equal(cache.getMessage("late-backfill"), undefined, "the stale page cannot write after pause");

        cache.clearForUnpair();
        listener.resumeIngestion();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(cache.countMessages(), 0, "resuming a fresh generation cannot revive stale work");
        assert.equal(cache.getConversation("pause-conv"), undefined);
    } finally {
        releasePage.resolve();
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener contains an unexpected detached backfill rejection", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-backfill-reject-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const originalGetCursor = cache.getCursor.bind(cache);
    cache.getCursor = conversationId => {
        if (conversationId === RCS_PRIVATE_LOG_CANARIES[2]) throw rcsPrivateError("cursor store failed");
        return originalGetCursor(conversationId);
    };
    const ready = JSON.stringify({
        kind: "ready",
        conversations: [
            {
                conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                type: RCS_PRIVATE_LOG_CANARIES[12],
                name: RCS_PRIVATE_LOG_CANARIES[4],
                participants: [RCS_PRIVATE_LOG_CANARIES[3]],
                isGroup: false,
                lastMessageSnippet: RCS_PRIVATE_LOG_CANARIES[4],
                lastMessageTimestampMs: 1,
                unread: false
            }
        ]
    });
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls++;
        return {
            ok: true,
            body: eventCalls === 1 ? fixtureStream([ready]) : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const capture = makeRcsLogCapture();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });
    process.on("unhandledRejection", onUnhandled);
    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("backfill sweep failed")));

        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            { level: "error", message: "rcs-listener: backfill sweep failed; errno=5" }
        ]);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener pause and stop drain accepted message, typing, and bridge work before dependencies stop", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-owned-drain-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const pushGate = deferred();
    const typingGate = deferred();
    const bridgeGate = deferred();
    const webhookFailure = rcsPrivateError("webhook unavailable");
    const typingFailure = rcsPrivateError("typing webhook unavailable", "EIO");
    const order: string[] = [];
    const capture = makeRcsLogCapture();
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body:
                eventCalls === 1
                    ? fixtureStream([
                          msgLine({
                              messageID: RCS_PRIVATE_LOG_CANARIES[1],
                              conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                              sender: RCS_PRIVATE_LOG_CANARIES[3],
                              text: RCS_PRIVATE_LOG_CANARIES[4],
                              type: "RCS",
                              attachments: [
                                  {
                                      mediaID: RCS_PRIVATE_LOG_CANARIES[6],
                                      mimeType: "application/octet-stream",
                                      fileName: RCS_PRIVATE_LOG_CANARIES[9],
                                      decryptionKey: RCS_PRIVATE_LOG_CANARIES[14]
                                  }
                              ]
                          }),
                          JSON.stringify({
                              kind: "typing",
                              conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                              sender: RCS_PRIVATE_LOG_CANARIES[3],
                              isTyping: true
                          }),
                          JSON.stringify({ kind: "alert", alertType: "PHONE_NOT_RESPONDING" })
                      ])
                    : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: event => order.push(`socket:${event}`),
            webhook: () => {
                order.push("webhook:start");
                return Promise.reject(webhookFailure);
            },
            notify: () => {
                order.push("push:start");
                return pushGate.promise.then(() => {
                    order.push("push:finish");
                });
            },
            relayEvent: event => {
                order.push(`relay:${event}:start`);
                return typingGate.promise.then(() => {
                    order.push(`relay:${event}:finish`);
                    throw typingFailure;
                });
            }
        },
        notifyBridgeDown: () => {
            order.push("bridge:start");
            return bridgeGate.promise.then(() => {
                order.push("bridge:finish");
            });
        },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        ownedTaskDrainTimeoutMs: 1_000
    });
    const dependency: Service = {
        name: "fanout-dependency",
        start: () => void order.push("dependency:start"),
        stop: () => void order.push("dependency:stop")
    };
    const supervisor = new Supervisor([dependency, listener], silent);

    try {
        assert.equal((await supervisor.start()).ok, true);
        await waitFor(
            () =>
                order.includes("push:start") &&
                order.includes("relay:typing-indicator:start") &&
                order.includes("bridge:start") &&
                capture.entries.some(entry => entry.message.includes("sink=webhook; event=new-message"))
        );

        assert.deepEqual(
            order.filter(entry => entry !== "dependency:start"),
            [
                "socket:new-message",
                "webhook:start",
                "push:start",
                "relay:typing-indicator:start",
                "socket:rcs-alert",
                "bridge:start"
            ],
            "socket delivery stays synchronous and both independent message sinks start exactly once"
        );
        assert.equal(
            capture.entries.filter(entry => entry.message.includes("sink=webhook; event=new-message")).length,
            1
        );

        let paused = false;
        const pausing = listener.pauseIngestion(1_000).then(result => {
            paused = result;
            return result;
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(paused, false, "pause waits for accepted sink work");

        let stopped = false;
        const stopping = supervisor.stop().then(() => {
            stopped = true;
        });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(stopped, false, "accepted sink work keeps the dependency alive");
        assert.equal(order.includes("dependency:stop"), false);

        pushGate.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(paused, false);
        assert.equal(stopped, false, "typing and bridge-down work are owned by the same drain");
        assert.equal(order.includes("dependency:stop"), false);

        typingGate.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(paused, false);
        assert.equal(stopped, false, "the remaining bridge-down push still holds the dependency open");
        assert.equal(
            capture.entries.filter(entry => entry.message.includes("sink=event-relay; event=typing-indicator")).length,
            1
        );

        bridgeGate.resolve();
        assert.equal(await pausing, true);
        await stopping;
        assert.deepEqual(order.slice(-4), [
            "push:finish",
            "relay:typing-indicator:finish",
            "bridge:finish",
            "dependency:stop"
        ]);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=1; reactionCount=0"
            },
            {
                level: "error",
                message: "rcs-listener: owned task failed; sink=webhook; event=new-message; errno=5"
            },
            {
                level: "error",
                message: "rcs-listener: owned task failed; sink=event-relay; event=typing-indicator; code=EIO errno=5"
            }
        ]);
    } finally {
        pushGate.resolve();
        typingGate.resolve();
        bridgeGate.resolve();
        await supervisor.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener contains synchronous owned-task and error-handler failures without retaining prose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-owned-handler-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const handlerError = rcsPrivateError("owned-task logger private failure", "EIO");
    let injectedHandlerFailure = false;
    const throwingLogger: Logger = {
        ...capture.logger,
        error: (message, ...args) => {
            capture.logger.error(message, ...args);
            if (!injectedHandlerFailure && message.startsWith("rcs-listener: owned task failed;")) {
                injectedHandlerFailure = true;
                throw handlerError;
            }
        }
    };
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body:
                eventCalls === 1
                    ? fixtureStream([
                          msgLine({
                              messageID: RCS_PRIVATE_LOG_CANARIES[1],
                              conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                              sender: RCS_PRIVATE_LOG_CANARIES[3],
                              text: RCS_PRIVATE_LOG_CANARIES[4],
                              type: "RCS"
                          })
                      ])
                    : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {
                throw rcsPrivateError("synchronous webhook private failure");
            }
        },
        logger: throwingLogger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("owned-task error handler")));
        assert.equal(injectedHandlerFailure, true, "the EventBus error-handler boundary was reached");
        assert.equal(emitted.length, 1, "the synchronous socket fanout still precedes the failed webhook");
        assert.equal(emitted[0]!.data.text, RCS_PRIVATE_LOG_CANARIES[4]);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=0"
            },
            {
                level: "error",
                message: "rcs-listener: owned task failed; sink=webhook; event=new-message; errno=5"
            },
            {
                level: "error",
                message: "rcs-listener: owned-task error handler failed; code=EIO errno=5"
            }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener push and bridge owned-task failures retain fixed sink and event enums", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-owned-push-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const emitted: Array<{ event: string; data: unknown }> = [];
    let pushAttempts = 0;
    let bridgeAttempts = 0;
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body:
                eventCalls === 1
                    ? fixtureStream([
                          msgLine({
                              messageID: RCS_PRIVATE_LOG_CANARIES[1],
                              conversationID: RCS_PRIVATE_LOG_CANARIES[2],
                              sender: RCS_PRIVATE_LOG_CANARIES[3],
                              text: RCS_PRIVATE_LOG_CANARIES[4],
                              type: "RCS"
                          }),
                          JSON.stringify({ kind: "alert", alertType: "PHONE_NOT_RESPONDING" })
                      ])
                    : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data }),
            webhook: () => {},
            notify: () => {
                pushAttempts += 1;
                throw rcsPrivateError("message push private failure", "EIO");
            }
        },
        notifyBridgeDown: () => {
            bridgeAttempts += 1;
            throw rcsPrivateError("bridge push private failure");
        },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("sink=bridge-push")));
        assert.equal(pushAttempts, 1);
        assert.equal(bridgeAttempts, 1);
        assert.ok(
            emitted.some(entry => entry.event === "new-message"),
            "socket message fanout remains synchronous"
        );
        assert.ok(
            emitted.some(entry => entry.event === RCS_ALERT_EVENT),
            "the bridge alert payload still relays"
        );
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "info",
                message:
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=false; attachmentCount=0; reactionCount=0"
            },
            {
                level: "error",
                message: "rcs-listener: owned task failed; sink=push; event=new-message; code=EIO errno=5"
            },
            {
                level: "error",
                message: "rcs-listener: owned task failed; sink=bridge-push; event=bridge-down; errno=5"
            }
        ]);
    } finally {
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener pause and shutdown ingestion drains retain only the bounded timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-log-ingestion-timeout-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            streamController = controller;
        }
    });
    const fetchImpl = (async () => ({ ok: true, body }) as unknown as Response) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 10_000,
        ownedTaskDrainTimeoutMs: 20
    });

    try {
        listener.start();
        await waitFor(() => capture.entries.some(entry => entry.message.includes("stream opened")));
        assert.equal(await listener.pauseIngestion(20), false, "pause reports the still-running accepted read");
        await assert.rejects(listener.stop(), /RCS listener shutdown did not complete/);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "warn",
                message: "rcs-listener: shutdown ingestion drain timed out; timeoutMs=20"
            }
        ]);
    } finally {
        streamController.error(rcsPrivateError("late stream private failure"));
        await new Promise<void>(resolve => setImmediate(resolve));
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener bounds shutdown with one aggregate timeout for unfinished owned work", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-owned-timeout-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const bridgeGate = deferred();
    const order: string[] = [];
    const capture = makeRcsLogCapture();
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        return {
            ok: true,
            body:
                eventCalls === 1
                    ? fixtureStream([JSON.stringify({ kind: "alert", alertType: "GAIA_LOGGED_OUT" })])
                    : pendingStream(opts?.signal)
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: {
            baseUrl: () => RCS_PRIVATE_LOG_CANARIES[8],
            secret: RCS_PRIVATE_LOG_CANARIES[14],
            isRunning: () => true
        },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        notifyBridgeDown: () => {
            order.push("bridge:start");
            return bridgeGate.promise;
        },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        ownedTaskDrainTimeoutMs: 20
    });
    const dependency: Service = {
        name: "fanout-dependency",
        start() {},
        stop: () => void order.push("dependency:stop")
    };
    const supervisor = new Supervisor([dependency, listener], silent);

    try {
        assert.equal((await supervisor.start()).ok, true);
        await waitFor(() => order.includes("bridge:start"));

        await supervisor.stop();

        assert.deepEqual(order, ["bridge:start", "dependency:stop"]);
        assertReviewedRcsLogs(capture, [
            { level: "debug", message: "rcs-listener: stream opened; event=events" },
            {
                level: "warn",
                message:
                    "rcs-listener: shutdown owned-task drain incomplete; status=timed-out; pendingCount=1; timeoutMs=20"
            }
        ]);
    } finally {
        bridgeGate.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        await listener.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a short tmp id echo gives the app the exact attempt, also on a failed send", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-short-echo-"));
    const sentAttempt = "55555555-5555-4555-8555-555555555555";
    const failedAttempt = "66666666-6666-4666-8666-666666666666";
    const sentEnvelope = createRcsAttemptCorrelation("temp-short-sent", sentAttempt, 6).wireTmpId;
    const failedEnvelope = createRcsAttemptCorrelation("temp-short-failed", failedAttempt, 2).wireTmpId;
    const lines = [
        msgLine({
            messageID: "out-short",
            senderIsMe: true,
            sender: "me",
            tmpID: "tmp_000000000091",
            phoneID: "test-phone",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE"
        }),
        msgLine({
            messageID: "out-short-failed",
            senderIsMe: true,
            sender: "me",
            tmpID: "tmp_000000000092",
            phoneID: "test-phone",
            status: "failed",
            statusRaw: "OUTGOING_FAILED_GENERIC"
        })
    ];
    const h = runFixture(lines, dir, silent, cache => {
        cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
        const mint = (correlation: string, tmpId: string) =>
            cache.mintOutboundTmpId(
                { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation },
                () => tmpId
            );
        assert.equal(mint(sentEnvelope, "tmp_000000000091"), "tmp_000000000091");
        assert.equal(mint(failedEnvelope, "tmp_000000000092"), "tmp_000000000092");
    });
    try {
        await waitFor(() => h.sendErrors.length === 1 && h.emitted.some(entry => entry.event === "new-message"));
        const created = h.emitted.find(entry => entry.event === "new-message")!.data as Record<string, unknown>;
        assert.equal(created["tempGuid"], "temp-short-sent");
        assert.equal(created["attemptGuid"], sentAttempt);
        assert.equal(created["clientAttemptGeneration"], 6);
        assert.equal(Object.hasOwn(created, "tmpID"), false);
        assert.equal(h.sendErrors[0]?.guid, "temp-short-failed");
        assert.equal(h.sendErrors[0]?.attemptGuid, failedAttempt);
        assert.equal(h.sendErrors[0]?.clientAttemptGeneration, 2);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: our own frames log nothing about their tmp id", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-tmpid-log-"));
    const envelope = createRcsAttemptCorrelation("temp-shape", "77777777-7777-4777-8777-777777777777", 1).wireTmpId;
    const outbound = (messageID: string, tmpID?: string) =>
        msgLine({
            messageID,
            senderIsMe: true,
            sender: "me",
            phoneID: "test-phone",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            ...(tmpID === undefined ? {} : { tmpID })
        });
    const capture = makeRcsLogCapture();
    const h = runFixture(
        [
            outbound("out-none"),
            outbound("out-ours", "tmp_000000000077"),
            outbound("out-theirs", "tmp_000000000078"),
            outbound("out-envelope", envelope),
            outbound("out-other", "legacy-temp-shape")
        ],
        dir,
        capture.logger,
        cache => {
            cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
            cache.mintOutboundTmpId(
                { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: envelope },
                () => "tmp_000000000077"
            );
        }
    );
    try {
        await waitFor(() => h.cache.getMessage("out-other") !== undefined);
        const processed = capture.entries.filter(entry => entry.message.startsWith("rcs-listener: frame processed;"));
        assert.deepEqual(
            processed.map(entry => entry.message),
            Array.from(
                { length: 5 },
                () =>
                    "rcs-listener: frame processed; event=message; isNew=true; changed=false; fromMe=true; attachmentCount=0; reactionCount=0"
            ),
            "the same fixed line whatever the tmp id"
        );
        const retained = capture.entries.map(entry => entry.message).join("\n");
        for (const id of ["tmp_000000000077", "tmp_000000000078", envelope, "legacy-temp-shape"]) {
            assert.equal(retained.includes(id), false, "the tmp id itself never reaches the log");
        }
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a failed frame keeps its exact attempt from a short tmp id even when the cache write fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-short-write-failure-"));
    const failedAttempt = "12121212-1212-4212-8212-121212121212";
    const envelope = createRcsAttemptCorrelation("temp-write-failure", failedAttempt, 3).wireTmpId;
    const h = runFixture(
        [
            msgLine({
                messageID: "out-write-failure",
                senderIsMe: true,
                sender: "me",
                tmpID: "tmp_000000000093",
                phoneID: "test-phone",
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC"
            })
        ],
        dir,
        silent,
        cache => {
            cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
            cache.mintOutboundTmpId(
                { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: envelope },
                () => "tmp_000000000093"
            );
            cache.upsertMessage = () => {
                throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
            };
        }
    );
    try {
        await waitFor(() => h.sendErrors.length === 1);
        assert.equal(h.sendErrors[0]?.guid, "temp-write-failure");
        assert.equal(h.sendErrors[0]?.attemptGuid, failedAttempt);
        assert.equal(h.sendErrors[0]?.clientAttemptGeneration, 3);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: learning a send's exact attempt later is fanned out to the app", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-late-attempt-"));
    const lateAttempt = "34343434-3434-4434-8434-343434343434";
    const envelope = createRcsAttemptCorrelation("temp-late", lateAttempt, 2).wireTmpId;
    const frame = (tmpID: string) =>
        msgLine({
            messageID: "out-late",
            senderIsMe: true,
            sender: "me",
            tmpID,
            phoneID: "test-phone",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE"
        });
    const h = runFixture([frame("temp-late"), frame("tmp_000000000094")], dir, silent, cache => {
        cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
        cache.mintOutboundTmpId(
            { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: envelope },
            () => "tmp_000000000094"
        );
    });
    try {
        await waitFor(() => h.emitted.some(entry => entry.event === "updated-message"));
        const updated = h.emitted.find(entry => entry.event === "updated-message")!.data as Record<string, unknown>;
        assert.equal(updated["tempGuid"], "temp-late");
        assert.equal(updated["attemptGuid"], lateAttempt);
        assert.equal(updated["clientAttemptGeneration"], 2);
        await waitFor(() => h.notifyCalls.length >= 2);
        assert.deepEqual(h.notifyCalls, ["new-message", "updated-message"], "learning the attempt also pushes");
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a picture Google gives a new media id keeps its name in the app", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-part-fanout-"));
    const frame = (mediaID: string, status: string, statusRaw: string) =>
        msgLine({
            messageID: "out-part",
            senderIsMe: true,
            sender: "me",
            phoneID: "test-phone",
            status,
            statusRaw,
            attachments: [{ mediaID, partID: "p1", mimeType: "image/jpeg", fileName: "pic.jpg", decryptionKey: "a2V5" }]
        });
    const h = runFixture(
        [frame("media-first", "sending", "OUTGOING_SENDING"), frame("media-newest", "sent", "OUTGOING_COMPLETE")],
        dir,
        silent,
        cache => cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH)
    );
    try {
        await waitFor(() => h.emitted.some(entry => entry.event === "updated-message"));
        const firstName = rcsAttachmentGuid("out-part", "media-first", PROVIDER_EPOCH);
        for (const entry of h.emitted.filter(e => e.event === "new-message" || e.event === "updated-message")) {
            const attachments = (entry.data as { attachments: Array<{ guid: string }> }).attachments;
            assert.deepEqual(
                attachments.map(att => att.guid),
                [firstName],
                `${entry.event} carries the one picture under its first name`
            );
        }
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a failed send with a short tmp id this server never minted is reported on the message itself", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-foreign-short-failed-"));
    // For example a send made on the phone itself, which carries Google's own tmp_ id.
    const h = runFixture(
        [
            msgLine({
                messageID: "out-phone-made",
                senderIsMe: true,
                sender: "me",
                tmpID: "tmp_000000000099",
                phoneID: "test-phone",
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC"
            })
        ],
        dir,
        silent,
        cache => cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH)
    );
    try {
        await waitFor(() => h.sendErrors.length >= 1);
        assert.deepEqual(h.sendErrors, [
            {
                guid: rcsMessageGuid("out-phone-made", PROVIDER_EPOCH),
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1
            }
        ]);
        assert.equal(
            h.cache.getOutboundAttempt("out-phone-made", "test-phone"),
            undefined,
            "no attempt is kept for it"
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a frame with our short tmpID and an outgoing status but no IsMe is ours, linked to its attempt, and the app gets it as ours", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-first-echo-"));
    const attempt = "47474747-4747-4474-8474-474747474747";
    const envelope = createRcsAttemptCorrelation("temp-first-echo", attempt, 3).wireTmpId;
    const h = runFixture(
        [
            // Our short tmpID and an outgoing status, but no IsMe.
            msgLine({
                messageID: "out-first-echo",
                senderIsMe: false,
                sender: "+15551230000",
                tmpID: "tmp_000000000047",
                phoneID: "test-phone",
                status: "sending",
                statusRaw: "OUTGOING_SENDING"
            }),
            // A later status update: IsMe set, no tmpID.
            msgLine({
                messageID: "out-first-echo",
                senderIsMe: true,
                sender: "me",
                phoneID: "test-phone",
                status: "sent",
                statusRaw: "OUTGOING_COMPLETE"
            })
        ],
        dir,
        silent,
        cache => {
            cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
            cache.mintOutboundTmpId(
                { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: envelope },
                () => "tmp_000000000047"
            );
        }
    );
    try {
        await waitFor(
            () =>
                h.emitted.some(entry => entry.event === "new-message") &&
                h.emitted.some(entry => entry.event === "updated-message")
        );
        const created = h.emitted.find(entry => entry.event === "new-message")!.data as Record<string, unknown>;
        assert.equal(created["isFromMe"], true, "the app never sees our own send as an incoming message");
        assert.equal(created["tempGuid"], "temp-first-echo", "so it can merge it into the sending bubble");
        assert.equal(created["attemptGuid"], attempt);
        assert.equal(created["clientAttemptGeneration"], 3);
        const updated = h.emitted.find(entry => entry.event === "updated-message")!.data as Record<string, unknown>;
        assert.equal(updated["tempGuid"], "temp-first-echo", "a later frame without tmpID keeps the attempt");
        assert.equal(h.cache.getMessage("out-first-echo")?.senderIsMe, true);
        assert.equal(h.cache.getOutboundAttempt("out-first-echo", "test-phone")?.attemptGuid, attempt);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a later frame without IsMe never shows the app our own message as incoming", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-stays-ours-"));
    const h = runFixture(
        [
            msgLine({
                messageID: "out-stays-ours",
                senderIsMe: true,
                sender: "me",
                phoneID: "test-phone",
                text: "first",
                status: "sent",
                statusRaw: "OUTGOING_COMPLETE"
            }),
            // A later frame of the same message without IsMe, whose status says neither way.
            msgLine({
                messageID: "out-stays-ours",
                senderIsMe: false,
                sender: "+15551230000",
                phoneID: "test-phone",
                text: "edited",
                status: "sent",
                statusRaw: "STATUS_UNKNOWN"
            })
        ],
        dir,
        silent,
        cache => cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH)
    );
    try {
        await waitFor(() => h.emitted.some(entry => entry.event === "updated-message"));
        const updated = h.emitted.find(entry => entry.event === "updated-message")!.data as Record<string, unknown>;
        assert.equal(updated["isFromMe"], true, "the app keeps the bubble on our side");
        assert.equal(h.cache.getMessage("out-stays-ours")?.senderIsMe, true);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- Google's copy of a send from the app, which carries no tmpID ----

/** Record one app text in `conversationId`, as the messaging gateway does right before its hand-off. */
function recordAppSend(
    cache: RcsCacheStore,
    conversationId: string,
    text: string,
    tempGuid: string,
    attemptGuid: string,
    generation: number
): void {
    const tmpId = cache.mintOutboundTmpId({
        providerEpoch: PROVIDER_EPOCH,
        conversationId,
        correlation: createRcsAttemptCorrelation(tempGuid, attemptGuid, generation).wireTmpId,
        content: { text }
    });
    assert.ok(tmpId?.startsWith("tmp_"));
}

test("RcsListener: Google's copy of an app send, without a tmpID, reaches the app with the send's ids and a push", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-copy-link-"));
    const sentAttempt = "61616161-6161-4616-8616-616161616161";
    const failedAttempt = "62626262-6262-4626-8626-626262626262";
    const now = Date.now();
    const ownFrame = (over: Record<string, unknown>) =>
        msgLine({
            senderIsMe: true,
            sender: "me",
            phoneID: "test-phone",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            timestampMs: now,
            ...over
        });
    const h = runFixture(
        [
            ownFrame({ messageID: "out-copy", text: "On my way" }),
            // The first frame stored for this send is already its failure.
            ownFrame({
                messageID: "out-copy-failed",
                text: "Call me",
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC"
            }),
            // Typed on the phone itself, so the server recorded no such send.
            ownFrame({ messageID: "out-phone-made", text: "Typed on the phone" })
        ],
        dir,
        silent,
        cache => {
            cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
            recordAppSend(cache, "conv1", "On my way", "temp-copy", sentAttempt, 4);
            recordAppSend(cache, "conv1", "Call me", "temp-copy-failed", failedAttempt, 2);
        }
    );
    try {
        await waitFor(
            () => h.sendErrors.length === 1 && h.emitted.filter(entry => entry.event === "new-message").length === 2
        );
        const created = h.emitted
            .filter(entry => entry.event === "new-message")
            .map(entry => entry.data as Record<string, unknown>);
        const copy = created.find(dto => dto["guid"] === rcsMessageGuid("out-copy", PROVIDER_EPOCH));
        assert.equal(copy?.["isFromMe"], true);
        assert.equal(copy?.["tempGuid"], "temp-copy", "the app swaps its sending bubble for this message");
        assert.equal(copy?.["attemptGuid"], sentAttempt);
        assert.equal(copy?.["clientAttemptGeneration"], 4);
        const phoneMade = created.find(dto => dto["guid"] === rcsMessageGuid("out-phone-made", PROVIDER_EPOCH));
        assert.equal(phoneMade?.["isFromMe"], true);
        assert.equal(
            Object.hasOwn(phoneMade ?? {}, "tempGuid"),
            false,
            "a message no recorded send fits stays its own"
        );
        assert.deepEqual(h.notifyCalls, ["new-message", "new-message"], "both new messages are pushed");
        assert.deepEqual(h.sendErrors, [
            {
                guid: "temp-copy-failed",
                chatGuid: rcsChatGuid("conv1", PROVIDER_EPOCH),
                error: 1,
                attemptGuid: failedAttempt,
                clientAttemptGeneration: 2
            }
        ]);
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: the first frame that carries a tmp id we minted is reported once, with its shape", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-echo-"));
    const attempt = "63636363-6363-4636-8636-636363636363";
    // The UUID shape new sends mint since 2.0.51; fixed here so the frame can name it.
    const echoedId = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const now = Date.now();
    const capture = makeRcsLogCapture();
    const h = runFixture(
        [
            msgLine({
                messageID: "out-echo",
                text: "Echoed",
                tmpID: echoedId,
                senderIsMe: true,
                sender: "me",
                phoneID: "test-phone",
                status: "sent",
                statusRaw: "OUTGOING_COMPLETE",
                timestampMs: now
            })
        ],
        dir,
        capture.logger,
        cache => {
            cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
            const minted = cache.mintOutboundTmpId(
                {
                    providerEpoch: PROVIDER_EPOCH,
                    conversationId: "conv1",
                    correlation: createRcsAttemptCorrelation("temp-echo", attempt, 1).wireTmpId,
                    content: { text: "Echoed" }
                },
                () => echoedId
            );
            assert.equal(minted, echoedId);
        }
    );
    try {
        await waitFor(() => h.emitted.filter(entry => entry.event === "new-message").length === 1);
        const copy = h.emitted.find(entry => entry.event === "new-message")?.data as Record<string, unknown>;
        assert.equal(copy["tempGuid"], "temp-echo", "the echoed id restored the send's exact attempt");
        assert.equal(copy["attemptGuid"], attempt);
        const echoLines = capture.entries.filter(entry => entry.message.startsWith("rcs: Google echoed"));
        assert.deepEqual(
            echoLines.map(entry => entry.message),
            ["rcs: Google echoed our tmp id for the first time since start; shape=uuid; sends with that shape link by id"]
        );
        assert.ok(
            !echoLines[0]?.message.includes(echoedId),
            "the line names the shape, never the id"
        );
    } finally {
        await h.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a swept copy of an app send fans out with the send's ids", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-copy-swept-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    const attemptGuid = "63636363-6363-4636-8636-636363636363";
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    recordAppSend(cache, "conv-swept", "Seen it?", "temp-swept-copy", attemptGuid, 3);
    // A sweep stamps the verified phone on every message it stores.
    const swept = JSON.parse(
        msgLine({
            messageID: "out-swept-copy",
            conversationID: "conv-swept",
            sender: "me",
            senderIsMe: true,
            text: "Seen it?",
            timestampMs: Date.now(),
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED",
            phoneID: "test-phone"
        })
    );
    assert.equal(cache.upsertMessageFromSweep(swept).isNew, true);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {}
        },
        logger: silent
    });
    try {
        listener.fanoutRecovered(swept, true);
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0]!.event, "new-message");
        assert.equal(emitted[0]!.data.tempGuid, "temp-swept-copy");
        assert.equal(emitted[0]!.data.attemptGuid, attemptGuid);
        assert.equal(emitted[0]!.data.clientAttemptGeneration, 3);
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a copy in a history page links to its send, and an older identical message does not", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-copy-backfill-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const conversation = {
        conversationID: "history-copy-conv",
        providerEpoch: PROVIDER_EPOCH,
        type: "RCS",
        name: "History",
        participants: ["+15555550100"],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 1,
        unread: false
    };
    const now = Date.now();
    const own = (messageID: string, timestampMs: number) =>
        JSON.parse(
            msgLine({
                messageID,
                conversationID: "history-copy-conv",
                senderIsMe: true,
                sender: "me",
                text: "Same words again",
                timestampMs,
                status: "read",
                statusRaw: "OUTGOING_DISPLAYED"
            })
        );
    const page = [own("history-older", now - 60 * 60_000), own("history-copy", now)];
    let eventCalls = 0;
    const fetchImpl = (async (url: unknown, opts?: { signal?: AbortSignal }) => {
        if (String(url).includes("/events")) {
            eventCalls += 1;
            const ready = JSON.stringify({ kind: "ready", conversations: [conversation] });
            return {
                ok: true,
                body: eventCalls === 1 ? fixtureStream([ready]) : pendingStream(opts?.signal)
            } as unknown as Response;
        }
        return {
            ok: true,
            json: async () => ({ messages: page, providerEpoch: PROVIDER_EPOCH })
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        fetchImpl,
        reconnectDelayMs: 10
    });
    try {
        cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
        recordAppSend(
            cache,
            "history-copy-conv",
            "Same words again",
            "temp-history-copy",
            "64646464-6464-4646-8646-646464646464",
            1
        );
        listener.start();
        await waitFor(() => cache.getCursor("history-copy-conv")?.backfilledComplete === true, 3_000);
        assert.equal(cache.getOutboundAttempt("history-copy", "test-phone")?.tempGuid, "temp-history-copy");
        assert.equal(
            cache.getOutboundAttempt("history-older", "test-phone"),
            undefined,
            "sent an hour before the send"
        );
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: sends that could not be recorded for linking are counted in at most one line an hour, counts only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unrecorded-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const MINUTE_MS = 60_000;
    let clock = 0;
    let push!: (line: string) => void;
    // One stream fed a line at a time, which ends like any other when the listener stops.
    const fedStream = (signal?: AbortSignal): ReadableStream<Uint8Array> =>
        new ReadableStream<Uint8Array>({
            start(controller) {
                push = line => controller.enqueue(encoder.encode(line + "\n"));
                signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            }
        });
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        const body = eventCalls === 1 ? fedStream(opts?.signal) : pendingStream(opts?.signal);
        return { ok: true, body } as unknown as Response;
    }) as unknown as typeof fetch;
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    // A send whose short tmp id cannot be kept, so it is not recorded either.
    const unrecordedSend = () =>
        cache.mintOutboundTmpId(
            {
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: createRcsAttemptCorrelation("temp-unrecorded", "66666666-6666-4666-8666-666666666667", 1)
                    .wireTmpId,
                content: { text: "PRIVATE_RCS_MESSAGE_TEXT" }
            },
            () => "not-a-tmp-id"
        );
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        now: () => clock
    });
    // One stream line at `minutes` past the start; returns the warnings written so far.
    let lineNumber = 0;
    const lineAt = async (minutes: number): Promise<string[]> => {
        clock = minutes * MINUTE_MS;
        lineNumber += 1;
        const messageID = `in-${lineNumber}`;
        push(msgLine({ messageID, phoneID: "test-phone" }));
        await waitFor(() => cache.getMessage(messageID) !== undefined);
        return capture.entries.filter(entry => entry.message.startsWith("rcs: ")).map(entry => entry.message);
    };
    try {
        listener.start();
        unrecordedSend();
        unrecordedSend();
        assert.deepEqual(await lineAt(30), [], "not before the hour is up");
        const first =
            "rcs: send linking in the last hour: linked=0 unmatched=0 unrecorded=2 echoed=0; unrecorded sends may show twice in the app";
        assert.deepEqual(await lineAt(60), [first]);

        unrecordedSend();
        // A record that cannot be opened counts too.
        const raw = new Database(path.join(dir, "rcs.db"));
        try {
            raw.exec("DROP TABLE rcs_outbound_tmp_ids");
        } finally {
            raw.close();
        }
        cache.openOutboundSendRecord("tmp_000000000001");
        assert.deepEqual(await lineAt(90), [first], "at most one an hour");
        const second =
            "rcs: send linking in the last hour: linked=0 unmatched=0 unrecorded=2 echoed=0; unrecorded sends may show twice in the app";
        assert.deepEqual(await lineAt(121), [first, second]);
        assert.deepEqual(await lineAt(190), [first, second], "an hour with none says nothing");

        // A clock set back starts the hour again and keeps what was counted.
        unrecordedSend();
        assert.deepEqual(await lineAt(100), [first, second]);
        assert.deepEqual(await lineAt(159), [first, second]);
        assert.deepEqual(await lineAt(160), [
            first,
            second,
            "rcs: send linking in the last hour: linked=0 unmatched=0 unrecorded=1 echoed=0; unrecorded sends may show twice in the app"
        ]);

        const warnings = capture.entries.filter(entry => entry.message.startsWith("rcs: "));
        for (const entry of warnings) {
            assert.equal(entry.level, "warn", "written where production keeps it");
            assert.deepEqual(entry.args, []);
        }
        const logged = warnings.map(entry => entry.message).join("\n");
        for (const secret of [...RCS_PRIVATE_LOG_CANARIES, "temp-unrecorded", "test-phone", "conv1", "tmp_"]) {
            assert.equal(logged.includes(secret), false, `the line never carries ${secret}`);
        }
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a log write that fails on the send-linking line never costs the stream line it was checked on", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unrecorded-log-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    // A log sink that fails on the send-linking line, as a closed log stream would.
    const logger: Logger = {
        ...capture.logger,
        warn: (message, ...args) => {
            if (message.startsWith("rcs: ")) throw new Error("log sink closed");
            capture.logger.warn(message, ...args);
        }
    };
    let clock = 0;
    let push!: (line: string) => void;
    const fedStream = (signal?: AbortSignal): ReadableStream<Uint8Array> =>
        new ReadableStream<Uint8Array>({
            start(controller) {
                push = line => controller.enqueue(encoder.encode(line + "\n"));
                signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            }
        });
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        const body = eventCalls === 1 ? fedStream(opts?.signal) : pendingStream(opts?.signal);
        return { ok: true, body } as unknown as Response;
    }) as unknown as typeof fetch;
    const emitted: string[] = [];
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: event => emitted.push(event), webhook: () => {} },
        logger,
        fetchImpl,
        reconnectDelayMs: 5,
        now: () => clock
    });
    try {
        listener.start();
        // A send whose short tmp id cannot be kept, so it is not recorded either.
        cache.mintOutboundTmpId(
            {
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: createRcsAttemptCorrelation("temp-unrecorded", "66666666-6666-4666-8666-666666666668", 1)
                    .wireTmpId,
                content: { text: "PRIVATE_RCS_MESSAGE_TEXT" }
            },
            () => "not-a-tmp-id"
        );
        assert.equal(cache.unrecordedSends, 1);
        // The first line after the hour is checked for the send-linking line, whose log write then fails.
        clock = 61 * 60_000;
        push(msgLine({ messageID: "in-after-hour", phoneID: "test-phone" }));
        await waitFor(() => emitted.includes("new-message"));
        assert.equal(cache.getMessage("in-after-hour")?.text, "hello", "the line was stored");
        assert.deepEqual(emitted, ["new-message"], "and fanned out");
        assert.equal(
            capture.entries.some(entry => entry.message.startsWith("rcs-listener: stream frame failed")),
            false,
            "the line itself never failed"
        );
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: the hourly send-linking line counts our own messages that linked or found no send, each once", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-send-linking-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = makeRcsLogCapture();
    const MINUTE_MS = 60_000;
    let clock = 0;
    let push!: (line: string) => void;
    // One stream fed a line at a time, which ends like any other when the listener stops.
    const fedStream = (signal?: AbortSignal): ReadableStream<Uint8Array> =>
        new ReadableStream<Uint8Array>({
            start(controller) {
                push = line => controller.enqueue(encoder.encode(line + "\n"));
                signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
            }
        });
    let eventCalls = 0;
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventCalls += 1;
        const body = eventCalls === 1 ? fedStream(opts?.signal) : pendingStream(opts?.signal);
        return { ok: true, body } as unknown as Response;
    }) as unknown as typeof fetch;
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        now: () => clock
    });
    // The cache links by its own clock, the real one, so our messages are dated now.
    const sentAt = Date.now();
    const own = (messageID: string, text: string, over: Record<string, unknown> = {}): string =>
        msgLine({
            messageID,
            senderIsMe: true,
            sender: "me",
            text,
            phoneID: "test-phone",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            timestampMs: sentAt,
            ...over
        });
    const delivered = { status: "delivered", statusRaw: "OUTGOING_DELIVERED" };
    // Feed `lines` at `minutes` past the start; returns the send-linking lines written so far. Each
    // batch ends with someone else's message, whose arrival shows the whole batch was handled.
    let batch = 0;
    const feedAt = async (minutes: number, ...lines: string[]): Promise<string[]> => {
        clock = minutes * MINUTE_MS;
        batch += 1;
        const marker = `in-${batch}`;
        for (const line of [...lines, msgLine({ messageID: marker, phoneID: "test-phone" })]) push(line);
        await waitFor(() => cache.getMessage(marker) !== undefined);
        return capture.entries.filter(entry => entry.message.startsWith("rcs: ")).map(entry => entry.message);
    };
    try {
        listener.start();
        recordAppSend(cache, "conv1", "On my way", "temp-linked", "67676767-6767-4676-8676-676767676767", 1);
        // A picture captioned "Look" and a text with the same words, both handed over.
        const picture = cache.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-look-picture", "68686868-6868-4686-8686-686868686868", 1)
                .wireTmpId,
            content: { text: "Look", mimeType: "image/jpeg" }
        });
        assert.ok(picture);
        cache.openOutboundSendRecord(picture);
        recordAppSend(cache, "conv1", "Look", "temp-look-text", "69696969-6969-4696-8696-696969696969", 1);

        const firstBatch = [
            own("out-linked", "On my way"),
            own("out-linked", "On my way", delivered),
            // Typed on the phone: no send fits.
            own("out-phone", "Typed on the phone"),
            // Google returns the captioned picture as two messages: the caption and the picture
            // without words. The text's copy and the caption's look the same, and both fit the
            // text's record and the caption record, so neither takes one. The picture links.
            own("out-caption", "Look"),
            own("out-text", "Look"),
            own("out-picture", ""),
            // From history, an hour before any send, so it is never looked for.
            own("out-history", "Typed on the phone", { timestampMs: sentAt - 60 * MINUTE_MS })
        ];
        assert.deepEqual(await feedAt(10, ...firstBatch), [], "not before the hour is up");
        assert.equal(cache.getOutboundAttempt("out-linked", "test-phone")?.tempGuid, "temp-linked");
        assert.equal(cache.getOutboundAttempt("out-caption", "test-phone"), undefined);
        assert.equal(cache.getOutboundAttempt("out-text", "test-phone"), undefined);
        assert.equal(cache.getOutboundAttempt("out-picture", "test-phone")?.tempGuid, "temp-look-picture");
        const firstHour = "rcs: send linking in the last hour: linked=2 unmatched=3 unrecorded=0 echoed=0";
        assert.deepEqual(await feedAt(60), [firstHour]);
        // A later frame of a stored message never counts again.
        assert.deepEqual(await feedAt(90, own("out-phone", "Typed on the phone", delivered)), [firstHour]);
        assert.deepEqual(await feedAt(121), [firstHour], "an hour with nothing to count says nothing");
        assert.deepEqual(await feedAt(130, own("out-phone-2", "Typed on the phone again")), [firstHour]);
        assert.deepEqual(await feedAt(150), [firstHour], "at most one line an hour");
        assert.deepEqual(await feedAt(181), [
            firstHour,
            "rcs: send linking in the last hour: linked=0 unmatched=1 unrecorded=0 echoed=0"
        ]);

        const written = capture.entries.filter(entry => entry.message.startsWith("rcs: "));
        for (const entry of written) {
            assert.equal(entry.level, "warn", "written where production keeps it");
            assert.deepEqual(entry.args, []);
        }
        const logged = written.map(entry => entry.message).join("\n");
        const secrets = ["On my way", "Look", "Typed on the phone", "temp-", "out-", "test-phone", "conv1", "tmp_"];
        for (const secret of secrets) {
            assert.equal(logged.includes(secret), false, `the line never carries ${secret}`);
        }
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a swept reaction the owner made elsewhere reaches connected devices once", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-swept-reaction-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
    let identityReady = false;
    cache.clearForProviderEpoch("test-phone", PROVIDER_EPOCH);
    // The owner's own message, already stored, with no live frame for the heart added on another phone.
    const plain = JSON.parse(
        msgLine({
            messageID: "own-target",
            conversationID: "conv-self",
            sender: "me",
            senderIsMe: true,
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED",
            phoneID: "test-phone"
        })
    );
    assert.equal(cache.upsertMessageFromSweep(plain).isNew, true);
    const swept = { ...plain, reactions: [{ emoji: "❤️", sender: "me" }] };
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        identityReady: () => identityReady,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "s3cr3t", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: {
            emit: (event, data) => emitted.push({ event, data: data as Record<string, unknown> }),
            webhook: () => {}
        },
        logger: silent
    });
    try {
        assert.equal(listener.relayRecoveredReactions(swept), false, "no relay before the phone is verified");
        assert.equal(emitted.length, 0);
        assert.deepEqual(cache.getReactions("own-target"), [], "and nothing saved, so the caller saves it");

        identityReady = true;
        assert.equal(listener.relayRecoveredReactions(swept), true);
        assert.equal(emitted.length, 1, "the heart is relayed");
        assert.equal(emitted[0]!.event, "new-message");
        assert.equal(emitted[0]!.data.associatedMessageType, "love");
        assert.equal(emitted[0]!.data.associatedMessageGuid, rcsMessageGuid("own-target", PROVIDER_EPOCH));
        assert.equal(emitted[0]!.data.isFromMe, true);
        assert.deepEqual(cache.getReactions("own-target"), [{ emoji: "❤️", sender: "me" }], "and saved");

        // The next sweep, or a late live frame, sees the same snapshot and relays nothing again.
        assert.equal(listener.relayRecoveredReactions(swept), true);
        assert.equal(emitted.length, 1);
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RcsListener: a stream with no frames for the idle timeout is abandoned and reopened", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-stream-idle-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const eventSignals: AbortSignal[] = [];
    const fetchImpl = (async (_url: unknown, opts?: { signal?: AbortSignal }) => {
        eventSignals.push(opts!.signal!);
        return { ok: true, body: pendingStream(opts?.signal) } as unknown as Response;
    }) as unknown as typeof fetch;
    const capture = makeRcsLogCapture();
    const listener = new RcsListener({
        ...VERIFIED_PHONE_EPOCH,
        source: { baseUrl: () => "http://127.0.0.1:8099", secret: "secret", isRunning: () => true },
        enabled: () => true,
        cache,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: capture.logger,
        fetchImpl,
        reconnectDelayMs: 5,
        streamIdleTimeoutMs: 20
    });
    try {
        listener.start();
        await waitFor(() => eventSignals.length === 2);
        assert.equal(eventSignals[0]!.aborted, true, "the silent stream was abandoned");
        assert.ok(
            capture.entries.some(
                entry =>
                    entry.level === "warn" &&
                    entry.message === "rcs-listener: stream idle; classification=no-frames; result=reconnect"
            ),
            "the idle reconnect is logged"
        );
    } finally {
        await listener.stop();
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
