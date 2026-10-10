import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, topFrame, fingerprintReport } from "../src/errors/fingerprint";

test("normalize strips numbers, hex, uuids, urls, and line:col positions", () => {
    assert.equal(normalize("failed at https://x/y?id=5 for user 12345"), "failed at <url> for user <n>");
    assert.equal(normalize("id 550e8400-e29b-41d4-a716-446655440000 bad"), "id <uuid> bad");
    assert.equal(normalize("ptr 0xdeadbeef at :10:20"), "ptr <hex> at :<pos>");
    // A bare long hex token (e.g. a sha) is normalized by a rule distinct from the 0x-prefixed one.
    assert.equal(normalize("blob deadbeefdeadbeef01 end"), "blob <hex> end");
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

test("a different level or tag → a different fingerprint", () => {
    const err = fingerprintReport({ level: "error", tag: "ui", message: "x", stack: "at F" });
    const warn = fingerprintReport({ level: "warn", tag: "ui", message: "x", stack: "at F" });
    assert.notEqual(err.fingerprint, warn.fingerprint);

    const tagUi = fingerprintReport({ level: "error", tag: "ui", message: "x", stack: "at F" });
    const tagNet = fingerprintReport({ level: "error", tag: "net", message: "x", stack: "at F" });
    assert.notEqual(tagUi.fingerprint, tagNet.fingerprint);
});

test("topFrame handles V8 and Hermes frames, and empty stacks", () => {
    // Pin against fixed literals so a normalize regression is caught here too (not just self-consistency).
    assert.equal(topFrame("Error: x\n    at Foo (app.js:10:5)\n    at Bar"), "at Foo (app.js:<pos>)");
    assert.equal(topFrame("Error: x\n    foo@bundle.js:1:2"), "foo@bundle.js:<pos>");
    assert.equal(topFrame(undefined), "");
    assert.equal(topFrame("just a message, no frames"), "");
});

test("email addresses in stack headers are not mistaken for Hermes frames", () => {
    const alice = fingerprintReport({
        level: "error",
        message: "delivery failed",
        stack: "Error for alice@example.com\n    at deliver (app.js:10:5)"
    });
    const bob = fingerprintReport({
        level: "error",
        message: "delivery failed",
        stack: "Error for bob@example.com\n    at deliver (app.js:99:8)"
    });

    assert.equal(alice.topFrame, "at deliver (app.js:<pos>)");
    assert.equal(bob.topFrame, "at deliver (app.js:<pos>)");
    assert.equal(alice.fingerprint, bob.fingerprint);
});

test("fingerprint is deterministic 16-hex-char id", () => {
    const a = fingerprintReport({ level: "error", message: "same", stack: "at F" });
    const b = fingerprintReport({ level: "error", message: "same", stack: "at F" });
    assert.equal(a.fingerprint, b.fingerprint);
    assert.match(a.fingerprint, /^[0-9a-f]{16}$/);
});

test("topFrame stays fast on a long line of @ characters", () => {
    // The old Hermes-frame regex retried every way of splitting such a line: 2,000 '@' took about 4 s.
    const started = performance.now();
    assert.equal(topFrame("@".repeat(2_000)), "");
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 100, `topFrame took ${elapsedMs.toFixed(0)} ms`);
});

test("Hermes frame detection matches the old regex", () => {
    // The old pattern is kept here only as an oracle: the linear check must give the same answers.
    const OLD = /\S+@\S+:\d+:\d+$/;
    const alphabet = ["a", "@", ":", "1", " ", "\t", "\u00a0"];
    let checked = 0;
    const visit = (line: string): void => {
        if (line.trim() !== "") {
            assert.equal(topFrame(line) !== "", OLD.test(line.trim()), JSON.stringify(line));
            checked += 1;
        }
        if (line.length < 6) for (const character of alphabet) visit(line + character);
    };
    visit("");
    assert.ok(checked > 100_000, "every string of up to 6 characters is checked");
});
