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

test("counts JSON escapes when trimming quote, backslash, and newline-heavy text", () => {
    const maxBytes = 128;
    const dto = { guid: "g1", text: ['"', "\\", "\n"].join("").repeat(1000) };
    const skeleton = { ...dto, text: "", textTruncated: true };
    assert.ok(Buffer.byteLength(JSON.stringify(skeleton), "utf8") <= maxBytes, "non-text fields fit the cap");

    const out = capMessagePushPayload(dto, maxBytes);
    assert.equal(out.textTruncated, true);
    assert.ok((out.text as string).endsWith("…"));
    assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") <= maxBytes, "JSON-serialized output stays under the cap");
});

test("drops text entirely (no ellipsis) when the non-text fields alone blow the budget", () => {
    // The routing fields (a pathologically long guid) already exceed maxBytes, so there is
    // zero byte budget left for text: it must be emptied, and NOT get a dangling ellipsis.
    const dto = { guid: "z".repeat(3000), chatGuid: "c1", text: "hey, are we still on for dinner?" };
    const out = capMessagePushPayload(dto, 100);

    assert.equal(out.text, "", "text is emptied, not just shortened");
    assert.equal(out.textTruncated, true, "still marked truncated");
    assert.ok(!(out.text as string).endsWith("…"), "no trailing ellipsis when nothing survived");
    // Routing fields are still preserved even in this degenerate case.
    assert.equal(out.guid, "z".repeat(3000));
    assert.equal(out.chatGuid, "c1");
    // Documented reality: when the skeleton alone is over budget the output CANNOT fit maxBytes —
    // emptying text is the best the function can do; it does not (and cannot) drop routing fields.
    assert.ok(Buffer.byteLength(JSON.stringify(out), "utf8") > 100, "still over budget — skeleton alone exceeds it");
});

test("handles an over-budget DTO whose text is missing / non-string without throwing", () => {
    // text is a number here — the `typeof === "string"` guard must take the else branch and
    // treat it as empty rather than crashing on string iteration.
    const dto = { guid: "z".repeat(3000), chatGuid: "c1", text: 42 };
    const out = capMessagePushPayload(dto, 100);

    assert.equal(out.text, "", "non-string text collapses to empty");
    assert.equal(out.textTruncated, true, "marked truncated");
    assert.equal(out.guid, "z".repeat(3000), "routing fields preserved");

    // Same for a DTO with no text field at all.
    const noText = { guid: "z".repeat(3000), chatGuid: "c1" };
    const out2 = capMessagePushPayload(noText, 100);
    assert.equal((out2 as { text?: string }).text, "", "absent text yields empty text");
    assert.equal(out2.textTruncated, true, "marked truncated");
});
