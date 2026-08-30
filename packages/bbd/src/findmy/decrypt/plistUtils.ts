import fs from "node:fs";
import { types as utilTypes } from "node:util";
import { parse as parsePlist } from "plist";
import * as bplist from "bplist-parser";

/**
 * Plist helpers shared by the Find My cache decryptors. Ported from upstream PR #810.
 */

/** Parse a plist file, transparently supporting both binary ("bplist") and XML plists. */
export const parsePlistFile = async (filePath: string): Promise<unknown> => {
    return parsePlistBuffer(fs.readFileSync(filePath));
};

/** Parse a plist from an in-memory buffer (binary or XML). */
export const parsePlistBuffer = async (buffer: Buffer): Promise<unknown> => {
    if (buffer.toString("utf8", 0, 6) === "bplist") {
        const result = await bplist.parseBuffer(buffer);
        // bplist-parser returns an array of top-level objects; the first is the root
        return result[0];
    }

    const source = buffer.toString("utf8");
    // plist 5 also accepts OpenStep text. This boundary intentionally remains binary/XML-only:
    // Find My writes those two formats, and accepting a third grammar would expand imported-key
    // authority without a product requirement.
    if (!source.trimStart().startsWith("<")) {
        throw new Error("Find My plist must use binary or XML format");
    }
    return parsePlist(source);
};

const isPropertyBag = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    !utilTypes.isProxy(value) &&
    !Array.isArray(value) &&
    !Buffer.isBuffer(value);

const ownDataValue = (record: Record<string, unknown>, key: string): unknown => {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    } catch {
        return undefined;
    }
};

const decodeBase64Key = (value: string): Buffer | null => {
    // A 32-byte key is 44 standard-base64 characters with one trailing `=`, or 43 characters
    // when an older producer omits that padding. Reject Node's otherwise-permissive decoding of
    // whitespace, punctuation, and partial input before those bytes gain decryption authority.
    if (!/^[A-Za-z0-9+/]{43}=?$/.test(value)) return null;
    const decoded = Buffer.from(value, "base64");
    if (decoded.length !== 32) return null;
    const canonical = decoded.toString("base64");
    if (value !== canonical && value !== canonical.slice(0, -1)) return null;
    return decoded;
};

/**
 * Extracts the 32-byte ChaCha20 symmetric key from a FMIP/FMF DataManager bplist.
 *
 * The keychain bplist nests the raw key as: symmetricKey -> key -> data. Older/alternate formats
 * may store the key directly as a base64 string.
 *
 * @returns The 32-byte key buffer, or null if it could not be extracted.
 */
export const extractSymmetricKey = (plistData: unknown): Buffer | null => {
    if (!isPropertyBag(plistData)) return null;
    const symmetricKey = ownDataValue(plistData, "symmetricKey");

    if (typeof symmetricKey === "string") return decodeBase64Key(symmetricKey);
    if (!isPropertyBag(symmetricKey)) return null;

    const key = ownDataValue(symmetricKey, "key");
    if (!isPropertyBag(key)) return null;
    const data = ownDataValue(key, "data");

    if (Buffer.isBuffer(data)) return data.length === 32 ? Buffer.from(data) : null;
    // plist 5 represents XML <data> as a plain Uint8Array instead of Node's Buffer. Accept that
    // exact built-in representation, but keep rejecting proxies and typed-array subclasses before
    // the bytes gain decryption authority.
    if (
        typeof data === "object" &&
        data !== null &&
        !utilTypes.isProxy(data) &&
        utilTypes.isUint8Array(data) &&
        Object.getPrototypeOf(data) === Uint8Array.prototype
    ) {
        return data.byteLength === 32 ? Buffer.from(data) : null;
    }
    return typeof data === "string" ? decodeBase64Key(data) : null;
};
