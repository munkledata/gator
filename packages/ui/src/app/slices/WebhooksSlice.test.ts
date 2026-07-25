import { describe, it, expect, vi, beforeEach } from "vitest";

// WebhooksSlice reducers fire IPC calls and toasts, and create() dispatches back into the
// store from a resolved promise. Mock each exact specifier the slice imports. Mocking
// '../store' also breaks the store<->slice import cycle during the test module load.
vi.mock("../store", () => ({ store: { dispatch: vi.fn() } }));
vi.mock("../utils/IpcUtils", () => ({
    createWebhook: vi.fn().mockResolvedValue({ id: 1, url: "http://new", events: [], created: new Date() }),
    updateWebhook: vi.fn().mockResolvedValue(undefined),
    deleteWebhook: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn(), showErrorToast: vi.fn() }));

import { store } from "../store";
import { createWebhook, updateWebhook, deleteWebhook } from "../utils/IpcUtils";
import { showSuccessToast, showErrorToast } from "../utils/ToastUtils";
import WebhooksReducer, { addAll, create, update, remove, WebhookItem } from "./WebhooksSlice";

const mockDispatch = vi.mocked(store.dispatch);
const mockCreate = vi.mocked(createWebhook);
const mockUpdate = vi.mocked(updateWebhook);
const mockDelete = vi.mocked(deleteWebhook);
const mockSuccess = vi.mocked(showSuccessToast);
const mockError = vi.mocked(showErrorToast);

const hook = (id: number, url: string, events: string[] | string = []): WebhookItem => ({
    id,
    url,
    events,
    created: new Date()
});

const baseState = (webhooks: WebhookItem[] = []) => ({ webhooks });

beforeEach(() => {
    vi.clearAllMocks();
});

describe("WebhooksSlice.addAll", () => {
    it("appends new webhooks to the empty initial state", () => {
        const next = WebhooksReducer(undefined, addAll([hook(1, "http://a"), hook(2, "http://b")]));
        expect(next.webhooks.map(w => w.id)).toEqual([1, 2]);
    });

    it("dedups by URL, not by id", () => {
        // Non-obvious: existence is checked on `url`, so a different id with a duplicate URL
        // is skipped.
        const prev = baseState([hook(1, "http://a")]);
        const next = WebhooksReducer(prev, addAll([hook(2, "http://a")]));
        expect(next.webhooks).toHaveLength(1);
        expect(next.webhooks[0].id).toBe(1);
    });
});

describe("WebhooksSlice.create", () => {
    it("rejects a duplicate URL with an error toast and does not call the backend", () => {
        const prev = baseState([hook(1, "http://a")]);
        const next = WebhooksReducer(prev, create({ url: "http://a", events: [] }));

        expect(next.webhooks).toHaveLength(1); // unchanged
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({ id: "webhooks" }));
        expect(mockCreate).not.toHaveBeenCalled();
    });

    it("calls createWebhook for a new URL, then dispatches addAll + success toast on resolve", async () => {
        WebhooksReducer(baseState(), create({ url: "http://new", events: [{ label: "A", value: "a" }] }));

        expect(mockCreate).toHaveBeenCalledWith({
            url: "http://new",
            events: [{ label: "A", value: "a" }]
        });

        // The dispatch + success toast are chained off the resolved promise.
        await Promise.resolve();
        await Promise.resolve();
        expect(mockDispatch).toHaveBeenCalledTimes(1);
        expect(mockSuccess).toHaveBeenCalledWith(expect.objectContaining({ id: "webhooks" }));
    });

    it("shows an error toast (and no success toast) when createWebhook rejects", async () => {
        mockCreate.mockRejectedValueOnce(new Error("boom"));
        WebhooksReducer(baseState(), create({ url: "http://new", events: [] }));

        // Flush the rejected-promise microtasks so the .catch handler runs.
        await Promise.resolve();
        await Promise.resolve();
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({
            id: "webhooks",
            description: expect.stringContaining("Failed to create webhook! Error:")
        }));
        expect(mockSuccess).not.toHaveBeenCalled();
        expect(mockDispatch).not.toHaveBeenCalled();
    });

    it("forwards an HMAC signing secret to createWebhook when one is given", () => {
        WebhooksReducer(baseState(), create({ url: "http://signed", events: [{ label: "A", value: "a" }], secret: "hmac-key" }));
        expect(mockCreate).toHaveBeenCalledWith({
            url: "http://signed",
            events: [{ label: "A", value: "a" }],
            secret: "hmac-key"
        });
    });
});

