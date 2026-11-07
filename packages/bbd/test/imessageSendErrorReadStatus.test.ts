import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { decodeFcmPushEnvelopeIdentityV3, FCM_PUSH_ENCRYPTION_TYPE_V3 } from "@bluebubbles/protocol";
import { introspectTable } from "../src/data/imessage/schema";
import { MAX_SEND_OUTCOME_WATCH_ROWS, MessageReader, SEND_OUTCOME_WATCH_MS } from "../src/data/imessage/MessageReader";
import { IMessageListener, type CursorStore } from "../src/data/imessage/IMessageListener";
import { INITIAL_CURSOR, type Cursor } from "../src/data/imessage/cursor";
import { SCHEDULE_STATE_PENDING, SCHEDULE_TYPE, unixMsToAppleNanos } from "../src/data/imessage/appleConstants";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";
import type { DomainEvents } from "../src/events";
import { serializeMessage } from "../src/serialize/messageSerializer";
import { wireMessageFanout } from "../src/serialize/messageFanout";
import { composeNotifications } from "../src/notifications/composeNotifications";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { NotificationsConfigSchema } from "../src/config/configSchema";
import type { ConfigService } from "../src/config/ConfigService";
import type { FcmFetch } from "../src/notifications/FcmProvider";

const silent = createConsoleLogger("test", { level: "fatal" });
const NOW = Date.UTC(2026, 9, 28, 12, 0, 0);
const MINUTE = 60_000;
const CHAT_ONE = "iMessage;-;+15550001111";
const SCHEDULE_STATE_PENDING_VALUE = SCHEDULE_STATE_PENDING[0]!;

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
            associated_message_type INTEGER DEFAULT 0, schedule_type INTEGER DEFAULT 0,
            schedule_state INTEGER DEFAULT 0
        );
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER, PRIMARY KEY(chat_id, message_id));
        INSERT INTO chat(guid) VALUES ('${CHAT_ONE}'), ('iMessage;-;+15550002222');
    `);
    return db;
}

function insert(
    db: Database.Database,
    values: {
        guid: string;
        chat?: number;
        fromMe?: boolean;
        minutesAgo?: number;
        itemType?: number;
        associatedType?: number;
        scheduled?: boolean;
    }
): number {
    const date = unixMsToAppleNanos(NOW - (values.minutesAgo ?? 1) * MINUTE);
    const rowId = Number(
        db
            .prepare(
                "INSERT INTO message(guid, text, date, is_from_me, is_sent, item_type, associated_message_type, " +
                    "schedule_type, schedule_state) VALUES (?, 'hi', ?, ?, ?, ?, ?, ?, ?)"
            )
            .run(
                values.guid,
                date,
                values.fromMe ? 1 : 0,
                values.fromMe ? 1 : 0,
                values.itemType ?? 0,
                values.associatedType ?? 0,
                values.scheduled ? SCHEDULE_TYPE.SCHEDULED : 0,
                values.scheduled ? SCHEDULE_STATE_PENDING_VALUE : 0
            ).lastInsertRowid
    );
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?, ?)").run(values.chat ?? 1, rowId);
    return rowId;
}

/** Mark an incoming message read `secondsAfterNow` after NOW (whole seconds keep Apple ns distinct). */
function markRead(db: Database.Database, guid: string, secondsAfterNow: number): void {
    db.prepare("UPDATE message SET is_read = 1, date_read = ? WHERE guid = ?").run(
        unixMsToAppleNanos(NOW + secondsAfterNow * 1_000),
        guid
    );
}

function listenerFor(db: Database.Database, store: CursorStore = new MemoryCursorStore()) {
    const clock = { now: NOW };
    const reader = new MessageReader(db, introspectTable(db, "message"), { now: () => clock.now });
    const bus = new EventBus<DomainEvents>();
    const news: Record<string, unknown>[] = [];
    const updates: Record<string, unknown>[] = [];
    const reads: DomainEvents["chat-read-status-changed"][] = [];
    bus.on("new-message", row => news.push(row));
    bus.on("updated-message", row => updates.push(row));
    bus.on("chat-read-status-changed", payload => reads.push(payload));
    return { listener: new IMessageListener(reader, store, bus, silent), clock, news, updates, reads, store };
}

const guidsOf = (rows: readonly Record<string, unknown>[]): unknown[] => rows.map(row => row["guid"]);

test("the serializer emits a non-zero error only on our own message", () => {
    assert.equal(serializeMessage({ guid: "g", is_from_me: 1, error: 22 }).error, 22);
    assert.equal("error" in serializeMessage({ guid: "g", is_from_me: 0, error: 22 }), false, "incoming");
    assert.equal("error" in serializeMessage({ guid: "g", error: 22 }), false, "unknown direction");
    assert.equal("error" in serializeMessage({ guid: "g", is_from_me: 1, error: 0 }), false);
    assert.equal("error" in serializeMessage({ guid: "g", is_from_me: 1 }), false);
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
    assert.deepEqual(guidsOf(updates), ["out-1"]);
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
    assert.deepEqual(guidsOf(second.updates), ["out-1"]);
});

test("delivered, incoming, old, non-message and pending Send-Later rows are not watched", async () => {
    const db = chatDb();
    const { listener, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "delivered", fromMe: true });
    insert(db, { guid: "incoming" });
    insert(db, { guid: "old", fromMe: true, minutesAgo: SEND_OUTCOME_WATCH_MS / MINUTE + 1 });
    insert(db, { guid: "group-event", fromMe: true, itemType: 1 });
    insert(db, { guid: "send-later", fromMe: true, minutesAgo: -60, scheduled: true });
    insert(db, { guid: "control", fromMe: true });
    db.prepare("UPDATE message SET is_delivered = 1 WHERE guid = 'delivered'").run();
    await listener.poll();

    db.prepare("UPDATE message SET error = 22").run();
    await listener.poll();
    assert.deepEqual(guidsOf(updates), ["control"], "only the ordinary undelivered send is watched");
});

test("a send ages out of the watch after 30 minutes", async () => {
    const db = chatDb();
    const { listener, clock, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "fails-in-time", fromMe: true, minutesAgo: 1 });
    insert(db, { guid: "fails-too-late", fromMe: true, minutesAgo: 1 });
    await listener.poll();

    clock.now = NOW + 28 * MINUTE; // 29 minutes after both were sent
    await listener.poll();
    db.prepare("UPDATE message SET error = 22 WHERE guid = 'fails-in-time'").run();
    await listener.poll();
    assert.deepEqual(guidsOf(updates), ["fails-in-time"]);

    clock.now = NOW + 30 * MINUTE; // 31 minutes: aged out
    await listener.poll();
    db.prepare("UPDATE message SET error = 22 WHERE guid = 'fails-too-late'").run();
    await listener.poll();
    assert.deepEqual(guidsOf(updates), ["fails-in-time"]);
});

test("the watch keeps at most 512 sends and drops the oldest ROWIDs first", async () => {
    const db = chatDb();
    const { listener, updates } = listenerFor(db);
    await listener.init();
    const total = MAX_SEND_OUTCOME_WATCH_ROWS + 2;
    db.transaction(() => {
        for (let index = 0; index < total; index++) insert(db, { guid: `out-${index}`, fromMe: true });
    })();
    await listener.poll();

    db.prepare("UPDATE message SET error = 22").run();
    await listener.poll();
    assert.equal(updates.length, MAX_SEND_OUTCOME_WATCH_ROWS);
    assert.deepEqual(guidsOf(updates).slice(0, 2), ["out-2", "out-3"], "out-0 and out-1 were dropped");
    assert.equal(guidsOf(updates).at(-1), `out-${total - 1}`);
});

test("a failed read keeps the watch unseeded, so the next read re-seeds it", async () => {
    const db = chatDb();
    const store = new MemoryCursorStore();
    const first = listenerFor(db, store);
    await first.listener.init();
    insert(db, { guid: "out-1", fromMe: true });
    await first.listener.poll();

    // The restarted reader's first read seeds out-1, then its by-ROWID read fails (chat.db busy).
    const prepare = db.prepare.bind(db);
    let failNext = true;
    db.prepare = ((source: string) => {
        if (failNext && source.includes("WHERE message.ROWID IN")) {
            failNext = false;
            throw new Error("SQLITE_BUSY");
        }
        return prepare(source);
    }) as typeof db.prepare;

    const second = listenerFor(db, store);
    await second.listener.init();
    await second.listener.poll();
    assert.equal(failNext, false, "the planted failure happened");
    await second.listener.poll(); // succeeds and seeds out-1
    db.prepare("UPDATE message SET error = 4 WHERE guid = 'out-1'").run();
    await second.listener.poll();
    assert.deepEqual(guidsOf(second.updates), ["out-1"]);
});

test("a message read on another device emits chat-read-status-changed with its read-through point", async () => {
    const db = chatDb();
    const { listener, reads, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "in-1", chat: 1, minutesAgo: 3 });
    insert(db, { guid: "in-2", chat: 1, minutesAgo: 2 });
    insert(db, { guid: "other", chat: 2 });
    await listener.poll();
    assert.deepEqual(reads, []);

    markRead(db, "in-1", 1);
    markRead(db, "in-2", 2);
    await listener.poll();
    assert.equal(updates.length, 2);
    assert.deepEqual(reads, [{ chatGuid: CHAT_ONE, read: true, readThroughGuid: "in-2", dateRead: NOW + 2_000 }]);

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

    markRead(db, "in-1", 1);
    await listener.poll();
    assert.equal(reads.length, 0);

    markRead(db, "in-2", 2);
    await listener.poll();
    assert.deepEqual(
        reads.map(read => read.readThroughGuid),
        ["in-2"]
    );
});

test("read receipts on our own sends and changes to already-read messages are not read events", async () => {
    const db = chatDb();
    const { listener, reads, updates } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "mine", chat: 1, fromMe: true });
    insert(db, { guid: "seen", chat: 2, minutesAgo: 5 });
    await listener.poll();
    markRead(db, "seen", 1);
    await listener.poll();
    assert.equal(reads.length, 1, "control: the first read is an event");

    // The recipient reads OUR message: its date_read advances, but nothing on this side was read.
    markRead(db, "mine", 5);
    // An edit to the already-read message re-sends it, with date_read no newer than the mark.
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = 'seen'").run(unixMsToAppleNanos(NOW + 10_000));
    await listener.poll();
    assert.equal(updates.length, 3, "both changes still go out as updated-message");
    assert.equal(reads.length, 1);
});

test("an unread tapback or group event does not hold back the read event", async () => {
    const db = chatDb();
    const { listener, reads } = listenerFor(db);
    await listener.init();
    insert(db, { guid: "in-1", chat: 1, minutesAgo: 3 });
    insert(db, { guid: "tapback", chat: 1, minutesAgo: 2, associatedType: 2000 });
    insert(db, { guid: "renamed", chat: 1, minutesAgo: 1, itemType: 2 });
    await listener.poll();
    markRead(db, "in-1", 1);
    await listener.poll();
    assert.deepEqual(
        reads.map(read => read.readThroughGuid),
        ["in-1"]
    );
});

test("the fanout delivers chat-read-status-changed to the socket, webhooks and push", async () => {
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
    const payload = { chatGuid: CHAT_ONE, read: true as const, readThroughGuid: "in-2", dateRead: NOW };
    bus.emit("chat-read-status-changed", payload);
    await bus.drain({ timeoutMs: 1_000 });
    const expected: [string, unknown][] = [["chat-read-status-changed", payload]];
    assert.deepEqual(emitted, expected);
    assert.deepEqual(webhooks, expected);
    // The push carries the read-through point, so an app clears only up to that message.
    assert.deepEqual(pushes, expected);
});

test("a failing read push or webhook does not stop the other sink", async () => {
    const errors: string[] = [];
    const logger = { ...silent, error: (line: string) => void errors.push(line) };
    for (const failing of ["webhook", "push"] as const) {
        errors.length = 0;
        const bus = new EventBus<DomainEvents>();
        const delivered: string[] = [];
        wireMessageFanout(bus, {
            emit: () => delivered.push("socket"),
            webhook: async () => {
                if (failing === "webhook") throw new Error("planted webhook failure");
                delivered.push("webhook");
            },
            notify: async () => {
                if (failing === "push") throw new Error("planted push failure");
                delivered.push("push");
            },
            logger
        });
        bus.emit("chat-read-status-changed", {
            chatGuid: CHAT_ONE,
            read: true,
            readThroughGuid: "in-2",
            dateRead: NOW
        });
        await bus.drain({ timeoutMs: 1_000 });
        assert.deepEqual(
            delivered,
            failing === "webhook" ? ["socket", "push"] : ["socket", "webhook"],
            `${failing} failure`
        );
        assert.equal(errors.length, 1, `${failing} failure is logged once`);
        assert.match(
            errors[0]!,
            failing === "webhook"
                ? /^webhook fanout \(chat-read-status-changed\) failed;/
                : /^push fanout \(chat-read-status-changed\) failed;/
        );
    }
});

test("a V3 read push is normal priority, lives 2 minutes and names no message", async () => {
    const installationId = "10000000-0000-4000-8000-000000000001";
    const occurrenceId = "20000000-0000-4000-8000-000000000002";
    const deviceId = "30000000-0000-4000-8000-000000000003";
    const principalId = "70000000-0000-4000-8000-000000000007";
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({
        fcm: {
            enabled: true,
            serviceAccount: {
                project_id: "proj-1",
                client_email: "svc@proj-1.iam.gserviceaccount.com",
                private_key: "PEM"
            }
        }
    });
    await store.setConfig({ notifications: notificationsConfig });
    await store.upsertDevice({
        id: deviceId,
        name: "Phone",
        provider: "fcm",
        token: "v3-token",
        createdAt: 0,
        pushEncryptionKey: Buffer.alloc(32, 0x44).toString("base64url"),
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3
    });
    const bodies: string[] = [];
    const fetch: FcmFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            const token = { access_token: "access", expires_in: 3600 };
            return { ok: true, status: 200, text: async () => JSON.stringify(token), json: async () => token };
        }
        bodies.push(init.body);
        return { ok: true, status: 200, text: async () => "{}", json: async () => ({}) };
    };
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: fetch,
        fcmSign: () => "SIG",
        readServerInstallationId: () => installationId,
        now: () => NOW,
        randomUuid: () => occurrenceId,
        readPushDeviceAuthority: () => ({
            managedDeviceIds: new Set([deviceId]),
            authorizedDeviceIds: new Set([deviceId]),
            authorizedPrincipalIdsByDeviceId: new Map([[deviceId, principalId]])
        })
    });
    await notifications.pushMessage("chat-read-status-changed", {
        chatGuid: CHAT_ONE,
        read: true,
        readThroughGuid: "in-2",
        dateRead: NOW
    });
    assert.equal(bodies.length, 1);
    const message = JSON.parse(bodies[0]!).message as {
        android: { priority: string };
        data: Record<string, string>;
    };
    assert.equal(message.android.priority, "normal");
    assert.equal(message.data.type, "chat-read-status-changed");
    const frame = Buffer.from(message.data.data!, "base64");
    const identity = decodeFcmPushEnvelopeIdentityV3(frame.subarray(3, 3 + frame.readUInt16BE(1)));
    assert.equal(identity.expiresAt - identity.issuedAt, 2 * MINUTE);
    assert.equal(identity.messageId, undefined);
    await notifications.beginStop();
});

test("a pending Send-Later row that gets an error is not returned as a send failure", () => {
    const db = chatDb();
    const reader = new MessageReader(db, introspectTable(db, "message"), { now: () => NOW });
    insert(db, { guid: "send-later", fromMe: true, minutesAgo: -60, scheduled: true });
    const first = reader.readSince(INITIAL_CURSOR);
    db.prepare("UPDATE message SET error = 22").run();
    // The listener would also suppress a pending row; the reader must not offer it in the first place.
    assert.deepEqual(guidsOf(reader.readSince(first.cursor).rows), []);
});
