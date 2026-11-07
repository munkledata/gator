import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { DeletedMessageReader, type DeletedMessageRow } from "../src/data/imessage/DeletedMessageReader";
import { DeletionObservationCoordinator } from "../src/data/imessage/DeletionObservationCoordinator";
import {
    IMessageListener,
    type CursorStore,
    type IMessageListenerOptions
} from "../src/data/imessage/IMessageListener";
import { FileCursorStore } from "../src/data/imessage/FileCursorStore";
import { composeReadPath } from "../src/data/imessage/composeReadPath";
import { ChatDbWatcher } from "../src/data/imessage/watcher";
import {
    INITIAL_CURSOR,
    MAX_PENDING_SCHEDULED_ROW_IDS,
    type Cursor
} from "../src/data/imessage/cursor";
import { SCHEDULE_STATE, unixMsToAppleNanos } from "../src/data/imessage/appleConstants";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import type { DomainEvents } from "../src/events";
import { DeletionObservationStore } from "../src/data/config-db/DeletionObservationStore";
import { migrateApplicationDatabase } from "../src/data/config-db/applicationDatabaseMigrations";

const silent = createConsoleLogger("test", { level: "fatal" });

type RecordedLog = { level: LogLevel; args: unknown[] };

function recordingLogger(): { logger: Logger; calls: RecordedLog[] } {
    const calls: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, args: [message, ...args] });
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
    return { logger, calls };
}

class FakeCursorStore implements CursorStore {
    saved: Cursor = INITIAL_CURSOR;
    async load(): Promise<Cursor> {
        return this.saved;
    }
    async save(c: Cursor): Promise<void> {
        this.saved = c;
    }
}

class FailOnceCursorStore extends FakeCursorStore {
    attempts = 0;

    override async save(cursor: Cursor): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 1) throw new Error("simulated cursor persistence failure");
        await super.save(cursor);
    }
}

/** A cursor.json that cannot be saved (for example a full disk) until `writable` is set. */
class AlwaysFailingCursorStore extends FakeCursorStore {
    attempts = 0;
    writable = false;

    override async save(cursor: Cursor): Promise<void> {
        this.attempts += 1;
        if (!this.writable) {
            throw Object.assign(new Error("PRIVATE_DISK_CANARY /Users/someone/cursor.json"), { code: "ENOSPC" });
        }
        await super.save(cursor);
    }
}

class BlockingTwoSavesCursorStore extends FakeCursorStore {
    readonly firstSaveStarted: Promise<void>;
    readonly secondSaveStarted: Promise<void>;
    readonly saveCalls: Cursor[] = [];
    #markFirstSaveStarted!: () => void;
    #markSecondSaveStarted!: () => void;
    #releaseFirstSave!: () => void;
    #releaseSecondSave!: () => void;

    constructor() {
        super();
        this.firstSaveStarted = new Promise(resolve => {
            this.#markFirstSaveStarted = resolve;
        });
        this.secondSaveStarted = new Promise(resolve => {
            this.#markSecondSaveStarted = resolve;
        });
    }

    releaseFirstSave(): void {
        this.#releaseFirstSave?.();
    }

    releaseSecondSave(): void {
        this.#releaseSecondSave?.();
    }

    override async save(cursor: Cursor): Promise<void> {
        this.saveCalls.push(structuredClone(cursor));
        if (this.saveCalls.length === 1) {
            this.#markFirstSaveStarted();
            await new Promise<void>(resolve => {
                this.#releaseFirstSave = resolve;
            });
        } else if (this.saveCalls.length === 2) {
            this.#markSecondSaveStarted();
            await new Promise<void>(resolve => {
                this.#releaseSecondSave = resolve;
            });
        }
        await super.save(cursor);
    }
}

function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, date_edited INTEGER DEFAULT 0)"
    );
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g1", 1000);
    return db;
}

function listenerFor(db: Database.Database, store: CursorStore, options?: IMessageListenerOptions) {
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const bus = new EventBus<DomainEvents>();
    const news: unknown[] = [];
    const updates: unknown[] = [];
    bus.on("new-message", m => news.push(m));
    bus.on("updated-message", m => updates.push(m));
    return {
        listener: new IMessageListener(reader, store, bus, silent, options),
        reader,
        news,
        updates
    };
}

test("poll emits new-message for inserts and persists the cursor", async () => {
    const db = seed();
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    const n = await listener.poll();

    assert.equal(n, 1);
    assert.equal(news.length, 1);
    assert.equal(updates.length, 0);
    assert.equal(store.saved.lastRowId, 1);
});

test("failed message-state observation preserves ordinary delivery and retries without new messages", async () => {
    const db = seed();
    const store = new FakeCursorStore();
    let attempts = 0;
    const { listener, news } = listenerFor(db, store, {
        observeMessageState: () => {
            attempts++;
            if (attempts === 1) throw new Error("synthetic durable observation failure");
        }
    });
    try {
        await listener.init();
        assert.equal(await listener.poll(), 1);
        assert.equal(news.length, 1);
        assert.equal(store.saved.lastRowId, 1);
        assert.equal(listener.status().deletionReadFailed, true);
        assert.equal(await listener.poll(), 0);
        assert.equal(attempts, 2);
        assert.equal(news.length, 1);
        assert.equal(listener.status().deletionReadFailed, false);
    } finally {
        db.close();
    }
});

test("overlapping polls expose overdue health without changing FIFO cursor or delivery", async () => {
    const db = seed();
    const store = new BlockingTwoSavesCursorStore();
    let now = 10_000;
    const { listener, reader, news, updates } = listenerFor(db, store, { now: () => now });
    const readSince = reader.readSince.bind(reader);
    let readCalls = 0;
    reader.readSince = cursor => {
        readCalls += 1;
        return readSince(cursor);
    };
    let firstPoll: Promise<number> | undefined;
    let secondPoll: Promise<number> | undefined;

    try {
        await listener.init();
        firstPoll = listener.poll();
        await store.firstSaveStarted;
        assert.equal(news.length, 1, "the first poll emits before its cursor save settles");
        assert.equal(readCalls, 1);
        assert.equal(store.saveCalls.length, 1);
        now += 14_999;
        assert.equal(listener.status().pollOverdue, false, "the fixed health window is not shortened");

        secondPoll = listener.poll();
        await Promise.resolve();
        assert.equal(news.length, 1, "an overlapping poll cannot reread and re-emit the uncommitted cursor");
        assert.equal(readCalls, 1, "the second poll body remains queued until the cursor commits");
        assert.equal(store.saveCalls.length, 1, "the second poll waits behind the exact first save");
        now += 1;
        assert.equal(listener.status().pollOverdue, true, "the executing first poll reaches 15 seconds");

        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g2", 2000);
        store.releaseFirstSave();
        assert.equal(await firstPoll, 1);
        await store.secondSaveStarted;
        assert.equal(
            listener.status().pollOverdue,
            false,
            "the second FIFO execution starts with a fresh health window"
        );
        now += 14_999;
        assert.equal(
            listener.status().pollOverdue,
            false,
            "the second execution remains healthy before its own deadline"
        );
        now += 1;
        assert.equal(listener.status().pollOverdue, true, "the second execution reaches its own 15-second deadline");

        store.releaseSecondSave();
        assert.equal(await secondPoll, 1);
        assert.equal(readCalls, 2, "the second trigger runs after the commit rather than being dropped or coalesced");
        assert.equal(news.length, 2);
        assert.equal(updates.length, 0);
        assert.equal(store.saveCalls.length, 2, "each poll persists its own cursor advance");
        assert.deepEqual(listener.cursor, store.saved, "the in-memory and durable cursor agree");
        assert.equal(store.saved.lastRowId, 2);
        assert.equal(listener.status().pollOverdue, false, "draining the exact FIFO clears the age signal");
    } finally {
        store.releaseFirstSave();
        store.releaseSecondSave();
        await Promise.allSettled([firstPoll, secondPoll].filter((poll): poll is Promise<number> => poll !== undefined));
        db.close();
    }
});

