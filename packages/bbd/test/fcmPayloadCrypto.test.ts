import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptFcmPayload, decryptFcmPayload, FCM_ENCRYPTION_TYPE } from "../src/notifications/fcm/fcmPayloadCrypto";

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
    assert.throws(
        () => decryptFcmPayload(buf.toString("base64"), DEVICE_KEY, EVENT_TYPE),
        /unsupported frame version/
    );
});
