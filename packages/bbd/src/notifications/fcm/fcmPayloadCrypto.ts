import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { FCM_PUSH_ENCRYPTION_TYPE } from "@bluebubbles/protocol";

/**
 * Encrypt an FCM data-payload body with the random 256-bit key owned by that device. The
 * server receives this key during versioned device registration and keeps its persisted copy
 * inside the existing Keychain-backed envelope vault.
 *
 * Scheme `AEAD_GCM_V2_DEVICE` (AES-256-GCM):
 *   - key    = the exact registered 32 random bytes (no password KDF)
 *   - frame  = version(2) ‖ iv(12) ‖ tag(16) ‖ ciphertext, then standard base64
 *   - AAD    = the plaintext FCM event `type`, binding routing metadata to the ciphertext
 *
 * Devices that have not enrolled this version receive routing metadata only. The server never
 * falls back to the retired fast password-derived format.
 */

export const FCM_ENCRYPTION_TYPE = FCM_PUSH_ENCRYPTION_TYPE;
export const FCM_PUSH_ENCRYPTION_KEY_BYTES = 32;
export const FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH = 43;
const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX = `gator:fcm-push-key:${FCM_ENCRYPTION_TYPE}:`;
export const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES =
    FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX.length + FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH;

const VERSION = 0x02;
const IV_LEN = 12;
const TAG_LEN = 16;

/** True only for canonical unpadded base64url encoding of exactly 32 bytes. */
export function isCanonicalFcmPushEncryptionKey(value: unknown): value is string {
    if (typeof value !== "string" || value.length !== FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH) return false;
    const decoded = Buffer.from(value, "base64url");
    return decoded.length === FCM_PUSH_ENCRYPTION_KEY_BYTES && decoded.toString("base64url") === value;
}

/** Add a fixed purpose/version label before the shared vault encrypts this key. */
export function serializeFcmPushEncryptionKey(keyBase64url: string): string {
    if (!isCanonicalFcmPushEncryptionKey(keyBase64url)) {
        throw new Error("invalid FCM device push-encryption key");
    }
    return FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX + keyBase64url;
}

/** Admit only a vault plaintext created for this exact purpose and wire version. */
export function parseSerializedFcmPushEncryptionKey(value: unknown): string | null {
    if (
        typeof value !== "string" ||
        value.length !== FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES ||
        !value.startsWith(FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX)
    ) {
        return null;
    }
    const key = value.slice(FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX.length);
    return isCanonicalFcmPushEncryptionKey(key) ? key : null;
}

function decodePushKey(keyBase64url: string): Buffer {
    if (!isCanonicalFcmPushEncryptionKey(keyBase64url)) {
        throw new Error("invalid FCM device push-encryption key");
    }
    return Buffer.from(keyBase64url, "base64url");
}

/** Encrypt a JSON string into the V2 frame a key-aware client decrypts. */
export function encryptFcmPayload(
    plaintextJson: string,
    keyBase64url: string,
    eventType: string
): string {
    const iv = randomBytes(IV_LEN);
    const key = decodePushKey(keyBase64url);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
    cipher.setAAD(Buffer.from(eventType, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([VERSION]), iv, tag, ciphertext]).toString("base64");
}

/**
 * Decrypt a V2 frame. Production only encrypts; this narrow inverse also documents the client
 * contract and supports final conformance verification without retaining the V1 password KDF.
 */
export function decryptFcmPayload(b64: string, keyBase64url: string, eventType: string): string {
    const buf = Buffer.from(b64, "base64");
    if (buf.length < 1 + IV_LEN + TAG_LEN) throw new Error("frame too short");
    if (buf[0] !== VERSION) throw new Error(`unsupported frame version ${buf[0]}`);
    let o = 1;
    const iv = buf.subarray(o, (o += IV_LEN));
    const tag = buf.subarray(o, (o += TAG_LEN));
    const ciphertext = buf.subarray(o);
    const decipher = createDecipheriv("aes-256-gcm", decodePushKey(keyBase64url), iv, {
        authTagLength: TAG_LEN
    });
    decipher.setAAD(Buffer.from(eventType, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