test("read-path shutdown drains an accepted cursor save before reporting a watcher close failure", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-stop-"));
    const db = seed();
    const cursorFile = path.join(dir, "cursor.json");
    // A cursor saved by an earlier run, so the first poll sends g1 (a missing file would skip it).
    fs.writeFileSync(cursorFile, JSON.stringify(INITIAL_CURSOR), { mode: 0o600 });
    const closeError = new Error("synthetic watcher close failure");
    const listeners: IMessageListener[] = [];
    const originalInit = IMessageListener.prototype.init;
    t.mock.method(IMessageListener.prototype, "init", function (this: IMessageListener) {
        listeners.push(this);
        return originalInit.call(this);
    });
    let releaseSave!: () => void;
    let markSaveStarted!: () => void;
    const saveGate = new Promise<void>(resolve => {
        releaseSave = resolve;
    });
    const saveStarted = new Promise<void>(resolve => {
        markSaveStarted = resolve;
    });
    const originalSave = FileCursorStore.prototype.save;
    t.mock.method(FileCursorStore.prototype, "save", async function (this: FileCursorStore, cursor: Cursor) {
        markSaveStarted();
        await saveGate;
        await originalSave.call(this, cursor);
    });
    const originalStop = ChatDbWatcher.prototype.stop;
    let watcherStops = 0;
    t.mock.method(ChatDbWatcher.prototype, "stop", function (this: ChatDbWatcher) {
        originalStop.call(this);
        watcherStops++;
        throw closeError;
    });
    const bus = new EventBus<DomainEvents>();
    const delivered: unknown[] = [];
    bus.on("new-message", message => delivered.push(message));
    const { service } = composeReadPath({
        chatDatabaseUnavailable: false,
        cursorFilePath: cursorFile,
        messagesDirectory: dir,
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: new DeletedMessageReader(db),
        readObservedDeletions: cursor => ({ rows: [], maxDeleteDate: cursor.maxDeleteDate }),
        bus,
        logger: silent
    });
    let poll: Promise<number> | undefined;
    let stopping: Promise<void> | undefined;
    try {
        await service.start();
        assert.equal(listeners.length, 1);
        const listener = listeners[0];
        assert.ok(listener);
        poll = listener.poll();
        await saveStarted;
        assert.equal(delivered.length, 1, "the accepted poll is waiting on cursor persistence after delivery");
        assert.equal(listener.cursor.lastRowId, 0);

        let stopSettled = false;
        stopping = Promise.resolve(service.stop!());
        void stopping.then(
            () => { stopSettled = true; },
            () => { stopSettled = true; }
        );
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(watcherStops, 1, "watcher resources are closed before the accepted poll drains");
        assert.equal(
            stopSettled,
            false,
            "a watcher close failure must not release the accepted poll's drain barrier"
        );
        assert.equal(
            (await new FileCursorStore(cursorFile).load()).lastRowId,
            0,
            "the held save has not committed a durable cursor"
        );

        releaseSave();
        await assert.rejects(stopping, error => error === closeError);
        assert.equal(await poll, 1);
        const durableCursor = await new FileCursorStore(cursorFile).load();
        assert.equal(durableCursor.lastRowId, 1, "the cursor commits before shutdown reports its close failure");
        assert.deepEqual(listener.cursor, durableCursor);
        assert.equal(delivered.length, 1);
    } finally {
        releaseSave();
        await Promise.allSettled(
            [poll, stopping].filter((work): work is Promise<void> | Promise<number> => work !== undefined)
        );
        await Promise.resolve(service.stop?.()).catch(() => {});
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("poll emits updated-message when an existing row's date_edited advances", async () => {
    const db = seed();
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll(); // consume the initial insert
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = ?").run(9999, "g1");
    const n = await listener.poll();

    assert.equal(n, 1);
    assert.equal(news.length, 1, "no new inserts");
    assert.equal(updates.length, 1, "one update");
});

test("a restart resumes from the persisted cursor (no re-emit)", async () => {
    const db = seed();
    const store = new FakeCursorStore();

    const first = listenerFor(db, store);
    await first.listener.init();
    await first.listener.poll();

    // New listener, same store -> should not re-emit the already-seen row.
    const second = listenerFor(db, store);
    await second.listener.init();
    const n = await second.listener.poll();
    assert.equal(n, 0);
    assert.equal(second.news.length, 0);
});

/** A store whose saved cursor.json existed but could not be used, so load() returned the initial cursor. */
class DiscardedCursorStore extends FakeCursorStore {
    readonly discardedUnreadableCursor = true;
}

/**
 * The same, while cursor.json also cannot be written (for example a second hard link or another owner).
 * Setting `writable` stands for the owner fixing the file while Gator keeps running.
 */
class DiscardedUnwritableCursorStore extends DiscardedCursorStore {
    writable = false;

    override async save(cursor: Cursor): Promise<void> {
        if (!this.writable) throw new Error("simulated unwritable cursor.json");
        await super.save(cursor);
    }
}

function seedThreeMessages(): Database.Database {
    const db = seed();
    const insert = db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)");
    insert.run("g2", 2000);
    insert.run("g3", 3000);
    return db;
}

test("an unusable saved cursor is seeded from chat.db at init, without sending existing messages again", async () => {
    const db = seedThreeMessages();
    const store = new DiscardedCursorStore();
    const { listener, news, updates } = listenerFor(db, store);
    try {
        await listener.init();
        assert.equal(listener.cursor.lastRowId, 3, "init seeds the position from the newest row in chat.db");
        assert.equal(listener.cursor.maxDate, 3000, "and from the newest tracked date");
        assert.equal(store.saved.lastRowId, 3, "the seeded position is saved before the first poll");
        assert.equal(await listener.poll(), 0, "the first poll finds nothing new: the history is not read row by row");
        assert.equal(news.length, 0, "messages already in chat.db are not sent again");
        assert.equal(updates.length, 0);

        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g4", 4000);
        await listener.poll();
        assert.equal(news.length, 1, "a message that arrives afterwards is delivered normally");
        assert.equal(updates.length, 0);
    } finally {
        db.close();
    }
});

/** A store that found no saved cursor.json at all (a new install, or the file was removed). */
class NoSavedCursorStore extends FakeCursorStore {
    readonly missingCursorFile = true;
}

test("a missing saved cursor is seeded from chat.db at init; a message that arrives before the first poll is sent", async () => {
    const db = seedThreeMessages();
    const store = new NoSavedCursorStore();
    const { listener, news, updates } = listenerFor(db, store);
    try {
        await listener.init();
        assert.equal(store.saved.lastRowId, 3, "the seeded position is saved at init");
        // Arrives after the seed but before the first poll: newer than the seed, so it is delivered
        // (the old catch-up read would have swallowed it along with the history).
        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g4", 4000);
        assert.equal(await listener.poll(), 1);
        assert.deepEqual(
            news.map(message => (message as Record<string, unknown>)["guid"]),
            ["g4"],
            "only the message newer than the seed is sent; messages already in chat.db are not sent as new"
        );
        assert.equal(updates.length, 0);
        assert.equal(store.saved.lastRowId, 4);

        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g5", 5000);
        await listener.poll();
        assert.equal(news.length, 2, "a message that arrives afterwards is delivered normally");
        assert.equal(updates.length, 0);
    } finally {
        db.close();
    }
});

test("an unusable cursor.json that cannot be saved still starts from the seeded position", async () => {
    const db = seedThreeMessages();
    const { listener, news, updates } = listenerFor(db, new DiscardedUnwritableCursorStore());
    try {
        await listener.init();
        assert.equal(listener.status().cursorSaveFailed, true, "the failed save of the seed is reported at once");
        assert.equal(listener.cursor.lastRowId, 3, "the seeded marks are kept in memory");
        assert.equal(await listener.poll(), 0, "nothing new: the history is neither read nor sent");
        assert.equal(news.length, 0);
        assert.equal(listener.status().cursorSaveFailed, true, "read-path health still reports the failed save");

        assert.equal(await listener.poll(), 0);
        assert.equal(news.length, 0, "the history is not read and sent again on the next poll");
        assert.equal(updates.length, 0);
    } finally {
        db.close();
    }
});

test("a cursor.json fixed while Gator runs is saved on the next poll, even with no new message", async () => {
    const db = seedThreeMessages();
    const store = new DiscardedUnwritableCursorStore();
    const { listener, news } = listenerFor(db, store);
    try {
        await listener.init();
        await listener.poll();
        assert.equal(listener.status().cursorSaveFailed, true);
        assert.equal(store.saved.lastRowId, 0, "the seeded position is only in memory");

        store.writable = true; // the owner fixes cursor.json while Gator keeps running
        assert.equal(await listener.poll(), 0, "an idle poll: nothing new in chat.db");
        assert.deepEqual(store.saved, listener.cursor, "the seeded position is now saved");
        assert.equal(store.saved.lastRowId, 3, "so a restart does not have to seed again");
        assert.equal(listener.status().cursorSaveFailed, false, "read-path health recovers");
        assert.equal(news.length, 0);
    } finally {
        db.close();
    }
});

test("a cursor.json that keeps failing to save sends each new message once and warns once", async () => {
    const db = seed();
    const store = new AlwaysFailingCursorStore();
    const { logger, calls } = recordingLogger();
    const bus = new EventBus<DomainEvents>();
    const news: unknown[] = [];
    bus.on("new-message", message => news.push(message));
    const listener = new IMessageListener(new MessageReader(db, introspectTable(db, "message")), store, bus, logger);
    const notDebug = () =>
        calls.filter(call => call.level !== "debug").map(call => `${call.level}:${String(call.args[0])}`);
    const savingFailed =
        "warn:read path: cursor.json could not be saved; new messages are still sent once each, but a restart " +
        "before it is saved sends the messages since the last save again; retrying on every poll; code=ENOSPC";
    try {
        await listener.init();
        await listener.poll();
        assert.equal(news.length, 1);
        await listener.poll();
        assert.equal(news.length, 1, "the next poll does not send the same message again");
        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g2", 2000);
        await listener.poll();
        assert.equal(news.length, 2, "a new message is sent once");
        await listener.poll();
        assert.equal(news.length, 2);
        assert.equal(store.attempts, 4, "the save is retried on every poll");
        assert.equal(listener.status().cursorSaveFailed, true, "read-path health reports the failed save");
        assert.deepEqual(notDebug(), [savingFailed], "one warning when saving starts failing, and no error lines");

        store.writable = true; // for example, disk space was freed
        assert.equal(await listener.poll(), 0);
        assert.deepEqual(store.saved, listener.cursor, "the position kept in memory is saved");
        assert.equal(store.saved.lastRowId, 2);
        assert.deepEqual(notDebug(), [savingFailed, "info:read path: cursor.json saved again"]);
        assert.equal(listener.status().cursorSaveFailed, false, "read-path health recovers");
        assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
        const rendered = JSON.stringify(calls);
        assert.ok(!rendered.includes("PRIVATE_DISK_CANARY"), "the error message is never logged");
        assert.ok(!rendered.includes("/Users"), "no path is logged");

        const restarted = listenerFor(db, store);
        await restarted.listener.init();
        assert.equal(await restarted.listener.poll(), 0);
        assert.equal(restarted.news.length + restarted.updates.length, 0, "a later restart sends nothing again");
    } finally {
        db.close();
    }
});

test("a restart before a failed save works sends those messages once more", async () => {
    // This pins the accepted duplicate (better than a lost message), so it does not depend on
    // whether poll() itself reports the failed save.
    const db = seed();
    const store = new AlwaysFailingCursorStore();
    try {
        const first = listenerFor(db, store);
        await first.listener.init();
        await first.listener.poll().catch(() => 0);
        assert.equal(first.news.length, 1);

        const restarted = listenerFor(db, store);
        await restarted.listener.init();
        await restarted.listener.poll().catch(() => 0);
        assert.equal(restarted.news.length, 1, "the message since the last save is sent once more");
    } finally {
        db.close();
    }
});

test("the read path warns once and seeds from chat.db when cursor.json cannot be used", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-cursor-"));
    const cursorFile = path.join(dir, "cursor.json");
    fs.writeFileSync(cursorFile, "{not json", { mode: 0o600 });
    const db = seedThreeMessages();
    const listeners: IMessageListener[] = [];
    const originalInit = IMessageListener.prototype.init;
    t.mock.method(IMessageListener.prototype, "init", function (this: IMessageListener) {
        listeners.push(this);
        return originalInit.call(this);
    });
    const { logger, calls } = recordingLogger();
    const bus = new EventBus<DomainEvents>();
    const delivered: unknown[] = [];
    bus.on("new-message", message => delivered.push(message));
    const { service } = composeReadPath({
        chatDatabaseUnavailable: false,
        cursorFilePath: cursorFile,
        messagesDirectory: dir,
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: new DeletedMessageReader(db),
        readObservedDeletions: cursor => ({ rows: [], maxDeleteDate: cursor.maxDeleteDate }),
        bus,
        logger
    });
    try {
        await service.start();
        assert.deepEqual(
            calls.map(call => `${call.level}:${String(call.args[0])}`),
            [
                "warn:read path: cursor.json could not be used, so the position was seeded from the newest " +
                    "message already in chat.db instead of sending the history again; " +
                    "new messages are delivered normally"
            ]
        );
        assert.equal(
            (await new FileCursorStore(cursorFile).load()).lastRowId,
            3,
            "the repaired cursor is saved at start"
        );
        assert.equal(await listeners[0]!.poll(), 0, "the first poll reads nothing: the history is not read row by row");
        assert.equal(delivered.length, 0, "the three messages already in chat.db are not sent again");
    } finally {
        await service.stop?.();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the read path seeds from chat.db once when there is no cursor.json", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-cursor-"));
    const cursorFile = path.join(dir, "cursor.json"); // never created: a new install, or the file was removed
    const db = seedThreeMessages();
    const listeners: IMessageListener[] = [];
    const originalInit = IMessageListener.prototype.init;
    t.mock.method(IMessageListener.prototype, "init", function (this: IMessageListener) {
        listeners.push(this);
        return originalInit.call(this);
    });
    const { logger, calls } = recordingLogger();
    const bus = new EventBus<DomainEvents>();
    const delivered: unknown[] = [];
    bus.on("new-message", message => delivered.push(message));
    const { service } = composeReadPath({
        chatDatabaseUnavailable: false,
        cursorFilePath: cursorFile,
        messagesDirectory: dir,
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: new DeletedMessageReader(db),
        readObservedDeletions: cursor => ({ rows: [], maxDeleteDate: cursor.maxDeleteDate }),
        bus,
        logger
    });
    try {
        await service.start();
        assert.deepEqual(
            calls.map(call => `${call.level}:${String(call.args[0])}`),
            [
                "info:read path: no saved cursor.json (a new install, or the file was removed), so the position " +
                    "was seeded from the newest message already in chat.db instead of sending the history " +
                    "as new; new messages are delivered normally"
            ]
        );
        assert.equal(
            (await new FileCursorStore(cursorFile).load()).lastRowId,
            3,
            "the seeded cursor is saved at start"
        );
        assert.equal(await listeners[0]!.poll(), 0, "the first poll reads nothing: the history is not read row by row");
        assert.equal(delivered.length, 0, "the three messages already in chat.db are not sent as new");
    } finally {
        await service.stop?.();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the read path fails to start loudly when the first-run seed cannot read chat.db", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-cursor-"));
    const cursorFile = path.join(dir, "cursor.json"); // never created, so the position must be seeded
    const db = seedThreeMessages();
    const { logger, calls } = recordingLogger();
    const { service } = composeReadPath({
        chatDatabaseUnavailable: false,
        cursorFilePath: cursorFile,
        messagesDirectory: dir,
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: new DeletedMessageReader(db),
        readObservedDeletions: cursor => ({ rows: [], maxDeleteDate: cursor.maxDeleteDate }),
        bus: new EventBus<DomainEvents>(),
        logger
    });
    db.close(); // the seed's one aggregate read now fails, as it would on a damaged chat.db
    try {
        await assert.rejects(async () => {
            await service.start();
        }, /not open/);
        const health = await service.health?.();
        assert.equal(health?.detail, "read path is not running", "the lifecycle sees a failed start");
        assert.equal(fs.existsSync(cursorFile), false, "no zero position is written, so a later start seeds again");
        assert.deepEqual(calls, [], "nothing is logged here; the lifecycle reports the failed start");
    } finally {
        await service.stop?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("message sync failures are logged once when they start and once when they stop", async () => {
    const db = seed();
    const { logger, calls } = recordingLogger();
    let attempts = 0;
    const listener = new IMessageListener(
        new MessageReader(db, introspectTable(db, "message")),
        new FakeCursorStore(),
        new EventBus<DomainEvents>(),
        logger,
        {
            observeMessageState: () => {
                attempts++;
                if (attempts <= 2) throw Object.assign(new Error("PRIVATE_SYNC_CANARY /Users/someone"), { status: 503 });
            }
        }
    );
    try {
        await listener.init();
        await listener.poll();
        await listener.poll();
        await listener.poll();
        assert.equal(attempts, 3);
        assert.deepEqual(
            calls.filter(call => call.level !== "debug").map(call => `${call.level}:${String(call.args[0])}`),
            [
                "warn:message sync is unavailable; messages are still delivered; retrying on every poll " +
                    "(a failed sync save needs a Gator restart); status=503",
                "info:message sync recovered"
            ]
        );
        assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
        assert.ok(!JSON.stringify(calls).includes("PRIVATE_SYNC_CANARY"), "the error message is never logged");
    } finally {
        db.close();
    }
});

// ── Apple "Send Later" scheduled messages (schema-gaps P2) ──────────────────────────────────────

/**
 * A fixture WITH the macOS 15+ Send-Later columns. Dates use fixed PAST values (year 2020); cursor
 * tests separately prove scheduled base dates never enter the ordinary watermark. This suite
 * exercises the durable suppress-then-emit-once lifecycle, which depends on type/state, not raw
 * is_sent or a date change.
 */
function seedScheduled(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, " +
            "date_edited INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, " +
            "schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0)"
    );
    return db;
}

