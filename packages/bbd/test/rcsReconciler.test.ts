import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { RcsReconciler, SidecarHttpError, type RcsReconcilerDeps } from "../src/rcs/RcsReconciler";
import { RcsOwnFrameDiagnostics } from "../src/rcs/rcsOwnFrameDiagnostics";
import { RcsCacheStore, type RcsCacheStoreOptions } from "../src/rcs/RcsCacheStore";
import { RcsListener } from "../src/rcs/RcsListener";
import { RcsPhoneEpochGate } from "../src/rcs/RcsPhoneEpochGate";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";
import { createRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";

const silent = createConsoleLogger("t", { level: "fatal" });
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const REPLACEMENT_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;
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
    providerEpoch: PROVIDER_EPOCH,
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
    providerEpoch: PROVIDER_EPOCH,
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
    recovered: { id: string; isNew: boolean; phoneID: string | undefined; providerEpoch: string | undefined }[];
    prefetched: string[];
    phoneEpochGate: RcsPhoneEpochGate;
    cleanup: () => void;
    setNow: (n: number) => void;
    /**
     * Restart Gator: reopen the cache file and start a new reconciler. `editClosedDatabase` can
     * change the file while it is closed, e.g. to make it look like an older Gator left it.
     */
    restart: (editClosedDatabase?: (dbPath: string) => void) => Promise<void>;
}

/**
 * Build a reconciler over a real temp-file store and a fake sidecar. `routes` maps a URL
 * SUBSTRING to the JSON it answers with (or a thrower / hanger). A function route is called with
 * the request URL.
 */
