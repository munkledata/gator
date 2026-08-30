import { describe, expect, it } from "vitest";
import WebhooksReducer, {
    remove,
    replaceAll,
    upsert,
    type WebhookItem,
    type WebhooksState
} from "./WebhooksSlice";

const webhook = (id: string, url = `https://${id}.example.com/hook`): WebhookItem => ({
    id,
    url,
    events: ["new-message"],
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
    secretConfigured: false
});

const state = (...webhooks: WebhookItem[]): WebhooksState => ({ webhooks });

describe("WebhooksSlice pure state transitions", () => {
    it("starts empty and replaces a stale collection with the confirmed list", () => {
        expect(WebhooksReducer(undefined, { type: "init" }).webhooks).toEqual([]);

        const previous = state(webhook("stale-id"));
        const listed = [webhook("webhook-a"), webhook("webhook-b")];
        const next = WebhooksReducer(previous, replaceAll(listed));

        expect(next.webhooks).toEqual(listed);
        expect(previous.webhooks.map(item => item.id)).toEqual(["stale-id"]);
    });

    it("adds a confirmed create result and replaces a confirmed update by string id", () => {
        const created = webhook("webhook-a");
        const afterCreate = WebhooksReducer(state(), upsert(created));
        expect(afterCreate.webhooks).toEqual([created]);

        const updated = {
            ...created,
            url: "https://updated.example.com/hook",
            events: ["*"],
            secretConfigured: true
        };
        const afterUpdate = WebhooksReducer(afterCreate, upsert(updated));

        expect(afterUpdate.webhooks).toEqual([updated]);
        expect(afterCreate.webhooks).toEqual([created]);
    });

    it("keys by id rather than silently dropping two server-confirmed rows with the same URL", () => {
        const duplicateUrl = "https://same.example.com/hook";
        const next = WebhooksReducer(
            state(webhook("webhook-a", duplicateUrl)),
            upsert(webhook("webhook-b", duplicateUrl))
        );

        expect(next.webhooks.map(item => item.id)).toEqual(["webhook-a", "webhook-b"]);
    });

    it("removes only the exact confirmed string id and leaves unknown ids unchanged", () => {
        const previous = state(webhook("webhook-1"), webhook("webhook-10"));
        const removed = WebhooksReducer(previous, remove("webhook-1"));
        const unknown = WebhooksReducer(removed, remove("missing-webhook"));

        expect(removed.webhooks.map(item => item.id)).toEqual(["webhook-10"]);
        expect(unknown).toEqual(removed);
        expect(previous.webhooks.map(item => item.id)).toEqual(["webhook-1", "webhook-10"]);
    });
});
