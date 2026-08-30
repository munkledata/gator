import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RcsReconciler, SidecarHttpError, type RcsReconcilerDeps } from "../src/rcs/RcsReconciler";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";

const silent = createConsoleLogger("t", { level: "fatal" });
const PRIVATE_LOG_CANARY =
    "the violet otter left at midnight /Users/alice/Library/private.txt " +
    "https://private.example/messages?token=url-token-canary Bearer bearer-token-canary";

function captureLogger(): { logger: Logger; calls: { level: string; args: unknown[] }[] } {
    const calls: { level: string; args: unknown[] }[] = [];
    const record =
        (level: string) =>
        (...args: unknown[]) =>
            calls.push({ level, args });
    let logger!: Logger;
    logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

const conv = (id: string, latestMessageID?: string, ts = 1000) => ({
    conversationID: id,
    type: "RCS",
    name: id,
    participants: ["+1555"],
    isGroup: false,
    lastMessageSnippet: "hi",
    lastMessageTimestampMs: ts,
    unread: false,
    ...(latestMessageID === undefined ? {} : { latestMessageID })
});

const message = (id: string, convId: string, over: Partial<RcsSidecarMessage> = {}): RcsSidecarMessage => ({
    messageID: id,
    conversationID: convId,
    sender: "+1555",
    senderIsMe: false,
    text: `body ${id}`,
    timestampMs: Number(id) * 10,
    type: "RCS",
    status: "received",
    statusRaw: "INCOMING_COMPLETE",
    isOld: false,
    attachments: [],
    reactions: [],
    ...over
});

interface Harness {
    store: RcsCacheStore;
    rec: RcsReconciler;
    calls: string[];
    recovered: { id: string; isNew: boolean }[];
    prefetched: string[];
    cleanup: () => void;
    setNow: (n: number) => void;
}

/**
 * Build a reconciler over a real temp-file store and a fake sidecar. `routes` maps a URL
 * SUBSTRING to the JSON it answers with (or a thrower / hanger).
 */
function harness(opts: {
    routes: Record<string, unknown | (() => unknown)>;
    reconcileEnabled?: boolean;
    enabled?: boolean;
    running?: boolean;
    now?: number;
    logger?: Logger;
}): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-rec-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    const calls: string[] = [];
    const recovered: { id: string; isNew: boolean }[] = [];
    const prefetched: string[] = [];
    let now = opts.now ?? 1_000_000;

    const fetchImpl = (async (url: unknown, init?: { signal?: AbortSignal }) => {
        const u = String(url);
        calls.push(u.replace("http://sidecar", ""));
        assert.ok(init?.signal instanceof AbortSignal, `every reconciler request must be bounded: ${u}`);
        for (const [frag, body] of Object.entries(opts.routes)) {
            if (!u.includes(frag)) continue;
            const value = typeof body === "function" ? (body as () => unknown)() : body;
            if (value instanceof Error) throw value;
            // `{ __status: n }` responds with a non-2xx status, so tests can exercise the
            // reconciler's status-aware retry (a 502 is transient, a 400 never is).
            if (value && typeof value === "object" && "__status" in (value as object)) {
                const status = (value as { __status: number }).__status;
                return { ok: false, status, json: async () => ({}) } as unknown as Response;
            }
            if (value === "HANG") {
                return await new Promise<Response>((_res, rej) => {
                    init?.signal?.addEventListener("abort", () => {
                        const e = new Error("aborted");
                        e.name = "TimeoutError";
                        rej(e);
                    });
                });
            }
            return { ok: true, status: 200, json: async () => value } as unknown as Response;
        }
        return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;

    const deps: RcsReconcilerDeps = {
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => opts.running ?? true },
        cache: store,
        logger: opts.logger ?? silent,
        enabled: () => opts.enabled ?? true,
        reconcileEnabled: () => opts.reconcileEnabled ?? true,
        fetchImpl,
        now: () => now,
        requestTimeoutMs: 50,
        onRecovered: (m, isNew) => recovered.push({ id: m.messageID, isNew }),
        prefetchMedia: mediaID => prefetched.push(mediaID)
    };
    return {
        store,
        rec: new RcsReconciler(deps),
        calls,
        recovered,
        prefetched,
        setNow: (n: number) => {
            now = n;
        },
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
    };
}

test("RCS discovery saves update the next tick without resetting the active timer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-config-cadence-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const store = new InMemoryConfigStore({
        rcsEnabled: true,
        rcsReconcileEnabled: true,
        rcs_discovery_minutes: 1
    });
    const bus = new EventBus<ConfigEvents>();
    const configEvents: string[][] = [];
    bus.on("config-changed", changes => configEvents.push(changes.map(change => change.key).sort()));
    const configService = new ConfigService(store, bus, silent);
    let now = 5 * 60_000;
    const requests: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        requests.push(url.replace("http://sidecar", ""));
        assert.ok(init?.signal instanceof AbortSignal, "every runtime request remains bounded");
        const body = url.endsWith("/status") ? { phoneID: "p1" } : [];
        return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as typeof fetch;
    const reconciler = new RcsReconciler({
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => true },
        cache,
        logger: silent,
        enabled: () => configService.get().rcsEnabled,
        reconcileEnabled: () => configService.get().rcsReconcileEnabled,
        discoveryMinutes: () => configService.get().rcsDiscoveryMinutes,
        fetchImpl,
        now: () => now,
        tickMs: 60_000,
        requestTimeoutMs: 50
    });

    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const intervalRegistrations: Array<{ callback: (...args: unknown[]) => void; delay?: number }> = [];
    const clearedTimers: unknown[] = [];
    let unrefCalls = 0;
    const fakeTimer = {
        unref: () => {
            unrefCalls += 1;
        }
    } as NodeJS.Timeout;
    globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number) => {
        intervalRegistrations.push({ callback, delay });
        return fakeTimer;
    }) as typeof globalThis.setInterval;
    globalThis.clearInterval = ((timer: NodeJS.Timeout | string | number | undefined) => {
        clearedTimers.push(timer);
    }) as typeof globalThis.clearInterval;

    try {
        assert.equal(
            configService.get().rcsDiscoveryMinutes,
            5,
            "an alias-only row leaves the runtime default at five"
        );
        assert.equal(configService.get().rcs_discovery_minutes, 1, "the healthy legacy projection remains exact");

        reconciler.start();
        assert.equal(intervalRegistrations.length, 1, "startup registers one active tick timer");
        assert.equal(intervalRegistrations[0]?.delay, 60_000, "the tick timer keeps its independent cadence");
        assert.equal(unrefCalls, 1, "the active timer is detached from process lifetime");
        assert.deepEqual(clearedTimers, []);
        assert.equal(requests.length, 0, "starting the timer does not perform an immediate sidecar request");

        await reconciler.tick();
        assert.equal(
            requests.filter(request => request.includes("folder=inbox")).length,
            1,
            "the first explicit tick discovers at the canonical five-minute default"
        );
        requests.length = 0;

        const committed = await configService.update({
            rcsDiscoveryMinutes: 1,
            rcs_discovery_minutes: undefined
        });
        assert.equal(committed.rcsDiscoveryMinutes, 1, "the save commits the new canonical cadence");
        assert.equal(Object.hasOwn(committed, "rcs_discovery_minutes"), false, "the save durably deletes the alias");
        assert.deepEqual(configEvents, [["rcsDiscoveryMinutes", "rcs_discovery_minutes"]]);
        assert.equal(requests.length, 0, "the config commit performs no immediate sidecar request");
        assert.equal(intervalRegistrations.length, 1, "the config commit does not replace the active timer");
        assert.deepEqual(clearedTimers, [], "the config commit does not clear the active timer");

        now += 60_000;
        await reconciler.tick();
        assert.equal(
            requests.filter(request => request.includes("folder=inbox")).length,
            1,
            "the next explicit tick rereads the newly committed one-minute discovery cadence"
        );
        assert.equal(intervalRegistrations.length, 1, "the explicit tick still uses the original timer registration");
        assert.deepEqual(clearedTimers, [], "the timer remains active until lifecycle shutdown");
    } finally {
        reconciler.stop();
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
        fs.rmSync(dir, { recursive: true, force: true });
    }

    assert.deepEqual(clearedTimers, [fakeTimer], "lifecycle shutdown clears the one intercepted timer exactly once");
});

