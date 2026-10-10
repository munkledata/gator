import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryWebhookStore } from "../src/webhooks/Webhook";
import { WebhookSubscriber } from "../src/webhooks/WebhookSubscriber";
import { buildWebhookOperations } from "../src/api/operations/webhookOperations";
import {
    WebhookDispatcher,
    isPublicHttpUrl,
    isPublicHttpsUrl,
    type TestOnlyWebhookFetch
} from "../src/networking/webhook";
import type { OutboundResolver } from "../src/networking/outboundRequest";
import { wireMessageFanout } from "../src/serialize/messageFanout";
import { composeMessageFanout, type MessageFanoutCompositionOptions } from "../src/serialize/composeMessageFanout";
import { FileCursorStore } from "../src/data/imessage/FileCursorStore";
import { INITIAL_CURSOR } from "../src/data/imessage/cursor";
import { EventBus } from "../src/core/bus";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { DomainEvents } from "../src/events";
import type { ApplicationDatabaseConnection } from "../src/data/config-db/ApplicationDatabase";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { DrizzleWebhookStore } from "../src/webhooks/DrizzleWebhookStore";
import { composeWebhooks } from "../src/webhooks/composeWebhooks";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const resolvePublic: OutboundResolver = async () => [{ address: "93.184.216.34", family: 4 }];

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs = 200): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("operation exceeded deterministic test bound")), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function recordingLogger(): { logger: Logger; calls: Array<{ message: string; args: unknown[] }> } {
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, calls };
}

/** Like recordingLogger, but keeps each line's level so warn-once / info-once can be checked. */
function levelRecordingLogger(): { logger: Logger; lines: Array<{ level: string; message: string }> } {
    const lines: Array<{ level: string; message: string }> = [];
    const at =
        (level: string) =>
        (message: string): void => {
            lines.push({ level, message });
        };
    const logger: Logger = {
        trace: at("trace"),
        debug: at("debug"),
        info: at("info"),
        warn: at("warn"),
        error: at("error"),
        fatal: at("fatal"),
        child: () => logger
    };
    return { logger, lines };
}

test("webhook create/list/delete operations", async () => {
    const store = new InMemoryWebhookStore();
    const ops = buildWebhookOperations({ store });
    const by = (n: string) => ops.find(o => o.name === n)!;

    const created = await executeOperation(
        by("create-webhook"),
        { input: { url: "https://hook.example.com", events: ["new-message"] }, trusted: true },
        ctx,
        auth
    );
    assert.equal(created.status, 200);
    const id = (created.data as { id: string }).id;

    const listed = await executeOperation(by("list-webhooks"), { input: {}, trusted: true }, ctx, auth);
    assert.equal(listed.status, 200);
    const webhooks = (listed.data as { webhooks: Array<{ id: string; url: string }> }).webhooks;
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0]!.id, id);
    assert.equal(webhooks[0]!.url, "https://hook.example.com");

    const del = await executeOperation(by("delete-webhook"), { input: { id }, trusted: true }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, true);

    const afterDelete = await executeOperation(by("list-webhooks"), { input: {}, trusted: true }, ctx, auth);
    assert.equal((afterDelete.data as { webhooks: unknown[] }).webhooks.length, 0);
});

test("webhook creation rejects insecure, credential-bearing, and private endpoints", async () => {
    const store = new InMemoryWebhookStore();
    const create = buildWebhookOperations({ store }).find(operation => operation.name === "create-webhook")!;

    for (const url of [
        "http://93.184.216.34/hook",
        "https://user:password@hooks.example.com/hook",
        "https://127.0.0.1/hook"
    ]) {
        const response = await executeOperation(
            create,
            { input: { url, events: ["new-message"] }, trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 400, `${url} must be refused`);
    }
    assert.equal((await store.list()).length, 0);
});

test("subscriber dispatches only to webhooks subscribed to the event (or '*')", async () => {
    const store = new InMemoryWebhookStore();
    await store.create({ url: "https://all.example.com", events: ["*"] });
    await store.create({ url: "https://msg.example.com", events: ["new-message"] });
    await store.create({ url: "https://other.example.com", events: ["typing-indicator"] });

    const hits: string[] = [];
    const fetchImpl: TestOnlyWebhookFetch = async url => {
        hits.push(url);
        return { ok: true, status: 200, peerAddress: "93.184.216.34" };
    };
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        testOnlyFetch: fetchImpl,
        resolver: resolvePublic,
        sleep: async () => {}
    });
    const sub = new WebhookSubscriber(store, dispatcher, silent);

    await sub.onEvent("new-message", { guid: "g" });
    assert.deepEqual(hits.sort(), ["https://all.example.com/", "https://msg.example.com/"]);
});

test("a legacy public HTTP webhook stays visible but sends only after repair to HTTPS", async () => {
    const store = new InMemoryWebhookStore();
    const legacy = await store.create({
        url: "http://hooks.example.com/legacy",
        events: ["new-message"]
    });
    const hits: string[] = [];
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        allow: isPublicHttpsUrl,
        resolver: resolvePublic,
        maxRetries: 0,
        testOnlyFetch: async url => {
            hits.push(url);
            return { ok: true, status: 204, peerAddress: "93.184.216.34" };
        }
    });
    const subscriber = new WebhookSubscriber(store, dispatcher, silent);

    assert.equal((await store.list())[0]?.url, "http://hooks.example.com/legacy");
    await subscriber.onEvent("new-message", { guid: "blocked" });
    assert.deepEqual(hits, [], "an unsafe retained row never reaches the network");

    await store.update(legacy.id, { url: "https://hooks.example.com/repaired" });
    await subscriber.onEvent("new-message", { guid: "repaired" });
    assert.deepEqual(hits, ["https://hooks.example.com/repaired"]);
});

