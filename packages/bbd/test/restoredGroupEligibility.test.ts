import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { introspectTable } from "../src/data/imessage/schema";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

/**
 * FP-006 group edit/unsend eligibility against a real SQLite chat.db-shaped fixture: a group proof
 * (style 43) admits only an iMessage group, a one-to-one proof (style 45) only a one-to-one chat, and
 * an SMS group stored under the same any;+; prefix never qualifies.
 */
const NOW = 1_800_000_000_000;
const IMESSAGE_GROUP = "any;+;chat-imessage";
const SMS_GROUP = "any;+;chat-sms";
const DIRECT = "any;-;+15551234567";

function fixture(): { db: Database.Database; reader: ChatReader } {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT, service_name TEXT, style INTEGER);
        CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, subject TEXT,
            date INTEGER, date_retracted INTEGER DEFAULT 0, message_summary_info BLOB,
            is_from_me INTEGER DEFAULT 1, is_sent INTEGER DEFAULT 1, error INTEGER DEFAULT 0,
            is_audio_message INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
            associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0,
            balloon_bundle_id TEXT, expressive_send_style_id TEXT,
            thread_originator_guid TEXT, thread_originator_part TEXT,
            reply_to_guid TEXT, part_count INTEGER DEFAULT 1,
            schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0
        );
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat VALUES (1, '${IMESSAGE_GROUP}', 'iMessage', 43);
        INSERT INTO chat VALUES (2, '${SMS_GROUP}', 'SMS', 43);
        INSERT INTO chat VALUES (3, '${DIRECT}', 'iMessage', 45);
        INSERT INTO message(ROWID, guid, text, date) VALUES
            (1, 'group-message', 'in the group', ${unixMsToAppleNanos(NOW - 30_000)}),
            (2, 'sms-group-message', 'in the sms group', ${unixMsToAppleNanos(NOW - 30_000)}),
            (3, 'direct-message', 'one to one', ${unixMsToAppleNanos(NOW - 30_000)});
        INSERT INTO chat_message_join VALUES (1, 1), (2, 2), (3, 3);`
    );
    return {
        db,
        reader: new ChatReader(db, { chat: introspectTable(db, "chat"), message: introspectTable(db, "message") })
    };
}

test("group edit eligibility proves an iMessage group (style 43) and nothing else", () => {
    const { db, reader } = fixture();
    try {
        assert.equal(reader.isMessageEligibleForEdit(IMESSAGE_GROUP, "group-message", NOW, "group"), true);
        assert.equal(
            reader.isMessageEligibleForEdit(IMESSAGE_GROUP, "group-message", NOW),
            false,
            "default stays one-to-one"
        );
        assert.equal(reader.isMessageEligibleForEdit(IMESSAGE_GROUP, "group-message", NOW, "direct"), false);
        assert.equal(reader.isMessageEligibleForEdit(SMS_GROUP, "sms-group-message", NOW, "group"), false, "SMS group");
        assert.equal(reader.isMessageEligibleForEdit(DIRECT, "direct-message", NOW, "group"), false);
        assert.equal(reader.isMessageEligibleForEdit(DIRECT, "direct-message", NOW), true);
        assert.equal(
            reader.isMessageEligibleForEdit(IMESSAGE_GROUP, "direct-message", NOW, "group"),
            false,
            "the message must belong to that group"
        );
        db.prepare("UPDATE message SET date = ? WHERE ROWID = 1").run(unixMsToAppleNanos(NOW - 15 * 60_000 - 1));
        assert.equal(
            reader.isMessageEligibleForEdit(IMESSAGE_GROUP, "group-message", NOW, "group"),
            false,
            "edit window"
        );
    } finally {
        db.close();
    }
});

test("group unsend eligibility proves an iMessage group (style 43) and keeps the reviewed limits", () => {
    const { db, reader } = fixture();
    try {
        assert.equal(reader.isMessageEligibleForUnsend(IMESSAGE_GROUP, "group-message", NOW, "group"), true);
        assert.equal(reader.isMessageEligibleForUnsend(IMESSAGE_GROUP, "group-message", NOW), false);
        assert.equal(reader.isMessageEligibleForUnsend(SMS_GROUP, "sms-group-message", NOW, "group"), false);
        assert.equal(reader.isMessageEligibleForUnsend(DIRECT, "direct-message", NOW, "group"), false);
        assert.equal(reader.isMessageEligibleForUnsend(DIRECT, "direct-message", NOW), true);
        db.prepare("UPDATE message SET thread_originator_guid = 'root' WHERE ROWID = 1").run();
        assert.equal(
            reader.isMessageEligibleForUnsend(IMESSAGE_GROUP, "group-message", NOW, "group"),
            false,
            "replies"
        );
        db.prepare("UPDATE message SET thread_originator_guid = NULL, date = ? WHERE ROWID = 1").run(
            unixMsToAppleNanos(NOW - 2 * 60_000 - 1)
        );
        assert.equal(reader.isMessageEligibleForUnsend(IMESSAGE_GROUP, "group-message", NOW, "group"), false, "window");
    } finally {
        db.close();
    }
});
