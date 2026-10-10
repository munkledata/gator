import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { WebhookDispatcher } from "../networking/webhook";
import type { WebhookStore } from "./Webhook";

/**
 * Fans a domain event out to every registered webhook whose subscription matches
 * the event type (or `"*"`). Delivery (HMAC signing, retry/backoff, SSRF allow-list)
 * is the Phase 6 {@link WebhookDispatcher}'s job.
 */
export class WebhookSubscriber {
    readonly #store: WebhookStore;
    readonly #dispatcher: WebhookDispatcher;
    readonly #logger: Logger;
    #listFailing = false;

    constructor(store: WebhookStore, dispatcher: WebhookDispatcher, logger: Logger) {
        this.#store = store;
        this.#dispatcher = dispatcher;
        this.#logger = logger.child({ component: "WebhookSubscriber" });
    }

    async onEvent(type: string, data: unknown): Promise<void> {
        // A transient store-read failure (SQLITE_BUSY/IOERR) on this per-message path must
        // degrade to "no webhooks this time" + a log, not throw and abort the fanout (audit F19).
        // A failure can last (for example a locked Keychain), so say so once when it starts
        // and once when it clears, not on every event.
        let webhooks;
        try {
            webhooks = await this.#store.list();
        } catch (e) {
            if (!this.#listFailing) {
                this.#logger.warn(`webhook store list failed; fanout skipped; ${formatSafeErrorMetadata(e)}`);
            }
            this.#listFailing = true;
            return;
        }
        if (this.#listFailing) {
            this.#listFailing = false;
            this.#logger.info("webhook store list recovered; fanout resumed");
        }
        const matching = webhooks.filter(w => w.events.includes("*") || w.events.includes(type));
        if (matching.length === 0) return;
        await Promise.all(
            matching.map(async webhook => {
                await this.#dispatcher.dispatch(
                    { url: webhook.url, secret: webhook.secret },
                    { type, data }
                );
                const usedAt = Date.now();
                if (webhook.lastUsedAt != null && usedAt - webhook.lastUsedAt < 60_000) return;
                try {
                    await this.#store.markUsed(webhook.id, usedAt);
                } catch (error) {
                    this.#logger.error(
                        `webhook last-used update failed; ${formatSafeErrorMetadata(error)}`
                    );
                }
            })
        );
    }
}
