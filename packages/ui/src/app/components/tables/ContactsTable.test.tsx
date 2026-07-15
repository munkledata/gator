import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// ContactsTable -> ContactDialog -> ToastUtils, and testUtils itself transitively loads
// lib/apiClient. Mock it so importing never touches the network/socket at module load.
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

    test("clicking an editable (db) contact row opens the edit dialog; Delete fires onDelete with the numeric id", async () => {
        const onDelete = vi.fn();
        renderWithProviders(<ContactsTable contacts={makeContacts()} onDelete={onDelete} />);

        // Click the first (Edit) cell of the db contact's row to open the dialog.
        const row = screen.getByText("Tim Apple").closest("tr") as HTMLElement;
        const editCell = within(row).getAllByRole("cell")[0];
        await userEvent.click(editCell);

        // Dialog opens in edit mode.
        expect(await screen.findByText("Edit Contact")).toBeInTheDocument();

        // Deleting from the dialog calls onDelete with Number.parseInt(id) === 5.
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));
        expect(onDelete).toHaveBeenCalledWith(5);
    });

    test("clicking an api (non-editable) contact row does not open the dialog", async () => {
        renderWithProviders(<ContactsTable contacts={makeContacts()} />);

        const row = screen.getByText("Read Only").closest("tr") as HTMLElement;
        const editCell = within(row).getAllByRole("cell")[0];
        await userEvent.click(editCell);

        // sourceType 'api' short-circuits the open handler.
        expect(screen.queryByText("Edit Contact")).not.toBeInTheDocument();
    });
});
