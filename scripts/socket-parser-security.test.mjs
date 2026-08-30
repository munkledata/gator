import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Decoder } from "socket.io-parser";

function numericVersion(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    assert.ok(match, `unexpected socket.io-parser version: ${version}`);
    return match.slice(1).map(Number);
}

function atLeast(actual, minimum) {
    for (let index = 0; index < actual.length; index += 1) {
        if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
    }
    return true;
}

test("every locked Socket.IO v4 parser includes the zero-attachment memory-exhaustion fix", () => {
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    const parsers = Object.entries(lock.packages)
        .filter(([location]) => location.endsWith("node_modules/socket.io-parser"))
        .map(([, entry]) => entry.version);

    assert.ok(parsers.length > 0, "expected socket.io-parser in the npm lockfile");
    for (const version of parsers) {
        assert.ok(atLeast(numericVersion(version), [4, 2, 7]), `socket.io-parser ${version} is vulnerable`);
    }
});

test("crafted binary packets with zero attachments are rejected without emitting or buffering", () => {
    const decoder = new Decoder();
    let decoded = 0;
    decoder.on("decoded", () => {
        decoded += 1;
    });

    try {
        for (let attempt = 0; attempt < 1_000; attempt += 1) {
            assert.throws(() => decoder.add('50-["event"]'), /Illegal attachments/);
        }
        assert.equal(decoded, 0);
        assert.throws(() => decoder.add(Buffer.from("orphan binary attachment")), /not reconstructing a packet/);
    } finally {
        decoder.destroy();
    }
});
