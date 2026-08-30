import { describe, test, expect, vi, afterEach, beforeEach } from "vitest";
import { renderWithProviders, screen, cleanup, waitFor } from "../../../test/testUtils";

const { requestBlob, createObjectURL, revokeObjectURL } = vi.hoisted(() => ({
    requestBlob: vi.fn(),
    createObjectURL: vi.fn(() => "blob:contact-avatar"),
    revokeObjectURL: vi.fn()
}));
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn(), requestBlob }
}));

import { ContactsTable, type ContactItem } from "./ContactsTable";

const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

const restoreUrlMethod = (name: "createObjectURL" | "revokeObjectURL", descriptor?: PropertyDescriptor): void => {
    if (descriptor) Object.defineProperty(URL, name, descriptor);
    else Reflect.deleteProperty(URL, name);
};

afterEach(() => {
    cleanup();
    restoreUrlMethod("createObjectURL", originalCreateObjectUrl);
    restoreUrlMethod("revokeObjectURL", originalRevokeObjectUrl);
});
beforeEach(() => {
    vi.clearAllMocks();
    requestBlob.mockResolvedValue(new Blob(["avatar"]));
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
});

const makeContacts = (): ContactItem[] => [
    {
        id: "5",
        firstName: "Tim",
        lastName: "Apple",
        displayName: "Tim Apple",
        phoneNumbers: ["+15551234567"],
        emails: ["tim@apple.com"],
        hasAvatar: false,
        avatarEtag: null
    },
    {
        id: "api-9",
        firstName: "Read",
        lastName: "Only",
        displayName: "",
        phoneNumbers: ["+15559998888"],
        emails: [],
        hasAvatar: false,
        avatarEtag: null
    }
];

describe("ContactsTable", () => {
    test("renders string-array addresses and a safe fallback name", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);

        expect(screen.getByRole("region", { name: "Contacts table" }))
            .toHaveAttribute("tabindex", "0");
        expect(screen.getByText("Contacts available to connected Gator clients")).toBeInTheDocument();
        expect(screen.getByText("Tim Apple")).toBeInTheDocument();
        expect(screen.getByText("Read Only")).toBeInTheDocument();
        expect(screen.getByText("+15551234567")).toBeInTheDocument();
        expect(screen.getByText("tim@apple.com")).toBeInTheDocument();
        expect(screen.getByText("+15559998888")).toBeInTheDocument();
    });

    test("is read-only and shows placeholders for absent avatars", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);
        expect(screen.queryByText("Edit")).not.toBeInTheDocument();
        expect(screen.getAllByRole("columnheader").map(header => header.textContent)).toEqual([
            "Avatar", "Display Name", "Addresses"
        ]);
        expect(screen.getAllByText("N/A")).toHaveLength(2);
        expect(requestBlob).not.toHaveBeenCalled();
    });

    test("opts placeholder and address badges into Gator's automatic contrast styles", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);

        const placeholderBadge = screen.getAllByText("N/A")[0].closest(".mantine-Badge-root");
        const addressBadge = screen.getByText("+15551234567").closest(".mantine-Badge-root");

        for (const badge of [placeholderBadge, addressBadge]) {
            expect(badge).toHaveStyle({
                "--badge-bg": "var(--mantine-color-gator-filled)",
                "--badge-color": "var(--mantine-color-black)"
            });
        }
    });

    test("loads an avatar through the authenticated blob client and revokes its object URL", async () => {
        const [contact] = makeContacts();
        const { unmount } = renderWithProviders(
            <ContactsTable contacts={[{ ...contact, hasAvatar: true, avatarEtag: "photo-v2" }]} />
        );

        await waitFor(() => expect(document.querySelector("img")?.getAttribute("src")).toBe("blob:contact-avatar"));
        const avatar = document.querySelector('img[src="blob:contact-avatar"]');
        expect(avatar).toHaveAttribute("alt", "");
        expect(screen.queryByRole("img")).not.toBeInTheDocument();
        expect(requestBlob).toHaveBeenCalledWith("/api/v1/contact/5/avatar?size=thumb&etag=photo-v2");
        expect(screen.queryByText("N/A")).not.toBeInTheDocument();

        unmount();
        expect(revokeObjectURL).toHaveBeenCalledWith("blob:contact-avatar");
    });

    test("keeps the placeholder when an advertised avatar cannot be loaded", async () => {
        requestBlob.mockRejectedValue(new Error("avatar unavailable"));
        const [contact] = makeContacts();
        renderWithProviders(<ContactsTable contacts={[{ ...contact, hasAvatar: true, avatarEtag: "photo-v3" }]} />);

        await waitFor(() => expect(requestBlob).toHaveBeenCalled());
        expect(screen.getByText("N/A")).toBeInTheDocument();
    });
});
