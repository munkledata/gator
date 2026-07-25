import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";

function withStore(fn: (store: RcsCacheStore) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-"));
    try {
        fn(new RcsCacheStore(path.join(dir, "rcs.db")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Like {@link withStore}, but also hands the callback the raw db path so a test can reach past
 * the store's typed API and corrupt a column directly (to exercise defensive read-path branches). */
function withStorePath(fn: (store: RcsCacheStore, dbPath: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-"));
    const dbPath = path.join(dir, "rcs.db");
    try {
        fn(new RcsCacheStore(dbPath), dbPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const msg = (over: Partial<RcsSidecarMessage> = {}): RcsSidecarMessage => ({
    messageID: "m1",
    conversationID: "conv1",
    sender: "+1555",
    senderIsMe: true,
    text: "hi",
    timestampMs: 1000,
    type: "RCS",
    status: "sending",
    statusRaw: "OUTGOING_SENDING",
    isOld: false,
    attachments: [],
    ...over
});

test("upsertMessage is idempotent by messageID: same id twice → one row, status/text advance", () => {
    withStore(store => {
        const first = store.upsertMessage(msg({ status: "sending", text: "hi" }));
        assert.equal(first.isNew, true, "first sight of the id is a new insert");

        const second = store.upsertMessage(msg({ status: "delivered", text: "hi (edited)" }));
        assert.equal(second.isNew, false, "a re-delivery of the same id is an update");

        assert.equal(store.countMessages("conv1"), 1, "still exactly one row");
        const got = store.getMessage("m1");
        assert.equal(got?.status, "delivered", "status advanced in place");
        assert.equal(got?.text, "hi (edited)", "text updated in place");
    });
});

test("attachment MERGE: a keyless re-send of the same mediaID keeps the learned decryptionKey", () => {
    withStore(store => {
        // Frame 1: media is known WITH its decryption key.
        store.upsertMessage(
            msg({ attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png", decryptionKey: "a2V5" }] })
        );
        assert.equal(store.getAttachmentByMediaId("a1")?.decryptionKey, "a2V5");

        // Frame 2: a status re-delivery re-sends the SAME mediaID WITHOUT the key. The old wholesale
        // delete+reinsert wiped it here → the media route 404'd and the picture never loaded.
        store.upsertMessage(
            msg({ status: "delivered", attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png" }] })
        );
        assert.equal(store.getAttachmentByMediaId("a1")?.decryptionKey, "a2V5", "key preserved (COALESCE)");

        // Frame 3: a text-only frame omits attachments entirely → media must NOT be dropped.
        store.upsertMessage(msg({ status: "read", text: "seen", attachments: [] }));
        assert.equal(
            store.getAttachmentByMediaId("a1")?.decryptionKey,
            "a2V5",
            "key survived a text-only re-delivery"
        );
    });
});

test("attachment MERGE: learns a late key, adds newly-downloaded media, keeps earlier media", () => {
    withStore(store => {
        // Frame 1: mediaID a1 arrives BEFORE its key is downloaded (async sidecar decrypt).
        store.upsertMessage(msg({ attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png" }] }));
        assert.equal(store.getAttachmentByMediaId("a1")?.decryptionKey, undefined, "no key yet");

        // Frame 2: a1's key arrives AND a second media b1 has now downloaded.
        store.upsertMessage(
            msg({
                status: "delivered",
                attachments: [
                    { mediaID: "a1", mimeType: "image/png", fileName: "a.png", decryptionKey: "k1" },
                    { mediaID: "b1", mimeType: "image/jpeg", fileName: "b.jpg", sizeBytes: 42, decryptionKey: "k2" }
                ]
            })
        );
        assert.equal(store.getAttachments("m1").length, 2, "both media present (mediaIDs are stable per message)");
        assert.equal(store.getAttachmentByMediaId("a1")?.decryptionKey, "k1", "a1 key learned");
        assert.equal(store.getAttachmentByMediaId("b1")?.decryptionKey, "k2", "b1 added with key");
    });
});

test("conversations upsert + list most-recent-first; cursor round-trips", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "c1",
            type: "RCS",
            name: "A",
            participants: ["+1"],
            isGroup: false,
            lastMessageSnippet: "hey",
            lastMessageTimestampMs: 100,
            unread: true
        });
        store.upsertConversation({
            conversationID: "c2",
            type: "SMS",
            name: "B",
            participants: ["+2", "+3"],
            isGroup: true,
            lastMessageSnippet: "yo",
            lastMessageTimestampMs: 200,
            unread: false
        });
        const list = store.listConversations();
        assert.deepEqual(list.map(c => c.conversationID), ["c2", "c1"], "ordered by lastTsMs desc");
        assert.equal(list[0]?.isGroup, true);
        assert.deepEqual(list[0]?.participants, ["+2", "+3"]);

        assert.equal(store.getCursor("c1"), undefined, "no cursor before backfill");
        store.setCursor("c1", "opaque-cursor", false);
        assert.deepEqual(store.getCursor("c1"), { cursor: "opaque-cursor", backfilledComplete: false });
        store.setCursor("c1", null, true);
        assert.deepEqual(store.getCursor("c1"), { cursor: null, backfilledComplete: true });
    });
});

test("conversation read tolerates a corrupt participants_json → participants: [] (no throw)", () => {
    withStorePath((store, dbPath) => {
        store.upsertConversation({
            conversationID: "c1",
            type: "RCS",
            name: "A",
            participants: ["+1", "+2"],
            isGroup: true,
            lastMessageSnippet: "hey",
            lastMessageTimestampMs: 100,
            unread: false
        });
        assert.deepEqual(store.getConversation("c1")?.participants, ["+1", "+2"], "sanity: well-formed round-trips");

        // Corrupt the column past the typed API: unparseable JSON (hits the catch) and, for a
        // second row, valid-but-non-array JSON (hits the Array.isArray guard). Both must degrade
        // to [] rather than throw when the row is read back.
        const raw = new Database(dbPath);
        raw.prepare("UPDATE rcs_conversations SET participants_json = ? WHERE id = ?").run("{not json", "c1");
        raw.prepare(
            "INSERT INTO rcs_conversations (id, type, name, participants_json, is_group, last_ts_ms, unread) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run("c2", "RCS", "B", "{\"a\":1}", 0, 200, 0);
        raw.close();

        assert.deepEqual(
            store.getConversation("c1")?.participants,
            [],
            "unparseable participants_json falls back to [] (catch branch)"
        );
        assert.deepEqual(
            store.getConversation("c2")?.participants,
            [],
            "valid-but-non-array participants_json falls back to [] (Array.isArray guard)"
        );
        // listConversations shares the same rowToConversation mapper — it must not throw either.
        const list = store.listConversations();
        assert.deepEqual(list.find(c => c.conversationID === "c1")?.participants, []);
        assert.deepEqual(list.find(c => c.conversationID === "c2")?.participants, []);
    });
});

test("upsertMessage silently drops an attachment with no mediaID (skip guard)", () => {
    withStore(store => {
        store.upsertMessage(
            msg({
                attachments: [
                    { mediaID: "", mimeType: "image/png", fileName: "ghost.png", decryptionKey: "k" },
                    { mediaID: "real1", mimeType: "image/jpeg", fileName: "b.jpg", decryptionKey: "k2" }
                ]
            })
        );
        const stored = store.getAttachments("m1");
        assert.equal(stored.length, 1, "only the mediaID-bearing attachment is persisted");
        assert.equal(stored[0]?.mediaID, "real1");
        // The keyless/idless one must not have created a row (would be a null/empty-keyed orphan).
        assert.equal(store.getAttachmentByMediaId("")?.mediaID, undefined, "no empty-mediaID row exists");
    });
});

test("listMessages returns the most-recent N oldest→newest", () => {
    withStore(store => {
        for (let i = 1; i <= 5; i++) {
            store.upsertMessage(msg({ messageID: `m${i}`, timestampMs: i * 100 }));
        }
        const recent = store.listMessages("conv1", 3);
        assert.deepEqual(recent.map(m => m.messageID), ["m3", "m4", "m5"], "3 most recent, ascending");
    });
});
