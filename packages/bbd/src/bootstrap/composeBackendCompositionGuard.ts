import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

export interface BackendCompositionResource {
    name: string;
    close(): void;
}

export interface BackendCompositionGuardOptions {
    initialResource: BackendCompositionResource;
    logger: Pick<Logger, "warn">;
}

export interface BackendCompositionGuard {
    register(resource: BackendCompositionResource): void;
    attachScheduledMessageRevoker(revoke: () => void): void;
    /** Stable callback used by both public stop admission and daemon-wide quiescence. */
    revokeScheduledMessageTick(): void;
    /** Synchronously revoke admission, then close every eagerly opened resource in reverse order. */
    rollback(): void;
}

/** Own partial-composition rollback without participating in successful supervised shutdown. */
export function composeBackendCompositionGuard(
    options: BackendCompositionGuardOptions
): BackendCompositionGuard {
    const resources: BackendCompositionResource[] = [options.initialResource];
    let scheduledMessageRevoker = (): void => undefined;

    const revokeScheduledMessageTick = (): void => {
        scheduledMessageRevoker();
    };

    return {
        register(resource): void {
            resources.push(resource);
        },
        attachScheduledMessageRevoker(revoke): void {
            // Assignment only: the existing admission remains open until stop or rollback.
            scheduledMessageRevoker = revoke;
        },
        revokeScheduledMessageTick,
        rollback(): void {
            revokeScheduledMessageTick();
            for (const resource of [...resources].reverse()) {
                try {
                    resource.close();
                } catch (cleanupError) {
                    try {
                        options.logger.warn(
                            `backend: composition cleanup failed; resource=${resource.name}; ${formatSafeErrorMetadata(cleanupError)}`
                        );
                    } catch {
                        // Logging is best-effort: a failed sink cannot stop later cleanup or replace
                        // the original composition/startup error that backend.ts will rethrow.
                    }
                }
            }
        }
    };
}
