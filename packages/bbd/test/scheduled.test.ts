import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { InMemoryScheduledMessageStore, type ScheduledMessageStore } from "../src/scheduled/ScheduledMessage";
import { Scheduler } from "../src/scheduled/Scheduler";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import { composeScheduledMessages } from "../src/scheduled/composeScheduledMessages";
import { buildScheduledOperations } from "../src/api/operations/scheduledOperations";
import { executeOperation } from "../src/api/execute";
import {
    SecureBufferedAttachmentStager,
    UploadConcurrencyGate,
    UploadStagingError
} from "../src/api/attachmentUploadRoutes";
import { MessageDispatchError, MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import {
    IdempotencyCache,
    IdempotencyCacheError,
    type IdempotencyPersistence
} from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { FakeAttachmentStager } from "./fixtures/fakeAttachmentStager";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

/** Exercise the only supported private-byte read path, then re-arm the test row for later edits. */
async function claimAttachmentDataForTest(
    store: Pick<ScheduledMessageStore, "claim" | "resetStuck">,
    id: string
): Promise<string | undefined> {
    const claim = await store.claim(id, Number.MAX_SAFE_INTEGER);
    if (claim) assert.equal(await store.resetStuck(), 1, "the test claim is returned to pending");
    return claim?.attachmentData;
}

interface CapturedSchedulerLog {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface SchedulerLogCapture {
    logger: Logger;
    entries: CapturedSchedulerLog[];
    childBindings: Record<string, unknown>[];
}

const SCHEDULER_PRIVATE_CANARIES = [
    "UNLABELED_SCHEDULER_PRIVATE_PROSE",
    "iMessage;-;+15551234567",
    "PRIVATE_SCHEDULED_MESSAGE_CONTENT",
    "/Users/private/Library/Messages/Attachments/private-file.png",
    "scheduled-private-id-01J9PRIVATE",
    "scheduled:scheduled-private-id-01J9PRIVATE:0:text",
    "password=scheduled-secret",
    "Bearer scheduled-bearer-secret",
    "scheduled-secret",
    "scheduled-bearer-secret"
] as const;
const SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE =
    "Scheduled message delivery could not be confirmed. Check the conversation before trying again.";

function schedulerPrivateError(label: string, code: string = SCHEDULER_PRIVATE_CANARIES[4]): Error {
    return Object.assign(new Error(`${label}: ${SCHEDULER_PRIVATE_CANARIES.join(" | ")}`), { code, errno: 5 });
}

function makeSchedulerLogCapture(): SchedulerLogCapture {
    const entries: CapturedSchedulerLog[] = [];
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

function makeSchedulerLogSinkThrow(capture: SchedulerLogCapture, level: "info" | "error", error: Error): void {
    const original = level === "info" ? capture.logger.info : capture.logger.error;
    const throwingSink = (message: string, ...args: unknown[]): void => {
        original(message, ...args);
        throw error;
    };
    if (level === "info") capture.logger.info = throwingSink;
    else capture.logger.error = throwingSink;
}

function assertReviewedSchedulerLogs(
    capture: SchedulerLogCapture,
    expected: { level: LogLevel; message: string }[],
    forbidden: readonly string[] = []
): void {
    assert.deepEqual(capture.childBindings, [{ component: "Scheduler" }]);
    assert.deepEqual(
        capture.entries.map(({ level, message }) => ({ level, message })),
        expected
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string", "the reviewed message must be the sole string argument");
        assert.deepEqual(entry.args, [], "scheduler logger calls must receive exactly one reviewed string argument");
        assert.doesNotMatch(entry.message, /[\r\n]/, "reviewed scheduler logs remain single-line");
    }
    const retained = capture.entries.map(entry => entry.message).join("\n");
    for (const canary of [...SCHEDULER_PRIVATE_CANARIES, ...forbidden]) {
        assert.equal(retained.includes(canary), false, `retained scheduler logs must omit: ${canary}`);
    }
}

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
    calls = 0;
    async run(): Promise<string> {
        this.calls++;
        return "";
    }
}
const senderWith = (t: PrivateApiTransport, stager = new FakeAttachmentStager()) =>
    new MessageSender(t, new AppleScriptFallback(new FakeRunner(), silent), silent, stager);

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

/** A real config.db scheduled store holding one readable and one unreadable due row. */
async function withUnreadableScheduledRow(
    run: (fixture: { database: TestApplicationDatabase; validId: string; unreadableId: string }) => Promise<void>
): Promise<void> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-scheduled-unreadable-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const store = new DrizzleScheduledMessageStore(database.connection, { now: () => 1_000 });
        const valid = await store.create({ chatGuid: "c", text: "valid", scheduledFor: 1_000 });
        const unreadable = await store.create({ chatGuid: "c", text: "older version", scheduledFor: 1_000 });
        // Older versions accepted any method string; this build no longer knows this one.
        database.connection.sqlite
            .prepare("UPDATE scheduled_messages SET method = ? WHERE id = ?")
            .run("legacy-method", unreadable.id);
        await run({ database, validId: valid.id, unreadableId: unreadable.id });
    } finally {
        database.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
}

function storedStatus(database: TestApplicationDatabase, id: string): unknown {
    return database.connection.sqlite.prepare("SELECT status FROM scheduled_messages WHERE id = ?").get(id);
}

test("one unreadable stored row does not stop the Scheduler from sending the readable ones", async () => {
    await withUnreadableScheduledRow(async ({ database, validId, unreadableId }) => {
        const store = new DrizzleScheduledMessageStore(database.connection, { now: () => 5_000 });
        const transport = new FakeTransport();
        const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5_000 });

        assert.equal(await scheduler.tick(), 1, "the readable due row is sent");
        assert.equal(transport.requests.length, 1);
        assert.deepEqual(storedStatus(database, validId), { status: "sent" });
        assert.deepEqual(storedStatus(database, unreadableId), { status: "pending" }, "never written or sent");
    });
});

test("composed scheduled messages warn once about unreadable rows and note when none remain", async () => {
    await withUnreadableScheduledRow(async ({ database, unreadableId }) => {
        const capture = makeSchedulerLogCapture();
        const transport = new FakeTransport();
        const composed = composeScheduledMessages({
            connection: database.connection,
            sender: senderWith(transport),
            logger: capture.logger,
            idempotency: new IdempotencyCache<unknown>({ now: () => 5_000 }),
            onChange: () => {},
            intervalMs: 60_000,
            now: () => 5_000
        });
        await composed.service.start();
        try {
            assert.equal(await composed.manualTick(), 1);
            assert.equal(await composed.manualTick(), 0);
            const skippedLines = (): string[] =>
                capture.entries
                    .filter(entry => entry.message.startsWith("scheduler: stored scheduled messages"))
                    .map(entry => `${entry.level}:${entry.message}`);
            assert.deepEqual(skippedLines(), [
                "warn:scheduler: stored scheduled messages could not be read and are skipped; " +
                    "other scheduled messages keep sending; skipped_count=1"
            ]);
            assert.equal(transport.requests.length, 1);
            assert.equal(
                (await composed.service.health?.())?.ok,
                true,
                "every readable message still sends, so scheduler health is unchanged"
            );

            // delete() never parses the row, so it can still remove the unreadable one.
            assert.equal(await new DrizzleScheduledMessageStore(database.connection).delete(unreadableId), true);
            assert.equal(await composed.manualTick(), 0);
            await composed.manualTick();
            assert.equal(skippedLines().length, 1, "the warning is not repeated");
            assert.deepEqual(
                capture.entries
                    .filter(entry => entry.message === "scheduler: no unreadable scheduled messages remain")
                    .map(entry => entry.level),
                ["info"]
            );
            for (const entry of capture.entries) assert.deepEqual(entry.args, []);
        } finally {
            await composed.service.stop?.();
        }
    });
});

test("a send failure remains failed when its diagnostic logger throws (and is not retried)", async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(capture, "error", schedulerPrivateError("send diagnostic logger failure", "ENOSPC"));
    const store = new InMemoryScheduledMessageStore({ genId: () => "842b9cf8-4278-4ed1-98d8-c085bdb7874e" });
    const created = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0
    });
    const transport = new FakeTransport();
    const privateFailure = `send rejected: ${SCHEDULER_PRIVATE_CANARIES.join(" | ")}`;
    transport.response = { error: privateFailure };
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, { now: () => 1000 });
    assert.equal(await scheduler.tick(), 0, "the logger cannot interrupt terminal failure persistence");
    const msg = (await store.list())[0]!;
    assert.equal(msg.status, "failed");
    assert.equal(msg.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
    for (const canary of SCHEDULER_PRIVATE_CANARIES) {
        assert.equal(msg.error.includes(canary), false, `the persisted failure must omit: ${canary}`);
    }

    const operations = buildScheduledOperations({ store });
    const listOperation = operations.find(operation => operation.name === "list-scheduled-messages")!;
    const listed = await executeOperation(listOperation, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(listed.status, 200);
    const listedMessage = (listed.data as { scheduledMessages: Array<{ status: string; error?: string }> })
        .scheduledMessages[0]!;
    assert.equal(listedMessage.status, "failed");
    assert.equal(listedMessage.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
    for (const canary of SCHEDULER_PRIVATE_CANARIES) {
        assert.equal(listedMessage.error!.includes(canary), false, `the list response failure must omit: ${canary}`);
    }

    assert.equal(transport.requests.length, 1, "the send boundary was reached");
    assert.equal(await scheduler.tick(), 0, "the failed message is not retried as pending");
    assert.equal(transport.requests.length, 1, "the failed message reaches the send boundary only once");
    assertReviewedSchedulerLogs(
        capture,
        [
            {
                level: "error",
                message: "scheduler: send failed; terminalIntent=failed; completedParts=0; details=omitted"
            }
        ],
        [created.id]
    );
});

test("scheduler notifies once after each successful sent, rescheduled, or failed lifecycle write", async () => {
    const store = new InMemoryScheduledMessageStore();
    const sent = await store.create({ chatGuid: "c", text: "one time", scheduledFor: 1000 });
    const recurring = await store.create({
        chatGuid: "c",
        text: "repeat",
        scheduledFor: 1000,
        schedule: { type: "recurring", interval: 1, intervalType: "daily" }
    });
    const failed = await store.create({
        chatGuid: "c",
        text: "",
        scheduledFor: 1000,
        attachmentName: "missing.bin"
    });
    const observed: Array<Record<string, { status: string; scheduledFor: number; sentAt?: number }>> = [];
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, {
        now: () => 5000,
        onChange: async () => {
            observed.push(
                Object.fromEntries(
                    (await store.list()).map(message => [
                        message.id,
                        { status: message.status, scheduledFor: message.scheduledFor, sentAt: message.sentAt }
                    ])
                )
            );
        }
    });

    assert.equal(await scheduler.tick(), 2, "the failed delivery is not counted as sent");
    assert.equal(observed.length, 3);
    assert.equal(observed[0]![sent.id]!.status, "sent", "markSent is visible before its callback");
    assert.equal(observed[1]![recurring.id]!.status, "pending", "reschedule is visible before its callback");
    assert.equal(
        observed[1]![recurring.id]!.scheduledFor,
        1000 + 86_400_000,
        "the callback observes the re-armed time"
    );
    assert.equal(observed[2]![failed.id]!.status, "failed", "markFailed is visible before its callback");
    assert.equal((await store.get(recurring.id))!.scheduledFor, 1000 + 86_400_000);

    await scheduler.tick();
    assert.equal(observed.length, 3, "an empty tick is a no-op and does not notify");
});

test("a rejected notification and throwing logger cannot turn markSent into markFailed", async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(
        capture,
        "error",
        schedulerPrivateError("notification diagnostic logger failure", "ENOSPC")
    );
    const notificationError = schedulerPrivateError("notification private failure", "EIO");
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 1000
    });
    let notifications = 0;
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, {
        now: () => 5000,
        onChange: () => {
            notifications++;
            return Promise.reject(notificationError);
        }
    });

    assert.equal(await scheduler.tick(), 1);
    assert.equal((await store.get(message.id))!.status, "sent", "the committed status remains truthful");
    assert.equal(notifications, 1, "the sink is attempted exactly once");
    assertReviewedSchedulerLogs(
        capture,
        [
            {
                level: "error",
                message: "scheduler: change notification failed; persisted=true; code=EIO errno=5"
            }
        ],
        [message.id]
    );
});

