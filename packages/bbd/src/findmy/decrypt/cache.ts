import { types as utilTypes } from "node:util";
import { parsePlistBuffer } from "./plistUtils";

/**
 * Decrypts a Find My `.data` cache (FMIP / FMF) on macOS 14.4+. Ported from upstream PR #810.
 *
 * Apple's plists use the literal string "$null" as a null placeholder; the legacy plaintext cache
 * used real `null`s and the BlueBubbles clients expect nullable strings — so replace every "$null"
 * with null to match that shape.
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (
        typeof value !== "object" ||
        value === null ||
        utilTypes.isProxy(value) ||
        Array.isArray(value) ||
        Buffer.isBuffer(value)
    ) return false;
    try {
        const prototype = Object.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
    } catch {
        return false;
    }
};

const ownDataValue = (record: Record<string, unknown>, key: string): unknown => {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    } catch {
        return undefined;
    }
};

const copyByteData = (value: unknown): Buffer | null => {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) return null;
    if (Buffer.isBuffer(value)) return Buffer.from(value);
    if (!ArrayBuffer.isView(value) || !(value instanceof Uint8Array)) return null;
    try {
        return Buffer.from(value);
    } catch {
        return null;
    }
};

const defineSnapshotValue = (record: Record<string, unknown>, key: string, value: unknown): void => {
    Object.defineProperty(record, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
    });
};

const snapshotUidValue = (value: object): Record<string, unknown> | null => {
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 1 || keys[0] !== "UID") return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, "UID");
    if (
        !descriptor ||
        !descriptor.enumerable ||
        !Object.hasOwn(descriptor, "value") ||
        typeof descriptor.value !== "number"
    ) return null;

    const snapshot = Object.create(null) as Record<string, unknown>;
    defineSnapshotValue(snapshot, "UID", descriptor.value);
    return snapshot;
};

type SnapshotFrame =
    | {
          readonly kind: "array";
          readonly source: unknown[];
          readonly snapshot: unknown[];
          index: number;
      }
    | {
          readonly kind: "record";
          readonly source: Record<string, unknown>;
          readonly snapshot: Record<string, unknown>;
          readonly keys: PropertyKey[];
          index: number;
      };

interface PreparedSnapshotValue {
    readonly value: unknown;
    readonly frame?: SnapshotFrame;
}

const prepareSnapshotValue = (
    value: unknown,
    seen: WeakSet<object>
): PreparedSnapshotValue => {
    if (value === "$null") return { value: null };
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
    ) return { value };
    // bplist-parser returns an integer beyond ±2^53 as a bigint. Keep it exactly, as decimal text:
    // one such value must not hide the whole file, and JSON cannot carry a bigint. The readers
    // already accept numbers stored as text (cacheReader.ts `num`).
    if (typeof value === "bigint") return { value: value.toString() };
    if (typeof value !== "object" || utilTypes.isProxy(value)) {
        throw new Error("unsupported decrypted Find My cache value");
    }
    if (Buffer.isBuffer(value)) return { value: Buffer.from(value) };
    if (utilTypes.isDate(value)) {
        if (Reflect.ownKeys(value).length !== 0) {
            throw new Error("unsupported decrypted Find My cache date");
        }
        return { value: new Date(Date.prototype.getTime.call(value)) };
    }
    if (seen.has(value)) throw new Error("repeated decrypted Find My cache value");
    seen.add(value);

    if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) {
            throw new Error("unsupported decrypted Find My cache array");
        }
        const keys = Reflect.ownKeys(value);
        if (keys.length !== value.length + 1) {
            throw new Error("unsupported decrypted Find My cache array properties");
        }
        const snapshot = new Array<unknown>(value.length);
        return {
            value: snapshot,
            frame: { kind: "array", source: value, snapshot, index: 0 }
        };
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
        const uid = snapshotUidValue(value);
        if (uid) return { value: uid };
        throw new Error("unsupported decrypted Find My cache object");
    }

    const snapshot = Object.create(null) as Record<string, unknown>;
    return {
        value: snapshot,
        frame: {
            kind: "record",
            source: value as Record<string, unknown>,
            snapshot,
            keys: Reflect.ownKeys(value),
            index: 0
        }
    };
};

const snapshotPlistValue = (value: unknown, seen = new WeakSet<object>()): unknown => {
    const root = prepareSnapshotValue(value, seen);
    if (!root.frame) return root.value;

    const frames: SnapshotFrame[] = [root.frame];
    while (frames.length > 0) {
        const frame = frames[frames.length - 1]!;
        if (frame.kind === "array") {
            if (frame.index >= frame.source.length) {
                frames.pop();
                continue;
            }
            const index = frame.index;
            frame.index += 1;
            const descriptor = Object.getOwnPropertyDescriptor(frame.source, String(index));
            if (
                !descriptor ||
                !descriptor.enumerable ||
                !Object.hasOwn(descriptor, "value")
            ) {
                throw new Error("unsupported decrypted Find My cache array item");
            }
            const child = prepareSnapshotValue(descriptor.value, seen);
            frame.snapshot[index] = child.value;
            if (child.frame) frames.push(child.frame);
            continue;
        }

        if (frame.index >= frame.keys.length) {
            frames.pop();
            continue;
        }
        const key = frame.keys[frame.index]!;
        frame.index += 1;
        if (typeof key !== "string") {
            throw new Error("unsupported decrypted Find My cache symbol");
        }
        const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
        if (
            !descriptor ||
            !descriptor.enumerable ||
            !Object.hasOwn(descriptor, "value")
        ) {
            throw new Error("unsupported decrypted Find My cache property");
        }
        const child = prepareSnapshotValue(descriptor.value, seen);
        defineSnapshotValue(frame.snapshot, key, child.value);
        if (child.frame) frames.push(child.frame);
    }
    return root.value;
};

/**
 * Decrypts a Find My cache `.data` payload using ChaCha20-Poly1305.
 *
 * Layout of `encryptedData`: [ 12-byte nonce ][ ciphertext ][ 16-byte Poly1305 tag ].
 * The Poly1305 tag doubles as a correctness check — decryption throws on a wrong key, so a
 * successful decrypt implies the key is valid.
 *
 * @returns The decrypted plaintext buffer, or null on failure.
 */