const insertScheduled = (db: Database.Database, guid: string, date: number) =>
    db
        .prepare(
            "INSERT INTO message(guid, date, schedule_type, schedule_state, is_sent) VALUES (?, ?, 2, 2, 1)"
        )
        .run(guid, date);

test("poll SUPPRESSES a pending Send-Later row: no new-message, no updated-message; cursor still advances", async () => {
    const db = seedScheduled();
    insertScheduled(db, "sched1", unixMsToAppleNanos(Date.UTC(2020, 0, 1))); // observed pending shape
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();

    assert.equal(news.length, 0, "a pending Send-Later row must not emit new-message");
    assert.equal(updates.length, 0, "nor updated-message");
    assert.equal(store.saved.lastRowId, 1, "cursor advanced past its ROWID (not reprocessed as insert)");
    assert.equal(store.saved.maxDate, 0, "its date was NOT folded into maxDate");
});

test("a pending Send-Later row emits once if send rewrites date (defensive case), never again", async () => {
    const db = seedScheduled();
    insertScheduled(db, "schedA", unixMsToAppleNanos(Date.UTC(2020, 0, 1)));
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll(); // pending → suppressed
    assert.equal(news.length + updates.length, 0);

    // Defensive case for a macOS variant that rewrites date: state still owns the transition.
    const sentAt = unixMsToAppleNanos(Date.UTC(2020, 5, 1));
    db.prepare("UPDATE message SET date = ?, schedule_state = ? WHERE guid = ?").run(
        sentAt,
        SCHEDULE_STATE.SENT,
        "schedA"
    );
    await listener.poll();
    assert.equal(news.length, 0, "no new-message — ROWID is already below the high-water mark");
    assert.equal(updates.length, 1, "exactly one updated-message at send");

    await listener.poll(); // never re-emit
    assert.equal(updates.length, 1, "a later poll emits nothing");
});