test("a never-settling change notification is deadline-bounded after persistence", { concurrency: false }, async () => {
    const capture = makeSchedulerLogCapture();
    const events: string[] = [];
    const persistence: IdempotencyPersistence<unknown> = {
        load: () => [],
        lookup: () => undefined,
        reserve: () => {
            events.push("idempotency:reserve");
            return { kind: "reserved" };
        },
        settleProvisional: () => events.push("idempotency:provisional"),
        settleSuccess: () => events.push("idempotency:success"),
        settleFailure: () => events.push("idempotency:failure"),
        remove: () => events.push("idempotency:remove")
    };
    const idempotency = new IdempotencyCache<unknown>({ persistence, now: () => 1_000 });
    const store = new InMemoryScheduledMessageStore();
    const message = await store.create({ chatGuid: "c", text: "notify once", scheduledFor: 0 });
    const transport = new FakeTransport();
    let enterNotification: () => void = () => {};
    const notificationEntered = new Promise<void>(resolve => {
        enterNotification = resolve;
    });
    let rejectNotification: (reason?: unknown) => void = () => {};
    const notification = new Promise<never>((_resolve, reject) => {
        rejectNotification = reject;
    });
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
        now: () => 1_000,
        idempotency,
        changeNotificationTimeoutMs: 10,
        onChange: () => {
            events.push("notification:entered");
            enterNotification();
            return notification;
        }
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    let watchdog: ReturnType<typeof setTimeout> | undefined;

    process.on("unhandledRejection", onUnhandled);
    try {
        const timed = new Promise<never>((_resolve, reject) => {
            watchdog = setTimeout(() => reject(new Error("scheduler notification deadline test timed out")), 1_000);
        });
        const ticking = scheduler.tick();
        await Promise.race([notificationEntered, timed]);
        const stopping = scheduler.stop();
        const settled = Promise.all([ticking, stopping]);

        const [sent] = await Promise.race([settled, timed]);
        assert.equal(sent, 1);
        assert.equal((await store.get(message.id))!.status, "sent");
        assert.equal(transport.requests.length, 1, "the committed delivery remains single-shot");
        assert.deepEqual(events, [
            "idempotency:reserve",
            "idempotency:provisional",
            "notification:entered",
            "idempotency:success"
        ]);
        assert.equal(await scheduler.tick(), 0, "the completed stop keeps later ticks suppressed");
        assertReviewedSchedulerLogs(capture, [
            {
                level: "error",
                message: "scheduler: change notification deadline expired; persisted=true"
            }
        ]);

        rejectNotification(schedulerPrivateError("late notification private failure", "EIO"));
        await new Promise<void>(resolve => setImmediate(resolve));
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(unhandled, [], "a rejection after the deadline remains observed");
    } finally {
        if (watchdog) clearTimeout(watchdog);
        process.off("unhandledRejection", onUnhandled);
        idempotency.close();
    }
});

test("a committed one-time terminal write whose response is lost is reconciled without a failure overwrite", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 1000
    });
    const before = { ...message };
    const realGet = store.get.bind(store);
    const realMarkSent = store.markSent.bind(store);
    const realMarkFailed = store.markFailed.bind(store);
    let reconciliationReads = 0;
    let terminalWrites = 0;
    let failureWrites = 0;
    store.get = async id => {
        reconciliationReads += 1;
        return realGet(id);
    };
    store.markSent = async (id, claimedScheduledFor, sentAt) => {
        terminalWrites += 1;
        const applied = await realMarkSent(id, claimedScheduledFor, sentAt);
        assert.ok(applied, "the one-time terminal write committed before its response was lost");
        throw schedulerPrivateError("markSent response lost");
    };
    store.markFailed = async (id, claimedScheduledFor, error) => {
        failureWrites += 1;
        return realMarkFailed(id, claimedScheduledFor, error);
    };

    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    const realConfirm = idempotency.confirmProvisionalSuccess.bind(idempotency);
    const confirmations: string[] = [];
    idempotency.confirmProvisionalSuccess = (key, fingerprint) => {
        confirmations.push(key);
        realConfirm(key, fingerprint);
    };
    let notifications = 0;
    try {
        const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, {
            now: () => 5000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        assert.equal(await scheduler.tick(), 1, "the exact durable sent result still counts");
        assert.deepEqual(await realGet(message.id), {
            ...before,
            status: "sent",
            sentAt: 5000
        });
        assert.equal(terminalWrites, 1);
        assert.equal(reconciliationReads, 1);
        assert.equal(failureWrites, 0, "a lost success response never triggers markFailed");
        assert.equal(notifications, 1, "the reconciled lifecycle change notifies exactly once");
        assert.deepEqual(confirmations, [`scheduled:${message.id}:1000:text`]);
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: terminal persistence response uncertain; intent=sent; errno=5"
                }
            ],
            [message.id]
        );
    } finally {
        idempotency.close();
    }
});

test("a committed recurring re-arm whose response is lost is reconciled exactly once", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 1000,
        schedule: { type: "recurring", interval: 1, intervalType: "daily" }
    });
    const realGet = store.get.bind(store);
    const realReschedule = store.reschedule.bind(store);
    const realMarkFailed = store.markFailed.bind(store);
    let reconciliationReads = 0;
    let terminalWrites = 0;
    let failureWrites = 0;
    store.get = async id => {
        reconciliationReads += 1;
        return realGet(id);
    };
    store.reschedule = async (id, claimedScheduledFor, nextScheduledFor, sentAt) => {
        terminalWrites += 1;
        const applied = await realReschedule(id, claimedScheduledFor, nextScheduledFor, sentAt);
        assert.ok(applied, "the recurring terminal write committed before its response was lost");
        throw schedulerPrivateError("reschedule response lost");
    };
    store.markFailed = async (id, claimedScheduledFor, error) => {
        failureWrites += 1;
        return realMarkFailed(id, claimedScheduledFor, error);
    };

    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    const realConfirm = idempotency.confirmProvisionalSuccess.bind(idempotency);
    const confirmations: string[] = [];
    idempotency.confirmProvisionalSuccess = (key, fingerprint) => {
        confirmations.push(key);
        realConfirm(key, fingerprint);
    };
    let notifications = 0;
    try {
        const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, {
            now: () => 5000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        assert.equal(await scheduler.tick(), 1);
        const current = (await realGet(message.id))!;
        assert.equal(current.status, "pending");
        assert.equal(current.scheduledFor, 1000 + 86_400_000);
        assert.equal(current.sentAt, 5000);
        assert.equal(current.error, undefined);
        assert.equal(terminalWrites, 1);
        assert.equal(reconciliationReads, 1);
        assert.equal(failureWrites, 0);
        assert.equal(notifications, 1);
        assert.deepEqual(confirmations, [`scheduled:${message.id}:1000:text`]);
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: terminal persistence response uncertain; intent=rescheduled; errno=5"
                }
            ],
            [message.id]
        );
    } finally {
        idempotency.close();
    }
});

test("a committed failed write whose response is lost cannot reactivate a legacy scheduled attachment", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 1000,
        attachmentName: "private-file.png",
        attachmentData: Buffer.from("private attachment bytes").toString("base64")
    });
    const realGet = store.get.bind(store);
    const realMarkFailed = store.markFailed.bind(store);
    let reconciliationReads = 0;
    let terminalWrites = 0;
    store.get = async id => {
        reconciliationReads += 1;
        return realGet(id);
    };
    store.markFailed = async (id, claimedScheduledFor, error) => {
        terminalWrites += 1;
        const applied = await realMarkFailed(id, claimedScheduledFor, error);
        assert.ok(applied, "the failed lifecycle write committed before its response was lost");
        throw schedulerPrivateError("markFailed response lost");
    };

    const transport = new FakeTransport();
    transport.send = async request => {
        transport.requests.push(request);
        return transport.requests.length === 1
            ? { identifier: "ATTACHMENT-GUID" }
            : { error: SCHEDULER_PRIVATE_CANARIES[0] };
    };
    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    const realConfirm = idempotency.confirmProvisionalSuccess.bind(idempotency);
    const confirmations: string[] = [];
    idempotency.confirmProvisionalSuccess = (key, fingerprint) => {
        confirmations.push(key);
        realConfirm(key, fingerprint);
    };
    let notifications = 0;
    try {
        const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
            now: () => 5000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        assert.equal(await scheduler.tick(), 0, "a durable failed delivery is not counted as sent");
        const current = (await realGet(message.id))!;
        assert.equal(current.status, "failed");
        assert.equal(current.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        assert.equal(terminalWrites, 1);
        assert.equal(reconciliationReads, 1);
        assert.deepEqual(transport.requests, [], "retired generic helper attachment is never dispatched");
        assert.deepEqual(confirmations, [], "no unsent attachment may be finalized");
        assert.equal(notifications, 1);
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: send failed; terminalIntent=failed; completedParts=0; details=omitted"
                },
                {
                    level: "error",
                    message: "scheduler: terminal persistence response uncertain; intent=failed; errno=5"
                }
            ],
            [message.id]
        );
    } finally {
        idempotency.close();
    }
});

test("an explicit terminal CAS miss does not inspect or overwrite a reset-and-reclaimed occurrence", async () => {
    const store = new InMemoryScheduledMessageStore();
    const message = await store.create({ chatGuid: "c", text: "one owner at a time", scheduledFor: 1000 });
    const realGet = store.get.bind(store);
    const realMarkFailed = store.markFailed.bind(store);
    let reconciliationReads = 0;
    let failureWrites = 0;
    store.get = async id => {
        reconciliationReads += 1;
        return realGet(id);
    };
    store.markSent = async (id, claimedScheduledFor) => {
        assert.equal(await store.resetStuck(), 1);
        assert.ok(await store.claim(id, claimedScheduledFor), "a new generation reclaims the same occurrence");
        return null;
    };
    store.markFailed = async (id, claimedScheduledFor, error) => {
        failureWrites += 1;
        return realMarkFailed(id, claimedScheduledFor, error);
    };

    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    let confirmations = 0;
    idempotency.confirmProvisionalSuccess = () => {
        confirmations += 1;
    };
    let notifications = 0;
    try {
        const scheduler = new Scheduler(store, senderWith(new FakeTransport()), silent, {
            now: () => 5000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        await assert.rejects(scheduler.tick(), {
            name: "Error",
            message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
        });
        assert.equal(reconciliationReads, 0, "an explicit CAS miss is not attributed to another actor's state");
        assert.equal(failureWrites, 0, "the newer claim is not rewritten as failed");
        assert.equal((await realGet(message.id))!.status, "sending");
        assert.equal(notifications, 0);
        assert.equal(confirmations, 0, "the original provisional remains fail-closed");
    } finally {
        idempotency.close();
    }
});

test("an unexpected non-null terminal result is not treated as this tick's committed outcome", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 1000
    });
    const realGet = store.get.bind(store);
    const realMarkFailed = store.markFailed.bind(store);
    let terminalWrites = 0;
    let reconciliationReads = 0;
    let failureWrites = 0;
    store.get = async id => {
        reconciliationReads += 1;
        return realGet(id);
    };
    store.markSent = async id => {
        terminalWrites += 1;
        const current = (await realGet(id))!;
        return { ...current, status: "failed", error: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE };
    };
    store.markFailed = async (id, claimedScheduledFor, error) => {
        failureWrites += 1;
        return realMarkFailed(id, claimedScheduledFor, error);
    };

    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    let confirmations = 0;
    idempotency.confirmProvisionalSuccess = () => {
        confirmations += 1;
    };
    let notifications = 0;
    try {
        const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, {
            now: () => 5000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        await assert.rejects(scheduler.tick(), {
            name: "Error",
            message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
        });
        assert.equal(terminalWrites, 1);
        assert.equal(reconciliationReads, 0, "a contract-violating return is not attributed by a second read");
        assert.equal(failureWrites, 0);
        assert.equal((await realGet(message.id))!.status, "sending", "the unproved result does not mutate the claim");
        assert.equal(notifications, 0);
        assert.equal(confirmations, 0);
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: terminal persistence returned unexpected state; intent=sent"
                }
            ],
            [message.id]
        );
    } finally {
        idempotency.close();
    }
});

test("a pre-commit terminal rejection stays unconfirmed when reconciliation is missing or unreadable", async t => {
    for (const mode of ["missing", "read-error"] as const) {
        await t.test(mode, async () => {
            const capture = makeSchedulerLogCapture();
            const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
            const message = await store.create({
                chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
                text: SCHEDULER_PRIVATE_CANARIES[2],
                scheduledFor: 1000
            });
            const realGet = store.get.bind(store);
            const realMarkFailed = store.markFailed.bind(store);
            let failureWrites = 0;
            store.markSent = async () => {
                throw schedulerPrivateError("markSent pre-commit rejection");
            };
            store.get =
                mode === "missing"
                    ? async () => undefined
                    : async () => {
                          throw schedulerPrivateError("terminal reconciliation read rejected", "EIO");
                      };
            store.markFailed = async (id, claimedScheduledFor, error) => {
                failureWrites += 1;
                return realMarkFailed(id, claimedScheduledFor, error);
            };

            const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
            let confirmations = 0;
            idempotency.confirmProvisionalSuccess = () => {
                confirmations += 1;
            };
            let notifications = 0;
            try {
                const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, {
                    now: () => 5000,
                    idempotency,
                    onChange: () => {
                        notifications += 1;
                    }
                });

                await assert.rejects(scheduler.tick(), {
                    name: "Error",
                    message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
                });
                assert.equal((await realGet(message.id))!.status, "sending");
                assert.equal(failureWrites, 0);
                assert.equal(notifications, 0);
                assert.equal(confirmations, 0);
                assertReviewedSchedulerLogs(
                    capture,
                    [
                        {
                            level: "error",
                            message: "scheduler: terminal persistence response uncertain; intent=sent; errno=5"
                        },
                        ...(mode === "read-error"
                            ? [
                                  {
                                      level: "error" as const,
                                      message:
                                          "scheduler: terminal persistence reconciliation failed; intent=sent; code=EIO errno=5"
                                  }
                              ]
                            : [])
                    ],
                    [message.id]
                );
            } finally {
                idempotency.close();
            }
        });
    }
});

