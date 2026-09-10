import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import {
    decodeFcmPushEnvelopeIdentityV3,
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3
} from "@bluebubbles/protocol";
import {
    decryptFcmPayload,
    encryptFcmPayload,
    encryptFcmPayloadV3,
    FCM_ENCRYPTION_TYPE,
    parseSerializedFcmPushEncryptionKey,
    parseSerializedFcmPushEncryptionKeyMaterial,
    serializeFcmPushEncryptionKey
} from "../src/notifications/fcm/fcmPayloadCrypto";

const DEVICE_KEY = Buffer.alloc(32, 0x11).toString("base64url");
const OTHER_DEVICE_KEY = Buffer.alloc(32, 0x22).toString("base64url");
const EVENT_TYPE = "new-message";

test("AEAD_GCM_V2_DEVICE round-trips a JSON payload", () => {
    const body = JSON.stringify({ guid: "abc", text: "hi there", n: 42 });
    const frame = encryptFcmPayload(body, DEVICE_KEY, EVENT_TYPE);
    assert.equal(decryptFcmPayload(frame, DEVICE_KEY, EVENT_TYPE), body);
});

test("the frame is base64, versioned, and long enough for iv+tag", () => {
    const frame = encryptFcmPayload("{}", DEVICE_KEY, EVENT_TYPE);
    const buf = Buffer.from(frame, "base64");
    assert.equal(buf[0], 0x02); // version
    assert.ok(buf.length >= 1 + 12 + 16); // ver + iv + tag (+ ciphertext)
    // The scheme label's version suffix must track the frame's actual version byte: the
    // client routes on this label, so the version and device-key scope must match the wire frame.
    assert.match(FCM_ENCRYPTION_TYPE, new RegExp(`_V${buf[0]}_DEVICE$`));
});

test("each encryption is unique (fresh iv)", () => {
    const a = encryptFcmPayload("{}", DEVICE_KEY, EVENT_TYPE);
    const b = encryptFcmPayload("{}", DEVICE_KEY, EVENT_TYPE);
    assert.notEqual(a, b);
});

test("a different device key fails authentication (GCM tag mismatch)", () => {
    const frame = encryptFcmPayload(JSON.stringify({ x: 1 }), DEVICE_KEY, EVENT_TYPE);
    assert.throws(() => decryptFcmPayload(frame, OTHER_DEVICE_KEY, EVENT_TYPE));
});

test("a tampered ciphertext fails authentication", () => {
    const frame = encryptFcmPayload(JSON.stringify({ x: 1 }), DEVICE_KEY, EVENT_TYPE);
    const buf = Buffer.from(frame, "base64");
    const last = buf.length - 1;
    buf.writeUInt8(buf.readUInt8(last) ^ 0xff, last); // flip a ciphertext byte
    assert.throws(() => decryptFcmPayload(buf.toString("base64"), DEVICE_KEY, EVENT_TYPE));
});

test("a frame shorter than the header is rejected", () => {
    // 10 bytes < 1 + iv(12) + tag(16); slicing the header would silently
    // read past the buffer, so the length guard must reject it up front.
    assert.throws(
        () => decryptFcmPayload(Buffer.alloc(10).toString("base64"), DEVICE_KEY, EVENT_TYPE),
        /frame too short/
    );
});

test("an unsupported frame version is rejected", () => {
    const buf = Buffer.from(encryptFcmPayload("{}", DEVICE_KEY, EVENT_TYPE), "base64");
    buf.writeUInt8(0x03, 0); // bump the version byte past what this implementation understands
    assert.throws(() => decryptFcmPayload(buf.toString("base64"), DEVICE_KEY, EVENT_TYPE), /unsupported frame version/);
});

test("V3 emits the canonical identity-bound frame and authenticates its exact AAD bytes", () => {
    const plaintext = JSON.stringify({ guid: "message-guid", text: "hello" });
    const context = {
        serverInstallationId: "10000000-0000-4000-8000-000000000001",
        principalId: "20000000-0000-4000-8000-000000000002",
        deviceId: "30000000-0000-4000-8000-000000000003",
        occurrenceId: "40000000-0000-4000-8000-000000000004",
        messageId: "message-guid",
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_700_000_060_000
    } as const;
    const encoded = encryptFcmPayloadV3(plaintext, DEVICE_KEY, EVENT_TYPE, context);
    const frame = Buffer.from(encoded, "base64");

    assert.equal(frame.toString("base64"), encoded, "the standard base64 spelling is canonical");
    assert.equal(frame[0], 0x03);
    const aadLength = frame.readUInt16BE(1);
    const aad = frame.subarray(3, 3 + aadLength);
    assert.deepEqual(decodeFcmPushEnvelopeIdentityV3(aad), {
        version: 3,
        eventType: EVENT_TYPE,
        ...context
    });

    let offset = 3 + aadLength;
    const iv = frame.subarray(offset, (offset += 12));
    const tag = frame.subarray(offset, (offset += 16));
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(DEVICE_KEY, "base64url"), iv, {
        authTagLength: 16
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    assert.equal(
        Buffer.concat([decipher.update(frame.subarray(offset)), decipher.final()]).toString("utf8"),
        plaintext
    );

    const tamperedAad = Buffer.from(aad);
    const tamperedIndex = tamperedAad.length - 1;
    tamperedAad[tamperedIndex] = tamperedAad[tamperedIndex]! ^ 1;
    const tampered = createDecipheriv("aes-256-gcm", Buffer.from(DEVICE_KEY, "base64url"), iv, {
        authTagLength: 16
    });
    tampered.setAAD(tamperedAad);
    tampered.setAuthTag(tag);
    assert.throws(() => Buffer.concat([tampered.update(frame.subarray(offset)), tampered.final()]));
});

test("vault plaintext retains the exact V2 or V3 scheme while admitting historical V2 rows", () => {
    const historicalV2 = serializeFcmPushEncryptionKey(DEVICE_KEY);
    assert.deepEqual(parseSerializedFcmPushEncryptionKeyMaterial(historicalV2), {
        type: FCM_PUSH_ENCRYPTION_TYPE,
        key: DEVICE_KEY
    });
    const v3 = serializeFcmPushEncryptionKey(DEVICE_KEY, FCM_PUSH_ENCRYPTION_TYPE_V3);
    assert.deepEqual(parseSerializedFcmPushEncryptionKeyMaterial(v3), {
        type: FCM_PUSH_ENCRYPTION_TYPE_V3,
        key: DEVICE_KEY
    });
    assert.equal(parseSerializedFcmPushEncryptionKey(historicalV2), DEVICE_KEY);
    assert.equal(
        parseSerializedFcmPushEncryptionKey(v3),
        null,
        "the historical V2-only helper cannot erase a V3 key's persisted scheme"
    );
    assert.equal(
        parseSerializedFcmPushEncryptionKeyMaterial(`gator:fcm-push-key:AEAD_GCM_V99_UNKNOWN:${DEVICE_KEY}`),
        null
    );
});
