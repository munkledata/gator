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
            preloadedState: { config: { startMinimized: true } }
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

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { startMinimized: true });
        await waitFor(() => expect(store.getState().configMutations.startMinimized?.status).toBe("confirmed"));
        expect(store.getState().config.startMinimized).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Start Minimized preference saved. Restart Gator's desktop app on the server Mac before relying on it."
        );
    });

    test("uses the active Provider store and saves both directions", async () => {
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { startMinimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await waitFor(() => expect(store.getState().configMutations.startMinimized?.status).toBe("confirmed"));
        expect(store.getState().config.startMinimized).toBe(true);

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(configWriteCalls()[1]).toEqual(["POST", "/api/v1/admin/config", { startMinimized: false }]);
        await waitFor(() => expect(store.getState().configMutations.startMinimized?.status).toBe("confirmed"));
        expect(store.getState().config.startMinimized).toBe(false);
        expect(invoke).not.toHaveBeenCalled();
    });

    test("disables the checkbox while its save is pending, so a second change cannot start", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { startMinimized: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(1));
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");

        await userEvent.click(checkbox);
        expect(checkbox).toBeChecked();
        expect(store.getState().configMutations.startMinimized?.status).toBe("pending");
        expect(configWriteCalls()).toHaveLength(1);

        write.resolve(confirmedStartMinimized(true));
        await waitFor(() => expect(store.getState().configMutations.startMinimized?.status).toBe("confirmed"));
        expect(checkbox).toBeEnabled();
        expect(configWriteCalls()).toHaveLength(1);
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("returns keyboard focus to the checkbox once its save ends", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        renderWithProviders(<StartMinimizedField />, { preloadedState: { config: { startMinimized: false } } });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        checkbox.focus();
        await userEvent.keyboard(" ");
        await waitFor(() => expect(checkbox).toBeDisabled());
        // A browser moves focus off a control that becomes disabled; jsdom does not, so drop it here.
        const elsewhere = document.body.appendChild(document.createElement("button"));
        elsewhere.focus();
        elsewhere.remove();
        expect(document.activeElement).toBe(document.body);

        write.resolve(confirmedStartMinimized(true));
        await waitFor(() => expect(checkbox).toBeEnabled());
        expect(checkbox).toHaveFocus();
    });

    test("keeps the checkbox disabled after a remount while the save is still pending", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const firstMount = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { startMinimized: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        firstMount.unmount();
        renderWithProviders(<StartMinimizedField />, { store: firstMount.store });

        const checkbox = screen.getByRole("checkbox", { name: LABEL });
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving Start Minimized preference…");

        write.resolve(confirmedStartMinimized(true));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Start Minimized preference saved."));
        expect(checkbox).toBeEnabled();
        expect(checkbox).toBeChecked();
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
        expect(store.getState().config).not.toHaveProperty("startMinimized");
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("restores an existing confirmed value after rejection", async () => {
        vi.mocked(apiClient.request).mockRejectedValueOnce(new Error("write lost"));
        const { store } = renderWithProviders(<StartMinimizedField />, {
            preloadedState: { config: { startMinimized: true } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(store.getState().config.startMinimized).toBe(true);
        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });
});