test("a ledger finalization failure and throwing logger cannot undo a sent row", async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(capture, "error", schedulerPrivateError("ledger diagnostic logger failure", "ENOSPC"));
    const ledgerError = schedulerPrivateError("ledger finalization private failure");
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0
    });
    const idempotency = new IdempotencyCache<unknown>({ now: () => 1000 });
    let finalizedKey: string | undefined;
    idempotency.confirmProvisionalSuccess = (key, _fingerprint) => {
        finalizedKey = key;
        throw ledgerError;
    };

    try {
        const transport = new FakeTransport();
        const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
            now: () => 1000,
            idempotency
        });
        assert.equal(await scheduler.tick(), 1);
        assert.equal(transport.requests.length, 1, "the delivery completed before ledger finalization");
        assert.equal((await store.get(message.id))!.status, "sent", "the persisted terminal outcome remains unchanged");
        assert.equal(finalizedKey, SCHEDULER_PRIVATE_CANARIES[5], "the ledger-finalization path was reached");
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: ledger finalization failed; provisional=true; errno=5"
                }
            ],
            [message.id, finalizedKey!]
        );
    } finally {
        idempotency.close();
    }
});

test("a committed idempotency finalization whose response is lost is reconciled without a duplicate send", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-scheduled-ledger-response-loss-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const message = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0
    });
    const transport = new FakeTransport();
    let provisionalWrites = 0;
    let successWrites = 0;
    let reconciliationReads = 0;
    let notifications = 0;
    let durable: SqliteIdempotencyStore<unknown> | undefined;
    let idempotency: IdempotencyCache<unknown> | undefined;

    try {
        durable = new SqliteIdempotencyStore<unknown>(dbPath);
        const persistence: IdempotencyPersistence<unknown> = {
            load: (nowMs, maxEntries) => durable!.load(nowMs, maxEntries),
            lookup: (key, nowMs) => {
                reconciliationReads += 1;
                return durable!.lookup(key, nowMs);
            },
            reserve: (key, fingerprint, token, nowMs, maxEntries) =>
                durable!.reserve(key, fingerprint, token, nowMs, maxEntries),
            settleProvisional: (key, token, value) => {
                provisionalWrites += 1;
                durable!.settleProvisional(key, token, value);
            },
            settleSuccess: (key, token, value, expiresAt) => {
                successWrites += 1;
                durable!.settleSuccess(key, token, value, expiresAt);
                throw schedulerPrivateError("idempotency finalization response lost", "EIO");
            },
            settleFailure: (key, fingerprint, token, expectedState, expectedSuccessExpiresAt) =>
                durable!.settleFailure(key, fingerprint, token, expectedState, expectedSuccessExpiresAt),
            remove: (key, token, expectedState) => durable!.remove(key, token, expectedState),
            close: () => durable!.close()
        };
        idempotency = new IdempotencyCache<unknown>({
            ttlMs: 10_000,
            persistence,
            now: () => 1_000
        });
        const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
            now: () => 1_000,
            idempotency,
            onChange: () => {
                notifications += 1;
            }
        });

        assert.equal(await scheduler.tick(), 1);
        assert.equal(transport.requests.length, 1, "the provider dispatch remains single-shot");
        assert.equal((await store.get(message.id))!.status, "sent");
        assert.equal(notifications, 1);
        assert.equal(provisionalWrites, 1);
        assert.equal(successWrites, 1, "the lost response never retries the success write");
        assert.equal(reconciliationReads, 1, "the exact committed success is read once");
        const persisted = durable.lookup(SCHEDULER_PRIVATE_CANARIES[5], 1_000);
        assert.ok(persisted);
        assert.equal(persisted.key, SCHEDULER_PRIVATE_CANARIES[5]);
        assert.equal(persisted.state, "success");
        assert.equal(persisted.expiresAt, 11_000);
        assert.deepEqual(persisted.value, { accepted: true });
        assertReviewedSchedulerLogs(capture, [], [message.id]);
    } finally {
        idempotency?.close();
        durable?.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("overlapping ticks claim each due row exactly once (no double-send) (audit F11)", async () => {
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "one", scheduledFor: 0 });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 1000 });

    // Two ticks racing the same due set: the claim must let exactly one of them send.
    const firstTick = scheduler.tick();
    const secondTick = scheduler.tick();
    assert.notEqual(firstTick, secondTick, "overlapping ticks retain distinct work leases");
    const [a, b] = await Promise.all([firstTick, secondTick]);
    assert.equal(a + b, 1, "exactly one tick sent the row");
    assert.equal(transport.requests.length, 1, "the message was sent exactly once");
    assert.equal((await store.list())[0]!.status, "sent");
});

test("overlapping active ticks receive independent health windows", async () => {
    const store = new InMemoryScheduledMessageStore();
    let enterFirstDue: () => void = () => {};
    let enterSecondDue: () => void = () => {};
    let releaseFirstDue: () => void = () => {};
    let releaseSecondDue: () => void = () => {};
    const firstDueEntered = new Promise<void>(resolve => {
        enterFirstDue = resolve;
    });
    const secondDueEntered = new Promise<void>(resolve => {
        enterSecondDue = resolve;
    });
    const firstDueGate = new Promise<void>(resolve => {
        releaseFirstDue = resolve;
    });
    const secondDueGate = new Promise<void>(resolve => {
        releaseSecondDue = resolve;
    });
    let dueCalls = 0;
    store.due = async () => {
        dueCalls += 1;
        if (dueCalls === 1) {
            enterFirstDue();
            await firstDueGate;
        } else if (dueCalls === 2) {
            enterSecondDue();
            await secondDueGate;
        }
        return [];
    };

    let healthNow = 10_000;
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), silent, {
        intervalMs: 60_000,
        now: () => 1_000,
        healthNow: () => healthNow
    });
    const healthy = {
        ok: true,
        detail: "scheduled-message scheduler is running",
        classification: { state: "healthy", requirement: "required" }
    } as const;
    const overdue = {
        ok: false,
        detail: "scheduled-message scheduler tick has not settled within its health window",
        classification: { state: "degraded", requirement: "required" }
    } as const;
    let firstTick: Promise<number> | undefined;
    let secondTick: Promise<number> | undefined;

    try {
        await scheduler.start();
        firstTick = scheduler.tick();
        await firstDueEntered;
        assert.deepEqual(scheduler.health(), healthy);

        healthNow += 30_000;
        secondTick = scheduler.tick();
        assert.notEqual(firstTick, secondTick, "overlapping ticks retain distinct work leases");
        await secondDueEntered;
        healthNow += 29_999;
        assert.deepEqual(scheduler.health(), healthy, "the oldest active tick remains healthy at 59,999ms");
        healthNow += 1;
        assert.deepEqual(scheduler.health(), overdue, "the oldest active tick becomes overdue at 60,000ms");

        releaseFirstDue();
        assert.equal(await firstTick, 0);
        assert.deepEqual(scheduler.health(), healthy, "the younger active tick does not inherit the settled age");
        healthNow += 29_999;
        assert.deepEqual(scheduler.health(), healthy, "the younger tick retains its own full health window");
        healthNow += 1;
        assert.deepEqual(scheduler.health(), overdue, "the younger tick reaches only its own deadline");

        releaseSecondDue();
        assert.equal(await secondTick, 0);
        assert.equal(dueCalls, 2);
        assert.deepEqual(scheduler.health(), healthy, "settling every active tick clears the age signal");
    } finally {
        releaseFirstDue();
        releaseSecondDue();
        await Promise.allSettled([firstTick, secondTick].filter((tick): tick is Promise<number> => tick !== undefined));
        await scheduler.stop();
    }
});

test("a repeated start cannot reset an actively sending row or duplicate its delivery", async () => {
    const store = new InMemoryScheduledMessageStore();
    const message = await store.create({ chatGuid: "c", text: "one", scheduledFor: 0 });
    const realResetStuck = store.resetStuck.bind(store);
    let resetAttempts = 0;
    store.resetStuck = async () => {
        resetAttempts += 1;
        return realResetStuck();
    };

    let markDispatchStarted: () => void = () => {};
    let releaseDispatch: () => void = () => {};
    const dispatchStarted = new Promise<void>(resolve => {
        markDispatchStarted = resolve;
    });
    const dispatchGate = new Promise<void>(resolve => {
        releaseDispatch = resolve;
    });
    const transport = new FakeTransport();
    transport.send = async request => {
        transport.requests.push(request);
        markDispatchStarted();
        await dispatchGate;
        return { identifier: "GUID" };
    };
    const scheduler = new Scheduler(store, senderWith(transport), silent, {
        now: () => 1000,
        intervalMs: 60_000
    });

    try {
        const ready = scheduler.start();
        await ready;
        const ticking = scheduler.tick();
        await dispatchStarted;
        assert.equal((await store.get(message.id))!.status, "sending");

        assert.equal(scheduler.start(), ready, "the live generation retains its exact readiness lease");
        await ready;
        assert.equal(resetAttempts, 1, "a repeated start cannot rerun crash recovery");
        assert.equal((await store.get(message.id))!.status, "sending");

        releaseDispatch();
        assert.equal(await ticking, 1);
        assert.equal(transport.requests.length, 1, "the claimed message is delivered exactly once");
        assert.equal((await store.get(message.id))!.status, "sent");
    } finally {
        releaseDispatch();
        await scheduler.stop();
    }
});

test("tick is drain-owned before a synchronous clock can re-enter stop", async () => {
    const store = new InMemoryScheduledMessageStore();
    let dueCalls = 0;
    let markDueEntered: () => void = () => {};
    let releaseDue: () => void = () => {};
    const dueEntered = new Promise<void>(resolve => {
        markDueEntered = resolve;
    });
    const dueGate = new Promise<void>(resolve => {
        releaseDue = resolve;
    });
    store.due = async () => {
        dueCalls += 1;
        markDueEntered();
        await dueGate;
        return [];
    };

    let scheduler!: Scheduler;
    let stoppingFromClock: Promise<void> | undefined;
    let clockCalls = 0;
    scheduler = new Scheduler(store, senderWith(new FakeTransport()), silent, {
        now: () => {
            clockCalls += 1;
            stoppingFromClock = scheduler.stop();
            return 1_000;
        }
    });

    try {
        const ticking = scheduler.tick();
        assert.equal(clockCalls, 0, "the dependency path starts only after the tick lease is published");
        await dueEntered;
        const stopping = stoppingFromClock;
        assert.ok(stopping, "the injected clock re-entered stop");
        assert.equal(scheduler.stop(), stopping, "repeated stop shares the reentrant drain");

        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop remains pending while the admitted store read is blocked");

        releaseDue();
        assert.equal(await ticking, 0, "the accepted pre-stop tick completes normally");
        await stopping;
        assert.equal(clockCalls, 1);
        assert.equal(dueCalls, 1);
        assert.equal(await scheduler.tick(), 0, "post-stop ticks remain suppressed");
        assert.equal(dueCalls, 1);
    } finally {
        releaseDue();
        await scheduler.stop();
    }
});

test("tick rejection stays drain-owned when the store synchronously re-enters stop", async () => {
    const sentinel = new Error("scheduler due sentinel");
    const store = new InMemoryScheduledMessageStore();
    let dueCalls = 0;
    let dueAdmitted = false;
    let markDueEntered: () => void = () => {};
    let rejectDue: (reason?: unknown) => void = () => {};
    const dueEntered = new Promise<void>(resolve => {
        markDueEntered = resolve;
    });
    const dueGate = new Promise<never>((_resolve, reject) => {
        rejectDue = reject;
    });
    void dueGate.catch(() => undefined);

    let scheduler!: Scheduler;
    let stoppingFromStore: Promise<void> | undefined;
    store.due = () => {
        dueCalls += 1;
        dueAdmitted = true;
        stoppingFromStore = scheduler.stop();
        markDueEntered();
        return dueGate;
    };
    scheduler = new Scheduler(store, senderWith(new FakeTransport()), silent, { now: () => 1_000 });

    let ticking: Promise<number> | undefined;
    try {
        ticking = scheduler.tick();
        void ticking.catch(() => undefined);
        await dueEntered;
        const stopping = stoppingFromStore;
        assert.ok(stopping, "the store re-entered stop before returning its Promise");
        assert.equal(scheduler.stop(), stopping, "repeated stop shares the exact rejection drain");

        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop cannot resolve before the admitted rejection settles");

        rejectDue(sentinel);
        await assert.rejects(ticking, error => {
            assert.equal(error, sentinel, "the manual tick preserves the exact dependency rejection");
            return true;
        });
        await stopping;
        assert.equal(stopSettled, true);
        assert.equal(dueCalls, 1);
        assert.equal(await scheduler.tick(), 0, "the rejected drain cannot reopen admission");
        assert.equal(dueCalls, 1);
    } finally {
        if (dueAdmitted) rejectDue(new Error("test cleanup"));
        await Promise.allSettled([ticking ?? Promise.resolve(0), scheduler.stop()]);
    }
});

