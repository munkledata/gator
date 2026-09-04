import { randomUUID } from "node:crypto";

const RCS_ATTEMPT_PREFIX = "gator-rcs-attempt-v1:";
const MAX_TEMP_GUID_BYTES = 256;
const MAX_ENCODED_TEMP_GUID_CHARS = Math.ceil((MAX_TEMP_GUID_BYTES * 4) / 3);
const MAX_WIRE_TMP_ID_CHARS = RCS_ATTEMPT_PREFIX.length + 36 + 1 + MAX_ENCODED_TEMP_GUID_CHARS;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface RcsAttemptCorrelation {
    tempGuid: string;
    attemptGuid?: string;
}

export interface CreatedRcsAttemptCorrelation {
    tempGuid: string;
    attemptGuid: string;
    wireTmpId: string;
}

function validTempGuid(value: string): boolean {
    if (value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_TEMP_GUID_BYTES) {
        return false;
    }
    // Reject lone UTF-16 surrogates: UTF-8 encoding would replace them and change the identity.
    return Buffer.from(value, "utf8").toString("utf8") === value;
}

function decodeCanonicalBase64Url(value: string): string | undefined {
    if (value.length === 0 || value.length > MAX_ENCODED_TEMP_GUID_CHARS || /[^A-Za-z0-9_-]/.test(value)) {
        return undefined;
    }
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return undefined;
    const decoded = bytes.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(bytes) || !validTempGuid(decoded)) return undefined;
    return decoded;
}

/**
 * Encode the app's logical send id plus one server-owned physical-attempt id into the sidecar's
 * opaque tmpID. Google Messages echoes this value on outbound status frames, so the exact attempt
 * survives beyond the originating HTTP request without changing the sidecar protocol.
 */
export function createRcsAttemptCorrelation(
    requestedTempGuid: string | undefined,
    ownedAttemptGuid?: string
): CreatedRcsAttemptCorrelation {
    if (requestedTempGuid) {
        if (Buffer.byteLength(requestedTempGuid, "utf8") > MAX_TEMP_GUID_BYTES) {
            throw new RangeError(`RCS tempGuid exceeds the ${MAX_TEMP_GUID_BYTES}-byte limit`);
        }
        if (!validTempGuid(requestedTempGuid)) {
            throw new TypeError("RCS tempGuid must be a well-formed Unicode identity");
        }
    }
    if (ownedAttemptGuid !== undefined && !UUID_PATTERN.test(ownedAttemptGuid)) {
        throw new TypeError("RCS attempt owner supplied an invalid attemptGuid");
    }
    const tempGuid = requestedTempGuid || randomUUID();
    const attemptGuid = ownedAttemptGuid ?? randomUUID();
    const encodedTempGuid = Buffer.from(tempGuid, "utf8").toString("base64url");
    return {
        tempGuid,
        attemptGuid,
        wireTmpId: `${RCS_ATTEMPT_PREFIX}${attemptGuid}:${encodedTempGuid}`
    };
}

/**
 * Decode a sidecar tmpID. Plain bounded values remain compatible legacy temp ids; malformed values
 * in the reserved namespace fail closed so they are never mistaken for an exact attempt identity.
 */
export function parseRcsAttemptCorrelation(value: unknown): RcsAttemptCorrelation | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    if (!value.startsWith(RCS_ATTEMPT_PREFIX)) {
        return validTempGuid(value) ? { tempGuid: value } : undefined;
    }
    if (value.length > MAX_WIRE_TMP_ID_CHARS) return undefined;

    const encoded = value.slice(RCS_ATTEMPT_PREFIX.length);
    const separator = encoded.indexOf(":");
    if (separator < 0 || separator !== encoded.lastIndexOf(":")) return undefined;
    const attemptGuid = encoded.slice(0, separator);
    if (!UUID_PATTERN.test(attemptGuid)) return undefined;
    const tempGuid = decodeCanonicalBase64Url(encoded.slice(separator + 1));
    return tempGuid ? { tempGuid, attemptGuid } : undefined;
}
