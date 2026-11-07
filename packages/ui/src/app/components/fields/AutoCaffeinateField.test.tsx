import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import {
    SANITIZED_CONFIG_FIXTURE,
    type KeepAwakeRuntimeState,
    type KeepAwakeRuntimeStatus
} from "@bluebubbles/admin-contract";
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

// The config persistence path imports lib/apiClient. Stub it so these component
// tests exercise the real Redux coordinator without opening a socket.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable: vi.fn(() => true),
    apiClient: { request: vi.fn() }
}));

const getKeepAwakeStatus = vi.fn();
const reconcileKeepAwake = vi.fn();
vi.mock("lib/adminContractClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/adminContractClient")>();
    return {
        ...actual,
        adminContractClient: {
            ...actual.adminContractClient,
            getKeepAwakeStatus: (...args: unknown[]) => getKeepAwakeStatus(...args),
            reconcileKeepAwake: (...args: unknown[]) => reconcileKeepAwake(...args)
        }
    };
});

import { apiClient, isAdminRouteBridgeAvailable } from "lib/apiClient";
import { setConfig } from "../../slices/ConfigSlice";
import { AutoCaffeinateField } from "./AutoCaffeinateField";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

const confirmedAutoCaffeinate = (value: boolean) => ({
    ...SANITIZED_CONFIG_FIXTURE,
    autoCaffeinate: value
});

const keepAwakeStatus = (
    state: KeepAwakeRuntimeState = "disabled",
    configuredEnabled = false
): KeepAwakeRuntimeStatus => ({ configuredEnabled, state });

const configWriteCalls = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config");

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isAdminRouteBridgeAvailable).mockReturnValue(true);
    vi.mocked(apiClient.request).mockReset();
    vi.mocked(apiClient.request).mockResolvedValue(confirmedAutoCaffeinate(true));
    getKeepAwakeStatus.mockReset();
    getKeepAwakeStatus.mockResolvedValue(keepAwakeStatus());
    reconcileKeepAwake.mockReset();
    reconcileKeepAwake.mockResolvedValue(keepAwakeStatus());
});

