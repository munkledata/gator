import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { INITIAL_CURSOR } from "../src/data/imessage/cursor";
import { serializeChat } from "../src/serialize/chatSerializer";
import { serializeMessage } from "../src/serialize/messageSerializer";
import { DEFAULT_CONFIG } from "../src/config/configSchema";
import { executeOperation } from "../src/api/execute";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { createConsoleLogger } from "../src/core/logger";

/** A chat.db with Apple's screening columns: one filtered chat with a spam message, one ordinary. */
function seed(withScreeningColumns = true): Database.Database {
    const db = new Database(":memory:");
    const chatFiltered = withScreeningColumns ? ", is_filtered INTEGER DEFAULT 0" : "";
    const messageSpam = withScreeningColumns ? ", is_spam INTEGER DEFAULT 0" : "";
    db.exec(
        `CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, text TEXT, date INTEGER, date_edited INTEGER DEFAULT 0,
            is_from_me INTEGER DEFAULT 0${messageSpam}
        );
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT${chatFiltered});
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        INSERT INTO chat(guid) VALUES ('ordinary-chat'), ('filtered-chat');
        INSERT INTO message(guid, text, date) VALUES ('ordinary', 'hi', 1000), ('spam', 'win', 2000);
        INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, 1), (2, 2);`
    );
    if (withScreeningColumns) {
        db.exec(
            `UPDATE chat SET is_filtered = 1 WHERE guid = 'filtered-chat';
            UPDATE message SET is_spam = 1 WHERE guid = 'spam';`
        );
    }
    return db;
}

function readers(db: Database.Database, exposeAppleScreening?: () => boolean) {
    const message = introspectTable(db, "message");
    return {
        chats: new ChatReader(db, { chat: introspectTable(db, "chat"), message }, { exposeAppleScreening }),
        messages: new MessageReader(db, message, { exposeAppleScreening })
    };
}

const flags = (rows: Record<string, unknown>[], serialize: (row: Record<string, unknown>) => object) =>
    rows.map(row => serialize(row));

test("chat and message reads omit the screening fields entirely while the setting is off", () => {
    const db = seed();
    for (const gate of [
        undefined,
        () => false,
        () => {
            throw new Error("config unavailable");
        }
    ]) {
        const { chats, messages } = readers(db, gate);
        for (const chat of chats.getChats().map(row => serializeChat(row))) {
            assert.equal("isFiltered" in chat, false);
        }
        const chatRow = chats.getChatByGuid("filtered-chat");
        assert.ok(chatRow);
        assert.equal("isFiltered" in serializeChat(chatRow), false);
        const messageRows = [
            ...messages.queryAfter({ afterRowId: 0, limit: 10 }),
            ...messages.readSince(INITIAL_CURSOR).rows,
            ...messages.byGuid(["spam"]),
            ...chats.getChatMessages({ chatGuid: "filtered-chat" }),
            ...chats.getLastMessages([2]).values()
        ];
        assert.ok(messageRows.length >= 5);
        for (const message of messageRows.map(row => serializeMessage(row))) {
            assert.equal("isSpam" in message, false);
        }
        for (const chatList of chats.getChatsForMessages([2]).values()) {
            for (const chat of chatList) assert.equal("isFiltered" in serializeChat(chat), false);
        }
    }
});

test("chat and message reads carry Apple's screening flags while the setting is on", () => {
    const db = seed();
    const { chats, messages } = readers(db, () => true);
    assert.deepEqual(
        flags(chats.getChats(), row => {
            const chat = serializeChat(row);
            return { guid: chat.guid, isFiltered: chat.isFiltered };
        }),
        [
            { guid: "filtered-chat", isFiltered: true },
            { guid: "ordinary-chat", isFiltered: false }
        ]
    );
    assert.equal(serializeChat(chats.getChatByGuid("filtered-chat") ?? {}).isFiltered, true);
    assert.equal(serializeChat(chats.getChatsForMessages([2]).get(2)?.[0] ?? {}).isFiltered, true);

    const spamOf = (rows: Record<string, unknown>[]) =>
        rows.map(row => {
            const message = serializeMessage(row);
            return [message.guid, message.isSpam];
        });
    assert.deepEqual(spamOf(messages.queryAfter({ afterRowId: 0, limit: 10 })), [
        ["ordinary", false],
        ["spam", true]
    ]);
    assert.deepEqual(spamOf(messages.readSince(INITIAL_CURSOR).rows), [
        ["ordinary", false],
        ["spam", true]
    ]);
    assert.deepEqual(spamOf(messages.byGuid(["spam"])), [["spam", true]]);
    assert.deepEqual(spamOf(chats.getChatMessages({ chatGuid: "filtered-chat" })), [["spam", true]]);
    assert.deepEqual(spamOf([...chats.getLastMessages([2]).values()]), [["spam", true]]);
});

test("the setting is read live on every query", () => {
    const db = seed();
    let on = false;
    const { chats, messages } = readers(db, () => on);
    const filtered = () => serializeChat(chats.getChatByGuid("filtered-chat") ?? {});
    const spam = () => serializeMessage(messages.byGuid(["spam"])[0] ?? {});
    assert.equal("isFiltered" in filtered(), false);
    assert.equal("isSpam" in spam(), false);
    on = true;
    assert.equal(filtered().isFiltered, true);
    assert.equal(spam().isSpam, true);
    on = false;
    assert.equal("isFiltered" in filtered(), false);
    assert.equal("isSpam" in spam(), false);
});

test("an older chat.db without the screening columns reads normally with the setting on", () => {
    const db = seed(false);
    const { chats, messages } = readers(db, () => true);
    assert.equal(chats.getChats().length, 2);
    assert.equal("isFiltered" in serializeChat(chats.getChatByGuid("filtered-chat") ?? {}), false);
    assert.equal("isSpam" in serializeMessage(messages.byGuid(["spam"])[0] ?? {}), false);
});

test("exposeAppleScreening defaults to off", () => {
    assert.equal(DEFAULT_CONFIG.exposeAppleScreening, false);
});

test("server-info advertises supports_apple_screening only while the setting is on", async () => {
    const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };
    const serverInfo = async (exposeAppleScreening: boolean | undefined) => {
        const op = buildCoreOperations({
            configStore: {
                getConfig: () => ({
                    enablePrivateApi: false,
                    tunnelProvider: "none",
                    rcsEnabled: false,
                    errorLogIngestionEnabled: false,
                    exposeAppleScreening
                })
            } as never,
            configService: {
                snapshot: () => {
                    throw new Error("server-info must not read the config snapshot operation");
                }
            },
            version: "1.0.0"
        }).find(o => o.name === "server-info");
        assert.ok(op);
        const result = await executeOperation(op, { input: {}, credential: "pw" }, ctx, { password: "pw" });
        return (result.data as Record<string, unknown>).supports_apple_screening;
    };
    assert.equal(await serverInfo(true), true);
    assert.equal(await serverInfo(false), false);
    assert.equal(await serverInfo(undefined), false);
});
