import React from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
    cleanup,
    renderWithProviders,
    screen,
    userEvent,
    waitFor
} from "../../../test/testUtils";
import { AddWebhookDialog } from "./AddWebhookDialog";
import type { WebhookItem } from "../../utils/WebhooksApi";
import { ApiError } from "../../../lib/apiClient";

afterEach(cleanup);

const configuredWebhook: WebhookItem = {
    id: "webhook-string-id",
    url: "https://edit.example.com/callback",
    events: ["new-message"],
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
    secretConfigured: true
};

const makeRef = () => React.createRef<HTMLElement>();

function setup(overrides: Partial<React.ComponentProps<typeof AddWebhookDialog>> = {}) {
    const onClose = vi.fn();
    const onCreate = vi.fn().mockResolvedValue(undefined);
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    renderWithProviders(
        <AddWebhookDialog
            isOpen
            modalRef={makeRef()}
            onClose={onClose}
            onCreate={onCreate}
            onUpdate={onUpdate}
            {...overrides}
        />
    );
    return { onClose, onCreate, onUpdate };
}

describe("AddWebhookDialog", () => {
    test("renders create mode with All Events selected and an optional blank secret", () => {
        setup();

        expect(screen.getByRole("dialog", { name: "Add a new Webhook" })).toBeInTheDocument();
        expect(screen.getByLabelText("URL")).toHaveValue("");
        expect(screen.getAllByText("All Events").length).toBeGreaterThan(0);
        expect(screen.getByLabelText("Signing Secret (optional)")).toHaveAccessibleDescription(
            "The server stores this value for HMAC-SHA256 signing but will not return it later."
        );
    });

    test("validates required URL and events before calling the API callback", async () => {
        const { onCreate } = setup();

        await userEvent.click(screen.getByRole("button", { name: "Add Webhook" }));
        const url = screen.getByLabelText("URL");
        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent("Please enter a webhook URL!");
        expect(url).toHaveAttribute("aria-invalid", "true");
        expect(url).toHaveAccessibleDescription("Please enter a webhook URL!");
        expect(url).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();

        await userEvent.type(url, "https://example.com/hook");
        const events = screen.getByRole("textbox", { name: "Event Subscriptions" });
        await userEvent.click(events);
        await userEvent.keyboard("{Backspace}");
        await userEvent.click(screen.getByRole("button", { name: "Add Webhook" }));

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Please select at least 1 event to subscribe to!"
        );
        expect(events).toHaveAttribute("aria-invalid", "true");
        expect(events).toHaveAccessibleDescription(
            "Please select at least 1 event to subscribe to!"
        );
        expect(events).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("submits create fields and closes only after the callback confirms success", async () => {
        let resolveCreate!: () => void;
        const pending = new Promise<void>(resolve => {
            resolveCreate = resolve;
        });
        const onCreate = vi.fn(() => pending);
        const { onClose } = setup({ onCreate });

        await userEvent.type(screen.getByLabelText("URL"), "https://example.com/hook");
        await userEvent.type(screen.getByLabelText("Signing Secret (optional)"), "hmac-key");
        await userEvent.click(screen.getByRole("button", { name: "Add Webhook" }));

        expect(onCreate).toHaveBeenCalledWith({
            url: "https://example.com/hook",
            events: ["*"],
            secret: "hmac-key"
        });
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole("form", { name: "Create webhook" })).toHaveAttribute(
            "aria-busy",
            "true"
        );

        resolveCreate();
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    });

    test("never prefills a redacted secret and omits it when edit mode keeps the current value", async () => {
        const { onClose, onUpdate } = setup({ editingWebhook: configuredWebhook });

        expect(screen.getByRole("dialog", { name: "Edit Webhook" })).toBeInTheDocument();
        expect(screen.getByLabelText("URL")).toHaveValue(configuredWebhook.url);
        expect(screen.getByText(/value is hidden and cannot be prefilled/i)).toBeInTheDocument();
        expect(screen.getByRole("radiogroup", { name: "Signing secret" })).toHaveAccessibleDescription(
            /value is hidden and cannot be prefilled/i
        );
        expect(screen.queryByLabelText("Signing Secret (optional)")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("New signing secret")).not.toBeInTheDocument();
        expect(screen.getByLabelText("Keep existing secret")).toBeChecked();

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(onUpdate).toHaveBeenCalledWith(configuredWebhook.id, {
            url: configuredWebhook.url,
            events: configuredWebhook.events
        });
        expect(onUpdate.mock.calls[0]?.[1]).not.toHaveProperty("secret");
    });

    test("keeps a saved event the menu does not offer and shows it as a checked box", async () => {
        const retired: WebhookItem = { ...configuredWebhook, events: ["new-message", "scheduled-message-error"] };
        const { onUpdate } = setup({ editingWebhook: retired });

        const retiredBox = screen.getByRole("checkbox", { name: "scheduled-message-error (never sent to webhooks)" });
        expect(retiredBox).toBeChecked();
        expect(screen.getByText("2 selected")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(retired.id, {
            url: retired.url,
            events: ["new-message", "scheduled-message-error"]
        }));
    });

    test("drops a saved event the menu does not offer only after the user unchecks it", async () => {
        const retired: WebhookItem = { ...configuredWebhook, events: ["new-message", "scheduled-message-error"] };
        const { onUpdate } = setup({ editingWebhook: retired });

        const retiredBox = screen.getByRole("checkbox", { name: "scheduled-message-error (never sent to webhooks)" });
        await userEvent.click(retiredBox);
        expect(retiredBox).not.toBeChecked();
        expect(screen.getByText("1 selected")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(retired.id, {
            url: retired.url,
            events: ["new-message"]
        }));
    });

    test("requires and sends a new value only after Replace secret is selected", async () => {
        const { onUpdate } = setup({ editingWebhook: configuredWebhook });

        await userEvent.click(screen.getByLabelText("Replace secret"));
        expect(screen.getByLabelText("New signing secret")).toHaveValue("");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));
        const secret = screen.getByLabelText("New signing secret");
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Please enter a replacement signing secret!"
        );
        expect(secret).toHaveAccessibleDescription(
            "Please enter a replacement signing secret!"
        );
        expect(secret).toHaveFocus();
        expect(onUpdate).not.toHaveBeenCalled();

        await userEvent.type(secret, "replacement-key");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(
            configuredWebhook.id,
            {
                url: configuredWebhook.url,
                events: configuredWebhook.events,
                secret: "replacement-key"
            }
        ));
    });

    test("sends null only after Remove secret is explicitly selected", async () => {
        const { onUpdate } = setup({ editingWebhook: configuredWebhook });

        await userEvent.click(screen.getByLabelText("Remove secret"));
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(
            configuredWebhook.id,
            {
                url: configuredWebhook.url,
                events: configuredWebhook.events,
                secret: null
            }
        ));
    });

    test.each([
        {
            label: "Error",
            rejection: new Error("/Users/private/webhooks.json signing-secret=WEBHOOK_ERROR_SECRET"),
            canary: "WEBHOOK_ERROR_SECRET"
        },
        {
            label: "string",
            rejection: "WEBHOOK_STRING_REJECTION_CANARY",
            canary: "WEBHOOK_STRING_REJECTION_CANARY"
        },
        {
            label: "ApiError",
            rejection: new ApiError(
                "provider rejected /Users/private/webhooks.json token=WEBHOOK_API_TOKEN",
                500,
                "private_provider_failure"
            ),
            canary: "WEBHOOK_API_TOKEN"
        },
        {
            label: "hostile object",
            rejection: {
                toString: () => {
                    throw new Error("WEBHOOK_TOSTRING_CANARY");
                }
            },
            canary: "WEBHOOK_TOSTRING_CANARY"
        }
    ])("keeps a failed edit open and contains a $label rejection", async ({ rejection, canary }) => {
        const onUpdate = vi.fn().mockRejectedValue(rejection);
        const { onClose } = setup({ editingWebhook: configuredWebhook, onUpdate });

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not save webhook: The server did not accept the request. Please try again."
        );
        expect(alert).not.toHaveTextContent(canary);
        expect(alert).toHaveFocus();
        expect(onClose).not.toHaveBeenCalled();
    });

    test("contains a failed create API rejection without reflecting its detail", async () => {
        const canary = "WEBHOOK_CREATE_SECRET_CANARY";
        const onCreate = vi.fn().mockRejectedValue(
            new ApiError(`/Users/private/create.json signing-secret=${canary}`, 500, "private_create_failure")
        );
        const { onClose } = setup({ onCreate });

        await userEvent.type(screen.getByLabelText("URL"), "https://example.com/hook");
        await userEvent.click(screen.getByRole("button", { name: "Add Webhook" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not save webhook: The server did not accept the request. Please try again."
        );
        expect(alert).not.toHaveTextContent(canary);
        expect(alert).toHaveFocus();
        expect(onClose).not.toHaveBeenCalled();
    });

    test("submits the form with the Enter key", async () => {
        const { onCreate } = setup();

        const url = screen.getByLabelText("URL");
        await userEvent.type(url, "https://example.com/keyboard-hook{Enter}");

        await waitFor(() => expect(onCreate).toHaveBeenCalledWith({
            url: "https://example.com/keyboard-hook",
            events: ["*"]
        }));
    });

    test("rejects a private target on Enter before transport and focuses the URL", async () => {
        const { onCreate } = setup();
        const url = screen.getByLabelText("URL");

        await userEvent.type(url, "https://127.0.0.1/private-target{Enter}");

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Enter a public HTTPS webhook URL."
        );
        expect(url).toHaveAttribute("aria-invalid", "true");
        expect(url).toHaveAccessibleDescription("Enter a public HTTPS webhook URL.");
        expect(url).toHaveFocus();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("traps focus and Escape closes without submitting, then restores the opener", async () => {
        const onCreate = vi.fn().mockResolvedValue(undefined);
        const onUpdate = vi.fn().mockResolvedValue(undefined);

        const Harness = (): React.JSX.Element => {
            const [isOpen, setIsOpen] = React.useState(false);
            const modalRef = React.useRef<HTMLElement>(null);

            return (
                <>
                    <button type="button" onClick={() => setIsOpen(true)}>
                        Open Add Webhook
                    </button>
                    <AddWebhookDialog
                        isOpen={isOpen}
                        modalRef={modalRef}
                        onClose={() => setIsOpen(false)}
                        onCreate={onCreate}
                        onUpdate={onUpdate}
                    />
                </>
            );
        };
        renderWithProviders(<Harness />);

        const opener = screen.getByRole("button", { name: "Open Add Webhook" });
        await userEvent.click(opener);

        const url = await screen.findByLabelText("URL");
        const submit = screen.getByRole("button", { name: "Add Webhook" });
        await waitFor(() => expect(url).toHaveFocus());

        submit.focus();
        await userEvent.tab();
        expect(url).toHaveFocus();

        await userEvent.tab({ shift: true });
        expect(submit).toHaveFocus();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onCreate).not.toHaveBeenCalled();
        expect(onUpdate).not.toHaveBeenCalled();
    });

    test("cancel calls onCancel and closes without submitting", async () => {
        const onCancel = vi.fn();
        const { onClose, onCreate, onUpdate } = setup({ onCancel });

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledOnce();
        expect(onClose).toHaveBeenCalledOnce();
        expect(onCreate).not.toHaveBeenCalled();
        expect(onUpdate).not.toHaveBeenCalled();
    });
});
