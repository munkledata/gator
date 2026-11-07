import { SANITIZED_CONFIG_FIXTURE, type AutoStartRuntimeStatus } from "@bluebubbles/admin-contract";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, renderWithProviders, screen, userEvent, waitFor, within } from "../../../test/testUtils";

const { apiRequest, bridgeAvailable } = vi.hoisted(() => ({
    apiRequest: vi.fn(),
    bridgeAvailable: vi.fn(() => true)
}));

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable: bridgeAvailable,
    apiClient: { request: apiRequest }
}));
vi.mock("../../capabilities", () => ({
    useCapability: vi.fn(() => ({
        status: "ready",
        capability: { availability: "available" },
        available: true
    }))
}));

import { setConfig } from "../../slices/ConfigSlice";
import { AutoStartMethodField } from "./AutoStartMethodField";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

const autoStartStatus = (
    state: AutoStartRuntimeStatus["state"] = "disabled_next_login",
    configuredMethod: "unset" | "login-item" | null = "unset"
): AutoStartRuntimeStatus => {
    if (configuredMethod === null) return { configuredMethod: null, state: "not_reconciled" };
    return { configuredMethod, state } as AutoStartRuntimeStatus;
};

const confirmedConfig = (method: "unset" | "login-item") => ({
    ...SANITIZED_CONFIG_FIXTURE,
    autoStartMethod: method
});

const STATUS_PATH = "/api/v1/system/auto-start/status";
const RECONCILE_PATH = "/api/v1/admin/system/auto-start/reconcile";
const CONFIG_PATH = "/api/v1/admin/config";
const countCalls = (path: string) => apiRequest.mock.calls.filter(([, calledPath]) => calledPath === path).length;

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => {
    vi.clearAllMocks();
    bridgeAvailable.mockReturnValue(true);
    apiRequest.mockImplementation(async (method: string, path: string, body?: unknown) => {
        if (method === "GET" && path === STATUS_PATH) return autoStartStatus();
        if (method === "POST" && path === RECONCILE_PATH) return autoStartStatus();
        if (method === "POST" && path === CONFIG_PATH) {
            const requested = (body as { autoStartMethod?: unknown }).autoStartMethod;
            return confirmedConfig(requested === "login-item" ? "login-item" : "unset");
        }
        throw new Error(`unexpected request ${method} ${path}`);
    });
});

