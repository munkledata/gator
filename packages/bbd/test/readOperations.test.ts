import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { AdminDashboardOperations, QueryChatsInputSchema, QueryChatsResultSchema } from "@bluebubbles/admin-contract";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { HandleReader } from "../src/data/imessage/HandleReader";
import { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { introspectTable } from "../src/data/imessage/schema";
import { DeletedMessageReader } from "../src/data/imessage/DeletedMessageReader";
import { appleDateToUnixMs } from "../src/data/imessage/appleConstants";
import { decodeDeletionCursor, decodeDeletionLedgerCursor } from "../src/api/deletionCursor";
import { DeletionObservationStore } from "../src/data/config-db/DeletionObservationStore";
import { migrateApplicationDatabase } from "../src/data/config-db/applicationDatabaseMigrations";
import { buildReadOperations, type RcsReadStore } from "../src/api/operations/readOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { rcsAttachmentGuid, rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsProviderIdentity";
import type { CachedRcsSidecarMessage, RcsSidecarConversation } from "../src/rcs/rcsTypes";
import { serializeMessage } from "../src/serialize/messageSerializer";
import { serializeChat } from "../src/serialize/chatSerializer";

const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };
const auth = { password: "pw" };
const DELETED_MESSAGES_CONTINUED_FIXTURE_SHA256 = "15fa0d3eaa7a8c9fa5394cc50878e89b1be33398b73ca2a7828ec948c0254c62";
const DELETED_MESSAGES_LEDGER_FIXTURE_SHA256 = "571976a9840ac317cd6bd28b15b605fe62fc099c846dd582389cb7b203b01312";
const DELETION_LEDGER_EPOCH = "00000000-0000-4000-8000-000000000001";
const RCS_PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;

function readDeletedMessagesContinuedFixture(): unknown {
    const bytes = readFileSync(new URL("./fixtures/contract/v1/deletedMessages.continued.gator.json", import.meta.url));
    assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        DELETED_MESSAGES_CONTINUED_FIXTURE_SHA256,
        "the canonical continued-deletion fixture changed without a coordinated contract update"
    );
    return JSON.parse(bytes.toString("utf8"));
}

function readDeletedMessagesLedgerFixture(): unknown {
    const bytes = readFileSync(new URL("./fixtures/contract/v1/deletedMessages.ledger.gator.json", import.meta.url));
    assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        DELETED_MESSAGES_LEDGER_FIXTURE_SHA256,
        "the canonical ledger-deletion fixture changed without a coordinated contract update"
    );
    return JSON.parse(bytes.toString("utf8"));
}

function createDeletionObservationStore(): {
    database: Database.Database;
    store: DeletionObservationStore;
} {
    const database = new Database(":memory:");
    migrateApplicationDatabase(database);
    database.prepare("UPDATE deletion_observation_state SET epoch = ? WHERE singleton = 1").run(DELETION_LEDGER_EPOCH);
    return {
        database,
        store: new DeletionObservationStore({ sqlite: database }, { now: () => 1_800_000_000_000 })
    };
}

function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    db.prepare("INSERT INTO handle(id, country, service) VALUES (?,?,?)").run("+15551234567", "us", "iMessage");
    db.prepare("INSERT INTO attachment(guid, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?)").run(
        "att-1",
        "image/png",
        "pic.png",
        4096
    );
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1,1)").run();
    db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)").run(
        "iMessage;-;+15551234567",
        "+15551234567",
        "Alice",
        45
    );
    db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)").run(
        "iMessage;+;chat99",
        "chat99",
        "Group",
        43
    );
    const m = db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)");
    m.run("m1", "hi", 1000);
    m.run("m2", "there", 2000);
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1),(1,2)").run();
    // chat 1 (Alice, ROWID 1) has handle 1 as a participant.
    db.prepare("INSERT INTO chat_handle_join(chat_id, handle_id) VALUES (1,1)").run();
    return db;
}

/**
 * A 2-chat fixture with disjoint participants and messages, to prove the batched
 * with-hydration keys each chat by its own ROWID (no cross-contamination).
 */
function seedTwoChats(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0,
            date_retracted INTEGER DEFAULT 0, message_summary_info BLOB);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    const h = db.prepare("INSERT INTO handle(id, country, service) VALUES (?,?,?)");
    h.run("+1111", "us", "iMessage"); // handle 1
    h.run("+2222", "us", "iMessage"); // handle 2
    const c = db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)");
    c.run("iMessage;-;+1111", "+1111", "ChatA", 45); // chat 1
    c.run("iMessage;-;+2222", "+2222", "ChatB", 45); // chat 2
    const m = db.prepare("INSERT INTO message(guid, text, date, handle_id) VALUES (?,?,?,?)");
    m.run("a-old", "a old", 1000, 1); // msg 1 → chat 1, sender handle 1 (+1111)
    m.run("a-new", "a new", 3000, 1); // msg 2 → chat 1 (newest for A), sender handle 1
    m.run("b-old", "b old", 2000, 2); // msg 3 → chat 2, sender handle 2 (+2222)
    m.run("b-new", "b new", 4000, 2); // msg 4 → chat 2 (newest for B), sender handle 2
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1),(1,2),(2,3),(2,4)").run();
    db.prepare("INSERT INTO chat_handle_join(chat_id, handle_id) VALUES (1,1),(2,2)").run();
    // Disjoint attachments to prove the batched attachment hydration keys each message by
    // its own guid (no cross-contamination): att-a → msg "a-new", att-b → msg "b-new".
    const a = db.prepare("INSERT INTO attachment(guid, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?)");
    a.run("att-a", "image/jpeg", "a.jpg", 11); // attachment 1
    a.run("att-b", "image/gif", "b.gif", 22); // attachment 2
    // msg "a-new" is ROWID 2; msg "b-new" is ROWID 4.
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (2,1),(4,2)").run();
    return db;
}

function ops(db: Database.Database) {
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const handleReader = new HandleReader(db, introspectTable(db, "handle"));
    const attachmentReader = new AttachmentReader(db, introspectTable(db, "attachment"));
    const messageReader = new MessageReader(db, introspectTable(db, "message"));
    const list = buildReadOperations({ chatReader, handleReader, attachmentReader, messageReader });
    return (name: string) => list.find(o => o.name === name)!;
}

test("message read schemas preserve bounded formatting and reject retracted or unknown-attribute rich bodies", () => {
    const database = seed();
    try {
        const by = ops(database);
        const formatted = {
            ...serializeMessage({ guid: "formatted", text: "styled" }),
            attributedBody: [
                { string: "styled", runs: [{ range: [0, 6], attributes: { __kIMTextBoldAttributeName: 1 } }] }
            ]
        };
        for (const name of ["get-chat-messages", "query-messages"]) {
            assert.deepEqual(by(name).outputSchema.parse({ messages: [formatted] }), { messages: [formatted] });
            assert.equal(
                by(name).outputSchema.safeParse({ messages: [{ ...formatted, dateRetracted: 1 }] }).success,
                false
            );
            assert.equal(
                by(name).outputSchema.safeParse({
                    messages: [{ ...formatted, messageSummaryInfo: { retractedParts: [0] } }]
                }).success,
                false
            );
            assert.equal(
                by(name).outputSchema.safeParse({
                    messages: [
                        {
                            ...formatted,
                            attributedBody: [
                                { string: "styled", runs: [{ range: [0, 6], attributes: { secretPath: "/private" } }] }
                            ]
                        }
                    ]
                }).success,
                false
            );
        }
        const chat = { ...serializeChat({ guid: "chat" }), lastMessage: formatted };
        assert.deepEqual(by("get-chats").outputSchema.parse({ chats: [chat] }), { chats: [chat] });
        assert.equal(
            by("get-chats").outputSchema.safeParse({
                chats: [{ ...chat, lastMessage: { ...formatted, dateRetracted: 1 } }]
            }).success,
            false
        );
    } finally {
        database.close();
    }
});

test("message text and identifiers that start with U+FEFF pass every message read schema", () => {
    // Some apps put an invisible byte order mark (U+FEFF) first. Every UTF-8 round-trip check must
    // keep it, or one such message fails its whole page with a 500 contract_violation.
    const database = seed();
    try {
        const by = ops(database);
        const bom = "\uFEFF";
        const formatted = {
            ...serializeMessage({ guid: "bom-formatted", text: `${bom}styled` }),
            attributedBody: [
                { string: `${bom}styled`, runs: [{ range: [0, 7], attributes: { __kIMTextBoldAttributeName: 1 } }] }
            ]
        };
        const edited = {
            ...serializeMessage({ guid: "bom-edited", text: `${bom}Hello` }),
            isFromMe: true,
            tempGuid: `${bom}temp-guid`,
            attemptGuid: "00000000-0000-4000-8000-000000000002",
            clientAttemptGeneration: 1,
            dateEdited: 1_800_000_000_100,
            partCount: 1,
            messagePartTopology: {
                complete: true,
                originalPartIndexes: [0, 2],
                currentParts: [{ index: 0, kind: "text" as const }],
                attachmentOwnership: [{ attachmentGuid: `${bom}attachment-guid`, partIndex: 2 }]
            },
            messageSummaryInfo: {
                editedParts: { 0: [{ date: 1_800_000_000_100, text: `${bom}Hello` }] },
                retractedParts: [2]
            },
            attachments: []
        };
        const chat = (lastMessage: unknown) => ({ ...serializeChat({ guid: "chat" }), lastMessage });
        // Every route whose response carries a message checks it with these schemas.
        for (const message of [formatted, edited]) {
            const pages: [string, unknown][] = [
                ["get-chats", { chats: [chat(message)] }],
                ["get-chat", { chat: chat(message) }],
                ["get-chat-messages", { messages: [message] }],
                ["query-messages", { messages: [message] }],
                ["search-messages", { messages: [message] }],
                [
                    "search-messages-bounded",
                    { messages: [{ ...message, chatGuid: "chat", chats: [serializeChat({ guid: "chat" })], handle: null }] }
                ],
                ["get-message-state-message", { message }]
            ];
            for (const [name, page] of pages) {
                assert.deepEqual(by(name).outputSchema.parse(page), page, `${name} ${message.guid}`);
            }
        }

        // The same checks still reject a lone surrogate, which TextEncoder turns into U+FFFD. Each
        // case differs from an accepted message above only in its first character.
        const lone = "\uD800";
        const rejected = [
            {
                ...formatted,
                attributedBody: [{ ...formatted.attributedBody[0]!, string: `${lone}styled` }]
            },
            { ...edited, tempGuid: `${lone}temp-guid` },
            {
                ...edited,
                messageSummaryInfo: {
                    ...edited.messageSummaryInfo,
                    editedParts: { 0: [{ date: 1_800_000_000_100, text: `${lone}Hello` }] }
                }
            },
            {
                ...edited,
                messagePartTopology: {
                    ...edited.messagePartTopology,
                    attachmentOwnership: [{ attachmentGuid: `${lone}attachment-guid`, partIndex: 2 }]
                }
            }
        ];
        for (const message of rejected) {
            assert.equal(by("get-chats").outputSchema.safeParse({ chats: [chat(message)] }).success, false);
            assert.equal(by("get-chat-messages").outputSchema.safeParse({ messages: [message] }).success, false);
        }
    } finally {
        database.close();
    }
});

