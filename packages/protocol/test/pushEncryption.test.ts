import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    decodeFcmPushEnvelopeIdentityV3,
    encodeFcmPushEnvelopeIdentityV3,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_ENVELOPE_IDENTITY_VERSION,
    FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS,
    FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES,
    FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES,
    isCanonicalFcmPushUuidV4,
    type FcmPushEncryptionRegistrationIdentityV3,
    type FcmPushEncryptionRegistrationResultV3,
    type FcmPushEncryptionRegistrationV3,
    type FcmPushEnvelopeIdentityV3,
    type ServerInfoV1
} from "../src/index";

interface PushIdentityFixture {
    readonly contract: string;
    readonly vectors: readonly {
        readonly name: string;
        readonly identity: FcmPushEnvelopeIdentityV3;
        readonly aadHex: string;
        readonly aadBase64: string;
    }[];
}

const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/fcmPushEnvelopeIdentity.v3.json", import.meta.url), "utf8")
) as PushIdentityFixture;

const present = fixture.vectors.find(vector => vector.name === "message-present")!;
const absent = fixture.vectors.find(vector => vector.name === "message-absent")!;

test("V3 registration and capability contracts are additive and identity-bound", () => {
    const rotation = {
        id: "98765432-1234-4abc-8def-1234567890ab",
        previousKeyVersion: 1
    } as const;
    const registration: FcmPushEncryptionRegistrationV3 = {
        type: FCM_PUSH_ENCRYPTION_TYPE_V3,
        key: "A".repeat(43),
        rotation
    };
    const identity: FcmPushEncryptionRegistrationIdentityV3 = {
        serverInstallationId: present.identity.serverInstallationId,
        principalId: present.identity.principalId,
        deviceId: present.identity.deviceId
    };
    const result: FcmPushEncryptionRegistrationResultV3 = {
        id: identity.deviceId,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
        pushEncryptionIdentity: identity,
        pushEncryptionKeyVersion: 2,
        pushEncryptionRotationId: rotation.id,
        pushEncryptionPreviousKeyExpiresAt: 1_800_086_700_000
    };
    const capable: Pick<ServerInfoV1, "supports_fcm_push_encryption_v3" | "supports_fcm_push_key_rotation"> = {
        supports_fcm_push_encryption_v3: true,
        supports_fcm_push_key_rotation: true
    };
    const oldServer: Pick<ServerInfoV1, "supports_fcm_push_encryption_v3" | "supports_fcm_push_key_rotation"> = {};

    assert.equal(registration.type, FCM_PUSH_ENCRYPTION_TYPE_V3);
    assert.equal(result.id, result.pushEncryptionIdentity.deviceId);
    assert.equal(result.pushEncryptionKeyVersion, rotation.previousKeyVersion + 1);
    assert.equal(result.pushEncryptionRotationId, rotation.id);
    assert.equal(capable.supports_fcm_push_encryption_v3, true);
    assert.equal(capable.supports_fcm_push_key_rotation, true);
    assert.equal(oldServer.supports_fcm_push_encryption_v3, undefined);
    assert.equal(oldServer.supports_fcm_push_key_rotation, undefined);
    for (const value of Object.values(identity)) assert.equal(isCanonicalFcmPushUuidV4(value), true);
    assert.equal(isCanonicalFcmPushUuidV4(`A${identity.deviceId.slice(1)}`), false);
    assert.equal(isCanonicalFcmPushUuidV4("11111111-1111-1111-8111-111111111111"), false);
    assert.equal(isCanonicalFcmPushUuidV4(null), false);

    const wrongType: FcmPushEncryptionRegistrationV3 = {
        // @ts-expect-error registration uses only the exact V3 discriminator
        type: "AEAD_GCM_V2_DEVICE",
        key: registration.key
    };
    void wrongType;
});

function cloneBytes(bytes: Uint8Array): Uint8Array {
    return Uint8Array.from(bytes);
}

/** Locate a field tag in a known-valid frame. The first ten bytes are magic/version/count. */
function fieldOffset(bytes: Uint8Array, wantedTag: number): number {
    let offset = 10;
    while (offset < bytes.length) {
        const tag = bytes[offset]!;
        const length = (bytes[offset + 1]! << 8) | bytes[offset + 2]!;
        if (tag === wantedTag) return offset;
        offset += 3 + length;
    }
    throw new Error(`fixture is missing field tag ${wantedTag}`);
}

test("shared V3 fixtures pin exact canonical identity bytes", () => {
    assert.equal(fixture.contract, `${FCM_PUSH_ENCRYPTION_TYPE_V3} additional authenticated data`);
    for (const vector of fixture.vectors) {
        const encoded = encodeFcmPushEnvelopeIdentityV3(vector.identity);
        assert.equal(Buffer.from(encoded).toString("hex"), vector.aadHex, `${vector.name}: hex`);
        assert.equal(Buffer.from(encoded).toString("base64"), vector.aadBase64, `${vector.name}: base64`);
        assert.deepEqual(decodeFcmPushEnvelopeIdentityV3(encoded), vector.identity, `${vector.name}: decode`);
        assert.deepEqual(
            encodeFcmPushEnvelopeIdentityV3(decodeFcmPushEnvelopeIdentityV3(encoded)),
            encoded,
            `${vector.name}: canonical re-encode`
        );
    }
});

