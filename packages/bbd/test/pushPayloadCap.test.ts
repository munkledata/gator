import { test } from "node:test";
import assert from "node:assert/strict";
import { capMessagePushPayload } from "../src/serialize/pushPayloadCap";
import { photoMessageDto } from "./fixtures/photoMessage";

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

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** A formatted message repeats its whole body in attributedBody[0].string (see messageSerializer). */
function formattedMessage(length: number) {
    const body = "x".repeat(length);
    return {
        guid: "g1",
        chatGuid: "iMessage;-;+15551234567",
        text: body,
        attributedBody: [{ string: body, runs: [{ range: [0, length], attributes: { bold: true } }] }]
    };
}

test("a formatted message drops its formatted copy first and keeps its full text when that is enough", () => {
    const dto = formattedMessage(1200);
    const out = capMessagePushPayload(dto);

    assert.ok(bytes(out) <= 2500, "fits the default budget");
    assert.equal(out.attributedBody, undefined, "the formatted copy is dropped");
    assert.equal(out.textTruncated, true, "the phone is told to fetch the full message");
    assert.equal(out.text, dto.text, "the plain text is not cut");
    assert.ok(dto.attributedBody, "the input keeps its formatted copy");
});

test("a long formatted message keeps a shortened text instead of an empty one", () => {
    const out = capMessagePushPayload(formattedMessage(3000));

    assert.ok(bytes(out) <= 2500, "fits the default budget");
    assert.equal(out.attributedBody, undefined, "the formatted copy is dropped");
    assert.ok(out.text.length > 0, "some text survives for the notification");
    assert.ok(out.text.endsWith("…"), "an ellipsis marks the cut");
    assert.equal(out.textTruncated, true);
    assert.equal(out.guid, "g1");
});

test("'drop' empties an over-long text instead of cutting it", () => {
    const dto = { guid: "g1", chatGuid: "c1", text: "x".repeat(6000) };
    const out = capMessagePushPayload(dto, 2500, "drop");

    assert.equal(out.text, "", "an update's text is emptied, never cut");
    assert.equal(out.textTruncated, true);
    assert.ok(bytes(out) <= 2500, "fits the budget");
});

test("'drop' leaves out the edit date of a long edit but keeps its receipts", () => {
    // The phone clears an old formatted copy only when an edit arrives with its text and a newer
    // dateEdited, so it must never store the new edit date without the edited text.
    const dto = {
        guid: "g1",
        chatGuid: "c1",
        text: "n".repeat(3000),
        dateDelivered: 3,
        dateRead: 4,
        dateEdited: 2,
        messageSummaryInfo: { editedParts: { 0: [{ date: 1, text: "o".repeat(3000) }] } }
    };
    const out = capMessagePushPayload(dto, 2500, "drop");

    assert.equal(out.text, "", "the long edited text is emptied");
    assert.equal(out.dateEdited, undefined, "no edit date without the edited text");
    assert.equal(out.guid, "g1");
    assert.equal(out.dateDelivered, 3, "the receipts still arrive");
    assert.equal(out.dateRead, 4);
    assert.equal(out.textTruncated, true);
    assert.equal(dto.dateEdited, 2, "the input keeps its edit date");
    assert.ok(bytes(out) <= 2500, "fits the budget");
});

test("a long edit history is dropped while a short text is kept", () => {
    const dto = {
        guid: "g1",
        chatGuid: "c1",
        text: "the edited text",
        dateEdited: 2,
        messageSummaryInfo: { editedParts: { 0: [{ date: 1, text: "y".repeat(3000) }] } }
    };
    const out = capMessagePushPayload(dto);

    assert.equal(out.messageSummaryInfo, undefined, "the edit history is left for the phone to fetch");
    assert.equal(out.text, "the edited text");
    assert.equal(out.dateEdited, 2, "the edit marker stays");
    assert.equal(out.textTruncated, true);
    assert.ok(bytes(out) <= 2500);
});

test("an unsent message keeps its summary and text even when it stays over budget", () => {
    // The phone reads messageSummaryInfo.retractedParts to show which part was unsent.
    const dto = {
        guid: "g1",
        chatGuid: "c1",
        text: "the part that was kept",
        dateRetracted: 5,
        messageSummaryInfo: {
            editedParts: { 1: [{ date: 1, text: "y".repeat(3000) }] },
            retractedParts: [0]
        }
    };
    const out = capMessagePushPayload(dto);

    assert.deepEqual(out.messageSummaryInfo, dto.messageSummaryInfo, "the unsend evidence stays");
    assert.equal(out.text, "the part that was kept", "the text of an unsent message is never touched");
    assert.equal(out.textTruncated, true);
});

