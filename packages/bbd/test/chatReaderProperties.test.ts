import assert from "node:assert/strict";
import { test } from "node:test";
import type DatabaseType from "better-sqlite3";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { ColumnSet } from "../src/data/imessage/schema";

const PROPERTIES_SQL = "SELECT properties FROM chat WHERE guid = @guid LIMIT 1";

function readerWith(opts: {
    chatColumns?: string[];
    row?: unknown;
    prepareError?: unknown;
    readError?: unknown;
}): { reader: ChatReader; prepareCalls: string[]; getCalls: unknown[] } {
    const prepareCalls: string[] = [];
    const getCalls: unknown[] = [];
    const db = {
        prepare(sql: string) {
            // Constructor capability probes are separate from the properties read under test.
            if (sql === "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?") {
                return {
                    get(table: string) {
                        assert.equal(table, "chat_recoverable_message_join");
                        return undefined;
                    }
                };
            }
            if (sql === 'PRAGMA table_info("message_attachment_join")') return { all: () => [] };
            prepareCalls.push(sql);
            assert.equal(sql, PROPERTIES_SQL);
            if (opts.prepareError !== undefined) throw opts.prepareError;
            return {
                get(params: unknown) {
                    getCalls.push(params);
                    if (opts.readError !== undefined) throw opts.readError;
                    return opts.row;
                }
            };
        }
    } as unknown as DatabaseType.Database;

    return {
        reader: new ChatReader(db, {
            chat: new ColumnSet(opts.chatColumns ?? ["properties"]),
            message: new ColumnSet([])
        }),
        prepareCalls,
        getCalls
    };
}

test("getPropertiesBlob propagates the exact database read failure", () => {
    for (const phase of ["prepare", "read"] as const) {
        const sentinel = new Error(`SQLITE_IOERR /private/chat.db token=properties-${phase}-canary`);
        const { reader, prepareCalls, getCalls } = readerWith({
            ...(phase === "prepare" ? { prepareError: sentinel } : { readError: sentinel })
        });

        assert.throws(
            () => reader.getPropertiesBlob("iMessage;+;private-guid-canary"),
            error => error === sentinel
        );
        assert.deepEqual(prepareCalls, [PROPERTIES_SQL]);
        assert.deepEqual(getCalls, phase === "prepare" ? [] : [{ guid: "iMessage;+;private-guid-canary" }]);
    }
});

test("getPropertiesBlob does not query schemas without the properties column", () => {
    const { reader, prepareCalls, getCalls } = readerWith({ chatColumns: ["guid"] });

    assert.equal(reader.getPropertiesBlob("missing-column-chat"), null);
    assert.deepEqual(prepareCalls, []);
    assert.deepEqual(getCalls, []);
});

test("getPropertiesBlob preserves ordinary absence and non-blob compatibility", () => {
    for (const row of [undefined, {}, { properties: null }, { properties: "not-a-blob" }, { properties: 42 }]) {
        const { reader, prepareCalls, getCalls } = readerWith({ row });
        assert.equal(reader.getPropertiesBlob("ordinary-chat"), null);
        assert.deepEqual(prepareCalls, [PROPERTIES_SQL]);
        assert.deepEqual(getCalls, [{ guid: "ordinary-chat" }]);
    }
});

test("getPropertiesBlob returns the exact Buffer from the database", () => {
    const properties = Buffer.from("properties-bytes");
    const { reader, prepareCalls, getCalls } = readerWith({ row: { properties } });

    assert.equal(reader.getPropertiesBlob("buffer-chat"), properties);
    assert.deepEqual(prepareCalls, [PROPERTIES_SQL]);
    assert.deepEqual(getCalls, [{ guid: "buffer-chat" }]);
});
