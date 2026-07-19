import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, topFrame, fingerprintReport } from "../src/errors/fingerprint";

test("normalize strips numbers, hex, uuids, urls, and line:col positions", () => {
    assert.equal(normalize("failed at https://x/y?id=5 for user 12345"), "failed at <url> for user <n>");
    assert.equal(normalize("id 550e8400-e29b-41d4-a716-446655440000 bad"), "id <uuid> bad");
    assert.equal(normalize("ptr 0xdeadbeef at :10:20"), "ptr <hex> at :<pos>");
});

test("same logical error → same fingerprint regardless of volatile ids/positions", () => {
    const a = fingerprintReport({
        level: "error",
        message: "Cannot read x of undefined at row 5",
        stack: "at Foo (app:12:3)",
        tag: "ui"
    });
    const b = fingerprintReport({
        level: "error",
        message: "Cannot read x of undefined at row 991",
        stack: "at Foo (app:88:9)",
        tag: "ui"
    });
    assert.equal(a.fingerprint, b.fingerprint);
});

test("a different top frame → a different fingerprint", () => {
    const a = fingerprintReport({ level: "error", message: "boom", stack: "at Foo (app:1:1)" });
    const b = fingerprintReport({ level: "error", message: "boom", stack: "at Bar (app:1:1)" });
    assert.notEqual(a.fingerprint, b.fingerprint);
});

test("topFrame handles V8 and Hermes frames, and empty stacks", () => {
    assert.equal(topFrame("Error: x\n    at Foo (app.js:10:5)\n    at Bar"), normalize("at Foo (app.js:10:5)"));
    assert.equal(topFrame("Error: x\n    foo@bundle.js:1:2"), normalize("foo@bundle.js:1:2"));
    assert.equal(topFrame(undefined), "");
    assert.equal(topFrame("just a message, no frames"), "");
});

test("fingerprint is deterministic 16-hex-char id", () => {
    const a = fingerprintReport({ level: "error", message: "same", stack: "at F" });
    const b = fingerprintReport({ level: "error", message: "same", stack: "at F" });
    assert.equal(a.fingerprint, b.fingerprint);
    assert.match(a.fingerprint, /^[0-9a-f]{16}$/);
});
