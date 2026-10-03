import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { HandleReader } from "../src/data/imessage/HandleReader";
import { IMessageListener } from "../src/data/imessage/IMessageListener";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { INITIAL_CURSOR, type Cursor } from "../src/data/imessage/cursor";
import { introspectSchema } from "../src/data/imessage/schema";
import { createConsoleLogger } from "../src/core/logger";
import { composeMessageFanout } from "../src/serialize/composeMessageFanout";

test("attachment read failure preserves live routing and sender without retrying a delivered message", async t => {
    const db = new Database(":memory:");
    t.after(() => db.close());
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER, handle_id INTEGER);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, mime_type TEXT);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat VALUES(1, 'iMessage;-;fixture');
        INSERT INTO message VALUES(1, 'message-1', 'hello', 1000, 1);
        INSERT INTO chat_message_join VALUES(1, 1);
        INSERT INTO handle VALUES(1, '+15550000001', 'iMessage');
        INSERT INTO attachment VALUES(1, 'attachment-1', 'image/png');
        INSERT INTO message_attachment_join VALUES(1, 1);
    `);
    const schema = introspectSchema(db);
    const attachmentReader = new AttachmentReader(db, schema.attachment);
    const readAttachments = attachmentReader.getMessageAttachments.bind(attachmentReader);
    const read = t.mock.method(attachmentReader, "getMessageAttachments", () => {
        throw Object.assign(new Error("fixture attachment read"), { code: "SQLITE_BUSY" });
    });
    const emitted: Record<string, unknown>[] = [];
    const logger = createConsoleLogger("test", { level: "fatal" });
    const fanout = composeMessageFanout({
        chatReader: new ChatReader(db, schema),
        handleReader: new HandleReader(db, schema.handle),
        attachmentReader,
        emit: (_type, dto) => emitted.push(dto as Record<string, unknown>),
        webhook() {},
        notify() {},
        logger,
        drainTimeoutMs: 1000
    });
    let cursor: Cursor = { ...INITIAL_CURSOR, pendingScheduledRowIds: [] };
    const listener = new IMessageListener(
        new MessageReader(db, schema.message),
        {
            load: async () => cursor,
            save: async next => {
                cursor = next;
            }
        },
        fanout.bus,
        logger
    );
    await listener.init();
    assert.equal(await listener.poll(), 1);
    assert.equal(emitted[0]?.chatGuid, "iMessage;-;fixture");
    assert.equal((emitted[0]?.chats as { guid: string }[])[0]?.guid, "iMessage;-;fixture");
    assert.equal((emitted[0]?.handle as { address: string }).address, "+15550000001");
    assert.equal(emitted[0]?.text, "hello");
    assert.equal(Object.hasOwn(emitted[0]!, "attachments"), false, "unknown is not an empty attachment list");
    assert.equal(cursor.lastRowId, 1);

    read.mock.restore();
    assert.equal(readAttachments("message-1")[0]?.guid, "attachment-1", "ordinary read recovers");
    assert.equal(await listener.poll(), 0);
    assert.equal(emitted.length, 1);
    fanout.bus.emit("updated-message", { ROWID: 1, guid: "message-1", text: "hello", handle_id: 1 });
    assert.equal((emitted[1]?.attachments as { guid: string }[])[0]?.guid, "attachment-1");
    await fanout.bus.drain({ timeoutMs: 1000 });
});
