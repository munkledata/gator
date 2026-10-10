import assert from "node:assert/strict";
import { test } from "node:test";
import { idempotencyFingerprint } from "../src/messaging/idempotencyFingerprint";

test("idempotency fingerprints are stable across object key order", () => {
    const first = idempotencyFingerprint("send-message", {
        text: "hello",
        metadata: { z: 2, a: [true, null] }
    });
    const second = idempotencyFingerprint("send-message", {
        metadata: { a: [true, null], z: 2 },
        text: "hello"
    });

    assert.equal(first, second);
    assert.match(first, /^[0-9a-f]{64}$/);
});

test("idempotency fingerprints separate operations and payload changes", () => {
    const base = idempotencyFingerprint("send-message", { chatGuid: "chat-a", text: "hello" });

    assert.notEqual(base, idempotencyFingerprint("new-chat", { chatGuid: "chat-a", text: "hello" }));
    assert.notEqual(base, idempotencyFingerprint("send-message", { chatGuid: "chat-b", text: "hello" }));
    assert.notEqual(base, idempotencyFingerprint("send-message", { chatGuid: "chat-a", text: "goodbye" }));
});

test("idempotency fingerprints do not confuse type-marker-shaped user objects", () => {
    assert.notEqual(
        idempotencyFingerprint("send-message", { attributedBody: undefined }),
        idempotencyFingerprint("send-message", { attributedBody: { $undefined: true } })
    );
    assert.notEqual(
        idempotencyFingerprint("send-attachment", { data: Buffer.from("abc") }),
        idempotencyFingerprint("send-attachment", { data: { $bytes: "YWJj" } })
    );
});

test("idempotency fingerprinting rejects cyclic or unsupported inputs", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    assert.throws(() => idempotencyFingerprint("send-message", cyclic), /cycle/);
    assert.throws(() => idempotencyFingerprint("send-message", new Date()), /unsupported object type/);
});

test("the canonical format is unchanged, so stored fingerprints still match retried sends", () => {
    // Pinned with the code from before the size budget. If these change, a send retried across an
    // upgrade would no longer match its stored fingerprint and would be refused instead of replayed.
    assert.equal(
        idempotencyFingerprint("send-imessage-formatted-message", {
            chatGuid: "iMessage;-;golden",
            message: "Hello",
            textFormatting: [{ start: 0, length: 5, styles: ["bold"] }],
            tempGuid: "golden-1"
        }),
        "5905af8d3a9dbd6f495c55d23265b0fbf6d05f097c1403942f6bf27bc65c0f45"
    );
    assert.equal(
        idempotencyFingerprint("send-message", {
            chatGuid: "iMessage;-;golden",
            text: 'say "hi" \\ back',
            tempGuid: "golden-2",
            mentions: [{ start: 0, length: 3, address: "golden@example.invalid" }]
        }),
        "39d137e286d5ee9e73c322f1acba03b93ceae054fb07530d612083d3b55ad22b"
    );
});

test("deeply nested input is refused quickly", () => {
    // Each nesting level re-escapes the text of the level below, so the text doubles per level:
    // 22 levels used to take about 130 ms and 240 MB, and 26 levels about 1.5 s and 1 GB.
    for (const depth of [22, 40]) {
        let value: unknown = "x";
        for (let level = 0; level < depth; level += 1) value = [value];
        const started = performance.now();
        assert.throws(() => idempotencyFingerprint("send-message", value), /too large/);
        const elapsedMs = performance.now() - started;
        // Generous, so a busy machine cannot make this flaky; the /too large/ throw is the real check.
        assert.ok(elapsedMs < 2000, `${depth} levels took ${elapsedMs.toFixed(0)} ms`);
    }
});
