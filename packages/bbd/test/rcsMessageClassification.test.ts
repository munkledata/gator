import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import {
    classifyRcsSidecarMessageCore,
    classifyRcsSidecarMessageCoreWithReason,
    classifyRcsSidecarReactionSnapshot
} from "../src/rcs/rcsMessageClassification";
import type { RcsSidecarReaction } from "../src/rcs/rcsTypes";

// classifyRcsSidecarReactionSnapshot checks the reaction list on each message the RCS sidecar sends
// (event-stream frames, history pages and reconciler pages) before bbd saves it. This file tests its
// rules, and the last test checks that the cache store saves and reads back each listed reaction
// list the boundary accepts.

const PRIVATE_CANARY = "PRIVATE_RCS_REACTION_CANARY_1a9c";

// Emoji are built from their code points, so this file stays plain ASCII.
const THUMBS_UP = String.fromCodePoint(0x1f44d);
const LAUGHING = String.fromCodePoint(0x1f602);
/** Thumbs up with a dark skin-tone modifier: two code points. */
const DARK_THUMBS_UP = String.fromCodePoint(0x1f44d, 0x1f3ff);
/** A family joined with zero-width joiners: five code points. */
const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);

function reaction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { sender: "+15550100000", emoji: THUMBS_UP, ...overrides };
}

/** Reaction lists the boundary accepts. */
const ACCEPTED_LISTS: [string, unknown[]][] = [
    ["one reaction", [reaction()]],
    ["an empty list", []],
    ["an empty sender and a sender with spaces", [reaction({ sender: "" }), reaction({ sender: "  peer  " })]],
    ["a skin-tone emoji and a joined emoji", [reaction({ emoji: DARK_THUMBS_UP }), reaction({ emoji: FAMILY })]],
    ["the same pair twice", [reaction(), reaction()]]
];

/** Reaction lists the boundary refuses, each with one thing wrong. The cache store does not check these again. */
const REFUSED_LISTS: [string, unknown][] = [
    ["null", null],
    ["an object", {}],
    ["a string", "not-an-array"],
    ["a null member", [null]],
    ["an array member", [[]]],
    ["a member without an emoji", [{ sender: "+15550100000" }]],
    ["a member without a sender", [{ emoji: THUMBS_UP }]],
    ["an empty emoji", [reaction({ emoji: "" })]],
    ["a numeric emoji", [reaction({ emoji: 7 })]],
    ["a numeric sender", [reaction({ sender: 7 })]],
    ["a bad member after a good one", [reaction(), reaction({ sender: 7 })]],
    ["a list with a hole", new Array(1)],
    ["a member with only inherited fields", [Object.create(reaction()) as unknown]],
    ["a member with another prototype", [Object.assign(Object.create({}), reaction()) as unknown]],
    ["a Proxy list", new Proxy([reaction()], {})]
];

test("the boundary accepts a well-formed reaction list and copies only emoji and sender", () => {
    const refused = ACCEPTED_LISTS.filter(
        ([, reactions]) => classifyRcsSidecarReactionSnapshot({ reactions }) === undefined
    ).map(([label]) => label);
    assert.deepEqual(refused, []);

    let reads = 0;
    const member = reaction({ sender: "me", emoji: LAUGHING });
    Object.defineProperty(member, "unrelated", {
        enumerable: true,
        get: () => {
            reads += 1;
            throw new Error(PRIVATE_CANARY);
        }
    });
    const reactions: unknown[] = [member];
    const snapshot = classifyRcsSidecarReactionSnapshot({ reactions });
    reactions.push(reaction());
    assert.equal(reads, 0, "the unknown field is never read");
    assert.deepEqual(snapshot, { present: true, reactions: [{ emoji: LAUGHING, sender: "me" }] });
    assert.deepEqual(classifyRcsSidecarReactionSnapshot({}), { present: false, reactions: [] }, "no list at all");
});

test("the boundary refuses a malformed reaction list", () => {
    const accepted = REFUSED_LISTS.filter(
        ([, reactions]) => classifyRcsSidecarReactionSnapshot({ reactions }) !== undefined
    ).map(([label]) => label);
    assert.deepEqual(accepted, []);
});

