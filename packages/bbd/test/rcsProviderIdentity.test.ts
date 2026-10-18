import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { QueryChatsResultSchema } from "@bluebubbles/admin-contract";
import {
    isRcsChatGuid,
    isRcsMessageTargetGuid,
    isRcsProviderEpoch,
    parseRcsAttachmentGuid,
    parseRcsChatGuid,
    parseRcsMessageGuid,
    rcsAttachmentGuid,
    rcsChatGuid,
    rcsMessageGuid
} from "../src/rcs/rcsProviderIdentity";

const EPOCH_A = `gpe1_${"A".repeat(43)}`;
const EPOCH_B = `gpe1_${"B".repeat(42)}A`;

test("provider epochs use the versioned, fixed-length opaque form", () => {
    assert.equal(isRcsProviderEpoch(EPOCH_A), true);
    assert.equal(isRcsProviderEpoch("gpe1_short"), false);
    assert.equal(isRcsProviderEpoch(`gpe2_${"A".repeat(43)}`), false);
    assert.equal(isRcsProviderEpoch(`gpe1_${"+".repeat(43)}`), false);
    assert.equal(isRcsProviderEpoch(`gpe1_${"B".repeat(43)}`), false, "noncanonical trailing bits fail closed");
});

test("chat and message ids round-trip delimiter-like Unicode source ids", () => {
    const sourceId = "raw.id/with;-;📱";
    const chatGuid = rcsChatGuid(sourceId, EPOCH_A);
    const messageGuid = rcsMessageGuid(sourceId, EPOCH_A);

    assert.deepEqual(parseRcsChatGuid(chatGuid), { providerEpoch: EPOCH_A, sourceId });
    assert.deepEqual(parseRcsMessageGuid(messageGuid), { providerEpoch: EPOCH_A, sourceId });
    assert.equal(isRcsChatGuid(chatGuid), true);
    assert.notEqual(rcsChatGuid(sourceId, EPOCH_B), chatGuid, "a re-pair cannot reuse the public chat id");
    assert.notEqual(rcsMessageGuid(sourceId, EPOCH_B), messageGuid, "a re-pair cannot reuse the public message id");
});

test("attachment ids include both the owning message and media source ids", () => {
    const guid = rcsAttachmentGuid("message.same", "media.same", EPOCH_A);
    assert.deepEqual(parseRcsAttachmentGuid(guid), {
        providerEpoch: EPOCH_A,
        messageId: "message.same",
        mediaId: "media.same"
    });
    assert.notEqual(rcsAttachmentGuid("message.other", "media.same", EPOCH_A), guid);
    assert.notEqual(rcsAttachmentGuid("message.same", "media.same", EPOCH_B), guid);
});

test("legacy, malformed, non-canonical, and empty scoped ids fail closed", () => {
    assert.equal(isRcsChatGuid("rcs;-;legacy"), true, "transport classification remains case-insensitive");
    assert.equal(parseRcsChatGuid("RCS;-;legacy"), undefined);
    assert.equal(parseRcsMessageGuid("rcs-legacy"), undefined);
    assert.equal(parseRcsAttachmentGuid("rcs-media-legacy"), undefined);
    assert.equal(parseRcsChatGuid(`RCS;-;g1.${EPOCH_A}.`), undefined);
    assert.equal(parseRcsChatGuid(`RCS;-;g1.${EPOCH_A}.YQ==`), undefined);
    assert.equal(parseRcsChatGuid(`RCS;-;g1.${EPOCH_A}.YQ.extra`), undefined);
    assert.equal(parseRcsMessageGuid(`rcs-g1.${EPOCH_A}.%%%`), undefined);
    assert.equal(parseRcsAttachmentGuid(`rcs-media-g1.${EPOCH_A}.YQ.`), undefined);
    const qualifiedChat = rcsChatGuid("conversation", EPOCH_A);
    const qualifiedMessage = rcsMessageGuid("message", EPOCH_A);
    assert.equal(isRcsChatGuid(qualifiedChat.toLowerCase()), true, "case variants cannot fall through to iMessage");
    assert.equal(parseRcsChatGuid(qualifiedChat.toLowerCase()), undefined, "wire parsing requires canonical chat case");
    assert.equal(
        parseRcsMessageGuid(`RCS-${qualifiedMessage.slice("rcs-".length)}`),
        undefined,
        "wire parsing requires canonical message case"
    );
});

test("message targets are classified by the rcs- prefix in any letter case", () => {
    for (const guid of [rcsMessageGuid("message", EPOCH_A), "rcs-legacy", "RCS-legacy", "Rcs-", "rcs-"]) {
        assert.equal(isRcsMessageTargetGuid(guid), true, guid);
    }
    for (const guid of ["", "rcs", "rcs_legacy", " rcs-legacy", "xrcs-legacy", "RCS;-;chat", "iMessage-guid"]) {
        assert.equal(isRcsMessageTargetGuid(guid), false, guid);
    }
});

test("minting rejects an invalid epoch and an empty source id", () => {
    assert.throws(() => rcsChatGuid("conversation", "legacy"), /invalid RCS provider epoch/);
    assert.throws(() => rcsMessageGuid("", EPOCH_A), /must not be empty/);
    assert.throws(() => rcsAttachmentGuid("message", "", EPOCH_A), /must not be empty/);
});