test("dropping the content copies keeps chats, the handle and the attachments when that is enough", () => {
    const dto = {
        ...formattedMessage(1200),
        chats: [{ guid: "iMessage;-;+15551234567", participants: [{ address: "+15551234567" }] }],
        handle: { address: "+15551234567" },
        attachments: [{ guid: "a1", transferName: "photo.jpg" }],
        payloadData: { url: "https://example.com", title: "z".repeat(500) }
    };
    const out = capMessagePushPayload(dto);

    assert.equal(out.payloadData, undefined, "the link preview is left for the phone to fetch");
    assert.deepEqual(out.chats, dto.chats);
    assert.deepEqual(out.handle, dto.handle);
    assert.deepEqual(out.attachments, dto.attachments);
    assert.equal(out.text, dto.text, "the text is not cut");
    assert.ok(bytes(out) <= 2500);
});

for (const count of [10, 30]) {
    for (const caption of ["Photos from the weekend 🌲", null]) {
        test(`a message with ${count} photos ${caption ? "and a caption " : ""}fits by leaving out its attachment list`, () => {
            const dto = photoMessageDto(count, caption);
            assert.ok(bytes(dto) > 2500, `control: ${count} photos alone are over the budget (${bytes(dto)} bytes)`);
            const out = capMessagePushPayload(dto);

            assert.ok(bytes(out) <= 2500, `fits the budget (${bytes(out)} bytes)`);
            assert.equal("attachments" in out, false, "the key is left out, never sent as an empty list");
            assert.equal(out.text, dto["text"], "the text and caption are kept whole");
            assert.equal(out.textTruncated, true, "the phone fetches the full message");
            assert.equal(out.guid, dto["guid"]);
            assert.equal(out.chatGuid, dto["chatGuid"]);
            assert.deepEqual(out.chats, dto["chats"]);
            assert.deepEqual(out.handle, dto["handle"]);
            assert.equal((dto["attachments"] as unknown[]).length, count, "the input keeps its list");
        });
    }
}

test("an update with many photos leaves out the list and keeps its short text and edit date", () => {
    const dto: Record<string, unknown> = { ...photoMessageDto(12, "fixed the caption"), dateEdited: 2 };
    const out = capMessagePushPayload(dto, 2500, "drop");

    assert.ok(bytes(out) <= 2500);
    assert.equal("attachments" in out, false, "the phone keeps its stored list");
    assert.equal(out.text, dto.text, "the edited text survives");
    assert.equal(out.dateEdited, 2, "the edit date stays with its text");
    assert.equal(out.textTruncated, true);
});

test("an update with a few photos and a long text keeps its list and empties the text", () => {
    // A finished transfer, say: the attachment details are what this update brings.
    const dto: Record<string, unknown> = { ...photoMessageDto(3, "z".repeat(1200)), dateEdited: 2 };
    assert.ok(bytes(dto) > 2500, "control: over the budget");
    const out = capMessagePushPayload(dto, 2500, "drop");

    assert.ok(bytes(out) <= 2500);
    assert.deepEqual(out.attachments, dto.attachments, "the list stays");
    assert.equal(out.text, "", "the phone keeps its stored text");
    assert.equal(out.dateEdited, undefined, "no edit date without the edited text");
    assert.equal(out.textTruncated, true);
});

test("an update with many photos and a long text loses both and still fits", () => {
    const dto: Record<string, unknown> = { ...photoMessageDto(12, "z".repeat(2000)), dateEdited: 2 };
    const out = capMessagePushPayload(dto, 2500, "drop");

    assert.ok(bytes(out) <= 2500);
    assert.equal("attachments" in out, false);
    assert.equal(out.text, "");
    assert.equal(out.dateEdited, undefined);
    assert.equal(out.guid, dto.guid, "the routing fields still arrive");
});

test("a long caption loses the attachment list first and is then shortened", () => {
    const dto = photoMessageDto(1, "y".repeat(6000));
    const out = capMessagePushPayload(dto);

    assert.ok(bytes(out) <= 2500);
    assert.equal("attachments" in out, false);
    assert.ok(typeof out.text === "string" && out.text.endsWith("…"), "the notification keeps a preview");
    // Had the list stayed, the text could only have used what was left beside it.
    const besideList = 2500 - bytes({ ...dto, text: "", textTruncated: true });
    assert.ok((out.text as string).length - 1 > besideList, "the space the list used goes to the preview");
});

test("an unsent message with many photos keeps its attachment list", () => {
    const dto: Record<string, unknown> = {
        ...photoMessageDto(12, null),
        dateRetracted: 5,
        messageSummaryInfo: { retractedParts: [0] }
    };
    const out = capMessagePushPayload(dto);

    assert.deepEqual(out.attachments, dto.attachments, "the phone needs the list to show what was unsent");
    assert.deepEqual(out.messageSummaryInfo, dto.messageSummaryInfo);
    assert.equal(out.textTruncated, true);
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