test("stop drains an accepted tick through scheduled and idempotency persistence, then suppresses new ticks", async () => {
    const events: string[] = [];
    const persistence: IdempotencyPersistence<unknown> = {
        load: () => [],
        lookup: () => undefined,
        reserve: () => {
            events.push("idempotency:reserve");
            return { kind: "reserved" };
        },
        settleProvisional: () => events.push("idempotency:provisional"),
        settleSuccess: () => events.push("idempotency:success"),
        settleFailure: () => events.push("idempotency:failure"),
        remove: () => events.push("idempotency:remove")
    };
    const idempotency = new IdempotencyCache<unknown>({ persistence, now: () => 1000 });
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "drain me", scheduledFor: 0 });
    const realDue = store.due.bind(store);
    const realClaim = store.claim.bind(store);
    const realMarkSent = store.markSent.bind(store);
    let dueCalls = 0;
    store.due = async nowMs => {
        dueCalls += 1;
        return realDue(nowMs);
    };
    store.claim = async (id, nowMs) => {
        events.push("scheduled:claim");
        return realClaim(id, nowMs);
    };
    store.markSent = async (id, claimedScheduledFor, sentAt) => {
        events.push("scheduled:mark-sent");
        return realMarkSent(id, claimedScheduledFor, sentAt);
    };

    let dispatchStarted!: () => void;
    let releaseDispatch!: () => void;
    const dispatching = new Promise<void>(resolve => (dispatchStarted = resolve));
    const dispatchGate = new Promise<void>(resolve => (releaseDispatch = resolve));
    const transport = new FakeTransport();
    transport.send = async request => {
        transport.requests.push(request);
        events.push("dispatch:started");
        dispatchStarted();
        await dispatchGate;
        events.push("dispatch:finished");
        return { identifier: "GUID" };
    };
    const scheduler = new Scheduler(store, senderWith(transport), silent, {
        now: () => 1000,
        idempotency
    });

    try {
        const ticking = scheduler.tick();
        await dispatching;
        const stopping = scheduler.stop();
        assert.equal(scheduler.stop(), stopping, "repeated stop calls share the same drain");
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop remains pending while the accepted send is blocked");
        assert.equal(await scheduler.tick(), 0, "shutdown suppresses a new tick");
        assert.equal(dueCalls, 1, "the suppressed tick never reaches scheduled persistence");

        releaseDispatch();
        assert.equal(await ticking, 1);
        await stopping;
        events.push("stop:resolved");
        assert.deepEqual(events, [
            "scheduled:claim",
            "idempotency:reserve",
            "dispatch:started",
            "dispatch:finished",
            "idempotency:provisional",
            "scheduled:mark-sent",
            "idempotency:success",
            "stop:resolved"
        ]);

        const callsAtStop = events.length;
        assert.equal(await scheduler.tick(), 0);
        await Promise.resolve();
        assert.equal(events.length, callsAtStop, "no scheduled or idempotency write starts after stop resolves");
        assert.equal(dueCalls, 1);
    } finally {
        idempotency.close();
    }
});

test("stop resolves after an accepted tick rejects at its terminal store write", async () => {
    const events: string[] = [];
    const store = new InMemoryScheduledMessageStore();
    await store.create({ chatGuid: "c", text: "fail while draining", scheduledFor: 0 });
    store.markFailed = async () => {
        events.push("scheduled:mark-failed");
        throw new Error("terminal store unavailable");
    };

    let dispatchStarted!: () => void;
    let releaseDispatch!: () => void;
    const dispatching = new Promise<void>(resolve => (dispatchStarted = resolve));
    const dispatchGate = new Promise<void>(resolve => (releaseDispatch = resolve));
    const transport = new FakeTransport();
    transport.send = async request => {
        transport.requests.push(request);
        dispatchStarted();
        await dispatchGate;
        return { error: "delivery rejected" };
    };
    const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 1000 });

    const ticking = scheduler.tick();
    await dispatching;
    const stopping = scheduler.stop();
    let stopSettled = false;
    void stopping.then(() => {
        stopSettled = true;
    });
    await Promise.resolve();
    assert.equal(stopSettled, false);

    releaseDispatch();
    await assert.rejects(ticking, {
        name: "Error",
        message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
    });
    await stopping;
    events.push("stop:resolved");
    assert.deepEqual(events, ["scheduled:mark-failed", "stop:resolved"]);
    assert.equal(await scheduler.tick(), 0, "a failed drained tick does not reopen admission");
    assert.deepEqual(events, ["scheduled:mark-failed", "stop:resolved"]);
});

test("scheduler dispatches the current row returned by claim, not a stale due snapshot", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({ chatGuid: "c", text: "before edit", scheduledFor: 1000 });
    const claimCurrent = store.claim.bind(store);
    let edited = false;
    store.claim = async (id, nowMs) => {
        if (!edited) {
            edited = true;
            await store.update(id, { text: "after edit" });
        }
        return claimCurrent(id, nowMs);
    };
    const transport = new FakeTransport();

    assert.equal(await new Scheduler(store, senderWith(transport), silent, { now: () => 1000 }).tick(), 1);
    assert.equal((transport.requests[0]!.data as { message: string }).message, "after edit");
    assert.equal((await store.get(created.id))!.status, "sent");
});

test("scheduler skips a candidate that an edit moved into the future before claim", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({ chatGuid: "c", text: "move me", scheduledFor: 1000 });
    const claimCurrent = store.claim.bind(store);
    let edited = false;
    store.claim = async (id, nowMs) => {
        if (!edited) {
            edited = true;
            await store.update(id, { scheduledFor: 2000 });
        }
        return claimCurrent(id, nowMs);
    };
    const transport = new FakeTransport();

    assert.equal(await new Scheduler(store, senderWith(transport), silent, { now: () => 1000 }).tick(), 0);
    assert.equal(transport.requests.length, 0);
    assert.equal((await store.get(created.id))!.status, "pending");
    assert.equal((await store.get(created.id))!.scheduledFor, 2000);
});

test("claim is a one-shot pending->sending transition", async () => {
    const store = new InMemoryScheduledMessageStore();
    const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
    assert.equal((await store.claim(m.id, 1000))?.message.id, m.id, "first claim wins and returns the current row");
    assert.equal(await store.claim(m.id, 1000), null, "second claim loses (already sending)");
    assert.equal((await store.get(m.id))!.status, "sending");
});

test("in-memory terminal transitions are exact-occurrence compare-and-set writes", async () => {
    const store = new InMemoryScheduledMessageStore();
    const sent = await store.create({ chatGuid: "c", text: "sent", scheduledFor: 1000 });
    const recurring = await store.create({ chatGuid: "c", text: "repeat", scheduledFor: 1000 });
    const failed = await store.create({ chatGuid: "c", text: "failed", scheduledFor: 1000 });
    await store.claim(sent.id, 1000);
    await store.claim(recurring.id, 1000);
    await store.claim(failed.id, 1000);

    assert.equal(await store.markSent(sent.id, 999, 2000), null);
    assert.equal(await store.reschedule(recurring.id, 999, 5000, 2000), null);
    assert.equal(await store.markFailed(failed.id, 999, "wrong occurrence"), null);
    assert.deepEqual(
        (await store.list()).map(message => message.status),
        ["sending", "sending", "sending"],
        "a mismatched occurrence changes nothing"
    );

    const sentResult = (await store.markSent(sent.id, 1000, 2000))!;
    const rearmedResult = (await store.reschedule(recurring.id, 1000, 5000, 2000))!;
    const failedResult = (await store.markFailed(failed.id, 1000, "delivery failed"))!;
    assert.deepEqual([sentResult.status, rearmedResult.status, failedResult.status], ["sent", "pending", "failed"]);
    assert.equal(rearmedResult.error, undefined);

    sentResult.sentAt = 9999;
    assert.equal((await store.get(sent.id))!.sentAt, 2000, "the returned transition row is a detached snapshot");
    assert.equal(await store.markSent(sent.id, 1000, 3000), null, "markSent is write-once for the claim");
    assert.equal(await store.markFailed(recurring.id, 1000, "stale failure"), null);
    assert.equal(await store.reschedule(failed.id, 1000, 9000, 3000), null);
    assert.equal((await store.get(sent.id))!.sentAt, 2000, "a stale write cannot replace the first sentAt");
    assert.equal((await store.get(recurring.id))!.scheduledFor, 5000);
    assert.equal((await store.get(failed.id))!.error, "delivery failed");

    const laterClaim = (await store.claim(recurring.id, 5000))!;
    assert.equal(await store.markSent(recurring.id, 1000, 3000), null);
    assert.equal(await store.reschedule(recurring.id, 1000, 9000, 3000), null);
    assert.equal(await store.markFailed(recurring.id, 1000, "stale previous-occurrence failure"), null);
    assert.deepEqual(
        await store.get(recurring.id),
        laterClaim.message,
        "old-occurrence terminal writes cannot alter an actively sending later occurrence"
    );
    const recurringFailure = (await store.markFailed(recurring.id, 5000, "later delivery failed"))!;
    assert.equal(recurringFailure.sentAt, 2000, "a later recurring failure preserves the prior success audit time");
});

test("resetStuck recovery stays ready when its success logger throws (audit F11)", { concurrency: false }, async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(capture, "info", schedulerPrivateError("startup success logger failure", "ENOSPC"));
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const m = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0
    });
    await store.claim(m.id, 1000); // simulate a crash mid-send: row left in 'sending'
    assert.equal((await store.get(m.id))!.status, "sending");

    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, { now: () => 1000 });
    const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
    const clearIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");
    assert.ok(setIntervalDescriptor);
    assert.ok(clearIntervalDescriptor);
    let timerInstalls = 0;
    let timerClears = 0;
    let unrefCalls = 0;
    let installedDelay: unknown;
    const timer = {
        unref: () => {
            unrefCalls += 1;
        }
    } as unknown as NodeJS.Timeout;

    try {
        Object.defineProperty(globalThis, "setInterval", {
            ...setIntervalDescriptor,
            value: ((...args: unknown[]) => {
                timerInstalls += 1;
                installedDelay = args[1];
                return timer;
            }) as typeof setInterval
        });
        Object.defineProperty(globalThis, "clearInterval", {
            ...clearIntervalDescriptor,
            value: ((handle: NodeJS.Timeout) => {
                timerClears += 1;
                assert.equal(handle, timer, "stop clears the timer installed after recovery");
            }) as typeof clearInterval
        });

        await scheduler.start(); // start() runs resetStuck()
        assert.equal(timerInstalls, 1, "a logger failure cannot suppress the Scheduler cadence");
        assert.equal(installedDelay, 15_000);
        assert.equal(unrefCalls, 1);
        await scheduler.stop();
        assert.equal(timerClears, 1);
        assert.equal((await store.get(m.id))!.status, "pending", "the orphaned row is sendable again");

        // A stopped instance stays quiesced; a fresh lifecycle instance resumes the recovered row.
        assert.equal(await scheduler.tick(), 0);
        const restarted = new Scheduler(store, senderWith(transport), silent, { now: () => 1000 });
        assert.equal(await restarted.tick(), 1);
        assert.equal((await store.get(m.id))!.status, "sent");
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "info",
                    message: "scheduler: startup recovery complete; recoveredCount=1"
                }
            ],
            [m.id]
        );
    } finally {
        try {
            await scheduler.stop();
        } finally {
            try {
                Object.defineProperty(globalThis, "clearInterval", clearIntervalDescriptor);
            } finally {
                Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
            }
        }
    }
});