test("source identities have an inclusive UTF-8 byte bound and canonical wire lengths", () => {
    for (const sourceId of ["a".repeat(1_024), "📱".repeat(256)]) {
        assert.deepEqual(parseRcsChatGuid(rcsChatGuid(sourceId, EPOCH_A)), { providerEpoch: EPOCH_A, sourceId });
        assert.deepEqual(parseRcsMessageGuid(rcsMessageGuid(sourceId, EPOCH_A)), { providerEpoch: EPOCH_A, sourceId });
        const attachment = rcsAttachmentGuid(sourceId, sourceId, EPOCH_A);
        assert.equal(attachment.length, 2_795);
        assert.deepEqual(parseRcsAttachmentGuid(attachment), {
            providerEpoch: EPOCH_A,
            messageId: sourceId,
            mediaId: sourceId
        });
    }
    for (const sourceId of ["a".repeat(1_025), "📱".repeat(257), "\ud800", "a\n", "a\0", "a\u007f"]) {
        assert.throws(() => rcsChatGuid(sourceId, EPOCH_A), /invalid RCS source identity/);
        assert.throws(() => rcsMessageGuid(sourceId, EPOCH_A), /invalid RCS source identity/);
        assert.throws(() => rcsAttachmentGuid("message", sourceId, EPOCH_A), /invalid RCS source identity/);
        const encoded = Buffer.from(sourceId).toString("base64url");
        // Lone surrogates are not valid UTF-8 inputs; their replacement character is a distinct ID.
        if (sourceId !== "\ud800") {
            assert.equal(parseRcsChatGuid(`RCS;-;g1.${EPOCH_A}.${encoded}`), undefined);
            assert.equal(parseRcsMessageGuid(`rcs-g1.${EPOCH_A}.${encoded}`), undefined);
            assert.equal(parseRcsAttachmentGuid(`rcs-media-g1.${EPOCH_A}.YQ.${encoded}`), undefined);
        }
    }
});

test("isRcsProviderEpoch accepts exactly the provider epochs admin-contract's chat schema accepts", () => {
    // bbd decides with isRcsProviderEpoch (Node's base64url decoder) whether cached RCS rows are
    // current. The response schemas check the same field with admin-contract's browser-safe rule
    // instead: a pattern plus a canonical last character. If the two disagreed, a page of current RCS
    // rows would fail its response check (a 500 for the whole page), or a malformed epoch would reach
    // phones.
    const chat = {
        guid: "RCS;-;chat",
        chatIdentifier: null,
        displayName: null,
        style: null,
        isArchived: false,
        groupId: null
    };
    const schemaAccepts = (value: unknown) =>
        QueryChatsResultSchema.safeParse({ chats: [{ ...chat, providerEpoch: value }] }).success;
    const digestBody = (seed: string) => createHash("sha256").update(seed).digest("base64url");
    const base = digestBody("provider-epoch-base");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // Characters outside base64url: standard base64 and padding, punctuation, whitespace and control
    // characters; then, written as codes, look-alikes (e with an acute accent, fullwidth A,
    // Arabic-Indic three), invisible characters (zero-width space, combining acute accent, byte order
    // mark), both lone surrogate halves and an emoji.
    const others = ["+", "/", "=", ".", "~", " ", "\t", "\n", "\0"];
    for (const code of [0xe9, 0xff21, 0x663, 0x200b, 0x301, 0xfeff, 0xd800, 0xdc00]) {
        others.push(String.fromCharCode(code));
    }
    others.push(String.fromCodePoint(0x1f600));

    const candidates: unknown[] = [];
    // Valid epochs: "gpe1_" and the 43 unpadded base64url characters of a 32-byte digest.
    for (let index = 0; index < 64; index += 1) candidates.push(`gpe1_${digestBody(`digest ${index}`)}`);
    for (const fill of [0x00, 0xff]) candidates.push(`gpe1_${Buffer.alloc(32, fill).toString("base64url")}`);
    // Every other body length from 0 to 90 characters.
    for (let length = 0; length <= 90; length += 1) {
        if (length !== base.length) candidates.push(`gpe1_${base.repeat(3).slice(0, length)}`);
    }
    // Wrong prefixes, the last one with a Cyrillic letter that looks like the Latin "e".
    const prefixes = ["", "gpe1", "gpe2_", "gpe0_", "GPE1_", "Gpe1_", "gpe1-", "gpe1.", "gpe1__", " gpe1_", "xgpe1_"];
    for (const prefix of [...prefixes, `gp${String.fromCharCode(0x435)}1_`]) candidates.push(`${prefix}${base}`);
    // Each character at each position. In the last position only 16 of the 64 base64url characters
    // are canonical, because that character's two low bits are padding and must be zero.
    for (let position = 0; position < base.length; position += 1) {
        for (const character of [...alphabet, ...others]) {
            if (character === base[position]) continue;
            candidates.push(`gpe1_${base.slice(0, position)}${character}${base.slice(position + 1)}`);
        }
    }
    // Padding, surrounding whitespace and line breaks, and values that are not strings. `undefined`
    // is left out because it stands for an absent key, which the optional field allows.
    for (const suffix of ["=", "==", "\n", "\r\n", " ", String.fromCharCode(0x2028)]) {
        candidates.push(`gpe1_${base}${suffix}`);
    }
    candidates.push(`gpe1_${base.slice(0, 42)}=`, `gpe1_${base.slice(0, 41)}==`, `\ngpe1_${base}`, ` gpe1_${base}`);
    candidates.push(null, 1, true, {}, [], [`gpe1_${base}`], new String(`gpe1_${base}`));

    let accepted = 0;
    for (const candidate of candidates) {
        const expected = isRcsProviderEpoch(candidate);
        assert.equal(schemaAccepts(candidate), expected, JSON.stringify(candidate));
        if (expected) accepted += 1;
    }
    // Both answers really occur: the 66 digests and the 2,661 one-character changes that leave a
    // canonical epoch (63 at each of the first 42 positions, 15 at the last) are accepted, and the
    // other 941 values are refused.
    assert.deepEqual({ accepted, refused: candidates.length - accepted }, { accepted: 2_727, refused: 941 });
});
