import type { ApplicationDatabaseConnection } from "../../src/data/config-db/ApplicationDatabase";
import { ApplicationDatabase } from "../../src/data/config-db/ApplicationDatabase";

/**
 * Lazily owns one ApplicationDatabase for a test case. Lazy opening lets migration tests seed a
 * legacy file first, while close() gives every fixture deterministic connection cleanup.
 */
export class TestApplicationDatabase {
    readonly dbPath: string;
    #owner: ApplicationDatabase | undefined;

    constructor(dbPath: string) {
        this.dbPath = dbPath;
    }

    get connection(): ApplicationDatabaseConnection {
        return this.owner.connection;
    }

    get owner(): ApplicationDatabase {
        this.#owner ??= new ApplicationDatabase(this.dbPath);
        return this.#owner;
    }

    close(): void {
        this.#owner?.close();
        this.#owner = undefined;
    }
}