test("a failing webhook store skips fanout and logs only when it fails and when it recovers (audit F19)", async () => {
    const privateCanary = "PRIVATE_WEBHOOK_STORE_2e9a";
    const privatePath = "/Users/private-person/Library/webhooks.db";
    const privateUrl = "https://user:password@example.invalid/hook?token=secret";
    // A transient store-read failure on the per-message path must not abort delivery.
    // The store fails twice (for example a locked Keychain), then can be read again.
    let listCalls = 0;
    const failingStore = {
        async create() {
            throw new Error("unused");
        },
        async update() {
            throw new Error("unused");
        },
        async list() {
            listCalls++;
            if (listCalls > 2) return [];
            const error = new Error(`${privateCanary} ${privatePath} ${privateUrl}`) as Error & { code: string };
            error.code = "EIO";
            throw error;
        },
        async delete() {
            throw new Error("unused");
        },
        async markUsed() {
            throw new Error("unused");
        }
    } satisfies import("../src/webhooks/Webhook").WebhookStore;

    let fetchCalls = 0;
    const fetchImpl: TestOnlyWebhookFetch = async () => {
        fetchCalls++;
        return { ok: true, status: 200, peerAddress: "93.184.216.34" };
    };
    const dispatcher = new WebhookDispatcher({ logger: silent, testOnlyFetch: fetchImpl, sleep: async () => {} });
    const logCalls: unknown[][] = [];
    const logLevels: string[] = [];
    const recordAt =
        (level: string) =>
        (message: string, ...args: unknown[]): void => {
            logLevels.push(level);
            logCalls.push([message, ...args]);
        };
    const logger: Logger = {
        trace: recordAt("trace"),
        debug: recordAt("debug"),
        info: recordAt("info"),
        warn: recordAt("warn"),
        error: recordAt("error"),
        fatal: recordAt("fatal"),
        child: () => logger
    };
    const sub = new WebhookSubscriber(failingStore, dispatcher, logger);

    // Must resolve (not reject) despite the store rejecting...
    await assert.doesNotReject(() => sub.onEvent(`new-message-${privateCanary}`, { text: privateCanary }));
    await assert.doesNotReject(() => sub.onEvent("new-message", { text: privateCanary }));
    // ...and must never dispatch when it couldn't read the subscriber list.
    assert.equal(fetchCalls, 0, "no webhook fetched when the store read failed");
    await sub.onEvent("new-message", { text: privateCanary });
    assert.deepEqual(
        logCalls,
        [["webhook store list failed; fanout skipped; code=EIO"], ["webhook store list recovered; fanout resumed"]],
        "a failing store logs once when it starts failing and once when it recovers, not on every event"
    );
    assert.deepEqual(logLevels, ["warn", "info"]);
    await sub.onEvent("new-message", { text: privateCanary });
    assert.equal(logCalls.length, 2, "a healthy store logs nothing more");
    assert.equal(fetchCalls, 0);
    const rendered = JSON.stringify(logCalls);
    for (const canary of [privateCanary, privatePath, privateUrl, "password", "token=secret"]) {
        assert.ok(!rendered.includes(canary), `logger must omit private canary: ${canary}`);
    }
});

test("a webhook that keeps failing logs one warning, leaves Last delivered unset, and logs once when it recovers", async () => {
    const store = new InMemoryWebhookStore();
    const webhook = await store.create({
        url: "https://hooks.example.com/private-path?token=PRIVATE_TOKEN",
        events: ["new-message"]
    });
    // The receiver refuses every event, for example after its token was rotated.
    let response = { ok: false, status: 401, peerAddress: "93.184.216.34" };
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        maxRetries: 0,
        sleep: async () => {},
        testOnlyFetch: async () => response
    });
    const { logger, lines } = levelRecordingLogger();
    const subscriber = new WebhookSubscriber(store, dispatcher, logger);

    await subscriber.onEvent("new-message", { text: "PRIVATE_MESSAGE_TEXT" });
    await subscriber.onEvent("new-message", { text: "PRIVATE_MESSAGE_TEXT" });
    assert.deepEqual(lines, [
        {
            level: "warn",
            message: "webhook delivery failed; Gator logs this webhook again only after it recovers; failing_webhooks=1"
        }
    ]);
    assert.equal((await store.list())[0]?.lastUsedAt, null, "a refused delivery is not a delivery");
    assert.equal(subscriber.failingWebhookCount(), 1);

    response = { ok: true, status: 200, peerAddress: "93.184.216.34" };
    await subscriber.onEvent("new-message", { text: "PRIVATE_MESSAGE_TEXT" });
    assert.deepEqual(lines.slice(1), [{ level: "info", message: "webhook delivery recovered; failing_webhooks=0" }]);
    assert.equal(typeof (await store.list())[0]?.lastUsedAt, "number", "an accepted delivery sets Last delivered");
    assert.equal(subscriber.failingWebhookCount(), 0);

    const rendered = JSON.stringify(lines);
    for (const privateValue of [webhook.id, webhook.url, "hooks.example.com", "PRIVATE_TOKEN", "PRIVATE_MESSAGE_TEXT"]) {
        assert.ok(!rendered.includes(privateValue), `logs must omit ${privateValue}`);
    }
});

