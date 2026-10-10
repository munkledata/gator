import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { WebhookDispatcher } from "../networking/webhook";
import type { WebhookStore } from "./Webhook";

/**
 * Fans a domain event out to every registered webhook whose subscription matches
 * the event type (or `"*"`). Delivery (HMAC signing, retry/backoff, SSRF allow-list)
 * is the Phase 6 {@link WebhookDispatcher}'s job.
 *
 * Last delivered (`lastUsedAt`) is the last delivery the receiver accepted. A webhook whose
 * deliveries keep failing is logged once when it starts failing and once when it recovers, and
 * it counts in {@link failingWebhookCount} meanwhile, which turns the webhook health row Degraded.
 */
export class WebhookSubscriber {
    readonly #store: WebhookStore;
    readonly #dispatcher: WebhookDispatcher;
    readonly #logger: Logger;
    readonly #failingWebhookIds = new Set<string>();
    #listFailing = false;

    constructor(store: WebhookStore, dispatcher: WebhookDispatcher, logger: Logger) {
        this.#store = store;
        this.#dispatcher = dispatcher;
        this.#logger = logger.child({ component: "WebhookSubscriber" });
    }

    /** How many webhooks failed their latest delivery. */
    failingWebhookCount(): number {
        return this.#failingWebhookIds.size;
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
        // A deleted webhook no longer counts as failing.
        for (const id of this.#failingWebhookIds) {
            if (!webhooks.some(webhook => webhook.id === id)) this.#failingWebhookIds.delete(id);
        }
        const matching = webhooks.filter(w => w.events.includes("*") || w.events.includes(type));
        if (matching.length === 0) return;
        await Promise.all(
            matching.map(async webhook => {
                const delivered = await this.#dispatcher.dispatch(
                    { url: webhook.url, secret: webhook.secret },
                    { type, data }
                );
                if (!delivered) {
                    // A stopping dispatcher answers false without trying, which says nothing
                    // about the receiver.
                    if (!this.#dispatcher.health().ok) return;
                    // Never log the webhook's id, URL, secret or event data.
                    if (!this.#failingWebhookIds.has(webhook.id)) {
                        this.#failingWebhookIds.add(webhook.id);
                        this.#logger.warn(
                            `webhook delivery failed; Gator logs this webhook again only after it recovers; failing_webhooks=${this.#failingWebhookIds.size}`
                        );
                    }
                    return;
                }
                if (this.#failingWebhookIds.delete(webhook.id)) {
                    this.#logger.info(`webhook delivery recovered; failing_webhooks=${this.#failingWebhookIds.size}`);
                }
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
