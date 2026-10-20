import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, within } from "../../../test/testUtils";
import { WebhooksTable } from "./WebhooksTable";
import type { WebhookItem } from "../../utils/WebhooksApi";

afterEach(cleanup);

const webhooks: WebhookItem[] = [
    {
        id: "webhook-string-id-1",
        url: "https://example.com/hook",
        events: ["new-message"],
        createdAt: 1_800_000_000_000,
        lastUsedAt: null,
        secretConfigured: true
    },
    {
        id: "webhook-string-id-2",
        url: "https://other.test/cb",
        events: ["*"],
        createdAt: 1_800_000_000_001,
        lastUsedAt: null,
        secretConfigured: false
    }
];

describe("WebhooksTable", () => {
    test("renders strict event arrays and safe signing-secret status", () => {
        renderWithProviders(<WebhooksTable webhooks={webhooks} />);

        expect(screen.getByRole("region", { name: "Webhooks table" })).toHaveAttribute("tabindex", "0");
        expect(screen.getByText("https://example.com/hook")).toBeInTheDocument();
        expect(screen.getByText("https://other.test/cb")).toBeInTheDocument();
        expect(screen.getByText("New Messages")).toBeInTheDocument();
        expect(screen.getByText("All Events")).toBeInTheDocument();
        expect(screen.getByText("Configured")).toBeInTheDocument();
        expect(screen.getByText("Not configured")).toBeInTheDocument();
    });

    test("names a saved event the menu does not offer instead of showing Unknown", () => {
        renderWithProviders(
            <WebhooksTable webhooks={[{ ...webhooks[0], events: ["new-message", "scheduled-message-error"] }]} />
        );

        expect(screen.getByText("New Messages, scheduled-message-error (never sent to webhooks)")).toBeInTheDocument();
        expect(screen.queryByText(/Unknown/)).not.toBeInTheDocument();
    });

    test("says Last delivered means an accepted delivery and where repeated failures show up", () => {
        renderWithProviders(<WebhooksTable webhooks={webhooks} />);

        expect(screen.getByRole("columnheader", { name: "Last delivered" })).toBeInTheDocument();
        expect(screen.queryByRole("columnheader", { name: "Last Used" })).not.toBeInTheDocument();
        expect(screen.getByText(/^These callbacks receive Gator events\./)).toHaveTextContent(
            "These callbacks receive Gator events. Last delivered is the last time the receiver accepted an event " +
                "(updated at most once a minute). A time saved by an older version of Gator can be from an attempt " +
                "that failed; the next accepted delivery replaces it. When deliveries keep failing, Gator writes a " +
                "warning to its log and shows webhooks as degraded in the service status on the Home page."
        );
    });

    test("marks an unsafe legacy destination as blocked until it is edited or deleted", () => {
        const legacyWebhook: WebhookItem = {
            ...webhooks[0],
            id: "legacy-private-webhook",
            url: "http://192.168.1.20:8000/hook"
        };

        renderWithProviders(<WebhooksTable webhooks={[legacyWebhook]} onEdit={vi.fn()} onDelete={vi.fn()} />);

        const row = screen.getByText(legacyWebhook.url).closest("tr");
        expect(row).not.toBeNull();
        expect(within(row as HTMLElement).getByText(/Delivery blocked by current policy/)).toHaveTextContent(
            "Edit to a public HTTPS URL or delete this legacy webhook."
        );
    });

    test("shows Never as Last delivered for a blocked row, even when an older version saved a time", () => {
        // Older versions saved a time after every attempt, including the blocked ones.
        const savedAt = 1_800_000_000_000;
        const blockedWebhook: WebhookItem = {
            ...webhooks[0],
            id: "legacy-blocked-webhook",
            url: "http://192.168.1.20:8000/hook",
            lastUsedAt: savedAt
        };
        const deliveredWebhook: WebhookItem = { ...webhooks[1], lastUsedAt: savedAt };

        renderWithProviders(<WebhooksTable webhooks={[blockedWebhook, deliveredWebhook]} />);

        const blockedRow = screen.getByText(blockedWebhook.url).closest("tr") as HTMLElement;
        expect(within(blockedRow).getByText("Never")).toBeInTheDocument();
        expect(within(blockedRow).queryByText(new Date(savedAt).toLocaleString())).not.toBeInTheDocument();
        const deliveredRow = screen.getByText(deliveredWebhook.url).closest("tr") as HTMLElement;
        expect(within(deliveredRow).getByText(new Date(savedAt).toLocaleString())).toBeInTheDocument();
    });

    test("uses stable named native buttons with decorative icons", () => {
        renderWithProviders(<WebhooksTable webhooks={webhooks} onEdit={vi.fn()} onDelete={vi.fn()} />);

        for (const webhook of webhooks) {
            for (const action of ["Edit", "Delete"]) {
                const button = screen.getByRole("button", {
                    name: `${action} webhook ${webhook.url}`
                });
                expect(button.tagName).toBe("BUTTON");
                expect(button).toHaveAttribute("type", "button");
                expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            }
        }
    });

    test("passes complete string-id records from Enter and Space activation", async () => {
        const onEdit = vi.fn();
        const onDelete = vi.fn();
        renderWithProviders(<WebhooksTable webhooks={webhooks} onEdit={onEdit} onDelete={onDelete} />);

        const row = screen.getByText(webhooks[0].url).closest("tr");
        const editButton = within(row as HTMLElement).getByRole("button", {
            name: `Edit webhook ${webhooks[0].url}`
        });
        const deleteButton = within(row as HTMLElement).getByRole("button", {
            name: `Delete webhook ${webhooks[0].url}`
        });

        editButton.focus();
        expect(editButton).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        deleteButton.focus();
        expect(deleteButton).toHaveFocus();
        await userEvent.keyboard(" ");

        expect(onEdit).toHaveBeenCalledOnce();
        expect(onEdit).toHaveBeenCalledWith(webhooks[0]);
        expect(onDelete).toHaveBeenCalledOnce();
        expect(onDelete).toHaveBeenCalledWith(webhooks[0]);
    });

    test("does not offer mutation controls without explicit handlers", () => {
        renderWithProviders(<WebhooksTable webhooks={webhooks} />);

        expect(screen.queryByRole("button", { name: /Edit webhook/ })).not.toBeInTheDocument();
        expect(screen.getAllByRole("button", { name: /Delete webhook/ })).toHaveLength(2);
        expect(screen.getAllByRole("button", { name: /Delete webhook/ })[0]).toBeDisabled();
    });
});
