import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { WebhookSubscriber } from "../webhooks/WebhookSubscriber";
import type { PrivateApiTransport } from "./PrivateApiTransport";
import { parseHelperEvent } from "./eventValidation";

export type HelperEventRelay = (
    event: string,
    data: Record<string, unknown>
) => void | Promise<void>;

export interface HelperEventRelayCompositionOptions {
    imessageTypingEvents: Pick<PrivateApiTransport, "onEvent">;
    /** Phone sockets allowed to see typing (production: compatibility plus messages:read devices). */
    emitToPhones: (event: string, data: unknown) => void;
    webhook: Pick<WebhookSubscriber, "onEvent">;
    logger: Logger;
}

export interface HelperEventRelayComposition {
    relayEvent: HelperEventRelay;
}

/** Register one validated socket/webhook relay shared by the Messages helper's typing events and RCS typing. */
export function composeHelperEventRelay(
    options: HelperEventRelayCompositionOptions
): HelperEventRelayComposition {
    const relayEvent: HelperEventRelay = (event, data) => {
        const valid = parseHelperEvent(event, data);
        if (!valid) {
            options.logger.warn("backend: helper event dropped; classification=invalid-envelope");
            return;
        }
        options.emitToPhones(event, valid);
        return options.webhook
            .onEvent(event, valid)
            .catch(error =>
                options.logger.error(
                    `backend: webhook delivery failed; source=helper-event; ${formatSafeErrorMetadata(error)}`
                )
            );
    };

    options.imessageTypingEvents.onEvent(relayEvent);
    return { relayEvent };
}