test("the observed pending state 2 → sent state 3 emits exactly once with date unchanged", async () => {
    const db = seedScheduled();
    const scheduledDate = unixMsToAppleNanos(Date.UTC(2020, 0, 1));
    insertScheduled(db, "schedB", scheduledDate);
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll(); // pending → suppressed
    assert.equal(news.length + updates.length, 0);

    // Live behavior: date and raw is_sent=1 stay unchanged; only schedule_state moves 2 → 3.
    // The durable pending ROWID—not a timestamp comparison—makes that transition re-qualify.
    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(SCHEDULE_STATE.SENT, "schedB");
    await listener.poll();
    assert.equal(news.length, 0);
    assert.equal(updates.length, 1, "exactly one updated-message at send");

    await listener.poll(); // its ROWID watch was removed on emit → no re-qualify
    assert.equal(updates.length, 1, "a later poll emits nothing");
});

test("same-time Send-Later transitions are each emitted once, including across a restart", async () => {
    const db = seedScheduled();
    const sharedScheduledDate = unixMsToAppleNanos(Date.UTC(2020, 0, 1));
    insertScheduled(db, "schedSameA", sharedScheduledDate);
    insertScheduled(db, "schedSameB", sharedScheduledDate);
    const store = new FakeCursorStore();
    const first = listenerFor(db, store);

    await first.listener.init();
    await first.listener.poll();
    assert.equal(first.news.length + first.updates.length, 0, "both pending rows are suppressed");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [1, 2], "both ROWIDs are persisted");

    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(SCHEDULE_STATE.SENT, "schedSameA");
    await first.listener.poll();
    assert.equal(first.updates.length, 1, "the first transition emits once");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [2], "only the still-pending sibling remains watched");

    const restarted = listenerFor(db, store);
    await restarted.listener.init();

    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(SCHEDULE_STATE.SENT, "schedSameB");
    await restarted.listener.poll();
    assert.equal(restarted.updates.length, 1, "the equal-date second transition survives restart");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [], "the terminal sibling removes the final watch");

    await restarted.listener.poll();
    assert.equal(restarted.updates.length, 1, "both settled rows stay quiet on later polls");
});

test("a legacy cursor seeds its pending ROWID once, then observes the state-only send", async () => {
    const db = seedScheduled();
    insertScheduled(db, "schedLegacy", unixMsToAppleNanos(Date.UTC(2020, 0, 1)));
    const store = new FakeCursorStore();
    store.saved = { ...INITIAL_CURSOR, lastRowId: 1, pendingScheduledRowIds: null };
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    assert.equal(await listener.poll(), 0, "migration watches the row without surfacing it");
    assert.equal(news.length + updates.length, 0);
    assert.deepEqual(store.saved.pendingScheduledRowIds, [1], "the migration sentinel becomes a durable watch");

    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(SCHEDULE_STATE.SENT, "schedLegacy");
    await listener.poll();
    assert.equal(updates.length, 1, "the migrated watch observes the timestamp-free transition");
    assert.deepEqual(store.saved.pendingScheduledRowIds, []);
});

test("a legacy cursor replays an already-sent equal-date row once on its first upgraded poll", async () => {
    const db = seedScheduled();
    const scheduledDate = unixMsToAppleNanos(Date.UTC(2020, 0, 1));
    insertScheduled(db, "schedLegacySent", scheduledDate);
    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(
        SCHEDULE_STATE.SENT,
        "schedLegacySent"
    );
    const store = new FakeCursorStore();
    store.saved = {
        ...INITIAL_CURSOR,
        lastRowId: 1,
        maxDate: scheduledDate,
        pendingScheduledRowIds: null
    };
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 0);
    assert.equal(updates.length, 1, "the legacy equal-date transition is not silently lost");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [], "the one-time migration is committed");

    await listener.poll();
    assert.equal(updates.length, 1, "the migration replay happens only once");
});

test("deleting a pending Send-Later row prunes its durable watch without emitting a message", async () => {
    const db = seedScheduled();
    insertScheduled(db, "schedDeleted", unixMsToAppleNanos(Date.UTC(2020, 0, 1)));
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.deepEqual(store.saved.pendingScheduledRowIds, [1]);

    db.prepare("DELETE FROM message WHERE guid = ?").run("schedDeleted");
    assert.equal(await listener.poll(), 0, "registry-only cleanup has no message event");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [], "the missing row cannot leak a stale watch");
    assert.equal(news.length + updates.length, 0);
});

