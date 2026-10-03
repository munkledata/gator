import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { TextDecoder } from "node:util";

export const MESSAGE_STATE_CURSOR_MAX_LENGTH = 2048;
export const MESSAGE_STATE_INT64_MAX = 9_223_372_036_854_775_807n;
export const MESSAGE_STATE_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MESSAGE_STATE_HASH = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface MessageStateCheckpoint {
    ledgerEpoch: string;
    providerEpoch: string;
    sequence: bigint;
    sequenceHash: string;
    boundary: bigint;
    boundaryHash: string;
}

export function messageStateInteger(value: unknown): value is bigint {
    return typeof value === "bigint" && value >= 0n && value <= MESSAGE_STATE_INT64_MAX;
}

function integer(value: unknown): bigint | null {
    if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value) || value.length > 19) return null;
    const parsed = BigInt(value);
    return messageStateInteger(parsed) ? parsed : null;
}

function ownerHash(owner: string): string {
    if (typeof owner !== "string" || owner.length === 0 || owner.length > 4096) {
        throw new TypeError("invalid message-state owner");
    }
    return createHash("sha256").update(owner).digest("hex");
}

function signature(payload: string, key: string): Buffer {
    if (!MESSAGE_STATE_HASH.test(key)) throw new TypeError("invalid message-state signing key");
    return createHmac("sha256", Buffer.from(key, "hex")).update("message-state-v1.").update(payload).digest();
}

export function encodeMessageStateCursor(owner: string, value: MessageStateCheckpoint, key: string): string {
    if (
        !MESSAGE_STATE_EPOCH.test(value.ledgerEpoch) ||
        !MESSAGE_STATE_EPOCH.test(value.providerEpoch) ||
        !messageStateInteger(value.sequence) ||
        !messageStateInteger(value.boundary) ||
        value.sequence > value.boundary ||
        !MESSAGE_STATE_HASH.test(value.sequenceHash) ||
        !MESSAGE_STATE_HASH.test(value.boundaryHash)
    ) {
        throw new TypeError("invalid message-state checkpoint");
    }
    const payload = Buffer.from(
        JSON.stringify([
            1,
            ownerHash(owner),
            value.ledgerEpoch,
            value.providerEpoch,
            value.sequence.toString(),
            value.sequenceHash,
            value.boundary.toString(),
            value.boundaryHash
        ])
    ).toString("base64url");
    return `ms1.${payload}.${signature(payload, key).toString("base64url")}`;
}

/** Authenticate the bounded canonical payload before interpreting any client-supplied position. */
export function decodeMessageStateCursor(owner: string, token: unknown, key: string): MessageStateCheckpoint | null {
    if (typeof token !== "string" || token.length > MESSAGE_STATE_CURSOR_MAX_LENGTH) return null;
    const parts = /^ms1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!parts) return null;
    try {
        const payload = parts[1]!;
        const supplied = Buffer.from(parts[2]!, "base64url");
        if (supplied.toString("base64url") !== parts[2] || !timingSafeEqual(supplied, signature(payload, key)))
            return null;
        const bytes = Buffer.from(payload, "base64url");
        if (bytes.toString("base64url") !== payload) return null;
        const parsed: unknown = JSON.parse(decoder.decode(bytes));
        if (
            !Array.isArray(parsed) ||
            parsed.length !== 8 ||
            parsed[0] !== 1 ||
            parsed[1] !== ownerHash(owner) ||
            typeof parsed[2] !== "string" ||
            !MESSAGE_STATE_EPOCH.test(parsed[2]) ||
            typeof parsed[3] !== "string" ||
            !MESSAGE_STATE_EPOCH.test(parsed[3]) ||
            typeof parsed[5] !== "string" ||
            !MESSAGE_STATE_HASH.test(parsed[5]) ||
            typeof parsed[7] !== "string" ||
            !MESSAGE_STATE_HASH.test(parsed[7])
        )
            return null;
        const sequence = integer(parsed[4]);
        const boundary = integer(parsed[6]);
        if (sequence === null || boundary === null || sequence > boundary) return null;
        const value = {
            ledgerEpoch: parsed[2],
            providerEpoch: parsed[3],
            sequence,
            sequenceHash: parsed[5],
            boundary,
            boundaryHash: parsed[7]
        };
        return encodeMessageStateCursor(owner, value, key) === token ? value : null;
    } catch {
        return null;
    }
}
