import { z } from "zod";
import {
    AdminDashboardOperations,
    CONTACT_PERMISSION_SUCCESS_FIXTURE,
    CONTACTS_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { ContactsService } from "../../contacts/ContactsService";
import type { MacPermissions } from "../../host-platform/MacPermissions";

const NoInput = z.object({}).passthrough();
const EmptyInput = z.object({}).strict();

export interface ContactsOperationDeps {
    contacts: ContactsService;
    permissions: Pick<MacPermissions, "contactStatus" | "requestContacts">;
}

/** Typed contact reads plus the dashboard's macOS Contacts-permission controls. */
export function buildContactsOperations(deps: ContactsOperationDeps): Operation[] {
    const listContactsContract = AdminDashboardOperations.listContacts;
    const queryContactsContract = AdminDashboardOperations.queryContacts;
    const contactPermissionContract = AdminDashboardOperations.contactPermissionStatus;
    const requestPermissionContract = AdminDashboardOperations.requestContactPermission;
    return [
        defineContractOperation({
            name: listContactsContract.name,
            method: listContactsContract.method,
            path: listContactsContract.path,
            auth: true,
            input: NoInput,
            outputSchema: listContactsContract.outputSchema,
            summary: "All address-book contacts",
            examples: [
                {
                    name: "address-book",
                    input: {},
                    output: CONTACTS_SUCCESS_FIXTURE
                }
            ],
            handler: async () => ({ contacts: await deps.contacts.list() })
        }),
        defineContractOperation({
            name: queryContactsContract.name,
            method: queryContactsContract.method,
            path: queryContactsContract.path,
            auth: true,
            input: queryContactsContract.inputSchema,
            outputSchema: queryContactsContract.outputSchema,
            summary: "Contacts matching the given phone numbers / emails",
            examples: [
                {
                    name: "address-match",
                    input: { addresses: ["person@example.test"] },
                    output: CONTACTS_SUCCESS_FIXTURE
                }
            ],
            handler: async (_ctx, input) => ({ contacts: await deps.contacts.queryByAddresses(input.addresses) })
        }),
        defineContractOperation({
            name: contactPermissionContract.name,
            method: contactPermissionContract.method,
            path: contactPermissionContract.path,
            auth: true,
            input: NoInput,
            outputSchema: contactPermissionContract.outputSchema,
            summary: "Current macOS Contacts permission status",
            examples: [
                {
                    name: "contacts-authorized",
                    input: {},
                    output: CONTACT_PERMISSION_SUCCESS_FIXTURE
                }
            ],
            handler: () => ({ status: deps.permissions.contactStatus() })
        }),
        defineContractOperation({
            name: requestPermissionContract.name,
            method: requestPermissionContract.method,
            path: requestPermissionContract.path,
            auth: true,
            adminOnly: true,
            input: EmptyInput,
            outputSchema: requestPermissionContract.outputSchema,
            summary: "Ask macOS for Contacts access through the privileged local shell",
            examples: [
                {
                    name: "contacts-request-authorized",
                    input: {},
                    output: CONTACT_PERMISSION_SUCCESS_FIXTURE
                }
            ],
            handler: async () => ({ status: await deps.permissions.requestContacts() })
        })
    ];
}
