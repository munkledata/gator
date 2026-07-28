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

// ---- message-first conversations (the "visible in Google Messages, missing in the app" bug) ----
//
// `get-chats` serves from listConversations(), so a thread whose conversation row was never
// written is invisible no matter how many messages it has. Confirmed in production on
// 2026-07-27: conversations 221, 822 and 94 each had messages and no row — 822 being a
// first-ever text from a new number, which is exactly the reported symptom.

test("repairOrphanedConversations rebuilds a chat row for a thread that only has messages", () => {
    withStore(store => {
        // Reproduce the prod shape: messages exist, no conversation was ever upserted.
        store.upsertMessage(msg({ messageID: "o1", conversationID: "822", sender: "(302) 308-2950", senderIsMe: false, text: "Hi, is this Jeff?", timestampMs: 5000 }));
        store.upsertMessage(msg({ messageID: "o2", conversationID: "822", sender: "me", senderIsMe: true, text: "Who are you?", timestampMs: 6000 }));
        assert.equal(store.getConversation("822"), undefined, "precondition: no chat row");
        assert.equal(store.listConversations().length, 0, "so the thread is invisible to get-chats");

        const repaired = store.repairOrphanedConversations();
        assert.deepEqual(repaired, ["822"], "the repaired ids are returned so they can be logged");

        const conv = store.getConversation("822");
        assert.ok(conv, "the chat row now exists");
        assert.equal(conv?.conversationID, "822");
        // Rebuilt from the thread's own newest message...
        assert.equal(conv?.lastMessageTimestampMs, 6000);
        assert.equal(conv?.lastMessageSnippet, "Who are you?");
        // ...but the PARTICIPANT must be the counterparty, never us — otherwise the thread
        // titles itself with our own address and is useless in the inbox.
        assert.deepEqual(conv?.participants, ["(302) 308-2950"]);
        assert.equal(store.listConversations().length, 1, "and get-chats can now see it");
    });
});

test("repairOrphanedConversations is a no-op when every thread already has a chat row", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "conv1", type: "RCS", name: "Real", participants: ["+1555"],
            isGroup: false, lastMessageSnippet: "real snippet", lastMessageTimestampMs: 9999, unread: false
        });
        store.upsertMessage(msg({ conversationID: "conv1" }));
        assert.deepEqual(store.repairOrphanedConversations(), [], "nothing to repair");
        // And it must NOT clobber the real snapshot with a synthesized one.
        const conv = store.getConversation("conv1");
        assert.equal(conv?.name, "Real");
        assert.equal(conv?.lastMessageSnippet, "real snippet");
        assert.equal(conv?.lastMessageTimestampMs, 9999);
    });
});

test("repairOrphanedConversations handles a thread where every message is outbound", () => {
    withStore(store => {
        store.upsertMessage(msg({ messageID: "s1", conversationID: "94", senderIsMe: true, text: "anyone?", timestampMs: 7000 }));
        assert.deepEqual(store.repairOrphanedConversations(), ["94"]);
        const conv = store.getConversation("94");
        assert.ok(conv, "still gets a row — an unanswered thread must not vanish");
        assert.deepEqual(conv?.participants, [], "no counterparty known yet, so no bogus participant");
    });
});

// ---- Phase 2: forward-currency tables (watermarks + ingest journal) ----

