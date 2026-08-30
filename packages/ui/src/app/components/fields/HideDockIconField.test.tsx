import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import {
    cleanup,
    renderWithProviders,
    screen,
    userEvent,
    waitFor
} from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn().mockResolvedValue({ hideDockIcon: true }) }
}));

import { apiClient } from "lib/apiClient";
import { HideDockIconField } from "./HideDockIconField";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

const confirmedDockPreference = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    hideDockIcon: value
});

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmedDockPreference(true));
});

const LABEL = "Hide Dock Icon";
const GROUP = "Dock icon setting";

describe("HideDockIconField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<HideDockIconField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "Hiding the Dock icon on the server Mac will not close Gator. You can open its window again " +
            "from the server Mac's status bar icon. Gator saves this preference, then asks its macOS desktop " +
            "app to apply it live when available. This page does not receive final confirmation of the server " +
            "Mac's Dock state."
        );
        expect(screen.getByText(/Hiding the Dock icon/i)).toBeInTheDocument();
        expect(screen.getByText(/does not receive final confirmation/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<HideDockIconField />, {
            preloadedState: { config: { hide_dock_icon: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<HideDockIconField helpText="dock help" />);

        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "dock help Gator saves this preference, then asks its macOS desktop app to apply it live when " +
            "available. This page does not receive final confirmation of the server Mac's Dock state."
        );
        expect(screen.queryByText(/Hiding the Dock icon/i)).not.toBeInTheDocument();
        expect(screen.getByText(/does not receive final confirmation/i)).toBeInTheDocument();
    });

    test("treats an omitted optional preference as false and can enable it", async () => {
        const { store } = renderWithProviders(<HideDockIconField />);

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { hide_dock_icon: true }
        );
        await waitFor(() => expect(store.getState().configMutations.hide_dock_icon?.status)
            .toBe("confirmed"));
        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("uses the active Provider store and saves both toggle directions", async () => {
        vi.mocked(apiClient.request)
            .mockResolvedValueOnce(confirmedDockPreference(true))
            .mockResolvedValueOnce(confirmedDockPreference(false));
        const { store } = renderWithProviders(<HideDockIconField />, {
            preloadedState: { config: { hide_dock_icon: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { hide_dock_icon: true }
        );
        await waitFor(() => expect(store.getState().configMutations.hide_dock_icon?.status)
            .toBe("confirmed"));
        expect(store.getState().config.hide_dock_icon).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Dock icon preference saved. Final visibility on the server Mac is not confirmed here."
        );

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(apiClient.request).toHaveBeenLastCalledWith(
            "POST",
            "/api/v1/admin/config",
            { hide_dock_icon: false }
        );
        await waitFor(() => expect(store.getState().config.hide_dock_icon).toBe(false));
        expect(store.getState().configMutations.hide_dock_icon?.status).toBe("confirmed");
    });

    test("shows pending feedback while leaving the checkbox available for reversal", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const { store } = renderWithProviders(<HideDockIconField />, {
            preloadedState: { config: { hide_dock_icon: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);

        expect(store.getState().config.hide_dock_icon).toBe(true);
        expect(store.getState().configMutations.hide_dock_icon?.status).toBe("pending");
        expect(checkbox).toBeChecked();
        expect(checkbox).toBeEnabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Dock icon preference…");

        write.resolve(confirmedDockPreference(true));
        await waitFor(() => expect(store.getState().configMutations.hide_dock_icon?.status)
            .toBe("confirmed"));
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("rolls back a rejected write and reports only fixed, private-safe guidance", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const privateCanary = "private-native-failure-detail";
        const { store } = renderWithProviders(<HideDockIconField />);

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        write.reject(new Error(privateCanary));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Dock icon preference could not be confirmed. This page restored the previous confirmed value, " +
            "but the desktop app may already have applied the change. Check the server Mac's Dock before trying again."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config).not.toHaveProperty("hide_dock_icon");
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(store.getState().configMutations.hide_dock_icon?.status).toBe("failed");
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("keeps the newest reversal pending when the older write settles", async () => {
        const firstWrite = deferred<Record<string, unknown>>();
        const secondWrite = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request)
            .mockReturnValueOnce(firstWrite.promise)
            .mockReturnValueOnce(secondWrite.promise);
        const { store } = renderWithProviders(<HideDockIconField />, {
            preloadedState: { config: { hide_dock_icon: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(1));
        await userEvent.click(checkbox);

        expect(checkbox).not.toBeChecked();
        expect(store.getState().config.hide_dock_icon).toBe(false);
        expect(store.getState().configMutations.hide_dock_icon?.status).toBe("pending");
        expect(apiClient.request).toHaveBeenCalledTimes(1);

        firstWrite.resolve(confirmedDockPreference(true));
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));

        expect(checkbox).not.toBeChecked();
        expect(store.getState().config.hide_dock_icon).toBe(false);
        expect(store.getState().configMutations.hide_dock_icon?.status).toBe("pending");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Dock icon preference…");

        secondWrite.resolve(confirmedDockPreference(false));
        await waitFor(() => expect(store.getState().configMutations.hide_dock_icon?.status)
            .toBe("confirmed"));

        expect(checkbox).not.toBeChecked();
        expect(screen.getByRole("status")).toHaveTextContent("preference saved");
    });
});