test("event, message, timestamp, and lifetime bounds are exact", () => {
    const exactEvent = `a${"b".repeat(FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES - 1)}`;
    const exactMessage = "m".repeat(FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES);
    assert.equal(
        decodeFcmPushEnvelopeIdentityV3(
            encodeFcmPushEnvelopeIdentityV3({ ...present.identity, eventType: exactEvent, messageId: exactMessage })
        ).messageId,
        exactMessage
    );
    assert.doesNotThrow(() =>
        encodeFcmPushEnvelopeIdentityV3({
            ...present.identity,
            expiresAt: present.identity.issuedAt + FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS
        })
    );

    for (const invalid of [
        { ...present.identity, eventType: "" },
        { ...present.identity, eventType: "A-not-canonical" },
        { ...present.identity, eventType: `a${"b".repeat(FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES)}` },
        { ...present.identity, messageId: "" },
        { ...present.identity, messageId: "m".repeat(FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES + 1) },
        { ...present.identity, messageId: "\ud800" },
        { ...present.identity, issuedAt: -1 },
        { ...present.identity, issuedAt: present.identity.issuedAt + 0.5 },
        { ...present.identity, expiresAt: present.identity.issuedAt },
        {
            ...present.identity,
            expiresAt: present.identity.issuedAt + FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS + 1
        }
    ]) {
        assert.throws(() => encodeFcmPushEnvelopeIdentityV3(invalid));
    }
});

test("all four identities require canonical lowercase version-4 UUIDs", () => {
    for (const key of ["serverInstallationId", "principalId", "deviceId", "occurrenceId"] as const) {
        assert.throws(() =>
            encodeFcmPushEnvelopeIdentityV3({
                ...present.identity,
                [key]: `A${present.identity[key].slice(1)}`
            })
        );
        assert.throws(() =>
            encodeFcmPushEnvelopeIdentityV3({
                ...present.identity,
                [key]: "11111111-1111-1111-8111-111111111111"
            })
        );
    }
});

test("the explicit message-presence field cannot disagree with the message bytes", () => {
    const presentBytes = encodeFcmPushEnvelopeIdentityV3(present.identity);
    const presentMarker = fieldOffset(presentBytes, 6);
    const falseAbsent = cloneBytes(presentBytes);
    falseAbsent[presentMarker + 3] = 0;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(falseAbsent));

    const absentBytes = encodeFcmPushEnvelopeIdentityV3(absent.identity);
    const absentMarker = fieldOffset(absentBytes, 6);
    const falsePresent = cloneBytes(absentBytes);
    falsePresent[absentMarker + 3] = 1;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(falsePresent));
});

test("missing, reordered, duplicate, unknown, and trailing fields are rejected", () => {
    const encoded = encodeFcmPushEnvelopeIdentityV3(present.identity);

    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(encoded.subarray(0, encoded.length - 1)));
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(Uint8Array.from([...encoded, 0])));

    const unknownCount = cloneBytes(encoded);
    unknownCount[9] = 10;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(unknownCount));

    const unknownTag = cloneBytes(encoded);
    unknownTag[10] = 99;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(unknownTag));

    const duplicateTag = cloneBytes(encoded);
    duplicateTag[fieldOffset(encoded, 2)] = 1;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(duplicateTag));

    const reorderedTag = cloneBytes(encoded);
    reorderedTag[10] = 2;
    reorderedTag[fieldOffset(encoded, 2)] = 1;
    assert.throws(() => decodeFcmPushEnvelopeIdentityV3(reorderedTag));
});

test("every authenticated identity field changes the canonical AAD", () => {
    const baseline = encodeFcmPushEnvelopeIdentityV3(present.identity);
    const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
    const baselineDigest = digest(baseline);
    const variants: readonly FcmPushEnvelopeIdentityV3[] = [
        { ...present.identity, eventType: "updated-message" },
        { ...present.identity, serverInstallationId: "55555555-5555-4555-8555-555555555555" },
        { ...present.identity, principalId: "66666666-6666-4666-8666-666666666666" },
        { ...present.identity, deviceId: "77777777-7777-4777-8777-777777777777" },
        { ...present.identity, occurrenceId: "88888888-8888-4888-8888-888888888888" },
        { ...present.identity, messageId: "p:0/different" },
        { ...present.identity, messageId: undefined },
        {
            ...present.identity,
            issuedAt: present.identity.issuedAt + 1,
            expiresAt: present.identity.expiresAt + 1
        },
        { ...present.identity, expiresAt: present.identity.expiresAt + 1 }
    ];

    assert.equal(
        new Set(variants.map(variant => digest(encodeFcmPushEnvelopeIdentityV3(variant)))).size,
        variants.length
    );
    for (const variant of variants) {
        assert.notEqual(digest(encodeFcmPushEnvelopeIdentityV3(variant)), baselineDigest);
    }
    assert.equal(present.identity.version, FCM_PUSH_ENVELOPE_IDENTITY_VERSION);
});