test("RCS reconcile gate saves control the next tick without resetting the active timer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-config-gate-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const store = new InMemoryConfigStore({
        rcsEnabled: true,
        rcsDiscoveryMinutes: 1,
        rcs_reconcile_enabled: true
    });
    const bus = new EventBus<ConfigEvents>();
    const configEvents: string[][] = [];
    bus.on("config-changed", changes => configEvents.push(changes.map(change => change.key).sort()));
    const configService = new ConfigService(store, bus, silent);
    const now = 25 * 60 * 60_000;
    const requests: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        const request = url.replace("http://sidecar", "");
        requests.push(request);
        assert.ok(init?.signal instanceof AbortSignal, "every admitted runtime request remains bounded");

        let body: unknown;
        if (request === "/status") {
            body = { phoneID: "p1" };
        } else if (request.includes("folder=inbox")) {
            body = [conv("gate", "1", now)];
        } else if (request.includes("folder=archive")) {
            body = [];
        } else if (request.startsWith("/conversations/gate/messages?")) {
            body = { messages: [message("1", "gate")] };
        } else {
            assert.fail(`unexpected fake sidecar request: ${request}`);
        }
        return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as typeof fetch;
    const reconciler = new RcsReconciler({
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => true },
        cache,
        logger: silent,
        enabled: () => configService.get().rcsEnabled,
        reconcileEnabled: () => configService.get().rcsReconcileEnabled,
        discoveryMinutes: () => configService.get().rcsDiscoveryMinutes,
        fetchImpl,
        now: () => now,
        tickMs: 60_000,
        requestTimeoutMs: 50
    });

    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const intervalRegistrations: Array<{ callback: (...args: unknown[]) => void; delay?: number }> = [];
    const clearedTimers: unknown[] = [];
    let unrefCalls = 0;
    const fakeTimer = {
        unref: () => {
            unrefCalls += 1;
        }
    } as NodeJS.Timeout;
    globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number) => {
        intervalRegistrations.push({ callback, delay });
        return fakeTimer;
    }) as typeof globalThis.setInterval;
    globalThis.clearInterval = ((timer: NodeJS.Timeout | string | number | undefined) => {
        clearedTimers.push(timer);
    }) as typeof globalThis.clearInterval;

    try {
        assert.equal(configService.get().rcsReconcileEnabled, false, "an alias-only row leaves the runtime gate off");
        assert.equal(configService.get().rcs_reconcile_enabled, true, "the healthy legacy projection remains exact");

        reconciler.start();
        assert.equal(intervalRegistrations.length, 1, "startup registers one active tick timer");
        assert.equal(intervalRegistrations[0]?.delay, 60_000, "the tick timer keeps its fixed cadence");
        assert.equal(unrefCalls, 1, "the active timer is detached from process lifetime");
        assert.deepEqual(clearedTimers, []);
        assert.equal(requests.length, 0, "starting the timer does not perform an immediate sidecar request");

        await reconciler.tick();
        assert.equal(requests.length, 0, "the legacy alias cannot admit a runtime reconcile pass");
        assert.deepEqual(cache.listConversations(), [], "the rejected pass writes no conversations");
        assert.equal(cache.countMessages(), 0, "the rejected pass writes no messages");
        assert.deepEqual(cache.listSyncStates(), [], "the rejected pass writes no reconciliation state");

        const enabled = await configService.update({
            rcsReconcileEnabled: true,
            rcs_reconcile_enabled: undefined
        });
        assert.equal(enabled.rcsReconcileEnabled, true, "the save commits the canonical runtime gate");
        assert.equal(Object.hasOwn(enabled, "rcs_reconcile_enabled"), false, "the save durably deletes the alias");
        assert.deepEqual(configEvents, [["rcsReconcileEnabled", "rcs_reconcile_enabled"]]);
        assert.equal(requests.length, 0, "the config commit performs no immediate sidecar request");
        assert.deepEqual(cache.listConversations(), [], "the config commit performs no cache write");
        assert.equal(intervalRegistrations.length, 1, "the config commit does not replace the active timer");
        assert.deepEqual(clearedTimers, [], "the config commit does not clear the active timer");

        await reconciler.tick();
        assert.deepEqual(requests, [
            "/status",
            "/conversations?count=100&folder=inbox",
            "/conversations?count=100&folder=archive",
            "/conversations/gate/messages?count=50"
        ]);
        assert.equal(
            cache.getConversation("gate")?.conversationID,
            "gate",
            "the admitted pass stores the conversation"
        );
        assert.equal(cache.getMessage("1")?.text, "body 1", "the admitted pass stores its bounded fake message");
        assert.equal(cache.getSyncState("gate")?.convLatestId, "1", "the admitted pass stores discovery state");
        assert.equal(cache.getSyncState("gate")?.outcome, "clean", "the admitted fake pass completes cleanly");
        assert.equal(intervalRegistrations.length, 1, "the admitted pass still uses the original timer registration");
        assert.deepEqual(clearedTimers, [], "the timer remains active after the admitted pass");

        requests.length = 0;
        const disabled = await configService.update({ rcsReconcileEnabled: false });
        assert.equal(disabled.rcsReconcileEnabled, false, "the later save closes the canonical admission gate");
        assert.deepEqual(configEvents, [["rcsReconcileEnabled", "rcs_reconcile_enabled"], ["rcsReconcileEnabled"]]);
        assert.equal(requests.length, 0, "disabling causes no immediate sidecar request");

        // This checks only admission of a new pass. It intentionally makes no cancellation claim
        // about a pass that was already accepted before the flag changed.
        await reconciler.tick();
        assert.equal(requests.length, 0, "the disabled canonical gate rejects the next explicit tick");
        assert.equal(cache.countMessages(), 1, "disabling does not rewrite the completed pass's cache result");
        assert.equal(intervalRegistrations.length, 1, "disabling does not replace the active timer");
        assert.deepEqual(clearedTimers, [], "disabling leaves timer ownership to lifecycle shutdown");
    } finally {
        try {
            reconciler.stop();
        } finally {
            globalThis.setInterval = realSetInterval;
            globalThis.clearInterval = realClearInterval;
            cache.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }

    assert.deepEqual(clearedTimers, [fakeTimer], "lifecycle shutdown clears the intercepted timer exactly once");
});

test("the reconciler does NOTHING while its flag is off", async () => {
    const h = harness({ routes: { "/status": { phoneID: "p1" } }, reconcileEnabled: false });
    try {
        await h.rec.tick();
        assert.deepEqual(h.calls, [], "flag off must mean zero sidecar traffic — this is the rollback path");
    } finally {
        h.cleanup();
    }
});

test("the reconciler does nothing while rcs is disabled or the sidecar is down", async () => {
    for (const opts of [{ enabled: false }, { running: false }]) {
        const h = harness({ routes: { "/status": { phoneID: "p1" } }, ...opts });
        try {
            await h.rec.tick();
            assert.deepEqual(h.calls, []);
        } finally {
            h.cleanup();
        }
    }
});