test("a deleted webhook or a stopped dispatcher does not leave a webhook counted as failing", async () => {
    const store = new InMemoryWebhookStore();
    const webhook = await store.create({ url: "https://hooks.example.com/failing", events: ["*"] });
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        maxRetries: 0,
        sleep: async () => {},
        testOnlyFetch: async () => ({ ok: false, status: 401, peerAddress: "93.184.216.34" })
    });
    const { logger, lines } = levelRecordingLogger();
    const subscriber = new WebhookSubscriber(store, dispatcher, logger);

    await subscriber.onEvent("new-message", {});
    assert.equal(subscriber.failingWebhookCount(), 1);
    await store.delete(webhook.id);
    await subscriber.onEvent("new-message", {});
    assert.equal(subscriber.failingWebhookCount(), 0, "a deleted webhook stops counting at the next event");

    // A stopped or stopping dispatcher answers false without trying, which says nothing about the receiver.
    await store.create({ url: "https://hooks.example.com/other", events: ["*"] });
    await dispatcher.stop();
    await subscriber.onEvent("new-message", {});
    assert.equal(subscriber.failingWebhookCount(), 0);
    assert.equal(lines.length, 1, "only the first real failure was logged");
});

test("message fanout serializes once and delivers to both sinks", () => {
    const bus = new EventBus<DomainEvents>();
    const emitted: { type: string; dto: { guid: string } }[] = [];
    const hooked: { type: string; dto: { guid: string } }[] = [];
    wireMessageFanout(bus, {
        emit: (type, dto) => emitted.push({ type, dto: dto as { guid: string } }),
        webhook: (type, dto) => void hooked.push({ type, dto: dto as { guid: string } })
    });
    bus.emit("new-message", { guid: "g1", text: "hi", associated_message_type: 2000 });
    assert.equal(emitted[0]!.type, "new-message");
    assert.equal(emitted[0]!.dto.guid, "g1");
    assert.deepEqual(emitted[0]!.dto, hooked[0]!.dto, "same serialized DTO to both sinks");
});

test("domain-bus drain waits for webhook and push while isolating one rejected sink", async () => {
    let rejectWebhook!: (error: Error) => void;
    const webhookPending = new Promise<void>((_resolve, reject) => {
        rejectWebhook = reject;
    });
    let resolvePush!: () => void;
    const pushPending = new Promise<void>(resolve => {
        resolvePush = resolve;
    });
    const lines: string[] = [];
    const logger = createConsoleLogger("fanout-test", { sink: (_level, line) => lines.push(line) });
    const busErrors: unknown[] = [];
    const bus = new EventBus<DomainEvents>((_event, error) => busErrors.push(error));
    const started: string[] = [];
    const socketEvents: string[] = [];

    wireMessageFanout(bus, {
        emit: type => socketEvents.push(type),
        webhook: () => {
            started.push("webhook");
            return webhookPending;
        },
        notify: () => {
            started.push("push");
            return pushPending;
        },
        logger
    });

    bus.emit("new-message", { guid: "g-drain", text: "hello" });
    assert.deepEqual(socketEvents, ["new-message"], "socket delivery remains synchronous");
    assert.deepEqual(started, ["webhook", "push"], "both independent sinks start immediately");

    let finished = false;
    const draining = bus.drain({ timeoutMs: 1_000 }).then(result => {
        finished = true;
        return result;
    });
    rejectWebhook(new Error("webhook unavailable"));
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(finished, false, "a failed webhook does not cancel the still-running push");
    assert.equal(lines.filter(line => line.includes("webhook fanout (new-message) failed")).length, 1);
    assert.deepEqual(busErrors, [], "the per-sink error was handled before the aggregate reached the bus");

    resolvePush();
    assert.deepEqual(await draining, { status: "drained", pending: 0 });
});

test("live fanout carries chat, sender, and attachment metadata to every sink", async () => {
    const bus = new EventBus<DomainEvents>();
    const emitted: Array<{ type: string; dto: Record<string, unknown> }> = [];
    const hooked: Array<{ type: string; dto: Record<string, unknown> }> = [];
    const pushed: Array<{ type: string; dto: Record<string, unknown> }> = [];

    wireMessageFanout(bus, {
        emit: (type, dto) => emitted.push({ type, dto: dto as Record<string, unknown> }),
        webhook: (type, dto) => void hooked.push({ type, dto: dto as Record<string, unknown> }),
        notify: (type, dto) => void pushed.push({ type, dto: dto as Record<string, unknown> }),
        // Stand-in for backend's chatReader/handleReader batch lookup.
        hydrate: row => {
            assert.equal(Number(row.ROWID), 42);
            return {
                chats: [{ guid: "iMessage;-;+15551234567", chat_identifier: "+15551234567", display_name: "Alice" }],
                handle: { id: "+15551234567", service: "iMessage" },
                attachments: [{
                    guid: "location-attachment",
                    mime_type: "text/x-vlocation",
                    uti: "public.vlocation",
                    transfer_name: "Current-Location.loc.vcf",
                    filename: "/private/source-location.loc.vcf"
                }]
            };
        }
    });

    bus.emit("new-message", { ROWID: 42, guid: "g-live", text: "hi", handle_id: 7, is_from_me: 0 });
    // let the .catch-wrapped sinks settle
    await Promise.resolve();

    const dto = emitted[0]!.dto;
    assert.equal(dto.guid, "g-live");
    assert.equal(dto.chatGuid, "iMessage;-;+15551234567", "top-level chatGuid (belt-and-suspenders)");
    assert.deepEqual((dto.chats as Array<{ guid: string }>)[0]!.guid, "iMessage;-;+15551234567", "hydrated chats[]");
    assert.ok(dto.handle, "hydrated sender handle");
    assert.equal((dto.attachments as Array<{ mimeType: string }>)[0]!.mimeType, "text/x-vlocation");
    assert.equal(JSON.stringify(dto).includes("/private/source-location"), false, "source path stays private");
    // The SAME enriched dto reaches the socket, webhook, AND push sinks.
    assert.deepEqual(emitted[0]!.dto, hooked[0]!.dto);
    assert.deepEqual(emitted[0]!.dto, pushed[0]!.dto);
});

