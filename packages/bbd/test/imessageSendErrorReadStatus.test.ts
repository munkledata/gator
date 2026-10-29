import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader, SEND_OUTCOME_WATCH_MS } from "../src/data/imessage/MessageReader";
import { IMessageListener, type CursorStore } from "../src/data/imessage/IMessageListener";
import { INITIAL_CURSOR, type Cursor } from "../src/data/imessage/cursor";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";
import type { DomainEvents } from "../src/events";
import { serializeMessage } from "../src/serialize/messageSerializer";
import { wireMessageFanout } from "../src/serialize/messageFanout";

const silent = createConsoleLogger("test", { level: "fatal" });
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);

class MemoryCursorStore implements CursorStore {
    saved: Cursor = INITIAL_CURSOR;
    async load(): Promise<Cursor> {
        return this.saved;
    }
    async save(cursor: Cursor): Promise<void> {
        this.saved = cursor;
    }
}

function chatDb(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            date_read INTEGER DEFAULT 0, date_delivered INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0,
            is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0,
            is_delivered INTEGER DEFAULT 0, error INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
            associated_message_type INTEGER DEFAULT 0
        );
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER, PRIMARY KEY(chat_id, message_id));
        INSERT INTO chat(guid) VALUES ('iMessage;-;+15550001111'), ('iMessage;-;+15550002222');
    `);
    return db;
}

function insert(
    db: Database.Database,
    values: { guid: string; chat?: number; fromMe?: boolean; minutesAgo?: number; read?: boolean }
): number {
    const date = unixMsToAppleNanos(NOW - (values.minutesAgo ?? 1) * 60_000);
    const rowId = Number(
        db
            .prepare(
                "INSERT INTO message(guid, text, date, is_from_me, is_sent, is_read, date_read) VALUES (?, 'hi', ?, ?, ?, ?, ?)"
            )
            .run(
                values.guid,
                date,
                values.fromMe ? 1 : 0,
                values.fromMe ? 1 : 0,
                values.read ? 1 : 0,
                values.read ? date : 0
            ).lastInsertRowid
    );
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?, ?)").run(values.chat ?? 1, rowId);
    return rowId;
}

function listenerFor(db: Database.Database, store: CursorStore = new MemoryCursorStore()) {
    const reader = new MessageReader(db, introspectTable(db, "message"), { now: () => NOW });
    const bus = new EventBus<DomainEvents>();
    const news: Record<string, unknown>[] = [];
    const updates: Record<string, unknown>[] = [];
    const reads: DomainEvents["chat-read-status-changed"][] = [];
    bus.on("new-message", row => news.push(row));
    bus.on("updated-message", row => updates.push(row));
    bus.on("chat-read-status-changed", payload => reads.push(payload));
    return { listener: new IMessageListener(reader, store, bus, silent), news, updates, reads, store };
}

test("the serializer emits a non-zero chat.db error and omits zero or absent", () => {
    assert.equal(serializeMessage({ guid: "g", error: 22 }).error, 22);
    assert.equal("error" in serializeMessage({ guid: "g", error: 0 }), false);
    assert.equal("error" in serializeMessage({ guid: "g" }), false);
});

test("a sent iMessage that later fails emits one updated-message carrying the error", async () => {
    const db = chatDb();
    const { listener, news, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "out-1", fromMe: true });
    await listener.poll();
    assert.equal(news.length, 1);

    // Apple sets only `error`; no date the cursor tracks moves.
    db.prepare("UPDATE message SET error = 22 WHERE guid = 'out-1'").run();
    await listener.poll();
    assert.equal(updates.length, 1);
    assert.equal(updates[0]!["guid"], "out-1");
    assert.equal(serializeMessage(updates[0]!).error, 22);

    await listener.poll();
    assert.equal(updates.length, 1, "the failure is sent once");
});

test("after a restart the watch is re-seeded, so a failure just after it is still sent", async () => {
    const db = chatDb();
    const store = new MemoryCursorStore();
    const first = listenerFor(db, store);
    await first.listener.init();
    insert(db, { guid: "out-1", fromMe: true });
    await first.listener.poll();

    const second = listenerFor(db, store);
    await second.listener.init();
    await second.listener.poll();
    db.prepare("UPDATE message SET error = 4 WHERE guid = 'out-1'").run();
    await second.listener.poll();
    assert.deepEqual(
        second.updates.map(row => row["guid"]),
        ["out-1"]
    );
});

test("delivered, incoming, and old messages are not watched for a send failure", async () => {
    const db = chatDb();
    const { listener, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "delivered", fromMe: true });
    insert(db, { guid: "incoming" });
    insert(db, { guid: "old", fromMe: true, minutesAgo: SEND_OUTCOME_WATCH_MS / 60_000 + 1 });
    db.prepare("UPDATE message SET is_delivered = 1 WHERE guid = 'delivered'").run();
    await listener.poll();

    db.prepare("UPDATE message SET error = 22").run();
    await listener.poll();
    assert.deepEqual(updates, []);
});

test("a message read on another device emits chat-read-status-changed for its chat", async () => {
    const db = chatDb();
    const { listener, reads, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "in-1", chat: 1 });
    insert(db, { guid: "in-2", chat: 2 });
    await listener.poll();
    assert.deepEqual(reads, []);

    const readAt = unixMsToAppleNanos(NOW);
    db.prepare("UPDATE message SET is_read = 1, date_read = ? WHERE guid = 'in-1'").run(readAt);
    await listener.poll();
    assert.equal(updates.length, 1);
    assert.deepEqual(reads, [{ chatGuid: "iMessage;-;+15550001111", read: true }]);

    await listener.poll();
    assert.equal(reads.length, 1, "sent once");
});

test("no read event while the chat still has a newer unread incoming message", async () => {
    const db = chatDb();
    const { listener, reads } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "in-1", chat: 1, minutesAgo: 2 });
    insert(db, { guid: "in-2", chat: 1, minutesAgo: 1 });
    await listener.poll();

    db.prepare("UPDATE message SET is_read = 1, date_read = ? WHERE guid = 'in-1'").run(unixMsToAppleNanos(NOW));
    await listener.poll();
    assert.deepEqual(reads, []);

    db.prepare("UPDATE message SET is_read = 1, date_read = ? WHERE guid = 'in-2'").run(
        unixMsToAppleNanos(NOW + 1_000)
    );
    await listener.poll();
    assert.deepEqual(reads, [{ chatGuid: "iMessage;-;+15550001111", read: true }]);
});

test("the fanout delivers chat-read-status-changed to the socket, webhook and push sinks", async () => {
    const bus = new EventBus<DomainEvents>();
    const emitted: [string, unknown][] = [];
    const webhooks: [string, unknown][] = [];
    const pushes: [string, unknown][] = [];
    wireMessageFanout(bus, {
        emit: (type, dto) => emitted.push([type, dto]),
        webhook: (type, dto) => {
            webhooks.push([type, dto]);
        },
        notify: (type, dto) => {
            pushes.push([type, dto]);
        }
    });
    bus.emit("chat-read-status-changed", { chatGuid: "iMessage;-;+15550001111", read: true });
    await bus.drain({ timeoutMs: 1_000 });
    const expected: [string, unknown][] = [
        ["chat-read-status-changed", { chatGuid: "iMessage;-;+15550001111", read: true }]
    ];
    assert.deepEqual(emitted, expected);
    assert.deepEqual(webhooks, expected);
    assert.deepEqual(pushes, expected);
});