function harness(opts: {
    routes: Record<string, unknown | ((url: string) => unknown)>;
    reconcileEnabled?: boolean;
    enabled?: boolean | (() => boolean);
    running?: boolean;
    now?: number;
    logger?: Logger;
    /** Most tests model one already-known phone; null exercises first-observation migration. */
    initialPhoneId?: string | null;
    resetPhoneEpoch?: (phoneId: string, providerEpoch: string, store: RcsCacheStore) => Promise<boolean>;
    /** Cache options, e.g. a separate retention clock. */
    storeOptions?: RcsCacheStoreOptions;
    ownFrameDiagnostics?: RcsOwnFrameDiagnostics;
}): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-rec-"));
    const dbPath = path.join(dir, "rcs.db");
    let store = new RcsCacheStore(dbPath, opts.storeOptions);
    const phoneEpochGate = new RcsPhoneEpochGate();
    if (opts.initialPhoneId !== null) {
        const initialPhoneId = opts.initialPhoneId ?? "p1";
        store.clearForProviderEpoch(initialPhoneId, PROVIDER_EPOCH);
        assert.equal(store.providerEpochDisposition(initialPhoneId, PROVIDER_EPOCH), "current");
    }
    const calls: string[] = [];
    const recovered: {
        id: string;
        isNew: boolean;
        phoneID: string | undefined;
        providerEpoch: string | undefined;
    }[] = [];
    const prefetched: string[] = [];
    let now = opts.now ?? 1_000_000;

    const fetchImpl = (async (url: unknown, init?: { signal?: AbortSignal }) => {
        const u = String(url);
        calls.push(u.replace("http://sidecar", ""));
        assert.ok(init?.signal instanceof AbortSignal, `every reconciler request must be bounded: ${u}`);
        for (const [frag, body] of Object.entries(opts.routes)) {
            if (!u.includes(frag)) continue;
            const value = typeof body === "function" ? (body as (url: string) => unknown)(u) : body;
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
            return {
                ok: true,
                status: 200,
                json: async () => {
                    const resolved = await value;
                    if (
                        resolved &&
                        typeof resolved === "object" &&
                        !Array.isArray(resolved) &&
                        Object.getPrototypeOf(resolved) === Object.prototype &&
                        !Object.hasOwn(resolved, "providerEpoch")
                    ) {
                        const record = resolved as Record<string, unknown>;
                        if (u.endsWith("/status") || Object.hasOwn(record, "messages")) {
                            Object.defineProperty(record, "providerEpoch", {
                                configurable: true,
                                enumerable: true,
                                writable: true,
                                value: PROVIDER_EPOCH
                            });
                        }
                    }
                    return resolved;
                }
            } as unknown as Response;
        }
        return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;

    const deps: RcsReconcilerDeps = {
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => opts.running ?? true },
        cache: store,
        logger: opts.logger ?? silent,
        enabled: () => (typeof opts.enabled === "function" ? opts.enabled() : (opts.enabled ?? true)),
        reconcileEnabled: () => opts.reconcileEnabled ?? true,
        resetPhoneEpoch: async (phoneId, providerEpoch) => {
            if (opts.resetPhoneEpoch) return await opts.resetPhoneEpoch(phoneId, providerEpoch, store);
            store.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        phoneEpochGate,
        fetchImpl,
        now: () => now,
        requestTimeoutMs: 50,
        onRecovered: (m, isNew) =>
            recovered.push({
                id: m.messageID,
                isNew,
                phoneID: m.phoneID,
                providerEpoch: m.providerEpoch
            }),
        prefetchMedia: (messageID, mediaID) => prefetched.push(`${messageID}:${mediaID}`),
        // Production always counts; so does every reconciler test, with a window none of them reaches.
        ownFrameDiagnostics: opts.ownFrameDiagnostics ?? new RcsOwnFrameDiagnostics()
    };
    let rec = new RcsReconciler(deps);
    return {
        get store() {
            return store;
        },
        get rec() {
            return rec;
        },
        restart: async editClosedDatabase => {
            await rec.stop();
            store.close();
            editClosedDatabase?.(dbPath);
            store = new RcsCacheStore(dbPath, opts.storeOptions);
            deps.cache = store;
            rec = new RcsReconciler(deps);
        },
        calls,
        recovered,
        prefetched,
        phoneEpochGate,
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
        const body = url.endsWith("/status") ? { paired: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH } : [];
        return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }) as typeof fetch;
    const reconciler = new RcsReconciler({
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => true },
        cache,
        logger: silent,
        enabled: () => configService.get().rcsEnabled,
        reconcileEnabled: () => configService.get().rcsReconcileEnabled,
        resetPhoneEpoch: async (phoneId, providerEpoch) => {
            cache.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        phoneEpochGate: new RcsPhoneEpochGate(),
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
            body = { paired: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH };
        } else if (request.includes("folder=inbox")) {
            body = [conv("gate", "1", now)];
        } else if (request.includes("folder=archive")) {
            body = [];
        } else if (request.startsWith("/conversations/gate/messages?")) {
            body = { messages: [message("1", "gate")], providerEpoch: PROVIDER_EPOCH };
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
        resetPhoneEpoch: async (phoneId, providerEpoch) => {
            cache.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        phoneEpochGate: new RcsPhoneEpochGate(),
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
        assert.deepEqual(
            requests,
            ["/status", "/status"],
            "identity establishment and its post-cleanup confirmation remain active behind the recovery gate"
        );
        assert.deepEqual(cache.listConversations(), [], "the rejected pass writes no conversations");
        assert.equal(cache.countMessages(), 0, "the rejected pass writes no messages");
        assert.deepEqual(cache.listSyncStates(), [], "the rejected pass writes no reconciliation state");
        requests.length = 0;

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
        assert.deepEqual(requests, ["/status"], "the disabled recovery gate still checks the phone identity only");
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

test("the reconciler checks only phone identity while its recovery flag is off", async () => {
    const h = harness({ routes: { "/status": { paired: true, phoneID: "p1" } }, reconcileEnabled: false });
    try {
        await h.rec.tick();
        assert.deepEqual(h.calls, ["/status"], "the flag suppresses discovery and sweeps, not epoch safety");
    } finally {
        h.cleanup();
    }
});

test("startup phone verification explicitly binds an unbound cache and fails closed when status is unavailable", async () => {
    const ready = harness({
        initialPhoneId: null,
        routes: { "/status": { paired: true, phoneID: "startup-phone" } }
    });
    try {
        const order: string[] = [];
        const established = await ready.rec.establishInitialPhoneEpoch(async (phoneId, providerEpoch) => {
            order.push("reset");
            assert.equal(ready.phoneEpochGate.isReady(), false);
            assert.equal(ready.store.providerEpochDisposition(phoneId, providerEpoch), "reset-required");
            ready.store.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        });
        assert.equal(established, true);
        assert.deepEqual(order, ["reset"]);
        assert.equal(ready.phoneEpochGate.currentPhoneId(), "startup-phone");
        assert.equal(ready.phoneEpochGate.currentProviderEpoch(), PROVIDER_EPOCH);
    } finally {
        ready.cleanup();
    }

    const unavailable = harness({
        routes: { "/status": new Error("sidecar unavailable") },
        reconcileEnabled: false
    });
    try {
        unavailable.phoneEpochGate.open("stale-phone", PROVIDER_EPOCH);
        const established = await unavailable.rec.establishInitialPhoneEpoch(async () => {
            assert.fail("an unavailable identity probe cannot authorize cleanup");
        });
        assert.equal(established, false);
        assert.equal(unavailable.phoneEpochGate.isReady(), false);
    } finally {
        unavailable.cleanup();
    }
});

test("the reconciler does nothing while rcs is disabled or the sidecar is down", async () => {
    for (const opts of [{ enabled: false }, { running: false }]) {
        const h = harness({ routes: { "/status": { paired: true, phoneID: "p1" } }, ...opts });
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
            "/status": { paired: true, phoneID: "p1" },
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
        assert.ok(
            h.recovered.every(row => row.phoneID === "p1"),
            "recovery fanout retains verified phone ownership"
        );
        assert.deepEqual(h.recovered.map(r => r.id).sort(), ["748", "749"], "and each recovered message is fanned out");
        const st = h.store.getSyncState("39");
        assert.equal(st?.outcome, "clean");
        assert.equal(st?.hwMsgId, 749, "the watermark now reflects what we actually hold");
    } finally {
        h.cleanup();
    }
});

test("our own swept messages are counted as sweep frames, linked when their short id resolves; expired ones are not", async () => {
    const diagnostics = new RcsOwnFrameDiagnostics({ windowMs: 0 });
    let storeNow = 1_000;
    const own = (id: string, over: Partial<RcsSidecarMessage> = {}) =>
        message(id, "39", { senderIsMe: true, sender: "me", status: "sent", statusRaw: "OUTGOING_COMPLETE", ...over });
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("39", "749")],
            "folder=archive": [],
            "/conversations/39/messages": {
                messages: [own("747"), own("748", { tmpID: "tmp_000000000748" }), message("749", "39")]
            }
        },
        ownFrameDiagnostics: diagnostics,
        storeOptions: { now: () => storeNow, retentionMs: 100 }
    });
    try {
        // 747 was stored before and removed by retention, so the sweep must not bring it back or count it.
        h.store.upsertMessage(own("747"));
        storeNow = 2_000;
        assert.equal(h.store.runRetention().messagesRemoved, 1);
        h.store.mintOutboundTmpId(
            {
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "39",
                correlation: createRcsAttemptCorrelation("temp-swept", "59595959-5959-4595-8595-595959595959", 1)
                    .wireTmpId
            },
            () => "tmp_000000000748"
        );
        await h.rec.tick();
        assert.equal(h.store.getMessage("747"), undefined, "the expired message stays gone");
        assert.equal(h.store.countMessages("39"), 2);
        assert.equal(
            diagnostics.takeSummary()?.replace(/window=\d+m; /, ""),
            "rcs-diagnostic: own message frames; minted=0; fallbacks=0; live=0; " +
                "sweep=1 none=0 short-resolved=1 short-minted-unmatched=0 short-foreign=0 envelope=0 other=0 replays=0 linked=1; " +
                "backfill=0; notOurs=0; heldOurs=0; unread=0; refused=0"
        );
    } finally {
        h.cleanup();
    }
});