test("THE ACCEPTANCE CASE: a conversation with a live snippet and zero stored messages is recovered", async () => {
    // This is prod's conversations 39 and 208 exactly — they have no rcs_sync_state row at all,
    // so a gate written as `state.hwMsgId === 0` would read undefined and skip them forever.
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("39", "749")],
            "folder=archive": [],
            "/conversations/39/messages": { messages: [message("748", "39"), message("749", "39")] }
        }
    });
    try {
        assert.equal(h.store.countMessages("39"), 0, "starts empty, like prod");
        await h.rec.tick();
        assert.equal(h.store.countMessages("39"), 2, "the empty conversation is populated");
        assert.equal(h.store.getMessage("749")?.text, "body 749");
        assert.deepEqual(h.recovered.map(r => r.id).sort(), ["748", "749"], "and each recovered message is fanned out");
        const st = h.store.getSyncState("39");
        assert.equal(st?.outcome, "clean");
        assert.equal(st?.hwMsgId, 749, "the watermark now reflects what we actually hold");
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler rejects malformed reactions before recovery persistence", async () => {
    const capture = captureLogger();
    const privateCanary = "PRIVATE_RECOVERY_REACTION_CANARY";
    const attachment = {
        mediaID: "media-500",
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
        decryptionKey: "a2V5"
    };
    const malformedReaction = { emoji: "🔥" } as Record<string, unknown>;
    Object.defineProperty(malformedReaction, "sender", {
        enumerable: true,
        get: () => {
            throw new Error(privateCanary);
        }
    });
    const malformed = message("500", "c1", {
        attachments: [attachment],
        reactions: [
            { emoji: "👍", sender: "+15550001" },
            malformedReaction as unknown as { emoji: string; sender: string }
        ]
    });
    const valid = message("500", "c1", {
        attachments: [attachment],
        reactions: [{ emoji: "👍", sender: "+15550001" }]
    });
    let pageCalls = 0;
    const h = harness({
        logger: capture.logger,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": () => ({ messages: [pageCalls++ === 0 ? malformed : valid] })
        }
    });

    try {
        await h.rec.tick();
        assert.equal(h.store.getMessage("500"), undefined, "an invalid later reaction cannot commit the core message");
        assert.deepEqual(h.store.getReactions("500"), []);
        assert.deepEqual(h.store.listIngestedSince(0), []);
        assert.deepEqual(h.recovered, []);
        assert.deepEqual(h.prefetched, []);
        assert.equal(h.store.getSyncState("c1")?.outcome, "error", "the message remains retryable");
        assert.equal(
            JSON.stringify(capture.calls).includes(privateCanary),
            false,
            "accessor prose is never evaluated or logged"
        );

        h.setNow(1_031_000);
        await h.rec.tick();
        assert.equal(h.store.getMessage("500")?.text, "body 500");
        assert.deepEqual(h.store.getReactions("500"), [{ emoji: "👍", sender: "+15550001" }]);
        assert.deepEqual(
            h.store.listIngestedSince(0).map(row => row.msgId),
            ["500"]
        );
        assert.deepEqual(h.recovered, [{ id: "500", isNew: true }]);
        assert.deepEqual(h.prefetched, ["media-500"]);
        assert.equal(pageCalls, 2);
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler rejects malformed recovery page envelopes before cursor and watermark authority", async () => {
    const capture = captureLogger();
    const privateCanary = "PRIVATE_RECOVERY_PAGE_ACCESSOR_CANARY";
    const sparseMessages = new Array<RcsSidecarMessage>(1);
    const accessorCursor: Record<string, unknown> = { messages: [] };
    Object.defineProperty(accessorCursor, "cursor", {
        enumerable: true,
        get: () => {
            throw new Error(privateCanary);
        }
    });
    const validPage: Record<string, unknown> = { messages: [message("500", "c1")] };
    Object.defineProperty(validPage, "futureField", {
        enumerable: true,
        get: () => {
            throw new Error("an additive accessor must not be evaluated");
        }
    });
    const pages: unknown[] = [
        {},
        { messages: sparseMessages },
        accessorCursor,
        { messages: [], cursor: "next-page" },
        validPage
    ];
    let pageCalls = 0;
    const h = harness({
        logger: capture.logger,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": () => pages[pageCalls++]
        }
    });
    h.store.advanceWatermark("c1", "100", 1_000, "p1");

    try {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            await h.rec.tick();
            const state = h.store.getSyncState("c1");
            assert.equal(state?.outcome, "error", `malformed page ${attempt} remains retryable`);
            assert.equal(state?.hwMsgId, 100, `malformed page ${attempt} cannot advance the watermark`);
            assert.equal(state?.gapCursor, null, `malformed page ${attempt} cannot acquire cursor authority`);
            assert.equal(h.store.countMessages("c1"), 0);
            assert.deepEqual(h.recovered, []);
            assert.deepEqual(h.prefetched, []);
            h.setNow(state!.nextAttemptAt + 1);
        }

        await h.rec.tick();
        assert.equal(pageCalls, 5, "a valid empty page with a cursor continues to the next page");
        assert.equal(h.store.getMessage("500")?.text, "body 500");
        assert.equal(h.store.getSyncState("c1")?.outcome, "clean");
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 500);
        assert.deepEqual(h.recovered, [{ id: "500", isNew: true }]);
        assert.doesNotMatch(JSON.stringify(capture.calls), new RegExp(privateCanary));
    } finally {
        h.cleanup();
    }
});

test("a conversation whose latestMessageID matches the watermark is NOT swept", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "100")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [] }
        }
    });
    try {
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, now: 1_000_000, deep: true });
        await h.rec.tick();
        assert.equal(
            h.calls.some(c => c.includes("/conversations/c1/messages")),
            false,
            "a current conversation costs zero phone round-trips"
        );
    } finally {
        h.cleanup();
    }
});

test("a CAPPED sweep does not advance the watermark", async () => {
    // The core safety property: only a sweep that proved contiguity may move the mark. A capped
    // walk read a lot and proved nothing, so the next sweep must re-cover the same ground.
    let page = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "9999")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                // Always new messages, always a next cursor → the walk can never reach a stop
                // condition and must hit the page cap.
                return {
                    messages: [message(String(1000 + page * 2), "c1"), message(String(1001 + page * 2), "c1")],
                    cursor: `cur-${page}`
                };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "capped");
        assert.equal(st?.hwMsgId, 50, "a capped sweep must leave the watermark exactly where it was");
        assert.ok(h.store.countMessages("c1") > 0, "…while still keeping every message it did recover");
    } finally {
        h.cleanup();
    }
});

test("a failing sweep backs off, records the error, and stays retryable forever", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": Object.assign(new Error("phone offline"), {
                code: "ECONNREFUSED"
            })
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "error");
        assert.equal(st?.attempts, 1);
        assert.equal(st?.lastError, "code=ECONNREFUSED");
        assert.ok(st!.nextAttemptAt > 1_000_000, "backoff is set");
        assert.equal(st?.hwMsgId, 50, "a failed sweep must not advance the watermark either");

        // Still inside the backoff window: skipped, not retried.
        const before = h.calls.length;
        await h.rec.tick();
        assert.equal(
            h.calls.slice(before).some(c => c.includes("/conversations/c1/messages")),
            false,
            "backoff is honoured"
        );

        // …and it becomes eligible again. There is no terminal state — the whole point.
        h.setNow(st!.nextAttemptAt + 1);
        const before2 = h.calls.length;
        await h.rec.tick();
        assert.ok(
            h.calls.slice(before2).some(c => c.includes("/conversations/c1/messages")),
            "after the backoff it is retried — nothing here is ever permanently given up on"
        );
    } finally {
        h.cleanup();
    }
});

