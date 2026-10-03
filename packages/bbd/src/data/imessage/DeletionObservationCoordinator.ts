import type { Cursor } from "./cursor";
import type { DeletedMessageReader, DeletedReadResult, ExactDeletedMessageRow } from "./DeletedMessageReader";
import type {
    DeletionObservationCheckpoint,
    DeletionObservationPage,
    DeletionObservationStore
} from "../config-db/DeletionObservationStore";

type SourceRead = <T>(read: () => T) => T;
const directRead: SourceRead = read => read();
const identity = (row: ExactDeletedMessageRow): string =>
    JSON.stringify([row.guid, row.chatGuid, String(row.deleteDate)]);

/** One observation owner shared by realtime polling, ledger reads and repair establishment. */
export class DeletionObservationCoordinator {
    readonly #reader: DeletedMessageReader | undefined;
    readonly #store: DeletionObservationStore;
    #observed:
        | {
              sourceVersion: string;
              ledgerVersion: string;
              rows: ExactDeletedMessageRow[];
              identities: Set<string>;
          }
        | undefined;

    constructor(reader: DeletedMessageReader | undefined, store: DeletionObservationStore) {
        this.#reader = reader;
        this.#store = store;
    }

    observeCurrent(readSource: SourceRead = directRead): void {
        this.#observe(readSource);
    }

    #observe(readSource: SourceRead): ExactDeletedMessageRow[] {
        const ledgerVersion = this.#store.readObservationVersion();
        const sourceVersion = readSource(() => this.#reader?.readChangeToken() ?? "absent");
        const previous = this.#observed;
        if (previous?.sourceVersion === sourceVersion && previous.ledgerVersion === ledgerVersion) {
            return previous.rows;
        }
        // A failed scan/write must never publish a successful cache entry or move a client cursor.
        this.#observed = undefined;
        const rows = readSource(() => this.#reader?.readCurrentExact() ?? []);
        const afterRead = readSource(() => this.#reader?.readChangeToken() ?? "absent");
        const identities = new Set<string>();
        const fresh = rows.filter(row => {
            const key = identity(row);
            identities.add(key);
            return previous?.ledgerVersion !== ledgerVersion || !previous.identities.has(key);
        });
        const committedVersion = this.#store.observe(fresh);
        if (sourceVersion === afterRead) {
            this.#observed = {
                sourceVersion,
                ledgerVersion: committedVersion,
                rows,
                identities
            };
        }
        return rows;
    }

    readPage(requested: DeletionObservationCheckpoint | null, limit: number): DeletionObservationPage {
        const authority = this.#store.readAuthority();
        const continuing =
            requested !== null &&
            requested.epoch === authority.epoch &&
            requested.sequence >= 0n &&
            requested.sequence < requested.historyBoundary &&
            requested.historyBoundary <= authority.head;
        if (!continuing) this.observeCurrent();
        const page = this.#store.readPage(requested, limit);
        // A terminal checkpoint remains a fixed boundary, but capture arrivals before returning it.
        // The next tail read extends that boundary; no wire or cursor semantics change.
        if (!page.hasMore && continuing) this.observeCurrent();
        return page;
    }

    readSince(cursor: Cursor): DeletedReadResult {
        const observations = this.#observe(directRead);
        // Source order is by delete_date. Polling an unchanged large set needs no linear walk.
        let low = 0;
        let high = observations.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (Number(observations[middle]!.deleteDate) <= cursor.maxDeleteDate) low = middle + 1;
            else high = middle;
        }
        const rows = observations.slice(low).map(row => ({ ...row, deleteDate: Number(row.deleteDate) }));
        return { rows, maxDeleteDate: rows.at(-1)?.deleteDate ?? cursor.maxDeleteDate };
    }
}