test("swept frames not taken as ours that carry a tmpID are counted by the message bbd stored", async () => {
    const diagnostics = new RcsOwnFrameDiagnostics({ windowMs: 0 });
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("39", "749")],
            "folder=archive": [],
            "/conversations/39/messages": {
                messages: [
                    // A later frame without IsMe, carrying our id, of a message bbd already holds as ours.
                    message("746", "39", { status: "sent", statusRaw: "STATUS_UNKNOWN", tmpID: "tmp_000000000746" }),
                    // Our minted short id on a frame with neither IsMe nor an outgoing status.
                    message("747", "39", { status: "sent", statusRaw: "STATUS_UNKNOWN", tmpID: "tmp_000000000747" }),
                    // A short id this server never minted.
                    message("748", "39", { tmpID: "tmp_000000000748" }),
                    // Without a tmpID the frame is not counted.
                    message("749", "39")
                ]
            }
        },
        ownFrameDiagnostics: diagnostics
    });
    try {
        h.store.mintOutboundTmpId(
            {
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "39",
                correlation: createRcsAttemptCorrelation("temp-not-ours", "5c5c5c5c-5c5c-45c5-85c5-5c5c5c5c5c5c", 1)
                    .wireTmpId
            },
            () => "tmp_000000000747"
        );
        h.store.upsertMessage(
            message("746", "39", { senderIsMe: true, sender: "me", status: "sent", statusRaw: "OUTGOING_COMPLETE" })
        );
        h.store.mintOutboundTmpId(
            {
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "39",
                correlation: createRcsAttemptCorrelation("temp-held", "5e5e5e5e-5e5e-45e5-85e5-5e5e5e5e5e5e", 1)
                    .wireTmpId
            },
            () => "tmp_000000000746"
        );
        await h.rec.tick();
        assert.equal(h.store.countMessages("39"), 4);
        assert.equal(
            h.store.getOutboundAttempt("746", "p1")?.attemptGuid,
            "5e5e5e5e-5e5e-45e5-85e5-5e5e5e5e5e5e",
            "the held frame's id was looked up and linked"
        );
        assert.equal(h.store.getMessage("747")?.senderIsMe, false, "counting does not make the frame ours");
        assert.equal(
            diagnostics.takeSummary()?.replace(/window=\d+m; /, ""),
            "rcs-diagnostic: own message frames; minted=0; fallbacks=0; live=0; sweep=0; backfill=0; " +
                "notOurs=2 live=0 sweep=2 backfill=0 short-resolved=1 short-minted-unmatched=0 short-foreign=1 envelope=0 other=0 " +
                "status-outgoing=0 status-incoming=1 status-unknown=1 status-tombstone=0 status-other=0; " +
                "heldOurs=1 short-resolved=1 short-minted-unmatched=0 short-foreign=0 envelope=0 other=0; unread=0; refused=0"
        );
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
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": () => ({ messages: [pageCalls++ === 0 ? malformed : valid] })
        }
    });

    try {
        await h.rec.tick();
        assert.equal(h.store.getMessage("500"), undefined, "an invalid later reaction cannot commit the core message");
        assert.deepEqual(h.store.getReactions("500"), []);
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
        assert.deepEqual(h.recovered, [{ id: "500", isNew: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH }]);
        assert.deepEqual(h.prefetched, ["500:media-500"]);
        assert.equal(pageCalls, 2);
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler: a sweep that brings a stored message's full picture tells the app once", async () => {
    const full = {
        mediaID: "media-full",
        partID: "part-1",
        mimeType: "image/png",
        fileName: "picture.png",
        sizeBytes: 1873422,
        decryptionKey: "S0VZ"
    };
    const delivered = { senderIsMe: true, text: "", status: "delivered" as const, statusRaw: "OUTGOING_DELIVERED" };
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "700")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("700", "c1", { ...delivered, attachments: [full] })] }
        }
    });

    try {
        // Stored from live frames before its full picture arrived: the preview was never emitted.
        h.store.upsertMessage(message("700", "c1", delivered));
        await h.rec.tick();
        assert.deepEqual(
            h.store.getAttachments("700").map(att => att.mediaID),
            ["media-full"]
        );
        assert.deepEqual(
            h.recovered.map(row => [row.id, row.isNew]),
            [["700", false]],
            "the picture is a change the app hears about"
        );

        // Past the daily deep sweep, which reads the newest page of every known conversation again.
        h.setNow(1_000_000 + 24 * 60 * 60_000 + 1);
        await h.rec.tick();
        assert.equal(
            h.calls.filter(call => call.includes("/conversations/c1/messages")).length,
            2,
            "the page was read a second time"
        );
        assert.equal(h.recovered.length, 1, "a later sweep of the same page is not a change");
    } finally {
        h.cleanup();
    }
});

test("RcsReconciler: a journal write that would fail no longer fails a sweep or hides a recovered message", async () => {
    const capture = captureLogger();
    const h = harness({
        logger: capture.logger,
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [
                    message("500", "c1", {
                        attachments: [
                            {
                                mediaID: "media-500",
                                mimeType: "image/jpeg",
                                fileName: "photo.jpg",
                                decryptionKey: "a2V5"
                            }
                        ]
                    })
                ]
            }
        }
    });
    let dbPath = "";
    let seqBefore: unknown;
    try {
        // Refuse every write to the journal, as a full disk would. Triggers, not a stubbed method,
        // so the test also catches any other code path that writes the journal.
        await h.restart(closedDbPath => {
            dbPath = closedDbPath;
            const raw = new Database(closedDbPath);
            try {
                seqBefore = raw.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").pluck().get();
                raw.exec(
                    `CREATE TRIGGER refuse_journal_insert BEFORE INSERT ON rcs_ingest_log
                     BEGIN SELECT RAISE(ABORT, 'journal write refused'); END;
                     CREATE TRIGGER refuse_journal_update BEFORE UPDATE ON rcs_ingest_log
                     BEGIN SELECT RAISE(ABORT, 'journal write refused'); END;`
                );
            } finally {
                raw.close();
            }
        });
        assert.equal(seqBefore, "0");

        await h.rec.tick();
        const state = h.store.getSyncState("c1");
        assert.equal(state?.outcome, "clean", "the journal cannot fail the sweep");
        assert.equal(state?.hwMsgId, 500);
        assert.deepEqual(h.recovered, [{ id: "500", isNew: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH }]);
        assert.deepEqual(h.prefetched, ["500:media-500"]);
        assert.equal(JSON.stringify(capture.calls).includes("sweep failed"), false);

        const raw = new Database(dbPath, { readonly: true });
        try {
            assert.equal(raw.prepare("SELECT COUNT(*) FROM rcs_ingest_log").pluck().get(), 0);
            assert.equal(raw.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").pluck().get(), seqBefore);
            assert.deepEqual(
                raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").pluck().all(),
                ["refuse_journal_insert", "refuse_journal_update"],
                "the sweep ran on the guarded file, not on a replacement from a phone-epoch reset"
            );
        } finally {
            raw.close();
        }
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
            "/status": { paired: true, phoneID: "p1" },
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
        assert.deepEqual(h.recovered, [{ id: "500", isNew: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH }]);
        assert.doesNotMatch(JSON.stringify(capture.calls), new RegExp(privateCanary));
    } finally {
        h.cleanup();
    }
});

