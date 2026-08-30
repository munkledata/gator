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
