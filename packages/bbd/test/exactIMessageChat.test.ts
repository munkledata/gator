import { test } from "node:test";
import assert from "node:assert/strict";
import { isExactIMessageChat, readChatRowOrThrow } from "../src/data/imessage/exactIMessageChat";

// chat.style values in Apple's chat.db. Written out here, so this test does not share a constant
// with the code it checks.
const GROUP = 43;
const DIRECT = 45;

const DIRECT_GUID = "iMessage;-;person@example.com";
const GROUP_GUID = "iMessage;+;chat-example";

const directChat = (changes: Record<string, unknown> = {}) => ({
    ROWID: 1,
    guid: DIRECT_GUID,
    service_name: "iMessage",
    style: DIRECT,
    ...changes
});
const groupChat = (changes: Record<string, unknown> = {}) => ({
    ROWID: 2,
    guid: GROUP_GUID,
    service_name: "iMessage",
    style: GROUP,
    ...changes
});

test("isExactIMessageChat accepts the exact chat for each kind that allows its style", () => {
    assert.equal(isExactIMessageChat(directChat(), DIRECT_GUID, "direct"), true);
    assert.equal(isExactIMessageChat(directChat(), DIRECT_GUID, "direct-or-group"), true);
    assert.equal(isExactIMessageChat(groupChat(), GROUP_GUID, "group"), true);
    assert.equal(isExactIMessageChat(groupChat(), GROUP_GUID, "direct-or-group"), true);
});

test("isExactIMessageChat refuses a style the kind does not allow", () => {
    assert.equal(isExactIMessageChat(directChat(), DIRECT_GUID, "group"), false);
    assert.equal(isExactIMessageChat(groupChat(), GROUP_GUID, "direct"), false);
    for (const style of [44, 0, null, undefined]) {
        for (const kind of ["direct", "group", "direct-or-group"] as const) {
            assert.equal(isExactIMessageChat(directChat({ style }), DIRECT_GUID, kind), false, `${style} ${kind}`);
        }
    }
});

test("isExactIMessageChat refuses a style that is not the number itself", () => {
    // Number() turns each of these into 45 or 43, so a check that converted the style with Number()
    // would accept them. SQLite stores "45" or 45n written into Apple's INTEGER style column as the
    // integer 45, but keeps text it cannot read as a number (such as "0x2d") as text, and a blob
    // (such as the bytes "45") as a blob, which better-sqlite3 returns as a Buffer.
    for (const style of ["45", 45n, "0x2d", Buffer.from("45")]) {
        assert.equal(isExactIMessageChat(directChat({ style }), DIRECT_GUID, "direct"), false, String(style));
        assert.equal(isExactIMessageChat(directChat({ style }), DIRECT_GUID, "direct-or-group"), false, String(style));
    }
    for (const style of ["43", 43n]) {
        assert.equal(isExactIMessageChat(groupChat({ style }), GROUP_GUID, "group"), false, String(style));
        assert.equal(isExactIMessageChat(groupChat({ style }), GROUP_GUID, "direct-or-group"), false, String(style));
    }
});

test("isExactIMessageChat refuses another guid, including one that differs only in letter case", () => {
    assert.equal(isExactIMessageChat(directChat(), "iMessage;-;other@example.com", "direct"), false);
    assert.equal(isExactIMessageChat(directChat({ guid: DIRECT_GUID.toUpperCase() }), DIRECT_GUID, "direct"), false);
    assert.equal(isExactIMessageChat(directChat(), DIRECT_GUID.toUpperCase(), "direct"), false);
});

test("isExactIMessageChat refuses a chat whose service is not exactly iMessage", () => {
    for (const service_name of ["SMS", "RCS", "imessage", undefined]) {
        assert.equal(isExactIMessageChat(directChat({ service_name }), DIRECT_GUID, "direct"), false);
    }
});

test("isExactIMessageChat refuses a missing chat", () => {
    for (const kind of ["direct", "group", "direct-or-group"] as const) {
        assert.equal(isExactIMessageChat(undefined, DIRECT_GUID, kind), false);
    }
});

test("readChatRowOrThrow returns the reader's row for the requested guid", () => {
    const row = directChat();
    // A class with a private field, like ChatReader: the method only works when it is called on
    // the reader itself.
    class Reader {
        readonly #rows = new Map<string, Record<string, unknown>>([[DIRECT_GUID, row]]);
        readonly asked: string[] = [];
        getChatByGuid(guid: string): Record<string, unknown> | undefined {
            this.asked.push(guid);
            return this.#rows.get(guid);
        }
    }
    const reader = new Reader();
    let errorsMade = 0;
    const unavailable = () => {
        errorsMade += 1;
        return new Error("unavailable");
    };

    assert.equal(readChatRowOrThrow(reader, DIRECT_GUID, unavailable), row);
    assert.equal(readChatRowOrThrow(reader, GROUP_GUID, unavailable), undefined);
    assert.deepEqual(reader.asked, [DIRECT_GUID, GROUP_GUID]);
    assert.equal(errorsMade, 0, "the error is made only when the read fails");
});

test("readChatRowOrThrow throws the given error, not the read's own, when the read fails", () => {
    const unavailable = new Error("unavailable");
    const reader = {
        getChatByGuid: (): Record<string, unknown> | undefined => {
            throw new Error("database is locked");
        }
    };
    assert.throws(
        () => readChatRowOrThrow(reader, DIRECT_GUID, () => unavailable),
        thrown => thrown === unavailable
    );
});