test("reconciler retry and sweep logs omit private prose, request paths, ids, tokens, and fake codes", async () => {
    const privateConversation = "PRIVATE_CONVERSATION_CANARY";
    const privateMessageId = "8765432101234";
    const transientError = Object.assign(
        new SidecarHttpError(
            502,
            `/conversations/${privateConversation}/messages?cursor=url-token-canary`,
            PRIVATE_LOG_CANARY
        ),
        { code: "PRIVATE_MESSAGE_CANARY" }
    );
    const sweepError = Object.assign(new Error(PRIVATE_LOG_CANARY), {
        code: "PRIVATE_MESSAGE_CANARY",
        status: 418
    });
    const captured = captureLogger();
    const h = harness({
        now: 2 * 24 * 60 * 60_000,
        logger: captured.logger,
        routes: {
            "/status": { phoneID: "PRIVATE_PHONE_CANARY" },
            "folder=inbox": [conv(privateConversation, privateMessageId)],
            "folder=archive": transientError,
            [`/conversations/${privateConversation}/messages`]: sweepError
        }
    });

    try {
        await h.rec.tick();
        assert.equal(h.store.getSyncState(privateConversation)?.lastError, "status=418");
    } finally {
        h.cleanup();
    }

    const reachedLogger = JSON.stringify(captured.calls);
    assert.match(reachedLogger, /transient sidecar request failed; retrying once; status=502/);
    assert.match(reachedLogger, /archive discovery failed; retrying next tick; status=502/);
    assert.match(reachedLogger, /sweep failed; attempt=1 cooldown=0; status=418/);
    assert.doesNotMatch(
        reachedLogger,
        /violet otter|alice|private\.txt|private\.example|url-token-canary|bearer-token-canary|PRIVATE_MESSAGE_CANARY|PRIVATE_CONVERSATION_CANARY|PRIVATE_PHONE_CANARY|8765432101234/
    );
    assert.ok(
        captured.calls.every(call => call.args.length === 1),
        "Logger receives only one reviewed string"
    );
});

test("RcsReconciler leaves a failed recovery member retryable before watermark or cursor authority", async () => {
    const privateConversation = "PRIVATE_CONVERSATION_CANARY";
    const firstMessageId = "8765432101234";
    const secondMessageId = "8765432101235";
    const initialWatermark = "8765432101200";
    const gapCursor = "PRIVATE_GAP_CURSOR_CANARY";
    const phoneId = "PRIVATE_PHONE_CANARY";
    const cacheError = Object.assign(new Error(PRIVATE_LOG_CANARY), {
        code: "PRIVATE_MESSAGE_CANARY",
        errno: -5
    });
    const captured = captureLogger();
    const h = harness({
        logger: captured.logger,
        routes: {
            "/status": { phoneID: phoneId },
            "folder=inbox": [conv(privateConversation, secondMessageId)],
            "folder=archive": [],
            [`/conversations/${privateConversation}/messages`]: {
                messages: [message(firstMessageId, privateConversation), message(secondMessageId, privateConversation)]
            }
        }
    });
    h.store.advanceWatermark(privateConversation, initialWatermark, 1_000, phoneId);
    h.store.recordProbe(privateConversation, secondMessageId, 2_000, phoneId);
    h.store.recordSweep(privateConversation, {
        outcome: "capped",
        now: 999_000,
        nextAttemptAt: 0,
        gapCursor
    });
    const realUpsert = h.store.upsertMessageFromSweep.bind(h.store);
    let rejectFirstMessage = true;
    h.store.upsertMessageFromSweep = msg => {
        if (rejectFirstMessage && msg.messageID === firstMessageId) throw cacheError;
        return realUpsert(msg);
    };

    try {
        await h.rec.tick();
        const failedState = h.store.getSyncState(privateConversation);
        assert.equal(failedState?.outcome, "error");
        assert.equal(failedState?.hwMsgId, Number(initialWatermark));
        assert.equal(failedState?.gapCursor, gapCursor);
        assert.equal(h.store.getMessage(firstMessageId), undefined);
        assert.equal(h.store.getMessage(secondMessageId), undefined, "later page members stop after rejection");
        assert.equal(h.recovered.length, 0, "a rejected page fans out no recovered messages");

        rejectFirstMessage = false;
        h.setNow(failedState!.nextAttemptAt + 1);
        await h.rec.tick();

        const pageCursors = h.calls
            .filter(call => call.includes(`/conversations/${privateConversation}/messages`))
            .map(call => new URL(call, "http://sidecar").searchParams.get("cursor"));
        assert.deepEqual(pageCursors, [gapCursor, gapCursor]);
        assert.equal(h.store.getMessage(firstMessageId)?.text, `body ${firstMessageId}`);
        assert.equal(h.store.getMessage(secondMessageId)?.text, `body ${secondMessageId}`);
        assert.equal(h.store.getSyncState(privateConversation)?.outcome, "clean");
        assert.equal(h.store.getSyncState(privateConversation)?.hwMsgId, Number(secondMessageId));
        assert.equal(h.store.getSyncState(privateConversation)?.gapCursor, null);
        assert.deepEqual(
            h.recovered.map(item => item.id),
            [firstMessageId, secondMessageId]
        );
    } finally {
        h.store.close();
        h.cleanup();
    }

    const reachedLogger = JSON.stringify(captured.calls);
    assert.match(reachedLogger, /ingest failed; errno=-5/);
    assert.match(reachedLogger, /sweep failed; attempt=1 cooldown=0; errno=-5/);
    assert.match(reachedLogger, /sweep completed; reason=id-ahead pages=1 stored=2 outcome=clean/);
    assert.doesNotMatch(
        reachedLogger,
        /violet otter|alice|private\.txt|private\.example|url-token-canary|bearer-token-canary|PRIVATE_MESSAGE_CANARY|PRIVATE_CONVERSATION_CANARY|PRIVATE_PHONE_CANARY|PRIVATE_GAP_CURSOR_CANARY|8765432101(200|23[45])/
    );
    assert.ok(
        captured.calls.every(call => call.args.length === 1),
        "Logger receives only reviewed strings"
    );
});

test("a wedged page aborts and does not stall the reconciler forever", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": "HANG"
        }
    });
    try {
        const t0 = Date.now();
        await h.rec.tick();
        assert.ok(Date.now() - t0 < 5000, "the tick returned rather than hanging");
        assert.equal(h.store.getSyncState("c1")?.outcome, "error");
        assert.equal(h.rec.sweeping, false, "the sweep lock is released, so later ticks still run");
    } finally {
        h.cleanup();
    }
});