test("get-chats adopts the exact shared descriptor and preserves legacy input parsing", () => {
    const operation = ops(seed())("get-chats");
    const contract = AdminDashboardOperations.queryChats;

    assert.equal(operation.name, contract.name);
    assert.equal(operation.method, contract.method);
    assert.equal(operation.path, contract.path);
    assert.equal(operation.input, contract.inputSchema);
    assert.equal(operation.input, QueryChatsInputSchema);
    assert.equal(operation.outputSchema, contract.outputSchema);
    assert.equal(operation.outputSchema, QueryChatsResultSchema);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, undefined);
    assert.equal(operation.socketEvent, undefined);
    assert.equal(operation.errors, undefined);
    assert.equal(operation.summary, "List chats");
    assert.deepEqual(operation.examples, [
        {
            name: "chat-page",
            input: { limit: 25, offset: 0 },
            output: {
                chats: [
                    {
                        guid: "iMessage;-;+15551234567",
                        chatIdentifier: "+15551234567",
                        displayName: "Example Chat",
                        style: 45,
                        isArchived: false,
                        groupId: null
                    }
                ]
            }
        }
    ]);

    assert.deepEqual(
        operation.input.parse({
            with: ["participants", "future-hydration"],
            limit: "25",
            offset: "0",
            privateCanary: true
        }),
        {
            with: ["participants", "future-hydration"],
            limit: 25,
            offset: 0
        },
        "pagination remains coerced, unknown hydration tokens remain accepted, and unknown fields remain stripped"
    );
    for (const invalid of [{ with: "participants" }, { limit: 0 }, { limit: 1001 }, { offset: -1 }]) {
        assert.equal(operation.input.safeParse(invalid).success, false);
    }
});

