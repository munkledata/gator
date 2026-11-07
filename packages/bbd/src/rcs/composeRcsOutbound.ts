import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { WebhookSubscriber } from "../webhooks/WebhookSubscriber";
import { RcsSender, type RcsSidecarSource } from "./RcsSender";

export interface RcsOutboundSidecar extends RcsSidecarSource {
    isAvailable(): boolean;
    isRunning(): boolean;
    admissionGeneration(): number;
}

export interface RcsOutboundCompositionOptions {
    enabled: () => boolean;
    /** Process-local proof that cached identifiers belong to the currently paired phone. */
    identityReady: () => boolean;
    /** Phone sockets allowed to see send failures (production: compatibility plus messages:write devices). */
    emitToPhones: (event: string, data: unknown) => void;
    webhook: Pick<WebhookSubscriber, "onEvent">;
    /** Deliver the same error DTO to registered devices that were not socket-connected. */
    notify?: (event: "message-send-error", dto: unknown) => void | Promise<void>;
    logger: Logger;
}

export interface RcsOutboundComposition {
    sender: RcsSender;
    attachSidecar(sidecar: RcsOutboundSidecar): void;
    isAvailable(): boolean;
    isReady(): boolean;
    isActive(): boolean;
    emitSendError(
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ): void;
}

/** Compose outbound RCS routing and its socket/webhook failure publisher around one late-bound child. */
export function composeRcsOutbound(
    options: RcsOutboundCompositionOptions
): RcsOutboundComposition {
    let sidecar: RcsOutboundSidecar | null = null;
    const sender = new RcsSender({
        source: () => {
            if (!sidecar) throw new Error("RCS sidecar is unavailable");
            return sidecar;
        },
        logger: options.logger,
        // Backend composition registers this same singleton as its final supervised service.
        // Keep admission closed until every earlier dependency has started successfully.
        startClosed: true
    });

    return {
        sender,
        attachSidecar(candidate) {
            if (sidecar !== null) {
                throw new Error("RCS outbound sidecar is already attached");
            }
            sidecar = candidate;
        },
        isAvailable: () => sidecar?.isAvailable() ?? false,
        isReady: () => Boolean(sidecar?.isRunning() && options.identityReady()),
        isActive: () => Boolean(options.enabled() && sender),
        emitSendError(
            tempGuid,
            chatGuid,
            errorCode,
            retryable = false,
            attemptGuid,
            clientAttemptGeneration
        ) {
            // `retryable` is true only when dispatch provably never began. Ambiguous send failures
            // and delivery-phase failures remain false so callers retain their idempotency entry.
            const dto = {
                guid: tempGuid,
                tempGuid,
                chatGuid,
                error: errorCode || 1,
                isFromMe: true,
                retryable,
                ...(attemptGuid ? { attemptGuid } : {}),
                ...(attemptGuid && clientAttemptGeneration !== undefined
                    ? { clientAttemptGeneration }
                    : {})
            };
            // Preserve the established fanout boundary: the socket gets this exact object first;
            // a synchronous socket failure prevents webhook delivery rather than changing order.
            options.emitToPhones("message-send-error", dto);
            void options.webhook
                .onEvent("message-send-error", dto)
                .catch(error => {
                    try {
                        options.logger.error(
                            `backend: webhook delivery failed; source=rcs-send-error; ${formatSafeErrorMetadata(error)}`
                        );
                    } catch {
                        // Broken diagnostics cannot create a second, unobserved fanout failure.
                    }
                });
            const notify = options.notify;
            // Older sidecars can still produce a temp-only failure. Keep that historical event on
            // socket/webhook: the app can deduplicate cross-transport copies only with attemptGuid.
            if (notify && attemptGuid) {
                try {
                    void Promise.resolve(notify("message-send-error", dto)).catch(error => {
                        try {
                            options.logger.error(
                                `backend: push delivery failed; source=rcs-send-error; ${formatSafeErrorMetadata(error)}`
                            );
                        } catch {
                            // Broken diagnostics cannot create a second, unobserved fanout failure.
                        }
                    });
                } catch (error) {
                    try {
                        options.logger.error(
                            `backend: push delivery failed; source=rcs-send-error; ${formatSafeErrorMetadata(error)}`
                        );
                    } catch {
                        // Broken diagnostics cannot create a second, unobserved fanout failure.
                    }
                }
            }
        }
    };
}