test("a changed phone identity resets every watermark", async () => {
    // A re-pair gives a whole new message-id space. Keeping the old high numbers would suppress
    // sweeps for every conversation under a stale, meaningless watermark.
    let phone = "PRIVATE_PHONE_OLD";
    const captured = captureLogger();
    const h = harness({
        logger: captured.logger,
        routes: {
            "/status": () => ({ phoneID: phone }),
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        h.store.advanceWatermark("c1", "900", 10, phone);
        await h.rec.tick(); // learns the first phone
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 900, "same phone: watermark stands");

        phone = "PRIVATE_PHONE_NEW"; // re-paired
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 0, "a new phone resets the watermark rather than comparing incomparable ids");
        assert.equal(st?.phoneId, "PRIVATE_PHONE_NEW");
        const reachedLogger = JSON.stringify(captured.calls);
        assert.match(reachedLogger, /phone identity changed; resetting every watermark/);
        assert.doesNotMatch(reachedLogger, /PRIVATE_PHONE_(?:OLD|NEW)/);
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler clears persisted old-phone sweep authority on its first post-restart identity", async () => {
    const oldPhone = "PRIVATE_RESTART_OLD_PHONE";
    const newPhone = "PRIVATE_RESTART_NEW_PHONE";
    const oldGapCursor = "PRIVATE_RESTART_OLD_GAP_CURSOR";
    const backwardCursor = "PRIVATE_RESTART_BACKWARD_CURSOR";
    const oldRetryAt = 9_999_999;
    const captured = captureLogger();
    const h = harness({
        logger: captured.logger,
        routes: {
            "/status": { phoneID: newPhone },
            "folder=inbox": [conv("restart-gap", "5")],
            "folder=archive": [],
            "/conversations/restart-gap/messages": new Error("recovery remains retryable")
        }
    });
    try {
        h.store.advanceWatermark("restart-gap", "900", 9_000, oldPhone);
        h.store.recordProbe("restart-gap", "900", 9_000, oldPhone);
        h.store.recordSweep("restart-gap", {
            outcome: "clean",
            now: 800_000,
            newMax: 900,
            newMaxTsMs: 9_000,
            deep: true
        });
        h.store.recordSweep("restart-gap", {
            outcome: "cooldown",
            now: 900_000,
            attempts: 7,
            nextAttemptAt: oldRetryAt,
            error: "PRIVATE_RESTART_OLD_ERROR",
            gapCursor: oldGapCursor
        });
        h.store.setCursor("restart-gap", backwardCursor, false);
        h.store.upsertMessage(message("800", "restart-gap"));

        await h.rec.tick();

        const state = h.store.getSyncState("restart-gap");
        assert.equal(state?.hwMsgId, 0, "the old phone's high watermark cannot suppress the new phone's tip");
        assert.equal(state?.hwTsMs, 0);
        assert.equal(state?.phoneId, newPhone, "the persisted identity changes before discovery and recovery");
        assert.equal(state?.convLatestId, "5", "the new phone's discovery still commits after reset");
        assert.equal(
            state?.outcome,
            "error",
            "failed recovery remains retryable rather than restoring stale authority"
        );
        assert.equal(state?.attempts, 1, "only the fresh new-phone failure contributes an attempt");
        assert.notEqual(state?.nextAttemptAt, oldRetryAt, "the old phone's cooldown cannot postpone recovery");
        assert.equal(state?.deepSweptAt, 0, "the old phone's deep-sweep timestamp loses authority");
        assert.equal(state?.gapCursor, null, "a new-phone failure cannot retain the old opaque cursor");
        assert.doesNotMatch(state?.lastError ?? "", /PRIVATE_RESTART_OLD_ERROR/);
        const recoveryCall = h.calls.find(call => call.includes("/conversations/restart-gap/messages"));
        assert.ok(recoveryCall, "the first new-phone pass runs despite the persisted cooldown");
        assert.equal(new URL(recoveryCall, "http://sidecar").searchParams.get("cursor"), null);
        assert.deepEqual(
            h.store.getCursor("restart-gap"),
            {
                cursor: backwardCursor,
                backfilledComplete: false
            },
            "backward-history cursor state belongs to a separate process and remains intact"
        );
        assert.equal(h.store.getMessage("800")?.conversationID, "restart-gap", "cached messages remain intact");
        assert.match(JSON.stringify(captured.calls), /phone identity changed; resetting every watermark/);
        assert.doesNotMatch(
            JSON.stringify(captured.calls),
            /PRIVATE_RESTART_(?:OLD|NEW)_PHONE|PRIVATE_RESTART_OLD_(?:GAP_CURSOR|ERROR)/
        );
    } finally {
        h.store.close();
        h.cleanup();
    }
});

test("RcsReconciler bounds status phone identity before watermark authority", async () => {
    const acceptedPhoneId = "猫".repeat(256);
    const replacementPhoneId = "+new.身份";
    let statusBody: unknown = { phoneID: acceptedPhoneId };
    let rejectRecoveryPages = false;
    const h = harness({
        routes: {
            "/status": () => statusBody,
            "folder=inbox": [conv("c1", "900")],
            "folder=archive": [],
            "/conversations/c1/messages": () =>
                rejectRecoveryPages
                    ? new Error("replacement recovery unavailable")
                    : { messages: [message("900", "c1")] },
            "/conversations/known-gap/messages": { messages: [message("5", "known-gap")] }
        }
    });
    try {
        await h.rec.tick();
        assert.equal(h.store.getSyncState("c1")?.phoneId, acceptedPhoneId, "an exact-limit Unicode id is admitted");
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 900);

        h.store.recordProbe("known-gap", "5", 1_000, acceptedPhoneId);
        for (const malformedStatus of [
            {},
            { phoneID: 17 },
            { phoneID: "contains a space" },
            { phoneID: "A".repeat(257) }
        ]) {
            statusBody = malformedStatus;
            await h.rec.tick();
            const state = h.store.getSyncState("c1");
            assert.equal(state?.hwMsgId, 900, "an invalid identity cannot reset an established watermark");
            assert.equal(state?.phoneId, acceptedPhoneId, "an invalid identity is never persisted");
        }
        assert.equal(h.store.getMessage("5")?.conversationID, "known-gap", "unknown identity still allows recovery");

        statusBody = { phoneID: replacementPhoneId };
        rejectRecoveryPages = true;
        await h.rec.tick();

        const resetState = h.store.getSyncState("c1");
        assert.equal(resetState?.hwMsgId, 0, "a later valid identity still resets the old phone's watermark");
        assert.equal(resetState?.phoneId, replacementPhoneId, "the valid replacement becomes authoritative");
    } finally {
        h.store.close();
        h.cleanup();
    }
});

test("push throttling is a hard stop, not a backoff", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.rec.setThrottled(true);
        await h.rec.tick();
        assert.deepEqual(h.calls, [], "while Google is throttling us we make zero requests");

        h.rec.setThrottled(false);
        await h.rec.tick();
        assert.ok(h.calls.length > 0, "and resume cleanly afterwards");
    } finally {
        h.cleanup();
    }
});

test("a sweep never regresses a message the live stream already advanced", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [message("500", "c1", { status: "sent", statusRaw: "OUTGOING_COMPLETE" })]
            }
        }
    });
    try {
        // The live stream already told us this was read.
        h.store.upsertMessage(message("500", "c1", { status: "read", statusRaw: "OUTGOING_DISPLAYED" }));
        h.store.advanceWatermark("c1", "400", 10, "p1");
        await h.rec.tick();
        assert.equal(h.store.getMessage("500")?.status, "read", "a recovery must never make a read receipt disappear");
    } finally {
        h.cleanup();
    }
});

test("overlapping ticks cannot run concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const h = harness({
        routes: {
            "/status": () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                inFlight -= 1;
                return { phoneID: "p1" };
            },
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        await Promise.all([h.rec.tick(), h.rec.tick(), h.rec.tick()]);
        assert.equal(maxInFlight, 1, "the #sweeping lock serialises passes");
    } finally {
        h.cleanup();
    }
});

test("pause waits for an accepted sweep and a late pre-pause page cannot repopulate a cleared cache", async () => {
    let pageRequested!: () => void;
    const pageStarted = new Promise<void>(resolve => {
        pageRequested = resolve;
    });
    let releasePage!: (body: { messages: RcsSidecarMessage[] }) => void;
    const heldPage = new Promise<{ messages: RcsSidecarMessage[] }>(resolve => {
        releasePage = resolve;
    });
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("held", "2")],
            "/conversations/held/messages": () => {
                pageRequested();
                return heldPage;
            }
        }
    });
    try {
        const tick = h.rec.tick();
        await pageStarted;

        let pauseSettled = false;
        const pausing = h.rec.pauseAndDrain(1_000).then(drained => {
            pauseSettled = true;
            return drained;
        });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(pauseSettled, false, "cleanup must wait for a sweep that was already accepted");

        releasePage({ messages: [message("2", "held")] });
        assert.equal(await pausing, true);
        await tick;
        assert.equal(h.store.getMessage("2"), undefined, "the stale page must not write after the pause barrier");

        h.store.clearForUnpair();
        h.rec.resumeReconciliation();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(h.store.getMessage("2"), undefined, "resuming must not revive work from the prior generation");
    } finally {
        h.cleanup();
    }
});