test("concurrent, reentrant, and repeated starts share one recovery and one timer", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore();
    const originalDue = store.due.bind(store);
    let dueCalls = 0;
    store.due = async now => {
        dueCalls += 1;
        return originalDue(now);
    };
    let resetAttempts = 0;
    let releaseRecovery: () => void = () => {};
    let markRecoveryEntered: () => void = () => {};
    const recoveryGate = new Promise<void>(resolve => {
        releaseRecovery = resolve;
    });
    const recoveryEntered = new Promise<void>(resolve => {
        markRecoveryEntered = resolve;
    });
    let reentrantStart: Promise<void> | undefined;
    let scheduler!: Scheduler;
    store.resetStuck = async () => {
        resetAttempts += 1;
        reentrantStart = scheduler.start();
        markRecoveryEntered();
        await recoveryGate;
        return 1;
    };

    const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
    const clearIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");
    assert.ok(setIntervalDescriptor);
    assert.ok(clearIntervalDescriptor);
    let timerInstalls = 0;
    let timerClears = 0;
    let unrefCalls = 0;
    const installedDelays: unknown[] = [];
    const timerCallbacks: Array<() => void> = [];
    const timers: NodeJS.Timeout[] = [];

    scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger, { intervalMs: 321 });
    try {
        Object.defineProperty(globalThis, "setInterval", {
            ...setIntervalDescriptor,
            value: ((...args: unknown[]) => {
                timerInstalls += 1;
                timerCallbacks.push(args[0] as () => void);
                installedDelays.push(args[1]);
                const timer = {
                    unref: () => {
                        unrefCalls += 1;
                    }
                } as unknown as NodeJS.Timeout;
                timers.push(timer);
                return timer;
            }) as typeof setInterval
        });
        Object.defineProperty(globalThis, "clearInterval", {
            ...clearIntervalDescriptor,
            value: ((handle: NodeJS.Timeout) => {
                assert.equal(handle, timers[timerClears], "stop clears the exact timer owned by its generation");
                timerClears += 1;
            }) as typeof clearInterval
        });

        const first = scheduler.start();
        assert.equal(scheduler.start(), first, "same-turn callers share the startup lease");
        await recoveryEntered;
        assert.equal(reentrantStart, first, "reentrant recovery code sees the published startup lease");
        assert.equal(resetAttempts, 1);
        assert.equal(timerInstalls, 0, "readiness waits for recovery before installing its timer");

        releaseRecovery();
        await first;
        assert.equal(timerInstalls, 1);
        assert.equal(installedDelays[0], 321);
        assert.equal(unrefCalls, 1);
        assert.equal(scheduler.start(), first, "post-readiness starts reuse the resolved lease");
        assert.equal(resetAttempts, 1);
        assert.equal(timerInstalls, 1);

        const stopping = scheduler.stop();
        assert.equal(scheduler.stop(), stopping, "stop remains single-flight");
        assert.equal(timerClears, 1, "the sole owned interval is cleared exactly once");
        await stopping;
        const restarted = scheduler.start();
        assert.notEqual(restarted, first, "restart publishes a fresh lifecycle lease");
        assert.equal(scheduler.start(), restarted, "concurrent restart callers share that lease");
        await restarted;
        assert.equal(reentrantStart, restarted, "reentrant recovery observes the restart lease");
        assert.equal(resetAttempts, 2, "restart performs one fresh crash recovery");
        assert.equal(timerInstalls, 2, "restart installs one fresh timer");
        assert.equal(installedDelays[1], 321);
        assert.equal(unrefCalls, 2);
        assert.equal(scheduler.start(), restarted, "ready restart callers reuse the resolved lease");

        timerCallbacks[0]!();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(dueCalls, 0, "a queued callback from the old timer cannot tick the new generation");

        const finalStop = scheduler.stop();
        assert.equal(scheduler.stop(), finalStop);
        assert.equal(timerClears, 2, "final stop clears only the restarted generation's timer");
        await finalStop;
        assertReviewedSchedulerLogs(capture, [
            {
                level: "info",
                message: "scheduler: startup recovery complete; recoveredCount=1"
            },
            {
                level: "info",
                message: "scheduler: startup recovery complete; recoveredCount=1"
            }
        ]);
    } finally {
        releaseRecovery();
        try {
            await scheduler.stop();
        } finally {
            try {
                Object.defineProperty(globalThis, "clearInterval", clearIntervalDescriptor);
            } finally {
                Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
            }
        }
    }
});

test("stop during shared startup recovery fences the old start and queues one restart", async () => {
    const store = new InMemoryScheduledMessageStore();
    let releaseDue: () => void = () => {};
    let markDueEntered: () => void = () => {};
    const dueGate = new Promise<void>(resolve => {
        releaseDue = resolve;
    });
    const dueEntered = new Promise<void>(resolve => {
        markDueEntered = resolve;
    });
    store.due = async () => {
        markDueEntered();
        await dueGate;
        return [];
    };
    let resetAttempts = 0;
    let releaseRecovery: () => void = () => {};
    let markRecoveryEntered: () => void = () => {};
    const recoveryGate = new Promise<void>(resolve => {
        releaseRecovery = resolve;
    });
    const recoveryEntered = new Promise<void>(resolve => {
        markRecoveryEntered = resolve;
    });
    store.resetStuck = async () => {
        resetAttempts += 1;
        markRecoveryEntered();
        await recoveryGate;
        return 0;
    };

    const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
    assert.ok(setIntervalDescriptor);
    let timerInstalls = 0;
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), silent);
    let activeTick: Promise<number> | undefined;

    try {
        Object.defineProperty(globalThis, "setInterval", {
            ...setIntervalDescriptor,
            value: (() => {
                timerInstalls += 1;
                return { unref: () => {} } as unknown as NodeJS.Timeout;
            }) as typeof setInterval
        });

        const first = scheduler.start();
        assert.equal(scheduler.start(), first);
        await recoveryEntered;
        activeTick = scheduler.tick();
        await dueEntered;
        const stopping = scheduler.stop();
        assert.equal(scheduler.stop(), stopping, "concurrent stop callers share the cleanup lease");
        const restarted = scheduler.start();
        assert.equal(scheduler.start(), restarted, "restart callers queue behind the same stop lease");
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(resetAttempts, 1, "queued restart cannot recover before old cleanup settles");
        assert.equal(timerInstalls, 0);

        releaseRecovery();
        await first;
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(resetAttempts, 1, "restart still waits while stop drains accepted work");
        assert.equal(timerInstalls, 0);
        releaseDue();
        await activeTick;
        await stopping;
        await restarted;

        assert.equal(resetAttempts, 2, "queued restart performs one new recovery after cleanup");
        assert.equal(timerInstalls, 1, "old startup stays fenced and only the restart installs a timer");
        await scheduler.stop();
    } finally {
        releaseRecovery();
        releaseDue();
        await activeTick?.catch(() => undefined);
        try {
            await scheduler.stop();
        } finally {
            Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
        }
    }
});

test("a failed timer tick logs safely before shutdown drain resolves", { concurrency: false }, async () => {
    const capture = makeSchedulerLogCapture();
    const originalError = capture.logger.error;
    const events: string[] = [];
    capture.logger.error = (message, ...args) => {
        originalError(message, ...args);
        events.push("timer:logged");
    };

    const store = new InMemoryScheduledMessageStore();
    let dueCalls = 0;
    let dueAdmitted = false;
    let markDueEntered: () => void = () => {};
    let rejectDue: (reason?: unknown) => void = () => {};
    const dueEntered = new Promise<void>(resolve => {
        markDueEntered = resolve;
    });
    const dueGate = new Promise<never>((_resolve, reject) => {
        rejectDue = reject;
    });
    void dueGate.catch(() => undefined);
    store.due = async () => {
        dueCalls += 1;
        dueAdmitted = true;
        markDueEntered();
        return dueGate;
    };

    const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
    const clearIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");
    assert.ok(setIntervalDescriptor);
    assert.ok(clearIntervalDescriptor);
    let timerCallback: (() => void) | undefined;
    let timerClears = 0;
    const timer = { unref: () => {} } as unknown as NodeJS.Timeout;
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger);

    try {
        Object.defineProperty(globalThis, "setInterval", {
            ...setIntervalDescriptor,
            value: ((callback: () => void) => {
                timerCallback = callback;
                return timer;
            }) as typeof setInterval
        });
        Object.defineProperty(globalThis, "clearInterval", {
            ...clearIntervalDescriptor,
            value: ((handle: NodeJS.Timeout) => {
                timerClears += 1;
                assert.equal(handle, timer);
            }) as typeof clearInterval
        });

        await scheduler.start();
        assert.ok(timerCallback);
        timerCallback();
        await dueEntered;

        const stopping = scheduler.stop();
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop drains the timer-admitted store read");

        rejectDue(schedulerPrivateError("timer tick private failure", "EIO"));
        await stopping;
        events.push("stop:resolved");
        assert.deepEqual(events, ["timer:logged", "stop:resolved"]);
        assert.equal(timerClears, 1);
        assertReviewedSchedulerLogs(capture, [
            {
                level: "error",
                message: "scheduler: timer tick failed; code=EIO errno=5"
            }
        ]);

        timerCallback();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(dueCalls, 1, "a stale timer callback cannot reopen work after stop");
        assert.deepEqual(events, ["timer:logged", "stop:resolved"]);
    } finally {
        if (dueAdmitted) rejectDue(new Error("test cleanup"));
        capture.logger.error = originalError;
        try {
            await scheduler.stop();
        } finally {
            try {
                Object.defineProperty(globalThis, "clearInterval", clearIntervalDescriptor);
            } finally {
                Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
            }
        }
    }
});

test(
    "a throwing timer-failure logger stays contained and later cadence remains usable",
    { concurrency: false },
    async () => {
        const capture = makeSchedulerLogCapture();
        const originalError = capture.logger.error;
        const privateTickError = schedulerPrivateError("timer tick private failure", "EIO");
        const privateLoggerError = schedulerPrivateError("timer logger private failure", "ENOSPC");
        const attemptedMessages: string[] = [];
        let markLogAttempted: () => void = () => {};
        const logAttempted = new Promise<void>(resolve => {
            markLogAttempted = resolve;
        });
        capture.logger.error = (message, ...args) => {
            assert.deepEqual(args, []);
            attemptedMessages.push(message);
            markLogAttempted();
            throw privateLoggerError;
        };

        const store = new InMemoryScheduledMessageStore();
        let dueCalls = 0;
        let markHealthyTick: () => void = () => {};
        const healthyTick = new Promise<void>(resolve => {
            markHealthyTick = resolve;
        });
        store.due = async () => {
            dueCalls += 1;
            if (dueCalls === 1) throw privateTickError;
            markHealthyTick();
            return [];
        };

        const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
        const clearIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");
        assert.ok(setIntervalDescriptor);
        assert.ok(clearIntervalDescriptor);
        let timerCallback: (() => void) | undefined;
        const timer = { unref: () => {} } as unknown as NodeJS.Timeout;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
        const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger);

        process.on("unhandledRejection", onUnhandled);
        try {
            Object.defineProperty(globalThis, "setInterval", {
                ...setIntervalDescriptor,
                value: ((callback: () => void) => {
                    timerCallback = callback;
                    return timer;
                }) as typeof setInterval
            });
            Object.defineProperty(globalThis, "clearInterval", {
                ...clearIntervalDescriptor,
                value: (() => {}) as typeof clearInterval
            });

            await scheduler.start();
            assert.ok(timerCallback);
            timerCallback();
            await logAttempted;
            await new Promise<void>(resolve => setImmediate(resolve));
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.deepEqual(attemptedMessages, ["scheduler: timer tick failed; code=EIO errno=5"]);
            assert.deepEqual(unhandled, [], "the diagnostic failure remains rejection-contained");

            timerCallback();
            await healthyTick;
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(dueCalls, 2, "the next ordinary cadence remains eligible after failure");
            assert.equal(attemptedMessages.length, 1);
            assert.deepEqual(unhandled, []);
            await scheduler.stop();
        } finally {
            capture.logger.error = originalError;
            try {
                await scheduler.stop();
            } finally {
                try {
                    try {
                        Object.defineProperty(globalThis, "clearInterval", clearIntervalDescriptor);
                    } finally {
                        Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
                    }
                } finally {
                    process.off("unhandledRejection", onUnhandled);
                }
            }
        }
    }
);

test("startup recovery failure keeps its fixed rejection when its diagnostic logger throws", async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(capture, "error", schedulerPrivateError("startup failure logger failure", "ENOSPC"));
    const store = new InMemoryScheduledMessageStore();
    const recoveryError = schedulerPrivateError("startup recovery private failure");
    const timerCanary = "PRIVATE_SCHEDULER_TIMER_CANARY";
    let resetAttempts = 0;
    store.resetStuck = async () => {
        resetAttempts += 1;
        throw recoveryError;
    };
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger);
    const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
    assert.ok(setIntervalDescriptor);
    let timerAttempts = 0;

    try {
        Object.defineProperty(globalThis, "setInterval", {
            ...setIntervalDescriptor,
            value: (() => {
                timerAttempts += 1;
                throw new Error(timerCanary);
            }) as typeof setInterval
        });

        await assert.rejects(scheduler.start(), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(error.name, "Error");
            assert.equal(error.message, "Scheduler startup recovery failed.");
            assert.doesNotMatch(error.message, /PRIVATE|scheduled-secret|Users\/private/);
            return true;
        });
        assert.equal(resetAttempts, 1, "startup reached the recovery store boundary");
        assert.equal(timerAttempts, 0, "failed recovery never creates a false-ready timer");
        const stopping = scheduler.stop();
        assert.equal(scheduler.stop(), stopping, "stop remains safe and single-flight after failed startup");
        await stopping;
        assertReviewedSchedulerLogs(
            capture,
            [
                {
                    level: "error",
                    message: "scheduler: startup recovery failed; errno=5"
                }
            ],
            [timerCanary]
        );
    } finally {
        Object.defineProperty(globalThis, "setInterval", setIntervalDescriptor);
    }
});

test("an explicit start retry can recover after a transient startup reset failure", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore();
    const recoveryError = schedulerPrivateError("transient startup recovery private failure");
    let resetAttempts = 0;
    store.resetStuck = async () => {
        resetAttempts += 1;
        if (resetAttempts === 1) throw recoveryError;
        return 0;
    };
    const scheduler = new Scheduler(store, senderWith(new FakeTransport()), capture.logger);

    const failedStart = scheduler.start();
    assert.equal(scheduler.start(), failedStart, "concurrent callers share the failing recovery attempt");
    await assert.rejects(failedStart, {
        name: "Error",
        message: "Scheduler startup recovery failed."
    });
    assert.equal(resetAttempts, 1);

    const retry = scheduler.start();
    assert.notEqual(retry, failedStart, "failure releases only the failed startup lease");
    assert.equal(scheduler.start(), retry, "concurrent retry callers share the replacement lease");
    await retry;
    assert.equal(scheduler.start(), retry, "successful readiness remains memoized");
    await scheduler.stop();

    assert.equal(resetAttempts, 2);
    assertReviewedSchedulerLogs(capture, [
        {
            level: "error",
            message: "scheduler: startup recovery failed; errno=5"
        }
    ]);
});