test("a conversation whose latestMessageID matches the watermark is NOT swept", async () => {
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "PRIVATE_PHONE_CANARY" },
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
        initialPhoneId: phoneId,
        routes: {
            "/status": { paired: true, phoneID: phoneId },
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
    assert.match(reachedLogger, /sweep completed; reason=continuation pages=1 stored=2 outcome=clean/);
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
            "/status": { paired: true, phoneID: "p1" },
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

test("a changed phone identity clears the entire prior local epoch", async () => {
    // A re-pair gives every RCS identifier a new namespace. Keeping any old rows could expose
    // content or route actions to an unrelated conversation whose id was reused by the new phone.
    let phone = "PRIVATE_PHONE_OLD";
    let resetAttempts = 0;
    const captured = captureLogger();
    const h = harness({
        logger: captured.logger,
        initialPhoneId: phone,
        resetPhoneEpoch: async (phoneId, providerEpoch, store) => {
            resetAttempts += 1;
            if (resetAttempts === 1) return false;
            if (resetAttempts === 2) {
                store.clearForProviderEpoch(phoneId, providerEpoch);
                throw new Error("post-commit cleanup failure");
            }
            store.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        routes: {
            "/status": () => ({ paired: true, phoneID: phone }),
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        h.store.advanceWatermark("c1", "900", 10, phone);
        h.store.upsertMessage(message("800", "c1"));
        h.store.setCursor("c1", "old-phone-cursor", false);
        await h.rec.tick(); // learns the first phone
        assert.equal(h.phoneEpochGate.currentPhoneId(), phone);
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 900, "same phone: watermark stands");
        h.calls.length = 0;

        h.rec.setThrottled(true); // this alert-derived latch belongs only to the old phone
        phone = "PRIVATE_PHONE_NEW"; // re-paired
        await h.rec.tick();
        assert.equal(h.phoneEpochGate.isReady(), false, "busy cleanup keeps RCS data unavailable");
        assert.deepEqual(h.calls, ["/status"], "a busy reset permits no new-phone discovery or writes");
        assert.equal(h.store.getMessage("800")?.conversationID, "c1", "busy maintenance leaves old data intact");

        await h.rec.tick();
        assert.equal(h.phoneEpochGate.isReady(), false, "a failed maintenance callback keeps the gate closed");
        assert.deepEqual(h.calls, ["/status", "/status"], "a post-commit error still permits no discovery");
        assert.equal(
            h.store.providerEpochDisposition(phone, PROVIDER_EPOCH),
            "current",
            "the database swap itself committed"
        );

        await h.rec.tick();
        assert.equal(h.phoneEpochGate.currentPhoneId(), phone, "only completed maintenance opens the new epoch");
        assert.equal(h.store.getSyncState("c1"), undefined, "old forward state is erased");
        assert.equal(h.store.getMessage("800"), undefined, "old message content is erased");
        assert.equal(h.store.getCursor("c1"), undefined, "old backward cursor is erased");
        assert.equal(
            h.store.providerEpochDisposition(phone, PROVIDER_EPOCH),
            "current",
            "the replacement epoch is durable"
        );
        assert.deepEqual(
            h.calls,
            [
                "/status",
                "/status",
                "/status",
                "/status",
                "/conversations?count=100&folder=inbox",
                "/conversations?count=100&folder=archive"
            ],
            "maintenance retries after the committed error before either forced discovery folder"
        );
        const reachedLogger = JSON.stringify(captured.calls);
        assert.match(reachedLogger, /phone identity changed; clearing the prior local RCS epoch/);
        assert.doesNotMatch(reachedLogger, /PRIVATE_PHONE_(?:OLD|NEW)/);
    } finally {
        h.cleanup();
    }
});

test("a new provider epoch clears cached data even when the physical phone id is unchanged", async () => {
    const phoneId = "same-physical-phone";
    let providerEpoch = PROVIDER_EPOCH;
    const h = harness({
        initialPhoneId: phoneId,
        routes: {
            "/status": () => ({ paired: true, phoneID: phoneId, providerEpoch }),
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        h.store.upsertMessage(message("700", "old-pairing", { phoneID: phoneId }));
        await h.rec.tick();
        assert.equal(h.phoneEpochGate.currentPhoneId(), phoneId);
        assert.equal(h.phoneEpochGate.currentProviderEpoch(), PROVIDER_EPOCH);
        assert.ok(h.store.getMessage("700"));

        providerEpoch = REPLACEMENT_PROVIDER_EPOCH;
        await h.rec.tick();

        assert.equal(h.phoneEpochGate.currentPhoneId(), phoneId);
        assert.equal(h.phoneEpochGate.currentProviderEpoch(), REPLACEMENT_PROVIDER_EPOCH);
        assert.equal(h.store.getMessage("700"), undefined, "the prior Google pairing cannot retain cache authority");
        assert.equal(
            h.store.providerEpochDisposition(phoneId, REPLACEMENT_PROVIDER_EPOCH),
            "current",
            "the replacement pairing marker is committed with the reset"
        );
        assert.equal(h.store.providerEpochDisposition(phoneId, PROVIDER_EPOCH), "reset-required");
    } finally {
        h.cleanup();
    }
});

test("a phone change during epoch cleanup cannot open the stale sampled identity", async () => {
    let phone = "phone-A";
    let releaseFirstReset!: () => void;
    const firstResetHold = new Promise<void>(resolve => {
        releaseFirstReset = resolve;
    });
    let firstResetStarted!: () => void;
    const resetStarted = new Promise<void>(resolve => {
        firstResetStarted = resolve;
    });
    const resetPhones: string[] = [];
    const h = harness({
        initialPhoneId: phone,
        resetPhoneEpoch: async (phoneId, providerEpoch, store) => {
            resetPhones.push(phoneId);
            if (phoneId === "phone-B") {
                firstResetStarted();
                await firstResetHold;
            }
            store.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        routes: {
            "/status": () => ({ paired: true, phoneID: phone }),
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        phone = "phone-B";
        const firstTick = h.rec.tick();
        await resetStarted;
        phone = "phone-C";
        releaseFirstReset();
        await firstTick;

        assert.equal(h.phoneEpochGate.isReady(), false, "the stale phone-B sample never gains authority");
        assert.equal(h.store.providerEpochDisposition("phone-B", PROVIDER_EPOCH), "current");
        assert.equal(h.store.providerEpochDisposition("phone-C", PROVIDER_EPOCH), "reset-required");
        assert.deepEqual(h.calls, ["/status", "/status"], "no discovery runs under the stale identity");

        await h.rec.tick();
        assert.equal(h.phoneEpochGate.currentPhoneId(), "phone-C");
        assert.equal(h.store.providerEpochDisposition("phone-C", PROVIDER_EPOCH), "current");
        assert.deepEqual(resetPhones, ["phone-B", "phone-C"]);
    } finally {
        releaseFirstReset();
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
        initialPhoneId: oldPhone,
        routes: {
            "/status": { paired: true, phoneID: newPhone },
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
            undefined,
            "an opaque backward cursor from the old phone loses all authority"
        );
        assert.equal(h.store.getMessage("800"), undefined, "old-phone cached content is not retained");
        assert.match(JSON.stringify(captured.calls), /phone identity changed; clearing the prior local RCS epoch/);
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
    let statusBody: unknown = { paired: true, phoneID: acceptedPhoneId };
    let rejectRecoveryPages = false;
    const h = harness({
        initialPhoneId: acceptedPhoneId,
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
            { paired: false, phoneID: acceptedPhoneId },
            { paired: true, phoneID: 17 },
            { paired: true, phoneID: "contains a space" },
            { paired: true, phoneID: "A".repeat(257) }
        ]) {
            statusBody = malformedStatus;
            await h.rec.tick();
            const state = h.store.getSyncState("c1");
            assert.equal(state?.hwMsgId, 900, "an invalid identity cannot reset an established watermark");
            assert.equal(state?.phoneId, acceptedPhoneId, "an invalid identity is never persisted");
        }
        assert.equal(h.store.getMessage("5"), undefined, "unknown identity cannot authorize new cache writes");

        statusBody = { paired: true, phoneID: replacementPhoneId };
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
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.rec.setThrottled(true);
        await h.rec.tick();
        assert.deepEqual(h.calls, ["/status"], "throttling permits only the identity safety check");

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
            "/status": { paired: true, phoneID: "p1" },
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
                return { paired: true, phoneID: "p1" };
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
            "/status": { paired: true, phoneID: "p1" },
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

test("config disable invalidates an accepted page before it can write or prefetch", async () => {
    let enabled = true;
    let pageRequested!: () => void;
    const pageStarted = new Promise<void>(resolve => {
        pageRequested = resolve;
    });
    let releasePage!: (body: { messages: RcsSidecarMessage[] }) => void;
    const heldPage = new Promise<{ messages: RcsSidecarMessage[] }>(resolve => {
        releasePage = resolve;
    });
    const late = message("2", "held", {
        attachments: [
            {
                mediaID: "late-media",
                mimeType: "image/jpeg",
                fileName: "late.jpg",
                decryptionKey: "a2V5"
            }
        ]
    });
    const h = harness({
        enabled: () => enabled,
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("held", "2")],
            "folder=archive": [],
            "/conversations/held/messages": () => {
                pageRequested();
                return heldPage;
            }
        }
    });
    try {
        const tick = h.rec.tick();
        await pageStarted;

        enabled = false;
        h.rec.invalidateInFlight();
        h.phoneEpochGate.close();
        releasePage({ messages: [late] });
        await tick;

        assert.equal(h.phoneEpochGate.isReady(), false);
        assert.equal(h.store.getMessage("2"), undefined);
        assert.deepEqual(h.recovered, []);
        assert.deepEqual(h.prefetched, []);

        enabled = true;
        await h.rec.tick();
        assert.equal(h.store.getMessage("2")?.text, "body 2", "a fresh enabled generation can recover the row");
        assert.deepEqual(h.prefetched, ["2:late-media"]);
    } finally {
        releasePage({ messages: [late] });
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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

test("an overdue maintenance sweep cannot hide a two-page forward gap", async () => {
    const h = harness({
        now: 25 * 60 * 60_000,
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "200")],
            "folder=archive": [],
            "cursor=older": { messages: Array.from({ length: 50 }, (_, i) => message(String(150 - i), "c1")) },
            "/conversations/c1/messages": {
                messages: Array.from({ length: 50 }, (_, i) => message(String(200 - i), "c1")),
                cursor: "older"
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 0 });
        await h.rec.tick();
        for (let id = 101; id <= 200; id++) assert.ok(h.store.getMessage(String(id)), `recovered ${id}`);
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 200);
        assert.equal(h.store.getSyncState("c1")?.gapCursor, null);
    } finally {
        h.cleanup();
    }
});

test("maintenance discovering a newer page cannot advance unproven coverage", async () => {
    const h = harness({
        now: 25 * 60 * 60_000,
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "100")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("200", "c1")], cursor: "older" }
        }
    });
    try {
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 0 });
        await h.rec.tick();
        assert.ok(h.store.getMessage("200"), "observed content is still useful");
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 100, "one page cannot claim the unread gap");
        assert.equal(h.calls.filter(call => call.includes("/messages")).length, 1);
    } finally {
        h.cleanup();
    }
});

test("a walk an older Gator left unfinished resumes despite live arrivals advancing the watermark", async () => {
    let fail = true;
    const h = harness({
        now: 25 * 60 * 60_000,
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "200")],
            "folder=archive": [],
            "cursor=older": () =>
                fail
                    ? new Error("fixture page unavailable")
                    : {
                          messages: [message("150", "c1")],
                          cursor: "oldest"
                      },
            "cursor=oldest": { messages: [message("101", "c1")] },
            "/conversations/c1/messages": { messages: [message("200", "c1")], cursor: "older" }
        }
    });
    try {
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        await h.rec.tick();
        const failed = h.store.getSyncState("c1")!;
        assert.equal(failed.gapCursor, "older");
        assert.equal(failed.hwMsgId, 100);
        // Older Gator builds (production c220041d) raised the watermark on every live message, even
        // while a walk was unfinished. Stage that, then upgrade: restart on a file that has no
        // legacy_walks_reset marker yet, as an older Gator left it.
        h.store.upsertMessage(message("150", "c1"));
        h.store.advanceWatermark("c1", "200", 2000, "p1");
        await h.restart(dbPath => {
            const raw = new Database(dbPath);
            try {
                raw.prepare("DELETE FROM rcs_meta WHERE k = 'legacy_walks_reset'").run();
            } finally {
                raw.close();
            }
        });
        fail = false;
        h.setNow(failed.nextAttemptAt + 1);
        const before = h.calls.length;
        await h.rec.tick();
        assert.ok(h.calls.slice(before).find(call => call.includes("cursor=older")));
        assert.ok(h.store.getMessage("101"), "duplicate page below a live watermark must not end recovery early");
        assert.equal(h.store.getSyncState("c1")?.gapCursor, null);
    } finally {
        h.cleanup();
    }
});