test("a sweep never resurrects a deleted message", async () => {
    // libgm's MESSAGE_DELETED (status 300) falls into shortStatus's `>= 100 -> received` bucket,
    // so a tombstone arrives looking like an ordinary received message with empty text. The phone
    // re-emits tombstones during a resync; inserting one we never had would materialise a blank
    // bubble as the visible result of a "recovery".
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "600")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [message("599", "c1", { statusRaw: "MESSAGE_DELETED", text: "" }), message("600", "c1")]
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "500", 10, "p1");
        await h.rec.tick();
        assert.equal(h.store.getMessage("599"), undefined, "the tombstone must NOT be stored");
        assert.ok(h.store.getMessage("600"), "…while the real message beside it still is");
        assert.deepEqual(
            h.recovered.map(r => r.id),
            ["600"],
            "and only the real one is fanned out"
        );
    } finally {
        h.cleanup();
    }
});

// ---- regressions found by the adversarial review (each was reproduced before being fixed) ----

/**
 * `capped` WAS A FIXPOINT. The watermark deliberately does not advance on capped, so every input
 * to the gate was byte-identical next tick and the same full-cost 6-page walk was re-issued every
 * 60s forever, inserting nothing after the first pass. Measured before the fix: 6 page fetches per
 * tick, for 10 ticks, hwMsgId frozen at 50, attempts 0, nextAttemptAt 0.
 *
 * Worse than the waste: a permanently-capped conversation never leaves the never-swept ordering
 * class, so it holds a sweep slot indefinitely and STARVES every other conversation — the same
 * permanent-skip failure as setCursor(convId, null, true), reached through queue starvation.
 */
test("a capped sweep resumes instead of restarting, and backs off so it cannot spin", async () => {
    // A history far larger than SWEEP_MAX_MESSAGES, served as an endless cursor chain.
    let page = 0;
    const seenCursors: (string | null)[] = [];
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "99999")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                return {
                    messages: [message(String(2000 + page * 2), "c1"), message(String(2001 + page * 2), "c1")],
                    cursor: `cur-${page}`
                };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");

        await h.rec.tick();
        const first = h.store.getSyncState("c1");
        assert.equal(first?.outcome, "capped");
        assert.equal(first?.hwMsgId, 50, "capped still never advances the watermark");
        assert.ok(first?.gapCursor, "…but it records WHERE to resume");
        assert.ok(first!.nextAttemptAt > 1_000_000, "…and backs off rather than re-issuing next tick");
        const pagesAfterFirst = page;

        // Immediately after: the backoff holds, so the conversation is skipped entirely.
        await h.rec.tick();
        assert.equal(page, pagesAfterFirst, "no page fetches at all while the backoff holds");

        // After the backoff, it RESUMES from the stored cursor rather than restarting at the head.
        seenCursors.length = 0;
        h.setNow(first!.nextAttemptAt + 1);
        const before = h.calls.length;
        await h.rec.tick();
        const resumedCalls = h.calls.slice(before).filter(c => c.includes("/conversations/c1/messages"));
        assert.ok(resumedCalls.length > 0, "it does become eligible again");
        assert.ok(
            resumedCalls[0]!.includes("cursor="),
            "the first request of the resumed walk carries the stored cursor — it does NOT restart at the head"
        );
    } finally {
        h.cleanup();
    }
});

/**
 * THE 24h BACKSTOP WAS AN UNBOUNDED WALK. A deep sweep ignores the watermark, which makes
 * pageMeetsWatermark's `n <= 0` unsatisfiable — so it could only ever stop at end-of-history,
 * turning the routine daily re-check of a long conversation into a 300-message re-page.
 */
test("the 24h deep-sweep backstop reads ONE page, not the whole history", async () => {
    let pages = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "100")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                pages += 1;
                return { messages: [message(String(90 + pages), "c1")], cursor: `cur-${pages}` };
            }
        }
    });
    try {
        // Perfectly current by every currency test, but overdue for the backstop.
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 0 });
        h.setNow(25 * 60 * 60_000);

        await h.rec.tick();
        assert.equal(pages, 1, "the daily backstop costs exactly one page per conversation");
        assert.equal(h.store.getSyncState("c1")?.deepSweptAt, 25 * 60 * 60_000, "and consumes the interval");
    } finally {
        h.cleanup();
    }
});

/**
 * AN EMPTY PAGE CARRYING A NEXT CURSOR ENDED THE SWEEP AS `clean`, advancing the watermark over
 * ground that was never read. Google can return an empty page mid-walk; end-of-history is the
 * ABSENT CURSOR alone.
 */
test("an empty page with a next cursor is not end-of-history", async () => {
    let page = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "600")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                // page 1: EMPTY but with a cursor. page 2: the real messages.
                if (page === 1) return { messages: [], cursor: "cur-1" };
                return { messages: [message("600", "c1")] };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "500", 10, "p1");
        await h.rec.tick();
        assert.ok(page >= 2, "the walk continued past the empty page instead of declaring victory");
        assert.ok(h.store.getMessage("600"), "…and found the message that was behind it");
    } finally {
        h.cleanup();
    }
});

/**
 * THE PUSH-THROTTLE LATCH HAD NO EXPIRY. PUSH_THROTTLE_ENDED arrives over the same NDJSON stream
 * that drops lines under load (a 256-slot per-subscriber buffer), and a stream reconnect cannot
 * re-deliver it. A missed _ENDED disabled the reconciler for the life of the process, silently —
 * a give-up with no expiry, which is the precise failure this layer exists to remove.
 */
test("a push-throttle latch whose ENDED was dropped expires by itself", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.rec.setThrottled(true);
        await h.rec.tick();
        assert.deepEqual(h.calls, [], "while throttled we make no requests at all");

        // _ENDED never arrives. Half an hour later the latch must let go on its own.
        h.setNow(1_000_000 + 31 * 60_000);
        await h.rec.tick();
        assert.ok(h.calls.length > 0, "the latch expired rather than disabling recovery forever");
    } finally {
        h.cleanup();
    }
});

test("an UNREACHABLE latestMessageID does not make `clean` a fixpoint", async () => {
    // PROD BUG (convs 9, 38, 771). The phone reported latestMessageID 14871, but the message list
    // never returned that id — only 14870. So every tick: gate says id-ahead -> sweep -> walk the
    // whole thread -> store nothing -> report clean -> watermark stops at 14870 -> gate inputs are
    // identical next tick. Those three re-swept every 60s for 45 minutes and, at 3 sweeps per
    // tick, consumed the ENTIRE per-tick budget while recovering nothing.
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "/conversations?": [conv("c1", "14871", 5000)],
            // End of history (no cursor) and the claimed id is absent — a deleted message or an
            // event type the sidecar drops.
            "/messages": { messages: [message("14870", "c1")] }
        }
    });
    try {
        const msgCalls = () => h.calls.filter(c => c.includes("/messages")).length;

        await h.rec.tick();
        assert.equal(msgCalls(), 1, "tick 1 sweeps: never-swept");
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 14870, "advances only to the id it SAW");

        // Tick 2 is the one that used to spin. It re-walks, stores nothing, reaches ground — and
        // that proof is what licenses the leap to the phone's claim.
        await h.rec.tick();
        assert.equal(msgCalls(), 2, "tick 2 re-sweeps once, because the gate is still unsatisfied");
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "clean");
        assert.equal(st?.hwMsgId, 14871, "watermark leaps to the unreachable claim once ground is proven");
        assert.ok((st?.hwTsMs ?? 0) >= 5000, "hw_ts_ms must rise with it or the degraded gate spins instead");

        // THE ASSERTION THAT FAILS WITHOUT THE FIX: the third tick must be silent.
        await h.rec.tick();
        assert.equal(msgCalls(), 2, "tick 3 must issue NO sweep — the fixpoint is broken");

        assert.equal(h.recovered.length, 1, "exactly one message was ever recovered; the rest was spin");
    } finally {
        h.cleanup();
    }
});

