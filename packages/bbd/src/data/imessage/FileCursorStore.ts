import path from "node:path";
import { types as utilTypes } from "node:util";
import { type Cursor, INITIAL_CURSOR, MAX_PENDING_SCHEDULED_ROW_IDS } from "./cursor";
import type { CursorStore } from "./IMessageListener";
import {
    ensureOwnerOnlyDirectory,
    readOwnerOnlyFileBuffer,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";

export interface FileCursorStoreOptions {
    /**
     * Computes the deletion high-water mark (`maxDeleteDate`, raw Apple nanos) to SEED when the
     * persisted cursor doesn't carry one — a fresh install (no/corrupt file) OR an upgrade from a
     * pre-P6 cursor file. Defaults to `() => 0`. In production this is
     * `() => deletedMessageReader.currentMaxDeleteDate()` so the recoverable table's up-to-30-days
     * of pre-existing deletions are NOT replayed as `message-deleted` the first time a P6 server
     * runs (see DeletedMessageReader). Missing/absent everywhere else, this is a no-op.
     */
    seedMaxDeleteDate?: () => number;
}

const CURSOR_MARK_KEYS = [
    "lastRowId",
    "maxDate",
    "maxDateEdited",
    "maxDateRetracted",
    "maxDateDelivered",
    "maxDateRead",
    "maxDeleteDate"
] as const;
const CURSOR_JSON_MAX_BYTES = 64 * 1024;
const INVALID_PENDING_ROW_IDS = Symbol("invalid-pending-row-ids");

function isCursorMark(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function normalizePendingScheduledRowIds(
    value: unknown
): number[] | null | typeof INVALID_PENDING_ROW_IDS {
    if (value === null) return null;
    if (!Array.isArray(value) || utilTypes.isProxy(value) || value.length > MAX_PENDING_SCHEDULED_ROW_IDS) {
        return INVALID_PENDING_ROW_IDS;
    }
    let descriptors: Record<string, PropertyDescriptor>;
    try {
        descriptors = Object.getOwnPropertyDescriptors(value);
    } catch {
        return INVALID_PENDING_ROW_IDS;
    }
    const ids: number[] = [];
    for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[String(index)];
        if (
            descriptor === undefined ||
            !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
            typeof descriptor.value !== "number" ||
            !Number.isSafeInteger(descriptor.value) ||
            descriptor.value <= 0
        ) {
            return INVALID_PENDING_ROW_IDS;
        }
        ids.push(descriptor.value);
    }
    return [...new Set(ids)].sort((a, b) => a - b);
}

function classifyCursor(value: unknown): { cursor: Cursor; missingDeleteDate: boolean } | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const cursor: Cursor = { ...INITIAL_CURSOR, pendingScheduledRowIds: null };
    for (const key of CURSOR_MARK_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const mark = record[key];
        if (!isCursorMark(mark)) return null;
        cursor[key] = mark;
    }
    if (Object.prototype.hasOwnProperty.call(record, "pendingScheduledRowIds")) {
        const pending = normalizePendingScheduledRowIds(record["pendingScheduledRowIds"]);
        if (pending === INVALID_PENDING_ROW_IDS) return null;
        cursor.pendingScheduledRowIds = pending;
    }
    return {
        cursor,
        missingDeleteDate: !Object.prototype.hasOwnProperty.call(record, "maxDeleteDate")
    };
}

function requireCursorForSave(value: unknown): Cursor {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) {
        throw new TypeError("message cursor must contain seven nonnegative integer marks and a pending row-id registry");
    }

    let descriptors: PropertyDescriptorMap;
    try {
        if (Array.isArray(value)) {
            throw new TypeError("message cursor must be an object");
        }
        descriptors = Object.getOwnPropertyDescriptors(value);
    } catch {
        throw new TypeError("message cursor must contain seven nonnegative integer marks and a pending row-id registry");
    }

    // Build the serialized value from captured data descriptors only. This prevents getters,
    // inherited fields, caller toJSON hooks, and unrelated additive properties from influencing
    // the durable high-water marks.
    const cursor = Object.create(null) as Cursor;
    for (const key of CURSOR_MARK_KEYS) {
        const descriptor = Object.prototype.hasOwnProperty.call(descriptors, key)
            ? descriptors[key]
            : undefined;
        if (
            descriptor === undefined ||
            !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
            !isCursorMark(descriptor.value)
        ) {
            throw new TypeError("message cursor must contain seven nonnegative integer marks and a pending row-id registry");
        }
        cursor[key] = descriptor.value;
    }
    const pendingDescriptor = Object.prototype.hasOwnProperty.call(descriptors, "pendingScheduledRowIds")
        ? descriptors["pendingScheduledRowIds"]
        : undefined;
    if (pendingDescriptor === undefined || !Object.prototype.hasOwnProperty.call(pendingDescriptor, "value")) {
        throw new TypeError("message cursor must contain seven nonnegative integer marks and a pending row-id registry");
    }
    const pending = normalizePendingScheduledRowIds(pendingDescriptor.value);
    if (pending === INVALID_PENDING_ROW_IDS) {
        throw new TypeError("message cursor contains an invalid pending row-id registry");
    }
    cursor.pendingScheduledRowIds = pending;
    return cursor;
}

