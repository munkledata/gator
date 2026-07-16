import fs from "node:fs";
import path from "node:path";
import { type Cursor, INITIAL_CURSOR } from "./cursor";
import type { CursorStore } from "./IMessageListener";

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

/**
 * Persists the detection cursor to a JSON file, so a restart resumes exactly where
 * it left off. A missing/corrupt file resets to the initial cursor (a one-time
 * backfill), never a crash.
 */
export class FileCursorStore implements CursorStore {
    readonly #path: string;
    readonly #seedMaxDeleteDate: () => number;

    constructor(filePath: string, opts: FileCursorStoreOptions = {}) {
        this.#path = filePath;
        this.#seedMaxDeleteDate = opts.seedMaxDeleteDate ?? (() => 0);
    }

    async load(): Promise<Cursor> {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.#path, "utf8")) as Partial<Cursor>;
            const base: Cursor = { ...INITIAL_CURSOR, ...parsed };
            // Migration/first-run seeding (schema-gaps P6): a pre-P6 cursor file has no
            // `maxDeleteDate` key, so `{...INITIAL_CURSOR, ...parsed}` would default it to 0 and
            // replay every historical deletion once. Detect the MISSING key (not a genuine 0) and
            // seed to the DB's current max instead. A file that already carries the key (post-P6)
            // keeps its persisted value untouched.
            if (parsed.maxDeleteDate === undefined) base.maxDeleteDate = this.#seed();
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
            return typeof v === "number" && Number.isFinite(v) ? v : 0;
        } catch {
            return 0;
        }
    }

    async save(cursor: Cursor): Promise<void> {
        fs.mkdirSync(path.dirname(this.#path), { recursive: true });
        fs.writeFileSync(this.#path, JSON.stringify(cursor));
    }
}
