import type { Operation } from "./Operation";
import {
    buildAdminOperations,
    type AdminOperationDeps
} from "./operations/adminOperations";

type AdminHealthAuthority = AdminOperationDeps["health"];

export type AdminOperationsCompositionOptions = Omit<AdminOperationDeps, "health">;

export interface AdminOperationsComposition {
    operations: Operation[];
    /** Attach the one Daemon health authority after its later construction point. */
    attachHealth(health: AdminHealthAuthority): void;
}

/** Compose admin operations without retaining a lexical reference to the later Daemon binding. */
export function composeAdminOperations(
    options: AdminOperationsCompositionOptions
): AdminOperationsComposition {
    let healthAuthority: AdminHealthAuthority | null = null;
    let healthAttachmentConsumed = false;

    const operations = buildAdminOperations({
        ...options,
        // Keep health lazy: the primary listener cannot admit this operation until after the
        // authority is attached, while an impossible early call still fails closed with fixed prose.
        health: () => {
            const attachedHealth = healthAuthority;
            if (attachedHealth === null) throw new Error("admin health authority is unavailable");
            return attachedHealth();
        }
    });

    return {
        operations,
        attachHealth(nextHealth) {
            if (healthAttachmentConsumed) {
                throw new Error("admin health authority is already attached");
            }
            healthAttachmentConsumed = true;
            if (typeof nextHealth !== "function") {
                throw new TypeError("admin health authority is unavailable");
            }
            healthAuthority = nextHealth;
        }
    };
}