test("a vanished full registry is pruned before a replacement pending row is admitted", async () => {
    const db = seedScheduled();
    db.prepare(
        "INSERT INTO message(ROWID, guid, date, schedule_type, schedule_state, is_sent) " +
            "VALUES (?, ?, ?, 2, 2, 1)"
    ).run(MAX_PENDING_SCHEDULED_ROW_IDS + 1, "schedReplacement", 100);
    const store = new FakeCursorStore();
    store.saved = {
        ...INITIAL_CURSOR,
        lastRowId: MAX_PENDING_SCHEDULED_ROW_IDS,
        pendingScheduledRowIds: Array.from({ length: MAX_PENDING_SCHEDULED_ROW_IDS }, (_, i) => i + 1)
    };
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.equal(news.length + updates.length, 0, "the replacement is pending and remains suppressed");
    assert.deepEqual(store.saved.pendingScheduledRowIds, [MAX_PENDING_SCHEDULED_ROW_IDS + 1]);
});

test("an ordinary row (schedule_type 0) with the columns present emits normally (predicate does not over-trigger)", async () => {
    const db = seedScheduled();
    db.prepare("INSERT INTO message(guid, date, schedule_type, schedule_state, is_sent) VALUES (?, ?, 0, 0, 1)").run(
        "ord1",
        unixMsToAppleNanos(Date.UTC(2020, 0, 1))
    );
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 1, "schedule_type 0 → not pending → normal new-message");
    assert.equal(updates.length, 0);
});

test("older macOS WITHOUT the schedule columns behaves exactly as today (no suppression)", async () => {
    const db = seed(); // base fixture: message(ROWID, guid, date, date_edited) — NO schedule columns
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 1, "absent schedule columns → isPendingScheduled false → normal new-message");
    assert.equal(updates.length, 0);
});

test("a partial schema with schedule_type but no schedule_state clears stale tracking and emits once", async () => {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, " +
            "date_edited INTEGER DEFAULT 0, schedule_type INTEGER DEFAULT 0)"
    );
    db.prepare("INSERT INTO message(guid, date, schedule_type) VALUES (?, ?, 2)").run("partial", 100);
    const store = new FakeCursorStore();
    store.saved = { ...INITIAL_CURSOR, lastRowId: 1, pendingScheduledRowIds: [1] };
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 0);
    assert.equal(updates.length, 1, "the stale ROWID cannot suppress an ordinary partial-schema row");
    assert.equal(store.saved.maxDate, 100, "without schedule_state, its date folds normally");
    assert.deepEqual(store.saved.pendingScheduledRowIds, []);

    await listener.poll();
    assert.equal(updates.length, 1, "the partial-schema row does not re-emit");
});

// ── Deletion detection (schema-gaps P6) ────────────────────────────────────────────────────────

