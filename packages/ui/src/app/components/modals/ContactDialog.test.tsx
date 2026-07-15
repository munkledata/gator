import React from "react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, within, userEvent, cleanup } from "../../../test/testUtils";

// ContactDialog calls showErrorToast (for duplicate addresses). Mock the exact
// specifier the component imports so we can assert on it without a real toast.
vi.mock("app/utils/ToastUtils", () => ({
    showErrorToast: vi.fn(),
    showSuccessToast: vi.fn()
}));

import { ContactDialog } from "./ContactDialog";
import { showErrorToast } from "app/utils/ToastUtils";
import type { ContactItem } from "../tables/ContactsTable";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const makeRef = () => React.createRef<HTMLElement>();

const makeContact = (overrides: Partial<ContactItem> = {}): ContactItem => ({
    id: "42",
    firstName: "Tim",
    lastName: "Apple",
    displayName: "Tim Apple",
    phoneNumbers: [{ address: "5551234", id: 100 }],
    emails: [{ address: "tim@apple.com", id: 200 }],
    birthday: "",
    avatar: "",
    sourceType: "db",
    ...overrides
});

describe("ContactDialog", () => {
    test("renders the create heading and Create/Cancel buttons when there is no existing contact", () => {
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        expect(screen.getByText("Add a new Contact")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    });

    test("auto-fills the display name from first and last name until it is manually edited", async () => {
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.type(screen.getByLabelText("First Name"), "Tim");
        await userEvent.type(screen.getByLabelText("Last Name"), "Apple");

        // NOTE: the Display Name field is queried by placeholder, not label — see the
        // skipped test at the bottom of this file documenting the mislabeled htmlFor bug.
        expect(screen.getByPlaceholderText("Tim Apple")).toHaveValue("Tim Apple");
    });

    test("blocks create with an error when the first name is empty", async () => {
        const onCreate = vi.fn();
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} onCreate={onCreate} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(
            screen.getByText("Please enter a first name for the contact!")
        ).toBeInTheDocument();
        expect(onCreate).not.toHaveBeenCalled();
    });

    test("creates a contact with the entered name and added addresses", async () => {
        const onCreate = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={onClose} onCreate={onCreate} />
        );

        await userEvent.type(screen.getByLabelText("First Name"), "Jane");
        // An address containing '@' is stored as an email, others as phone numbers.
        await userEvent.type(screen.getByLabelText("Addresses"), "jane@example.com");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));

        expect(screen.getByText("jane@example.com")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Create" }));

        expect(onCreate).toHaveBeenCalledTimes(1);
        const contact = onCreate.mock.calls[0][0] as ContactItem;
        expect(contact.firstName).toBe("Jane");
        expect(contact.emails.map((e) => e.address)).toContain("jane@example.com");
        expect(contact.sourceType).toBe("db");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("shows an error toast when adding a duplicate address", async () => {
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        const addressInput = screen.getByLabelText("Addresses");
        await userEvent.type(addressInput, "5551234");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));
        // Add the same address a second time.
        await userEvent.type(addressInput, "5551234");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Address already exists!" })
        );
    });

    test("removes an address chip when its close button is clicked", async () => {
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        await userEvent.type(screen.getByLabelText("Addresses"), "5559999");
        await userEvent.click(screen.getByRole("button", { name: "Add" }));

        const chip = screen.getByText("5559999");
        expect(chip).toBeInTheDocument();

        // The chip's nearest div ancestor is the badges Flex; its only button is
        // the CloseButton for this chip.
        const badgesFlex = chip.closest("div") as HTMLElement;
        await userEvent.click(within(badgesFlex).getByRole("button"));

        expect(screen.queryByText("5559999")).not.toBeInTheDocument();
    });

    test("prefills fields from an existing contact and shows the Edit heading", () => {
        renderWithProviders(
            <ContactDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                existingContact={makeContact()}
            />
        );

        expect(screen.getByText("Edit Contact")).toBeInTheDocument();
        expect(screen.getByLabelText("First Name")).toHaveValue("Tim");
        expect(screen.getByLabelText("Last Name")).toHaveValue("Apple");
        // Display Name queried by placeholder (its label is mislabeled — see skipped test).
        expect(screen.getByPlaceholderText("Tim Apple")).toHaveValue("Tim Apple");
        // Prefilled phone + email chips.
        expect(screen.getByText("5551234")).toBeInTheDocument();
        expect(screen.getByText("tim@apple.com")).toBeInTheDocument();
    });

    test("renders the avatar image when the existing contact has one", () => {
        renderWithProviders(
            <ContactDialog
                isOpen
                modalRef={makeRef()}
                onClose={vi.fn()}
                existingContact={makeContact({ avatar: "QUJD" })}
            />
        );

        const img = screen.getByRole("img") as HTMLImageElement;
        expect(img.src).toContain("data:image/jpeg;base64,QUJD");
    });

    test("Save & Close updates the existing contact with edited values", async () => {
        const onUpdate = vi.fn();
        const onClose = vi.fn();
        const existing = makeContact();
        renderWithProviders(
            <ContactDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onUpdate={onUpdate}
                existingContact={existing}
            />
        );

        const firstName = screen.getByLabelText("First Name");
        await userEvent.clear(firstName);
        await userEvent.type(firstName, "Timothy");

        await userEvent.click(screen.getByRole("button", { name: "Save & Close" }));

        expect(onUpdate).toHaveBeenCalledTimes(1);
        const updated = onUpdate.mock.calls[0][0] as ContactItem;
        expect(updated.firstName).toBe("Timothy");
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    test("Delete calls onDelete with the numeric contact id", async () => {
        const onDelete = vi.fn();
        const onClose = vi.fn();
        renderWithProviders(
            <ContactDialog
                isOpen
                modalRef={makeRef()}
                onClose={onClose}
                onDelete={onDelete}
                existingContact={makeContact({ id: "42" })}
            />
        );

        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        expect(onDelete).toHaveBeenCalledWith(42);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    // BUG (ContactDialog.tsx:179): the "Display Name" <Text component="label"> uses
    // htmlFor='lastName' instead of htmlFor='displayName', so the label is associated
    // with the Last Name input (id='lastName') rather than the Display Name input
    // (id='displayName'). As a result getByLabelText('Display Name') resolves to the
    // Last Name field, and the Display Name field has no accessible label at all — an
    // accessibility defect. This test asserts the intended (correct) association and is
    // skipped until the htmlFor is fixed. Reported to the caller.
    test.skip("Display Name input is labelled by its own label", () => {
        renderWithProviders(
            <ContactDialog isOpen modalRef={makeRef()} onClose={vi.fn()} />
        );

        const displayInput = screen.getByLabelText("Display Name");
        expect(displayInput).toHaveAttribute("id", "displayName");
    });
});