test("composed live fanout rehydrates attachments when a later message update arrives", async () => {
    const emitted: Array<{ type: string; dto: Record<string, unknown> }> = [];
    const requestedGuids: string[] = [];
    let attachments: Record<string, unknown>[] = [];
    const fanout = composeMessageFanout({
        chatReader: {
            getChatsForMessages: () => new Map([[42, [{ guid: "iMessage;-;test-chat" }]]])
        } as unknown as MessageFanoutCompositionOptions["chatReader"],
        handleReader: {
            getHandlesByRowIds: () => new Map()
        } as unknown as MessageFanoutCompositionOptions["handleReader"],
        attachmentReader: {
            getMessageAttachments: (guid: string) => {
                requestedGuids.push(guid);
                return attachments;
            }
        } as unknown as MessageFanoutCompositionOptions["attachmentReader"],
        emit: (type, dto) => emitted.push({ type, dto: dto as Record<string, unknown> }),
        webhook: () => {},
        notify: () => {},
        logger: silent,
        drainTimeoutMs: 1_000
    });
    const row = { ROWID: 42, guid: "location-message", text: null, is_from_me: 1 };
    fanout.bus.emit("new-message", row);
    assert.deepEqual(emitted[0]!.dto.attachments, []);

    attachments = [{ guid: "location-attachment", mime_type: "text/x-vlocation", uti: "public.vlocation" }];
    fanout.bus.emit("updated-message", { ...row, is_delivered: 1 });
    assert.deepEqual(requestedGuids, ["location-message", "location-message"]);
    assert.equal(emitted[1]!.type, "updated-message");
    assert.equal(emitted[1]!.dto.guid, "location-message");
    assert.equal((emitted[1]!.dto.attachments as Array<{ guid: string }>)[0]!.guid, "location-attachment");
    assert.deepEqual(await fanout.bus.drain({ timeoutMs: 1_000 }), { status: "drained", pending: 0 });
});

test("live fanout still emits (without chats[]) when hydration throws (audit F1/F19)", () => {
    const bus = new EventBus<DomainEvents>();
    const emitted: Array<Record<string, unknown>> = [];
    wireMessageFanout(bus, {
        emit: (_t, dto) => emitted.push(dto as Record<string, unknown>),
        webhook: () => {},
        logger: silent,
        hydrate: () => {
            throw new Error("chat.db read blew up");
        }
    });
    bus.emit("new-message", { ROWID: 1, guid: "g-degraded" });
    assert.equal(emitted[0]!.guid, "g-degraded", "event is not dropped");
    assert.equal(emitted[0]!.chatGuid, undefined, "no chatGuid when hydration failed");
    assert.equal("chats" in emitted[0]!, false, "no chats[] when hydration failed");
});

test("fanout failure logs retain only reviewed metadata before sanitizer processing", async () => {
    const privateCanary = "FANOUT_PRIVATE_CANARY";
    const privateError = Object.assign(
        new Error(
            `${privateCanary} /Users/private-person/Messages/chat.db https://hooks.example.test/private?token=secret`
        ),
        { code: "EIO", status: 502 }
    );
    const captured = recordingLogger();
    const bus = new EventBus<DomainEvents>();
    wireMessageFanout(bus, {
        emit: () => {},
        hydrate: () => {
            throw privateError;
        },
        webhook: () => {
            throw privateError;
        },
        notify: () => Promise.reject(privateError),
        logger: captured.logger
    });

    bus.emit("new-message", { guid: privateCanary, text: privateCanary });
    // The domain event always carries a numeric raw timestamp; zero is its nullable wire sentinel.
    bus.emit("message-deleted", { guid: privateCanary, chatGuid: privateCanary, deleteDate: 0 });
    assert.deepEqual(await bus.drain({ timeoutMs: 1_000 }), { status: "drained", pending: 0 });

    assert.deepEqual(captured.calls, [
        {
            message:
                "live message hydration failed; event=new-message; result=emitting-unhydrated; code=EIO status=502",
            args: []
        },
        { message: "webhook fanout (new-message) failed; code=EIO status=502", args: [] },
        { message: "webhook fanout (message-deleted) failed; code=EIO status=502", args: [] },
        { message: "push fanout (new-message) failed; code=EIO status=502", args: [] },
        { message: "push fanout (message-deleted) failed; code=EIO status=502", args: [] }
    ]);
    const retained = JSON.stringify(captured.calls);
    for (const canary of [privateCanary, "/Users/private-person", "hooks.example.test", "token=secret"]) {
        assert.equal(retained.includes(canary), false, `raw logger call leaked ${canary}`);
    }
});

