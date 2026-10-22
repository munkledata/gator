import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

// Contacts and permission state both use the shared REST client. Keep invoke() stubbed as a
// regression guard: this screen must not fall back to the compatibility dispatcher.
const { bridgeAvailableMock, invokeMock, requestMock } = vi.hoisted(() => ({
    bridgeAvailableMock: vi.fn(),
    invokeMock: vi.fn(),
    requestMock: vi.fn()
}));
vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return {
        ...actual,
        invoke: invokeMock,
        isAdminRouteBridgeAvailable: bridgeAvailableMock,
        onEvent: vi.fn(),
        offEvent: vi.fn(),
        apiClient: { request: requestMock, requestBlob: vi.fn() }
    };
});

// Toasts render via @mantine/notifications; stub so we can assert without a provider.
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ContactsLayout } from "./ContactsLayout";
import { ApiError } from "lib/apiClient";
import { showErrorToast, showSuccessToast } from "app/utils/ToastUtils";

afterEach(cleanup);

const makeContacts = () => [
    {
        id: "1",
        firstName: "Alice",
        lastName: "Anderson",
        displayName: "Alice Anderson",
        phoneNumbers: ["+15551112222"],
        emails: [],
        hasAvatar: false,
        avatarEtag: null
    },
    {
        id: "2",
        firstName: "Bob",
        lastName: "Baker",
        displayName: "Bob Baker",
        phoneNumbers: [],
        emails: ["bob@example.com"],
        hasAvatar: false,
        avatarEtag: null
    }
];

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

const setApiResponses = (contacts: any[], permission = "authorized") => {
    requestMock.mockImplementation((method: string, path: string) => {
        if (method === "GET" && path === "/api/v1/contact") return Promise.resolve({ contacts });
        if (method === "GET" && path === "/api/v1/contact/permission") {
            return Promise.resolve({ status: permission });
        }
        if (method === "POST" && path === "/api/v1/contact/permission/request") {
            return Promise.resolve({ status: "authorized" });
        }
        return Promise.reject(new Error(`Unexpected API request: ${method} ${path}`));
    });
};

beforeEach(() => {
    vi.clearAllMocks();
    bridgeAvailableMock.mockReturnValue(true);
    setApiResponses(makeContacts());
});

