import type DatabaseType from "better-sqlite3";
import { StatsReader } from "../data/imessage/StatsReader";
import type { Operation } from "./Operation";
import { buildStatsOperations } from "./operations/statsOperations";

export interface StatsCompositionOptions {
    /** Borrowed read-only chat database; its lifecycle remains with the backend data owner. */
    database: DatabaseType.Database;
}

export interface StatsComposition {
    operations: Operation[];
}

/** Own the statistics reader and its single authenticated dashboard operation. */
export function composeStats(options: StatsCompositionOptions): StatsComposition {
    const stats = new StatsReader(options.database);

    return {
        operations: buildStatsOperations({ stats })
    };
}
