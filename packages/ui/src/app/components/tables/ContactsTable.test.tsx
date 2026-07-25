import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../../test/testUtils";

// testUtils transitively loads lib/apiClient (slice -> IpcUtils); mock it so importing
// never touches the network/socket at module load.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { ContactsTable } from "./ContactsTable";
import type { ContactItem } from "./ContactsTable";

afterEach(cleanup);

const makeContacts = (): ContactItem[] => [
    {
        id: "5",
        firstName: "Tim",
        lastName: "Apple",
        displayName: "Tim Apple",
        phoneNumbers: [{ address: "+15551234567" }],
        emails: [{ address: "tim@apple.com" }],
        birthday: "",
        avatar: "",
        sourceType: "db"
    },
    {
        id: "api-9",
        firstName: "Read",
        lastName: "Only",
        displayName: "",
        phoneNumbers: [{ address: "+15559998888" }],
        emails: [],
        birthday: "",
        avatar: "",
        sourceType: "api"
    }
];

describe("ContactsTable", () => {
    test("renders a row per contact with the resolved name and address badges", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);

        // db contact uses its displayName; api contact (no displayName) falls back to first+last.
        expect(screen.getByText("Tim Apple")).toBeInTheDocument();
        expect(screen.getByText("Read Only")).toBeInTheDocument();
        expect(screen.getByText("+15551234567")).toBeInTheDocument();
        expect(screen.getByText("tim@apple.com")).toBeInTheDocument();
        expect(screen.getByText("+15559998888")).toBeInTheDocument();
    });

    test("is read-only: no Edit column or edit affordance (Gator does not write the address book)", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);

        expect(screen.queryByText("Edit")).not.toBeInTheDocument();
        // The header is Avatar / Display Name / Addresses only.
        const headers = screen.getAllByRole("columnheader").map(h => h.textContent);
        expect(headers).toEqual(["Avatar", "Display Name", "Addresses"]);
    });

    test("shows an N/A badge when a contact has no avatar", () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);
        // Both fixtures have empty avatars → each row shows the N/A placeholder.
        expect(screen.getAllByText("N/A").length).toBe(2);
    });

    test("renders the avatar image (not the N/A badge) when a contact has avatar data", () => {
        // base64 of "avatardata" — a non-empty avatar string exercises the truthy branch.
        const avatarData = "YXZhdGFyZGF0YQ==";
        const [withAvatar] = makeContacts();
        renderWithProviders(<ContactsTable contacts={[{ ...withAvatar, avatar: avatarData }]} />);

        // The image branch renders an <img> with the base64 data URI...
        const img = document.querySelector("img") as HTMLImageElement | null;
        expect(img).not.toBeNull();
        expect(img?.getAttribute("src")).toBe(`data:image/jpeg;base64,${avatarData}`);
        // ...and NOT the N/A placeholder for that row.
        expect(screen.queryByText("N/A")).not.toBeInTheDocument();
    });
});
