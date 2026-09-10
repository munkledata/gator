import { test } from "node:test";
import assert from "node:assert/strict";
import {
    DELETION_CURSOR_MAX_LENGTH,
    SQLITE_INT64_MAX,
    decodeDeletionCursor,
    decodeDeletionLedgerCursor,
    encodeDeletionCursor,
    encodeDeletionLedgerCursor,
    type DeletionContinuation,
    type DeletionLedgerContinuation
} from "../src/api/deletionCursor";

const tokenForJson = (json: string): string => `v1.${Buffer.from(json, "utf8").toString("base64url")}`;
const tokenForBytes = (bytes: readonly number[]): string => `v1.${Buffer.from(bytes).toString("base64url")}`;
const ledgerTokenForJson = (json: string): string => `v2.${Buffer.from(json, "utf8").toString("base64url")}`;
const LEDGER_EPOCH = "00000000-0000-4000-8000-000000000001";

test("deletion cursor round-trips exact integers above JavaScript's safe range", () => {
    const value: DeletionContinuation = {
        deleteDate: 800_000_000_000_000_001n,
        messageRowId: 9_007_199_254_740_993n,
        chatRowId: SQLITE_INT64_MAX
    };

    const token = encodeDeletionCursor(value);
    assert.match(token, /^v1\.[A-Za-z0-9_-]+$/);
    assert.equal(token.includes("="), false, "the cursor is canonical unpadded base64url");
    assert.equal(
        Buffer.from(token.slice(3), "base64url").toString("utf8"),
        '[1,"800000000000000001","9007199254740993","9223372036854775807"]'
    );
    assert.deepEqual(decodeDeletionCursor(token), value);
});

test("deletion cursor accepts the all-zero boundary", () => {
    const value: DeletionContinuation = { deleteDate: 0n, messageRowId: 0n, chatRowId: 0n };
    assert.deepEqual(decodeDeletionCursor(encodeDeletionCursor(value)), value);
});

test("encoder rejects values outside unsigned SQLite INTEGER range", () => {
    const valid: DeletionContinuation = { deleteDate: 1n, messageRowId: 2n, chatRowId: 3n };
    const invalid = [
        { ...valid, deleteDate: -1n },
        { ...valid, messageRowId: SQLITE_INT64_MAX + 1n },
        { ...valid, chatRowId: 3 as unknown as bigint }
    ];
    for (const value of invalid) {
        assert.throws(() => encodeDeletionCursor(value), {
            name: "TypeError",
            message: "invalid deletion continuation"
        });
    }
});

test("decoder rejects malformed framing, base64url, UTF-8, JSON, and shape", () => {
    const malformed: Array<[string, unknown]> = [
        ["undefined", undefined],
        ["null", null],
        ["number", 1],
        ["object", {}],
        ["empty", ""],
        ["prefix only", "v1."],
        ["wrong version prefix", tokenForJson('[1,"1","2","3"]').replace(/^v1\./, "v2.")],
        ["too long", `v1.${"a".repeat(DELETION_CURSOR_MAX_LENGTH)}`],
        ["base64 padding", `${tokenForJson('[1,"1","2","3"]')}=`],
        ["base64 alphabet", "v1.ab+c"],
        ["noncanonical base64 pad bits", "v1.AB"],
        ["fatal UTF-8", tokenForBytes([0xff])],
        ["invalid JSON", tokenForJson("[")],
        ["non-array JSON", tokenForJson('{"v":1}')],
        ["short tuple", tokenForJson('[1,"1","2"]')],
        ["long tuple", tokenForJson('[1,"1","2","3","4"]')],
        ["wrong numeric version", tokenForJson('[2,"1","2","3"]')],
        ["wrong version type", tokenForJson('["1","1","2","3"]')],
        ["wrong mark type", tokenForJson('[1,1,"2","3"]')],
        ["noncanonical JSON whitespace", tokenForJson('[1, "1","2","3"]')],
        ["noncanonical JSON number spelling", tokenForJson('[1.0,"1","2","3"]')],
        ["noncanonical escaped decimal", tokenForJson('[1,"\\u0031","2","3"]')]
    ];

    for (const [name, token] of malformed) {
        assert.equal(decodeDeletionCursor(token), null, name);
    }
});

test("decoder rejects noncanonical or out-of-range unsigned decimal marks in every tuple position", () => {
    const badDecimals = ["", "-1", "+1", "01", " 1", "1 ", "1.0", "1e0", "abc", `${SQLITE_INT64_MAX + 1n}`];
    for (let index = 1; index <= 3; index += 1) {
        for (const bad of badDecimals) {
            const tuple = [1, "1", "2", "3"];
            tuple[index] = bad;
            assert.equal(decodeDeletionCursor(tokenForJson(JSON.stringify(tuple))), null, `slot ${index}: ${bad}`);
        }
    }
});

test("deletion ledger cursor round-trips its epoch, replay boundary, and exact sequence", () => {
    const value: DeletionLedgerContinuation = {
        epoch: LEDGER_EPOCH,
        historyAfterDeleteDate: null,
        historyBoundary: SQLITE_INT64_MAX,
        sequence: 9_007_199_254_740_993n
    };
    const token = encodeDeletionLedgerCursor(value);
    assert.match(token, /^v2\.[A-Za-z0-9_-]+$/);
    assert.equal(token.includes("="), false);
    assert.equal(
        Buffer.from(token.slice(3), "base64url").toString("utf8"),
        '[2,"00000000-0000-4000-8000-000000000001",null,"9223372036854775807","9007199254740993"]'
    );
    assert.deepEqual(decodeDeletionLedgerCursor(token), value);
    assert.equal(decodeDeletionCursor(token), null, "v1 decoding remains version-specific");
});

test("deletion ledger cursor rejects malformed epochs, fields, and noncanonical encodings", () => {
    const valid: DeletionLedgerContinuation = {
        epoch: LEDGER_EPOCH,
        historyAfterDeleteDate: null,
        historyBoundary: 2n,
        sequence: 1n
    };
    for (const value of [
        { ...valid, epoch: "not-an-epoch" },
        { ...valid, historyAfterDeleteDate: -1n as unknown as null },
        { ...valid, historyBoundary: SQLITE_INT64_MAX + 1n },
        { ...valid, historyBoundary: 0n },
        { ...valid, sequence: 1 as unknown as bigint }
    ]) {
        assert.throws(() => encodeDeletionLedgerCursor(value), {
            name: "TypeError",
            message: "invalid deletion ledger continuation"
        });
    }

    const malformed = [
        ledgerTokenForJson(`[2,"${LEDGER_EPOCH}",null,"2"]`),
        ledgerTokenForJson(`[2,"not-an-epoch",null,"2","1"]`),
        ledgerTokenForJson(`[2,"${LEDGER_EPOCH}","-1","2","1"]`),
        ledgerTokenForJson(`[2,"${LEDGER_EPOCH}",null,"02","1"]`),
        ledgerTokenForJson(`[2,"${LEDGER_EPOCH}",null,"2",1]`),
        ledgerTokenForJson(`[2,"${LEDGER_EPOCH}",null,"1","2"]`),
        ledgerTokenForJson(`[2, "${LEDGER_EPOCH}",null,"2","1"]`),
        encodeDeletionCursor({ deleteDate: 1n, messageRowId: 2n, chatRowId: 3n })
    ];
    for (const token of malformed) assert.equal(decodeDeletionLedgerCursor(token), null);
});