describe("WebhooksSlice.update", () => {
    it("errors and skips the backend when the id is not found", () => {
        const next = WebhooksReducer(baseState([hook(1, "http://a")]), update({ id: 999, url: "http://x", events: [] }));
        expect(next.webhooks[0].url).toBe("http://a"); // unchanged
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({ id: "webhooks" }));
        expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("updates url + stores event values as a string[] and calls updateWebhook with the raw events", () => {
        const prev = baseState([hook(1, "http://a")]);
        const next = WebhooksReducer(
            prev,
            update({ id: 1, url: "http://a2", events: [{ label: "Msg", value: "new-message" }, { label: "Rd", value: "read" }] })
        );

        // State stores events as a string[] (the backend's shape), not the legacy JSON string.
        expect(next.webhooks[0].url).toBe("http://a2");
        expect(next.webhooks[0].events).toEqual(["new-message", "read"]);

        // The IPC call receives the id, url and the ORIGINAL events array (not stringified).
        expect(mockUpdate).toHaveBeenCalledWith({
            id: 1,
            url: "http://a2",
            events: [{ label: "Msg", value: "new-message" }, { label: "Rd", value: "read" }],
            secret: undefined
        });
    });

    it("shows an error toast (and no success toast) when updateWebhook rejects", async () => {
        mockUpdate.mockRejectedValueOnce(new Error("boom"));
        WebhooksReducer(baseState([hook(1, "http://a")]), update({ id: 1, url: "http://a2", events: [] }));

        await Promise.resolve();
        await Promise.resolve();
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({
            id: "webhooks",
            description: expect.stringContaining("Failed to update webhook! Error:")
        }));
        expect(mockSuccess).not.toHaveBeenCalled();
    });

    it("threads the signing secret through update (state + IPC)", () => {
        const next = WebhooksReducer(
            baseState([hook(1, "http://a")]),
            update({ id: 1, url: "http://a", events: [{ label: "A", value: "a" }], secret: "sig" })
        );
        expect(next.webhooks[0].secret).toBe("sig");
        expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: 1, secret: "sig" }));
    });
});

describe("WebhooksSlice.remove", () => {
    it("errors and skips the backend when the id is not found", () => {
        const next = WebhooksReducer(baseState([hook(1, "http://a")]), remove(999));
        expect(next.webhooks).toHaveLength(1);
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({ id: "webhooks" }));
        expect(mockDelete).not.toHaveBeenCalled();
    });

    it("shows an error toast (and no success toast) when deleteWebhook rejects", async () => {
        mockDelete.mockRejectedValueOnce(new Error("boom"));
        WebhooksReducer(baseState([hook(1, "http://a")]), remove(1));

        await Promise.resolve();
        await Promise.resolve();
        expect(mockError).toHaveBeenCalledWith(expect.objectContaining({
            id: "webhooks",
            description: expect.stringContaining("Failed to delete webhook! Error:")
        }));
        expect(mockSuccess).not.toHaveBeenCalled();
    });

    it("splices the webhook out of state and calls deleteWebhook with its id", () => {
        const prev = baseState([hook(1, "http://a"), hook(2, "http://b")]);
        const next = WebhooksReducer(prev, remove(1));
        expect(next.webhooks.map(w => w.id)).toEqual([2]);
        expect(mockDelete).toHaveBeenCalledWith({ id: 1 });
    });
});
