import { test } from "node:test";
import assert from "node:assert/strict";
import { LogBuffer, bufferedConsoleSink } from "../src/core/logBuffer";

test("push evicts the oldest entries once the cap is exceeded (bounded memory)", () => {
    const buf = new LogBuffer(3, () => 0);
    for (let i = 1; i <= 5; i++) buf.push("info", `line-${i}`);
    assert.deepEqual(
        buf.recent().map(e => e.line),
        ["line-3", "line-4", "line-5"]
    );
});

test("a cap below 1 is clamped to 1 (never a zero-capacity buffer)", () => {
    const buf = new LogBuffer(0, () => 0);
    buf.push("info", "a");
    buf.push("info", "b");
    assert.deepEqual(
        buf.recent().map(e => e.line),
        ["b"]
    );
});

test("recent(limit) returns the LAST n entries; edge limits are safe", () => {
    const buf = new LogBuffer(10, () => 0);
    ["a", "b", "c"].forEach(l => buf.push("info", l));
    assert.deepEqual(buf.recent(2).map(e => e.line), ["b", "c"]);
    // Limit at/over the size returns everything; 0 and negative return nothing.
    assert.equal(buf.recent(3).length, 3);
    assert.equal(buf.recent(99).length, 3);
    assert.deepEqual(buf.recent(0), []);
    assert.deepEqual(buf.recent(-1), []);
});

test("recent returns a copy — mutating it does not corrupt the buffer", () => {
    const buf = new LogBuffer(10, () => 0);
    buf.push("info", "a");
    buf.recent().pop();
    assert.equal(buf.recent().length, 1);
});

test("text() renders ISO-timestamped, newline-joined lines via the injected clock", () => {
    let t = 0;
    const buf = new LogBuffer(10, () => (t += 1000));
    buf.push("info", "first");
    buf.push("warn", "second");
    assert.equal(buf.text(), "1970-01-01T00:00:01.000Z first\n1970-01-01T00:00:02.000Z second");
    assert.equal(buf.text(1), "1970-01-01T00:00:02.000Z second");
});

test("sink() captures level + line, so it can be wired straight into the logger", () => {
    const buf = new LogBuffer(10, () => 42);
    const sink = buf.sink();
    sink("error", "boom");
    assert.deepEqual(buf.recent(), [{ time: 42, level: "error", line: "boom" }]);
});

test("bufferedConsoleSink tees: buffers every line AND writes to the right console stream", () => {
    const buf = new LogBuffer(10, () => 0);
    const sink = bufferedConsoleSink(buf);
    const outCalls: string[] = [];
    const errCalls: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (line: string) => void outCalls.push(line);
    console.error = (line: string) => void errCalls.push(line);
    try {
        sink("info", "hello");
        sink("warn", "careful");
        sink("error", "bad");
        sink("fatal", "worse");
    } finally {
        console.log = origLog;
        console.error = origError;
    }
    assert.deepEqual(buf.recent().map(e => e.line), ["hello", "careful", "bad", "worse"]);
    assert.deepEqual(outCalls, ["hello", "careful"]);
    assert.deepEqual(errCalls, ["bad", "worse"]);
});

test("onPush streams each entry to a subscriber for the closed Electron log bridge", () => {
    const buf = new LogBuffer(10, () => 123);
    const seen: { level: string; line: string; time: number }[] = [];
    buf.onPush = e => seen.push({ level: e.level, line: e.line, time: e.time });
    buf.push("info", "hello");
    buf.push("error", "boom");
    assert.deepEqual(seen, [
        { level: "info", line: "hello", time: 123 },
        { level: "error", line: "boom", time: 123 }
    ]);
});

test("a throwing onPush subscriber never breaks logging (line is still buffered)", () => {
    const buf = new LogBuffer(10, () => 0);
    buf.onPush = () => {
        throw new Error("subscriber blew up");
    };
    assert.doesNotThrow(() => buf.push("info", "still recorded"));
    assert.deepEqual(buf.recent().map(e => e.line), ["still recorded"]);
});

test("clear removes every entry, returns the exact count, and emits no fake stream event", () => {
    const buf = new LogBuffer(10, () => 123);
    const streamed: string[] = [];
    buf.onPush = item => streamed.push(item.line);
    buf.push("info", "first");
    buf.push("warn", "second");
    streamed.length = 0;

    assert.equal(buf.clear(), 2);
    assert.deepEqual(buf.recent(), []);
    assert.deepEqual(streamed, [], "clearing does not masquerade as a newly pushed log line");
    assert.equal(buf.clear(), 0, "clearing an already-empty buffer is honest");
});