test("message-deleted fanout projects the DeletedMessageRow to MessageDeletedV1 across all sinks (P6)", async () => {
    const bus = new EventBus<DomainEvents>();
    const emitted: Array<{ type: string; dto: Record<string, unknown> }> = [];
    const hooked: Array<{ type: string; dto: Record<string, unknown> }> = [];
    const pushed: Array<{ type: string; dto: Record<string, unknown> }> = [];
    wireMessageFanout(bus, {
        emit: (type, dto) => emitted.push({ type, dto: dto as Record<string, unknown> }),
        webhook: (type, dto) => void hooked.push({ type, dto: dto as Record<string, unknown> }),
        notify: (type, dto) => void pushed.push({ type, dto: dto as Record<string, unknown> })
    });

    // The raw event carries `deleteDate` in Apple/Cocoa nanoseconds (as DeletedMessageReader emits);
    // the DTO must expose `dateDeleted` in Unix ms. 1e14 ns -> 1e14/1e6 + COCOA_EPOCH = 978407200000.
    bus.emit("message-deleted", {
        guid: "g-del",
        chatGuid: "iMessage;-;+15550001111",
        deleteDate: 100_000_000_000_000
    });
    await Promise.resolve(); // let the .catch-wrapped sinks settle

    assert.equal(emitted[0]!.type, "message-deleted");
    const dto = emitted[0]!.dto;
    assert.equal(dto.guid, "g-del");
    assert.equal(dto.chatGuid, "iMessage;-;+15550001111");
    assert.equal(dto.dateDeleted, 978_407_200_000, "Apple nanos converted to Unix ms");
    assert.equal("deleteDate" in dto, false, "raw column name not leaked onto the wire");
    // The SAME DTO reaches the socket, webhook, AND push sinks.
    assert.deepEqual(emitted[0]!.dto, hooked[0]!.dto);
    assert.deepEqual(emitted[0]!.dto, pushed[0]!.dto);
});

