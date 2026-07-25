import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// The layout imports lib/apiClient, which fires real socket code unless stubbed. invoke()
// is also the data seam for get-contacts / permission status.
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

import { ContactsLayout } from "./ContactsLayout";
import { showSuccessToast } from "app/utils/ToastUtils";

afterEach(cleanup);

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

describe("ContactsLayout (read-only)", () => {
    test("loads and renders a row per contact", async () => {
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Alice Anderson")).toBeInTheDocument();
        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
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

    test("the Manage menu offers only read actions — no Add/Import/Clear write options", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await screen.findByText("Refresh Contacts");
        expect(screen.queryByText("Add Contact")).not.toBeInTheDocument();
        expect(screen.queryByText("Import VCF")).not.toBeInTheDocument();
        expect(screen.queryByText("Clear Local Contacts")).not.toBeInTheDocument();
    });

    test("when get-contacts fails, the spinner clears and the empty state renders", async () => {
        invokeMock.mockImplementation((channel: string) => {
            if (channel === "get-contacts") return Promise.reject(new Error("boom"));
            if (channel === "contact-permission-status") return Promise.resolve("Authorized");
            return Promise.resolve(undefined);
        });
        const { container } = renderWithProviders(<ContactsLayout />);

        // The catch clears loading, so the empty state (not the spinner) is shown.
        expect(await screen.findByText(/Gator found no contacts/i)).toBeInTheDocument();
        expect(container.querySelector(".mantine-Loader-root")).not.toBeInTheDocument();
    });

    test("when the permission status lookup fails, Status shows 'Unknown'", async () => {
        invokeMock.mockImplementation((channel: string) => {
            if (channel === "get-contacts") return Promise.resolve(makeContacts());
            if (channel === "contact-permission-status") return Promise.reject(new Error("nope"));
            return Promise.resolve(undefined);
        });
        renderWithProviders(<ContactsLayout />);

        // refreshPermissionStatus waits ~500ms then the catch sets 'Unknown'.
        expect(await screen.findByText("Unknown", {}, { timeout: 2000 })).toBeInTheDocument();
    });

    test("when permission is not Authorized, Request Permission invokes the request", async () => {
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
});
