import assert from "node:assert/strict";
import { test } from "node:test";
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
