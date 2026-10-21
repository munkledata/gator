import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    act,
    cleanup,
    fireEvent,
    renderWithProviders,
    screen,
    userEvent,
    waitFor,
    within
} from "../../../test/testUtils";

const { requestMock, requestJsonDocumentMock, isAdminRouteBridgeAvailableMock } = vi.hoisted(() => ({
    requestMock: vi.fn(),
    requestJsonDocumentMock: vi.fn(),
    isAdminRouteBridgeAvailableMock: vi.fn<() => boolean>(() => true)
}));
vi.mock("lib/apiClient", async importOriginal => ({
    ApiError: (await importOriginal<typeof import("lib/apiClient")>()).ApiError,
    apiClient: { request: requestMock, requestJsonDocument: requestJsonDocumentMock },
    isAdminRouteBridgeAvailable: isAdminRouteBridgeAvailableMock
}));
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { ApiError } from "lib/apiClient";
import { API_READ_VISIBLE_TIMEOUT_MS, ApiLayout } from "./ApiLayout";
import { DARK_SEMANTIC_COLORS } from "../../../theme";
import { showErrorToast, showSuccessToast } from "../../utils/ToastUtils";
import type { CreateWebhookInput, UpdateWebhookInput, WebhookItem } from "../../utils/WebhooksApi";

const ORIGINAL_ID = "webhook-string-id";
const CREATED_ID = "created-webhook-string-id";
const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

const restoreUrlMethod = (name: "createObjectURL" | "revokeObjectURL", descriptor?: PropertyDescriptor): void => {
    if (descriptor) Object.defineProperty(URL, name, descriptor);
    else Reflect.deleteProperty(URL, name);
};

const initialWebhook = (): WebhookItem => ({
    id: ORIGINAL_ID,
    url: "https://original.example.com/hook",
    events: ["new-message"],
    createdAt: 1_800_000_000_000,
    lastUsedAt: null,
    secretConfigured: true
});

let serverWebhooks: WebhookItem[];
let listFailure: Error | null;
let createFailure: Error | null;
let updateFailure: Error | null;
let deleteFailure: Error | null;
let listGate: Promise<void> | null;
let createGate: Promise<void> | null;
let updateGate: Promise<void> | null;
let deleteGate: Promise<void> | null;