test("seeding migrates an EXISTING pre-Phase-2 rcs.db exactly once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-seed-"));
    const dbPath = path.join(dir, "rcs.db");
    try {
        // Build a database the way the PRE-Phase-2 server left prod: messages and a backfill
        // cursor, and none of the forward-currency tables. This is the actual upgrade moment —
        // constructing a fresh RcsCacheStore first would mark an empty file "seeded" and test
        // nothing.
        const legacy = new Database(dbPath);
        legacy.exec(
            `CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );
             CREATE TABLE rcs_cursor (conv_id TEXT PRIMARY KEY, cursor TEXT, backfilled_complete INTEGER NOT NULL);
             INSERT INTO rcs_cursor VALUES ('a', 'legacy-cursor', 1);`
        );
        const ins = legacy.prepare(
            "INSERT INTO rcs_messages VALUES (?,?,'+1555',1,'hi',?,'RCS','sent',NULL,0)"
        );
        ins.run("100", "a", 10);
        ins.run("101", "a", 20);
        ins.run("50", "b", 5);
        legacy.close();

        const readAll = (): { journal: number; seq: number; gen: string; wm: Record<string, number> } => {
            const raw = new Database(dbPath, { readonly: true });
            const journal = (raw.prepare("SELECT COUNT(*) c FROM rcs_ingest_log").get() as { c: number }).c;
            const seqRow = raw.prepare("SELECT v FROM rcs_meta WHERE k='seq'").get() as { v: string } | undefined;
            const genRow = raw.prepare("SELECT v FROM rcs_meta WHERE k='generation'").get() as
                | { v: string }
                | undefined;
            const wm: Record<string, number> = {};
            for (const r of raw.prepare("SELECT conv_id, hw_msg_id FROM rcs_sync_state").all() as {
                conv_id: string;
                hw_msg_id: number;
            }[]) {
                wm[r.conv_id] = r.hw_msg_id;
            }
            raw.close();
            return { journal, seq: Number(seqRow?.v ?? 0), gen: genRow?.v ?? "", wm };
        };

        // THE UPGRADE: new code opens the old file.
        const first = new RcsCacheStore(dbPath);
        const seeded = readAll();
        assert.equal(seeded.journal, 3, "existing history is journalled once");
        assert.equal(seeded.seq, 3, "the counter starts at the journal head, not at 0");
        assert.ok(seeded.gen.length > 0, "a generation uuid is minted");
        assert.deepEqual(seeded.wm, { a: 101, b: 50 }, "watermark per conversation = max numeric id");
        assert.equal(first.currentSeq(), 3);
        // The pre-existing backfill cursor must survive untouched — two tables, two jobs.
        assert.deepEqual(first.getCursor("a"), { cursor: "legacy-cursor", backfilledComplete: true });

        // Re-opening must change absolutely nothing. The `seeded` marker makes this explicit
        // rather than relying on INSERT OR IGNORE, which would silently swallow a seq collision
        // for any message that reached rcs_messages without a journal entry.
        const second = new RcsCacheStore(dbPath);
        assert.deepEqual(readAll(), seeded, "re-opening must not re-seed, renumber, or re-mint");
        assert.equal(second.generation(), seeded.gen, "the generation is stable, so a client cursor stays valid");

        // A DIFFERENT file mints a DIFFERENT generation — that is the whole point of the uuid:
        // a restored or recreated rcs.db must invalidate a client's cursor, not silently reuse it.
        const other = new RcsCacheStore(path.join(dir, "other.db"));
        assert.notEqual(other.generation(), seeded.gen);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a fresh database seeds to an empty journal, not a bogus one", () => {
    withStore(store => {
        assert.equal(store.currentSeq(), 0, "nothing learned yet");
        assert.equal(store.listIngestedSince(0).length, 0);
        assert.ok(store.generation().length > 0, "but it still has an identity");
    });
});

test("bumpIngestSeq moves a message to the head without duplicating it", () => {
    withStore(store => {
        const s1 = store.bumpIngestSeq("m1");
        const s2 = store.bumpIngestSeq("m2");
        assert.equal(s1, 1);
        assert.equal(s2, 2);

        // A status change on m1 must resurface it — new information a client still needs — but
        // as a MOVE, not a second row: seq is UNIQUE, one message occupies one slot.
        const s1b = store.bumpIngestSeq("m1");
        assert.equal(s1b, 3, "re-journalling assigns a fresh head seq");
        assert.deepEqual(
            store.listIngestedSince(0),
            [
                { msgId: "m2", seq: 2 },
                { msgId: "m1", seq: 3 }
            ],
            "m1 moved to the head; it did not duplicate"
        );
        assert.equal(store.currentSeq(), 3);
    });
});

