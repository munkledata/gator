import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { serializeChat } from "../src/serialize/chatSerializer";
import { serializeHandle } from "../src/serialize/handleSerializer";
import { serializeAttachment } from "../src/serialize/attachmentSerializer";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

// Same trick as transcriptBackground.test.ts: mint a real binary plist via plutil so the
// backgroundChannelGuid path exercises the production bplist parsing.
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ser-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("serializeHandle projects a chat.db row to the v1 DTO; missing columns become null", () => {
    assert.deepEqual(
        serializeHandle({ id: "+15551234567", country: "us", uncanonicalized_id: "5551234567", service: "iMessage" }),
        { address: "+15551234567", country: "us", uncanonicalizedId: "5551234567", service: "iMessage" }
    );
    // Empty row: address falls back to "", the rest to null — and wrong types coerce to null.
    assert.deepEqual(serializeHandle({}), { address: "", country: null, uncanonicalizedId: null, service: null });
    assert.deepEqual(serializeHandle({ id: 42, country: 1 }), {
        address: "",
        country: null,
        uncanonicalizedId: null,
        service: null
    });
});

test("serializeAttachment projects the row; sqlite 0/1 flags become booleans", () => {
    assert.deepEqual(
        serializeAttachment({
            guid: "att-1",
            uti: "public.jpeg",
            mime_type: "image/jpeg",
            transfer_name: "IMG_0001.jpeg",
            total_bytes: 12345,
            is_sticker: 1,
            hide_attachment: 0
        }),
        {
            guid: "att-1",
            uti: "public.jpeg",
            mimeType: "image/jpeg",
            transferName: "IMG_0001.jpeg",
            totalBytes: 12345,
            isSticker: true,
            hideAttachment: false,
            height: null,
            width: null
        }
    );
    assert.deepEqual(serializeAttachment({}), {
        guid: "",
        uti: null,
        mimeType: null,
        transferName: null,
        totalBytes: null,
        isSticker: false,
        hideAttachment: false,
        height: null,
        width: null
    });
});

test("serializeAttachment emits pixel dimensions when the caller resolved them", () => {
    const att = serializeAttachment({ guid: "img-1", mime_type: "image/png" }, { width: 640, height: 480 });
    assert.equal(att.width, 640);
    assert.equal(att.height, 480);
    // null dims (non-image / unreadable) leave both null — byte-identical to a server that never resolves them.
    assert.deepEqual(
        [serializeAttachment({ guid: "img-2" }, null).width, serializeAttachment({ guid: "img-2" }, null).height],
        [null, null]
    );
});

test("serializeAttachment emits Genmoji keys only when populated (macOS 15.1+, presence-driven)", () => {
    // A Genmoji attachment: both keys emit with their string values (identity + alt-text).
    const genmoji = serializeAttachment({
        guid: "gm-1",
        uti: "public.png",
        emoji_image_content_identifier: "F0E1-D2C3",
        emoji_image_short_description: "a smiling cat wearing a top hat"
    });
    assert.equal(genmoji.emojiImageContentIdentifier, "F0E1-D2C3");
    assert.equal(genmoji.emojiImageShortDescription, "a smiling cat wearing a top hat");

    // An ordinary attachment: the keys are OMITTED entirely (byte-identical to before), not undefined.
    const ordinary = serializeAttachment({ guid: "att-1", uti: "public.jpeg" });
    assert.equal("emojiImageContentIdentifier" in ordinary, false);
    assert.equal("emojiImageShortDescription" in ordinary, false);

    // Absent columns (older macOS — the fixture never carries the keys) → still omitted.
    assert.equal("emojiImageContentIdentifier" in serializeAttachment({}), false);
    assert.equal("emojiImageShortDescription" in serializeAttachment({}), false);

    // Empty-string / wrong-type values are treated as absent (falsy str()) → key omitted.
    const blank = serializeAttachment({
        guid: "att-2",
        emoji_image_content_identifier: "",
        emoji_image_short_description: 42
    });
    assert.equal("emojiImageContentIdentifier" in blank, false);
    assert.equal("emojiImageShortDescription" in blank, false);

    // The two keys are independent: a row with only the description emits only that key.
    const descOnly = serializeAttachment({ guid: "att-3", emoji_image_short_description: "a blue rocket" });
    assert.equal("emojiImageContentIdentifier" in descOnly, false);
    assert.equal(descOnly.emojiImageShortDescription, "a blue rocket");
});