/** A fixture WITH the macOS 13+ Recently-Deleted join table + a chat + a few messages. */
function seedForDeletions(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, date_edited INTEGER DEFAULT 0);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_recoverable_message_join(
            chat_id INTEGER, message_id INTEGER, delete_date INTEGER, PRIMARY KEY (chat_id, message_id))`
    );
    db.prepare("INSERT INTO chat(guid) VALUES (?)").run("iMessage;-;+15550001111"); // ROWID 1
    const ins = db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)");
    ins.run("m1", 1000); // ROWID 1
    ins.run("m2", 2000); // ROWID 2
    ins.run("m3", 3000); // ROWID 3
    return db;
}

const recover = (db: Database.Database, chatId: number, messageId: number, deleteDate: number | bigint) =>
    db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(chatId, messageId, deleteDate);

function deletionListenerFor(db: Database.Database, store: CursorStore) {
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const deletions = deletionLedgerFor(db);
    const bus = new EventBus<DomainEvents>();
    const deleted: DeletedMessageRow[] = [];
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    const listener = new IMessageListener(reader, store, bus, silent, {
        readObservedDeletions: deletions.readObservedDeletions
    });
    return { listener, deleted, ...deletions };
}

/**
 * The deletion wiring backend.ts uses: the shared deletion ledger (a DeletionObservationCoordinator
 * over this chat.db's DeletedMessageReader and a config.db ledger, here in memory).
 */
function deletionLedgerFor(db: Database.Database) {
    const ledgerDb = new Database(":memory:");
    migrateApplicationDatabase(ledgerDb);
    const deletedReader = new DeletedMessageReader(db);
    const ledger = new DeletionObservationStore({ sqlite: ledgerDb });
    ledger.startRuntimeEpoch();
    const coordinator = new DeletionObservationCoordinator(deletedReader, ledger);
    return {
        deletedReader,
        ledger,
        ledgerDb,
        readObservedDeletions: (cursor: Cursor) => coordinator.readSince(cursor)
    };
}

test("a failed cursor save keeps the sent marks in memory and saves them on the next poll", async () => {
    const db = seedForDeletions();
    try {
        recover(db, 1, 1, 100);
        const store = new FailOnceCursorStore();
        const reader = new MessageReader(db, introspectTable(db, "message"));
        const { readObservedDeletions } = deletionLedgerFor(db);
        const bus = new EventBus<DomainEvents>();
        const news: unknown[] = [];
        const deleted: DeletedMessageRow[] = [];
        bus.on("new-message", message => news.push(message));
        bus.on("message-deleted", message => deleted.push(message as DeletedMessageRow));
        const listener = new IMessageListener(reader, store, bus, silent, { readObservedDeletions });

        await listener.init();
        assert.equal(await listener.poll(), 3, "a failed save does not reject the poll");
        assert.equal(news.length, 2, "the Recently Deleted row is not sent as a message");
        assert.equal(deleted.length, 1);
        assert.equal(listener.cursor.lastRowId, 3, "the sent messages are marked in memory");
        assert.equal(listener.cursor.maxDeleteDate, 100, "the sent deletion is marked in memory");
        assert.deepEqual(store.saved, INITIAL_CURSOR, "the saved cursor is unchanged");
        assert.equal(listener.status().cursorSaveFailed, true, "read-path health reports the failed save");

        assert.equal(await listener.poll(), 0, "the next poll sends nothing again");
        assert.equal(news.length, 2);
        assert.equal(deleted.length, 1);
        assert.equal(store.attempts, 2, "the save is retried on the next poll, even with no changes");
        assert.deepEqual(store.saved, listener.cursor, "the retry saves the position kept in memory");
        assert.equal(listener.status().cursorSaveFailed, false, "read-path health recovers");
    } finally {
        db.close();
    }
});

test("poll emits message-deleted for a Recently-Deleted row, exactly once across polls", async () => {
    const db = seedForDeletions();
    const store = new FakeCursorStore(); // starts at INITIAL_CURSOR (maxDeleteDate 0)
    const { listener, deleted } = deletionListenerFor(db, store);

    await listener.init();
    await listener.poll(); // consumes the message inserts; no deletions yet
    assert.equal(deleted.length, 0);

    recover(db, 1, 1, 100);
    await listener.poll();
    assert.equal(deleted.length, 1, "one deletion detected");
    assert.equal(deleted[0]!.guid, "m1");
    assert.equal(deleted[0]!.chatGuid, "iMessage;-;+15550001111");
    assert.equal(deleted[0]!.deleteDate, 100);
    assert.equal(store.saved.maxDeleteDate, 100, "cursor persisted the deletion mark");

    await listener.poll(); // no new deletion -> no re-emit
    assert.equal(deleted.length, 1);
});

test("the read path delivers a deletion through the shared deletion ledger, after the poll's messages", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-read-path-deletions-"));
    const cursorFile = path.join(dir, "cursor.json");
    // A cursor saved by an earlier run, so the first poll sends what is new (a missing file would skip it).
    fs.writeFileSync(cursorFile, JSON.stringify(INITIAL_CURSOR), { mode: 0o600 });
    const db = seedForDeletions();
    recover(db, 1, 1, 100);
    const listeners: IMessageListener[] = [];
    const originalInit = IMessageListener.prototype.init;
    t.mock.method(IMessageListener.prototype, "init", function (this: IMessageListener) {
        listeners.push(this);
        return originalInit.call(this);
    });
    const { deletedReader, ledger, ledgerDb, readObservedDeletions } = deletionLedgerFor(db);
    const bus = new EventBus<DomainEvents>();
    const delivered: string[] = [];
    bus.on("new-message", message => delivered.push(`new-message:${String(message["guid"])}`));
    bus.on("message-deleted", row => delivered.push(`message-deleted:${row.guid}`));
    const { service } = composeReadPath({
        chatDatabaseUnavailable: false,
        cursorFilePath: cursorFile,
        messagesDirectory: dir,
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: deletedReader,
        readObservedDeletions,
        bus,
        logger: silent
    });
    try {
        await service.start();
        assert.equal(await listeners[0]!.poll(), 3);
        assert.deepEqual(
            delivered,
            ["new-message:m2", "new-message:m3", "message-deleted:m1"],
            "the deletion is sent after the poll's messages, and m1 is not sent as a message"
        );
        assert.deepEqual(ledger.readPage(null, 10).rows.map(row => row.guid), ["m1"], "the ledger saved the deletion");
        assert.equal((await new FileCursorStore(cursorFile).load()).maxDeleteDate, 100, "the deletion mark is saved");
    } finally {
        await service.stop?.();
        db.close();
        ledgerDb.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("poll durably journals the exact full deletion source before realtime fanout", async () => {
    const db = seedForDeletions();
    const exactDeleteDate = 9_007_199_254_740_993n;
    recover(db, 1, 1, exactDeleteDate);
    const store = new FakeCursorStore();
    const bus = new EventBus<DomainEvents>();
    const { ledger, ledgerDb, readObservedDeletions } = deletionLedgerFor(db);
    let durableRowsAtFanout = 0;
    bus.on("message-deleted", () => {
        durableRowsAtFanout = Number(
            ledgerDb.prepare("SELECT COUNT(*) FROM deletion_observations").pluck().get()
        );
    });
    const listener = new IMessageListener(new MessageReader(db, introspectTable(db, "message")), store, bus, silent, {
        readObservedDeletions
    });

    try {
        await listener.init();
        await listener.poll();
        assert.equal(durableRowsAtFanout, 1, "the ledger commit precedes the transient event");
        db.prepare("DELETE FROM chat_recoverable_message_join").run();

        const catchUp = ledger.observeAndReadPage([], null, 10);
        assert.deepEqual(catchUp.rows, [
            {
                guid: "m1",
                chatGuid: "iMessage;-;+15550001111",
                deleteDate: exactDeleteDate,
                sequence: 1n
            }
        ]);
    } finally {
        db.close();
        ledgerDb.close();
    }
});

test("a failed ledger write leaves the deletion cursor unchanged for a later poll retry", async () => {
    const db = seedForDeletions();
    recover(db, 1, 1, 100);
    const store = new FakeCursorStore();
    const { listener, deleted, ledger } = deletionListenerFor(db, store);
    const observe = ledger.observe.bind(ledger);
    let observationAttempts = 0;
    ledger.observe = rows => {
        observationAttempts += 1;
        if (observationAttempts === 1) throw new Error("simulated ledger write failure");
        return observe(rows);
    };

    try {
        await listener.init();
        assert.equal(await listener.poll(), 2, "active message rows still flow when deletion journaling fails");
        assert.equal(store.saved.maxDeleteDate, 0);
        assert.equal(deleted.length, 0);
        assert.equal(listener.status().deletionReadFailed, true, "read-path health reports the failed ledger write");

        assert.equal(await listener.poll(), 1);
        assert.equal(store.saved.maxDeleteDate, 100);
        assert.equal(deleted.length, 1);
        assert.equal(observationAttempts, 2);
        assert.equal(listener.status().deletionReadFailed, false, "read-path health recovers");
    } finally {
        db.close();
    }
});

test("deletion detection is silently disabled when the Recently-Deleted table is absent", async () => {
    const db = seed(); // base fixture: message table only, no join table
    const store = new FakeCursorStore();
    const { listener, deleted, deletedReader } = deletionListenerFor(db, store);
    assert.equal(deletedReader.enabled, false);

    await listener.init();
    const n = await listener.poll(); // the seed message emits as new-message; no deletions, no throw
    assert.equal(deleted.length, 0);
    assert.equal(n, 1, "message event still flows; deletion path is a no-op");
    assert.equal(listener.status().deletionReadFailed, false, "an absent table is not a failed deletion read");
});

test("first-run/upgrade seeding does not replay pre-existing deletions; a new one emits exactly once", async () => {
    const db = seedForDeletions();
    // Two deletions already sitting in Recently Deleted BEFORE this server ever ran.
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 300);

    const file = path.join(os.tmpdir(), `bbd-del-cursor-${process.pid}-${Date.now()}.json`);
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const { deletedReader, readObservedDeletions } = deletionLedgerFor(db);
    // The production seeding wiring: a MISSING cursor file seeds maxDeleteDate to the current max.
    const store = new FileCursorStore(file, { seedMaxDeleteDate: () => deletedReader.currentMaxDeleteDate() });
    const bus = new EventBus<DomainEvents>();
    const news: Array<Record<string, unknown>> = [];
    const deleted: DeletedMessageRow[] = [];
    bus.on("new-message", message => news.push(message as Record<string, unknown>));
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    const listener = new IMessageListener(reader, store, bus, silent, { readObservedDeletions });

    try {
        await listener.init();
        assert.equal(listener.cursor.maxDeleteDate, 300, "seeded to current max, not 0");

        await listener.poll(); // historical deletions (<= 300) must NOT replay
        assert.deepEqual(
            news.map(message => message["guid"]),
            [],
            "a fresh install sends no message history: the missing cursor.json is seeded from chat.db"
        );
        assert.equal(deleted.length, 0, "no replay of pre-existing deletions on first run");

        // A genuinely new deletion after the server started -> exactly one event.
        recover(db, 1, 3, 500);
        await listener.poll();
        assert.equal(deleted.length, 1, "the new deletion emits exactly once");
        assert.equal(deleted[0]!.guid, "m3");
        assert.equal(deleted[0]!.deleteDate, 500);

        // After a restart a new ledger reader sees all three rows again; the saved mark still keeps
        // them from being sent.
        const restarted = new IMessageListener(reader, new FileCursorStore(file), bus, silent, {
            readObservedDeletions: deletionLedgerFor(db).readObservedDeletions
        });
        await restarted.init();
        await restarted.poll();
        assert.equal(deleted.length, 1, "a restart sends no deletion again");
        assert.equal(news.length, 0);
    } finally {
        fs.rmSync(file, { force: true });
    }
});

// ── FileCursorStore.load() resilience: a throwing seed must never crash daemon startup (Finding 1) ──

test("FileCursorStore.load survives a throwing seed callback on a fresh install (degrades to 0)", async () => {
    // The production seed queries chat.db (currentMaxDeleteDate); if that throws (transient
    // SqliteError, schema variant), load() must NOT reject — a rejected load() rejects
    // listener.init() and crashes daemon startup (invariant 5). No file → the catch-branch seed.
    const file = path.join(os.tmpdir(), `bbd-seed-throw-${process.pid}-${Date.now()}.json`); // does not exist
    const store = new FileCursorStore(file, {
        seedMaxDeleteDate: () => {
            throw new Error("boom (simulated SqliteError from the seed)");
        }
    });
    const cursor = await store.load();
    assert.deepEqual(cursor, { ...INITIAL_CURSOR, maxDeleteDate: 0 }, "usable initial cursor; seed degraded to 0");
});

test("FileCursorStore.load survives a throwing seed on a pre-P6 file (valid file NOT misread as corrupt)", async () => {
    const file = path.join(os.tmpdir(), `bbd-seed-throw2-${process.pid}-${Date.now()}.json`);
    // A pre-P6 cursor file: valid JSON with real message marks but NO maxDeleteDate key → triggers the
    // seed at the TOP of load(). A throwing seed must degrade to 0 WITHOUT the throw escaping into the
    // catch branch, which would misread this valid file as corrupt and wipe the real message marks.
    fs.writeFileSync(file, JSON.stringify({ lastRowId: 123, maxDate: 456 }));
    try {
        const store = new FileCursorStore(file, {
            seedMaxDeleteDate: () => {
                throw new Error("boom");
            }
        });
        const cursor = await store.load();
        assert.equal(cursor.lastRowId, 123, "real message marks preserved (file NOT misread as corrupt)");
        assert.equal(cursor.maxDate, 456);
        assert.equal(cursor.maxDeleteDate, 0, "throwing seed degraded to 0");
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FileCursorStore.load with a disabled (missing-delete_date) reader seeds 0 and does not throw", async () => {
    // End-to-end of Finding 1: a schema-variant DB whose recoverable table lacks delete_date makes the
    // reader disabled (supports_message_deleted false); wired as the real seed, load() must succeed
    // with maxDeleteDate 0 — no throw anywhere on the startup path.
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER, PRIMARY KEY (chat_id, message_id))`
    );
    const deletedReader = new DeletedMessageReader(db);
    assert.equal(deletedReader.enabled, false, "table present but no delete_date → disabled");
    const file = path.join(os.tmpdir(), `bbd-missing-col-${process.pid}-${Date.now()}.json`); // no file → catch branch
    const store = new FileCursorStore(file, { seedMaxDeleteDate: () => deletedReader.currentMaxDeleteDate() });
    const cursor = await store.load();
    assert.equal(cursor.maxDeleteDate, 0, "disabled reader seeds 0; load succeeds, no throw");
});

