import path from "node:path";
import { RcsCacheStore } from "./RcsCacheStore";

export interface RcsCacheCompositionOptions {
    readonly directory: string;
}

export interface RcsCacheComposition {
    readonly cache: RcsCacheStore;
    /** The cache itself remains the supervised database service. */
    readonly service: RcsCacheStore;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/** Own the dedicated RCS cache filename and its shared normal/emergency lifecycle. */
export function composeRcsCache(options: RcsCacheCompositionOptions): RcsCacheComposition {
    const cache = new RcsCacheStore(path.join(options.directory, "rcs.db"));
    const close = (): void => cache.close();
    return { cache, service: cache, close };
}