describe("AutoCaffeinateField", () => {
    test("renders unchecked with the default help text when no config is set", () => {
        renderWithProviders(<AutoCaffeinateField />);

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).not.toBeChecked();
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toHaveAccessibleDescription(
            "This switch saves the keep-awake preference. Live process status is shown separately below."
        );
        expect(screen.getByText(/live process status is shown separately below/i)).toBeInTheDocument();
    });

    test("reflects the stored config value as checked", () => {
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeChecked();
    });

    test("does not write before the config snapshot provides this setting", async () => {
        renderWithProviders(<AutoCaffeinateField />);

        await userEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));

        expect(apiClient.request).not.toHaveBeenCalled();
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).not.toBeChecked();
    });

    test("renders a custom help text when provided", () => {
        renderWithProviders(<AutoCaffeinateField helpText="my custom help" />);

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toHaveAccessibleDescription(
            "my custom help"
        );
        expect(screen.queryByText(/live process status is shown separately below/i)).not.toBeInTheDocument();
    });

    test("uses the active Provider store and accepts both toggle directions after confirmation", async () => {
        const { store } = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: "Keep macOS Awake" });
        await userEvent.click(checkbox);

        expect(apiClient.request).toHaveBeenCalledWith("POST", "/api/v1/admin/config", { autoCaffeinate: true });
        await waitFor(() => expect(store.getState().configMutations.autoCaffeinate?.status).toBe("confirmed"));
        expect(store.getState().config.autoCaffeinate).toBe(true);
        expect(screen.getByRole("status")).toHaveTextContent("Keep-awake preference saved.");
        expect(screen.getByRole("status")).not.toHaveTextContent(/currently awake|process.*running/i);

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        expect(configWriteCalls()[1]).toEqual(["POST", "/api/v1/admin/config", { autoCaffeinate: false }]);
        await waitFor(() => expect(store.getState().config.autoCaffeinate).toBe(false));
        expect(store.getState().configMutations.autoCaffeinate?.status).toBe("confirmed");
    });

    test("blocks duplicate toggles and exposes pending feedback until the write settles", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const { store } = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: "Keep macOS Awake" });

        act(() => {
            fireEvent.click(checkbox);
            fireEvent.click(checkbox);
        });

        await waitFor(() => expect(apiClient.request).toHaveBeenCalledTimes(1));
        expect(checkbox).toBeDisabled();
        expect(screen.getByRole("group", { name: "Keep macOS Awake setting" })).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("Saving keep-awake preference…");

        write.resolve(confirmedAutoCaffeinate(true));
        await waitFor(() => expect(store.getState().configMutations.autoCaffeinate?.status).toBe("confirmed"));
        expect(checkbox).toBeEnabled();
        expect(screen.getByRole("group", { name: "Keep macOS Awake setting" })).toHaveAttribute("aria-busy", "false");
    });

    test("keeps pending feedback after the field unmounts and remounts", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        const firstMount = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });

        fireEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));
        expect(screen.getByRole("status")).toHaveTextContent("Saving keep-awake preference…");
        firstMount.unmount();

        renderWithProviders(<AutoCaffeinateField />, { store: firstMount.store });
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving keep-awake preference…");

        write.resolve(confirmedAutoCaffeinate(true));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Keep-awake preference saved."));
    });

    test("does not steal focus when the user moves elsewhere during the save", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        renderWithProviders(
            <>
                <AutoCaffeinateField />
                <button type="button">Next setting</button>
            </>,
            { preloadedState: { config: { autoCaffeinate: false } } }
        );

        await userEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));
        const nextSetting = screen.getByRole("button", { name: "Next setting" });
        nextSetting.focus();
        expect(nextSetting).toHaveFocus();

        write.resolve(confirmedAutoCaffeinate(true));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Keep-awake preference saved."));
        expect(nextSetting).toHaveFocus();
    });

    test("reports an unconfirmed outcome without reflecting private failure details", async () => {
        const failedWrite = deferred<Record<string, unknown>>();
        let configWriteCount = 0;
        vi.mocked(apiClient.request).mockImplementation((method, path) => {
            if (method === "POST" && path === "/api/v1/admin/config") {
                configWriteCount += 1;
                return configWriteCount === 1 ? failedWrite.promise : Promise.resolve(confirmedAutoCaffeinate(true));
            }
            return Promise.reject(new Error("config recovery read unavailable in this fixture"));
        });
        const { store } = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });
        const checkbox = screen.getByRole("checkbox", { name: "Keep macOS Awake" });

        await userEvent.click(checkbox);
        expect(screen.getByRole("status")).toHaveTextContent("Saving keep-awake preference…");
        const restoreFocus = vi.spyOn(checkbox, "focus");
        failedWrite.reject(new Error("PRIVATE_CONFIG_REJECTION_CANARY token=secret"));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The keep-awake update could not be confirmed. Reload the dashboard to check the saved preference."
        );
        expect(screen.queryByText(/PRIVATE_CONFIG_REJECTION_CANARY|token=secret/)).not.toBeInTheDocument();
        expect(store.getState().config.autoCaffeinate).toBe(false);
        expect(store.getState().configMutations.autoCaffeinate?.status).toBe("failed");
        expect(checkbox).toBeEnabled();
        expect(checkbox).not.toBeChecked();
        expect(restoreFocus).toHaveBeenCalledTimes(1);
        expect(checkbox).toHaveFocus();
        expect(screen.getByRole("group", { name: "Keep macOS Awake setting" })).toHaveAttribute("aria-busy", "false");

        await userEvent.click(checkbox);
        await waitFor(() => expect(configWriteCalls()).toHaveLength(2));
        await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Keep-awake preference saved."));
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(store.getState().config.autoCaffeinate).toBe(true);
    });
});