test("a restart after delivery but before markSent does not dispatch the scheduled message again", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-scheduled-idempotency-"));
    const dbPath = path.join(dir, "send-idempotency.db");
    const store = new InMemoryScheduledMessageStore({ now: () => 1000, genId: () => "scheduled-crash-1" });
    const message = await store.create({ chatGuid: "c", text: "deliver once", scheduledFor: 0 });
    const transport = new FakeTransport();
    const realMarkSent = store.markSent.bind(store);
    let simulateCrash = true;

    // A real process crash cannot be caught inside one test process. Throw before markSent commits
    // to model the exact durable state it leaves: helper ack received, row still `sending`. The
    // Scheduler must not answer an uncertain success write with a blind failure write.
    store.markSent = async (id, claimedScheduledFor, sentAt) => {
        if (simulateCrash) throw new Error("simulated process crash before markSent");
        return realMarkSent(id, claimedScheduledFor, sentAt);
    };

    try {
        const firstCache = new IdempotencyCache<unknown>({
            ttlMs: 50,
            persistence: new SqliteIdempotencyStore<unknown>(dbPath)
        });
        try {
            const firstScheduler = new Scheduler(store, senderWith(transport), silent, {
                now: () => 1000,
                idempotency: firstCache
            });
            await assert.rejects(firstScheduler.tick(), {
                name: "Error",
                message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
            });
            assert.equal(transport.requests.length, 1, "the first daemon delivered the message once");
            assert.equal((await store.get(message.id))!.status, "sending");
        } finally {
            firstCache.close();
        }

        simulateCrash = false;
        assert.equal(await store.resetStuck(), 1, "startup makes the orphaned row claimable again");

        const reopenedCache = new IdempotencyCache<unknown>({
            ttlMs: 50,
            persistence: new SqliteIdempotencyStore<unknown>(dbPath)
        });
        try {
            const restartedScheduler = new Scheduler(store, senderWith(transport), silent, {
                now: () => 1000,
                idempotency: reopenedCache
            });
            assert.equal(await restartedScheduler.tick(), 1);
            assert.equal((await store.get(message.id))!.status, "sent");
            assert.equal(
                transport.requests.length,
                1,
                "the durable provisional acknowledgement is replayed instead of sending twice"
            );
        } finally {
            reopenedCache.close();
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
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
    assert.equal(
        (await executeOperation(op, { input: { chatGuid: "c", text: "hi" }, credential: "pw" }, ctx, auth)).status,
        400
    );
});

test("create-scheduled-message: business-rule guard 400s (not 500) for a valid time but missing chatGuid / no content", async () => {
    const ops = buildScheduledOperations({ store: new InMemoryScheduledMessageStore() });
    const op = ops.find(o => o.name === "create-scheduled-message")!;
    // These pass the Zod schema (scheduledFor present & positive) and reach normalizeCreate's
    // business guard, which throws { status: 400 }. Before the execute.ts status-honoring fix this
    // surfaced as a 500; assert the intended 400 + the distinctive guard message so a regression is caught.
    const missingChat = await executeOperation(
        op,
        { input: { scheduledFor: 9_999_999_999_999, text: "hi" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(missingChat.status, 400);
    assert.match(missingChat.error?.message ?? "", /chatGuid and text are required/);

    const noContent = await executeOperation(
        op,
        { input: { scheduledFor: 9_999_999_999_999, chatGuid: "c" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(noContent.status, 400);
    assert.match(noContent.error?.message ?? "", /chatGuid and text are required/);
});

test("nextScheduledFor: hourly elapsed time and local calendar recurrence; null for malformed schedules", async () => {
    const { nextScheduledFor } = await import("../src/scheduled/ScheduledMessage");
    const base = Date.UTC(2026, 0, 15, 12, 0, 0); // 2026-01-15T12:00:00Z
    assert.equal(
        nextScheduledFor(base, { type: "recurring", interval: 2, intervalType: "hourly" }),
        base + 2 * 3_600_000
    );
    for (const [intervalType, days] of [
        ["daily", 3],
        ["weekly", 7]
    ] as const) {
        const result = nextScheduledFor(base, {
            type: "recurring",
            interval: intervalType === "daily" ? 3 : 1,
            intervalType
        });
        const expected = new Date(base);
        expected.setDate(expected.getDate() + days);
        assert.equal(result, expected.getTime());
    }

    const nextMonth = new Date(base);
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    assert.equal(
        nextScheduledFor(base, { type: "recurring", interval: 1, intervalType: "monthly" }),
        nextMonth.getTime()
    );
    const nextYear = new Date(base);
    nextYear.setFullYear(nextYear.getFullYear() + 1);
    assert.equal(
        nextScheduledFor(base, { type: "recurring", intervalType: "yearly", interval: 1 }),
        nextYear.getTime()
    );

    // Non-recurring / one-time → null (the scheduler then marks it sent).
    assert.equal(nextScheduledFor(base, { type: "once" }), null);
    assert.equal(nextScheduledFor(base, undefined), null);
    assert.equal(nextScheduledFor(Number.NaN, { type: "recurring", intervalType: "daily" }), null);
    assert.equal(
        nextScheduledFor(base, { type: "recurring", interval: Number.POSITIVE_INFINITY, intervalType: "daily" }),
        null
    );
    assert.equal(nextScheduledFor(8_640_000_000_000_000, { type: "recurring", intervalType: "hourly" }), null);
});

test("nextScheduledFor clamps month-end and leap-day calendar occurrences", async () => {
    const { nextScheduledFor } = await import("../src/scheduled/ScheduledMessage");
    const parts = (value: number | null) => {
        assert.notEqual(value, null);
        const date = new Date(value!);
        return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()];
    };

    const january31 = new Date(2024, 0, 31, 14, 45).getTime();
    const clampedFebruary = nextScheduledFor(january31, {
        type: "recurring",
        interval: 1,
        intervalType: "monthly"
    });
    assert.deepEqual(parts(clampedFebruary), [2024, 2, 29, 14, 45]);
    assert.deepEqual(
        parts(nextScheduledFor(clampedFebruary!, { type: "recurring", interval: 1, intervalType: "monthly" })),
        [2024, 3, 29, 14, 45],
        "the persisted, clamped occurrence becomes the next anchor"
    );
    assert.deepEqual(
        parts(nextScheduledFor(january31, { type: "recurring", interval: 2, intervalType: "monthly" })),
        [2024, 3, 31, 14, 45]
    );

    const leapDay = new Date(2024, 1, 29, 9, 10).getTime();
    assert.deepEqual(
        parts(nextScheduledFor(leapDay, { type: "recurring", interval: 1, intervalType: "yearly" })),
        [2025, 2, 28, 9, 10]
    );
});

test("nextScheduledFor has deterministic America/Denver DST gap and overlap behavior", () => {
    const moduleUrl = new URL("../src/scheduled/ScheduledMessage.ts", import.meta.url).href;
    const source = `
        import { nextScheduledFor } from ${JSON.stringify(moduleUrl)};
        const local = value => {
            const date = new Date(value);
            return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getTimezoneOffset()];
        };
        const advance = (from, intervalType) => nextScheduledFor(from, { type: "recurring", interval: 1, intervalType });
        const springGapFrom = new Date(2026, 2, 7, 2, 30).getTime();
        const springGapNext = advance(springGapFrom, "daily");
        const springGapFollowing = advance(springGapNext, "daily");
        const springNoonFrom = new Date(2026, 2, 7, 12, 0).getTime();
        const springNoonNext = advance(springNoonFrom, "daily");
        const springWeeklyFrom = new Date(2026, 2, 1, 12, 0).getTime();
        const springWeeklyNext = advance(springWeeklyFrom, "weekly");
        const springHourlyFrom = new Date(2026, 2, 8, 1, 30).getTime();
        const springHourlyNext = advance(springHourlyFrom, "hourly");
        const fallFrom = new Date(2026, 9, 31, 1, 30).getTime();
        const fallNext = advance(fallFrom, "daily");
        const fallNoonFrom = new Date(2026, 9, 31, 12, 0).getTime();
        const fallNoonNext = advance(fallNoonFrom, "daily");
        process.stdout.write(JSON.stringify({
            springGap: local(springGapNext),
            springGapFollowing: local(springGapFollowing),
            springNoon: local(springNoonNext),
            springNoonElapsed: springNoonNext - springNoonFrom,
            springWeekly: local(springWeeklyNext),
            springWeeklyElapsed: springWeeklyNext - springWeeklyFrom,
            springHourly: local(springHourlyNext),
            springHourlyElapsed: springHourlyNext - springHourlyFrom,
            fall: local(fallNext),
            fallElapsed: fallNext - fallFrom,
            fallNoon: local(fallNoonNext),
            fallNoonElapsed: fallNoonNext - fallNoonFrom
        }));
    `;
    const result = JSON.parse(
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], {
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            env: { ...process.env, TZ: "America/Denver" },
            encoding: "utf8"
        })
    ) as Record<string, number | number[]>;

    // A nonexistent 02:30 shifts forward by the one-hour gap. An ambiguous 01:30 selects the
    // earlier (MDT, UTC-6) occurrence. Other calendar recurrences retain their local wall time,
    // while hourly remains exactly one elapsed hour even though the displayed clock jumps.
    assert.deepEqual(result.springGap, [2026, 3, 8, 3, 30, 360]);
    assert.deepEqual(result.springGapFollowing, [2026, 3, 9, 3, 30, 360]);
    assert.deepEqual(result.springNoon, [2026, 3, 8, 12, 0, 360]);
    assert.equal(result.springNoonElapsed, 23 * 3_600_000);
    assert.deepEqual(result.springWeekly, [2026, 3, 8, 12, 0, 360]);
    assert.equal(result.springWeeklyElapsed, 167 * 3_600_000);
    assert.deepEqual(result.springHourly, [2026, 3, 8, 3, 30, 360]);
    assert.equal(result.springHourlyElapsed, 3_600_000);
    assert.deepEqual(result.fall, [2026, 11, 1, 1, 30, 360]);
    assert.equal(result.fallElapsed, 24 * 3_600_000);
    assert.deepEqual(result.fallNoon, [2026, 11, 1, 12, 0, 420]);
    assert.equal(result.fallNoonElapsed, 25 * 3_600_000);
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

test("recurring catch-up fails closed after its safety cap instead of persisting an overdue recurrence", async () => {
    const capture = makeSchedulerLogCapture();
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const created = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0,
        schedule: { type: "recurring", interval: 1, intervalType: "daily" }
    });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
        now: () => Date.UTC(2026, 0, 1)
    });

    assert.equal(await scheduler.tick(), 1, "the one currently due occurrence is delivered");
    assert.equal((await store.get(created.id))!.status, "sent", "an overdue timestamp is not persisted");
    assert.equal(await scheduler.tick(), 0, "the next poll cannot send the same overdue row again");
    assert.equal(transport.requests.length, 1);
    assertReviewedSchedulerLogs(
        capture,
        [
            {
                level: "error",
                message: "scheduler: recurrence catch-up cap reached; advances=10000; terminal=true"
            }
        ],
        [created.id]
    );
});

test("an invalid recurrence stays terminal when its diagnostic logger throws", async () => {
    const capture = makeSchedulerLogCapture();
    makeSchedulerLogSinkThrow(capture, "error", schedulerPrivateError("recurrence logger failure", "ENOSPC"));
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const created = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 8_640_000_000_000_000,
        schedule: { type: "recurring", interval: 1, intervalType: "hourly" }
    });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
        now: () => Number.MAX_SAFE_INTEGER
    });

    assert.equal(await scheduler.tick(), 1);
    assert.equal((await store.get(created.id))!.status, "sent");
    assert.equal(await scheduler.tick(), 0);
    assert.equal(transport.requests.length, 1);
    assertReviewedSchedulerLogs(
        capture,
        [
            {
                level: "error",
                message: "scheduler: recurrence invalid; terminal=true"
            }
        ],
        [created.id]
    );
});

