import type { Operation } from "../api/Operation";
import { buildWebhookOperations } from "../api/operations/webhookOperations";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { SecretEnvelopeVault } from "../data/config-db/secretEnvelope";
import { WebhookDispatcher } from "../networking/webhook";
import { DrizzleWebhookStore } from "./DrizzleWebhookStore";
import { WebhookSubscriber } from "./WebhookSubscriber";

export interface WebhookCompositionOptions {
    connection: ApplicationDatabaseConnection;
    secretEnvelopeVault?: SecretEnvelopeVault;
    logger: Logger;
    allow: (url: string) => boolean;
}

export interface WebhookComposition {
    operations: Operation[];
    subscriber: WebhookSubscriber;
    service: Service;
}

/** Compose one shared webhook store, dispatcher, subscriber, operation set, and lifecycle owner. */
export function composeWebhooks(options: WebhookCompositionOptions): WebhookComposition {
    const store = new DrizzleWebhookStore(options.connection, options.secretEnvelopeVault);
    if (store.startupMaintenanceFailed) {
        options.logger.warn(
            "webhooks: startup checks did not finish; stored webhooks are unchanged, but webhooks may not send until Gator restarts (usually the login Keychain was locked)"
        );
    }
    const dispatcher = new WebhookDispatcher({
        logger: options.logger,
        allow: options.allow
    });
    const subscriber = new WebhookSubscriber(store, dispatcher, options.logger);

    return {
        operations: buildWebhookOperations({ store }),
        subscriber,
        service: {
            name: "webhook-dispatcher",
            start: () => dispatcher.start(),
            stop: () => dispatcher.stop(),
            health: () => {
                const status = dispatcher.health();
                if (!status.ok) return status;
                if (store.startupMaintenanceFailed) {
                    return {
                        ok: false,
                        detail: "webhook startup checks did not finish; webhooks may not send until Gator restarts",
                        classification: { state: "degraded", requirement: "optional" }
                    };
                }
                if (subscriber.failingWebhookCount() > 0) {
                    return {
                        ok: false,
                        detail: "webhook deliveries are failing; check Last delivered under API & Webhooks and the Gator log",
                        classification: { state: "degraded", requirement: "optional" }
                    };
                }
                return status;
            }
        }
    };
}
