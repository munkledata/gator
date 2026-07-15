import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// The layout (and the ContactActions/IpcUtils it pulls in) import lib/apiClient, which
// fires real socket code unless stubbed. invoke() is also the data seam for get-contacts.
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("lib/apiClient", () => ({
    invoke: invokeMock,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

// Toasts render via @mantine/notifications; stub so we can assert without a provider.
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

// The add/edit/delete/clear seams — assert these get called by the flows.
vi.mock("app/actions/ContactActions", () => ({
    createContact: vi.fn(),
    deleteContact: vi.fn(),
    updateContact: vi.fn(),
    deleteLocalContacts: vi.fn(),
    addAddressToContact: vi.fn(),
    deleteContactAddress: vi.fn()
}));

import { ContactsLayout } from "./ContactsLayout";
import {
    createContact,
    deleteContact,
    deleteLocalContacts,
    updateContact,
    addAddressToContact
} from "app/actions/ContactActions";
import { showSuccessToast } from "app/utils/ToastUtils";

afterEach(cleanup);

// Two editable (db) contacts + one API contact (non-editable).
const makeContacts = () => [
    {
        id: 1,
        firstName: "Alice",
        lastName: "Anderson",
        displayName: "Alice Anderson",
        phoneNumbers: [{ address: "+15551112222", id: 11 }],
        emails: [],
        avatar: "",
        sourceType: "db"
    },
    {
        id: 2,
        firstName: "Bob",
        lastName: "Baker",
        displayName: "Bob Baker",
        phoneNumbers: [],
        emails: [{ address: "bob@example.com", id: 22 }],
        avatar: "",
        sourceType: "db"
    }
];

// Default invoke behaviour: resolve get-contacts with fixtures, permission Authorized.
const setInvoke = (contacts: any[]) => {
    invokeMock.mockImplementation((channel: string) => {
        if (channel === "get-contacts") return Promise.resolve(contacts);
        if (channel === "contact-permission-status") return Promise.resolve("Authorized");
        return Promise.resolve(undefined);
    });
};

beforeEach(() => {
    vi.clearAllMocks();
    setInvoke(makeContacts());
});

describe("ContactsLayout", () => {
    test("loads and renders a row per contact", async () => {
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Alice Anderson")).toBeInTheDocument();
        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
        // Header shows the filtered count.
        expect(screen.getByText("Contacts (2)")).toBeInTheDocument();
        expect(invokeMock).toHaveBeenCalledWith("get-contacts", ["contactThumbnailImage"]);
    });

    test("shows the empty state when the address book has no contacts", async () => {
        setInvoke([]);
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText(/Gator found no contacts/i)).toBeInTheDocument();
    });

    test("search box filters the visible contacts", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");

        await userEvent.type(screen.getByPlaceholderText("Search Contacts"), "Bob");

        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
        expect(screen.queryByText("Alice Anderson")).not.toBeInTheDocument();
        expect(screen.getByText("Contacts (1)")).toBeInTheDocument();
    });

    test("Refresh Contacts re-fetches and toasts", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");
        invokeMock.mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Refresh Contacts"));

        expect(invokeMock).toHaveBeenCalledWith("get-contacts", ["contactThumbnailImage"]);
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("Clear Local Contacts confirms then calls the delete seam", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Local Contacts"));
        // Confirmation dialog -> accept ("Yes").
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(deleteLocalContacts).toHaveBeenCalled();
    });

    test("editing a contact opens the dialog and Delete calls the delete seam", async () => {
        renderWithProviders(<ContactsLayout />);
        const row = (await screen.findByText("Alice Anderson")).closest("tr") as HTMLElement;

        // First cell is the edit icon; clicking it opens the ContactDialog for that row.
        const cells = within(row).getAllByRole("cell");
        await userEvent.click(cells[0]);

        expect(await screen.findByText("Edit Contact")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        expect(deleteContact).toHaveBeenCalledWith(1);
    });

    test("when permission is not Authorized, Request Permission invokes the request", async () => {
        setInvoke(makeContacts());
        invokeMock.mockImplementation((channel: string) => {
            if (channel === "get-contacts") return Promise.resolve(makeContacts());
            if (channel === "contact-permission-status") return Promise.resolve("Denied");
            if (channel === "request-contact-permission") return Promise.resolve("Authorized");
            return Promise.resolve(undefined);
        });
        renderWithProviders(<ContactsLayout />);

        // refreshPermissionStatus waits ~500ms then reports the status.
        expect(await screen.findByText("Denied", {}, { timeout: 2000 })).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Permissions" }));
        await userEvent.click(await screen.findByText("Request Permission"));

        expect(invokeMock).toHaveBeenCalledWith("request-contact-permission", true);
    });

    test("editing a contact and Save & Close calls the update seam", async () => {
        (updateContact as any).mockResolvedValue({
            firstName: "Alice", lastName: "Anderson", displayName: "Alice A"
        });
        renderWithProviders(<ContactsLayout />);
        const row = (await screen.findByText("Alice Anderson")).closest("tr") as HTMLElement;

        await userEvent.click(within(row).getAllByRole("cell")[0]);
        expect(await screen.findByText("Edit Contact")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Save & Close" }));

        expect(updateContact).toHaveBeenCalledWith(1, expect.objectContaining({ firstName: "Alice" }));
    });

    test("adding an address in the edit dialog calls the add-address seam", async () => {
        (addAddressToContact as any).mockResolvedValue({ address: "new@example.com", id: 99 });
        renderWithProviders(<ContactsLayout />);
        const row = (await screen.findByText("Alice Anderson")).closest("tr") as HTMLElement;

        await userEvent.click(within(row).getAllByRole("cell")[0]);
        await screen.findByText("Edit Contact");
        await userEvent.type(screen.getByPlaceholderText("Add Address"), "new@example.com");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));

        expect(addAddressToContact).toHaveBeenCalledWith(1, "new@example.com", "email");
    });

    test("Add Contact dialog creates via the create seam", async () => {
        // createContact resolves a contact so onCreate's address-patching branch runs.
        (createContact as any).mockResolvedValue({ id: 99, addresses: [] });
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Add Contact"));

        await userEvent.type(await screen.findByPlaceholderText("Tim"), "Carol");
        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(createContact).toHaveBeenCalled();
    });
});