/**
 * Persists the detection cursor to a JSON file, so a restart resumes exactly where
 * it left off. A missing file starts from the initial cursor and sets
 * {@link missingCursorFile}. A file that exists but cannot be used also starts from the
 * initial cursor, but sets {@link discardedUnreadableCursor}. Either way the listener then
 * seeds the message marks from the newest rows already in chat.db (MessageReader.seedCursor)
 * instead of reading and sending the whole history. Neither case is a crash here.
 */
export class FileCursorStore implements CursorStore {
    readonly #directoryPath: string;
    readonly #fileName: string;
    readonly #seedMaxDeleteDate: () => number;
    #directory: OwnerOnlyDirectory | null = null;
    /**
     * True after the last load() could not use the saved cursor.json: it (or its folder) could
     * not be read safely, or its contents were invalid. A missing file sets
     * {@link missingCursorFile} instead.
     */
    discardedUnreadableCursor = false;
    /**
     * True after the last load() found no cursor.json at all (a new install, or the file was
     * removed). The listener then catches up once without sending, as for an unusable file.
     */
    missingCursorFile = false;

    constructor(filePath: string, opts: FileCursorStoreOptions = {}) {
        this.#directoryPath = path.dirname(filePath);
        this.#fileName = path.basename(filePath);
        this.#seedMaxDeleteDate = opts.seedMaxDeleteDate ?? (() => 0);
    }

    #prepareDirectory(): OwnerOnlyDirectory {
        this.#directory ??= ensureOwnerOnlyDirectory(this.#directoryPath);
        return this.#directory;
    }

    async load(): Promise<Cursor> {
        this.discardedUnreadableCursor = false;
        this.missingCursorFile = false;
        // The message marks restart at 0 here (the listener seeds them from chat.db before its first
        // poll), but deletions must NOT backfill: seed maxDeleteDate to the current max so
        // pre-existing Recently-Deleted rows don't emit.
        const initialCursor = (): Cursor => ({
            ...INITIAL_CURSOR,
            pendingScheduledRowIds: [],
            maxDeleteDate: this.#seed()
        });

        let contents: Buffer | null;
        try {
            contents = readOwnerOnlyFileBuffer(
                this.#prepareDirectory(),
                this.#fileName,
                CURSOR_JSON_MAX_BYTES
            );
        } catch {
            // The file (or its folder) could not be read safely: a read error, a second hard link,
            // another owner, or too large. Start over, but flag it so the listener seeds its position
            // from chat.db and the history is not sent again.
            this.discardedUnreadableCursor = true;
            return initialCursor();
        }
        // A missing file starts from the initial cursor too, and the listener seeds its position the
        // same way. On a new install there is nobody to send the history to; after a lost file it
        // would push every old message to every phone.
        if (contents === null) {
            this.missingCursorFile = true;
            return initialCursor();
        }

        let classified: ReturnType<typeof classifyCursor>;
        try {
            classified = classifyCursor(JSON.parse(contents.toString("utf8")));
        } catch {
            classified = null; // malformed JSON
        }
        if (!classified) {
            // The file exists but holds no valid cursor. Start over, but flag it as above.
            this.discardedUnreadableCursor = true;
            return initialCursor();
        }
        const base = classified.cursor;
        // Migration/first-run seeding (schema-gaps P6): a pre-P6 cursor file has no
        // `maxDeleteDate` key, so the reviewed default would otherwise remain 0 and
        // replay every historical deletion once. Detect the MISSING key (not a genuine 0) and
        // seed to the DB's current max instead. A file that already carries the key (post-P6)
        // keeps its persisted value untouched.
        if (classified.missingDeleteDate) base.maxDeleteDate = this.#seed();
        return base;
    }

    /**
     * Total wrapper around the (possibly-throwing) seed callback. In production the seed queries the
     * chat.db (DeletedMessageReader.currentMaxDeleteDate). If that throws — a transient SqliteError,
     * or a schema variant — the seed MUST degrade to 0, never propagate: a throw here would reject
     * load(), which rejects listener.init(), which crashes daemon startup (invariant 5). This also
     * keeps a throwing seed from being misread by load()'s catch as a "corrupt file" and wiping the
     * real message marks. Defense in depth: the store must not trust any injected seed to be total.
     */
    #seed(): number {
        try {
            const v = this.#seedMaxDeleteDate();
            return isCursorMark(v) ? v : 0;
        } catch {
            return 0;
        }
    }

    async save(cursor: Cursor): Promise<void> {
        const serialized = JSON.stringify(requireCursorForSave(cursor));
        if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > CURSOR_JSON_MAX_BYTES) {
            throw new Error("message cursor metadata exceeds the persistence limit");
        }
        writeOwnerOnlyFileAtomic(this.#prepareDirectory(), this.#fileName, serialized);
    }
}