describe("AutoCaffeinateField live status", () => {
    test("starts with a neutral busy region without blocking the preference checkbox", async () => {
        const read = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockReturnValueOnce(read.promise);
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });

        const region = screen.getByRole("region", { name: "Keep-awake runtime status" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(within(region).getByText("Checking live keep-awake status…")).toBeInTheDocument();
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Refresh live keep-awake status" })).toBeDisabled();

        await waitFor(() => expect(getKeepAwakeStatus).toHaveBeenCalledExactlyOnceWith());
        read.resolve(keepAwakeStatus("disabled", false));

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(within(region).getByText("Configured preference: Disabled")).toBeInTheDocument();
        expect(within(region).getByText("Observed state: Disabled")).toHaveAttribute("aria-live", "polite");
        expect(screen.getByRole("button", { name: "Refresh live keep-awake status" })).toBeEnabled();
    });

    test.each([
        ["service_stopped", "Service stopped"],
        ["disabled", "Disabled"],
        ["starting", "Process starting"],
        ["running", "Process running"],
        ["restart_pending", "Restart pending"],
        ["stopping", "Process stopping"],
        ["termination_unconfirmed", "Process stop unconfirmed"],
        ["failed", "Process not running"]
    ] as const)("renders the %s state with fixed truthful language", async (state, label) => {
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus(state, true));
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });

        const region = screen.getByRole("region", { name: "Keep-awake runtime status" });
        expect(await within(region).findByText(`Observed state: ${label}`)).toBeInTheDocument();
        expect(within(region).getByText("Configured preference: Enabled")).toBeInTheDocument();
    });

    test("keeps checkbox intent and an unusual runtime combination visibly separate", async () => {
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("running", false));
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });

        const region = screen.getByRole("region", { name: "Keep-awake runtime status" });
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeChecked();
        expect(await within(region).findByText("Configured preference: Disabled")).toBeInTheDocument();
        expect(within(region).getByText("Observed state: Process running")).toBeInTheDocument();
        expect(within(region).getByText(/does not independently prove that macOS accepted/i)).toHaveTextContent(
            /closing the lid may still allow sleep/i
        );
    });

    test("reports an initial private failure once and supports a keyboard retry", async () => {
        getKeepAwakeStatus
            .mockRejectedValueOnce(new Error("PRIVATE_KEEP_AWAKE_STATUS_CANARY token=secret"))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        renderWithProviders(<AutoCaffeinateField />);

        expect(await screen.findByRole("alert")).toHaveTextContent("Live keep-awake status is unavailable. Try again.");
        expect(screen.queryByText(/PRIVATE_KEEP_AWAKE_STATUS_CANARY|token=secret/)).not.toBeInTheDocument();

        const refresh = screen.getByRole("button", { name: "Refresh live keep-awake status" });
        refresh.focus();
        await userEvent.keyboard("{Enter}");

        const region = screen.getByRole("region", { name: "Keep-awake runtime status" });
        expect(await within(region).findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("polls every five seconds without multiplying requests on rerender", async () => {
        vi.useFakeTimers();
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("disabled", false))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        const view = renderWithProviders(<AutoCaffeinateField />);

        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
        view.rerender(<AutoCaffeinateField />);
        await act(async () => vi.advanceTimersByTimeAsync(4999));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);

        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
    });

    test("coalesces the initial read and keeps one poll interval through Strict Mode replay", async () => {
        vi.useFakeTimers();
        renderWithProviders(
            <StrictMode>
                <AutoCaffeinateField />
            </StrictMode>
        );

        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);

        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(3);
    });

    test("keeps the last snapshot visibly stale after a quiet background failure", async () => {
        vi.useFakeTimers();
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("running", true))
            .mockRejectedValueOnce(new Error("PRIVATE_BACKGROUND_STATUS_CANARY token=secret"))
            .mockResolvedValueOnce(keepAwakeStatus("starting", true));
        renderWithProviders(<AutoCaffeinateField />);

        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();

        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.getByText("Status may be out of date. Refresh to try again.")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.queryByText(/PRIVATE_BACKGROUND_STATUS_CANARY|token=secret/)).not.toBeInTheDocument();

        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(screen.getByText("Observed state: Process starting")).toBeInTheDocument();
        expect(screen.queryByText("Status may be out of date. Refresh to try again.")).not.toBeInTheDocument();
    });

    test("pauses polling after the visible deadline and fences a late result after retry", async () => {
        vi.useFakeTimers();
        const abandonedRead = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus
            .mockReturnValueOnce(abandonedRead.promise)
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        renderWithProviders(<AutoCaffeinateField />);

        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(4000));

        expect(screen.getByRole("alert")).toHaveTextContent("Live keep-awake status is unavailable. Try again.");
        expect(screen.getByRole("region", { name: "Keep-awake runtime status" })).toHaveAttribute("aria-busy", "false");

        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);

        const refresh = screen.getByRole("button", { name: "Refresh live keep-awake status" });
        act(() => {
            fireEvent.click(refresh);
            fireEvent.click(refresh);
        });
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();

        abandonedRead.resolve(keepAwakeStatus("disabled", false));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByText("Observed state: Disabled")).not.toBeInTheDocument();
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("refreshes after save settlement and ignores the pre-save status response", async () => {
        const preSaveRead = deferred<KeepAwakeRuntimeStatus>();
        const postSaveRead = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockReturnValueOnce(preSaveRead.promise).mockReturnValueOnce(postSaveRead.promise);
        const { store } = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });
        await waitFor(() => expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1));

        await userEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));
        await waitFor(() => expect(store.getState().configMutations.autoCaffeinate?.status).toBe("confirmed"));
        await waitFor(() => expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2));
        expect(configWriteCalls()).toEqual([["POST", "/api/v1/admin/config", { autoCaffeinate: true }]]);
        expect(reconcileKeepAwake).not.toHaveBeenCalled();

        postSaveRead.resolve(keepAwakeStatus("running", true));
        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        preSaveRead.resolve(keepAwakeStatus("disabled", false));
        await act(async () => Promise.resolve());

        expect(screen.getByText("Configured preference: Enabled")).toBeInTheDocument();
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByText("Observed state: Disabled")).not.toBeInTheDocument();
    });

    test("does not poll while a preference write is pending and refreshes when it settles", async () => {
        vi.useFakeTimers();
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("disabled", false))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });
        await act(async () => vi.advanceTimersByTimeAsync(0));
        await act(async () => vi.advanceTimersByTimeAsync(1_000));

        fireEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeDisabled();

        // Cross the poll boundary while remaining one second inside the write deadline.
        await act(async () => vi.advanceTimersByTimeAsync(14_000));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);

        write.resolve(confirmedAutoCaffeinate(true));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("stops polling after unmount", async () => {
        vi.useFakeTimers();
        const view = renderWithProviders(<AutoCaffeinateField />);
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);

        view.unmount();
        await act(async () => vi.advanceTimersByTimeAsync(15_000));
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
    });
});