test("get-chats returns serialized chats (wire-compatible shape)", async () => {
    const by = ops(seed());
    const r = await executeOperation(by("get-chats"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const chats = (r.data as { chats: { guid: string; style: number; isArchived: boolean }[] }).chats;
    assert.equal(chats.length, 2);
    assert.equal(chats[0]!.guid, "iMessage;+;chat99"); // ROWID DESC
    assert.equal(chats[0]!.style, 43);
    assert.equal(chats[0]!.isArchived, false);
});

test("get-chats WITHOUT `with` omits participants/lastMessage (byte-identical to before)", async () => {
    const by = ops(seed());
    const r = await executeOperation(by("get-chats"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const chats = (r.data as { chats: Record<string, unknown>[] }).chats;
    assert.equal(chats.length, 2);
    for (const c of chats) {
        assert.equal("participants" in c, false);
        assert.equal("lastMessage" in c, false);
        // no internal ROWID leaks onto the wire
        assert.equal("ROWID" in c, false);
    }
    // an empty `with` array behaves exactly like absent
    const r2 = await executeOperation(by("get-chats"), { input: { with: [] }, credential: "pw" }, ctx, auth);
    const chats2 = (r2.data as { chats: Record<string, unknown>[] }).chats;
    for (const c of chats2) assert.equal("participants" in c, false);
});

test("get-chats WITH [participants] hydrates each chat's participant handles", async () => {
    const by = ops(seed());
    const r = await executeOperation(
        by("get-chats"),
        { input: { with: ["participants"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; participants: { address: string }[]; lastMessage?: unknown };
    const chats = (r.data as { chats: Row[] }).chats;
    const alice = chats.find(c => c.guid === "iMessage;-;+15551234567")!;
    const group = chats.find(c => c.guid === "iMessage;+;chat99")!;
    assert.deepEqual(
        alice.participants.map(p => p.address),
        ["+15551234567"]
    );
    // chat with no participants gets an empty array (still no lastMessage key)
    assert.deepEqual(group.participants, []);
    assert.equal("lastMessage" in group, false);
});

test("get-chats WITH [lastMessage] hydrates each chat's newest message", async () => {
    const by = ops(seed());
    const r = await executeOperation(
        by("get-chats"),
        { input: { with: ["lastMessage"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; lastMessage: { guid: string } | null; participants?: unknown };
    const chats = (r.data as { chats: Row[] }).chats;
    const alice = chats.find(c => c.guid === "iMessage;-;+15551234567")!;
    const group = chats.find(c => c.guid === "iMessage;+;chat99")!;
    assert.equal(alice.lastMessage!.guid, "m2"); // date 2000 > 1000 → newest
    assert.equal(group.lastMessage, null); // no messages → explicit null
    assert.equal("participants" in alice, false);
});

test("get-chats batching: 2 chats each get their own participants + last message (no cross-contamination)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("get-chats"),
        { input: { with: ["participants", "lastMessage"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; participants: { address: string }[]; lastMessage: { guid: string } | null };
    const chats = (r.data as { chats: Row[] }).chats;
    const a = chats.find(c => c.guid === "iMessage;-;+1111")!;
    const b = chats.find(c => c.guid === "iMessage;-;+2222")!;

    assert.deepEqual(
        a.participants.map(p => p.address),
        ["+1111"]
    );
    assert.equal(a.lastMessage!.guid, "a-new"); // date 3000, not 4000 (chat B's)

    assert.deepEqual(
        b.participants.map(p => p.address),
        ["+2222"]
    );
    assert.equal(b.lastMessage!.guid, "b-new"); // date 4000, not 3000 (chat A's)
});

test("get-chat-messages returns a chat's messages, newest first, bound by guid", async () => {
    const by = ops(seed());
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+15551234567" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0]!.guid, "m2"); // date DESC

    // an unknown chat guid returns no messages (and no error/injection)
    const none = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "does-not-exist" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal((none.data as { messages: unknown[] }).messages.length, 0);
});

test("get-chat-messages surfaces an emoji tapback's type + glyph on a macOS 15+ schema", async () => {
    // A message table that HAS the macOS 15 associated_message_emoji column, with an emoji
    // tapback row (type 2006 carries the glyph) alongside a classic tapback (type 2000).
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0,
            associated_message_guid TEXT, associated_message_emoji TEXT DEFAULT NULL);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)").run(
        "iMessage;-;+15551234567",
        "+15551234567",
        "Alice",
        45
    );
    const m = db.prepare(
        "INSERT INTO message(guid, text, date, associated_message_type, associated_message_guid, associated_message_emoji) VALUES (?,?,?,?,?,?)"
    );
    m.run("base", "hello", 1000, 0, null, null); // the reacted-to message
    m.run("classic", null, 2000, 2000, "p:0/base", null); // classic Loved tapback
    m.run("emoji", null, 3000, 2006, "p:0/base", "🎉"); // emoji tapback carries the glyph
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1),(1,2),(1,3)").run();

    const r = await executeOperation(
        ops(db)("get-chat-messages"),
        { input: { guid: "iMessage;-;+15551234567" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const byGuid = new Map(
        (
            r.data as {
                messages: {
                    guid: string;
                    associatedMessageType: string | null;
                    associatedMessageEmoji: string | null;
                }[];
            }
        ).messages.map(x => [x.guid, x])
    );
    assert.equal(byGuid.get("emoji")!.associatedMessageType, "emoji");
    assert.equal(byGuid.get("emoji")!.associatedMessageEmoji, "🎉");
    // A classic tapback on the same (emoji-capable) schema has no glyph.
    assert.equal(byGuid.get("classic")!.associatedMessageType, "love");
    assert.equal(byGuid.get("classic")!.associatedMessageEmoji, null);
});

test("get-chat-messages WITHOUT `with` omits attachments (byte-identical to before)", async () => {
    const by = ops(seed());
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+15551234567" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: Record<string, unknown>[] }).messages;
    assert.equal(msgs.length, 2);
    for (const m of msgs) assert.equal("attachments" in m, false);
});

test("get-chat-messages WITH handle hydrates each message's sender (fixes the '?' avatar)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+1111", with: "handle" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; handle: { address: string } | null };
    const msgs = (r.data as { messages: Row[] }).messages;
    assert.equal(msgs.length, 2);
    // Both of ChatA's messages carry their sender (+1111) — previously the sender was never
    // hydrated here, so the app stored a null handle and rendered every sender as "?".
    for (const m of msgs) assert.equal(m.handle!.address, "+1111");
});

test("get-chat-messages WITHOUT handle omits the sender (byte-identical to before)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+1111" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: Record<string, unknown>[] }).messages;
    for (const m of msgs) assert.equal("handle" in m, false);
});

test("get-chat-messages WITH attachments nests each message's own attachments", async () => {
    const by = ops(seed());
    // The app passes `with` as a comma-string query param.
    const r = await executeOperation(
        by("get-chat-messages"),
        {
            input: {
                guid: "iMessage;-;+15551234567",
                with: "chats,chats.participants,attachments,attributedBody,messageSummaryInfo,payloadData"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; attachments: { guid: string; mimeType: string; totalBytes: number }[] };
    const msgs = (r.data as { messages: Row[] }).messages;
    const m1 = msgs.find(m => m.guid === "m1")!;
    // m1 carries its own attachment (att-1), not m2's (none).
    assert.equal(m1.attachments.length, 1);
    assert.equal(m1.attachments[0]!.guid, "att-1");
    assert.equal(m1.attachments[0]!.mimeType, "image/png");
    assert.equal(m1.attachments[0]!.totalBytes, 4096);
});

test("get-chat-messages WITH attachments gives a message with none an empty array (requested but empty)", async () => {
    const by = ops(seed());
    // `attachment` (singular) is tolerated too.
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+15551234567", with: ["attachment"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; attachments: unknown[] };
    const msgs = (r.data as { messages: Row[] }).messages;
    const m2 = msgs.find(m => m.guid === "m2")!;
    // present (requested) but empty — `[]`, not an omitted key.
    assert.equal("attachments" in m2, true);
    assert.deepEqual(m2.attachments, []);
});

test("get-chat-messages attachment batching: each message gets only its own (no cross-contamination)", async () => {
    const by = ops(seedTwoChats());
    // ChatB has two messages (b-old, b-new); only b-new has an attachment (att-b).
    const r = await executeOperation(
        by("get-chat-messages"),
        { input: { guid: "iMessage;-;+2222", with: "attachments" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = { guid: string; attachments: { guid: string }[] };
    const msgs = (r.data as { messages: Row[] }).messages;
    const bNew = msgs.find(m => m.guid === "b-new")!;
    const bOld = msgs.find(m => m.guid === "b-old")!;
    // b-new gets att-b only (not chat A's att-a); b-old gets [].
    assert.deepEqual(
        bNew.attachments.map(a => a.guid),
        ["att-b"]
    );
    assert.deepEqual(bOld.attachments, []);
});

test("get-handles returns serialized handles", async () => {
    const by = ops(seed());
    const r = await executeOperation(by("get-handles"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const handles = (r.data as { handles: { address: string; service: string }[] }).handles;
    assert.equal(handles.length, 1);
    assert.equal(handles[0]!.address, "+15551234567");
    assert.equal(handles[0]!.service, "iMessage");
});

test("get-message-attachments returns a message's attachment metadata", async () => {
    const by = ops(seed());
    const r = await executeOperation(
        by("get-message-attachments"),
        { input: { guid: "m1" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const atts = (r.data as { attachments: { guid: string; mimeType: string; totalBytes: number }[] }).attachments;
    assert.equal(atts.length, 1);
    assert.equal(atts[0]!.guid, "att-1");
    assert.equal(atts[0]!.mimeType, "image/png");
    assert.equal(atts[0]!.totalBytes, 4096);
});

test("handle and attachment reads publish strict examples and contain malformed output", async () => {
    const db = seed();
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const logs: string[] = [];
    const logger = createConsoleLogger("read-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });
    const base = {
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: new MessageReader(db, introspectTable(db, "message"))
    };
    const malformedHandle = buildReadOperations({
        ...base,
        rcsEnabled: () => true,
        rcsProviderEpoch: () => RCS_PROVIDER_EPOCH,
        rcsCacheStore: {
            listConversations: () => [
                {
                    conversationID: "conversation-1",
                    providerEpoch: RCS_PROVIDER_EPOCH,
                    type: "RCS",
                    name: "",
                    participants: [{ privateCanary: "MALFORMED_HANDLE_CANARY" }],
                    isGroup: false,
                    lastMessageSnippet: "",
                    lastMessageTimestampMs: 0,
                    unread: false
                }
            ],
            getConversation: () => undefined,
            listMessages: () => []
        } as unknown as RcsReadStore
    }).find(item => item.name === "get-handles")!;
    const malformedAttachment = buildReadOperations({
        ...base,
        attachmentDimensions: {
            dimensionsFor: async () => new Map([["att-1", { width: Number.NaN, height: 1 }]])
        } as never
    }).find(item => item.name === "get-message-attachments")!;

    for (const operation of [malformedHandle, malformedAttachment]) {
        assert.ok(operation.outputSchema);
        assert.equal(operation.examples?.length, 1);
    }

    const handleResponse = await executeOperation(malformedHandle, { input: {}, credential: "pw" }, { logger }, auth);
    const attachmentResponse = await executeOperation(
        malformedAttachment,
        { input: { guid: "m1" }, credential: "pw" },
        { logger },
        auth
    );
    for (const response of [handleResponse, attachmentResponse]) {
        assert.equal(response.status, 500);
        assert.equal(response.data, undefined);
        assert.equal(response.error?.type, "contract_violation");
        assert.equal(response.error?.message, "operation returned an invalid response");
    }
    assert.equal(logs.length, 2);
    assert.match(logs[0]!, /get-handles.*output schema/);
    assert.match(logs[1]!, /get-message-attachments.*output schema/);
    assert.ok(logs.every(line => !line.includes("MALFORMED_HANDLE_CANARY")));
});

test("read operations require auth and validate input", async () => {
    const by = ops(seed());
    assert.equal((await executeOperation(by("get-chats"), { input: {} }, ctx, auth)).status, 401);
    // missing required guid
    assert.equal(
        (await executeOperation(by("get-chat-messages"), { input: {}, credential: "pw" }, ctx, auth)).status,
        400
    );
});

test("query-messages with afterRowId returns only higher ROWIDs, oldest-first", async () => {
    const by = ops(seedTwoChats()); // ROWIDs 1..4: a-old, a-new, b-old, b-new
    const r = await executeOperation(by("query-messages"), { input: { afterRowId: 2 }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    // Only ROWID 3 (b-old) and 4 (b-new) qualify, in ascending ROWID order.
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["b-old", "b-new"]
    );
});

test("query-messages exposes originalROWID and pages disjointly via MAX(originalROWID)", async () => {
    const by = ops(seedTwoChats()); // ROWIDs 1..4: a-old, a-new, b-old, b-new
    // Page 1: from the start, limit 2 → oldest two, each carrying its ROWID under originalROWID.
    const p1 = await executeOperation(by("query-messages"), { input: { limit: 2 }, credential: "pw" }, ctx, auth);
    const m1 = (p1.data as { messages: { guid: string; originalROWID: number }[] }).messages;
    assert.deepEqual(
        m1.map(m => m.guid),
        ["a-old", "a-new"]
    );
    // The ROWID MUST be on the wire — without it the app cannot advance the cursor at all.
    assert.deepEqual(
        m1.map(m => m.originalROWID),
        [1, 2]
    );
    // The app advances its global cursor by MAX(originalROWID) of the page.
    const cursor = Math.max(...m1.map(m => m.originalROWID));
    assert.equal(cursor, 2);
    // Page 2: afterRowId = cursor → the next DISJOINT page (no overlap, no gap).
    const p2 = await executeOperation(
        by("query-messages"),
        { input: { afterRowId: cursor, limit: 2 }, credential: "pw" },
        ctx,
        auth
    );
    const m2 = (p2.data as { messages: { guid: string; originalROWID: number }[] }).messages;
    assert.deepEqual(
        m2.map(m => m.guid),
        ["b-old", "b-new"]
    );
    // Concatenating the pages reproduces the whole table exactly — no duplicate, no skip.
    assert.deepEqual(
        [...m1, ...m2].map(m => m.guid),
        ["a-old", "a-new", "b-old", "b-new"]
    );
});

test("query-messages from the start (no cursor) returns every message oldest-first", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(by("query-messages"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["a-old", "a-new", "b-old", "b-new"]
    );
});

test("query-messages WITH chats/handle/attachment hydrates each message (routing + sender + atts)", async () => {
    const by = ops(seedTwoChats());
    // The app passes `with` as the comma-string it sends for incremental sync.
    const r = await executeOperation(
        by("query-messages"),
        {
            input: {
                afterRowId: 0,
                with: "chats,chats.participants,handle,attachment,attributedBody",
                sort: "ASC"
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = {
        guid: string;
        chats: { guid: string }[];
        handle: { address: string } | null;
        attachments: { guid: string }[];
    };
    const msgs = (r.data as { messages: Row[] }).messages;
    assert.equal(msgs.length, 4);

    // Every message carries its chat guid (the app routes on chats[0].guid).
    const aNew = msgs.find(m => m.guid === "a-new")!;
    const bNew = msgs.find(m => m.guid === "b-new")!;
    assert.equal(aNew.chats[0]!.guid, "iMessage;-;+1111");
    assert.equal(bNew.chats[0]!.guid, "iMessage;-;+2222");

    // Sender handle resolves per message.
    assert.equal(aNew.handle!.address, "+1111");
    assert.equal(bNew.handle!.address, "+2222");

    // Attachments key per message: b-new has att-b, a-new has none (att-a is for... a-new
    // actually — msg ROWID 2 maps to attachment 1; ROWID 4 to attachment 2).
    assert.deepEqual(
        aNew.attachments.map(a => a.guid),
        ["att-a"]
    );
    assert.deepEqual(
        bNew.attachments.map(a => a.guid),
        ["att-b"]
    );
    // a-old has no attachment → requested but empty array.
    const aOld = msgs.find(m => m.guid === "a-old")!;
    assert.deepEqual(aOld.attachments, []);
});

test("query-messages limit caps the page (oldest-first)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("query-messages"),
        { input: { afterRowId: 0, limit: 2 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["a-old", "a-new"]
    );
});

test("query-messages past the last ROWID returns an empty messages array", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("query-messages"),
        { input: { afterRowId: 9999 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.deepEqual((r.data as { messages: unknown[] }).messages, []);
});

test("query-messages WITHOUT `with` omits chats/handle/attachments (byte-identical bare shape)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(by("query-messages"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: Record<string, unknown>[] }).messages;
    assert.equal(msgs.length, 4);
    for (const m of msgs) {
        assert.equal("chats" in m, false);
        assert.equal("handle" in m, false);
        assert.equal("attachments" in m, false);
        // no internal ROWID leaks onto the wire
        assert.equal("ROWID" in m, false);
    }
});

test("query-messages contains malformed reader output without logging message data", async () => {
    const db = seed();
    const canary = "MALFORMED_QUERY_MESSAGE_CANARY";
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const operation = buildReadOperations({
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: {
            queryAfter: () => [{ ROWID: Number.NaN, guid: "malformed-message", text: canary }]
        } as unknown as MessageReader
    }).find(item => item.name === "query-messages")!;
    const logs: string[] = [];
    const logger = createConsoleLogger("query-message-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    assert.ok(operation.outputSchema, "incremental message pages have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "incremental message pages publish one checked example");

    const response = await executeOperation(operation, { input: {}, credential: "pw" }, { logger }, auth);

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /query-messages.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

// ---- RCS merge (Prompt 6) ----

function rcsConv(over: Partial<RcsSidecarConversation> & { conversationID: string }): RcsSidecarConversation {
    return {
        providerEpoch: RCS_PROVIDER_EPOCH,
        type: "RCS",
        name: "",
        participants: [],
        isGroup: false,
        lastMessageSnippet: "",
        lastMessageTimestampMs: 0,
        unread: false,
        ...over
    };
}
function rcsMsg(
    over: Partial<CachedRcsSidecarMessage> & { messageID: string; conversationID: string }
): CachedRcsSidecarMessage {
    return {
        providerEpoch: RCS_PROVIDER_EPOCH,
        sender: "+1999",
        senderIsMe: false,
        text: "",
        timestampMs: 0,
        type: "RCS",
        status: "received",
        statusRaw: "",
        isOld: false,
        attachments: [],
        ...over
    };
}

/**
 * A fake cache mirroring RcsCacheStore's read semantics (conversations most-recent-first; listMessages
 * oldest→newest, most-recent `limit`, `hiddenStatuses` left out before the limit).
 */
function fakeRcsStore(convs: RcsSidecarConversation[], msgs: Record<string, CachedRcsSidecarMessage[]>): RcsReadStore {
    const sortedConvs = convs.slice().sort((a, b) => b.lastMessageTimestampMs - a.lastMessageTimestampMs);
    return {
        listConversations: () => sortedConvs,
        getConversation: id => sortedConvs.find(c => c.conversationID === id),
        listMessages: (convId, limit, hiddenStatuses = []) => {
            const all = (msgs[convId] ?? [])
                .filter(m => !hiddenStatuses.includes(m.statusRaw))
                .sort((a, b) => a.timestampMs - b.timestampMs); // oldest→newest
            return typeof limit === "number" ? all.slice(Math.max(0, all.length - limit)) : all;
        }
    };
}

function opsRcs(db: Database.Database, store: RcsReadStore, enabled = true) {
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const handleReader = new HandleReader(db, introspectTable(db, "handle"));
    const attachmentReader = new AttachmentReader(db, introspectTable(db, "attachment"));
    const messageReader = new MessageReader(db, introspectTable(db, "message"));
    const list = buildReadOperations({
        chatReader,
        handleReader,
        attachmentReader,
        messageReader,
        rcsCacheStore: store,
        rcsEnabled: () => enabled,
        rcsProviderEpoch: () => RCS_PROVIDER_EPOCH
    });
    return (name: string) => list.find(o => o.name === name)!;
}

test("get-chats merges RCS conversations AHEAD of chat.db chats, most-recent RCS first", async () => {
    const store = fakeRcsStore(
        [
            rcsConv({ conversationID: "conv-a", name: "Bob", participants: ["+1888"], lastMessageTimestampMs: 9000 }),
            rcsConv({ conversationID: "conv-b", name: "Carol", participants: ["+1999"], lastMessageTimestampMs: 5000 })
        ],
        {}
    );
    const by = opsRcs(seed(), store);
    const r = await executeOperation(by("get-chats"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const chats = (r.data as { chats: { guid: string; style: number }[] }).chats;
    // RCS (conv-a 9000 > conv-b 5000) then the 2 iMessage chats (ROWID desc).
    assert.deepEqual(
        chats.map(c => c.guid),
        [
            rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH),
            rcsChatGuid("conv-b", RCS_PROVIDER_EPOCH),
            "iMessage;+;chat99",
            "iMessage;-;+15551234567"
        ]
    );
    // The RCS single chat carries the iMessage single-chat style (45).
    assert.equal(chats[0]!.style, 45);
});

test("get-chats limit/offset page the COMBINED (RCS + iMessage) list", async () => {
    const store = fakeRcsStore(
        [
            rcsConv({ conversationID: "conv-a", lastMessageTimestampMs: 9000 }),
            rcsConv({ conversationID: "conv-b", lastMessageTimestampMs: 5000 })
        ],
        {}
    );
    const by = opsRcs(seed(), store);
    // limit 1 → the first combined row only.
    const p1 = await executeOperation(by("get-chats"), { input: { limit: 1 }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        (p1.data as { chats: { guid: string }[] }).chats.map(c => c.guid),
        [rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH)]
    );
    // offset 1, limit 2 → the next two combined rows (spanning the RCS→iMessage boundary).
    const p2 = await executeOperation(by("get-chats"), { input: { offset: 1, limit: 2 }, credential: "pw" }, ctx, auth);
    assert.deepEqual(
        (p2.data as { chats: { guid: string }[] }).chats.map(c => c.guid),
        [rcsChatGuid("conv-b", RCS_PROVIDER_EPOCH), "iMessage;+;chat99"]
    );
});

test("get-chats WITH participants/lastMessage hydrates RCS chats too", async () => {
    const store = fakeRcsStore(
        [rcsConv({ conversationID: "conv-a", name: "Bob", participants: ["+1888"], lastMessageTimestampMs: 9000 })],
        {
            "conv-a": [
                rcsMsg({
                    messageID: "m-new",
                    conversationID: "conv-a",
                    text: "hi",
                    timestampMs: 9000,
                    senderIsMe: true,
                    outboundAttempt: {
                        tempGuid: "temp-query",
                        attemptGuid: "11111111-1111-4111-8111-111111111111",
                        clientAttemptGeneration: 6
                    }
                })
            ]
        }
    );
    const by = opsRcs(seed(), store);
    const r = await executeOperation(
        by("get-chats"),
        { input: { with: ["participants", "lastMessage"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = {
        guid: string;
        participants?: { address: string; service: string }[];
        lastMessage?: {
            guid: string;
            tempGuid?: string;
            attemptGuid?: string;
            clientAttemptGeneration?: number;
        } | null;
    };
    const rcs = (r.data as { chats: Row[] }).chats.find(c => c.guid === rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH))!;
    assert.deepEqual(
        rcs.participants!.map(p => p.address),
        ["+1888"]
    );
    assert.equal(rcs.participants![0]!.service, "RCS");
    assert.equal(rcs.lastMessage!.guid, rcsMessageGuid("m-new", RCS_PROVIDER_EPOCH));
    assert.equal(rcs.lastMessage!.tempGuid, "temp-query");
    assert.equal(rcs.lastMessage!.attemptGuid, "11111111-1111-4111-8111-111111111111");
    assert.equal(rcs.lastMessage!.clientAttemptGeneration, 6);
});

test("get-chats and get-chat never use one of Google's protocol notices as the RCS preview", async () => {
    const store = fakeRcsStore(
        [rcsConv({ conversationID: "conv-a", participants: ["+1888"], lastMessageTimestampMs: 9000 })],
        {
            "conv-a": [
                rcsMsg({ messageID: "m-real", conversationID: "conv-a", text: "hello", timestampMs: 8000 }),
                rcsMsg({
                    messageID: "m-notice",
                    conversationID: "conv-a",
                    text: "Texting with Example (SMS/MMS)",
                    timestampMs: 9000,
                    senderIsMe: true,
                    statusRaw: "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"
                })
            ]
        }
    );
    const by = opsRcs(seed(), store);
    const guid = rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH);
    const list = await executeOperation(
        by("get-chats"),
        { input: { with: ["lastMessage"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(list.status, 200);
    const chats = (list.data as { chats: { guid: string; lastMessage?: { guid: string } | null }[] }).chats;
    assert.equal(chats.find(c => c.guid === guid)!.lastMessage!.guid, rcsMessageGuid("m-real", RCS_PROVIDER_EPOCH));

    const one = await executeOperation(
        by("get-chat"),
        { input: { guid, with: ["lastmessage"] }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(one.status, 200);
    const chat = (one.data as { chat: { lastMessage?: { guid: string } | null } }).chat;
    assert.equal(chat.lastMessage!.guid, rcsMessageGuid("m-real", RCS_PROVIDER_EPOCH));
});

test("get-chat-messages leaves Google's protocol notices out of RCS pages, by mautrix's one-to-one and group rules", async () => {
    const notice = (messageID: string, conversationID: string, timestampMs: number, statusRaw: string) =>
        rcsMsg({ messageID, conversationID, text: "notice", timestampMs, senderIsMe: true, statusRaw });
    const store = fakeRcsStore(
        [
            rcsConv({ conversationID: "conv-dm", lastMessageTimestampMs: 5000 }),
            rcsConv({ conversationID: "conv-group", isGroup: true, lastMessageTimestampMs: 4000 })
        ],
        {
            "conv-dm": [
                rcsMsg({ messageID: "d1", conversationID: "conv-dm", text: "one", timestampMs: 1000 }),
                notice("d-switch", "conv-dm", 2000, "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"),
                rcsMsg({ messageID: "d3", conversationID: "conv-dm", text: "three", timestampMs: 3000 }),
                notice("d-created", "conv-dm", 4000, "TOMBSTONE_ONE_ON_ONE_RCS_CREATED")
            ],
            "conv-group": [
                rcsMsg({ messageID: "g1", conversationID: "conv-group", text: "one", timestampMs: 1000 }),
                notice("g-switch", "conv-group", 2000, "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"),
                notice("g-created", "conv-group", 3000, "TOMBSTONE_RCS_GROUP_CREATED")
            ]
        }
    );
    const by = opsRcs(seed(), store);
    const page = async (conversationID: string, input: { limit?: number; offset?: number } = {}) => {
        const r = await executeOperation(
            by("get-chat-messages"),
            { input: { guid: rcsChatGuid(conversationID, RCS_PROVIDER_EPOCH), ...input }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(r.status, 200);
        return (r.data as { messages: { guid: string }[] }).messages.map(m => m.guid);
    };
    const g = (id: string) => rcsMessageGuid(id, RCS_PROVIDER_EPOCH);

    assert.deepEqual(await page("conv-dm"), [g("d3"), g("d1")], "a one-to-one chat hides both notices");
    assert.deepEqual(await page("conv-dm", { limit: 1, offset: 1 }), [g("d1")], "offset and limit count shown messages");
    assert.deepEqual(
        await page("conv-group"),
        [g("g-switch"), g("g1")],
        "a group hides only the every-chat notices, as mautrix does"
    );
});

test("get-chats contains malformed hydrated output without logging chat data", async () => {
    const canary = "MALFORMED_CHAT_PAGE_CANARY";
    const store = fakeRcsStore(
        [
            rcsConv({
                conversationID: "conv-malformed",
                participants: [{ privateCanary: canary }] as unknown as string[]
            })
        ],
        {}
    );
    const operation = opsRcs(seed(), store)("get-chats");
    const logs: string[] = [];
    const logger = createConsoleLogger("chat-page-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    assert.ok(operation.outputSchema, "chat pages have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "chat pages publish one checked example");

    const response = await executeOperation(
        operation,
        { input: { with: ["participants"] }, credential: "pw" },
        { logger },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-chats.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

test("get-chat serves an RCS;-; guid from the cache with participants", async () => {
    const store = fakeRcsStore(
        [
            rcsConv({
                conversationID: "conv-a",
                name: "Bob",
                participants: ["+1888", "+1777"],
                lastMessageTimestampMs: 9000
            })
        ],
        {}
    );
    const by = opsRcs(seed(), store);
    const r = await executeOperation(
        by("get-chat"),
        { input: { guid: rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH) }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const chat = (r.data as { chat: { guid: string; displayName: string; participants: { address: string }[] } }).chat;
    assert.equal(chat.guid, rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH));
    assert.equal(chat.displayName, "Bob");
    assert.deepEqual(
        chat.participants.map(p => p.address),
        ["+1888", "+1777"]
    );

    // Unknown RCS conversation → 404 (like a missing iMessage chat).
    const missing = await executeOperation(
        by("get-chat"),
        { input: { guid: rcsChatGuid("nope", RCS_PROVIDER_EPOCH) }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(missing.status, 404);
});

test("get-chat contains malformed dependency output without logging chat data", async () => {
    const canary = "MALFORMED_CHAT_CANARY";
    const store = fakeRcsStore(
        [
            rcsConv({
                conversationID: "conv-malformed",
                name: { privateCanary: canary } as unknown as string
            })
        ],
        {}
    );
    const operation = opsRcs(seed(), store)("get-chat");
    const logs: string[] = [];
    const logger = createConsoleLogger("chat-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    assert.ok(operation.outputSchema, "single-chat reads have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "single-chat reads publish one checked example");

    const response = await executeOperation(
        operation,
        { input: { guid: rcsChatGuid("conv-malformed", RCS_PROVIDER_EPOCH) }, credential: "pw" },
        { logger },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-chat.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

test("get-chat-messages serves an RCS;-; guid, newest-first, with attachments + sender mapped", async () => {
    const store = fakeRcsStore([rcsConv({ conversationID: "conv-a", lastMessageTimestampMs: 3000 })], {
        "conv-a": [
            rcsMsg({ messageID: "m1", conversationID: "conv-a", text: "one", timestampMs: 1000 }),
            rcsMsg({ messageID: "m2", conversationID: "conv-a", text: "two", timestampMs: 2000 }),
            rcsMsg({
                messageID: "m3",
                conversationID: "conv-a",
                text: "three",
                timestampMs: 3000,
                senderIsMe: true,
                outboundAttempt: {
                    tempGuid: "temp-page",
                    attemptGuid: "22222222-2222-4222-8222-222222222222",
                    clientAttemptGeneration: 8
                },
                attachments: [{ mediaID: "media-9", mimeType: "image/jpeg", fileName: "x.jpg" }]
            })
        ]
    });
    const by = opsRcs(seed(), store);
    const operation = by("get-chat-messages");
    const r = await executeOperation(
        operation,
        { input: { guid: rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH) }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    type Row = {
        guid: string;
        text: string;
        isFromMe: boolean;
        handle: { address: string } | null;
        attachments: { guid: string }[];
        tempGuid?: string;
        attemptGuid?: string;
        clientAttemptGeneration?: number;
    };
    const page = r.data as { messages: Row[] };
    const msgs = page.messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        [
            rcsMessageGuid("m3", RCS_PROVIDER_EPOCH),
            rcsMessageGuid("m2", RCS_PROVIDER_EPOCH),
            rcsMessageGuid("m1", RCS_PROVIDER_EPOCH)
        ]
    ); // newest first
    assert.equal(msgs[0]!.handle, null); // outbound rows correctly have no sender handle
    assert.equal(msgs[1]!.handle!.address, "+1999"); // inbound sender remains hydrated
    assert.deepEqual(
        msgs[0]!.attachments.map(a => a.guid),
        [rcsAttachmentGuid("m3", "media-9", RCS_PROVIDER_EPOCH)]
    );
    assert.equal(msgs[0]!.tempGuid, "temp-page");
    assert.equal(msgs[0]!.attemptGuid, "22222222-2222-4222-8222-222222222222");
    assert.equal(msgs[0]!.clientAttemptGeneration, 8);
    assert.equal(Object.hasOwn(msgs[0]!, "tmpID"), false);

    const partialAttempt = structuredClone(page);
    delete partialAttempt.messages[0]!.attemptGuid;
    assert.equal(operation.outputSchema.safeParse(partialAttempt).success, false);
    const inboundAttempt = structuredClone(page);
    inboundAttempt.messages[0]!.isFromMe = false;
    assert.equal(operation.outputSchema.safeParse(inboundAttempt).success, false);
    const oversizedAttempt = structuredClone(page);
    oversizedAttempt.messages[0]!.tempGuid = "é".repeat(129);
    assert.equal(operation.outputSchema.safeParse(oversizedAttempt).success, false);

    // limit + offset page the newest-first list.
    const paged = await executeOperation(
        by("get-chat-messages"),
        {
            input: { guid: rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH), offset: 1, limit: 1 },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.deepEqual(
        (paged.data as { messages: Row[] }).messages.map(m => m.guid),
        [rcsMessageGuid("m2", RCS_PROVIDER_EPOCH)]
    );
});

test("get-chat-messages contains malformed dependency output without logging message data", async () => {
    const canary = "MALFORMED_CHAT_MESSAGE_CANARY";
    const store = fakeRcsStore([rcsConv({ conversationID: "conv-a" })], {
        "conv-a": [
            rcsMsg({
                messageID: "malformed-message",
                conversationID: "conv-a",
                text: { privateCanary: canary } as unknown as string
            })
        ]
    });
    const operation = opsRcs(seed(), store)("get-chat-messages");
    const logs: string[] = [];
    const logger = createConsoleLogger("chat-message-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    assert.ok(operation.outputSchema, "chat-message pages have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "chat-message pages publish one checked example");

    const response = await executeOperation(
        operation,
        { input: { guid: rcsChatGuid("conv-a", RCS_PROVIDER_EPOCH) }, credential: "pw" },
        { logger },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-chat-messages.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

test("get-handles appends RCS participants as service:RCS, deduped by address", async () => {
    // seed() has an iMessage handle +15551234567. RCS adds +1888 (new) and +15551234567 (dup).
    const store = fakeRcsStore(
        [rcsConv({ conversationID: "conv-a", participants: ["+1888", "+15551234567"], lastMessageTimestampMs: 9000 })],
        {}
    );
    const by = opsRcs(seed(), store);
    const r = await executeOperation(by("get-handles"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const handles = (r.data as { handles: { address: string; service: string }[] }).handles;
    // iMessage handle stays; +1888 added as RCS; +15551234567 NOT duplicated.
    assert.deepEqual(
        handles.map(h => `${h.address}/${h.service}`),
        ["+15551234567/iMessage", "+1888/RCS"]
    );
});

test("REGRESSION: rcsEnabled=false leaks NO RCS — chat.db-only, byte-identical", async () => {
    const store = fakeRcsStore(
        [rcsConv({ conversationID: "conv-a", participants: ["+1888"], lastMessageTimestampMs: 9000 })],
        { "conv-a": [rcsMsg({ messageID: "m1", conversationID: "conv-a", timestampMs: 1000 })] }
    );
    const off = opsRcs(seed(), store, false); // enabled=false
    const plain = ops(seed()); // no RCS deps at all

    for (const name of ["get-chats", "get-handles"] as const) {
        const a = await executeOperation(off(name), { input: {}, credential: "pw" }, ctx, auth);
        const b = await executeOperation(plain(name), { input: {}, credential: "pw" }, ctx, auth);
        assert.deepEqual(a.data, b.data, `${name} must be identical to the chat.db-only result`);
    }
    // An RCS guid is NOT served while disabled — falls through to chat.db (404 / empty).
    assert.equal(
        (await executeOperation(off("get-chat"), { input: { guid: "RCS;-;conv-a" }, credential: "pw" }, ctx, auth))
            .status,
        404
    );
    assert.deepEqual(
        (
            await executeOperation(
                off("get-chat-messages"),
                { input: { guid: "RCS;-;conv-a" }, credential: "pw" },
                ctx,
                auth
            )
        ).data,
        { messages: [] }
    );
});

test("REGRESSION: rcsEnabled=true but EMPTY store — chat.db-only, byte-identical", async () => {
    const empty = opsRcs(seed(), fakeRcsStore([], {}), true);
    const plain = ops(seed());
    for (const name of ["get-chats", "get-handles"] as const) {
        for (const input of [{}, { limit: 1 }, { offset: 1, limit: 5 }]) {
            const a = await executeOperation(empty(name), { input, credential: "pw" }, ctx, auth);
            const b = await executeOperation(plain(name), { input, credential: "pw" }, ctx, auth);
            assert.deepEqual(a.data, b.data, `${name} ${JSON.stringify(input)} must match chat.db-only`);
        }
    }
});

test("query-messages is NEVER merged with RCS (cursor-safety) even when the bridge is active", async () => {
    const store = fakeRcsStore([rcsConv({ conversationID: "conv-a", lastMessageTimestampMs: 9000 })], {
        "conv-a": [rcsMsg({ messageID: "m1", conversationID: "conv-a", timestampMs: 9000 })]
    });
    const active = opsRcs(seedTwoChats(), store, true);
    const plain = ops(seedTwoChats());
    const a = await executeOperation(active("query-messages"), { input: {}, credential: "pw" }, ctx, auth);
    const b = await executeOperation(plain("query-messages"), { input: {}, credential: "pw" }, ctx, auth);
    assert.deepEqual(a.data, b.data); // RCS rows never appear in the incremental-sync stream
});

test("query-messages timestamp cursor (after, Unix-ms) filters via the Cocoa-epoch inverse", async () => {
    // Seed messages whose `date` is real Apple/Cocoa nanoseconds so the ms→nanos inverse
    // (unixMsToAppleNanos) round-trips. COCOA_EPOCH_UNIX_MS = 978_307_200_000.
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    const cocoa = 978_307_200_000; // Unix ms at the Cocoa epoch
    const ms = (unixMs: number): number => Math.round((unixMs - cocoa) * 1e6); // unixMsToAppleNanos
    const m = db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)");
    m.run("t1", "older", ms(cocoa + 1000)); // 1s after epoch
    m.run("t2", "newer", ms(cocoa + 5000)); // 5s after epoch
    const by = ops(db);
    // Cursor at 3s after epoch (Unix ms) → only t2 (5s) qualifies.
    const r = await executeOperation(
        by("query-messages"),
        { input: { after: cocoa + 3000 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(x => x.guid),
        ["t2"]
    );
});

test("search-messages: text LIKE filter returns only matching messages, newest-first", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(by("search-messages"), { input: { text: "old" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string; text: string }[] }).messages;
    // "a old" (date 1000) and "b old" (date 2000) match; newest-first → b-old before a-old.
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["b-old", "a-old"]
    );
});

test("search-messages-bounded: input and output stay inside the fixed global-search budget", () => {
    const operation = ops(seedTwoChats())("search-messages-bounded");
    assert.deepEqual(operation.input.parse({ text: "  cafe\u0301  " }), { text: "café" });

    for (const input of [
        { text: "x" },
        { text: "x".repeat(129) },
        { text: "valid", limit: 51 },
        { text: "valid", offset: 1 },
        { text: "valid", with: ["chats"] },
        { text: "valid", unknown: true }
    ]) {
        assert.equal(operation.input.safeParse(input).success, false, JSON.stringify(input));
    }

    const exampleMessage = (operation.examples?.[0]?.output as { messages: unknown[] }).messages[0];
    assert.ok(operation.outputSchema);
    assert.equal(
        operation.outputSchema.safeParse({ messages: Array.from({ length: 51 }, () => exampleMessage) }).success,
        false,
        "a dependency cannot make the response exceed the app's 50-row merge budget"
    );
    const message = exampleMessage as { chatGuid: string; chats: { guid: string }[] };
    const { chatGuid: _owner, ...ownerless } = message;
    for (const malformed of [
        ownerless,
        { ...message, chatGuid: "iMessage;-;conflicting-owner" },
        { ...message, chats: [...message.chats, ...message.chats] }
    ]) {
        assert.equal(operation.outputSchema.safeParse({ messages: [malformed] }).success, false);
    }
});

test("search-messages: chatGuid filter scopes to one chat (via chat_message_join)", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("search-messages"),
        { input: { chatGuid: "iMessage;-;+1111" }, credential: "pw" },
        ctx,
        auth
    );
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    // Chat 1 holds a-old + a-new only; newest-first.
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["a-new", "a-old"]
    );
});

test("search-messages: ascending sort + limit/offset page the results", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("search-messages"),
        { input: { sort: "asc", limit: 2, offset: 1 }, credential: "pw" },
        ctx,
        auth
    );
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    // All 4 ascending by date: a-old(1000), b-old(2000), a-new(3000), b-new(4000). offset 1, limit 2.
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["b-old", "a-new"]
    );
});

test("search-messages: preserves the deployed unfiltered recent-message request", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(by("search-messages"), { input: { limit: 1 }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(
        (r.data as { messages: { guid: string }[] }).messages.map(message => message.guid),
        ["b-new"]
    );
});

test("search-messages: hydration (with: handle) attaches the sender", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("search-messages"),
        { input: { chatGuid: "iMessage;-;+2222", with: ["handle"], limit: 1 }, credential: "pw" },
        ctx,
        auth
    );
    const msg = (r.data as { messages: { handle?: { address: string } }[] }).messages[0]!;
    assert.equal(msg.handle?.address, "+2222");
});

test("search-messages-bounded: returns only matching rows with mandatory chat and handle hydration", async () => {
    const by = ops(seedTwoChats());
    const r = await executeOperation(
        by("search-messages-bounded"),
        { input: { text: "old", limit: 50 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const messages = (
        r.data as {
            messages: {
                guid: string;
                chatGuid: string;
                chats: { guid: string }[];
                handle: { address: string } | null;
            }[];
        }
    ).messages;
    assert.deepEqual(
        messages.map(message => message.guid),
        ["b-old", "a-old"]
    );
    assert.deepEqual(
        messages.map(message => message.chats[0]?.guid),
        ["iMessage;-;+2222", "iMessage;-;+1111"]
    );
    assert.deepEqual(
        messages.map(message => message.handle?.address),
        ["+2222", "+1111"]
    );
    assert.ok(messages.every(message => message.chats.length === 1 && message.chatGuid === message.chats[0]?.guid));
});

test("search-messages-bounded: multi-chat membership retains the ordinary canonical owner", async () => {
    const db = seedTwoChats();
    db.prepare(
        `INSERT INTO chat_message_join(chat_id, message_id)
        SELECT chat.ROWID, message.ROWID FROM chat, message
        WHERE chat.guid = ? AND message.guid = ?`
    ).run("iMessage;-;+2222", "a-old");
    const by = ops(db);
    const bounded = await executeOperation(
        by("search-messages-bounded"),
        { input: { text: "old" }, credential: "pw" },
        ctx,
        auth
    );
    const hit = (
        bounded.data as { messages: { guid: string; chatGuid: string; chats: { guid: string }[] }[] }
    ).messages.find(message => message.guid === "a-old");
    assert.equal(hit?.chatGuid, "iMessage;-;+1111");
    assert.deepEqual(
        hit?.chats.map(chat => chat.guid),
        ["iMessage;-;+1111"]
    );
    const legacy = await executeOperation(
        by("search-messages"),
        { input: { text: "old", with: "chats" }, credential: "pw" },
        ctx,
        auth
    );
    const legacyHit = (
        legacy.data as { messages: { guid: string; chatGuid?: string; chats: { guid: string }[] }[] }
    ).messages.find(message => message.guid === "a-old");
    assert.equal(legacyHit?.chatGuid, undefined);
    assert.deepEqual(
        legacyHit?.chats.map(chat => chat.guid),
        ["iMessage;-;+1111", "iMessage;-;+2222"]
    );
});

/**
 * A 4-message fixture whose `date` values are real Apple/Cocoa nanoseconds (so the
 * before/after Unix-ms → nanos inverse round-trips), with alternating is_from_me. This
 * drives the fromMe / after / before WHERE-clause branches in MessageReader.search that
 * the other search-messages tests never touch.
 */
const COCOA_MS = 978_307_200_000; // Unix ms at the Cocoa epoch
const toAppleNanos = (unixMs: number): number => Math.round((unixMs - COCOA_MS) * 1e6);
function seedSearchDates(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    const m = db.prepare("INSERT INTO message(guid, text, date, is_from_me) VALUES (?,?,?,?)");
    m.run("s1", "one", toAppleNanos(COCOA_MS + 1000), 0); // 1s, from them
    m.run("s2", "two", toAppleNanos(COCOA_MS + 2000), 1); // 2s, from me
    m.run("s3", "three", toAppleNanos(COCOA_MS + 3000), 0); // 3s, from them
    m.run("s4", "four", toAppleNanos(COCOA_MS + 4000), 1); // 4s, from me
    return db;
}

test("search-messages: fromMe:true returns only is_from_me rows (newest-first)", async () => {
    const by = ops(seedSearchDates());
    const r = await executeOperation(by("search-messages"), { input: { fromMe: true }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string; isFromMe: boolean }[] }).messages;
    // Only the two is_from_me rows (s2, s4), newest-first, and every row is actually from me.
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["s4", "s2"]
    );
    for (const m of msgs) assert.equal(m.isFromMe, true);
});

test("search-messages: fromMe:false returns only inbound rows (guard is not a no-op)", async () => {
    const by = ops(seedSearchDates());
    const r = await executeOperation(by("search-messages"), { input: { fromMe: false }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string; isFromMe: boolean }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["s3", "s1"]
    );
    for (const m of msgs) assert.equal(m.isFromMe, false);
});

test("search-messages: after (Unix ms) scopes to date >= watermark (Cocoa-epoch inverse)", async () => {
    const by = ops(seedSearchDates());
    // 2.5s after epoch → only s3 (3s) and s4 (4s) qualify, newest-first.
    const r = await executeOperation(
        by("search-messages"),
        { input: { after: COCOA_MS + 2500 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["s4", "s3"]
    );
});

test("search-messages: before (Unix ms) scopes to date <= watermark (Cocoa-epoch inverse)", async () => {
    const by = ops(seedSearchDates());
    // 2.5s after epoch → only s1 (1s) and s2 (2s) qualify, newest-first.
    const r = await executeOperation(
        by("search-messages"),
        { input: { before: COCOA_MS + 2500 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["s2", "s1"]
    );
});

test("search-messages: before + after together bound the date window on both sides", async () => {
    const by = ops(seedSearchDates());
    // (1.5s, 3.5s) window → only s2 (2s) and s3 (3s), newest-first.
    const r = await executeOperation(
        by("search-messages"),
        { input: { after: COCOA_MS + 1500, before: COCOA_MS + 3500 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const msgs = (r.data as { messages: { guid: string }[] }).messages;
    assert.deepEqual(
        msgs.map(m => m.guid),
        ["s3", "s2"]
    );
});

test("search-messages contains malformed reader output without logging message data", async () => {
    const db = seed();
    const canary = "MALFORMED_SEARCH_MESSAGE_CANARY";
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const operation = buildReadOperations({
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: {
            search: () => [{ ROWID: Number.NaN, guid: "malformed-message", text: canary }]
        } as unknown as MessageReader
    }).find(item => item.name === "search-messages")!;
    const logs: string[] = [];
    const logger = createConsoleLogger("search-message-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    assert.ok(operation.outputSchema, "filtered message pages have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "filtered message pages publish one checked example");

    const response = await executeOperation(
        operation,
        { input: { text: "private" }, credential: "pw" },
        { logger },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /search-messages.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
});

// ---------------------------------------------------------------------------
// get-deleted-messages (R1 deletion catch-up sync)
// ---------------------------------------------------------------------------

/** seed() plus the macOS 13+ Recently-Deleted join table and a wired DeletedMessageReader. */
function deletionHarness(
    deletions: { chatId: number; messageId: number; deleteDate: number | bigint }[],
    deletionObservationStore?: DeletionObservationStore
) {
    const db = seed();
    db.exec(
        `CREATE TABLE chat_recoverable_message_join(
            chat_id INTEGER, message_id INTEGER, delete_date INTEGER, ck_sync_state INTEGER DEFAULT 0,
            PRIMARY KEY (chat_id, message_id))`
    );
    const highestMessageId = Math.max(2, ...deletions.map(deletion => deletion.messageId));
    const insertMessage = db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)");
    for (let messageId = 3; messageId <= highestMessageId; messageId += 1) {
        insertMessage.run(`m${messageId}`, `message ${messageId}`, 2000 + messageId);
    }
    const ins = db.prepare(
        "INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)"
    );
    for (const d of deletions) ins.run(d.chatId, d.messageId, d.deleteDate);
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const deletedMessageReader = new DeletedMessageReader(db);
    const list = buildReadOperations({
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader,
        deletionObservationStore
    });
    return {
        db,
        deletedMessageReader,
        operation: (name: string) => list.find(o => o.name === name)!
    };
}

function opsWithDeletions(deletions: { chatId: number; messageId: number; deleteDate: number | bigint }[]) {
    return deletionHarness(deletions).operation;
}

// Apple-nanos values kept < 2^53 so ns→ms→ns round-trips exactly in a JS double.
const DEL_NS_1 = 1_700_000_000_000_000;
const DEL_NS_2 = 1_700_000_500_000_000;
const nsToMs = (ns: number) => appleDateToUnixMs(ns, "nanoseconds")!;

test("get-deleted-messages: fixture round-trip emits MessageDeletedV1 rows (Unix ms, oldest-first)", async () => {
    const by = opsWithDeletions([
        { chatId: 1, messageId: 2, deleteDate: DEL_NS_2 },
        { chatId: 1, messageId: 1, deleteDate: DEL_NS_1 }
    ]);
    const r = await executeOperation(by("get-deleted-messages"), { input: { after: 0 }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const deleted = (r.data as { deleted: { guid: string; chatGuid: string | null; dateDeleted: number | null }[] })
        .deleted;
    assert.deepEqual(deleted, [
        { guid: "m1", chatGuid: "iMessage;-;+15551234567", dateDeleted: nsToMs(DEL_NS_1) },
        { guid: "m2", chatGuid: "iMessage;-;+15551234567", dateDeleted: nsToMs(DEL_NS_2) }
    ]);
    assert.deepEqual(Object.keys(r.data as object), ["deleted"], "legacy response shape stays exact");
});

test("get-deleted-messages: continuation emits the canonical digest-locked app/server fixture", async () => {
    const by = opsWithDeletions([
        { chatId: 1, messageId: 2, deleteDate: DEL_NS_2 },
        { chatId: 1, messageId: 1, deleteDate: DEL_NS_1 }
    ]);
    const response = await executeOperation(
        by("get-deleted-messages"),
        { input: { after: 0, continuation: "1" }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, readDeletedMessagesContinuedFixture());
});

test("get-deleted-messages: ledger opt-in emits the canonical digest-locked v2 fixture", async () => {
    const observations = createDeletionObservationStore();
    const harness = deletionHarness(
        [
            { chatId: 1, messageId: 2, deleteDate: DEL_NS_2 },
            { chatId: 1, messageId: 1, deleteDate: DEL_NS_1 }
        ],
        observations.store
    );
    const response = await executeOperation(
        harness.operation("get-deleted-messages"),
        { input: { after: 0, ledger: "1" }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, readDeletedMessagesLedgerFixture());
    assert.notEqual(decodeDeletionLedgerCursor((response.data as { cursor: string }).cursor), null);
});

test("get-deleted-messages: fixed-boundary pages share one unchanged source observation", async t => {
    const observations = createDeletionObservationStore();
    const harness = deletionHarness(Array.from({ length: 1200 }, (_, i) => ({
        chatId: 1, messageId: i + 1, deleteDate: BigInt(DEL_NS_1) + BigInt(i)
    })), observations.store);
    t.after(() => { harness.db.close(); observations.database.close(); });
    const scan = t.mock.method(harness.deletedMessageReader, "readCurrentExact");
    const operation = harness.operation("get-deleted-messages");
    let cursor: string | undefined;
    const guids = new Set<string>();
    for (;;) {
        const response = await executeOperation(operation, {
            input: cursor ? { cursor } : { ledger: 1, after: 0 }, credential: "pw"
        }, ctx, auth);
        assert.equal(response.status, 200);
        const page = response.data as { deleted: { guid: string }[]; cursor: string; hasMore: boolean };
        for (const row of page.deleted) guids.add(row.guid);
        cursor = page.cursor;
        if (!page.hasMore) break;
    }
    assert.equal(guids.size, 1200);
    assert.equal(scan.mock.callCount(), 1, "continuation must not repeat the full source scan");
});

test("get-deleted-messages: v2 observes same-date lower-ROWID and older late rows after a terminal page", async () => {
    const observations = createDeletionObservationStore();
    const harness = deletionHarness([{ chatId: 1, messageId: 3, deleteDate: DEL_NS_2 }], observations.store);
    const operation = harness.operation("get-deleted-messages");
    const first = await executeOperation(
        operation,
        { input: { after: 0, continuation: 1, ledger: 1 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(first.status, 200);
    const firstPage = first.data as { deleted: { guid: string }[]; cursor: string; hasMore: boolean };
    assert.deepEqual(
        firstPage.deleted.map(row => row.guid),
        ["m3"]
    );
    assert.equal(firstPage.hasMore, false);

    harness.db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(1, 2, DEL_NS_2);
    const sameDateLowerRow = await executeOperation(
        operation,
        { input: { after: nsToMs(DEL_NS_2), cursor: firstPage.cursor, ledger: 1 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(sameDateLowerRow.status, 200);
    const secondPage = sameDateLowerRow.data as typeof firstPage;
    assert.deepEqual(
        secondPage.deleted.map(row => row.guid),
        ["m2"]
    );
    assert.notEqual(secondPage.cursor, firstPage.cursor);

    harness.db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(1, 1, DEL_NS_1);
    const olderRow = await executeOperation(
        operation,
        { input: { after: nsToMs(DEL_NS_2), cursor: secondPage.cursor }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(olderRow.status, 200);
    const thirdPage = olderRow.data as typeof firstPage;
    assert.deepEqual(
        thirdPage.deleted.map(row => row.guid),
        ["m1"]
    );
    assert.notEqual(thirdPage.cursor, secondPage.cursor);
    assert.equal(thirdPage.hasMore, false);
});

test("get-deleted-messages: explicit ledger opt-in upgrades a persisted v1 cursor by replaying safely", async () => {
    const observations = createDeletionObservationStore();
    const harness = deletionHarness([{ chatId: 1, messageId: 1, deleteDate: DEL_NS_1 }], observations.store);
    const operation = harness.operation("get-deleted-messages");
    const oldPage = await executeOperation(
        operation,
        { input: { after: 0, continuation: 1 }, credential: "pw" },
        ctx,
        auth
    );
    const oldCursor = (oldPage.data as { cursor: string }).cursor;
    assert.notEqual(decodeDeletionCursor(oldCursor), null);

    const upgraded = await executeOperation(
        operation,
        { input: { after: nsToMs(DEL_NS_1), cursor: oldCursor, ledger: 1 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(upgraded.status, 200);
    const page = upgraded.data as { deleted: { guid: string }[]; cursor: string; hasMore: boolean };
    assert.deepEqual(
        page.deleted.map(row => row.guid),
        ["m1"]
    );
    assert.notEqual(decodeDeletionLedgerCursor(page.cursor), null);
    assert.equal(page.hasMore, false);
});

test("get-deleted-messages: a fresh v2 stream replays an older row already observed for another client", async () => {
    const observations = createDeletionObservationStore();
    observations.store.observe([{ guid: "m1", chatGuid: "iMessage;-;+15551234567", deleteDate: BigInt(DEL_NS_1) }]);
    const harness = deletionHarness([], observations.store);

    const response = await executeOperation(
        harness.operation("get-deleted-messages"),
        { input: { after: nsToMs(DEL_NS_2), continuation: 1, ledger: 1 }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 200);
    const page = response.data as { deleted: { guid: string }[]; cursor: string; hasMore: boolean };
    assert.deepEqual(
        page.deleted.map(row => row.guid),
        ["m1"]
    );
    assert.equal(page.hasMore, false);
});

test("get-deleted-messages: a failed exact ledger scan returns an error instead of a terminal cursor", async () => {
    const observations = createDeletionObservationStore();
    const harness = deletionHarness([], observations.store);
    harness.deletedMessageReader.readCurrentExact = () => {
        throw Object.assign(new Error("private source detail"), { code: "SQLITE_BUSY" });
    };

    const response = await executeOperation(
        harness.operation("get-deleted-messages"),
        { input: { after: 0, continuation: 1, ledger: 1 }, credential: "pw" },
        ctx,
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(observations.database.prepare("SELECT COUNT(*) FROM deletion_observations").pluck().get(), 0);
});

test("get-deleted-messages: continuation hard-caps a 501-row timestamp tie and retains a terminal cursor", async () => {
    const by = opsWithDeletions(
        Array.from({ length: 501 }, (_unused, index) => ({
            chatId: 1,
            messageId: index + 1,
            deleteDate: DEL_NS_1
        }))
    );
    const operation = by("get-deleted-messages");

    const first = await executeOperation(
        operation,
        { input: { after: 0, continuation: "1" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(first.status, 200);
    const firstPage = first.data as {
        deleted: { guid: string }[];
        cursor: string;
        hasMore: boolean;
    };
    assert.equal(firstPage.deleted.length, 500);
    assert.equal(firstPage.hasMore, true);
    assert.notEqual(decodeDeletionCursor(firstPage.cursor), null);

    const second = await executeOperation(
        operation,
        { input: { cursor: firstPage.cursor }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(second.status, 200);
    const secondPage = second.data as typeof firstPage;
    assert.equal(secondPage.deleted.length, 1);
    assert.equal(secondPage.hasMore, false);
    assert.notEqual(secondPage.cursor, firstPage.cursor);

    const terminal = await executeOperation(
        operation,
        { input: { cursor: secondPage.cursor }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(terminal.status, 200);
    const terminalPage = terminal.data as typeof firstPage;
    assert.deepEqual(terminalPage.deleted, []);
    assert.equal(terminalPage.hasMore, false);
    assert.equal(terminalPage.cursor, secondPage.cursor, "an empty poll preserves its durable checkpoint");

    const guids = [...firstPage.deleted, ...secondPage.deleted].map(row => row.guid);
    assert.equal(new Set(guids).size, 501);
    assert.deepEqual(
        guids,
        Array.from({ length: 501 }, (_unused, index) => `m${index + 1}`)
    );
});

test("get-deleted-messages: `after` (Unix ms) filters strictly — the watermark row itself is excluded", async () => {
    const by = opsWithDeletions([
        { chatId: 1, messageId: 1, deleteDate: DEL_NS_1 },
        { chatId: 1, messageId: 2, deleteDate: DEL_NS_2 }
    ]);
    // Watermark = the first deletion's own dateDeleted, exactly as the app would send it back.
    const r = await executeOperation(
        by("get-deleted-messages"),
        { input: { after: nsToMs(DEL_NS_1) }, credential: "pw" },
        ctx,
        auth
    );
    const deleted = (r.data as { deleted: { guid: string }[] }).deleted;
    assert.deepEqual(
        deleted.map(d => d.guid),
        ["m2"]
    );

    const continued = await executeOperation(
        by("get-deleted-messages"),
        { input: { after: nsToMs(DEL_NS_1), continuation: 1 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(continued.status, 200);
    assert.deepEqual(
        (continued.data as { deleted: { guid: string }[] }).deleted.map(d => d.guid),
        ["m2"],
        "the first continuation page keeps the legacy strict-after boundary"
    );
});

test("get-deleted-messages: disabled reader (no Recently-Deleted table) and unwired reader both -> empty", async () => {
    // seed() has NO join table, so a constructed reader self-disables.
    const db = seed();
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const base = {
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: new MessageReader(db, introspectTable(db, "message"))
    };
    for (const deps of [base, { ...base, deletedMessageReader: new DeletedMessageReader(db) }]) {
        const op = buildReadOperations(deps).find(o => o.name === "get-deleted-messages")!;
        const r = await executeOperation(op, { input: { after: 0 }, credential: "pw" }, ctx, auth);
        assert.equal(r.status, 200);
        assert.deepEqual(r.data, { deleted: [] });

        const continued = await executeOperation(
            op,
            { input: { after: 0, continuation: 1 }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(continued.status, 200);
        const page = continued.data as { deleted: unknown[]; cursor: string; hasMore: boolean };
        assert.deepEqual(page.deleted, []);
        assert.equal(page.hasMore, false);
        assert.notEqual(decodeDeletionCursor(page.cursor), null);
    }
});

test("get-deleted-messages: route auth — missing/wrong credential -> 401; missing `after` -> 400", async () => {
    const by = opsWithDeletions([{ chatId: 1, messageId: 1, deleteDate: DEL_NS_1 }]);
    assert.equal((await executeOperation(by("get-deleted-messages"), { input: { after: 0 } }, ctx, auth)).status, 401);
    assert.equal(
        (await executeOperation(by("get-deleted-messages"), { input: { after: 0 }, credential: "nope" }, ctx, auth))
            .status,
        401
    );
    assert.equal(
        (await executeOperation(by("get-deleted-messages"), { input: {}, credential: "pw" }, ctx, auth)).status,
        400
    );
    assert.equal(
        (
            await executeOperation(
                by("get-deleted-messages"),
                { input: { after: 0, cursor: "v1.not-a-canonical-cursor" }, credential: "pw" },
                ctx,
                auth
            )
        ).status,
        400
    );
});

test("get-deleted-messages: a FRACTIONAL `after` (as dateDeleted can be on the wire) is accepted, floored", async () => {
    // Real delete_date nanos are rarely ms-aligned, so the emitted dateDeleted is fractional.
    const DEL_NS_FRAC = 1_700_000_000_123_456;
    const by = opsWithDeletions([
        { chatId: 1, messageId: 1, deleteDate: DEL_NS_FRAC },
        { chatId: 1, messageId: 2, deleteDate: DEL_NS_2 }
    ]);
    // A client echoing m1's own fractional dateDeleted must not 400. The handler floors it to a
    // whole ms BELOW m1's delete_date, so the boundary row m1 re-emits alongside the genuinely
    // newer m2 — the documented never-skip trade-off.
    const after = nsToMs(DEL_NS_FRAC);
    assert.notEqual(after, Math.floor(after), "fixture must exercise a truly fractional watermark");
    const r = await executeOperation(by("get-deleted-messages"), { input: { after }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const deleted = (r.data as { deleted: { guid: string }[] }).deleted;
    assert.deepEqual(
        deleted.map(d => d.guid),
        ["m1", "m2"]
    );
});

test("get-deleted-messages publishes a strict example and contains malformed reader output", async () => {
    const db = seed();
    const chatReader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message"),
        handle: introspectTable(db, "handle")
    });
    const canary = "MALFORMED_DELETION_CANARY";
    const lines: string[] = [];
    const logger = createConsoleLogger("deleted-contract-test", {
        level: "debug",
        sink: (_level, line) => lines.push(line)
    });
    const list = buildReadOperations({
        chatReader,
        handleReader: new HandleReader(db, introspectTable(db, "handle")),
        attachmentReader: new AttachmentReader(db, introspectTable(db, "attachment")),
        messageReader: new MessageReader(db, introspectTable(db, "message")),
        deletedMessageReader: {
            enabled: true,
            readAfterMark: () => ({
                rows: [{ guid: canary, chatGuid: null, deleteDate: Number.NaN }],
                maxDeleteDate: 0
            })
        } as unknown as DeletedMessageReader
    });
    const operation = list.find(item => item.name === "get-deleted-messages")!;

    assert.ok(operation.outputSchema, "the catch-up endpoint must validate its public response");
    assert.equal(operation.examples?.length, 2, "both legacy and continuation examples validate during construction");
    const continuedExample = operation.examples![1]!.output as { cursor: string };
    assert.equal(
        operation.outputSchema.safeParse({
            deleted: Array.from({ length: 501 }, () => ({ guid: "message-guid", chatGuid: null, dateDeleted: null })),
            cursor: continuedExample.cursor,
            hasMore: true
        }).success,
        false,
        "the continuation contract rejects a reader page above its hard 500-row cap"
    );

    const response = await executeOperation(operation, { input: { after: 0 }, credential: "pw" }, { logger }, auth);
    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /get-deleted-messages.*output schema/);
    assert.ok(
        lines.every(line => !line.includes(canary)),
        "malformed response data is never logged"
    );
});