test("listIngestedSince pages forward with no gaps and no repeats", () => {
    withStore(store => {
        for (let i = 1; i <= 10; i += 1) store.bumpIngestSeq(`m${i}`);

        const seen: string[] = [];
        let cursor = 0;
        for (;;) {
            const page = store.listIngestedSince(cursor, 3);
            if (page.length === 0) break;
            for (const row of page) {
                assert.ok(row.seq > cursor, "a page must never return anything at or before the cursor");
                seen.push(row.msgId);
            }
            cursor = page[page.length - 1]!.seq;
        }
        assert.equal(seen.length, 10, "every message surfaced exactly once across the pages");
        assert.equal(new Set(seen).size, 10, "no repeats");
        assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => `m${i + 1}`), "in learn order");
    });
});

test("advanceWatermark only ever moves forward, and ignores non-numeric ids", () => {
    withStore(store => {
        store.advanceWatermark("conv1", "100", 1000);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 100);

        // An older message arriving late (a backfill page, a re-delivery) must NOT lower it —
        // a watermark that can regress silently re-opens a gap the sweep already closed.
        store.advanceWatermark("conv1", "50", 500);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 100, "watermark must not regress");
        assert.equal(store.getSyncState("conv1")?.hwTsMs, 1000, "and neither must its timestamp");

        store.advanceWatermark("conv1", "101", 2000);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 101, "a newer id advances it");

        // A non-numeric id cannot participate in an ordering, so it must be skipped rather than
        // coerced into NaN and compared.
        store.advanceWatermark("conv1", "not-a-number", 9999);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 101, "a non-numeric id changes nothing");
        assert.equal(store.getSyncState("conv1")?.hwTsMs, 2000);
    });
});

/**
 * THE ARGUMENT-ORDER TRAP. `advanceWatermark(convId, msgId, ...)` takes two strings in a row, so
 * swapping them typechecks perfectly and fails silently — I made exactly this mistake writing the
 * listener call. This pins the contract: the watermark is keyed by CONVERSATION and valued by
 * MESSAGE id, never the reverse.
 */
test("advanceWatermark keys by conversation and values by message id", () => {
    withStore(store => {
        store.advanceWatermark("conv-A", "500", 1000);
        assert.equal(store.getSyncState("conv-A")?.hwMsgId, 500, "keyed by conversation");
        assert.equal(store.getSyncState("500"), undefined, "the message id must NOT become a row key");
    });
});

test("a different phoneId resets the watermark instead of comparing incomparable ids", () => {
    withStore(store => {
        store.advanceWatermark("conv1", "9000", 1000, "phone-A");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 9000);

        // A re-pair means a whole new id space. A LOWER id under a new phone must take effect —
        // the alternative is suppressing sweeps forever under a stale, meaningless high number.
        store.advanceWatermark("conv1", "12", 2000, "phone-B");
        const st = store.getSyncState("conv1");
        assert.equal(st?.hwMsgId, 12, "a new pairing resets rather than keeping the old high-water");
        assert.equal(st?.phoneId, "phone-B");

        // …and within the new phone, monotonicity resumes.
        store.advanceWatermark("conv1", "11", 3000, "phone-B");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 12);
    });
});

test("resetWatermarksForPhone zeroes every conversation", () => {
    withStore(store => {
        store.advanceWatermark("a", "10", 1, "p1");
        store.advanceWatermark("b", "20", 2, "p1");
        store.resetWatermarksForPhone("p2");
        for (const st of store.listSyncStates()) {
            assert.equal(st.hwMsgId, 0, `${st.convId} watermark cleared`);
            assert.equal(st.phoneId, "p2");
        }
        assert.equal(store.listSyncStates().length, 2);
    });
});

test("Phase 2 does not touch rcs_cursor — the two tables stay independent", () => {
    withStore(store => {
        // The original bug was conflating "how far back have we walked" with "are we current".
        store.setCursor("conv1", "opaque-cursor", true);
        store.advanceWatermark("conv1", "999", 1000);
        store.bumpIngestSeq("999");

        const cur = store.getCursor("conv1");
        assert.equal(cur?.cursor, "opaque-cursor", "forward bookkeeping must not disturb the backfill cursor");
        assert.equal(cur?.backfilledComplete, true, "…including its completion flag");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 999);
    });
});

