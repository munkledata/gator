import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// WebhooksTable -> WebhooksSlice -> IpcUtils imports `invoke` from lib/apiClient at
// module load. Mock it so importing never touches the network, and so the `remove`
// action's async delete-webhook call never fires a real IPC request. The invoke mock
// returns a promise that never settles, so no success/error toast side-effects run.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { WebhooksTable } from "./WebhooksTable";
import type { WebhookItem } from "../../slices/WebhooksSlice";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

const makeWebhooks = (): WebhookItem[] => [
    // events as a string[] — the real backend shape (a JSON string used to crash the table).
    { id: 1, url: "https://example.com/hook", events: ["new-message"], created: new Date() },
    // legacy JSON-string shape must still render (not crash), proving parseWebhookEvents handles both.
    { id: 2, url: "https://other.test/cb", events: JSON.stringify(["*"]) as unknown as string[], created: new Date() }
];

describe("WebhooksTable", () => {
    test("renders each webhook's url and human-readable event labels", () => {
        const webhooks = makeWebhooks();
        renderWithProviders(<WebhooksTable webhooks={webhooks} />, {
            preloadedState: { webhookStore: { webhooks } }
        });

        expect(screen.getByText("https://example.com/hook")).toBeInTheDocument();
        expect(screen.getByText("https://other.test/cb")).toBeInTheDocument();
        expect(screen.getByText("New Messages")).toBeInTheDocument();
        expect(screen.getByText("All Events")).toBeInTheDocument();
    });

    test("clicking a row's delete icon removes that webhook (by id) from the store", async () => {
        const webhooks = makeWebhooks();
        const { store } = renderWithProviders(<WebhooksTable webhooks={webhooks} />, {
            preloadedState: { webhookStore: { webhooks } }
        });

        expect(store.getState().webhookStore.webhooks).toHaveLength(2);

        const row = screen.getByText("https://example.com/hook").closest("tr");
        await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Delete webhook" }));

        expect(store.getState().webhookStore.webhooks.map((w) => w.id)).toEqual([2]);
    });
});