// ---- the watermark may only cover messages a sweep actually read (A08a, X3) ----

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * One `/messages` page from a fake phone thread holding `ids`: newest first, 50 per page, with an
 * absolute `before-<id>` cursor so paging stays contiguous while new messages reach the head.
 */
function phonePage(ids: readonly number[], url: string): unknown {
    const before = Number(/cursor=before-(\d+)/.exec(url)?.[1] ?? Number.POSITIVE_INFINITY);
    const older = [...ids].sort((a, b) => b - a).filter(id => id < before);
    const page = older.slice(0, 50);
    return {
        messages: page.map(id => message(String(id), "c1")),
        ...(older.length > page.length ? { cursor: `before-${page[page.length - 1]}` } : {})
    };
}

/** Deliver one message through a REAL RcsListener's `/events` stream, exactly as a live arrival. */
async function deliverLive(store: RcsCacheStore, msg: RcsSidecarMessage): Promise<void> {
    const frame = new TextEncoder().encode(`${JSON.stringify({ kind: "message", ...msg })}\n`);
    let connections = 0;
    const listener = new RcsListener({
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => true },
        enabled: () => true,
        identityReady: () => true,
        acceptsIdentity: (_phoneId, providerEpoch) => providerEpoch === PROVIDER_EPOCH,
        currentPhoneId: () => "p1",
        currentProviderEpoch: () => PROVIDER_EPOCH,
        cache: store,
        fanout: { emit: () => {}, webhook: () => {} },
        logger: silent,
        reconnectDelayMs: 5,
        // The first connection carries the frame; a reconnect stays open until stop() aborts it.
        fetchImpl: (async (_url: unknown, init?: { signal?: AbortSignal }) => {
            connections += 1;
            const first = connections === 1;
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    if (first) {
                        controller.enqueue(frame);
                        controller.close();
                    } else {
                        init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
                    }
                }
            });
            return { ok: true, body } as unknown as Response;
        }) as unknown as typeof fetch
    });
    listener.start();
    try {
        for (let i = 0; i < 200 && !store.getMessage(msg.messageID); i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.ok(store.getMessage(msg.messageID), "the live frame reached the cache");
    } finally {
        await listener.stop();
    }
}