test("deletion detection still runs when the message read throws (independent cursor — Finding 3)", async () => {
    const db = seedForDeletions();
    recover(db, 1, 1, 100); // a genuine deletion sitting in Recently Deleted
    // A message reader that ALWAYS throws (a persistent SQLITE_BUSY/IOERR on the message table). The
    // deletion path has an INDEPENDENT cursor/table, so a broken message read must NOT permanently
    // disable it. Before Finding 3, poll() returned early on the message-read failure and never
    // reached the deletion block.
    const throwingReader = {
        readSince() {
            throw new Error("simulated persistent message-read failure");
        }
    } as unknown as MessageReader;
    const { readObservedDeletions } = deletionLedgerFor(db);
    const store = new FakeCursorStore();
    const bus = new EventBus<DomainEvents>();
    const deleted: DeletedMessageRow[] = [];
    const news: unknown[] = [];
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    bus.on("new-message", m => news.push(m));
    const listener = new IMessageListener(throwingReader, store, bus, silent, { readObservedDeletions });

    await listener.init();
    const n = await listener.poll();

    assert.equal(news.length, 0, "message read failed → no message events");
    assert.equal(deleted.length, 1, "deletion still detected despite the message-read failure");
    assert.equal(deleted[0]!.guid, "m1");
    assert.equal(store.saved.maxDeleteDate, 100, "deletion mark persisted even though message marks are unchanged");
    assert.equal(store.saved.lastRowId, 0, "message marks stay at previous (message read failed)");
    assert.equal(n, 1, "one deletion counted");
});

test("message events still flow when the deletion read throws (independent cursor — no propagate out of poll)", async () => {
    // The symmetric partner of the message-read-throws case above: here the DELETION ledger read is the
    // one that faults (a transient chat.db busy on the recoverable-join table). poll() must NOT reject, the
    // message events must still emit, the deletion mark must stay unchanged (maxDeleteDate 0), and the
    // message marks must still advance and persist (invariant 5 / audit F19: no propagate out of poll).
    const db = seed(); // one message (g1, ROWID 1); no deletion needed — the ledger read throws before any read
    let deletionReads = 0;
    const readObservedDeletions = (): never => {
        deletionReads += 1;
        throw new Error("simulated persistent deletion-read failure");
    };
    const store = new FakeCursorStore();
    const bus = new EventBus<DomainEvents>();
    const deleted: DeletedMessageRow[] = [];
    const news: unknown[] = [];
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    bus.on("new-message", m => news.push(m));
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const listener = new IMessageListener(reader, store, bus, silent, { readObservedDeletions });

    await listener.init();
    const n = await listener.poll(); // deletion read throws; message read succeeds

    assert.equal(deletionReads, 1, "the deletion read ran once and threw");
    assert.equal(listener.status().deletionReadFailed, true, "read-path health reports the failed deletion read");
    assert.equal(news.length, 1, "message events still flow despite the deletion-read failure");
    assert.equal(deleted.length, 0, "no deletion events — the deletion read faulted");
    assert.equal(store.saved.maxDeleteDate, 0, "deletion mark unchanged (cursor left at previous)");
    assert.equal(store.saved.lastRowId, 1, "message marks advanced and persisted");
    assert.equal(n, 1, "one message counted; the faulted deletion contributes nothing");
});

test("iMessage poll logs safe failure metadata and aggregate success counts only", async () => {
    const privateCanary = "PRIVATE_IMESSAGE_POLL_0bd7";
    const privatePath = "/Users/private-person/Library/Messages/chat.db";
    const privateMessage = `meet me at home ${privateCanary}`;
    const { logger, calls } = recordingLogger();
    const messageError = new Error(`${privateMessage} ${privatePath}`) as Error & { code: string };
    messageError.code = "EIO";
    const deletionError = new Error(`Bearer ${privateCanary}`) as Error & { code: string };
    deletionError.code = "EACCES";
    const throwingReader = {
        readSince() {
            throw messageError;
        }
    } as unknown as MessageReader;
    const throwingDeletionRead = (): never => {
        throw deletionError;
    };
    const failed = new IMessageListener(throwingReader, new FakeCursorStore(), new EventBus<DomainEvents>(), logger, {
        readObservedDeletions: throwingDeletionRead
    });

    await failed.init();
    assert.equal(await failed.poll(), 0);
    assert.deepEqual(calls, [
        {
            level: "error",
            args: ["imessage poll message read failed; message cursor unchanged; code=EIO"]
        },
        {
            level: "error",
            args: ["imessage poll deletion read failed; deletion cursor unchanged; code=EACCES"]
        }
    ]);

    const db = seed();
    try {
        const success = new IMessageListener(
            new MessageReader(db, introspectTable(db, "message")),
            new FakeCursorStore(),
            new EventBus<DomainEvents>(),
            logger
        );
        await success.init();
        assert.equal(await success.poll(), 1);
    } finally {
        db.close();
    }

    assert.deepEqual(calls.at(-1), {
        level: "debug",
        args: ["imessage poll completed; changes_emitted=1 pending_suppressed=0 deletions_emitted=0"]
    });
    const rendered = JSON.stringify(calls);
    for (const canary of [privateCanary, privatePath, privateMessage, "Bearer"]) {
        assert.ok(!rendered.includes(canary), `logger must omit private canary: ${canary}`);
    }
    assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
});

// ── Robustness (E1): one poison row must not stall the feed ─────────────────────────────────────

/** A bus whose delivery of one message row always fails, standing in for a fault in the listener's per-row work. */
class FaultingBus extends EventBus<DomainEvents> {
    readonly #poisonRowId: number;

    constructor(poisonRowId: number) {
        super();
        this.#poisonRowId = poisonRowId;
    }

    override emit<K extends keyof DomainEvents>(event: K, payload: DomainEvents[K]): void {
        if (
            (event === "new-message" || event === "updated-message") &&
            (payload as Record<string, unknown>)["ROWID"] === this.#poisonRowId
        ) {
            throw Object.assign(new Error(`PRIVATE_ROW_CANARY ${JSON.stringify(payload)}`), { code: "EIO" });
        }
        super.emit(event, payload);
    }
}