test("FileCursorStore round-trips the cursor (incl. maxDeleteDate) and resets on a missing file", async () => {
    const file = path.join(os.tmpdir(), `bbd-cursor-${process.pid}-${Date.now()}.json`);
    const store = new FileCursorStore(file);
    assert.equal((await store.load()).lastRowId, 0); // missing -> initial
    try {
        await store.save({
            lastRowId: 42,
            maxDate: 100,
            maxDateEdited: 0,
            maxDateRetracted: 0,
            maxDateDelivered: 0,
            maxDateRead: 0,
            pendingScheduledRowIds: [9, 7, 9],
            maxDeleteDate: 9999
        });
        const loaded = await store.load();
        assert.equal(loaded.lastRowId, 42);
        assert.equal(loaded.maxDeleteDate, 9999, "the new P6 mark round-trips");
        assert.deepEqual(loaded.pendingScheduledRowIds, [7, 9], "the registry round-trips sorted and deduplicated");
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FileCursorStore seeds maxDeleteDate on a missing/pre-P6 file, preserves a persisted one (P6)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-seed-"));
    try {
        // (1) Missing file (fresh install) -> seed from the callback, never 0.
        const missing = new FileCursorStore(path.join(dir, "a.json"), { seedMaxDeleteDate: () => 777 });
        assert.equal((await missing.load()).maxDeleteDate, 777);

        // (2) Pre-P6 file (no maxDeleteDate key) -> also seed, other marks preserved.
        const preP6 = path.join(dir, "b.json");
        fs.writeFileSync(
            preP6,
            JSON.stringify({
                lastRowId: 5,
                maxDate: 100,
                maxDateEdited: 0,
                maxDateRetracted: 0,
                maxDateDelivered: 0,
                maxDateRead: 0
            })
        );
        const upgraded = new FileCursorStore(preP6, { seedMaxDeleteDate: () => 777 });
        const loaded = await upgraded.load();
        assert.equal(loaded.maxDeleteDate, 777, "missing key is seeded, not defaulted to 0");
        assert.equal(loaded.lastRowId, 5, "other persisted marks are preserved");

        // (3) Post-P6 file (key present, genuine 0) -> preserved; seed NOT consulted.
        const postP6 = path.join(dir, "c.json");
        fs.writeFileSync(postP6, JSON.stringify({ ...INITIAL_CURSOR, maxDeleteDate: 0 }));
        let seedCalls = 0;
        const kept = new FileCursorStore(postP6, {
            seedMaxDeleteDate: () => {
                seedCalls++;
                return 777;
            }
        });
        assert.equal((await kept.load()).maxDeleteDate, 0, "a genuine persisted 0 is kept");
        assert.equal(seedCalls, 0, "seed is not consulted when the key is present");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("isPublicHttpUrl blocks SSRF targets and non-http schemes (audit S5)", () => {
    // Allowed: public http(s) hosts.
    assert.equal(isPublicHttpUrl("https://hooks.example.com/x"), true);
    assert.equal(isPublicHttpUrl("http://93.184.216.34/x"), true);
    // Blocked: loopback, private ranges, link-local/metadata, localhost, schemes.
    assert.equal(isPublicHttpUrl("http://127.0.0.1:1234/api/v1/admin/command"), false);
    assert.equal(isPublicHttpUrl("http://localhost/x"), false);
    assert.equal(isPublicHttpUrl("http://10.0.0.5/x"), false);
    assert.equal(isPublicHttpUrl("http://192.168.1.1/x"), false);
    assert.equal(isPublicHttpUrl("http://172.16.0.1/x"), false);
    assert.equal(isPublicHttpUrl("http://169.254.169.254/latest/meta-data"), false);
    assert.equal(isPublicHttpUrl("http://[::1]/x"), false);
    assert.equal(isPublicHttpUrl("http://foo.local/x"), false); // mDNS *.local
    assert.equal(isPublicHttpUrl("http://100.64.0.1/x"), false); // CGNAT 100.64/10
    assert.equal(isPublicHttpUrl("http://[fd00::1]/x"), false); // IPv6 ULA
    assert.equal(isPublicHttpUrl("http://[fc00::1]/x"), false); // IPv6 ULA
    assert.equal(isPublicHttpUrl("http://[fe80::1]/x"), false); // IPv6 link-local
    assert.equal(isPublicHttpUrl("http://[::ffff:127.0.0.1]/x"), false); // IPv4-mapped loopback
    assert.equal(isPublicHttpUrl("file:///etc/passwd"), false);
    assert.equal(isPublicHttpUrl("gopher://x"), false);
    assert.equal(isPublicHttpUrl("not a url"), false);
});

test("WebhookDispatcher refuses a disallowed target when an allow guard is set (audit S5)", async () => {
    let calls = 0;
    const fetch: TestOnlyWebhookFetch = async () => {
        calls++;
        return { ok: true, status: 200, peerAddress: "93.184.216.34" };
    };
    const d = new WebhookDispatcher({ logger: silent, testOnlyFetch: fetch, allow: isPublicHttpUrl });
    const ok = await d.dispatch({ url: "http://169.254.169.254/" }, { type: "new-message", data: {} });
    assert.equal(ok, false);
    assert.equal(calls, 0, "disallowed target is never fetched");
});

test("WebhookDispatcher stop aborts active work, cancels queued admission, and restarts with a fresh signal", async () => {
    const firstFetchStarted = deferred<void>();
    const signals: AbortSignal[] = [];
    let fetchCalls = 0;
    const fetch: TestOnlyWebhookFetch = async (_url, init) => {
        fetchCalls += 1;
        signals.push(init.signal);
        if (fetchCalls === 1) {
            firstFetchStarted.resolve();
            return await new Promise((_resolve, reject) => {
                init.signal.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error("transport aborted"), { name: "AbortError" })),
                    { once: true }
                );
            });
        }
        return { ok: true, status: 200, peerAddress: "93.184.216.34" };
    };
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        testOnlyFetch: fetch,
        resolver: resolvePublic,
        maxRetries: 0,
        maxConcurrent: 1,
        maxQueued: 1,
        stopDrainMs: 100
    });

    const active = dispatcher.dispatch({ url: "https://hooks.example.com/a" }, { type: "one", data: {} });
    await firstFetchStarted.promise;
    const queued = dispatcher.dispatch({ url: "https://hooks.example.com/b" }, { type: "two", data: {} });
    const stopping = dispatcher.stop();
    assert.equal(dispatcher.stop(), stopping, "concurrent stops share the exact promise");
    assert.equal(signals[0]?.aborted, true, "stop closes admission and aborts the active request synchronously");
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/c" }, { type: "three", data: {} }),
        false,
        "post-stop dispatch fails closed"
    );
    await completesWithin(stopping);
    assert.equal(await active, false);
    assert.equal(await queued, false);
    assert.equal(fetchCalls, 1, "queued and post-stop work perform zero fetches");

    await dispatcher.start();
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/fresh" }, { type: "fresh", data: {} }),
        true
    );
    assert.equal(fetchCalls, 2);
    assert.notEqual(signals[1], signals[0], "restart owns a fresh AbortSignal");
    assert.equal(signals[1]?.aborted, false);
    await dispatcher.stop();
});

test("WebhookDispatcher bounded stop lets B proceed while late A cannot log, retry, or poison B's breaker", async () => {
    const firstFetchStarted = deferred<void>();
    const firstResponse = deferred<{ ok: boolean; status: number; peerAddress: string }>();
    const captured = recordingLogger();
    let fetchCalls = 0;
    let sleepCalls = 0;
    const dispatcher = new WebhookDispatcher({
        logger: captured.logger,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            fetchCalls += 1;
            if (fetchCalls === 1) {
                firstFetchStarted.resolve();
                return await firstResponse.promise;
            }
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        },
        sleep: async () => {
            sleepCalls += 1;
        },
        maxRetries: 1,
        maxConcurrent: 1,
        circuitFailureThreshold: 1,
        stopDrainMs: 5
    });

    const oldDispatch = dispatcher.dispatch({ url: "https://hooks.example.com/same" }, { type: "old", data: {} });
    await firstFetchStarted.promise;
    await assert.rejects(() => completesWithin(dispatcher.stop()), {
        message: "webhook dispatcher shutdown did not complete"
    });
    assert.deepEqual(captured.calls, [
        { message: "webhook dispatcher stop drain expired; outcome=incomplete", args: [] }
    ]);

    await dispatcher.start();
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/same" }, { type: "new", data: {} }),
        true,
        "the fresh generation is not blocked by A's gate or breaker"
    );
    const retainedAfterB = structuredClone(captured.calls);
    firstResponse.resolve({ ok: false, status: 500, peerAddress: "93.184.216.34" });
    assert.equal(await oldDispatch, false);
    assert.deepEqual(captured.calls, retainedAfterB, "late A cannot add a response/failure/retry log to B");
    assert.equal(sleepCalls, 0, "late A cannot schedule a retry");
    assert.equal(fetchCalls, 2);
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/same" }, { type: "newer", data: {} }),
        true,
        "late A cannot open B's generation-local breaker"
    );
    await dispatcher.stop();
});