test("a corrupt recurrence that stops advancing is terminal and logs only fixed state", async () => {
    const capture = makeSchedulerLogCapture();
    let intervalReads = 0;
    const schedule = {
        type: "recurring" as const,
        get interval(): number {
            intervalReads += 1;
            return intervalReads >= 3 ? Number.POSITIVE_INFINITY : 1;
        },
        intervalType: "hourly" as const
    };
    const store = new InMemoryScheduledMessageStore({ genId: () => SCHEDULER_PRIVATE_CANARIES[4] });
    const created = await store.create({
        chatGuid: SCHEDULER_PRIVATE_CANARIES[1],
        text: SCHEDULER_PRIVATE_CANARIES[2],
        scheduledFor: 0,
        schedule
    });
    const transport = new FakeTransport();
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, { now: () => 5_000_000 });

    assert.equal(await scheduler.tick(), 1);
    assert.ok(intervalReads >= 3, "the recurrence advanced once and then exercised the defensive stop");
    assert.equal((await store.get(created.id))!.status, "sent", "a non-advancing recurrence is not re-armed");
    assert.equal(transport.requests.length, 1);
    assertReviewedSchedulerLogs(
        capture,
        [
            {
                level: "error",
                message: "scheduler: recurrence non-advancing; terminal=true"
            }
        ],
        [created.id]
    );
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

test("legacy AppleScript rows with unsupported fidelity fail closed instead of changing the send", async () => {
    const unsupported = [
        { attachmentName: "photo.png", attachmentData: "cGhvdG8=" },
        { subject: "Subject" },
        { effectId: "effect" },
        { selectedMessageGuid: "reply" },
        { partIndex: 0 }
    ];

    for (const fidelity of unsupported) {
        const store = new InMemoryScheduledMessageStore();
        const created = await store.create({
            chatGuid: "c",
            text: "must not send differently",
            scheduledFor: 1000,
            method: "apple-script",
            ...fidelity
        });
        const transport = new FakeTransport();
        const runner = new FakeRunner();
        const sender = new MessageSender(transport, new AppleScriptFallback(runner, silent), silent);

        assert.equal(await new Scheduler(store, sender, silent, { now: () => 5000 }).tick(), 0);
        assert.equal(transport.requests.length, 0, "Private API was not substituted");
        assert.equal(runner.calls, 0, "AppleScript did not silently drop fidelity");
        const failed = (await store.get(created.id))!;
        assert.equal(failed.status, "failed");
        assert.equal(failed.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        assert.doesNotMatch(failed.error, /unsupported attachment or subject\/effect\/reply fidelity/);
    }
});

test("create-scheduled-message accepts the dashboard's NESTED shape (payload + schedule)", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store, now: () => 1000 });
    const by = (n: string) => ops.find(o => o.name === n)!;

    // The dashboard dialog sends { payload: { chatGuid, message, ... }, scheduledFor, schedule }.
    const r = await executeOperation(
        by("create-scheduled-message"),
        {
            input: {
                type: "send-message",
                payload: { chatGuid: "iMessage;-;+1555", message: "hello", method: "apple-script" },
                scheduledFor: 99_000,
                schedule: { type: "recurring", interval: 2, intervalType: "weekly" }
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const created = r.data as {
        chatGuid: string;
        text: string;
        schedule?: { intervalType?: string };
        method?: string;
    };
    assert.equal(created.chatGuid, "iMessage;-;+1555", "chatGuid lifted out of payload (was silently dropped before)");
    assert.equal(created.text, "hello", "payload.message mapped to text");
    assert.equal(created.method, "apple-script");
    assert.equal(created.schedule?.intervalType, "weekly", "the recurring schedule is no longer discarded");
});

test("create-scheduled-message still accepts the flat API shape", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store, now: () => 0 });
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
    const ops = buildScheduledOperations({ store, now: () => 0 });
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
test("scheduler sends a narrow scheduled JPEG with its caption in the same message", async () => {
    const store = new InMemoryScheduledMessageStore();
    const chatGuid = "iMessage;-;+15551234567";
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    await store.create({
        chatGuid,
        text: "here's the pic",
        scheduledFor: 1000,
        method: "narrow-attachment",
        attachmentName: "photo.jpg",
        attachmentData: jpeg.toString("base64")
    });
    const sends: Array<{ chatGuid: string; filePath: string; message?: string }> = [];
    const sender = {
        canSendNarrowAttachment: () => true,
        sendNarrowAttachmentFile: async (input: { chatGuid: string; filePath: string; message?: string }) => {
            sends.push(input);
            return { guid: "GUID", viaPrivateApi: true };
        }
    } as unknown as MessageSender;
    const attachmentStager = new FakeAttachmentStager();
    const scheduler = new Scheduler(store, sender, silent, {
        now: () => 5000,
        attachmentStager,
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        supportsNarrowCaption: () => true
    });

    assert.equal(await scheduler.tick(), 1);
    assert.deepEqual(sends, [{ chatGuid, filePath: "/test-secure-staging/photo.jpg", message: "here's the pic" }]);
    assert.deepEqual(attachmentStager.staged[0]!.data, jpeg);
    assert.equal(attachmentStager.staged[0]!.prepared, true);
    assert.equal(attachmentStager.staged[0]!.preserved, true);
    assert.equal(attachmentStager.staged[0]!.discarded, false);
    assert.equal((await store.list())[0]!.status, "sent");
});

test("an attachment-only narrow scheduled PDF sends one message", async () => {
    const store = new InMemoryScheduledMessageStore();
    const chatGuid = "iMessage;-;+15551234567";
    await store.create({
        chatGuid,
        text: "",
        scheduledFor: 1000,
        method: "narrow-attachment",
        attachmentName: "note.pdf",
        attachmentData: Buffer.from("%PDF-1.7\nsmall").toString("base64")
    });
    const sends: Array<{ chatGuid: string; filePath: string; message?: string }> = [];
    const sender = {
        canSendNarrowAttachment: () => true,
        sendNarrowAttachmentFile: async (input: { chatGuid: string; filePath: string; message?: string }) => {
            sends.push(input);
            return { guid: "GUID", viaPrivateApi: true };
        }
    } as unknown as MessageSender;
    const staged = new FakeAttachmentStager();
    assert.equal(
        await new Scheduler(store, sender, silent, {
            now: () => 5000,
            attachmentStager: staged,
            isExistingOneToOneIMessageChat: guid => guid === chatGuid,
            supportsNarrowPdf: () => true
        }).tick(),
        1
    );
    assert.deepEqual(sends, [{ chatGuid, filePath: "/test-secure-staging/note.pdf" }]);
    assert.equal(staged.staged[0]!.preserved, true);
});

test("an uncertain narrow scheduled attachment handoff retains its staged file and never resends", async () => {
    const chatGuid = "iMessage;-;+15551234567";
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({
        chatGuid,
        text: "",
        scheduledFor: 1000,
        method: "narrow-attachment",
        attachmentName: "note.pdf",
        attachmentData: Buffer.from("%PDF-1.7\nsmall").toString("base64")
    });
    let attempts = 0;
    const sender = {
        canSendNarrowAttachment: () => true,
        sendNarrowAttachmentFile: async () => {
            attempts++;
            throw new MessageDispatchError("helper acknowledgement was lost");
        }
    } as unknown as MessageSender;
    const staged = new FakeAttachmentStager();
    const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
    const scheduler = new Scheduler(store, sender, silent, {
        now: () => 5000,
        attachmentStager: staged,
        isExistingOneToOneIMessageChat: guid => guid === chatGuid,
        supportsNarrowPdf: () => true,
        idempotency
    });
    assert.equal(await scheduler.tick(), 0);
    assert.equal(attempts, 1);
    assert.equal(staged.staged[0]!.prepared, true);
    assert.equal(staged.staged[0]!.preserved, true);
    assert.equal(staged.staged[0]!.discarded, false);
    assert.equal((await store.get(created.id))!.status, "failed");
    assert.equal(await scheduler.tick(), 0);
    assert.equal(attempts, 1);
});

test("a scheduled attachment with missing or empty bytes fails closed before its caption", async () => {
    for (const attachmentData of [undefined, ""] as const) {
        const store = new InMemoryScheduledMessageStore();
        const created = await store.create({
            chatGuid: "c",
            text: "caption must not send",
            scheduledFor: 1000,
            attachmentName: "missing.png",
            ...(attachmentData !== undefined ? { attachmentData } : {})
        });
        const transport = new FakeTransport();
        const scheduler = new Scheduler(store, senderWith(transport), silent, { now: () => 5000 });

        assert.equal(await scheduler.tick(), 0, "a broken attachment is not counted as sent");
        assert.equal(transport.requests.length, 0, "neither the attachment nor caption is dispatched");
        const failed = (await store.get(created.id))!;
        assert.equal(failed.status, "failed");
        assert.equal(failed.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        assert.doesNotMatch(failed.error, /attachment data is missing or empty/);
    }
});

test("attachment bytes stay off the domain object + wire, but are fetchable for the send", async () => {
    const store = new InMemoryScheduledMessageStore();
    const b64 = Buffer.from("secret-bytes").toString("base64");
    const created = await store.create({
        chatGuid: "c",
        text: "",
        scheduledFor: 1000,
        method: "narrow-attachment",
        attachmentName: "a.png",
        attachmentData: b64
    });
    // The domain object exposes the NAME but never the bytes.
    assert.equal(created.attachmentName, "a.png");
    assert.equal((created as unknown as Record<string, unknown>).attachmentData, undefined);
    assert.equal(((await store.list())[0] as unknown as Record<string, unknown>).attachmentData, undefined);
    // The private bytes become visible only in the exact snapshot claimed for an actual send.
    assert.equal(await claimAttachmentDataForTest(store, created.id), b64);
    await assert.rejects(
        store.update(created.id, { attachmentName: null }),
        /must both be omitted, both be strings, or both be null/
    );
    assert.equal((await store.get(created.id))!.attachmentName, "a.png");
    assert.equal(await claimAttachmentDataForTest(store, created.id), b64, "a malformed pair changes neither map");
    await store.update(created.id, { text: "preserved attachment" });
    assert.equal((await store.get(created.id))!.attachmentName, "a.png");
    assert.equal(
        await claimAttachmentDataForTest(store, created.id),
        b64,
        "omitting both attachment fields preserves the pair"
    );

    const replacement = Buffer.from("replacement").toString("base64");
    const replaced = await store.update(created.id, {
        attachmentName: "b.png",
        attachmentData: replacement
    });
    assert.equal(replaced!.attachmentName, "b.png");
    assert.equal(await claimAttachmentDataForTest(store, created.id), replacement);

    const removed = await store.update(created.id, { attachmentName: null, attachmentData: null });
    assert.equal(removed!.attachmentName, undefined);
    assert.equal(await claimAttachmentDataForTest(store, created.id), undefined, "two nulls delete the complete pair");
    // The row itself remains a normal editable schedule after its attachment is removed.
    await store.delete(created.id);
    assert.equal(await store.get(created.id), undefined);
    assert.equal(await claimAttachmentDataForTest(store, created.id), undefined);
});

test("create-scheduled-message rejects retired attachment fidelity without storing or returning bytes", async () => {
    const store = new InMemoryScheduledMessageStore();
    const ops = buildScheduledOperations({ store });
    const by = (n: string) => ops.find(o => o.name === n)!;
    const r = await executeOperation(
        by("create-scheduled-message"),
        {
            input: {
                chatGuid: "c",
                scheduledFor: 9_999_999_999_999,
                attachmentName: "photo.jpg",
                attachmentData: "Zm9v"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 400);
    assert.equal((await store.list()).length, 0, "retired fidelity cannot create a durable row");
    assert.doesNotMatch(JSON.stringify(r), /Zm9v/, "rejected base64 bytes must never ride the wire");
});

// ── Waiting instead of failing ───────────────────────────────────────────────────────

test("in-memory releaseClaim returns only the exact claimed occurrence to pending", async () => {
    const store = new InMemoryScheduledMessageStore();
    const waiting = await store.create({ chatGuid: "c", text: "wait for uploads", scheduledFor: 1000 });
    const finished = await store.create({ chatGuid: "c", text: "already sent", scheduledFor: 1000 });
    assert.equal(await store.releaseClaim(waiting.id, 1000), false, "a pending row is not a claim");
    await store.claim(waiting.id, 1000);
    await store.claim(finished.id, 1000);
    await store.markSent(finished.id, 1000, 2000);

    assert.equal(await store.releaseClaim(waiting.id, 999), false, "another occurrence is not this claim");
    assert.equal((await store.get(waiting.id))!.status, "sending");
    assert.equal(await store.releaseClaim(waiting.id, 1000), true);
    const released = (await store.get(waiting.id))!;
    assert.equal(released.status, "pending");
    assert.equal(released.scheduledFor, 1000);

    assert.equal(await store.releaseClaim(waiting.id, 1000), false, "a second release finds no claim");
    assert.equal(await store.releaseClaim(finished.id, 1000), false, "a finished occurrence is never reopened");
    assert.equal((await store.get(finished.id))!.status, "sent");
    assert.equal(await store.releaseClaim("missing", 1000), false, "a missing row is not a claim");
    assert.ok(await store.claim(waiting.id, 1000), "the released occurrence can be claimed again");
});

/** A send history whose file could not be opened: it refuses every reservation. */
function unopenedSendHistory(): IdempotencyCache<unknown> {
    const refuse = (): never => {
        throw new Error("send history is unavailable");
    };
    return new IdempotencyCache<unknown>({
        persistence: {
            load: () => [],
            isOpen: () => false,
            lookup: refuse,
            reserve: refuse,
            settleProvisional: refuse,
            settleSuccess: refuse,
            settleFailure: refuse,
            remove: refuse
        }
    });
}

test("a scheduler whose send history could not be opened keeps due messages pending and warns once", async () => {
    const store = new InMemoryScheduledMessageStore();
    const created = await store.create({ chatGuid: "c", text: "wait for the send history", scheduledFor: 1000 });
    const transport = new FakeTransport();
    const capture = makeSchedulerLogCapture();
    const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
        now: () => 5000,
        idempotency: unopenedSendHistory()
    });

    assert.equal(await scheduler.tick(), 0);
    assert.equal(await scheduler.tick(), 0);
    assert.equal((await store.get(created.id))!.status, "pending", "before this fix it was marked failed");
    assert.equal(transport.requests.length, 0, "nothing is sent without a send history");
    assertReviewedSchedulerLogs(capture, [
        {
            level: "warn",
            message:
                "scheduler: paused because scheduled-send-idempotency.db could not be opened; due messages stay pending"
        }
    ]);
});

const NARROW_CHAT = "iMessage;-;+15551234567";
const SCHEDULED_BUSY_WARNING =
    "scheduler: a due message waits because attachment uploads or the send history are busy; " +
    "retrying on later ticks for up to 15 minutes; status=503";

/**
 * A due narrow scheduled JPEG, and a sender that records each handoff to Messages. `attachmentData:
 * null` stores the row without its bytes; `handoffError` makes every handoff fail after it started.
 */
async function dueNarrowAttachment(
    options: { scheduledFor?: number; attachmentData?: string | null; handoffError?: Error } = {}
) {
    const store = new InMemoryScheduledMessageStore();
    const attachmentData =
        options.attachmentData === undefined
            ? Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString("base64")
            : options.attachmentData;
    const created = await store.create({
        chatGuid: NARROW_CHAT,
        text: "",
        scheduledFor: options.scheduledFor ?? 1000,
        method: "narrow-attachment",
        attachmentName: "photo.jpg",
        ...(attachmentData !== null ? { attachmentData } : {})
    });
    const handoffs: string[] = [];
    const sender = {
        canSendNarrowAttachment: () => true,
        sendNarrowAttachmentFile: async (input: { filePath: string }) => {
            handoffs.push(input.filePath);
            if (options.handoffError) throw options.handoffError;
            return { guid: "GUID", viaPrivateApi: true };
        }
    } as unknown as MessageSender;
    return { store, id: created.id, handoffs, sender };
}

/** Stages like FakeAttachmentStager, except that its first `busyCalls` calls find every upload slot taken. */
class BusyAttachmentStager extends FakeAttachmentStager {
    #busyCalls: number;

    constructor(busyCalls: number) {
        super();
        this.#busyCalls = busyCalls;
    }

    override async stage(name: string, data: Buffer) {
        if (this.#busyCalls > 0) {
            this.#busyCalls -= 1;
            throw new UploadStagingError("staging_object_limit", "too many attachment uploads are already in progress");
        }
        return super.stage(name, data);
    }
}

/** A stager that refuses every attachment as too large, which no retry can fix. */
class TooLargeAttachmentStager extends FakeAttachmentStager {
    override async stage(): Promise<never> {
        throw new UploadStagingError("staging_request_too_large", "upload exceeds the maximum staging capacity");
    }
}

test("a scheduled attachment waits while uploads are busy and is sent on the next tick", async () => {
    const { store, id, handoffs, sender } = await dueNarrowAttachment();
    const capture = makeSchedulerLogCapture();
    const scheduler = new Scheduler(store, sender, capture.logger, {
        now: () => 5000,
        idempotency: new IdempotencyCache<unknown>({ now: () => 5000 }),
        attachmentStager: new BusyAttachmentStager(1),
        isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
    });

    assert.equal(await scheduler.tick(), 0);
    assert.equal((await store.get(id))!.status, "pending", "before this fix it was marked failed");
    assert.deepEqual(handoffs, [], "nothing reached Messages");

    assert.equal(await scheduler.tick(), 1, "the next tick retries through the same ledger key");
    assert.equal((await store.get(id))!.status, "sent");
    assert.deepEqual(handoffs, ["/test-secure-staging/photo.jpg"]);
    assertReviewedSchedulerLogs(capture, [{ level: "warn", message: SCHEDULED_BUSY_WARNING }]);
});

test("a scheduled attachment waits while the real upload gate is full, then is sent once", async () => {
    const { store, id, handoffs, sender } = await dueNarrowAttachment();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bbd-scheduled-full-gate-"));
    const gate = new UploadConcurrencyGate({
        maxConcurrent: 2,
        minFreeBytes: 0,
        statDiskAvailableBytes: async () => 1024 * 1024
    });
    const capture = makeSchedulerLogCapture();
    const scheduler = new Scheduler(store, sender, capture.logger, {
        now: () => 5000,
        idempotency: new IdempotencyCache<unknown>({ now: () => 5000 }),
        attachmentStager: new SecureBufferedAttachmentStager(dir, gate),
        isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
    });
    // Two other uploads hold both slots.
    const heldSlots = [await gate.tryAcquire(dir), await gate.tryAcquire(dir)];
    try {
        assert.equal(heldSlots.filter(Boolean).length, 2);
        assert.equal(await scheduler.tick(), 0);
        assert.equal((await store.get(id))!.status, "pending", "a full gate makes the due message wait");
        assert.deepEqual(handoffs, [], "nothing reached Messages");

        for (const release of heldSlots) await release?.();
        assert.equal(await scheduler.tick(), 1);
        assert.equal((await store.get(id))!.status, "sent");
        assert.equal(handoffs.length, 1, "sent exactly once");
        assert.equal(gate.reservedBytes, 4, "the handed-off photo stays reserved until its folder is swept");
        assertReviewedSchedulerLogs(capture, [{ level: "warn", message: SCHEDULED_BUSY_WARNING }]);
    } finally {
        for (const release of heldSlots) await release?.();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("a scheduled attachment that stays busy for two ticks warns once, then is sent", async () => {
    const { store, id, handoffs, sender } = await dueNarrowAttachment();
    const capture = makeSchedulerLogCapture();
    const scheduler = new Scheduler(store, sender, capture.logger, {
        now: () => 5000,
        idempotency: new IdempotencyCache<unknown>({ now: () => 5000 }),
        attachmentStager: new BusyAttachmentStager(2),
        isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
    });

    assert.equal(await scheduler.tick(), 0);
    assert.equal(await scheduler.tick(), 0);
    assert.equal((await store.get(id))!.status, "pending");
    assert.equal(await scheduler.tick(), 1);
    assert.equal((await store.get(id))!.status, "sent");
    assert.equal(handoffs.length, 1);
    assertReviewedSchedulerLogs(capture, [{ level: "warn", message: SCHEDULED_BUSY_WARNING }]);
});

test("a scheduled attachment still busy 15 minutes after its time is marked failed", async () => {
    const { store, id, handoffs, sender } = await dueNarrowAttachment({ scheduledFor: 1000 });
    let now = 1000 + 14 * 60_000;
    const capture = makeSchedulerLogCapture();
    const scheduler = new Scheduler(store, sender, capture.logger, {
        now: () => now,
        idempotency: new IdempotencyCache<unknown>({ now: () => now }),
        attachmentStager: new BusyAttachmentStager(Number.POSITIVE_INFINITY),
        isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
    });

    assert.equal(await scheduler.tick(), 0);
    assert.equal((await store.get(id))!.status, "pending", "still waiting 14 minutes after its time");

    now = 1000 + 16 * 60_000;
    assert.equal(await scheduler.tick(), 0);
    const failed = (await store.get(id))!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE, "the stored failure text is unchanged");
    assert.deepEqual(handoffs, []);
    assertReviewedSchedulerLogs(capture, [
        { level: "warn", message: SCHEDULED_BUSY_WARNING },
        { level: "error", message: "scheduler: send failed; terminalIntent=failed; completedParts=0; status=503" }
    ]);
});

test("a scheduled message waits while its send history briefly refuses, then is sent once", async t => {
    for (const type of ["idempotency_capacity_exhausted", "idempotency_persistence_unavailable"] as const) {
        await t.test(type, async () => {
            const store = new InMemoryScheduledMessageStore();
            const created = await store.create({ chatGuid: "c", text: "send once", scheduledFor: 1000 });
            const transport = new FakeTransport();
            const idempotency = new IdempotencyCache<unknown>({ now: () => 5000 });
            const realRun = idempotency.run.bind(idempotency);
            let refusals = 1;
            // Like the real run(), refuse before the work starts.
            idempotency.run = (key, fingerprint, work) => {
                if (refusals === 0) return realRun(key, fingerprint, work);
                refusals -= 1;
                return Promise.reject(new IdempotencyCacheError(type, "send idempotency is briefly unavailable"));
            };
            const capture = makeSchedulerLogCapture();
            const scheduler = new Scheduler(store, senderWith(transport), capture.logger, {
                now: () => 5000,
                idempotency
            });

            assert.equal(await scheduler.tick(), 0);
            assert.equal((await store.get(created.id))!.status, "pending", "before this fix it was marked failed");
            assert.equal(transport.requests.length, 0);
            assert.equal(await scheduler.tick(), 1);
            assert.equal((await store.get(created.id))!.status, "sent");
            assert.equal(transport.requests.length, 1, "sent exactly once");
            assertReviewedSchedulerLogs(capture, [{ level: "warn", message: SCHEDULED_BUSY_WARNING }]);
        });
    }
});

test("a scheduled send that may have been sent, or cannot work, still fails at once (pinning: passes before and after)", async t => {
    const cases = [
        {
            name: "a lost helper acknowledgement may have sent it, so it is never retried",
            fixture: { handoffError: new MessageDispatchError("helper acknowledgement was lost") },
            stager: new FakeAttachmentStager(),
            handoffs: ["/test-secure-staging/photo.jpg"]
        },
        {
            name: "missing attachment data cannot work",
            fixture: { attachmentData: null },
            stager: new FakeAttachmentStager(),
            handoffs: []
        },
        {
            name: "an attachment too large to stage cannot work",
            fixture: {},
            stager: new TooLargeAttachmentStager(),
            handoffs: []
        }
    ];
    for (const { name, fixture, stager, handoffs: expectedHandoffs } of cases) {
        await t.test(name, async () => {
            const { store, id, handoffs, sender } = await dueNarrowAttachment({ scheduledFor: 1000, ...fixture });
            const scheduler = new Scheduler(store, sender, silent, {
                now: () => 1000 + 60_000,
                idempotency: new IdempotencyCache<unknown>({ now: () => 1000 + 60_000 }),
                attachmentStager: stager,
                isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
            });

            assert.equal(await scheduler.tick(), 0);
            const failed = (await store.get(id))!;
            assert.equal(failed.status, "failed", "failed at once, one minute after its time");
            assert.equal(failed.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
            assert.equal(await scheduler.tick(), 0);
            assert.deepEqual(handoffs, expectedHandoffs, "never attempted again");
        });
    }
});

test("a waiting message that cannot be put back is left for startup recovery, like an unconfirmed terminal write", async t => {
    for (const mode of ["not-current", "write-error"] as const) {
        await t.test(mode, async () => {
            const { store, id, handoffs, sender } = await dueNarrowAttachment();
            const realReleaseClaim = store.releaseClaim.bind(store);
            store.releaseClaim =
                mode === "not-current"
                    ? async () => false
                    : async () => {
                          throw schedulerPrivateError("release write rejected", "EIO");
                      };
            const capture = makeSchedulerLogCapture();
            const scheduler = new Scheduler(store, sender, capture.logger, {
                intervalMs: 60_000,
                now: () => 5000,
                idempotency: new IdempotencyCache<unknown>({ now: () => 5000 }),
                attachmentStager: new BusyAttachmentStager(1),
                isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
            });
            try {
                await scheduler.start();
                await assert.rejects(scheduler.tick(), {
                    name: "Error",
                    message: SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE
                });
                assert.equal((await store.get(id))!.status, "sending", "nothing else rewrites the claim");
                assert.deepEqual(scheduler.health(), {
                    ok: false,
                    detail: "scheduled-message scheduler has an unconfirmed terminal write",
                    classification: { state: "degraded", requirement: "required" }
                });
                assertReviewedSchedulerLogs(
                    capture,
                    [
                        { level: "warn", message: SCHEDULED_BUSY_WARNING },
                        {
                            level: "error",
                            message:
                                "scheduler: a waiting message could not be put back in the queue; " +
                                "it is retried after Gator restarts; " +
                                (mode === "not-current" ? "reason=not-current" : "code=EIO errno=5")
                        }
                    ],
                    [id]
                );
            } finally {
                await scheduler.stop();
            }

            // A restart's startup recovery returns the row to pending, and it is then sent once.
            store.releaseClaim = realReleaseClaim;
            const restarted = new Scheduler(store, sender, silent, {
                intervalMs: 60_000,
                now: () => 5000,
                idempotency: new IdempotencyCache<unknown>({ now: () => 5000 }),
                attachmentStager: new FakeAttachmentStager(),
                isExistingOneToOneIMessageChat: guid => guid === NARROW_CHAT
            });
            try {
                await restarted.start();
                assert.equal(await restarted.tick(), 1);
            } finally {
                await restarted.stop();
            }
            assert.equal((await store.get(id))!.status, "sent");
            assert.deepEqual(handoffs, ["/test-secure-staging/photo.jpg"]);
        });
    }
});