test("a message row whose processing faults twice is skipped with only its ROWID logged, and the feed moves on", async () => {
    const db = seedThreeMessages(); // ROWIDs 1-3; row 2 is the poison row
    const store = new FakeCursorStore();
    const { logger, calls } = recordingLogger();
    const bus = new FaultingBus(2);
    const news: unknown[] = [];
    bus.on("new-message", message => news.push(message));
    const guids = () => news.map(message => (message as Record<string, unknown>)["guid"]);
    const listener = new IMessageListener(new MessageReader(db, introspectTable(db, "message")), store, bus, logger);
    try {
        await listener.init();
        // First fault: the poll fails and the cursor stays put, so the next poll reads the same rows.
        await assert.rejects(listener.poll(), /PRIVATE_ROW_CANARY/);
        assert.equal(listener.status().pollFailed, true);
        assert.equal(store.saved.lastRowId, 0, "the cursor did not move past the faulting row");
        assert.deepEqual(guids(), ["g1"], "the rows before the fault were sent");

        // Second fault for the same ROWID: the row is skipped and the cursor moves past it.
        assert.equal(await listener.poll(), 3);
        assert.equal(listener.status().pollFailed, false);
        assert.equal(store.saved.lastRowId, 3, "the cursor advanced past the skipped row");
        assert.deepEqual(
            guids(),
            ["g1", "g1", "g3"],
            "g1 once more (the accepted duplicate after a failed poll), g2 skipped, g3 delivered"
        );
        assert.equal(await listener.poll(), 0, "the skipped row is not read again");

        assert.deepEqual(
            calls.filter(call => call.level !== "debug").map(call => `${call.level}:${String(call.args[0])}`),
            [
                "error:imessage poll message processing failed; message cursor unchanged; retrying next poll; " +
                    "ROWID=2; code=EIO",
                "warn:imessage poll skipped a message row after repeated processing faults; ROWID=2; code=EIO"
            ]
        );
        const rendered = JSON.stringify(calls);
        assert.ok(!rendered.includes("PRIVATE_ROW_CANARY") && !rendered.includes("g2"), "the row itself is never logged");
        assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));

        db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g4", 4000);
        assert.equal(await listener.poll(), 1);
        assert.deepEqual(guids().at(-1), "g4", "later messages flow normally");
    } finally {
        db.close();
    }
});

// A group message sent with an effect (Slam, Loud…) can be read before Messages finishes its parts
// data (attributedBody, message_summary_info, part_count). Finishing it moves no date the cursor
// tracks, so the phone kept the unfinished copy, with no Reply, tapbacks or Edit, until a full sync
// (Nov 5).
// MessageReader now re-reads messages you sent in the last two minutes and returns a fresh copy
// once when their parts data changes.
const EFFECT_STYLE = "com.apple.MobileSMS.expressivesend.impact";
const NOW_MS = 1_793_900_000_000;

function partsDb(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, " +
            "date_edited INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, text TEXT, attributedBody BLOB, " +
            "message_summary_info BLOB, part_count INTEGER, expressive_send_style_id TEXT, " +
            "schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0)"
    );
    return db;
}

function insertWithUnsettledParts(db: Database.Database, guid: string, dateMs: number, fromMe = 1): void {
    db.prepare(
        "INSERT INTO message(guid, date, is_from_me, attributedBody, expressive_send_style_id) VALUES (?, ?, ?, NULL, ?)"
    ).run(guid, unixMsToAppleNanos(dateMs), fromMe, EFFECT_STYLE);
}

function settleParts(db: Database.Database, guid: string): void {
    db.prepare("UPDATE message SET attributedBody = ?, message_summary_info = ? WHERE guid = ?").run(
        Buffer.from(`settled-parts-${guid}`),
        Buffer.from("settled-summary"),
        guid
    );
}

function partsListener(db: Database.Database, clock: { ms: number }) {
    const reader = new MessageReader(db, introspectTable(db, "message"), { now: () => clock.ms });
    const bus = new EventBus<DomainEvents>();
    const news: Record<string, unknown>[] = [];
    const updates: Record<string, unknown>[] = [];
    bus.on("new-message", m => news.push(m as Record<string, unknown>));
    bus.on("updated-message", m => updates.push(m as Record<string, unknown>));
    return { listener: new IMessageListener(reader, new FakeCursorStore(), bus, silent), news, updates };
}

test("a sent message whose parts data settles after the first read is sent again exactly once", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    insertWithUnsettledParts(db, "g-effect", NOW_MS);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 1, "the first read is sent, with its parts data still missing");
    assert.equal(news[0]!.attributedBody, null);

    clock.ms += 5_000;
    settleParts(db, "g-effect");
    await listener.poll();
    assert.equal(updates.length, 1, "the finished copy is sent once");
    assert.equal(updates[0]!.guid, "g-effect");
    assert.ok(Buffer.isBuffer(updates[0]!.attributedBody), "the update carries the settled parts data");

    clock.ms += 5_000;
    await listener.poll();
    await listener.poll();
    assert.equal(updates.length, 1, "nothing changed again, so nothing is sent again");
});

test("a sent message whose part_count is corrected later, with nothing else changed, is sent again once", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    // The parts data is already there, but part_count does not match it yet: an incomplete topology.
    db.prepare(
        "INSERT INTO message(guid, date, is_from_me, attributedBody, part_count, expressive_send_style_id) " +
            "VALUES (?, ?, 1, ?, 0, ?)"
    ).run("g-count", unixMsToAppleNanos(NOW_MS), Buffer.from("parts"), EFFECT_STYLE);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 1);
    assert.equal(news[0]!.part_count, 0);

    clock.ms += 5_000;
    db.prepare("UPDATE message SET part_count = 1 WHERE guid = ?").run("g-count");
    await listener.poll();
    await listener.poll();
    assert.equal(updates.length, 1, "the corrected copy is sent once");
    assert.equal(updates[0]!.part_count, 1);
});

test("a Send-Later message is watched from when it goes, not from when it was scheduled", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    // As observed live: a pending Send-Later row carries its future send date (schedule_state 2).
    const sendAtMs = NOW_MS + 60 * 60 * 1000;
    db.prepare(
        "INSERT INTO message(guid, date, is_from_me, attributedBody, expressive_send_style_id, schedule_type, " +
            "schedule_state) VALUES (?, ?, 1, NULL, ?, 2, 2)"
    ).run("g-later", unixMsToAppleNanos(sendAtMs), EFFECT_STYLE);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    assert.equal(news.length + updates.length, 0, "a pending Send-Later message is not sent to the app");

    // An hour later it goes: only schedule_state moves (2 → 3), as observed live.
    clock.ms = sendAtMs;
    db.prepare("UPDATE message SET schedule_state = ? WHERE guid = ?").run(SCHEDULE_STATE.SENT, "g-later");
    await listener.poll();
    assert.equal(updates.length, 1, "the send itself is one update");

    clock.ms += 5_000;
    settleParts(db, "g-later");
    await listener.poll();
    assert.equal(updates.length, 2, "then its settled parts, once");
    assert.ok(Buffer.isBuffer(updates[1]!.attributedBody));
});

test("a received message is not watched for settling parts", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    insertWithUnsettledParts(db, "g-incoming", NOW_MS, 0);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    settleParts(db, "g-incoming");
    await listener.poll();
    assert.equal(news.length, 1);
    assert.equal(updates.length, 0);
});

test("parts that settle after two minutes are left to the next full sync", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    insertWithUnsettledParts(db, "g-late", NOW_MS);
    const { listener, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    clock.ms += 2 * 60 * 1000 + 1;
    settleParts(db, "g-late");
    await listener.poll();
    assert.equal(updates.length, 0);
});

test("a message already older than two minutes when first read never joins the watch", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    insertWithUnsettledParts(db, "g-old", NOW_MS - 3 * 60 * 1000);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    settleParts(db, "g-old");
    await listener.poll();
    assert.equal(news.length, 1);
    assert.equal(updates.length, 0);
});

test("a parts change that also moves a tracked date is sent once, not twice", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    insertWithUnsettledParts(db, "g-edit", NOW_MS);
    const { listener, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    settleParts(db, "g-edit");
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = ?").run(unixMsToAppleNanos(NOW_MS + 1_000), "g-edit");
    await listener.poll();
    await listener.poll();
    assert.equal(updates.length, 1);
});

test("the parts watch keeps at most 64 sent messages, newest first", async () => {
    const db = partsDb();
    const clock = { ms: NOW_MS };
    for (let i = 1; i <= 65; i++) insertWithUnsettledParts(db, `g-${i}`, NOW_MS);
    const { listener, news, updates } = partsListener(db, clock);

    await listener.init();
    await listener.poll();
    assert.equal(news.length, 65);
    settleParts(db, "g-1");
    settleParts(db, "g-65");
    await listener.poll();
    assert.deepEqual(
        updates.map(row => row.guid),
        ["g-65"],
        "the oldest of 65 fell out of the watch; the newest is sent again"
    );
});