test("a live message above an unread gap does not move the watermark past the gap", async () => {
    // A08a. We hold and have proven 1..100. The phone holds 1..201: 101..200 arrived during an
    // outage, and 201 arrives live (or as the tail of a partial reconnect replay) before the
    // reconciler reaches this thread.
    const phone = range(1, 201);
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "201")],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => phonePage(phone, url)
        }
    });
    try {
        for (const id of range(1, 100)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 1_000_000 });

        await deliverLive(h.store, message("201", "c1"));
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 100, "one live message proves nothing about 101..200");

        await h.rec.tick();
        for (const id of range(101, 200)) assert.ok(h.store.getMessage(String(id)), `recovered ${id}`);
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 201, "the sweep that read the gap is what moves it");
    } finally {
        h.cleanup();
    }
});

test("a resumed walk cannot leap the watermark over messages that reached the phone after it began", async () => {
    // X3. We hold and have proven 1..250, and the phone's head is 300. The sweep stores 300..251,
    // then its second page fails, so the walk keeps its cursor. Meanwhile 301..320 reach the
    // phone but not us. Resuming from the cursor reads only OLDER pages, so it must not claim them.
    const phone = range(1, 300);
    let failSecondPage = true;
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": () => [conv("c1", String(Math.max(...phone)))],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => {
                if (failSecondPage && url.includes("cursor=before-251")) {
                    failSecondPage = false;
                    return new Error("fixture page unavailable");
                }
                return phonePage(phone, url);
            }
        }
    });
    try {
        for (const id of range(1, 250)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 250, newMaxTsMs: 2500, deep: true, now: 1_000_000 });
        await h.rec.tick();
        const failed = h.store.getSyncState("c1")!;
        assert.equal(failed.gapCursor, "before-251", "the failed walk keeps its place");
        assert.equal(failed.hwMsgId, 250);

        phone.push(...range(301, 320));
        h.setNow(failed.nextAttemptAt + 5 * 60_000); // past the backoff and the discovery cadence
        await h.rec.tick();
        const resumed = h.store.getSyncState("c1")!;
        assert.equal(resumed.gapCursor, null, "the resumed walk finished at the watermark it started from");
        assert.equal(resumed.hwMsgId, 300, "it claims the head it started from, never the newer 320");
        assert.equal(resumed.deepSweptAt, 1_000_000, "nor does it count as the daily newest-page check");

        h.setNow(failed.nextAttemptAt + 10 * 60_000);
        await h.rec.tick();
        for (const id of range(301, 320)) assert.ok(h.store.getMessage(String(id)), `recovered ${id}`);
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 320);
    } finally {
        h.cleanup();
    }
});

test("a walk spanning several ticks never claims an unread id and still lands on the head", async () => {
    // 300 unread messages above a proven 100 fill one tick's budget, so the walk is capped and the
    // next tick resumes it; 401..410 reach the phone (not us) in between. The resuming tick reads
    // only older pages we already hold, so it must remember the newest id the walk began with.
    // With no memory it could never move the watermark and would re-walk forever; leaping to the
    // phone's claim instead would cover 401..410 without reading them.
    const phone = range(1, 400);
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": () => [conv("c1", String(Math.max(...phone)))],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => phonePage(phone, url)
        }
    });
    try {
        for (const id of range(1, 100)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 1_000_000 });
        for (let tick = 1; tick <= 6; tick++) {
            h.setNow(1_000_000 + tick * 6 * 60_000); // past the capped retry and the discovery cadence
            await h.rec.tick();
            if (tick === 1) {
                assert.equal(h.store.getSyncState("c1")?.outcome, "capped", "the walk needs a second tick");
                phone.push(...range(401, 410));
            }
            const hw = h.store.getSyncState("c1")?.hwMsgId ?? 0;
            const unread = phone.filter(id => id <= hw && !h.store.getMessage(String(id)));
            assert.deepEqual(unread, [], `tick ${tick}: the watermark covers only messages we hold`);
        }
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 410, "the walk converged on the real head");
        assert.equal(h.store.countMessages("c1"), 410);
        assert.equal(h.store.getSyncState("c1")?.gapCursor, null);
    } finally {
        h.cleanup();
    }
});