test("WebhookDispatcher aborts a hostile retry sleep without dispatching another attempt", async () => {
    const sleepStarted = deferred<void>();
    let fetchCalls = 0;
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: false, status: 500, peerAddress: "93.184.216.34" };
        },
        sleep: async () => {
            sleepStarted.resolve();
            await new Promise<never>(() => undefined);
        },
        maxRetries: 2,
        stopDrainMs: 100
    });

    const dispatching = dispatcher.dispatch(
        { url: "https://hooks.example.com/backoff" },
        { type: "backoff", data: {} }
    );
    await sleepStarted.promise;
    await completesWithin(dispatcher.stop());
    assert.equal(await dispatching, false);
    assert.equal(fetchCalls, 1, "abort-aware backoff cannot start attempt two");
});

test("WebhookDispatcher fences an abort-ignoring resolver before fetch and isolates the restarted gate", async () => {
    const firstResolveStarted = deferred<void>();
    const firstResolve = deferred<readonly [{ address: string; family: 4 }]>();
    let resolveCalls = 0;
    let fetchCalls = 0;
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        resolver: async () => {
            resolveCalls += 1;
            if (resolveCalls === 1) {
                firstResolveStarted.resolve();
                return await firstResolve.promise;
            }
            return [{ address: "93.184.216.34", family: 4 }];
        },
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        },
        maxRetries: 0,
        stopDrainMs: 5
    });

    const oldDispatch = dispatcher.dispatch({ url: "https://hooks.example.com/resolver" }, { type: "old", data: {} });
    await firstResolveStarted.promise;
    await assert.rejects(() => completesWithin(dispatcher.stop()), {
        message: "webhook dispatcher shutdown did not complete"
    });
    await dispatcher.start();
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/fresh" }, { type: "fresh", data: {} }),
        true
    );
    assert.equal(fetchCalls, 1);
    firstResolve.resolve([{ address: "93.184.216.34", family: 4 }]);
    assert.equal(await oldDispatch, false);
    assert.equal(fetchCalls, 1, "late DNS completion from A cannot invoke its transport after B starts");
    await dispatcher.stop();
});

test("WebhookDispatcher final stop intent cancels a start queued behind the shared stop", async () => {
    let fetchCalls = 0;
    const dispatcher = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        }
    });

    const stopping = dispatcher.stop();
    const queuedStart = dispatcher.start();
    assert.equal(dispatcher.stop(), stopping, "the final stop shares the in-flight stop promise");
    await Promise.all([stopping, queuedStart]);
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/cancelled" }, { type: "cancelled", data: {} }),
        false
    );
    assert.equal(fetchCalls, 0);

    await dispatcher.start();
    assert.equal(
        await dispatcher.dispatch({ url: "https://hooks.example.com/retry" }, { type: "retry", data: {} }),
        true
    );
    await dispatcher.stop();
});

