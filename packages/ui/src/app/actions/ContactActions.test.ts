import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("lib/apiClient", () => ({ invoke: vi.fn(), onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn(), showErrorToast: vi.fn() }));

import { invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../utils/ToastUtils";
import {
    deleteContact,
    deleteContactAddress,
    updateContact,
    createContact,
    addAddressToContact,
    deleteLocalContacts
} from "./ContactActions";

const mockInvoke = vi.mocked(invoke);
const mockSuccess = vi.mocked(showSuccessToast);
const mockError = vi.mocked(showErrorToast);

beforeEach(() => {
    vi.clearAllMocks();
});

describe("deleteContact", () => {
    it("invokes remove-contact and shows a success toast", async () => {
        mockInvoke.mockResolvedValue(undefined);
        await deleteContact(5);
        expect(mockInvoke).toHaveBeenCalledWith("remove-contact", 5);
        expect(mockSuccess).toHaveBeenCalledWith({ id: "contacts", description: "Successfully deleted Contact!" });
    });
});

describe("deleteContactAddress", () => {
    it("invokes remove-address and shows a success toast", async () => {
        mockInvoke.mockResolvedValue(undefined);
        await deleteContactAddress(9);
        expect(mockInvoke).toHaveBeenCalledWith("remove-address", 9);
        expect(mockSuccess).toHaveBeenCalledWith({ id: "contacts", description: "Successfully deleted Address!" });
    });

    it("shows an error toast with the parsed message on failure", async () => {
        mockInvoke.mockRejectedValue(new Error("Error: nope"));
        await deleteContactAddress(9);
        expect(mockError).toHaveBeenCalledWith({
            id: "contacts",
            description: "Failed to delete Contact! Error: nope"
        });
        expect(mockSuccess).not.toHaveBeenCalled();
    });
});

describe("updateContact", () => {
    it("invokes update-contact, shows a success toast, and returns the result", async () => {
        const updated = { id: 1, firstName: "A" } as never;
        mockInvoke.mockResolvedValue(updated);
        const result = await updateContact(1, { firstName: "A" });
        expect(mockInvoke).toHaveBeenCalledWith("update-contact", { contactId: 1, firstName: "A" });
        expect(mockSuccess).toHaveBeenCalledWith({ id: "contacts", description: "Successfully updated Contact!" });
        expect(result).toBe(updated);
    });
});

describe("createContact", () => {
    it("invokes add-contact with all fields and returns the new contact", async () => {
        const newContact = { id: 2 } as never;
        mockInvoke.mockResolvedValue(newContact);
        const result = await createContact("A", "B", { emails: ["x@y.z"], phoneNumbers: ["123"] });
        expect(mockInvoke).toHaveBeenCalledWith("add-contact", {
            firstName: "A",
            lastName: "B",
            phoneNumbers: ["123"],
            emails: ["x@y.z"]
        });
        expect(mockSuccess).toHaveBeenCalledWith({ id: "contacts", description: "Successfully created Contact!" });
        expect(result).toBe(newContact);
    });

    it("defaults emails and phoneNumbers to empty arrays", async () => {
        mockInvoke.mockResolvedValue({} as never);
        await createContact("A", "B", {});
        expect(mockInvoke).toHaveBeenCalledWith("add-contact", {
            firstName: "A",
            lastName: "B",
            phoneNumbers: [],
            emails: []
        });
    });

    it("returns null and shows an error toast on failure", async () => {
        mockInvoke.mockRejectedValue(new Error("Error: dup"));
        const result = await createContact("A", "B", {});
        expect(result).toBeNull();
        expect(mockError).toHaveBeenCalledWith({
            id: "contacts",
            description: "Failed to create Contact! Error: dup"
        });
    });
});

describe("addAddressToContact", () => {
    it("invokes add-address, shows a success toast, and returns the new address", async () => {
        const newAddress = { id: 3 } as never;
        mockInvoke.mockResolvedValue(newAddress);
        const result = await addAddressToContact(1, "555", "phone");
        expect(mockInvoke).toHaveBeenCalledWith("add-address", { contactId: 1, address: "555", type: "phone" });
        expect(mockSuccess).toHaveBeenCalledWith({
            id: "contacts",
            description: "Successfully added address to Contact!"
        });
        expect(result).toBe(newAddress);
    });

    it("returns null and shows an error toast on failure", async () => {
        mockInvoke.mockRejectedValue(new Error("Error: bad"));
        const result = await addAddressToContact(1, "555", "phone");
        expect(result).toBeNull();
        expect(mockError).toHaveBeenCalledWith({
            id: "contacts",
            description: "Failed to add address to Contact! Error: bad"
        });
    });
});

describe("deleteLocalContacts", () => {
    it("invokes delete-contacts and shows a success toast", async () => {
        mockInvoke.mockResolvedValue(undefined);
        await deleteLocalContacts();
        expect(mockInvoke).toHaveBeenCalledWith("delete-contacts");
        expect(mockSuccess).toHaveBeenCalledWith({
            id: "contacts",
            description: "Successfully deleted all local Contacts!"
        });
    });

    it("shows an error toast on failure", async () => {
        mockInvoke.mockRejectedValue(new Error("Error: locked"));
        await deleteLocalContacts();
        expect(mockError).toHaveBeenCalledWith({
            id: "contacts",
            description: "Failed to delete all local Contacts! Error: locked"
        });
    });
});
