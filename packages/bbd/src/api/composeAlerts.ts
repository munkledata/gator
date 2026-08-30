import type { Operation } from "./Operation";
import { buildAlertOperations, InMemoryAlertStore } from "./operations/alertOperations";

export interface AlertsComposition {
    operations: Operation[];
}

/** Own the daemon's intentionally process-local dashboard alert state and its API surface. */
export function composeAlerts(): AlertsComposition {
    const store = new InMemoryAlertStore();

    return {
        operations: buildAlertOperations({ store })
    };
}