// ---- a resumed walk stops at the watermark it started from (A08a-1) ----

test("a capped walk resumes and stops at the watermark it started from", async () => {
    // We hold and have proven 1..1600, and the phone holds 1..2000. The first tick reads its
    // 300-message budget (2000..1701) and is capped. The resumed walk must stop as soon as it
    // reads back into 1..1600, instead of walking the rest of the phone's history.
    const phone = range(1, 2000);
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "2000")],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => phonePage(phone, url)
        }
    });
    try {
        for (const id of range(1, 1600)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 1600, newMaxTsMs: 1600, deep: true, now: 1_000_000 });

        await h.rec.tick();
        const capped = h.store.getSyncState("c1")!;
        assert.equal(capped.outcome, "capped", "the gap is larger than one tick's budget");
        assert.ok(capped.gapCursor, "the walk saves where to resume");

        h.setNow(capped.nextAttemptAt + 1); // past the capped retry and the discovery cadence
        const before = h.calls.length;
        await h.rec.tick();
        const pages = h.calls.slice(before).filter(call => call.includes("/conversations/c1/messages"));
        assert.equal(pages.length, 3, "1700..1601 is new, then one page reads back into 1..1600");
        const done = h.store.getSyncState("c1")!;
        assert.equal(done.outcome, "clean");
        assert.equal(done.gapCursor, null);
        assert.equal(done.hwMsgId, 2000, "the finished walk claims the head it started from");
    } finally {
        h.cleanup();
    }
});

test("a failed page-2 fetch resumes without walking the whole history", async () => {
    // We hold and have proven 1..397, and the phone holds 1..400. The sweep stores 400..398, then
    // the next page fails once, so the walk keeps its cursor. Resuming must read one page back
    // into what we hold and stop.
    const phone = range(1, 400);
    let failSecondPage = true;
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "400")],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => {
                if (failSecondPage && url.includes("cursor=before-351")) {
                    failSecondPage = false;
                    return { __status: 400 };
                }
                return phonePage(phone, url);
            }
        }
    });
    try {
        for (const id of range(1, 397)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 397, newMaxTsMs: 3970, deep: true, now: 1_000_000 });

        await h.rec.tick();
        const failed = h.store.getSyncState("c1")!;
        assert.equal(failed.outcome, "error");
        assert.equal(failed.gapCursor, "before-351", "the failed walk keeps its place");

        h.setNow(failed.nextAttemptAt + 1);
        const before = h.calls.length;
        await h.rec.tick();
        const pages = h.calls.slice(before).filter(call => call.includes("/conversations/c1/messages"));
        assert.equal(pages.length, 1, "350..301 is already held, so the walk stops there");
        const done = h.store.getSyncState("c1")!;
        assert.equal(done.outcome, "clean");
        assert.equal(done.hwMsgId, 400);
    } finally {
        h.cleanup();
    }
});

// ---- messages that retention removed stay removed (A08a-2) ----

test("messages retention removed are not stored, announced or walked again", async () => {
    // We held and had proven 1..60. Retention has since removed all of them, 90 days after they
    // were first cached, and then 61 reaches the phone. The sweep must store and announce only 61.
    // The expired messages must not come back with a fresh retention clock, be announced as new,
    // have their media downloaded or reactions restored, or keep the walk going as "new" ground.
    const firstCached = 1_000_000;
    let retentionNow = firstCached;
    const phone = range(1, 61);
    const h = harness({
        storeOptions: { now: () => retentionNow },
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "61")],
            "folder=archive": [],
            "/conversations/c1/messages": (url: string) => {
                const page = phonePage(phone, url) as { messages: RcsSidecarMessage[]; cursor?: string };
                const withMedia = page.messages.map(m => ({
                    ...m,
                    attachments: [
                        {
                            mediaID: `media-${m.messageID}`,
                            mimeType: "image/jpeg",
                            fileName: "a.jpg",
                            decryptionKey: "a2V5"
                        }
                    ],
                    reactions: [{ emoji: "👍", sender: "+15550001" }]
                }));
                return { ...page, messages: withMedia };
            }
        }
    });
    try {
        for (const id of range(1, 60)) h.store.upsertMessage(message(String(id), "c1"));
        h.store.recordSweep("c1", { outcome: "clean", newMax: 60, newMaxTsMs: 600, deep: true, now: 1_000_000 });
        retentionNow = firstCached + 91 * 24 * 60 * 60_000;
        assert.equal(h.store.runRetention().ageRemoved, 60, "retention removed every stored message");

        await h.rec.tick();
        assert.deepEqual(
            h.recovered.map(r => r.id),
            ["61"],
            "only the new message is announced"
        );
        assert.equal(h.store.getMessage("60"), undefined, "an expired message is not stored again");
        assert.deepEqual(h.prefetched, ["61:media-61"], "an expired message's media is not downloaded again");
        assert.deepEqual(h.store.getReactions("60"), [], "nor are its reactions restored");
        const pages = h.calls.filter(call => call.includes("/conversations/c1/messages"));
        assert.equal(pages.length, 2, "the second page holds only expired ids, so the walk stops there");
        const st = h.store.getSyncState("c1")!;
        assert.equal(st.outcome, "clean");
        assert.equal(st.hwMsgId, 61);
    } finally {
        h.cleanup();
    }
});