function installFakeDaemon(): void {
    requestMock.mockImplementation(async (method: string, path: string, data?: unknown) => {
        if (method === "GET" && path === "/api/v1/webhook") {
            if (listGate) await listGate;
            if (listFailure) throw listFailure;
            return { webhooks: serverWebhooks.map(webhook => ({ ...webhook, events: [...webhook.events] })) };
        }
        if (method === "POST" && path === "/api/v1/webhook") {
            if (createFailure) throw createFailure;
            if (createGate) await createGate;
            const input = data as CreateWebhookInput;
            const created: WebhookItem = {
                id: CREATED_ID,
                url: input.url,
                events: input.events ?? ["*"],
                createdAt: 1_800_000_000_001,
                lastUsedAt: null,
                secretConfigured: Boolean(input.secret)
            };
            serverWebhooks.push(created);
            return created;
        }
        if (method === "PUT" && path.startsWith("/api/v1/webhook/")) {
            if (updateFailure) throw updateFailure;
            if (updateGate) await updateGate;
            const id = decodeURIComponent(path.slice("/api/v1/webhook/".length));
            const index = serverWebhooks.findIndex(webhook => webhook.id === id);
            if (index < 0) throw new Error("no such webhook");
            const input = data as UpdateWebhookInput;
            const existing = serverWebhooks[index];
            const updated: WebhookItem = {
                ...existing,
                ...(input.url === undefined ? {} : { url: input.url }),
                ...(input.events === undefined ? {} : { events: input.events }),
                secretConfigured: input.secret === undefined ? existing.secretConfigured : input.secret !== null
            };
            serverWebhooks[index] = updated;
            return updated;
        }
        if (method === "DELETE" && path.startsWith("/api/v1/webhook/")) {
            if (deleteFailure) throw deleteFailure;
            if (deleteGate) await deleteGate;
            const id = decodeURIComponent(path.slice("/api/v1/webhook/".length));
            const before = serverWebhooks.length;
            serverWebhooks = serverWebhooks.filter(webhook => webhook.id !== id);
            // Like the real daemon, an unknown id is a 404, never { removed: false }.
            if (serverWebhooks.length === before) throw new ApiError("no such webhook", 404, "webhook_not_found");
            return { removed: true };
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    isAdminRouteBridgeAvailableMock.mockReturnValue(true);
    serverWebhooks = [initialWebhook()];
    listFailure = null;
    createFailure = null;
    updateFailure = null;
    deleteFailure = null;
    listGate = null;
    createGate = null;
    updateGate = null;
    deleteGate = null;
    requestJsonDocumentMock.mockResolvedValue({
        openapi: "3.0.3",
        info: { title: "Gator", version: "test" },
        paths: {}
    });
    installFakeDaemon();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    restoreUrlMethod("createObjectURL", originalCreateObjectUrl);
    restoreUrlMethod("revokeObjectURL", originalRevokeObjectUrl);
    vi.restoreAllMocks();
});

describe("ApiLayout webhook management", () => {
    test("explains the desktop-only boundary without attempting webhook or OpenAPI requests remotely", () => {
        isAdminRouteBridgeAvailableMock.mockReturnValue(false);

        renderWithProviders(<ApiLayout />);

        expect(screen.getByRole("heading", { level: 1, name: "API & Webhooks" })).toBeInTheDocument();
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(screen.getByText(/available only in the Gator desktop app on the server Mac/i)).toHaveTextContent(
            /Remote browsers and clients cannot list, create, update, or delete webhooks/i
        );
        expect(requestMock).not.toHaveBeenCalled();
        expect(requestJsonDocumentMock).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Manage" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Download OpenAPI JSON" })).not.toBeInTheDocument();
        expect(screen.queryByText(initialWebhook().url)).not.toBeInTheDocument();
    });

    test("marks the named webhook region busy while the initial list request is pending", async () => {
        let resolveList!: () => void;
        listGate = new Promise<void>(resolve => {
            resolveList = resolve;
        });
        renderWithProviders(<ApiLayout />);

        const region = screen.getByRole("region", { name: "Webhooks" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(screen.getByRole("status", { name: "Loading webhooks" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Manage" })).toBeDisabled();

        await act(async () => resolveList());

        expect(await screen.findByText(initialWebhook().url)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Manage" })).toBeEnabled();
        expect(screen.queryByRole("status", { name: "Loading webhooks" })).not.toBeInTheDocument();
    });

    test("read-only webhook and OpenAPI waits release at the visible deadline and ignore late settlement", async () => {
        vi.useFakeTimers();
        let releaseOldList!: () => void;
        listGate = new Promise<void>(resolve => {
            releaseOldList = resolve;
        });
        let resolveOpenApi!: (value: Record<string, unknown>) => void;
        const openApiRequest = new Promise<Record<string, unknown>>(resolve => {
            resolveOpenApi = resolve;
        });
        requestJsonDocumentMock.mockReturnValueOnce(openApiRequest);
        const createObjectUrl = vi.fn().mockReturnValue("blob:gator-late-openapi");
        Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
        const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

        renderWithProviders(<ApiLayout />);
        const webhooksRegion = screen.getByRole("region", { name: "Webhooks" });
        expect(webhooksRegion).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(API_READ_VISIBLE_TIMEOUT_MS);
        });
        expect(webhooksRegion).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("alert")).toHaveTextContent("Webhooks could not be loaded. Please try again.");
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

        listGate = null;
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Retry loading webhooks" }));
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(webhooksRegion).toHaveAttribute("aria-busy", "false");
        expect(screen.getByText(initialWebhook().url)).toBeInTheDocument();
        expect(requestMock.mock.calls.filter(call => call[0] === "GET")).toHaveLength(2);

        const staleWebhook = { ...initialWebhook(), url: "https://late.example.com/hook" };
        serverWebhooks = [staleWebhook];
        await act(async () => {
            releaseOldList();
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(screen.getByText(initialWebhook().url)).toBeInTheDocument();
        expect(screen.queryByText(staleWebhook.url)).not.toBeInTheDocument();

        const docsRegion = screen.getByRole("region", { name: "Local API documentation" });
        fireEvent.click(within(docsRegion).getByRole("button", { name: "Download OpenAPI JSON" }));
        expect(docsRegion).toHaveAttribute("aria-busy", "true");
        expect(requestJsonDocumentMock).toHaveBeenCalledTimes(1);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(API_READ_VISIBLE_TIMEOUT_MS);
        });
        const docsAlert = within(docsRegion).getByRole("alert");
        expect(docsRegion).toHaveAttribute("aria-busy", "false");
        expect(docsAlert).toHaveTextContent("The local API document could not be downloaded. Please try again.");
        expect(createObjectUrl).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();

        await act(async () => {
            resolveOpenApi({ openapi: "3.0.3", info: {}, paths: {} });
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(docsRegion).toHaveAttribute("aria-busy", "false");
        expect(within(docsRegion).getByRole("alert")).toHaveTextContent(
            "The local API document could not be downloaded. Please try again."
        );
        expect(createObjectUrl).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
    });

    test("loads the first-class webhook list on mount with safe string-id data", async () => {
        renderWithProviders(<ApiLayout />);
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

        expect(screen.getByLabelText("Loading webhooks")).toBeInTheDocument();
        expect(await screen.findByText(initialWebhook().url)).toBeInTheDocument();
        expect(screen.getByText("Webhooks (1)")).toBeInTheDocument();
        expect(screen.getByText("Configured")).toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/webhook");
        expect(screen.queryByText(/secret/i)).not.toHaveTextContent("must-not-be-visible");
    });

    test("popover and menu triggers are named keyboard buttons with decorative icons", async () => {
        renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);

        const apiInformation = screen.getByRole("button", { name: "API information" });
        expect(apiInformation).toHaveAttribute("type", "button");
        expect(apiInformation.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        apiInformation.focus();
        await userEvent.keyboard("{Enter}");
        const apiInformationDialog = await screen.findByRole("dialog", { name: "API information" });
        expect(await screen.findByText(/Learn how you can interact with the API/)).toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(apiInformationDialog).not.toBeInTheDocument());
        await waitFor(() => expect(apiInformation).toHaveFocus());

        const webhookInformation = screen.getByRole("button", { name: "Webhook information" });
        expect(webhookInformation).toHaveAttribute("type", "button");
        expect(webhookInformation.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        webhookInformation.focus();
        await userEvent.keyboard(" ");
        const webhookInformationDialog = await screen.findByRole("dialog", { name: "Webhook information" });
        expect(await screen.findByText(/Any webhooks registered here/)).toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(webhookInformationDialog).not.toBeInTheDocument());
        await waitFor(() => expect(webhookInformation).toHaveFocus());

        const manage = screen.getByRole("button", { name: "Manage" });
        expect(manage).toHaveAttribute("type", "button");
        expect(manage.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        manage.focus();
        await userEvent.keyboard("{Enter}");
        const addWebhook = await screen.findByRole("menuitem", { name: "Add Webhook" });
        expect(addWebhook).toHaveAttribute("type", "button");
        expect(addWebhook.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        addWebhook.focus();
        await userEvent.keyboard("{Enter}");
        expect(await screen.findByRole("dialog", { name: "Add a new Webhook" })).toBeInTheDocument();

        const docs = screen.getByRole("region", { name: "Local API documentation" });
        expect(within(docs).getByRole("button", { name: "Download OpenAPI JSON" })).toHaveAttribute("type", "button");
        expect(docs).toHaveTextContent("available only inside this packaged local admin UI");
    });

    test("returns focus to Manage after cancelling a dialog opened by a removed menu item", async () => {
        renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);

        const manage = screen.getByRole("button", { name: "Manage" });
        manage.focus();
        await userEvent.keyboard("{Enter}");
        const addWebhook = await screen.findByRole("menuitem", { name: "Add Webhook" });
        addWebhook.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Add a new Webhook" });
        await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("returns focus to the exact persistent webhook edit button after cancelling", async () => {
        renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);

        const edit = screen.getByRole("button", { name: `Edit webhook ${initialWebhook().url}` });
        edit.focus();
        await userEvent.keyboard("{Enter}");
        const dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(edit).toHaveFocus());
    });

    test("downloads the authenticated generated OpenAPI document instead of linking stale Postman copy", async () => {
        const createObjectUrl = vi.fn().mockReturnValue("blob:gator-openapi");
        const revokeObjectUrl = vi.fn();
        Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
        Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl });
        const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
        requestJsonDocumentMock.mockResolvedValueOnce({
            openapi: "3.0.3",
            info: { title: "Gator", version: "test" },
            paths: { "/api/v1/openapi.json": { get: { operationId: "download-local-openapi" } } }
        });

        renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        const region = screen.getByRole("region", { name: "Local API documentation" });
        await userEvent.click(within(region).getByRole("button", { name: "Download OpenAPI JSON" }));

        await waitFor(() => expect(requestJsonDocumentMock).toHaveBeenCalledWith("/api/v1/openapi.json"));
        expect(createObjectUrl).toHaveBeenCalledWith(expect.any(Blob));
        expect(click).toHaveBeenCalledTimes(1);
        expect(revokeObjectUrl).toHaveBeenCalledWith("blob:gator-openapi");
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("documenter.getpostman.com");
    });

    test("OpenAPI download preserves focus through progress, failure, and recovery", async () => {
        const controlledRequest = () => {
            let resolve!: (value: Record<string, unknown>) => void;
            let reject!: (reason?: unknown) => void;
            const promise = new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            return { promise, resolve, reject };
        };
        const failedRequest = controlledRequest();
        const successfulRequest = controlledRequest();
        requestJsonDocumentMock
            .mockReturnValueOnce(failedRequest.promise)
            .mockReturnValueOnce(successfulRequest.promise);
        const createObjectUrl = vi.fn().mockReturnValue("blob:gator-openapi-retry");
        const revokeObjectUrl = vi.fn();
        Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
        Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl });
        const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
        renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);

        const region = screen.getByRole("region", { name: "Local API documentation" });
        await userEvent.click(within(region).getByRole("button", { name: "Download OpenAPI JSON" }));
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            failedRequest.reject(new Error("private server detail"));
            await failedRequest.promise.catch(() => undefined);
        });

        const alert = await within(region).findByRole("alert");
        expect(alert).toHaveTextContent("The local API document could not be downloaded. Please try again.");
        expect(alert).toHaveFocus();
        expect(alert).toHaveStyle({ color: DARK_SEMANTIC_COLORS.error });
        expect(region).not.toHaveTextContent("private server detail");
        const retry = within(region).getByRole("button", { name: "Download OpenAPI JSON" });
        expect(retry).toBeEnabled();

        await userEvent.click(retry);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(within(region).queryByRole("alert")).not.toBeInTheDocument();

        const manage = screen.getByRole("button", { name: "Manage" });
        manage.focus();
        await act(async () => {
            successfulRequest.resolve({
                openapi: "3.0.3",
                info: { title: "Gator", version: "test" },
                paths: {}
            });
            await successfulRequest.promise;
        });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(manage).toHaveFocus();
        expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
        expect(requestJsonDocumentMock).toHaveBeenCalledTimes(2);
        expect(createObjectUrl).toHaveBeenCalledWith(expect.any(Blob));
        expect(click).toHaveBeenCalledTimes(1);
        expect(revokeObjectUrl).toHaveBeenCalledWith("blob:gator-openapi-retry");
    });

    test("manual webhook retry preserves focus through progress, failure, and recovery", async () => {
        type ListResponse = { webhooks: WebhookItem[] };
        const controlledList = () => {
            let resolve!: (value: ListResponse) => void;
            let reject!: (reason?: unknown) => void;
            const promise = new Promise<ListResponse>((resolvePromise, rejectPromise) => {
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            return { promise, resolve, reject };
        };
        let resolveInitial!: () => void;
        listGate = new Promise<void>(resolve => {
            resolveInitial = resolve;
        });
        listFailure = new Error("daemon unavailable");
        renderWithProviders(<ApiLayout />);

        const region = screen.getByRole("region", { name: "Webhooks" });
        const apiInfo = screen.getByRole("button", { name: "API information" });
        apiInfo.focus();
        await act(async () => resolveInitial());
        const initialAlert = await screen.findByRole("alert");
        expect(initialAlert).toHaveTextContent("Webhooks could not be loaded. Please try again.");
        expect(apiInfo).toHaveFocus();
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/daemon unavailable/i)).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Manage" })).toBeDisabled();
        const retry = screen.getByRole("button", { name: "Retry loading webhooks" });
        expect(retry).toHaveAttribute("type", "button");
        expect(showErrorToast).not.toHaveBeenCalled();

        listFailure = null;
        listGate = null;
        const older = controlledList();
        const newest = controlledList();
        requestMock.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newest.promise);
        act(() => {
            retry.click();
            retry.click();
        });

        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getByRole("status", { name: "Loading webhooks" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Manage" })).toBeDisabled();

        await act(async () => {
            newest.reject(new Error("PRIVATE_NEWEST_LIST_FAILURE"));
            await Promise.resolve();
        });
        const retryAlert = await screen.findByRole("alert");
        expect(retryAlert).toHaveTextContent("Webhooks could not be loaded. Please try again.");
        expect(retryAlert).toHaveFocus();
        expect(document.body).not.toHaveTextContent("PRIVATE_NEWEST_LIST_FAILURE");

        const currentWebhook = { ...initialWebhook(), url: "https://current.example.com/hook" };
        const staleWebhook = { ...initialWebhook(), url: "https://stale.example.com/hook" };
        const current = controlledList();
        requestMock.mockImplementationOnce(() => current.promise);
        await userEvent.click(screen.getByRole("button", { name: "Retry loading webhooks" }));

        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        apiInfo.focus();

        await act(async () => older.resolve({ webhooks: [staleWebhook] }));
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status", { name: "Loading webhooks" })).toBeInTheDocument();
        expect(screen.queryByText(staleWebhook.url)).not.toBeInTheDocument();
        expect(apiInfo).toHaveFocus();

        await act(async () => current.resolve({ webhooks: [currentWebhook] }));

        expect(await screen.findByText(currentWebhook.url)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(apiInfo).toHaveFocus();
        expect(screen.queryByText(staleWebhook.url)).not.toBeInTheDocument();
        expect(requestMock).toHaveBeenCalledTimes(4);
    });

    test("adds only the confirmed create response and toasts after success", async () => {
        let resolveCreate!: () => void;
        createGate = new Promise<void>(resolve => {
            resolveCreate = resolve;
        });
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Add Webhook"));
        const dialog = await screen.findByRole("dialog", { name: "Add a new Webhook" });
        await userEvent.type(within(dialog).getByLabelText("URL"), "https://created.example.com/hook");
        await userEvent.type(within(dialog).getByLabelText("Signing Secret (optional)"), "new-key");
        await userEvent.click(within(dialog).getByRole("button", { name: "Add Webhook" }));

        await waitFor(() =>
            expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/webhook", {
                url: "https://created.example.com/hook",
                events: ["*"],
                secret: "new-key"
            })
        );
        expect(within(dialog).getByRole("form", { name: "Create webhook" })).toHaveAttribute("aria-busy", "true");
        expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook()]);
        expect(screen.queryByText("https://created.example.com/hook")).not.toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await act(async () => resolveCreate());

        expect(await screen.findByText("https://created.example.com/hook")).toBeInTheDocument();
        expect(store.getState().webhookStore.webhooks.map(webhook => webhook.id)).toContain(CREATED_ID);
        expect(showSuccessToast).toHaveBeenCalledWith({
            id: "webhooks",
            description: "Successfully created webhook!"
        });
    });

    test("keeps confirmed state on a safe create error and recovers on a later success", async () => {
        createFailure = new Error("create rejected");
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Add Webhook"));
        const dialog = await screen.findByRole("dialog", { name: "Add a new Webhook" });
        await userEvent.type(within(dialog).getByLabelText("URL"), "https://rejected.example.com/hook");
        await userEvent.click(within(dialog).getByRole("button", { name: "Add Webhook" }));

        expect(await within(dialog).findByRole("alert")).toHaveTextContent(
            "Could not save webhook: The server did not accept the request. Please try again."
        );
        expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/create rejected/i)).not.toBeInTheDocument();
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook()]);
        expect(screen.queryByText("https://rejected.example.com/hook")).not.toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        createFailure = null;
        await userEvent.click(within(dialog).getByRole("button", { name: "Add Webhook" }));

        expect(await screen.findByText("https://rejected.example.com/hook")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("keeps the old row and withholds success until PUT resolves", async () => {
        let resolveUpdate!: () => void;
        updateGate = new Promise<void>(resolve => {
            resolveUpdate = resolve;
        });
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: `Edit webhook ${initialWebhook().url}` }));
        const dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        const urlInput = within(dialog).getByLabelText("URL");
        await userEvent.clear(urlInput);
        await userEvent.type(urlInput, "https://updated.example.com/hook");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

        await waitFor(() =>
            expect(requestMock).toHaveBeenCalledWith("PUT", `/api/v1/webhook/${ORIGINAL_ID}`, {
                url: "https://updated.example.com/hook",
                events: ["new-message"]
            })
        );
        expect(requestMock.mock.calls.find(call => call[0] === "PUT")?.[2]).not.toHaveProperty("secret");
        expect(store.getState().webhookStore.webhooks[0]?.url).toBe(initialWebhook().url);
        expect(screen.getByText(initialWebhook().url)).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await act(async () => resolveUpdate());

        expect(await screen.findByText("https://updated.example.com/hook")).toBeInTheDocument();
        expect(store.getState().webhookStore.webhooks[0]?.url).toBe("https://updated.example.com/hook");
        expect(showSuccessToast).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Successfully updated webhook!"
            })
        );
    });

    test("keeps confirmed state on a safe update error and recovers on a later success", async () => {
        updateFailure = new Error("update rejected");
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: `Edit webhook ${initialWebhook().url}` }));
        const dialog = await screen.findByRole("dialog", { name: "Edit Webhook" });
        const urlInput = within(dialog).getByLabelText("URL");
        await userEvent.clear(urlInput);
        await userEvent.type(urlInput, "https://false-state.example.com/hook");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Could not save webhook: The server did not accept the request. Please try again."
        );
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/update rejected/i)).not.toBeInTheDocument();
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook()]);
        expect(screen.getByText(initialWebhook().url)).toBeInTheDocument();
        expect(screen.queryByText("https://false-state.example.com/hook")).not.toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        updateFailure = null;
        await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));

        expect(await screen.findByText("https://false-state.example.com/hook")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("keeps delete confirmation pending and removes only the confirmed row", async () => {
        let resolveDelete!: () => void;
        deleteGate = new Promise<void>(resolve => {
            resolveDelete = resolve;
        });
        const retainedWebhook: WebhookItem = {
            ...initialWebhook(),
            id: "retained-webhook-string-id",
            url: "https://retained.example.com/hook"
        };
        serverWebhooks.push(retainedWebhook);
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        const region = screen.getByRole("region", { name: "Webhooks (2)" });
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();

        const deleteButton = screen.getByRole("button", { name: `Delete webhook ${initialWebhook().url}` });
        await userEvent.click(deleteButton);
        const dialog = await screen.findByRole("dialog", { name: "Delete webhook?" });
        expect(dialog).toHaveTextContent(initialWebhook().url);
        expect(requestMock.mock.calls.some(call => call[0] === "DELETE")).toBe(false);
        const accept = within(dialog).getByRole("button", { name: "Delete" });
        const decline = within(dialog).getByRole("button", { name: "No" });
        const actions = within(dialog).getByRole("group", { name: "Confirmation actions" });

        act(() => {
            accept.click();
            accept.click();
        });
        await waitFor(() => expect(requestMock).toHaveBeenCalledWith("DELETE", `/api/v1/webhook/${ORIGINAL_ID}`));
        expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(1);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Deleting webhook…");
        expect(manage).toBeDisabled();
        expect(screen.getByRole("button", { name: `Delete webhook ${initialWebhook().url}` })).toBeDisabled();
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook(), retainedWebhook]);
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(1);
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook(), retainedWebhook]);

        await act(async () => resolveDelete());

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().webhookStore.webhooks).toEqual([retainedWebhook]);
        expect(screen.queryByText(initialWebhook().url)).not.toBeInTheDocument();
        expect(screen.getByText(retainedWebhook.url)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "webhooks",
            description: "Successfully deleted webhook!"
        });
    });

    test("keeps a hostile delete failure in the dialog and allows retry", async () => {
        const rawFailure = "WEBHOOK_DELETE_CANARY /Users/alice/hooks.db token=private";
        deleteFailure = new Error(rawFailure);
        const { store } = renderWithProviders(<ApiLayout />);
        await screen.findByText(initialWebhook().url);
        const region = screen.getByRole("region", { name: "Webhooks (1)" });
        const manage = screen.getByRole("button", { name: "Manage" });
        vi.mocked(showSuccessToast).mockClear();

        await userEvent.click(screen.getByRole("button", { name: `Delete webhook ${initialWebhook().url}` }));
        const dialog = await screen.findByRole("dialog", { name: "Delete webhook?" });
        const accept = within(dialog).getByRole("button", { name: "Delete" });
        const decline = within(dialog).getByRole("button", { name: "No" });
        const actions = within(dialog).getByRole("group", { name: "Confirmation actions" });
        await userEvent.click(accept);

        const alert = await within(dialog).findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent("The webhook could not be deleted. Please try again.");
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(store.getState().webhookStore.webhooks).toEqual([initialWebhook()]);
        expect(screen.getByText(initialWebhook().url)).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();

        deleteFailure = null;
        await userEvent.click(accept);

        await waitFor(() => expect(requestMock.mock.calls.filter(call => call[0] === "DELETE")).toHaveLength(2));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(store.getState().webhookStore.webhooks).toEqual([]);
        expect(screen.queryByText(initialWebhook().url)).not.toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "webhooks",
            description: "Successfully deleted webhook!"
        });
    });
});