export const decryptChaCha20Poly1305 = async (encryptedData: Buffer, key: Buffer): Promise<Buffer | null> => {
    if (encryptedData.length < 28) return null;

    // Dynamically import so a load-time failure of the module doesn't crash the daemon.
    const { chacha20poly1305 } = await import("@noble/ciphers/chacha.js");

    const nonce = encryptedData.subarray(0, 12);
    const ciphertextWithTag = encryptedData.subarray(12);

    const cipher = chacha20poly1305(new Uint8Array(key), new Uint8Array(nonce));
    const decrypted = cipher.decrypt(new Uint8Array(ciphertextWithTag));
    return Buffer.from(decrypted);
};

/**
 * Reads a Find My cache `.data` file (binary plist wrapper with an `encryptedData` blob), decrypts
 * it, and parses the resulting plaintext (typically another binary plist, occasionally JSON).
 *
 * @param fileBuffer Raw contents of the `.data` file
 * @param key 32-byte ChaCha20 key (FMIP or FMF)
 * @returns The parsed decrypted object, or null on failure.
 */
export const decryptCacheBuffer = async (fileBuffer: Buffer, key: Buffer): Promise<unknown | null> => {
    // Total "null on failure" contract: a wrong key (Poly1305 tag failure), a junk wrapper
    // file, or unparseable plaintext must all degrade to null — callers like fmfReader treat
    // null as "no data" and must never crash on a bad key.
    try {
        const parsedWrapper = await parsePlistBuffer(fileBuffer);
        if (!isPlainRecord(parsedWrapper)) return null;

        const encryptedBuffer = copyByteData(ownDataValue(parsedWrapper, "encryptedData"));
        if (!encryptedBuffer) return null;
        const decrypted = await decryptChaCha20Poly1305(encryptedBuffer, key);
        if (!decrypted) return null;

        if (decrypted.toString("utf8", 0, 6) === "bplist") {
            return snapshotPlistValue(await parsePlistBuffer(decrypted));
        }

        const parsedJson: unknown = JSON.parse(decrypted.toString());
        return snapshotPlistValue(parsedJson);
    } catch {
        return null;
    }
};
