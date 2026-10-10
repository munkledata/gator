import { randomUUID } from "node:crypto";

export interface Webhook {
    id: string;
    url: string;
    /** Event types to deliver, or `["*"]` for all. */
    events: string[];
    /** Optional HMAC-SHA256 signing secret. */
    secret?: string;
    createdAt: number;
    /**
     * Approximate time of the latest delivery the receiver accepted (HTTP 2xx), written at most once
     * a minute; null until then.
     */
    lastUsedAt?: number | null;
}

export interface CreateWebhook {
    url: string;
    events: string[];
    secret?: string;
}

/**
 * Fields to change on an existing webhook. Omitted fields are left as-is (so an edit that
 * doesn't touch the secret keeps it). A `secret` of `""`/`null` clears it; a non-empty string sets it.
 */
export interface UpdateWebhook {
    url?: string;
    events?: string[];
    secret?: string | null;
}

export interface WebhookStore {
    create(input: CreateWebhook): Promise<Webhook>;
    /** Patch an existing webhook in place (keeps id + createdAt). Returns null if the id is unknown. */
    update(id: string, patch: UpdateWebhook): Promise<Webhook | null>;
    list(): Promise<Webhook[]>;
    delete(id: string): Promise<boolean>;
    /** Record when the receiver accepted a delivery, without exposing endpoint or payload data. */
    markUsed(id: string, usedAt: number): Promise<void>;
}

/** Apply an UpdateWebhook patch to a webhook, honoring the keep/clear secret semantics. */
export function applyWebhookPatch(existing: Webhook, patch: UpdateWebhook): Webhook {
    const updated: Webhook = { ...existing };
    if (patch.url != null) updated.url = patch.url;
    if (patch.events != null) updated.events = patch.events.length > 0 ? patch.events : ["*"];
    if (patch.secret !== undefined) {
        if (patch.secret) updated.secret = patch.secret;
        else delete updated.secret;
    }
    return updated;
}

export class InMemoryWebhookStore implements WebhookStore {
    readonly #items = new Map<string, Webhook>();
    readonly #now: () => number;
    readonly #genId: () => string;

    constructor(opts: { now?: () => number; genId?: () => string } = {}) {
        this.#now = opts.now ?? (() => Date.now());
        this.#genId = opts.genId ?? randomUUID;
    }

    async create(input: CreateWebhook): Promise<Webhook> {
        const webhook: Webhook = {
            id: this.#genId(),
            url: input.url,
            events: input.events.length > 0 ? input.events : ["*"],
            createdAt: this.#now(),
            lastUsedAt: null,
            ...(input.secret != null ? { secret: input.secret } : {})
        };
        this.#items.set(webhook.id, webhook);
        return webhook;
    }

    async update(id: string, patch: UpdateWebhook): Promise<Webhook | null> {
        const existing = this.#items.get(id);
        if (!existing) return null;
        const updated = applyWebhookPatch(existing, patch);
        this.#items.set(id, updated);
        return updated;
    }

    async list(): Promise<Webhook[]> {
        return [...this.#items.values()];
    }

    async delete(id: string): Promise<boolean> {
        return this.#items.delete(id);
    }

    async markUsed(id: string, usedAt: number): Promise<void> {
        const existing = this.#items.get(id);
        if (!existing || !Number.isSafeInteger(usedAt) || usedAt < 0) return;
        if (existing.lastUsedAt == null || usedAt > existing.lastUsedAt) {
            this.#items.set(id, { ...existing, lastUsedAt: usedAt });
        }
    }
}