/**
 * PIN FOR PHASE 3, from real prod data. Seeding derives watermarks from `rcs_messages`, so a
 * conversation with a live snippet and ZERO stored messages gets NO row at all — not a row with
 * `hw_msg_id = 0`. On the prod copy that is conversations 39 and 208, which are precisely the two
 * the reconciler must repair.
 *
 * So the sweep's "never swept" test must treat a MISSING row and `hw_msg_id === 0` identically.
 * If it only checks `state.hwMsgId === 0` it will read `undefined`, skip, and the two
 * conversations this whole plan exists to recover stay empty forever.
 */
test("a conversation with no stored messages has NO sync_state row (Phase 3 must treat that as never-swept)", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "empty-conv",
            type: "RCS",
            name: "Ghost",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "a live snippet with nothing stored",
            lastMessageTimestampMs: 5000,
            unread: false
        });
        assert.equal(store.countMessages("empty-conv"), 0);
        assert.equal(
            store.getSyncState("empty-conv"),
            undefined,
            "no row — NOT a row with hwMsgId 0. `state?.hwMsgId === 0` would be false here."
        );
        // The safe predicate Phase 3 must use:
        const st = store.getSyncState("empty-conv");
        assert.equal(!st || st.hwMsgId === 0, true, "missing-or-zero is the never-swept test");
    });
});

// ---- Phase 3: sweep-side store methods ----

test("upsertMessageFromSweep can never move a message backward", () => {
    withStore(store => {
        // The live stream got there first and we know this message was READ.
        store.upsertMessage(msg({ messageID: "m1", status: "read", statusRaw: "OUTGOING_DISPLAYED", text: "hello" }));

        // A sweep page hands back a staler view — the phone's own history often lags. Applied
        // raw, the user would watch a read receipt disappear during a recovery.
        store.upsertMessageFromSweep(msg({ messageID: "m1", status: "sent", statusRaw: "OUTGOING_COMPLETE", text: "hello" }));
        const after = store.getMessage("m1");
        assert.equal(after?.status, "read", "status must not regress");
        assert.equal(after?.statusRaw, "OUTGOING_DISPLAYED", "statusRaw must travel WITH status, or the two disagree");

        // Forward movement still works.
        store.upsertMessageFromSweep(msg({ messageID: "m1", status: "failed", statusRaw: "OUTGOING_FAILED_GENERIC", text: "hello" }));
        assert.equal(store.getMessage("m1")?.status, "failed", "a genuine advance still applies");
    });
});

test("upsertMessageFromSweep never blanks stored text", () => {
    withStore(store => {
        store.upsertMessage(msg({ messageID: "m1", text: "the real content" }));
        store.upsertMessageFromSweep(msg({ messageID: "m1", text: "" }));
        assert.equal(store.getMessage("m1")?.text, "the real content", "empty incoming text must not erase it");

        // But a genuine edit does apply.
        store.upsertMessageFromSweep(msg({ messageID: "m1", text: "edited" }));
        assert.equal(store.getMessage("m1")?.text, "edited");
    });
});

test("upsertMessageFromSweep inserts a brand-new message unchanged", () => {
    withStore(store => {
        const r = store.upsertMessageFromSweep(msg({ messageID: "new1", status: "received", text: "recovered" }));
        assert.equal(r.isNew, true, "a message we never had is the whole point of a sweep");
        assert.equal(store.getMessage("new1")?.text, "recovered");
        assert.equal(store.getMessage("new1")?.status, "received");
    });
});

test("upsertMessageFromSweep keeps the attachment key-merge (a keyless page can't erase a key)", () => {
    withStore(store => {
        store.upsertMessage(
            msg({ messageID: "m1", attachments: [{ mediaID: "a1", mimeType: "image/jpeg", fileName: "p.jpg", decryptionKey: "KEY" }] })
        );
        // A sweep page re-reports the attachment with no key — the common case, since media
        // decrypts asynchronously. Delegating to upsertMessage is what preserves the COALESCE.
        store.upsertMessageFromSweep(msg({ messageID: "m1", attachments: [{ mediaID: "a1", mimeType: "image/jpeg", fileName: "p.jpg" }] }));
        assert.equal(store.getAttachments("m1")[0]?.decryptionKey, "KEY", "the learned key must survive a sweep");
    });
});

