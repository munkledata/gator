import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import {
    decodeMessageStateCursor,
    encodeMessageStateCursor,
    type MessageStateCheckpoint
} from "../src/api/messageStateCursor";

const key = "12".repeat(32);
const position: MessageStateCheckpoint = {
    ledgerEpoch: "00000000-0000-4000-8000-000000000001",
    providerEpoch: "00000000-0000-4000-8000-000000000002",
    sequence: 9_007_199_254_740_993n,
    sequenceHash: "ab".repeat(32),
    boundary: 9_223_372_036_854_775_807n,
    boundaryHash: "cd".repeat(32)
};
function signed(value: unknown): string {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    const signature = createHmac("sha256", Buffer.from(key, "hex"))
        .update("message-state-v1.")
        .update(payload)
        .digest("base64url");
    return `ms1.${payload}.${signature}`;
}
test("cursor preserves full int64 precision and authenticates owner without disclosing its identifier", () => {
    const token = encodeMessageStateCursor("private-owner", position, key);
    assert.ok(token.length <= 2048);
    assert.deepEqual(decodeMessageStateCursor("private-owner", token, key), position);
    assert.equal(decodeMessageStateCursor("different-owner", token, key), null);
    assert.equal(decodeMessageStateCursor("private-owner", token, "34".repeat(32)), null);
    assert.equal(Buffer.from(token.split(".")[1]!, "base64url").toString().includes("private-owner"), false);
});
test("even authenticated malformed or noncanonical positions are rejected", () => {
    const ownerHash = createHash("sha256").update("owner").digest("hex");
    const valid = [
        1,
        ownerHash,
        position.ledgerEpoch,
        position.providerEpoch,
        "1",
        position.sequenceHash,
        "2",
        position.boundaryHash
    ];
    for (const [index, value] of [
        [0, 2],
        [1, "owner"],
        [2, "not-an-epoch"],
        [3, null],
        [4, 1],
        [4, "01"],
        [4, "-1"],
        [4, "3"],
        [4, "9223372036854775808"],
        [5, "ff"],
        [6, "1.5"],
        [6, "2e0"],
        [7, {}]
    ] as const) {
        const invalid: unknown[] = [...valid];
        invalid[index] = value;
        assert.equal(decodeMessageStateCursor("owner", signed(invalid), key), null, `${index}:${String(value)}`);
    }
    assert.equal(decodeMessageStateCursor("owner", signed([...valid, "extra"]), key), null);
    assert.equal(decodeMessageStateCursor("owner", signed({ value: valid }), key), null);
});
test("public parser rejects malformed encodings and oversized inputs without throwing", () => {
    const token = encodeMessageStateCursor("owner", position, key);
    for (const invalid of [
        null,
        undefined,
        {},
        42,
        "",
        token + "=",
        token.replace("ms1.", "ms2."),
        token + ".extra",
        "ms1.%%%.$$$",
        "x".repeat(2049)
    ]) {
        assert.equal(decodeMessageStateCursor("owner", invalid, key), null);
    }
});