test("backend supervises webhook shutdown after producers but before the config database", () => {
    const source = fs.readFileSync(new URL("../src/backend.ts", import.meta.url), "utf8");
    const composition = fs.readFileSync(new URL("../src/webhooks/composeWebhooks.ts", import.meta.url), "utf8");
    const services = source.slice(source.indexOf("services: ["), source.indexOf("hostPlatform: host"));
    const sendIdempotency = services.indexOf("sendIdempotencyRuntime.service");
    const webhook = services.indexOf("webhooks.service");
    const transport = services.indexOf("httpService");
    const domainDrain = services.indexOf("messageFanout.drainService");

    assert.ok(
        sendIdempotency >= 0 && webhook >= 0 && transport >= 0 && domainDrain >= 0,
        "all lifecycle owners are supervised"
    );
    assert.ok(
        sendIdempotency < webhook && webhook < transport && transport < domainDrain,
        "forward order must place webhook before producer transports and the later domain drain"
    );
    assert.match(
        composition,
        /const dispatcher = new WebhookDispatcher[\s\S]*new WebhookSubscriber\(store, dispatcher,[\s\S]*start: \(\) => dispatcher\.start\(\)[\s\S]*stop: \(\) => dispatcher\.stop\(\)/,
        "the subscriber and lifecycle service must retain the same dispatcher instance"
    );
});

/** Give each webhook startup test its own throwaway config.db. */
async function withConfigDatabase(run: (database: TestApplicationDatabase) => Promise<void>): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-webhook-startup-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        await run(database);
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const WEBHOOK_PURGE_MARKER = "__bbd_webhook_plaintext_purge_pending_v1__";

test("a locked Keychain with a saved webhook signing secret turns webhooks off instead of stopping Gator", async () => {
    await withConfigDatabase(async database => {
        const secrets = new InMemorySecretStore();
        const vault = await VaultedConfigStore.create(new DrizzleConfigStore(database.connection), secrets, silent);
        await new DrizzleWebhookStore(database.connection, vault.secretEnvelopeVault).create({
            url: "https://hooks.example.com/locked",
            events: ["*"],
            secret: "PRIVATE_WEBHOOK_SIGNING_SECRET"
        });
        const storedRows = () => database.connection.sqlite.prepare("SELECT secret, secret_envelope FROM webhooks").all();
        const rowsBefore = storedRows();

        // The next start finds the login Keychain locked, so the vault starts degraded.
        secrets.setAvailable(false);
        const lockedVault = await VaultedConfigStore.create(new DrizzleConfigStore(database.connection), secrets, silent);
        const { logger, calls } = recordingLogger();
        const webhooks = composeWebhooks({
            connection: database.connection,
            secretEnvelopeVault: lockedVault.secretEnvelopeVault,
            logger,
            allow: () => true
        });

        assert.deepEqual(
            calls.filter(call => call.message.startsWith("webhooks: startup checks did not finish")),
            [
                {
                    message:
                        "webhooks: startup checks did not finish; stored webhooks are unchanged, but webhooks may not " +
                        "send until Gator restarts (usually the login Keychain was locked)",
                    args: []
                }
            ],
            "one fixed warning says why webhooks are off"
        );
        await webhooks.service.start();
        try {
            assert.deepEqual(await webhooks.service.health!(), {
                ok: false,
                detail: "webhook startup checks did not finish; webhooks may not send until Gator restarts",
                classification: { state: "degraded", requirement: "optional" }
            });
            // Listing still fails closed, so no webhook can be sent without its signature.
            const list = webhooks.operations.find(operation => operation.name === "list-webhooks")!;
            assert.deepEqual(await executeOperation(list, { input: {}, trusted: true }, ctx, auth), {
                status: 503,
                message: "Service Unavailable",
                error: {
                    message:
                        "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
                    type: "secret_storage_unavailable",
                    retryable: true
                }
            });
        } finally {
            await webhooks.service.stop!();
        }
        assert.deepEqual(storedRows(), rowsBefore, "the saved webhook and its encrypted secret are unchanged");
    });
});

test("a webhook purge that cannot finish at startup keeps its marker, and the next start finishes it", async () => {
    await withConfigDatabase(async database => {
        const sqlite = database.connection.sqlite;
        sqlite.prepare("INSERT INTO config (key, value) VALUES (?, ?)").run(WEBHOOK_PURGE_MARKER, "1");
        const markerPresent = () => sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get(WEBHOOK_PURGE_MARKER) !== undefined;
        const busyConnection: ApplicationDatabaseConnection = {
            sqlite,
            drizzle: database.connection.drizzle,
            compact: () => {
                throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
            }
        };

        const store = new DrizzleWebhookStore(busyConnection);
        assert.equal(store.startupMaintenanceFailed, true);
        assert.equal(markerPresent(), true, "the purge marker stays so the next start retries");

        const restarted = new DrizzleWebhookStore(database.connection);
        assert.equal(restarted.startupMaintenanceFailed, false);
        assert.equal(markerPresent(), false, "a start that can compact the database finishes the purge");
    });
});

test("an edit that leaves the secret alone keeps a legacy signing secret that could not be migrated yet", async () => {
    await withConfigDatabase(async database => {
        // An old version saved this webhook's signing secret as plain text.
        database.connection.sqlite
            .prepare("INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)")
            .run("legacy-webhook", "https://hooks.example.com/legacy", '["*"]', "legacy-signing-secret", 1);
        // The Keychain is locked, so startup cannot move that secret into encrypted storage.
        const lockedVault = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            new InMemorySecretStore(false),
            silent
        );
        const store = new DrizzleWebhookStore(database.connection, lockedVault.secretEnvelopeVault);
        assert.equal(store.startupMaintenanceFailed, true);

        await store.update("legacy-webhook", { url: "https://hooks.example.com/moved" });
        assert.deepEqual(
            (await store.list()).map(webhook => [webhook.url, webhook.secret]),
            [["https://hooks.example.com/moved", "legacy-signing-secret"]],
            "the edit keeps the signing secret instead of silently turning signing off"
        );
    });
});

test("the webhook service shows as degraded while a webhook keeps failing", async () => {
    await withConfigDatabase(async database => {
        await new DrizzleWebhookStore(database.connection).create({
            url: "https://hooks.example.com/refused",
            events: ["*"]
        });
        // The allow rule refuses every destination, so each delivery fails without any network use.
        const webhooks = composeWebhooks({ connection: database.connection, logger: silent, allow: () => false });
        await webhooks.service.start();
        try {
            assert.equal((await webhooks.service.health!()).ok, true);
            await webhooks.subscriber.onEvent("new-message", {});
            assert.deepEqual(await webhooks.service.health!(), {
                ok: false,
                detail: "webhook deliveries are failing; check Last delivered under API & Webhooks and the Gator log",
                classification: { state: "degraded", requirement: "optional" }
            });
        } finally {
            await webhooks.service.stop!();
        }
    });
});
