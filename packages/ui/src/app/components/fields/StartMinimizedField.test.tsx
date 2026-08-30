import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));

import { apiClient, invoke } from "lib/apiClient";
import { StartMinimizedField } from "./StartMinimizedField";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

const confirmedStartMinimized = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    startMinimized: value
});

const configWriteCalls = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config");

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmedStartMinimized(true));
});

const LABEL = "Start Minimized";
const GROUP = "Start Minimized setting";

describe("StartMinimizedField", () => {
    test("reflects the stored checked state with truthful restart guidance", () => {
        renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "When enabled, Gator's macOS desktop window starts minimized on the server Mac. " +
                "This setting affects only Gator's macOS desktop window on the server Mac. Saving it does not " +
                "minimize that window now; restart the desktop app before relying on the new preference."
        );
        expect(screen.getByText(/affects only Gator's macOS desktop window/i)).toBeInTheDocument();
    });

    test("renders an omitted optional preference as unchecked", () => {
        renderWithProviders(<StartMinimizedField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("keeps the restart boundary in the accessible description with custom help", () => {
        renderWithProviders(<StartMinimizedField helpText="custom minimized help" />);

        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "custom minimized help This setting affects only Gator's macOS desktop window on the server Mac. " +
                "Saving it does not minimize that window now; restart the desktop app before relying on the new " +
                "preference."
        );
        expect(screen.getByText(/affects only Gator's macOS desktop window/i)).toBeInTheDocument();
    });

    test("treats an omitted optional preference as false and can enable it", async () => {
        const { store } = renderWithProviders(<StartMinimizedField />);

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { start_minimized: true });
        await waitFor(() => expect(store.getState().configMutations.start_minimized?.status).toBe("confirmed"));
        expect(store.getState().config.start_minimized).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Start Minimized preference saved. Restart Gator's desktop app on the server Mac before relying on it."
        );
    });

    test("uses the active Provider store and saves both canonical confirmation directions", async () => {
        vi.mocked(apiClient.request)
            .mockResolvedValueOnce(confirmedStartMinimized(true))
            .mockResolvedValueOnce(confirmedStartMinimized(false));
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await waitFor(() => expect(store.getState().configMutations.start_minimized?.status).toBe("confirmed"));
        expect(store.getState().config.start_minimized).toBe(true);

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(apiClient.request).toHaveBeenLastCalledWith("POST", "/api/v1/admin/config", { start_minimized: false });
        await waitFor(() => expect(store.getState().config.start_minimized).toBe(false));
        expect(store.getState().configMutations.start_minimized?.status).toBe("confirmed");
        expect(invoke).not.toHaveBeenCalled();
    });

    test("keeps a deliberate reversal pending until the newest write settles", async () => {
        const firstWrite = deferred<Record<string, unknown>>();
        const secondWrite = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise);
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(1));
        expect(checkbox).toBeEnabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");

        await userEvent.click(checkbox);
        expect(checkbox).not.toBeChecked();
        expect(store.getState().config.start_minimized).toBe(false);
        expect(store.getState().configMutations.start_minimized?.status).toBe("pending");
        expect(apiClient.request).toHaveBeenCalledTimes(1);

        firstWrite.resolve(confirmedStartMinimized(true));
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(store.getState().config.start_minimized).toBe(false);
        expect(store.getState().configMutations.start_minimized?.status).toBe("pending");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");

        secondWrite.resolve(confirmedStartMinimized(false));
        await waitFor(() => expect(store.getState().configMutations.start_minimized?.status).toBe("confirmed"));
        expect(apiClient.request).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("does not let an older rejection roll back or alert over the newest reversal", async () => {
        const firstWrite = deferred<Record<string, unknown>>();
        const secondWrite = deferred<Record<string, unknown>>();
        let configWriteCount = 0;
        vi.mocked(apiClient.request).mockImplementation((method, path) => {
            if (method === "POST" && path === "/api/v1/admin/config") {
                configWriteCount += 1;
                return configWriteCount === 1 ? firstWrite.promise : secondWrite.promise;
            }
            return Promise.reject(new Error("config recovery read unavailable in this fixture"));
        });
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await userEvent.click(checkbox);
        firstWrite.reject(new Error("private-older-write-detail"));
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));

        expect(store.getState().config.start_minimized).toBe(false);
        expect(store.getState().configMutations.start_minimized?.status).toBe("pending");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        secondWrite.resolve(confirmedStartMinimized(false));
        await waitFor(() => expect(store.getState().configMutations.start_minimized?.status).toBe("confirmed"));
        expect(checkbox).not.toBeChecked();
    });

    test("preserves pending authority across remount and accepts a reversal there", async () => {
        const firstWrite = deferred<Record<string, unknown>>();
        const secondWrite = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(secondWrite.promise);
        const firstMount = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        firstMount.unmount();
        renderWithProviders(<StartMinimizedField />, { store: firstMount.store });

        const checkbox = screen.getByRole("checkbox", { name: LABEL });
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeEnabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");
        await userEvent.click(checkbox);

        firstWrite.resolve(confirmedStartMinimized(true));
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");
        secondWrite.resolve(confirmedStartMinimized(false));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Start Minimized preference saved."));
        expect(checkbox).not.toBeChecked();
    });

    test("rolls a failed absent preference back to omission with fixed guidance", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const privateCanary = "private-start-minimized-transport-detail";
        const { store } = renderWithProviders(<StartMinimizedField />);

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        write.reject(new Error(privateCanary));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Start Minimized preference could not be confirmed. This page restored the previous confirmed " +
                "value, but the server may already have saved the change. Reload the dashboard before restarting " +
                "Gator's desktop app on the server Mac."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config).not.toHaveProperty("start_minimized");
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("restores an existing confirmed value after rejection", async () => {
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error("write lost"));
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: true } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(store.getState().config.start_minimized).toBe(true);
        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("rejects missing and invalid confirmations without reflecting private values", async () => {
        const privateCanary = "private-invalid-start-minimized-value";
        const confirmations = [
            SANITIZED_CONFIG_FIXTURE,
            {
                ...SANITIZED_CONFIG_FIXTURE,
                startMinimized: privateCanary
            }
        ];
        vi.mocked(apiClient.request).mockImplementation((method, path) => {
            if (method === "POST" && path === "/api/v1/admin/config") {
                return Promise.resolve(confirmations.shift() ?? confirmedStartMinimized(true));
            }
            return Promise.reject(new Error("config recovery read unavailable in this fixture"));
        });
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { start_minimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(store.getState().config.start_minimized).toBe(false);

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.start_minimized).toBe(false);
    });
});
