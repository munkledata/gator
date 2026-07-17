import { test } from "node:test";
import assert from "node:assert/strict";
import { capMessagePushPayload } from "../src/serialize/pushPayloadCap";

test("leaves a normal-sized message untouched (same object reference)", () => {
    const dto = { guid: "g1", chatGuid: "c1", text: "hey, are we still on for dinner?" };
    const out = capMessagePushPayload(dto);
    assert.equal(out, dto, "small payloads pass through unchanged");
});

test("trims an over-long text and marks it truncated, preserving routing fields", () => {
    const longText = "x".repeat(6000);
    const dto = { guid: "g1", chatGuid: "iMessage;-;+15551234567", handle: { address: "+15551234567" }, text: longText };
    const out = capMessagePushPayload(dto, 2500);

    assert.equal(out.textTruncated, true, "marked truncated");
    assert.ok((out.text as string).length < longText.length, "text was shortened");
    assert.ok((out.text as string).endsWith("…"), "an ellipsis marks the cut");
    // Routing fields the app needs to place + re-fetch the message are preserved.
    assert.equal(out.guid, "g1");
    assert.equal(out.chatGuid, "iMessage;-;+15551234567");
    assert.deepEqual(out.handle, { address: "+15551234567" });
    // The whole assembled DTO now fits the byte budget.
    assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= 2500, "capped under the budget");
});

test("does not mutate the input DTO", () => {
    const dto = { guid: "g1", text: "y".repeat(6000) };
    const before = dto.text;
    capMessagePushPayload(dto, 500);
    assert.equal(dto.text, before, "input is left unchanged (pure function)");
});

test("counts UTF-8 bytes, not characters (multibyte text stays under the byte budget)", () => {
    // Emoji are 4 bytes each in UTF-8 — a char-based trim would overshoot the byte cap.
    const dto = { guid: "g1", text: "😀".repeat(2000) };
    const out = capMessagePushPayload(dto, 400);
    assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= 400, "stays under the byte budget");
});
