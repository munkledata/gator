import type { Operation } from "./Operation";
import {
    buildRuntimeStatusOperations,
    createRuntimeStatusSnapshotService,
    type RuntimeStatusSnapshotDeps
} from "./operations/runtimeStatusOperations";

export interface RuntimeStatusComposition {
    operations: Operation[];
}

/** Own one live host-status reader shared by the dashboard's runtime status operations. */
export function composeRuntimeStatus(options: RuntimeStatusSnapshotDeps): RuntimeStatusComposition {
    const snapshots = createRuntimeStatusSnapshotService(options);

    return {
        operations: buildRuntimeStatusOperations({ snapshots })
    };
}