describe("ContactsLayout (read-only)", () => {
    test("labels search and reports the contacts directory as busy while loading", async () => {
        let resolveContacts!: (value: { contacts: ReturnType<typeof makeContacts> }) => void;
        requestMock.mockReturnValueOnce(new Promise(resolve => {
            resolveContacts = resolve;
        }));

        renderWithProviders(<ContactsLayout />);

        const directory = screen.getByRole("region", { name: "Contacts directory" });
        expect(screen.getByRole("textbox", { name: "Search contacts" })).toBeInTheDocument();
        expect(directory).toHaveAttribute("aria-busy", "true");

        resolveContacts({ contacts: makeContacts() });
        await waitFor(() => expect(directory).toHaveAttribute("aria-busy", "false"));
    });

    test("a hung older load stops deferring the current manual error after four seconds", async () => {
        const initial = deferred<{ contacts: ReturnType<typeof makeContacts> }>();
        const deadlineCallbacks: Array<() => void> = [];
        const nativeSetTimeout = globalThis.setTimeout;
        const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
            callback: (...args: unknown[]) => void,
            delay?: number,
            ...args: unknown[]
        ): ReturnType<typeof setTimeout> => {
            if (delay === 4_000) {
                deadlineCallbacks.push(() => callback(...args));
                return -1 as unknown as ReturnType<typeof setTimeout>;
            }
            return nativeSetTimeout(callback, delay, ...args);
        }) as typeof setTimeout);
        let contactLoads = 0;
        requestMock.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === "/api/v1/contact") {
                contactLoads += 1;
                return contactLoads === 1
                    ? initial.promise
                    : Promise.reject(new Error("CONTACT_TIMEOUT_PRIVATE_CANARY"));
            }
            if (method === "GET" && path === "/api/v1/contact/permission") {
                return Promise.resolve({ status: "authorized" });
            }
            return Promise.reject(new Error(`Unexpected API request: ${method} ${path}`));
        });

        try {
            renderWithProviders(<ContactsLayout />);
            await waitFor(() => expect(contactLoads).toBe(1));

            await userEvent.click(screen.getByRole("button", { name: "Manage" }));
            await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));
            await waitFor(() => expect(showErrorToast).toHaveBeenCalledTimes(1));

            const directory = screen.getByRole("region", { name: "Contacts directory" });
            expect(directory).toHaveAttribute("aria-busy", "true");
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            // Initial contact and permission reads plus the manual contact read each own a deadline.
            expect(deadlineCallbacks).toHaveLength(3);

            await act(async () => {
                deadlineCallbacks[0]();
                await Promise.resolve();
            });
            const alert = screen.getByRole("alert");
            expect(directory).toHaveAttribute("aria-busy", "false");
            expect(alert).toHaveTextContent(
                "Could not load contacts: The address book is temporarily unavailable. " +
                    "Use Refresh Contacts to try again."
            );
            expect(alert).toHaveFocus();
            expect(document.body).not.toHaveTextContent("CONTACT_TIMEOUT_PRIVATE_CANARY");

            await act(async () => {
                initial.resolve({ contacts: makeContacts() });
                await initial.promise;
                await Promise.resolve();
            });
            expect(screen.getByRole("alert")).toBe(alert);
            expect(screen.queryByText("Alice Anderson")).not.toBeInTheDocument();
        } finally {
            setTimeoutSpy.mockRestore();
        }
    });

    test("loads and renders a row per contact", async () => {
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Alice Anderson")).toBeInTheDocument();
        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
        expect(screen.getByText("Contacts (2)")).toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/contact");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    test("shows the empty state when the address book has no contacts", async () => {
        setApiResponses([]);
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText(/Gator found no contacts/i)).toBeInTheDocument();
    });

    test("search box filters the visible contacts", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");

        await userEvent.type(screen.getByRole("textbox", { name: "Search contacts" }), "Bob");

        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
        expect(screen.queryByText("Alice Anderson")).not.toBeInTheDocument();
        expect(screen.getByText("Contacts (1)")).toBeInTheDocument();
    });

    test("search normalizes formatted phone numbers and preserves email matching", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");
        const input = screen.getByRole("textbox", { name: "Search contacts" });

        await userEvent.type(input, "+1 (555) 111-2222");
        expect(screen.getByText("Alice Anderson")).toBeInTheDocument();
        expect(screen.queryByText("Bob Baker")).not.toBeInTheDocument();

        await userEvent.clear(input);
        await userEvent.type(input, "bob@example.com");
        expect(screen.getByText("Bob Baker")).toBeInTheDocument();
        expect(screen.queryByText("Alice Anderson")).not.toBeInTheDocument();
    });

    test("exposes every disclosure trigger as a named native button with a decorative icon", () => {
        renderWithProviders(<ContactsLayout />);

        for (const name of ["Manage", "Permissions", "About contacts"]) {
            const button = screen.getByRole("button", { name });
            expect(button.tagName).toBe("BUTTON");
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(button.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("opens the contacts information popover from the keyboard", async () => {
        renderWithProviders(<ContactsLayout />);

        const infoButton = screen.getByRole("button", { name: "About contacts" });
        infoButton.focus();
        await userEvent.keyboard("{Enter}");

        const information = await screen.findByText(/contacts on your macOS device that Gator knows about/i);
        expect(information).toBeInTheDocument();
        expect(infoButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(information).not.toBeInTheDocument());
        await waitFor(() => expect(infoButton).toHaveFocus());
        expect(infoButton).toHaveAttribute("aria-expanded", "false");
    });

    test("opens Manage from the keyboard and exposes a native Refresh Contacts action", async () => {
        renderWithProviders(<ContactsLayout />);

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");

        const refreshItem = await screen.findByRole("menuitem", { name: "Refresh Contacts" });
        expect(refreshItem.tagName).toBe("BUTTON");
        expect(refreshItem).toHaveAttribute("type", "button");
        expect(refreshItem.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(refreshItem.querySelector("svg")).toHaveAttribute("focusable", "false");
    });

    test("Refresh Contacts re-fetches from the keyboard and toasts", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");
        requestMock.mockClear();
        let resolveRefresh!: (value: { contacts: ReturnType<typeof makeContacts> }) => void;
        requestMock.mockReturnValueOnce(new Promise(resolve => {
            resolveRefresh = resolve;
        }));

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");
        const refreshItem = await screen.findByRole("menuitem", { name: "Refresh Contacts" });
        refreshItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/contact");
        expect(screen.getByRole("region", { name: "Contacts directory" }))
            .toHaveAttribute("aria-busy", "true");

        resolveRefresh({ contacts: makeContacts() });
        await waitFor(() => expect(screen.getByRole("region", { name: "Contacts directory" }))
            .toHaveAttribute("aria-busy", "false"));
        expect(showSuccessToast).toHaveBeenCalled();
    });

    test("refresh returns to the last available page when the contact list shrinks", async () => {
        const initialContacts = Array.from({ length: 26 }, (_, index) => ({
            id: String(index + 1),
            firstName: "Contact",
            lastName: String(index + 1),
            displayName: `Contact ${index + 1}`,
            phoneNumbers: [],
            emails: [],
            hasAvatar: false,
            avatarEtag: null
        }));
        setApiResponses(initialContacts);
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Contact 1")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "2" }));
        expect(await screen.findByText("Contact 26")).toBeInTheDocument();
        expect(screen.queryByText("Contact 1")).not.toBeInTheDocument();

        setApiResponses([initialContacts[0]]);
        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));

        expect(await screen.findByText("Contact 1")).toBeInTheDocument();
        expect(screen.queryByRole("navigation", { name: "Pagination" })).not.toBeInTheDocument();
    });

    test("manual refresh failure owns focus without initial or superseded loads stealing it", async () => {
        const privateCanary = "/Users/example/Library/Application Support/AddressBook/CONTACT_CANARY_85a4";
        let rejectInitial!: (reason?: unknown) => void;
        const initial = new Promise<never>((_resolve, reject) => {
            rejectInitial = reject;
        });
        requestMock.mockImplementationOnce(() => initial);
        renderWithProviders(<ContactsLayout />);

        await waitFor(() => expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/contact"));
        const manage = screen.getByRole("button", { name: "Manage" });
        requestMock.mockRejectedValueOnce(new Error(privateCanary));

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({ description: "Could not refresh Contacts. Try again." })
        ));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        rejectInitial(new ApiError("Older initial failure.", 503));

        const manualAlert = await screen.findByRole("alert");
        expect(manualAlert).toHaveTextContent(
            "Could not load contacts: The address book is temporarily unavailable. " +
            "Use Refresh Contacts to try again."
        );
        expect(manualAlert).not.toHaveTextContent("Older initial failure.");
        await waitFor(() => expect(screen.queryByRole("menuitem")).not.toBeInTheDocument());
        await waitFor(() => expect(manualAlert).toHaveFocus());
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(privateCanary);
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));
        expect(await screen.findByText("Alice Anderson")).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());

        let rejectSuperseded!: (reason?: unknown) => void;
        const superseded = new Promise<never>((_resolve, reject) => {
            rejectSuperseded = reject;
        });
        vi.mocked(showSuccessToast).mockClear();
        vi.mocked(showErrorToast).mockClear();
        requestMock.mockImplementationOnce(() => superseded);

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));
        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Contacts" }));
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));

        const permissions = screen.getByRole("button", { name: "Permissions" });
        permissions.focus();
        rejectSuperseded(new ApiError("Superseded manual failure.", 503));

        await waitFor(() => expect(screen.getByRole("region", { name: "Contacts directory" }))
            .toHaveAttribute("aria-busy", "false"));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(permissions).toHaveFocus();

        manage.focus();
        await userEvent.keyboard("{Enter}");
        const refresh = await screen.findByRole("menuitem", { name: "Refresh Contacts" });
        refresh.focus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(refresh).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("a failed refresh preserves daemon-vetted ApiError guidance", async () => {
        renderWithProviders(<ContactsLayout />);
        await screen.findByText("Alice Anderson");
        vi.clearAllMocks();
        requestMock.mockRejectedValueOnce(new ApiError("Contacts access is unavailable.", 503));

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Refresh Contacts"));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalledWith({
            id: "contacts",
            description: "Contacts access is unavailable."
        }));
        expect(showSuccessToast).not.toHaveBeenCalled();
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

    test("an initial load failure uses fixed guidance instead of arbitrary prose or a false empty state", async () => {
        const privateCanary = "CONTACT_DATABASE_CANARY_3c19 /Users/example/AddressBook-v22.abcddb";
        // Only the first contacts load fails; later requests keep setApiResponses' per-route answers.
        requestMock.mockRejectedValueOnce(new Error(privateCanary));
        const { container } = renderWithProviders(<ContactsLayout />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not load contacts: The address book is temporarily unavailable. Use Refresh Contacts to try again."
        );
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(screen.queryByText(/Gator found no contacts/i)).not.toBeInTheDocument();
        expect(container.querySelector(".mantine-Loader-root")).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Refresh Contacts"));

        expect(await screen.findByText("Alice Anderson")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("when the permission status lookup fails, Status shows 'Unknown' with refresh guidance", async () => {
        requestMock.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === "/api/v1/contact") {
                return Promise.resolve({ contacts: makeContacts() });
            }
            if (method === "GET" && path === "/api/v1/contact/permission") {
                return Promise.reject(new Error("nope"));
            }
            return Promise.reject(new Error(`Unexpected API request: ${method} ${path}`));
        });
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Unknown")).toBeInTheDocument();
        expect(screen.getByRole("note")).toHaveTextContent(
            "Gator could not read the Mac Contacts permission status. Choose Permissions > Refresh Permission Status."
        );
        await userEvent.click(screen.getByRole("button", { name: "Permissions" }));
        expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    test("a permission-status deadline cannot time out or duplicate an active native prompt", async () => {
        const initialStatus = deferred<{ status: string }>();
        const newerStatus = deferred<{ status: string }>();
        const duringPromptRefresh = deferred<{ status: string }>();
        const nativePrompt = deferred<{ status: string }>();
        const deadlineCallbacks: Array<() => void> = [];
        const nativeSetTimeout = globalThis.setTimeout;
        const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
            callback: (...args: unknown[]) => void,
            delay?: number,
            ...args: unknown[]
        ): ReturnType<typeof setTimeout> => {
            if (delay === 4_000) {
                deadlineCallbacks.push(() => callback(...args));
                return -1 as unknown as ReturnType<typeof setTimeout>;
            }
            return nativeSetTimeout(callback, delay, ...args);
        }) as typeof setTimeout);
        let statusReads = 0;
        requestMock.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === "/api/v1/contact") {
                return Promise.resolve({ contacts: makeContacts() });
            }
            if (method === "GET" && path === "/api/v1/contact/permission") {
                statusReads += 1;
                if (statusReads === 1) return initialStatus.promise;
                if (statusReads === 2) return newerStatus.promise;
                if (statusReads === 3) return duringPromptRefresh.promise;
                return Promise.resolve({ status: "authorized" });
            }
            if (method === "POST" && path === "/api/v1/contact/permission/request") {
                return nativePrompt.promise;
            }
            return Promise.reject(new Error(`Unexpected API request: ${method} ${path}`));
        });
        const promptCalls = () => requestMock.mock.calls.filter(
            ([method, path]) => method === "POST" && path === "/api/v1/contact/permission/request"
        );

        try {
            renderWithProviders(<ContactsLayout />);
            await screen.findByText("Alice Anderson");
            await waitFor(() => expect(statusReads).toBe(1));
            expect(screen.getByRole("status")).toHaveTextContent("Status: Checking...");
            expect(deadlineCallbacks).toHaveLength(2);

            await act(async () => {
                deadlineCallbacks[1]();
                await Promise.resolve();
            });
            expect(screen.getByRole("status")).toHaveTextContent("Status: Unknown");

            const permissionsButton = screen.getByRole("button", { name: "Permissions" });
            await userEvent.click(permissionsButton);
            expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
            await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Permission Status" }));
            await waitFor(() => expect(statusReads).toBe(2));
            expect(deadlineCallbacks).toHaveLength(3);
            await act(async () => {
                newerStatus.resolve({ status: "not determined" });
                await newerStatus.promise;
            });
            await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Status: Not Determined"));

            await userEvent.click(permissionsButton);
            await userEvent.click(await screen.findByRole("menuitem", { name: "Request Permission" }));
            await waitFor(() => expect(promptCalls()).toHaveLength(1));
            expect(screen.getByRole("status")).toHaveTextContent("Status: Checking...");
            // The native POST prompt deliberately has no UI deadline.
            expect(deadlineCallbacks).toHaveLength(3);

            await userEvent.click(permissionsButton);
            await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Permission Status" }));
            await waitFor(() => expect(statusReads).toBe(3));
            expect(deadlineCallbacks).toHaveLength(4);
            await act(async () => {
                deadlineCallbacks[3]();
                await Promise.resolve();
            });
            expect(screen.getByRole("status")).toHaveTextContent("Status: Unknown");

            await userEvent.click(permissionsButton);
            expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
            expect(promptCalls()).toHaveLength(1);

            await act(async () => {
                nativePrompt.resolve({ status: "authorized" });
                await nativePrompt.promise;
                await Promise.resolve();
            });
            expect(screen.getByRole("status")).toHaveTextContent("Status: Unknown");
            expect(promptCalls()).toHaveLength(1);

            await userEvent.click(permissionsButton);
            expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
            await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh Permission Status" }));
            await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Status: Authorized"));
            expect(promptCalls()).toHaveLength(1);

            await act(async () => {
                initialStatus.resolve({ status: "denied" });
                duringPromptRefresh.resolve({ status: "denied" });
                await Promise.all([initialStatus.promise, duringPromptRefresh.promise]);
                await Promise.resolve();
            });
            expect(screen.getByRole("status")).toHaveTextContent("Status: Authorized");
        } finally {
            setTimeoutSpy.mockRestore();
        }
    });

    test("permission menu actions announce only the newest result and preserve trigger and Escape focus", async () => {
        renderWithProviders(<ContactsLayout />);
        expect(await screen.findByText("Authorized")).toBeInTheDocument();
        requestMock.mockClear();

        const older = deferred<{ status: string }>();
        const newest = deferred<{ status: string }>();
        const requested = deferred<{ status: string }>();
        const permissionChecks = [older, newest];
        requestMock.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === "/api/v1/contact/permission") {
                const next = permissionChecks.shift();
                if (!next) return Promise.reject(new Error("unexpected permission refresh"));
                return next.promise;
            }
            if (method === "POST" && path === "/api/v1/contact/permission/request") {
                return requested.promise;
            }
            return Promise.reject(new Error(`Unexpected API request: ${method} ${path}`));
        });

        const permissionsButton = screen.getByRole("button", { name: "Permissions" });
        const aboutButton = screen.getByRole("button", { name: "About contacts" });
        const status = screen.getByRole("status");
        permissionsButton.focus();
        await userEvent.keyboard("{Enter}");
        const refreshItem = await screen.findByRole("menuitem", { name: "Refresh Permission Status" });
        expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
        expect(refreshItem.tagName).toBe("BUTTON");
        expect(refreshItem).toHaveAttribute("type", "button");
        expect(refreshItem.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        refreshItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(permissionsButton).toHaveFocus();
        expect(status).toHaveTextContent("Status: Checking...");

        await userEvent.click(permissionsButton);
        const newerRefresh = await screen.findByRole("menuitem", { name: "Refresh Permission Status" });
        newerRefresh.focus();
        await userEvent.keyboard("{Enter}");

        expect(permissionsButton).toHaveFocus();
        expect(status).toHaveTextContent("Status: Checking...");
        aboutButton.focus();
        await act(async () => {
            newest.resolve({ status: "not determined" });
            await newest.promise;
        });
        await waitFor(() => expect(status).toHaveTextContent("Status: Not Determined"));
        expect(aboutButton).toHaveFocus();

        await act(async () => {
            older.resolve({ status: "authorized" });
            await older.promise;
        });
        expect(status).toHaveTextContent("Status: Not Determined");
        expect(aboutButton).toHaveFocus();

        await userEvent.click(permissionsButton);
        const requestItem = await screen.findByRole("menuitem", { name: "Request Permission" });
        requestItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(permissionsButton).toHaveFocus();
        expect(status).toHaveTextContent("Status: Checking...");
        aboutButton.focus();
        await act(async () => {
            requested.resolve({ status: "authorized" });
            await requested.promise;
        });
        await waitFor(() => expect(status).toHaveTextContent("Status: Authorized"));
        expect(aboutButton).toHaveFocus();

        permissionsButton.focus();
        await userEvent.keyboard("{Enter}");
        await screen.findByRole("menuitem", { name: "Refresh Permission Status" });
        await userEvent.keyboard("{Escape}");
        await waitFor(() =>
            expect(screen.queryByRole("menuitem", { name: "Refresh Permission Status" })).not.toBeInTheDocument()
        );
        await waitFor(() => expect(permissionsButton).toHaveFocus());

        await waitFor(() => expect(requestMock).toHaveBeenCalledWith(
            "GET",
            "/api/v1/contact/permission"
        ));
        expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/contact/permission/request");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    test("when permission is not determined, Request Permission uses REST and applies its result", async () => {
        setApiResponses(makeContacts(), "not determined");
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Not Determined")).toBeInTheDocument();

        const permissionsButton = screen.getByRole("button", { name: "Permissions" });
        permissionsButton.focus();
        await userEvent.keyboard("{Enter}");
        const requestItem = await screen.findByRole("menuitem", { name: "Request Permission" });
        expect(requestItem.tagName).toBe("BUTTON");
        expect(requestItem).toHaveAttribute("type", "button");
        expect(requestItem.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        requestItem.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(requestMock).toHaveBeenCalledWith(
            "POST",
            "/api/v1/contact/permission/request"
        ));
        expect(await screen.findByText("Authorized")).toBeInTheDocument();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    test("a denied permission gives System Settings guidance and never offers another prompt", async () => {
        bridgeAvailableMock.mockReturnValue(false);
        setApiResponses(makeContacts(), "denied");
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Denied")).toBeInTheDocument();
        expect(screen.getByRole("note")).toHaveTextContent(
            "Enable Gator in System Settings > Privacy & Security > Contacts, then choose Permissions > Refresh Permission Status."
        );

        await userEvent.click(screen.getByRole("button", { name: "Permissions" }));
        expect(await screen.findByRole("menuitem", { name: "Refresh Permission Status" })).toBeInTheDocument();
        expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
        expect(requestMock).not.toHaveBeenCalledWith("POST", "/api/v1/contact/permission/request");
    });

    test("a restricted permission gives administrator guidance and never offers a prompt", async () => {
        setApiResponses(makeContacts(), "restricted");
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Restricted")).toBeInTheDocument();
        expect(screen.getByRole("note")).toHaveTextContent(
            "Contacts access is restricted by macOS policy. Ask the Mac administrator to allow it, then refresh the permission status."
        );

        await userEvent.click(screen.getByRole("button", { name: "Permissions" }));
        expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
    });

    test("a remote browser directs an undecided permission prompt to the desktop app", async () => {
        bridgeAvailableMock.mockReturnValue(false);
        setApiResponses(makeContacts(), "not determined");
        renderWithProviders(<ContactsLayout />);

        expect(await screen.findByText("Not Determined")).toBeInTheDocument();
        expect(screen.getByRole("note")).toHaveTextContent(
            "Open this dashboard in the Gator desktop app on the server Mac, then choose Permissions > Request Permission."
        );

        await userEvent.click(screen.getByRole("button", { name: "Permissions" }));
        expect(screen.queryByRole("menuitem", { name: "Request Permission" })).not.toBeInTheDocument();
        expect(requestMock).not.toHaveBeenCalledWith("POST", "/api/v1/contact/permission/request");
    });
});