test("serializeChat projects the row; flags coerce and missing columns become null", () => {
    const dto = serializeChat({
        guid: "iMessage;-;+15551234567",
        chat_identifier: "+15551234567",
        display_name: "Pat",
        style: 45,
        is_archived: 1,
        group_id: "grp-1"
    });
    assert.deepEqual(dto, {
        guid: "iMessage;-;+15551234567",
        chatIdentifier: "+15551234567",
        displayName: "Pat",
        style: 45,
        isArchived: true,
        groupId: "grp-1"
    });
    const empty = serializeChat({});
    assert.equal(empty.guid, "");
    assert.equal(empty.chatIdentifier, null);
    assert.equal(empty.isArchived, false);
    // No hydration requested and no background → the optional keys are OMITTED, not null.
    assert.equal("participants" in empty, false);
    assert.equal("lastMessage" in empty, false);
    assert.equal("backgroundChannelGuid" in empty, false);
});

test("serializeChat hydration is presence-driven: a present key always emits, even when empty", () => {
    // extra given but WITHOUT the keys → still omitted (hydration wasn't requested).
    const none = serializeChat({ guid: "g" }, {});
    assert.equal("participants" in none, false);
    assert.equal("lastMessage" in none, false);

    // Keys present → they emit even for empty/null values.
    const empty = serializeChat({ guid: "g" }, { participants: undefined, lastMessage: undefined });
    assert.deepEqual(empty.participants, []);
    assert.equal(empty.lastMessage, null);

    // Populated hydration rides through the handle/message serializers.
    const dto = serializeChat(
        { guid: "g" },
        { participants: [{ id: "a@b.com", service: "iMessage" }], lastMessage: { guid: "msg-1" } }
    );
    assert.equal(dto.participants?.length, 1);
    assert.equal(dto.participants?.[0]?.address, "a@b.com");
    assert.equal(dto.lastMessage?.guid, "msg-1");
});

test("serializeChat emits backgroundChannelGuid only when the properties blob has one", () => {
    const guid = "A2EA440B-8005-460A-A0DC-3E5CC25F0DEB";
    const withBg = serializeChat({
        guid: "g",
        properties: binaryPlist(`<key>backgroundChannelGUID</key><string>${guid}</string>`)
    });
    assert.equal(withBg.backgroundChannelGuid, guid);

    // A blob without the key — or a junk/absent blob — omits the key entirely (byte-identical wire).
    const noBg = serializeChat({ guid: "g", properties: binaryPlist(`<key>pv</key><integer>34</integer>`) });
    assert.equal("backgroundChannelGuid" in noBg, false);
    const junk = serializeChat({ guid: "g", properties: Buffer.from("not a plist") });
    assert.equal("backgroundChannelGuid" in junk, false);
});

test("serializeChat emits groupPhotoGuid only for a group whose properties blob has one", () => {
    const photo = "at_0_6F1C2B3A-1234-4D5E-8F90-ABCDEF012345";
    const blob = binaryPlist(`<key>groupPhotoGuid</key><string>${photo}</string>`);
    assert.equal(serializeChat({ guid: "any;+;chat1", style: 43, properties: blob }).groupPhotoGuid, photo);

    // A one-to-one chat with the same key, a group without it, and a junk blob all omit the key.
    assert.equal("groupPhotoGuid" in serializeChat({ guid: "any;-;+15551234567", style: 45, properties: blob }), false);
    const noPhoto = serializeChat({
        guid: "any;+;chat1",
        style: 43,
        properties: binaryPlist(`<key>pv</key><integer>34</integer>`)
    });
    assert.equal("groupPhotoGuid" in noPhoto, false);
    assert.equal(
        "groupPhotoGuid" in serializeChat({ guid: "any;+;chat1", style: 43, properties: Buffer.from("junk") }),
        false
    );
    // A group-style row whose guid the icon route would never serve gets no photo id either.
    assert.equal("groupPhotoGuid" in serializeChat({ guid: "chat123456789", style: 43, properties: blob }), false);
    // A value that isn't safe as a file name is dropped.
    const unsafe = binaryPlist(`<key>groupPhotoGuid</key><string>../../etc/passwd</string>`);
    assert.equal("groupPhotoGuid" in serializeChat({ guid: "any;+;chat1", style: 43, properties: unsafe }), false);
});

test("serializeChat emits lastReadMessageTimestamp only when the column is present (read-state)", () => {
    // Column present with a real Cocoa-nanosecond value → converted to Unix ms.
    const when = Date.UTC(2026, 6, 16, 20, 43, 11);
    const read = serializeChat({ guid: "g", last_read_message_timestamp: unixMsToAppleNanos(when) });
    assert.equal(read.lastReadMessageTimestamp, when);

    // Column present but the never-read 0 sentinel → key present, value null (via appleDateToUnixMs).
    const zero = serializeChat({ guid: "g", last_read_message_timestamp: 0 });
    assert.equal("lastReadMessageTimestamp" in zero, true);
    assert.equal(zero.lastReadMessageTimestamp, null);

    // Column ABSENT (older macOS never projected it) → key omitted entirely (byte-identical wire).
    const none = serializeChat({ guid: "g" });
    assert.equal("lastReadMessageTimestamp" in none, false);
});