// ---------------------------------------------------------------------------
// Pass isolation (audit 2026-07-30). Discovery is the slowest, most
// failure-prone request in the system, and its awaits used to be unguarded — so
// ONE 502 discarded the identity check, discovery AND every sweep for that tick.
// Prod showed exactly that: zero sweep lines on every tick logging `pass failed`.
// ---------------------------------------------------------------------------

test("a /status failure does NOT abort the pass — sweeps still run", async () => {
    const h = harness({
        routes: {
            "/status": new Error("status boom"),
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "clean", "the sweep ran despite /status failing");
        assert.equal(st?.hwMsgId, 500, "and advanced the watermark");
    } finally {
        h.cleanup();
    }
});

test("an inbox-discovery failure falls back to known conversations instead of killing the tick", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": new Error("discovery 502"),
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        // c1 is already known from a previous run, with a gap to close: we hold up to 50, but the
        // last probe saw the conversation's tip at 500.
        h.store.advanceWatermark("c1", "50", 10, "p1");
        h.store.recordProbe("c1", "500", 20, "p1");
        await h.rec.tick();
        // The fallback path (listSyncStates) must have supplied c1 so the sweep still happened.
        assert.ok(
            h.calls.some(c => c.includes("/conversations/c1/messages")),
            `expected a sweep of the known conversation; calls were ${JSON.stringify(h.calls)}`
        );
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler rejects malformed discovery snapshots before probe and sweep authority", async () => {
    const capture = captureLogger();
    const privateCanary = "PRIVATE_DISCOVERY_SNAPSHOT_CANARY";
    let inboxCalls = 0;
    const validDiscovery = {
        ...conv("valid-discovery", "600"),
        type: "FUTURE_CONVERSATION_TYPE",
        status: "FUTURE_CONVERSATION_STATUS",
        futureField: { compatible: true }
    };
    const h = harness({
        logger: capture.logger,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                if (inboxCalls === 1) {
                    return [
                        conv("partial-discovery-must-not-commit", "700"),
                        { ...conv("invalid-discovery", "800"), name: privateCanary, unread: "false" }
                    ];
                }
                return [validDiscovery];
            },
            "folder=archive": [],
            "/conversations/known/messages": { messages: [message("500", "known")] },
            "/conversations/valid-discovery/messages": { messages: [message("600", "valid-discovery")] }
        }
    });
    h.store.advanceWatermark("known", "100", 1_000, "p1");
    h.store.recordProbe("known", "500", 5_000, "p1");

    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 1);
        assert.equal(h.store.getConversation("partial-discovery-must-not-commit"), undefined);
        assert.equal(h.store.getSyncState("partial-discovery-must-not-commit"), undefined);
        assert.equal(h.store.getConversation("invalid-discovery"), undefined);
        assert.equal(
            h.calls.some(call => call.includes("/conversations/partial-discovery-must-not-commit/messages")),
            false,
            "an invalid snapshot cannot supply sweep candidates"
        );
        assert.equal(h.store.getMessage("500")?.conversationID, "known", "known-conversation fallback still runs");
        assert.doesNotMatch(JSON.stringify(capture.calls), new RegExp(privateCanary));

        await h.rec.tick();
        assert.equal(inboxCalls, 2, "a rejected snapshot does not consume the discovery interval");
        assert.equal(h.store.getConversation("valid-discovery")?.type, "FUTURE_CONVERSATION_TYPE");
        assert.equal(h.store.getSyncState("valid-discovery")?.convLatestId, "600");
        assert.equal(h.store.getMessage("600")?.conversationID, "valid-discovery");
        assert.deepEqual(
            h.recovered.map(item => item.id),
            ["500", "600"]
        );
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler retries a discovery whose conversation snapshot cannot persist", async () => {
    let inboxCalls = 0;
    const firstConversation = "snapshot-first";
    const secondConversation = "snapshot-second";
    const h = harness({
        now: 1_000_000,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                return inboxCalls === 1 ? [] : [conv(firstConversation, "101"), conv(secondConversation, "102")];
            },
            [`/conversations/${firstConversation}/messages`]: { messages: [] },
            [`/conversations/${secondConversation}/messages`]: { messages: [] }
        }
    });

    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 1, "the baseline success establishes a recent discovery cadence");

        const realUpsertConversations = h.store.upsertConversations.bind(h.store);
        let bulkAttempts = 0;
        h.store.upsertConversations = conversations => {
            bulkAttempts += 1;
            if (bulkAttempts === 1) throw new Error("simulated conversation snapshot persistence failure");
            realUpsertConversations(conversations);
        };

        h.rec.hintDiscovery();
        await h.rec.tick();
        assert.equal(inboxCalls, 2, "the hint bypasses the recent cadence");
        assert.equal(h.store.getConversation(firstConversation), undefined);
        assert.equal(h.store.getConversation(secondConversation), undefined);
        assert.equal(h.store.getSyncState(firstConversation), undefined, "probes wait for snapshot commit");
        assert.equal(h.store.getSyncState(secondConversation), undefined);
        assert.equal(
            h.calls.some(call => call.includes(`/conversations/${firstConversation}/messages`)),
            false,
            "a failed snapshot supplies no sweep candidates"
        );

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "the failed commit re-arms the consumed hint for the next tick");
        assert.equal(h.store.getConversation(firstConversation)?.conversationID, firstConversation);
        assert.equal(h.store.getConversation(secondConversation)?.conversationID, secondConversation);
        assert.equal(h.store.getSyncState(firstConversation)?.convLatestId, "101");
        assert.equal(h.store.getSyncState(secondConversation)?.convLatestId, "102");

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "the successful retry consumes the hint and cadence normally");
    } finally {
        h.store.close();
        h.cleanup();
    }
});

test("RcsReconciler re-arms discovery after a probe persistence failure", async () => {
    const privateCanary = "PRIVATE_PROBE_FAILURE_CANARY /Users/alice/rcs.db token=secret";
    const capture = captureLogger();
    let inboxCalls = 0;
    const firstConversation = "probe-first";
    const secondConversation = "probe-second";
    const h = harness({
        now: 1_000_000,
        logger: capture.logger,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                return inboxCalls === 1 ? [] : [conv(firstConversation, "201"), conv(secondConversation, "202")];
            },
            [`/conversations/${firstConversation}/messages`]: { messages: [] },
            [`/conversations/${secondConversation}/messages`]: { messages: [] }
        }
    });

    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 1, "the baseline success establishes a recent cadence timestamp");

        const realRecordProbe = h.store.recordProbe.bind(h.store);
        let probeAttempts = 0;
        h.store.recordProbe = (...args) => {
            probeAttempts += 1;
            if (probeAttempts === 1) {
                throw Object.assign(new Error(privateCanary), { errno: 5 });
            }
            realRecordProbe(...args);
        };

        h.rec.hintDiscovery();
        await h.rec.tick();
        assert.equal(inboxCalls, 2, "the hint bypasses the still-recent cadence");
        assert.equal(h.store.getConversation(firstConversation)?.conversationID, firstConversation);
        assert.equal(h.store.getConversation(secondConversation)?.conversationID, secondConversation);
        assert.equal(h.store.getSyncState(firstConversation), undefined, "the rejected first probe stays absent");
        assert.equal(h.store.getSyncState(secondConversation), undefined, "later probes do not run after failure");
        assert.equal(
            h.calls.some(call => call.includes(`/conversations/${firstConversation}/messages`)),
            false,
            "a folder with incomplete probes supplies no fresh sweep candidates"
        );

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "the failed probe re-arms discovery for the next tick");
        assert.equal(h.store.getSyncState(firstConversation)?.convLatestId, "201");
        assert.equal(h.store.getSyncState(secondConversation)?.convLatestId, "202");
        assert.equal(probeAttempts, 3, "the successful retry records the complete two-probe set");

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "successful probe persistence consumes hint and cadence normally");
    } finally {
        h.store.close();
        h.cleanup();
    }

    const retainedLogs = JSON.stringify(capture.calls);
    assert.match(retainedLogs, /probe write failed; errno=5/);
    assert.match(retainedLogs, /inbox discovery failed; using known conversations; errno=5/);
    assert.doesNotMatch(retainedLogs, /PRIVATE_PROBE_FAILURE_CANARY|alice|rcs\.db|token=secret/);
});