describe("AutoStartMethodField", () => {
    test("shows the saved choice, latest apply result, and truthful next-login boundary", async () => {
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });

        const select = screen.getByRole("combobox", { name: "Auto Start Method" });
        expect(select).toHaveValue("unset");
        expect(select).toHaveAccessibleDescription(
            "Choose whether Gator should create a per-user startup file for the next macOS login."
        );
        expect(screen.getByRole("option", { name: "Do Not Auto Start" })).toBeInTheDocument();
        expect(screen.getByRole("option", { name: "Start on Login" })).toBeInTheDocument();

        const status = screen.getByRole("region", { name: "Auto Start status" });
        expect(await within(status).findByText("Latest attempt preference: Do Not Auto Start")).toBeInTheDocument();
        expect(within(status).getByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
        expect(within(status).getByText(/does not start or stop Gator now/)).toBeInTheDocument();
        expect(within(status).getByRole("button", { name: "Apply saved preference" })).toBeEnabled();
        expect(apiRequest).toHaveBeenCalledWith("GET", STATUS_PATH);
    });

    test("coalesces the development StrictMode replay into one physical status read", async () => {
        const read = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockReturnValue(read.promise);

        renderWithProviders(
            <StrictMode>
                <AutoStartMethodField />
            </StrictMode>,
            { preloadedState: { config: { autoStartMethod: "unset" } } }
        );

        await waitFor(() => expect(apiRequest).toHaveBeenCalledTimes(1));
        read.resolve(autoStartStatus());
        expect(await screen.findByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
        expect(apiRequest).toHaveBeenCalledTimes(1);
    });

    test("keeps custom help while explaining desktop-only reconciliation in a browser", async () => {
        bridgeAvailable.mockReturnValue(false);
        renderWithProviders(<AutoStartMethodField helpText="custom start help" />, {
            preloadedState: { config: { autoStartMethod: "login-item" } }
        });

        expect(screen.getByRole("combobox", { name: "Auto Start Method" })).toHaveAccessibleDescription(
            "custom start help Open this dashboard in the packaged Gator desktop app to enable Start on Login."
        );
        expect(await screen.findByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Apply saved preference" })).not.toBeInTheDocument();
        expect(screen.getByText(/Open this dashboard in the Gator desktop app/)).toBeInTheDocument();
        expect(screen.getByText(/latest attempt used a different preference/i)).toBeInTheDocument();
    });

    test("waits for confirmed persistence, then refreshes the server-owned apply status", async () => {
        const write = deferred<Record<string, unknown>>();
        let statusReads = 0;
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) {
                statusReads += 1;
                return Promise.resolve(
                    statusReads === 1 ? autoStartStatus() : autoStartStatus("enabled_next_login", "login-item")
                );
            }
            if (method === "POST" && path === CONFIG_PATH) return write.promise;
            if (method === "POST" && path === RECONCILE_PATH) return Promise.resolve(autoStartStatus());
            return Promise.reject(new Error("unexpected request"));
        });
        const { store } = renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        const select = screen.getByRole("combobox", { name: "Auto Start Method" });
        await screen.findByText("Latest attempt: Startup file absent for the next login");

        await userEvent.selectOptions(select, "login-item");

        expect(apiRequest).toHaveBeenCalledWith("POST", CONFIG_PATH, {
            autoStartMethod: "login-item"
        });
        expect(select).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("Saving Auto Start preference…");
        expect(screen.getByRole("button", { name: "Apply saved preference" })).toBeDisabled();

        write.resolve(confirmedConfig("login-item"));
        await waitFor(() => expect(store.getState().configMutations.autoStartMethod?.status).toBe("confirmed"));
        expect(select).toHaveValue("login-item");
        expect(select).toBeEnabled();
        expect(await screen.findByText("Latest attempt: Startup file created for the next login")).toBeInTheDocument();
        expect(statusReads).toBe(2);
    });

    test("rolls back an unconfirmed save and never reflects private transport detail", async () => {
        const privateCanary = "PRIVATE_AUTO_START_WRITE_CANARY";
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus());
            if (method === "POST" && path === CONFIG_PATH) return Promise.reject(new Error(privateCanary));
            return Promise.reject(new Error("unexpected request"));
        });
        const { store } = renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        const select = screen.getByRole("combobox", { name: "Auto Start Method" });
        await screen.findByText("Latest attempt: Startup file absent for the next login");

        await userEvent.selectOptions(select, "login-item");

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("The Auto Start preference could not be confirmed");
        expect(alert).not.toHaveTextContent(privateCanary);
        expect(select).toHaveValue("unset");
        expect(store.getState().config.autoStartMethod).toBe("unset");
    });

    test("recovers a failed status read through the named refresh action", async () => {
        const privateCanary = "PRIVATE_AUTO_START_STATUS_CANARY";
        apiRequest
            .mockRejectedValueOnce(new Error(privateCanary))
            .mockResolvedValueOnce(autoStartStatus("enabled_next_login", "login-item"));
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "login-item" } }
        });

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Auto Start status is unavailable. Try again.");
        expect(alert).not.toHaveTextContent(privateCanary);

        await userEvent.click(screen.getByRole("button", { name: "Refresh Auto Start status" }));

        expect(await screen.findByText("Latest attempt: Startup file created for the next login")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("stops waiting for a status read after 4 seconds and ignores its late answer", async () => {
        vi.useFakeTimers();
        const read = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockReturnValue(read.promise);
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        const status = screen.getByRole("region", { name: "Auto Start status" });

        await act(async () => vi.advanceTimersByTimeAsync(3_999));
        expect(status).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(status).toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("alert")).toHaveTextContent("Auto Start status is unavailable. Try again.");
        expect(within(status).getByText("No confirmed Auto Start status is available.")).toBeInTheDocument();

        read.resolve(autoStartStatus("enabled_next_login", "login-item"));
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(within(status).queryByText(/^Latest attempt:/)).not.toBeInTheDocument();
        expect(apiRequest).toHaveBeenCalledExactlyOnceWith("GET", STATUS_PATH);
    });

    test("polls a transient reconciling result until the daemon reports a terminal state", async () => {
        let statusReads = 0;
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) {
                statusReads += 1;
                return Promise.resolve(
                    statusReads === 1
                        ? autoStartStatus("reconciling", "login-item")
                        : autoStartStatus("enabled_next_login", "login-item")
                );
            }
            return Promise.reject(new Error("unexpected request"));
        });
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "login-item" } }
        });

        expect(await screen.findByText("Latest attempt: Applying the saved preference")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Apply saved preference" })).toBeDisabled();
        expect(
            await screen.findByText(
                "Latest attempt: Startup file created for the next login",
                {},
                {
                    timeout: 2000
                }
            )
        ).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Apply saved preference" })).toBeEnabled();
        expect(statusReads).toBe(2);
    });

    test("blocks duplicate apply requests and renders only the returned result", async () => {
        const action = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus());
            if (method === "POST" && path === RECONCILE_PATH) return action.promise;
            return Promise.reject(new Error("unexpected request"));
        });
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        const button = screen.getByRole("button", { name: "Apply saved preference" });
        await screen.findByText("Latest attempt: Startup file absent for the next login");

        await userEvent.click(button);
        await userEvent.click(button);

        expect(apiRequest.mock.calls.filter(([, path]) => path === RECONCILE_PATH)).toHaveLength(1);
        expect(button).toBeDisabled();
        expect(screen.getByText("Applying the saved Auto Start preference…")).toBeInTheDocument();

        action.resolve(autoStartStatus("disabled_next_login", "unset"));
        expect(
            await screen.findByText("Apply request completed. Review the latest attempt above.")
        ).toBeInTheDocument();
        expect(button).toBeEnabled();
    });

    test("treats a rejected apply result as unconfirmed and performs a safe reread", async () => {
        const privateCanary = "PRIVATE_AUTO_START_RECONCILE_CANARY";
        let statusReads = 0;
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) {
                statusReads += 1;
                return Promise.resolve(autoStartStatus());
            }
            if (method === "POST" && path === RECONCILE_PATH) return Promise.reject(new Error(privateCanary));
            return Promise.reject(new Error("unexpected request"));
        });
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        await screen.findByText("Latest attempt: Startup file absent for the next login");

        await userEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("The Auto Start action was not confirmed");
        expect(alert).not.toHaveTextContent(privateCanary);
        await waitFor(() => expect(statusReads).toBe(2));
        expect(screen.getByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
    });

    test("ignores a pre-save status read that settles after the confirmed post-save read", async () => {
        const oldRead = deferred<AutoStartRuntimeStatus>();
        let statusReads = 0;
        apiRequest.mockImplementation((method: string, path: string, body?: unknown) => {
            if (method === "GET" && path === STATUS_PATH) {
                statusReads += 1;
                return statusReads === 1
                    ? oldRead.promise
                    : Promise.resolve(autoStartStatus("enabled_next_login", "login-item"));
            }
            if (method === "POST" && path === CONFIG_PATH) {
                const requested = (body as { autoStartMethod?: unknown }).autoStartMethod;
                return Promise.resolve(confirmedConfig(requested === "login-item" ? "login-item" : "unset"));
            }
            return Promise.reject(new Error("unexpected request"));
        });
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });

        await userEvent.selectOptions(screen.getByRole("combobox", { name: "Auto Start Method" }), "login-item");
        expect(await screen.findByText("Latest attempt: Startup file created for the next login")).toBeInTheDocument();

        oldRead.resolve(autoStartStatus("disabled_next_login", "unset"));
        await Promise.resolve();
        expect(screen.getByText("Latest attempt: Startup file created for the next login")).toBeInTheDocument();
        expect(screen.queryByText("Latest attempt: Startup file absent for the next login")).not.toBeInTheDocument();
    });

    test("keeps a running apply busy after leaving the page and coming back", async () => {
        const action = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus());
            if (method === "POST" && path === RECONCILE_PATH) return action.promise;
            return Promise.reject(new Error("unexpected request"));
        });
        const first = renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        await screen.findByText("Latest attempt: Startup file absent for the next login");
        await userEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));
        expect(countCalls(RECONCILE_PATH)).toBe(1);
        first.unmount();

        renderWithProviders(
            <StrictMode>
                <AutoStartMethodField />
            </StrictMode>,
            { store: first.store }
        );
        const apply = screen.getByRole("button", { name: "Apply saved preference" });
        expect(apply).toBeDisabled();
        expect(screen.getByRole("combobox", { name: "Auto Start Method" })).toBeDisabled();
        expect(screen.getByText("Applying the saved Auto Start preference…")).toBeInTheDocument();
        expect(screen.getByText("Waiting for the Auto Start action to finish…")).toBeInTheDocument();
        fireEvent.click(apply);
        expect(countCalls(RECONCILE_PATH)).toBe(1);

        action.resolve(autoStartStatus("disabled_next_login", "unset"));
        expect(
            await screen.findByText("Apply request completed. Review the latest attempt above.")
        ).toBeInTheDocument();
        expect(screen.getByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
        expect(apply).toBeEnabled();
        expect(countCalls(RECONCILE_PATH)).toBe(1);
        expect(countCalls(STATUS_PATH)).toBe(1);
    });

    test("shows the result of an apply that ended while the page was away, without reading again", async () => {
        const action = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus("failed", "unset"));
            if (method === "POST" && path === RECONCILE_PATH) return action.promise;
            return Promise.reject(new Error("unexpected request"));
        });
        const first = renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        await screen.findByText("Latest attempt: Latest startup-file update failed");
        await userEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));
        first.unmount();
        await act(async () => {
            action.resolve(autoStartStatus("disabled_next_login", "unset"));
        });

        renderWithProviders(<AutoStartMethodField />, { store: first.store });
        expect(
            await screen.findByText("Apply request completed. Review the latest attempt above.")
        ).toBeInTheDocument();
        expect(screen.getByText("Latest attempt: Startup file absent for the next login")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Apply saved preference" })).toBeEnabled();
        expect(countCalls(RECONCILE_PATH)).toBe(1);
        expect(countCalls(STATUS_PATH)).toBe(1);
    });

    test("a method choice in the same event as an apply sends no save", async () => {
        const action = deferred<AutoStartRuntimeStatus>();
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus());
            if (method === "POST" && path === RECONCILE_PATH) return action.promise;
            if (method === "POST" && path === CONFIG_PATH) return Promise.resolve(confirmedConfig("login-item"));
            return Promise.reject(new Error("unexpected request"));
        });
        renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        await screen.findByText("Latest attempt: Startup file absent for the next login");
        const select = screen.getByRole("combobox", { name: "Auto Start Method" });

        // The change comes before React renders the apply as busy, so the select is still enabled.
        act(() => {
            fireEvent.click(screen.getByRole("button", { name: "Apply saved preference" }));
            fireEvent.change(select, { target: { value: "login-item" } });
        });
        expect(countCalls(RECONCILE_PATH)).toBe(1);
        expect(countCalls(CONFIG_PATH)).toBe(0);

        action.resolve(autoStartStatus());
        expect(
            await screen.findByText("Apply request completed. Review the latest attempt above.")
        ).toBeInTheDocument();
        expect(select).toHaveValue("unset");
        expect(countCalls(CONFIG_PATH)).toBe(0);
    });

    test("an apply in the same event as a save of the method sends no apply", async () => {
        const write = deferred<Record<string, unknown>>();
        apiRequest.mockImplementation((method: string, path: string) => {
            if (method === "GET" && path === STATUS_PATH) return Promise.resolve(autoStartStatus());
            if (method === "POST" && path === CONFIG_PATH) return write.promise;
            if (method === "POST" && path === RECONCILE_PATH) return Promise.resolve(autoStartStatus());
            return Promise.reject(new Error("unexpected request"));
        });
        const { store } = renderWithProviders(<AutoStartMethodField />, {
            preloadedState: { config: { autoStartMethod: "unset" } }
        });
        await screen.findByText("Latest attempt: Startup file absent for the next login");
        const apply = screen.getByRole("button", { name: "Apply saved preference" });

        // One event, no render in between: the click handler still sees the field as before the save.
        act(() => {
            store.dispatch(setConfig({ name: "autoStartMethod", value: "login-item" }));
            apply.click();
        });
        expect(countCalls(CONFIG_PATH)).toBe(1);
        expect(countCalls(RECONCILE_PATH)).toBe(0);

        write.resolve(confirmedConfig("login-item"));
        await waitFor(() => expect(screen.getByRole("combobox", { name: "Auto Start Method" })).toBeEnabled());
        expect(countCalls(RECONCILE_PATH)).toBe(0);
    });
});
