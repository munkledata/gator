import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, makeStore, screen, userEvent, cleanup } from "../../../test/testUtils";

// AddWebhookDialog dispatches create/update, whose reducers call into IpcUtils ->
// lib/apiClient. Mock it with a never-settling invoke so the async createWebhook/
// updateWebhook calls never resolve (no addAll dispatch to the app singleton store,
// no toast side-effects), exactly like WebhooksTable's test does.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { AddWebhookDialog } from "./AddWebhookDialog";
import type { WebhookItem } from "../../slices/WebhooksSlice";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);

const makeRef = () => React.createRef<HTMLElement>();

// Build the store and spy on dispatch BEFORE rendering so the component's
// useAppDispatch() call captures the already-spied dispatch.
const setup = (props: Partial<React.ComponentProps<typeof AddWebhookDialog>>, webhooks: WebhookItem[] = []) => {
    const store = makeStore({ webhookStore: { webhooks } });
    const dispatchSpy = vi.spyOn(store, "dispatch");
    const onClose = vi.fn();
    renderWithProviders(
        <AddWebhookDialog isOpen modalRef={makeRef()} onClose={onClose} {...props} />,
        { store }
    );
    return { store, dispatchSpy, onClose };
};

// The MultiSelect search input has no accessible name; the URL input is the
// first textbox, the MultiSelect input the second.
const getEventInput = () => screen.getAllByRole("textbox")[1];

describe("AddWebhookDialog", () => {
    test("renders the create heading and defaults the event select to All Events", () => {
        setup({});

        expect(screen.getByText("Add a new Webhook")).toBeInTheDocument();
        expect(screen.getByLabelText("URL")).toBeInTheDocument();
        // The default selectedEvents is the "All Events" option (shown as a pill,
        // plus the same label in the dropdown option list).
        expect(screen.getAllByText("All Events").length).toBeGreaterThan(0);
    });

    test("shows a URL error and dispatches nothing when the URL is empty", async () => {
        const { dispatchSpy } = setup({});

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(screen.getByText("Please enter a webhook URL!")).toBeInTheDocument();
        expect(dispatchSpy).not.toHaveBeenCalled();
    });

    test("dispatches a create action with the URL and selected events, then closes", async () => {
        const { dispatchSpy, onClose } = setup({});

        await userEvent.type(screen.getByLabelText("URL"), "https://example.com/hook");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        const action = dispatchSpy.mock.calls[0][0] as {
            type: string;
            payload: { url: string; events: Array<{ value: string }> };
        };
        expect(action.type).toBe("webhooks/create");
        expect(action.payload.url).toBe("https://example.com/hook");
        // Default subscription is the "All Events" (*) option.
        expect(action.payload.events.map((e) => e.value)).toEqual(["*"]);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("dispatches the typed HMAC signing secret on create", async () => {
        const { dispatchSpy } = setup({});

        await userEvent.type(screen.getByLabelText("URL"), "https://example.com/hook");
        await userEvent.type(screen.getByLabelText("Signing Secret (optional)"), "hmac-key");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const action = dispatchSpy.mock.calls[0][0] as { payload: { secret?: string } };
        expect(action.payload.secret).toBe("hmac-key");
    });

    test("lets the user add another event subscription before saving", async () => {
        const { dispatchSpy } = setup({});

        await userEvent.type(screen.getByLabelText("URL"), "https://example.com/hook");

        // Open the MultiSelect (a Mantine combobox rendering options into a portal)
        // and pick an additional event by its visible label.
        await userEvent.click(getEventInput());
        await userEvent.click(screen.getByText("New Messages"));

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const action = dispatchSpy.mock.calls[0][0] as {
            payload: { events: Array<{ value: string }> };
        };
        const values = action.payload.events.map((e) => e.value);
        expect(values).toContain("*");
        expect(values).toContain("new-message");
    });

    test("prefills the URL, events and secret from an existing webhook (edit mode)", async () => {
        const existing: WebhookItem = {
            id: 7,
            url: "https://edit.example/cb",
            events: ["new-message"],
            secret: "existing-secret",
            created: new Date()
        };
        const { dispatchSpy } = setup({ existingId: 7 }, [existing]);

        // URL + secret should be prefilled so an edit that doesn't touch them keeps them.
        expect(screen.getByLabelText("URL")).toHaveValue("https://edit.example/cb");
        expect(screen.getByLabelText("Signing Secret (optional)")).toHaveValue("existing-secret");

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(dispatchSpy).toHaveBeenCalledTimes(1);
        const action = dispatchSpy.mock.calls[0][0] as {
            type: string;
            payload: { id: number; url: string; events: Array<{ value: string }>; secret?: string };
        };
        expect(action.type).toBe("webhooks/update");
        expect(action.payload.id).toBe(7);
        expect(action.payload.url).toBe("https://edit.example/cb");
        expect(action.payload.events.map((e) => e.value)).toEqual(["new-message"]);
        expect(action.payload.secret).toBe("existing-secret");
    });

    test("shows an events error when saving an edited webhook that has no events", async () => {
        // A webhook whose stored events array is empty -> selectedEvents becomes [],
        // which trips the "select at least 1 event" validation branch on save.
        const existing: WebhookItem = {
            id: 9,
            url: "https://noevents.example/cb",
            events: JSON.stringify([]),
            created: new Date()
        };
        const { dispatchSpy } = setup({ existingId: 9 }, [existing]);

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(
            screen.getByText("Please select at least 1 event to subscribe to!")
        ).toBeInTheDocument();
        expect(dispatchSpy).not.toHaveBeenCalled();
    });

    test("cancel fires onCancel and closes without dispatching", async () => {
        const onCancel = vi.fn();
        const { dispatchSpy, onClose } = setup({ onCancel });

        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(dispatchSpy).not.toHaveBeenCalled();
    });
});