describe("AutoCaffeinateField manual recovery", () => {
    test.each(
        (
            [
                ["service_stopped", false],
                ["disabled", false],
                ["starting", false],
                ["running", false],
                ["restart_pending", true],
                ["stopping", false],
                ["termination_unconfirmed", true],
                ["failed", true]
            ] as const
        ).flatMap(([state, expected]) => [[state, false, expected] as const, [state, true, expected] as const])
    )(
        "offers recovery for fresh %s status with configuredEnabled=%s only when the state can make progress",
        async (state, configuredEnabled, expected) => {
            getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus(state, configuredEnabled));
            renderWithProviders(<AutoCaffeinateField />);

            await screen.findByText(
                `Observed state: ${
                    {
                        service_stopped: "Service stopped",
                        disabled: "Disabled",
                        starting: "Process starting",
                        running: "Process running",
                        restart_pending: "Restart pending",
                        stopping: "Process stopping",
                        termination_unconfirmed: "Process stop unconfirmed",
                        failed: "Process not running"
                    }[state]
                }`
            );
            const action = screen.queryByRole("button", { name: "Apply saved preference" });
            expect(Boolean(action)).toBe(expected);
            expect(reconcileKeepAwake).not.toHaveBeenCalled();
        }
    );

    test("explains the desktop requirement without offering an unusable browser action", async () => {
        vi.mocked(isAdminRouteBridgeAvailable).mockReturnValue(false);
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        renderWithProviders(<AutoCaffeinateField />);

        await screen.findByText("Observed state: Process not running");
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
        expect(
            screen.getByText("Open this dashboard in the Gator desktop app to apply the saved preference again.")
        ).toBeInTheDocument();
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("admits one keyboard action, applies its snapshot without overstating recovery, and restores focus", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });

        const apply = await screen.findByRole("button", { name: "Apply saved preference" });
        apply.focus();
        await userEvent.keyboard("{Enter}");
        fireEvent.click(apply);

        await waitFor(() => expect(reconcileKeepAwake).toHaveBeenCalledExactlyOnceWith());
        expect(screen.getByText("Applying the saved keep-awake preference…")).toBeInTheDocument();
        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Refresh live keep-awake status" })).toBeDisabled();
        expect(screen.getByRole("region", { name: "Keep-awake runtime status" })).toHaveAttribute("aria-busy", "true");

        action.resolve(keepAwakeStatus("running", true));
        expect(await screen.findByText("Apply request completed. Review the observed state.")).toBeInTheDocument();
        expect(screen.getByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Keep-awake runtime status" })).not.toHaveTextContent(
            /recovered|Mac is awake/i
        );
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Refresh live keep-awake status" })).toHaveFocus()
        );
    });

    test("does not time out the native-confirmed action and pauses polling until it settles", async () => {
        vi.useFakeTimers();
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("restart_pending", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        renderWithProviders(<AutoCaffeinateField />);
        await act(async () => vi.advanceTimersByTimeAsync(0));

        fireEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        await act(async () => vi.advanceTimersByTimeAsync(15_000));

        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
        expect(screen.getByText("Applying the saved keep-awake preference…")).toBeInTheDocument();

        action.resolve(keepAwakeStatus("starting", true));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByText("Observed state: Process starting")).toBeInTheDocument();
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
    });

    test("keeps an unconfirmed action private, marks old truth stale, and performs a safe status read", async () => {
        const refreshedStatus = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("failed", true))
            .mockReturnValueOnce(refreshedStatus.promise);
        reconcileKeepAwake.mockRejectedValueOnce(new Error("PRIVATE_KEEP_AWAKE_RECONCILE_CANARY token=secret"));
        renderWithProviders(<AutoCaffeinateField />);

        await userEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The keep-awake action was not confirmed. Check the live status before trying again."
        );
        expect(screen.queryByText(/PRIVATE_KEEP_AWAKE_RECONCILE_CANARY|token=secret/)).not.toBeInTheDocument();
        expect(screen.getByText("Status may be out of date. Refresh to try again.")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
        await waitFor(() => expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2));

        refreshedStatus.resolve(keepAwakeStatus("running", true));
        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByText("Status may be out of date. Refresh to try again.")).not.toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(/action was not confirmed/i);
    });

    test("retains a still-failed result and admits one deliberate retry", async () => {
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake
            .mockResolvedValueOnce(keepAwakeStatus("failed", true))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        renderWithProviders(<AutoCaffeinateField />);

        await userEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));
        expect(await screen.findByText("Apply request completed. Review the observed state.")).toBeInTheDocument();
        expect(screen.getByText("Observed state: Process not running")).toBeInTheDocument();

        await userEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));
        await waitFor(() => expect(reconcileKeepAwake).toHaveBeenCalledTimes(2));
        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
    });

    test("adopts one pending action across unmount and Strict Mode remount without another prompt", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        const first = renderWithProviders(<AutoCaffeinateField />);

        fireEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));
        await waitFor(() => expect(reconcileKeepAwake).toHaveBeenCalledTimes(1));
        first.unmount();

        renderWithProviders(
            <StrictMode>
                <AutoCaffeinateField />
            </StrictMode>,
            { store: first.store }
        );
        expect(screen.getByText("Applying the saved keep-awake preference…")).toBeInTheDocument();
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);

        action.resolve(keepAwakeStatus("running", true));
        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.getByText("Apply request completed. Review the observed state.")).toBeInTheDocument();
        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);
    });

    test("adopts an action result that settled while no field was mounted", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        const first = renderWithProviders(<AutoCaffeinateField />);

        fireEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));
        await waitFor(() => expect(reconcileKeepAwake).toHaveBeenCalledTimes(1));
        first.unmount();
        action.resolve(keepAwakeStatus("running", true));
        await action.promise;
        await new Promise(resolve => setTimeout(resolve, 0));

        renderWithProviders(<AutoCaffeinateField />, { store: first.store });

        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.getByText("Apply request completed. Review the observed state.")).toBeInTheDocument();
        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(1);
    });

    test("adopts an unconfirmed action that settled while no field was mounted", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("failed", true))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        const first = renderWithProviders(<AutoCaffeinateField />);

        fireEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));
        await waitFor(() => expect(reconcileKeepAwake).toHaveBeenCalledTimes(1));
        first.unmount();
        action.reject(new Error("PRIVATE_UNMOUNTED_RECONCILE_CANARY"));
        await expect(action.promise).rejects.toThrow("PRIVATE_UNMOUNTED_RECONCILE_CANARY");
        await new Promise(resolve => setTimeout(resolve, 0));

        renderWithProviders(<AutoCaffeinateField />, { store: first.store });

        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "The keep-awake action was not confirmed. Check the live status before trying again."
        );
        expect(screen.queryByText(/PRIVATE_UNMOUNTED_RECONCILE_CANARY/)).not.toBeInTheDocument();
        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2);
    });

    test("keeps old truth stale when the post-action safe read fails and permits a deliberate refresh", async () => {
        getKeepAwakeStatus
            .mockResolvedValueOnce(keepAwakeStatus("failed", true))
            .mockRejectedValueOnce(new Error("PRIVATE_SAFE_READ_CANARY"))
            .mockResolvedValueOnce(keepAwakeStatus("running", true));
        reconcileKeepAwake.mockRejectedValueOnce(new Error("PRIVATE_RECONCILE_CANARY"));
        renderWithProviders(<AutoCaffeinateField />);

        await userEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));

        await waitFor(() => expect(getKeepAwakeStatus).toHaveBeenCalledTimes(2));
        expect(screen.getByText("Observed state: Process not running")).toBeInTheDocument();
        expect(screen.getByText("Status may be out of date. Refresh to try again.")).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "The keep-awake action was not confirmed. Check the live status before trying again."
        );
        expect(screen.queryByText(/PRIVATE_SAFE_READ_CANARY|PRIVATE_RECONCILE_CANARY/)).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();

        const refresh = screen.getByRole("button", { name: "Refresh live keep-awake status" });
        expect(refresh).toBeEnabled();
        await userEvent.click(refresh);

        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(getKeepAwakeStatus).toHaveBeenCalledTimes(3);
        expect(screen.getByRole("alert")).toHaveTextContent(/action was not confirmed/i);
    });

    test("a pending config save removes recovery admission and never auto-reconciles", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: false } }
        });

        expect(await screen.findByRole("button", { name: "Apply saved preference" })).toBeEnabled();
        fireEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));

        expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeDisabled();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
        expect(reconcileKeepAwake).not.toHaveBeenCalled();

        write.resolve(confirmedAutoCaffeinate(true));
        await waitFor(() => expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeEnabled());
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("a toggle in the same event as an apply sends no save", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });
        const apply = await screen.findByRole("button", { name: "Apply saved preference" });

        // The second click comes before React renders the apply as busy, so the checkbox is still enabled.
        act(() => {
            fireEvent.click(apply);
            fireEvent.click(screen.getByRole("checkbox", { name: "Keep macOS Awake" }));
        });
        expect(reconcileKeepAwake).toHaveBeenCalledTimes(1);
        expect(configWriteCalls()).toEqual([]);

        action.resolve(keepAwakeStatus("running", true));
        expect(await screen.findByText("Apply request completed. Review the observed state.")).toBeInTheDocument();
        expect(configWriteCalls()).toEqual([]);
    });

    test("an apply in the same event as a save of the preference sends no apply", async () => {
        const write = deferred<Record<string, unknown>>();
        vi.mocked(apiClient.request).mockReturnValueOnce(write.promise);
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        const { store } = renderWithProviders(<AutoCaffeinateField />, {
            preloadedState: { config: { autoCaffeinate: true } }
        });
        const apply = await screen.findByRole("button", { name: "Apply saved preference" });

        // One event, no render in between: the click handler still sees the field as before the save.
        act(() => {
            store.dispatch(setConfig({ name: "autoCaffeinate", value: false }));
            apply.click();
        });
        expect(configWriteCalls()).toEqual([["POST", "/api/v1/admin/config", { autoCaffeinate: false }]]);
        expect(reconcileKeepAwake).not.toHaveBeenCalled();

        write.resolve(confirmedAutoCaffeinate(false));
        await waitFor(() => expect(screen.getByRole("checkbox", { name: "Keep macOS Awake" })).toBeEnabled());
        expect(reconcileKeepAwake).not.toHaveBeenCalled();
    });

    test("does not steal focus when the user moves elsewhere during recovery", async () => {
        const action = deferred<KeepAwakeRuntimeStatus>();
        getKeepAwakeStatus.mockResolvedValueOnce(keepAwakeStatus("failed", true));
        reconcileKeepAwake.mockReturnValueOnce(action.promise);
        renderWithProviders(
            <>
                <AutoCaffeinateField />
                <button type="button">Other control</button>
            </>
        );

        await userEvent.click(await screen.findByRole("button", { name: "Apply saved preference" }));
        const other = screen.getByRole("button", { name: "Other control" });
        other.focus();
        action.resolve(keepAwakeStatus("running", true));

        expect(await screen.findByText("Observed state: Process running")).toBeInTheDocument();
        expect(other).toHaveFocus();
    });
});