test("a quiet chat's expired messages stay expired after more newer ids expire than the cache holds", async () => {
    // Chat a is quiet: its messages 1..3 expire first. Later 101..103 expire in chat b, which is
    // more ids than the cache holds (maxMessages 2). The daily check re-reads each chat's newest
    // page, and for a that is still 1..3. Google ids rise across all chats, so a quiet chat's ids
    // are the lowest, and a cap on the expired-id list would drop them first and bring them back.
    const firstCached = 1_000_000;
    const day = 24 * 60 * 60_000;
    let retentionNow = firstCached;
    const h = harness({
        now: 25 * 60 * 60_000, // past the daily check for both chats
        storeOptions: { now: () => retentionNow, maxMessages: 2 },
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("a", "3"), conv("b", "103")],
            "folder=archive": [],
            "/conversations/a/messages": { messages: ["3", "2", "1"].map(id => message(id, "a")) },
            "/conversations/b/messages": { messages: ["103", "102", "101"].map(id => message(id, "b")) }
        }
    });
    try {
        for (const id of ["1", "2", "3"]) h.store.upsertMessage(message(id, "a"));
        h.store.recordSweep("a", { outcome: "clean", newMax: 3, newMaxTsMs: 30, deep: true, now: 0 });
        retentionNow = firstCached + 91 * day;
        assert.equal(h.store.runRetention().ageRemoved, 3, "a's messages expire");

        for (const id of ["101", "102", "103"]) h.store.upsertMessage(message(id, "b"));
        h.store.recordSweep("b", { outcome: "clean", newMax: 103, newMaxTsMs: 1030, deep: true, now: 0 });
        retentionNow = firstCached + 182 * day;
        assert.equal(h.store.runRetention().ageRemoved, 3, "then b's messages expire");

        await h.rec.tick();
        assert.equal(h.calls.filter(call => call.includes("/messages")).length, 2, "each chat's newest page was read");
        assert.deepEqual(
            h.recovered.map(r => r.id),
            [],
            "no expired message is announced again"
        );
        for (const id of ["1", "2", "3"]) assert.equal(h.store.getMessage(id), undefined, `${id} stays expired`);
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
            "/status": { paired: true, phoneID: "p1" },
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
 * that drops lines under load (a bounded per-subscriber buffer), and a stream reconnect cannot
 * re-deliver it. A missed _ENDED disabled the reconciler for the life of the process, silently —
 * a give-up with no expiry, which is the precise failure this layer exists to remove.
 */
test("a push-throttle latch whose ENDED was dropped expires by itself", async () => {
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.rec.setThrottled(true);
        await h.rec.tick();
        assert.deepEqual(h.calls, ["/status"], "while throttled only the identity safety check runs");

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
            "/status": { paired: true, phoneID: "p1" },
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
// ONE 502 used to discard otherwise-independent discovery and sweep phases. Phone identity is now
// the deliberate exception: without it, rows cannot safely be assigned to the active namespace.
// ---------------------------------------------------------------------------

test("a /status failure postpones cache writes until phone identity is known", async () => {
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
        assert.equal(st?.outcome, "", "an unknown phone cannot authorize a sweep outcome");
        assert.equal(st?.hwMsgId, 50, "the established watermark remains unchanged");
        assert.ok(
            h.calls.every(call => call === "/status"),
            "no discovery or message page is requested"
        );
    } finally {
        h.cleanup();
    }
});

test("an inbox-discovery failure falls back to known conversations instead of killing the tick", async () => {
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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

    cache.clearForProviderEpoch("p1", PROVIDER_EPOCH);
    assert.equal(cache.providerEpochDisposition("p1", PROVIDER_EPOCH), "current");
    cache.advanceWatermark("bounded", "100", 1_000, "p1");
    cache.recordProbe("bounded", "500", 5_000, "p1");

    const paddingMarker = "RECONCILER_PADDING_MARKER";
    const exactTemplate =
        "\uFEFF" +
        JSON.stringify({
            messages: [message("500", "bounded")],
            providerEpoch: PROVIDER_EPOCH,
            padding: paddingMarker
        });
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
        if (url.endsWith("/status")) {
            return new Response(JSON.stringify({ paired: true, phoneID: "p1", providerEpoch: PROVIDER_EPOCH }));
        }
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
        resetPhoneEpoch: async (phoneId, providerEpoch) => {
            cache.clearForProviderEpoch(phoneId, providerEpoch);
            return true;
        },
        phoneEpochGate: new RcsPhoneEpochGate(),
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
            "/status": { paired: true, phoneID: "p1" },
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
            "/status": { paired: true, phoneID: "p1" },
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

test("a swept frame with an outgoing status but no IsMe is stored and counted as ours", async () => {
    let now = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [message("500", "c1", { senderIsMe: false, status: "sent", statusRaw: "OUTGOING_COMPLETE" })]
            }
        },
        ownFrameDiagnostics: diagnostics
    });
    try {
        h.store.advanceWatermark("c1", "400", 10, "p1");
        await h.rec.tick();
        assert.equal(h.store.getMessage("500")?.senderIsMe, true);
        now = 60 * 60_000;
        assert.match(diagnostics.takeSummary() ?? "", /; sweep=1 none=1 /);
    } finally {
        h.cleanup();
    }
});

test("a swept copy of an app send links to it and is recovered with it; an older identical message is not linked", async () => {
    const storeNow = 1_000_000_000;
    const own = (id: string, timestampMs: number) =>
        message(id, "39", {
            senderIsMe: true,
            sender: "me",
            text: "Same words",
            timestampMs,
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED"
        });
    const h = harness({
        routes: {
            "/status": { paired: true, phoneID: "p1" },
            "folder=inbox": [conv("39", "749")],
            "folder=archive": [],
            "/conversations/39/messages": {
                messages: [own("748", storeNow - 10 * 60_000), own("749", storeNow + 1_000)]
            }
        },
        storeOptions: { now: () => storeNow }
    });
    try {
        h.store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "39",
            correlation: createRcsAttemptCorrelation("temp-swept-copy", "65656565-6565-4656-8656-656565656565", 2)
                .wireTmpId,
            content: { text: "Same words" }
        });
        await h.rec.tick();
        assert.deepEqual(h.store.getOutboundAttempt("749", "p1"), {
            tempGuid: "temp-swept-copy",
            attemptGuid: "65656565-6565-4656-8656-656565656565",
            clientAttemptGeneration: 2
        });
        assert.equal(h.store.getOutboundAttempt("748", "p1"), undefined, "sent ten minutes before the send");
        assert.deepEqual(
            h.recovered.map(row => row.id).sort(),
            ["748", "749"],
            "both are recovered; the listener's fan-out reads the link from the store"
        );
    } finally {
        h.cleanup();
    }
});
