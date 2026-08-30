import path from "node:path";
import { types as utilTypes } from "node:util";
import { type Cursor, INITIAL_CURSOR } from "./cursor";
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

const CURSOR_KEYS = [
    "lastRowId",
    "maxDate",
    "maxDateEdited",
    "maxDateRetracted",
    "maxDateDelivered",
    "maxDateRead",
    "maxDeleteDate"
] as const satisfies readonly (keyof Cursor)[];
const CURSOR_JSON_MAX_BYTES = 4 * 1024;

function isCursorMark(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function classifyCursor(value: unknown): { cursor: Cursor; missingDeleteDate: boolean } | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const cursor: Cursor = { ...INITIAL_CURSOR };
    for (const key of CURSOR_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
        const mark = record[key];
        if (!isCursorMark(mark)) return null;
        cursor[key] = mark;
    }
    return {
        cursor,
        missingDeleteDate: !Object.prototype.hasOwnProperty.call(record, "maxDeleteDate")
    };
}

function requireCursorForSave(value: unknown): Cursor {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) {
        throw new TypeError("message cursor must contain seven nonnegative integer marks");
    }

    let descriptors: PropertyDescriptorMap;
    try {
        if (Array.isArray(value)) {
            throw new TypeError("message cursor must be an object");
        }
        descriptors = Object.getOwnPropertyDescriptors(value);
    } catch {
        throw new TypeError("message cursor must contain seven nonnegative integer marks");
    }

    // Build the serialized value from captured data descriptors only. This prevents getters,
    // inherited fields, caller toJSON hooks, and unrelated additive properties from influencing
    // the durable high-water marks.
    const cursor = Object.create(null) as Cursor;
    for (const key of CURSOR_KEYS) {
        const descriptor = Object.prototype.hasOwnProperty.call(descriptors, key)
            ? descriptors[key]
            : undefined;
        if (
            descriptor === undefined ||
            !Object.prototype.hasOwnProperty.call(descriptor, "value") ||
            !isCursorMark(descriptor.value)
        ) {
            throw new TypeError("message cursor must contain seven nonnegative integer marks");
        }
        cursor[key] = descriptor.value;
    }
    return cursor;
}

/**
 * Persists the detection cursor to a JSON file, so a restart resumes exactly where
 * it left off. A missing/corrupt file resets to the initial cursor (a one-time
 * backfill), never a crash.
 */
export class FileCursorStore implements CursorStore {
    readonly #directoryPath: string;
    readonly #fileName: string;
    readonly #seedMaxDeleteDate: () => number;
    #directory: OwnerOnlyDirectory | null = null;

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
        try {
            const contents = readOwnerOnlyFileBuffer(
                this.#prepareDirectory(),
                this.#fileName,
                CURSOR_JSON_MAX_BYTES
            );
            if (contents === null) throw new Error("cursor file does not exist");
            const parsed: unknown = JSON.parse(contents.toString("utf8"));
            const classified = classifyCursor(parsed);
            if (!classified) throw new Error("cursor file is malformed");
            const base = classified.cursor;
            // Migration/first-run seeding (schema-gaps P6): a pre-P6 cursor file has no
            // `maxDeleteDate` key, so the reviewed default would otherwise remain 0 and
            // replay every historical deletion once. Detect the MISSING key (not a genuine 0) and
            // seed to the DB's current max instead. A file that already carries the key (post-P6)
            // keeps its persisted value untouched.
            if (classified.missingDeleteDate) base.maxDeleteDate = this.#seed();
            return base;
        } catch {
            // Missing/corrupt file = fresh install. The message marks reset to 0 (the intended
            // one-time backfill of new-message events), but deletions must NOT backfill — seed
            // maxDeleteDate to the current max so pre-existing Recently-Deleted rows don't emit.
            return { ...INITIAL_CURSOR, maxDeleteDate: this.#seed() };
        }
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