test("recordProbe records what the PHONE claims without touching what we HAVE", () => {
    withStore(store => {
        store.advanceWatermark("c1", "100", 1000, "p1");
        store.recordProbe("c1", "500", 9999, "p1");
        const st = store.getSyncState("c1");
        assert.equal(st?.convLatestId, "500", "the phone's claim is recorded");
        assert.equal(st?.convTsMs, 9999);
        assert.equal(
            st?.hwMsgId,
            100,
            "but the watermark is untouched — conflating the two would claim coverage we don't have"
        );
    });
});

test("recordProbe creates a row for a conversation we have never stored a message for", () => {
    withStore(store => {
        // Prod's conversations 39 and 208. Discovery must be able to register them.
        store.recordProbe("39", "750", 1234, "p1");
        const st = store.getSyncState("39");
        assert.equal(st?.convLatestId, "750");
        assert.equal(st?.hwMsgId, 0, "still never swept");
    });
});

test("recordSweep advances the watermark ONLY on a clean outcome", () => {
    withStore(store => {
        store.advanceWatermark("c1", "100", 1000);

        // capped: read a lot, proved nothing about contiguity → watermark frozen.
        store.recordSweep("c1", { outcome: "capped", newMax: 900, now: 5000 });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 100, "capped must not advance the watermark");
        assert.equal(store.getSyncState("c1")?.outcome, "capped");

        // error: same.
        store.recordSweep("c1", { outcome: "error", newMax: 900, now: 6000, attempts: 1, nextAttemptAt: 6000 + 30_000, error: "boom" });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 100, "error must not advance the watermark");
        assert.equal(store.getSyncState("c1")?.attempts, 1);
        assert.equal(store.getSyncState("c1")?.lastError, "boom");
        assert.equal(store.getSyncState("c1")?.nextAttemptAt, 36_000);

        // clean: now it may move.
        store.recordSweep("c1", { outcome: "clean", newMax: 900, now: 7000 });
        const st = store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 900, "only a sweep that proved contiguity moves it");
        assert.equal(st?.attempts, 0, "a clean sweep clears the failure ladder");
        assert.equal(st?.lastError, null);
        assert.equal(st?.sweptAt, 7000);
    });
});

test("recordSweep never lowers the watermark, even on a clean sweep of an old page", () => {
    withStore(store => {
        store.advanceWatermark("c1", "900", 1000);
        store.recordSweep("c1", { outcome: "clean", newMax: 100, now: 5000 });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 900, "monotonic in the SQL, not in the caller");
    });
});

test("recordSweep stamps deep_swept_at only for a deep sweep", () => {
    withStore(store => {
        store.recordSweep("c1", { outcome: "clean", newMax: 10, now: 1000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 0, "a shallow sweep must not reset the 24h backstop");

        store.recordSweep("c1", { outcome: "clean", newMax: 20, now: 2000, deep: true });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "a deep sweep does");

        // …and a later shallow sweep must not clear it.
        store.recordSweep("c1", { outcome: "clean", newMax: 30, now: 3000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "and it survives later shallow sweeps");
    });
});

// ---- regressions found by the adversarial review of Phase 3 (all previously shipping bugs) ----

/**
 * THE WATERMARK COULD MOVE BACKWARD.
 *
 * advanceWatermark's re-pair branch tested `stored <> incoming` phone id. The LIVE path passes no
 * phone id (it has none — only the reconciler polls /status), while the reconciler's recordProbe
 * stamps the real one on the same row. So `'p1' <> ''` fired the RESET branch on ordinary live
 * traffic and set the watermark unconditionally, in EITHER direction: probe stamps p1, a live
 * message id 12 arrives, and a watermark of 1600 became 12.
 *
 * An empty phone id means "the caller does not know", never "a different phone".
 */
test("an unknown phone id can never reset or lower the watermark", () => {
    withStore(store => {
        store.advanceWatermark("c1", "1600", 9000); // live path — no phone id
        store.recordProbe("c1", "1600", 9000, "p1"); // discovery stamps the real one
        assert.equal(store.getSyncState("c1")?.phoneId, "p1");

        store.advanceWatermark("c1", "12", 100); // an OLD live message
        assert.equal(store.getSyncState("c1")?.hwMsgId, 1600, "an unknown caller must not reset the watermark");
        assert.equal(store.getSyncState("c1")?.phoneId, "p1", "…nor erase the known phone id");

        // A GENUINE re-pair must still reset — the branch has to remain reachable.
        store.advanceWatermark("c1", "5", 50, "p2");
        const st = store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 5, "a different KNOWN phone is a new id space and does reset");
        assert.equal(st?.phoneId, "p2");
    });
});

