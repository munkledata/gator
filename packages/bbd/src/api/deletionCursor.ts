import { TextDecoder } from "node:util";

const DELETION_CURSOR_PREFIX = "v1.";
const DELETION_LEDGER_CURSOR_PREFIX = "v2.";
const CANONICAL_UNSIGNED_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const CANONICAL_BASE64URL = /^[A-Za-z0-9_-]+$/;
const CANONICAL_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Fixed public-input bound; valid v1 and v2 cursors are both well under this limit. */
export const DELETION_CURSOR_MAX_LENGTH = 512;

/** SQLite INTEGER's largest signed 64-bit value. */
export const SQLITE_INT64_MAX = 9_223_372_036_854_775_807n;

/** Exact keyset position for deletion catch-up pagination. */
export interface DeletionContinuation {
    deleteDate: bigint;
    messageRowId: bigint;
    chatRowId: bigint;
}

/** Durable server-owned observation position for lossless deletion catch-up. */
export interface DeletionLedgerContinuation {
    epoch: string;
    historyAfterDeleteDate: null;
    historyBoundary: bigint;
    sequence: bigint;
}

function isSqliteUnsignedInteger(value: unknown): value is bigint {
    return typeof value === "bigint" && value >= 0n && value <= SQLITE_INT64_MAX;
}

function parseSqliteUnsignedInteger(value: unknown): bigint | null {
    if (typeof value !== "string" || !CANONICAL_UNSIGNED_DECIMAL.test(value)) return null;
    try {
        const parsed = BigInt(value);
        return parsed <= SQLITE_INT64_MAX ? parsed : null;
    } catch {
        return null;
    }
}

function decodeCursorPayload(token: unknown, prefix: string): unknown | null {
    if (
        typeof token !== "string" ||
        token.length <= prefix.length ||
        token.length > DELETION_CURSOR_MAX_LENGTH ||
        !token.startsWith(prefix)
    ) {
        return null;
    }

    const encoded = token.slice(prefix.length);
    if (!CANONICAL_BASE64URL.test(encoded)) return null;

    try {
        const bytes = Buffer.from(encoded, "base64url");
        if (bytes.toString("base64url") !== encoded) return null;
        return JSON.parse(UTF8_DECODER.decode(bytes)) as unknown;
    } catch {
        return null;
    }
}

/** Encode an exact deletion keyset position as a canonical, URL-safe v1 token. */
export function encodeDeletionCursor(value: DeletionContinuation): string {
    if (
        !isSqliteUnsignedInteger(value?.deleteDate) ||
        !isSqliteUnsignedInteger(value?.messageRowId) ||
        !isSqliteUnsignedInteger(value?.chatRowId)
    ) {
        throw new TypeError("invalid deletion continuation");
    }

    const payload = JSON.stringify([
        1,
        value.deleteDate.toString(),
        value.messageRowId.toString(),
        value.chatRowId.toString()
    ]);
    const token = DELETION_CURSOR_PREFIX + Buffer.from(payload, "utf8").toString("base64url");
    if (token.length > DELETION_CURSOR_MAX_LENGTH) {
        throw new TypeError("invalid deletion continuation");
    }
    return token;
}

/** Decode an untrusted deletion cursor, returning null for every malformed representation. */
export function decodeDeletionCursor(token: unknown): DeletionContinuation | null {
    const parsed = decodeCursorPayload(token, DELETION_CURSOR_PREFIX);

    if (!Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== 1) return null;
    const deleteDate = parseSqliteUnsignedInteger(parsed[1]);
    const messageRowId = parseSqliteUnsignedInteger(parsed[2]);
    const chatRowId = parseSqliteUnsignedInteger(parsed[3]);
    if (deleteDate === null || messageRowId === null || chatRowId === null) return null;

    const value = { deleteDate, messageRowId, chatRowId };
    return encodeDeletionCursor(value) === token ? value : null;
}

/** Encode one stable ledger/backfill position as a canonical, URL-safe v2 token. */
export function encodeDeletionLedgerCursor(value: DeletionLedgerContinuation): string {
    if (
        !CANONICAL_EPOCH.test(value?.epoch) ||
        value.historyAfterDeleteDate !== null ||
        !isSqliteUnsignedInteger(value.historyBoundary) ||
        !isSqliteUnsignedInteger(value.sequence) ||
        value.sequence > value.historyBoundary
    ) {
        throw new TypeError("invalid deletion ledger continuation");
    }
    const payload = JSON.stringify([
        2,
        value.epoch,
        null,
        value.historyBoundary.toString(),
        value.sequence.toString()
    ]);
    const token = DELETION_LEDGER_CURSOR_PREFIX + Buffer.from(payload, "utf8").toString("base64url");
    if (token.length > DELETION_CURSOR_MAX_LENGTH) {
        throw new TypeError("invalid deletion ledger continuation");
    }
    return token;
}

/** Decode an untrusted v2 ledger cursor, returning null for every malformed representation. */
export function decodeDeletionLedgerCursor(token: unknown): DeletionLedgerContinuation | null {
    const parsed = decodeCursorPayload(token, DELETION_LEDGER_CURSOR_PREFIX);
    if (!Array.isArray(parsed) || parsed.length !== 5 || parsed[0] !== 2) return null;
    if (typeof parsed[1] !== "string" || !CANONICAL_EPOCH.test(parsed[1])) return null;
    const historyAfterDeleteDate = parsed[2] === null ? null : undefined;
    const historyBoundary = parseSqliteUnsignedInteger(parsed[3]);
    const sequence = parseSqliteUnsignedInteger(parsed[4]);
    if (historyAfterDeleteDate === undefined || historyBoundary === null || sequence === null) {
        return null;
    }
    if (sequence > historyBoundary) return null;

    const value = {
        epoch: parsed[1],
        historyAfterDeleteDate,
        historyBoundary,
        sequence
    };
    return encodeDeletionLedgerCursor(value) === token ? value : null;
}
