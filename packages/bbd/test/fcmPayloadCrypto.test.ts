import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptFcmPayload, decryptFcmPayload, FCM_ENCRYPTION_TYPE } from "../src/notifications/fcm/fcmPayloadCrypto";

test("AEAD_GCM_V1 round-trips a JSON payload", () => {
    const pw = "hunter2";
    const body = JSON.stringify({ guid: "abc", text: "hi there", n: 42 });
    const frame = encryptFcmPayload(body, pw);
    assert.equal(decryptFcmPayload(frame, pw), body);
});

test("the frame is base64, versioned, and long enough for salt+iv+tag", () => {
    const frame = encryptFcmPayload("{}", "pw");
    const buf = Buffer.from(frame, "base64");
    assert.equal(buf[0], 0x01); // version
    assert.ok(buf.length >= 1 + 16 + 12 + 16); // ver + salt + iv + tag (+ ciphertext)
    // The scheme label's version suffix must track the frame's actual version byte: the
    // client routes on this label, so if the wire format bumped to V2 without the label
    // following (or vice versa), the client would misdecode. Ties the constant to real output.
    assert.match(FCM_ENCRYPTION_TYPE, new RegExp(`_V${buf[0]}$`));
});

test("each encryption is unique (fresh salt + iv)", () => {
    const a = encryptFcmPayload("{}", "pw");
    const b = encryptFcmPayload("{}", "pw");
    assert.notEqual(a, b);
});

test("a wrong password fails authentication (GCM tag mismatch)", () => {
    const frame = encryptFcmPayload(JSON.stringify({ x: 1 }), "right");
    assert.throws(() => decryptFcmPayload(frame, "wrong"));
});

test("a tampered ciphertext fails authentication", () => {
    const frame = encryptFcmPayload(JSON.stringify({ x: 1 }), "pw");
    const buf = Buffer.from(frame, "base64");
    const last = buf.length - 1;
    buf.writeUInt8(buf.readUInt8(last) ^ 0xff, last); // flip a ciphertext byte
    assert.throws(() => decryptFcmPayload(buf.toString("base64"), "pw"));
});

test("a frame shorter than the header is rejected", () => {
    // 10 bytes < 1 + salt(16) + iv(12) + tag(16); slicing the header would silently
    // read past the buffer, so the length guard must reject it up front.
    assert.throws(() => decryptFcmPayload(Buffer.alloc(10).toString("base64"), "pw"), /frame too short/);
});

test("an unsupported frame version is rejected", () => {
    const buf = Buffer.from(encryptFcmPayload("{}", "pw"), "base64");
    buf.writeUInt8(0x02, 0); // bump the version byte past what this impl understands
    assert.throws(() => decryptFcmPayload(buf.toString("base64"), "pw"), /unsupported frame version/);
});