test("RcsReconciler re-arms a failed hint-triggered discovery", async () => {
    let inboxCalls = 0;
    const conversationId = "hint-retry";
    const h = harness({
        now: 1_000_000,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                if (inboxCalls === 1) return [];
                if (inboxCalls === 2) return {};
                return [conv(conversationId, "1")];
            },
            [`/conversations/${conversationId}/messages`]: {
                messages: [message("1", conversationId)]
            }
        }
    });

    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 1, "the first successful discovery establishes a recent cadence timestamp");

        h.rec.hintDiscovery();
        await h.rec.tick();
        assert.equal(inboxCalls, 2, "the hint bypasses the still-recent normal cadence");
        assert.equal(h.store.getConversation(conversationId), undefined, "the malformed response gains no authority");

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "failure re-arms the consumed hint for the immediately following tick");
        assert.equal(h.store.getConversation(conversationId)?.conversationID, conversationId);
        assert.equal(h.store.getMessage("1")?.conversationID, conversationId);

        await h.rec.tick();
        assert.equal(inboxCalls, 3, "the successful retry consumes the hint without changing the clock");
    } finally {
        h.store.close();
        h.cleanup();
    }
});

test("a failed archive discovery does not consume the 24h archive interval", async () => {
    let archiveCalls = 0;
    // Start past the 24h archive interval (it is measured from 0), so the first tick attempts it.
    const start = 2 * 24 * 60 * 60_000;
    const h = harness({
        now: start,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [],
            "folder=archive": () => {
                archiveCalls += 1;
                throw new Error("archive 502");
            }
        }
    });
    try {
        await h.rec.tick();
        assert.equal(archiveCalls, 1, "archive attempted once");
        // Move past the discovery interval but NOWHERE NEAR another 24h. The archive must be
        // retried anyway: the failed attempt must not have banked the timestamp. Before the fix
        // `#lastArchiveAt = now` ran BEFORE the fetch, so one 502 silently disabled archive
        // reconciliation for a full day.
        h.setNow(start + 10 * 60_000);
        await h.rec.tick();
        assert.equal(archiveCalls, 2, "a failed archive discovery is retried, not deferred a full day");
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler bounds native sidecar response bodies and later recovers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-reconciler-body-bound-"));
    const cache = new RcsCacheStore(path.join(dir, "rcs.db"));
    const capture = captureLogger();
    const encoder = new TextEncoder();
    const responseMaxBytes = 4 * 1024;
    const privateCanary = "PRIVATE_RECONCILER_BODY_CANARY_82f1";
    let now = 2 * 24 * 60 * 60_000;

    cache.advanceWatermark("bounded", "100", 1_000, "p1");
    cache.recordProbe("bounded", "500", 5_000, "p1");

    const paddingMarker = "RECONCILER_PADDING_MARKER";
    const exactTemplate = "\uFEFF" + JSON.stringify({ messages: [message("500", "bounded")], padding: paddingMarker });
    const paddingLength = responseMaxBytes - encoder.encode(exactTemplate).length + paddingMarker.length;
    assert.ok(paddingLength >= 0, "the exact-limit fixture has room for additive padding");
    const exactPage = exactTemplate.replace(paddingMarker, "x".repeat(paddingLength));
    assert.equal(encoder.encode(exactPage).length, responseMaxBytes);

    const oversizeBytes = encoder.encode(
        privateCanary + "x".repeat(responseMaxBytes + 1 - encoder.encode(privateCanary).length)
    );
    let declaredReads = 0;
    let declaredCancels = 0;
    let nonSuccessCancels = 0;
    let streamedCancels = 0;
    let unboundedJsonCalls = 0;
    let archiveCalls = 0;
    let pageCalls = 0;
    const recovered: string[] = [];

    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        assert.ok(init?.signal instanceof AbortSignal, `every reconciler request remains bounded: ${url}`);
        if (url.endsWith("/status")) return new Response(JSON.stringify({ phoneID: "p1" }));
        if (url.includes("folder=inbox")) {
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
                headers: new Headers({ "content-length": String(responseMaxBytes + 1) }),
                body,
                json: async () => {
                    unboundedJsonCalls += 1;
                    return [];
                }
            } as unknown as Response;
        }
        if (url.includes("folder=archive")) {
            archiveCalls += 1;
            if (archiveCalls === 1) {
                const body = {
                    cancel() {
                        nonSuccessCancels += 1;
                        return Promise.resolve();
                    }
                } as unknown as ReadableStream<Uint8Array>;
                return { ok: false, status: 400, headers: new Headers(), body } as unknown as Response;
            }
            return new Response("[]");
        }
        if (url.includes("/conversations/bounded/messages")) {
            pageCalls += 1;
            if (pageCalls === 1) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers({ "content-length": "1" }),
                    body: new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(oversizeBytes);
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
            return new Response(exactPage, {
                headers: { "content-length": String(responseMaxBytes) }
            });
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const reconciler = new RcsReconciler({
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => true },
        cache,
        logger: capture.logger,
        enabled: () => true,
        reconcileEnabled: () => true,
        fetchImpl,
        now: () => now,
        responseMaxBytes,
        onRecovered: recoveredMessage => recovered.push(recoveredMessage.messageID)
    });

    try {
        await reconciler.tick();
        assert.equal(declaredReads, 0, "a declared oversized body is rejected before reader creation");
        assert.equal(declaredCancels, 1);
        assert.equal(nonSuccessCancels, 1, "a non-success body is canceled without parsing");
        assert.equal(streamedCancels, 1, "a dishonest streamed body is canceled at cap + 1");
        assert.equal(cache.countMessages("bounded"), 0, "an oversized response has no cache effects");
        assert.equal(cache.getSyncState("bounded")?.outcome, "error", "the sweep remains retryable");

        now = (cache.getSyncState("bounded")?.nextAttemptAt ?? now) + 1;
        await reconciler.tick();
        assert.equal(cache.getMessage("500")?.text, "body 500", "an exact-limit BOM response succeeds later");
        assert.deepEqual(recovered, ["500"]);
        assert.equal(unboundedJsonCalls, 0, "native responses never use the unbounded json() path");
        assert.doesNotMatch(JSON.stringify(capture.calls), new RegExp(privateCanary));
    } finally {
        cache.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Status-aware retry. The sidecar now distinguishes a transient upstream hiccup
// (502/503/504) from a request that will fail identically forever (4xx).
// ---------------------------------------------------------------------------

test("a 502 from the sidecar is retried once; a 400 is not", async () => {
    let inboxCalls = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                return { __status: 502 };
            },
            "folder=archive": []
        }
    });
    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 2, "a 502 gets exactly one retry");
    } finally {
        h.cleanup();
    }

    let badCalls = 0;
    const h2 = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                badCalls += 1;
                return { __status: 400 };
            },
            "folder=archive": []
        }
    });
    try {
        await h2.rec.tick();
        assert.equal(badCalls, 1, "a 400 is never retried — it would fail identically");
    } finally {
        h2.cleanup();
    }
});
