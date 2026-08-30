import { SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import {
    act,
    cleanup,
    fireEvent,
    renderWithProviders,
    screen,
    userEvent,
    waitFor
} from "../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: vi.fn() }
}));

import { apiClient, invoke } from "lib/apiClient";
import { OpenFindMyOnStartupField } from "./OpenFindMyOnStartupField";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

const confirmedOpenFindMyPreference = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    openFindmyOnStartup: value
});

const missingOpenFindMyConfirmation: Record<string, unknown> = {
    ...SANITIZED_CONFIG_FIXTURE
};
delete missingOpenFindMyConfirmation.openFindmyOnStartup;

afterEach(() => {
    cleanup();
    document.body.removeAttribute("tabindex");
});
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmedOpenFindMyPreference(true));
});

const LABEL = "Open Find My on Startup";
const GROUP = "Open Find My on Startup setting";

describe("OpenFindMyOnStartupField", () => {
    test("renders unchecked with truthful next-start guidance when no config is set", () => {
        renderWithProviders(<OpenFindMyOnStartupField />);

        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "When enabled, Gator opens and then hides the Find My app when the server starts. " +
            "This prompts Find My to refresh locations so the server can cache them for clients. " +
            "Saving this preference does not open Find My now. Restart Gator to use the new preference."
        );
        expect(screen.getByText(/opens and then hides the Find My app/i)).toBeInTheDocument();
        expect(screen.getByText(/does not open Find My now/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: true } }
        });

        expect(screen.getByRole("checkbox", { name: LABEL })).toBeChecked();
    });

    test("keeps the next-start boundary in the accessible description with custom help", () => {
        renderWithProviders(<OpenFindMyOnStartupField helpText="findmy help" />);

        expect(screen.getByRole("checkbox", { name: LABEL })).toHaveAccessibleDescription(
            "findmy help Saving this preference does not open Find My now. " +
            "Restart Gator to use the new preference."
        );
        expect(screen.queryByText(/opens and then hides the Find My app/i)).not.toBeInTheDocument();
        expect(screen.getByText(/does not open Find My now/i)).toBeInTheDocument();
    });

    test("does not write before the authoritative config includes this required preference", async () => {
        renderWithProviders(<OpenFindMyOnStartupField />);

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(apiClient.request).not.toHaveBeenCalled();
        expect(screen.getByRole("checkbox", { name: LABEL })).not.toBeChecked();
    });

    test("uses the active Provider store and saves both directions from canonical confirmations", async () => {
        vi.mocked(apiClient.request)
            .mockResolvedValueOnce(confirmedOpenFindMyPreference(true))
            .mockResolvedValueOnce(confirmedOpenFindMyPreference(false));
        const { store } = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { open_findmy_on_startup: true }
        );
        await waitFor(() => expect(store.getState().configMutations.open_findmy_on_startup?.status)
            .toBe("confirmed"));
        expect(store.getState().config.open_findmy_on_startup).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Find My startup preference saved. Restart Gator to use it."
        );

        await userEvent.click(checkbox);
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(2));
        expect(apiClient.request).toHaveBeenLastCalledWith(
            "POST",
            "/api/v1/admin/config",
            { open_findmy_on_startup: false }
        );
        await waitFor(() => expect(store.getState().config.open_findmy_on_startup).toBe(false));
        expect(store.getState().configMutations.open_findmy_on_startup?.status).toBe("confirmed");
        expect(invoke).not.toHaveBeenCalled();
    });

    test("blocks same-turn duplicate saves and exposes pending feedback", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const { store } = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        act(() => {
            fireEvent.click(checkbox);
            fireEvent.click(checkbox);
        });

        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(1));
        expect(store.getState().config.open_findmy_on_startup).toBe(true);
        expect(store.getState().configMutations.open_findmy_on_startup?.status).toBe("pending");
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Find My startup preference…");

        write.resolve(confirmedOpenFindMyPreference(true));
        await waitFor(() => expect(store.getState().configMutations.open_findmy_on_startup?.status)
            .toBe("confirmed"));
        expect(apiClient.request).toHaveBeenCalledTimes(1);
        expect(checkbox).toBeEnabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("retains pending and confirmed feedback across route-style remounts", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const firstMount = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        expect(screen.getByRole("status")).toHaveTextContent("Saving Find My startup preference…");
        firstMount.unmount();

        renderWithProviders(<OpenFindMyOnStartupField />, { store: firstMount.store });
        expect(screen.getByRole("checkbox", { name: LABEL })).toBeDisabled();
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving Find My startup preference…");

        write.resolve(confirmedOpenFindMyPreference(true));
        await waitFor(() => expect(screen.getByRole("status"))
            .toHaveTextContent("Find My startup preference saved."));
        expect(screen.getByRole("checkbox", { name: LABEL })).toBeEnabled();
    });

    test("does not steal focus when the user moves elsewhere during a save", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        renderWithProviders(
            <>
                <OpenFindMyOnStartupField />
                <button type="button">Next setting</button>
            </>,
            { preloadedState: { config: { open_findmy_on_startup: false } } }
        );

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        const nextSetting = screen.getByRole("button", { name: "Next setting" });
        nextSetting.focus();
        expect(nextSetting).toHaveFocus();

        write.resolve(confirmedOpenFindMyPreference(true));
        await waitFor(() => expect(screen.getByRole("status"))
            .toHaveTextContent("Find My startup preference saved."));
        expect(nextSetting).toHaveFocus();
    });

    test("restores focus to the originating checkbox when focus has nowhere else to go", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: LABEL });

        await userEvent.click(checkbox);
        document.body.tabIndex = -1;
        document.body.focus();
        expect(document.body).toHaveFocus();

        write.resolve(confirmedOpenFindMyPreference(true));
        await waitFor(() => expect(screen.getByRole("status"))
            .toHaveTextContent("Find My startup preference saved."));
        expect(checkbox).toHaveFocus();
    });

    test("rolls back response loss with fixed outcome-neutral guidance", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const privateCanary = "private-find-my-transport-detail";
        const { store } = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));
        write.reject(new Error(privateCanary));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Find My startup preference could not be confirmed. This page restored the previous " +
            "confirmed value. Reload the dashboard to check what is saved before restarting Gator."
        );
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.open_findmy_on_startup).toBe(false);
        expect(store.getState().configMutations.open_findmy_on_startup?.status).toBe("failed");
        expect(screen.getByRole("group", { name: GROUP })).toHaveAttribute("aria-busy", "false");
    });

    test("rolls back when the server response omits the requested preference", async () => {
        vi.mocked(apiClient.request).mockResolvedValueOnce(missingOpenFindMyConfirmation);
        const { store } = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(store.getState().config.open_findmy_on_startup).toBe(false);
        expect(store.getState().configMutations.open_findmy_on_startup?.status).toBe("failed");
    });

    test("rejects an invalid confirmation without reflecting its value", async () => {
        const privateCanary = "private-invalid-find-my-value";
        vi.mocked(apiClient.request).mockResolvedValueOnce({
            ...SANITIZED_CONFIG_FIXTURE,
            openFindmyOnStartup: privateCanary
        });
        const { store } = renderWithProviders(<OpenFindMyOnStartupField />, {
            preloadedState: { config: { open_findmy_on_startup: false } }
        });

        await userEvent.click(screen.getByRole("checkbox", { name: LABEL }));

        expect(await screen.findByRole("alert")).toHaveTextContent("could not be confirmed");
        expect(screen.getByRole("alert")).not.toHaveTextContent(privateCanary);
        expect(store.getState().config.open_findmy_on_startup).toBe(false);
        expect(store.getState().configMutations.open_findmy_on_startup?.status).toBe("failed");
    });
});