/**
 * `capped` WAS A FIXPOINT. The watermark deliberately does not advance on capped, so every input
 * to the gate was identical next tick and the same full-cost walk re-issued forever — and because
 * a capped conversation never leaves the never-swept ordering class, it held a sweep slot
 * indefinitely and starved every other conversation.
 */
test("a capped sweep stores a resume cursor and a backoff; a clean sweep clears them", () => {
    withStore(store => {
        store.recordSweep("c1", {
            outcome: "capped",
            newMax: 900,
            now: 2000,
            nextAttemptAt: 2000 + 300_000,
            gapCursor: "resume-here"
        });
        const capped = store.getSyncState("c1");
        assert.equal(capped?.gapCursor, "resume-here", "the walk must be able to resume, not restart");
        assert.equal(capped?.nextAttemptAt, 302_000, "…and must not be re-issued on the very next tick");
        assert.equal(capped?.hwMsgId, 0, "the watermark still does not advance on capped");

        store.recordSweep("c1", { outcome: "clean", newMax: 900, newMaxTsMs: 55, now: 3000 });
        assert.equal(store.getSyncState("c1")?.gapCursor, null, "a completed walk clears its resume point");
    });
});

/**
 * hw_ts_ms NEVER ROSE, so the DEGRADED gate (used when the sidecar sends no latestMessageID) was
 * permanently satisfied and the conversation re-swept on every single tick, forever.
 */
test("a clean sweep raises hw_ts_ms alongside the watermark", () => {
    withStore(store => {
        store.recordSweep("c1", { outcome: "clean", newMax: 900, newMaxTsMs: 77_000, now: 1000 });
        assert.equal(store.getSyncState("c1")?.hwTsMs, 77_000, "the degraded gate's only input must move");

        // …and it is monotonic like the id.
        store.recordSweep("c1", { outcome: "clean", newMax: 1000, newMaxTsMs: 5, now: 2000 });
        assert.equal(store.getSyncState("c1")?.hwTsMs, 77_000, "never lowered by a later page with an older ts");
    });
});

/**
 * A stale sweep page could blank a timestamp — re-sorting the message to 1970, which reads as data
 * loss — or blank the sender, or flip senderIsMe so a bubble changed sides.
 */
test("upsertMessageFromSweep guards every field a partial page can degrade", () => {
    withStore(store => {
        store.upsertMessage(
            msg({ messageID: "m1", sender: "+15551234567", senderIsMe: true, text: "hi", timestampMs: 9999, status: "read", statusRaw: "OUTGOING_DISPLAYED" })
        );
        // A partial re-read: no text, no timestamp, no sender, senderIsMe absent, staler status.
        store.upsertMessageFromSweep(
            msg({ messageID: "m1", sender: "", senderIsMe: false, text: "", timestampMs: 0, status: "sent", statusRaw: "OUTGOING_COMPLETE" })
        );
        const m = store.getMessage("m1");
        assert.equal(m?.timestampMs, 9999, "a blank timestamp must not re-sort the message to 1970");
        assert.equal(m?.sender, "+15551234567", "a blank sender must not erase the stored one");
        assert.equal(m?.senderIsMe, true, "senderIsMe must not flip a bubble to the other side");
        assert.equal(m?.status, "read", "status must not regress");
        assert.equal(m?.text, "hi", "text must not be blanked");
    });
});

test("deep_swept_at is consumed only by a deep sweep that actually completed", () => {
    withStore(store => {
        // A capped deep sweep re-read nothing conclusive; burning the 24h interval on it would
        // disable the interior-hole backstop for a full day.
        store.recordSweep("c1", { outcome: "capped", newMax: 0, deep: false, now: 1000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 0);

        store.recordSweep("c1", { outcome: "clean", newMax: 10, newMaxTsMs: 1, deep: true, now: 2000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "a completed deep sweep does consume it");
    });
});