test("the boundary refuses a reaction accessor or Proxy without running it", () => {
    let reads = 0;
    const trap = (): never => {
        reads += 1;
        throw new Error(PRIVATE_CANARY);
    };
    const emojiAccessor = reaction();
    Object.defineProperty(emojiAccessor, "emoji", { enumerable: true, get: trap });
    const listAccessor: unknown[] = [];
    Object.defineProperty(listAccessor, "0", { enumerable: true, get: trap });
    const memberProxy = new Proxy(reaction(), { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
    const messageAccessor = {};
    Object.defineProperty(messageAccessor, "reactions", { enumerable: true, get: trap });
    const accepted = [
        { reactions: [emojiAccessor] },
        { reactions: listAccessor },
        { reactions: [memberProxy] },
        messageAccessor
    ].filter(message => classifyRcsSidecarReactionSnapshot(message) !== undefined);
    assert.equal(accepted.length, 0);
    assert.equal(reads, 0, "accessors and Proxy traps never ran");
});

test("the cache store saves and reads back each listed reaction list the boundary accepts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-reaction-list-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    // The store keeps a repeated (sender, emoji) pair once, so compare the distinct pairs.
    const pairs = (list: readonly RcsSidecarReaction[]): string[] =>
        [...new Set(list.map(item => JSON.stringify([item.sender, item.emoji])))].sort();
    try {
        // getReactions throws on a saved row it cannot read, so a list the boundary accepts but the
        // store cannot read back would break that message's reaction updates. Every list from both
        // tables is tried, so this also fails if the boundary lets through a list the store cannot keep.
        const lost: string[] = [];
        for (const [label, reactions] of [...ACCEPTED_LISTS, ...REFUSED_LISTS]) {
            const snapshot = classifyRcsSidecarReactionSnapshot({ reactions });
            if (!snapshot) continue;
            try {
                store.replaceReactions("message-1", snapshot.reactions);
                const read = pairs(store.getReactions("message-1"));
                if (JSON.stringify(read) !== JSON.stringify(pairs(snapshot.reactions))) lost.push(label);
            } catch {
                lost.push(label);
            }
        }
        assert.deepEqual(lost, []);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the message boundary names the first field that refused a frame, and nothing else changes", () => {
    const valid = {
        messageID: "m1",
        conversationID: "c1",
        sender: "me",
        senderIsMe: true,
        text: "hi",
        timestampMs: 1,
        type: "RCS",
        status: "sent",
        statusRaw: "OUTGOING_COMPLETE",
        tmpID: "tmp_000000000001",
        phoneID: "phone-A",
        isOld: false,
        attachments: [{ mediaID: "A", mimeType: "image/jpeg", fileName: "a.jpg" }]
    };
    // Exactly what 2.0.31's classifyRcsSidecarMessageCore returned for this frame.
    const accepted = classifyRcsSidecarMessageCoreWithReason(valid);
    assert.deepEqual(accepted, {
        core: {
            messageID: "m1",
            conversationID: "c1",
            sender: "me",
            senderIsMe: true,
            text: "hi",
            timestampMs: 1,
            type: "RCS",
            status: "sent",
            statusRaw: "OUTGOING_COMPLETE",
            tmpID: "tmp_000000000001",
            phoneID: "phone-A",
            isOld: false,
            attachments: [{ mediaID: "A", mimeType: "image/jpeg", fileName: "a.jpg" }]
        }
    });
    assert.deepEqual(classifyRcsSidecarMessageCore(valid), accepted.core);

    const cases: Array<[Record<string, unknown> | unknown, string]> = [
        [null, "record"],
        [{ ...valid, messageID: "" }, "messageID"],
        [{ ...valid, conversationID: 7 }, "conversationID"],
        [{ ...valid, providerEpoch: "not-an-epoch" }, "providerEpoch"],
        [{ ...valid, sender: 1 }, "sender"],
        [{ ...valid, senderIsMe: "yes" }, "senderIsMe"],
        [{ ...valid, text: null }, "text"],
        [{ ...valid, timestampMs: -1 }, "timestampMs"],
        [{ ...valid, type: "FAX" }, "type"],
        [{ ...valid, status: "queued" }, "status"],
        [{ ...valid, statusRaw: 3 }, "statusRaw"],
        [{ ...valid, tmpID: 5 }, "tmpID"],
        [{ ...valid, phoneID: "" }, "phoneID"],
        [{ ...valid, phoneID: "bad/id" }, "phoneID"],
        [{ ...valid, isOld: "no" }, "isOld"],
        [{ ...valid, attachments: "none" }, "attachments"],
        [{ ...valid, attachments: [{ mediaID: "", mimeType: "image/jpeg", fileName: "a.jpg" }] }, "attachment"]
    ];
    // An attachment entry that is an accessor, not a plain value, is refused without being read.
    const accessorAttachments: unknown[] = [];
    Object.defineProperty(accessorAttachments, 0, {
        enumerable: true,
        get: () => ({ mediaID: "A", mimeType: "image/jpeg", fileName: "a.jpg" })
    });
    cases.push([{ ...valid, attachments: accessorAttachments }, "attachment"]);
    for (const [frame, field] of cases) {
        const result = classifyRcsSidecarMessageCoreWithReason(frame);
        assert.equal(result.core, undefined, field);
        assert.equal(result.refusal, field);
        assert.equal(classifyRcsSidecarMessageCore(frame), undefined, field);
    }
    // A proxy is refused by the record check before any of its traps run. The `error` reason is a
    // safety net for a throw inside the checks; no known input reaches it.
    const throwing = new Proxy(
        {},
        {
            getOwnPropertyDescriptor: () => {
                throw new Error("boom");
            }
        }
    );
    assert.equal(classifyRcsSidecarMessageCoreWithReason(throwing).refusal, "record");
});

test("the boundary keeps a valid attachment part id, drops an invalid one, and never takes a public media id", () => {
    const frame = (attachment: Record<string, unknown>) => ({
        messageID: "m1",
        conversationID: "c1",
        sender: "me",
        senderIsMe: true,
        text: "",
        timestampMs: 1,
        type: "RCS",
        status: "sent",
        statusRaw: "OUTGOING_COMPLETE",
        isOld: false,
        attachments: [{ mediaID: "A", mimeType: "image/jpeg", fileName: "a.jpg", ...attachment }]
    });
    assert.equal(classifyRcsSidecarMessageCore(frame({ partID: "p1" }))?.attachments[0]?.partID, "p1");
    for (const bad of ["", "x".repeat(10_000), "bad\u0007part", 7, null]) {
        const classified = classifyRcsSidecarMessageCore(frame({ partID: bad }));
        assert.equal(classified?.attachments.length, 1, "the picture is kept");
        assert.equal(Object.hasOwn(classified!.attachments[0]!, "partID"), false);
    }
    assert.equal(Object.hasOwn(classifyRcsSidecarMessageCore(frame({}))!.attachments[0]!, "partID"), false);
    // Only the cache names an attachment by another media id; a frame cannot.
    const spoofed = classifyRcsSidecarMessageCore(frame({ partID: "p1", publicMediaID: "someone-else" }));
    assert.equal(Object.hasOwn(spoofed!.attachments[0]!, "publicMediaID"), false);
    // The variant that names a refusal accepts every one of these frames the same way: a part id
    // that is not valid is dropped, never a reason to refuse the frame.
    const attachments: Array<Record<string, unknown>> = [
        { partID: "p1" },
        {},
        { partID: "p1", publicMediaID: "someone-else" },
        ...["", "x".repeat(10_000), "bad\u0007part", 7, null].map(partID => ({ partID }))
    ];
    for (const attachment of attachments) {
        const withReason = classifyRcsSidecarMessageCoreWithReason(frame(attachment));
        assert.equal(withReason.refusal, undefined);
        assert.deepEqual(withReason.core, classifyRcsSidecarMessageCore(frame(attachment)));
    }
});

test("a frame with an outgoing status is ours even when the helper says it is not; nothing is made incoming", () => {
    const direction = (senderIsMe: boolean, statusRaw: string, status: string): boolean | undefined =>
        classifyRcsSidecarMessageCore({
            messageID: "m1",
            conversationID: "c1",
            sender: "+15551234567",
            senderIsMe,
            text: "hi",
            timestampMs: 1,
            type: "RCS",
            status,
            statusRaw,
            isOld: false,
            attachments: []
        })?.senderIsMe;
    // A first echo as the 2.0.32 diagnostic suggests Google sends it: IsMe unset, but an outgoing status.
    assert.equal(direction(false, "OUTGOING_YET_TO_SEND", "sending"), true);
    assert.equal(direction(false, "OUTGOING_SENDING", "sending"), true);
    assert.equal(direction(false, "OUTGOING_COMPLETE", "sent"), true);
    assert.equal(direction(false, "OUTGOING_FAILED_GENERIC", "failed"), true);
    assert.equal(direction(true, "OUTGOING_COMPLETE", "sent"), true);
    // Never demoted, and a status that is not OUTGOING_ keeps the frame's own flag.
    assert.equal(direction(false, "INCOMING_COMPLETE", "received"), false);
    assert.equal(direction(true, "INCOMING_COMPLETE", "received"), true);
    assert.equal(direction(false, "STATUS_UNKNOWN", "sent"), false);
    assert.equal(direction(false, "TOMBSTONE_PARTICIPANT_JOINED", "received"), false);
    assert.equal(direction(false, "MESSAGE_DELETED", "received"), false);
    // Only the exact prefix counts.
    assert.equal(direction(false, "outgoing_complete", "sent"), false);
    assert.equal(direction(false, "XOUTGOING_COMPLETE", "sent"), false);
    // A code the helper's library does not know arrives as its number; 1 to 99 are outgoing codes.
    assert.equal(direction(false, "23", "sent"), true);
    assert.equal(direction(false, "99", "sent"), true);
    assert.equal(direction(false, "0", "sent"), false);
    assert.equal(direction(false, "023", "sent"), false);
    assert.equal(direction(false, "100", "received"), false);
    assert.equal(direction(false, "200", "received"), false);
    assert.equal(direction(false, "300", "received"), false);
});
