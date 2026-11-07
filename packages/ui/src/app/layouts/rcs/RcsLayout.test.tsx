import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { RCS_STATUS_RUNNING_FIXTURE, SANITIZED_CONFIG_FIXTURE } from "@bluebubbles/admin-contract";
import { act, fireEvent, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

// testUtils' store imports slices that pull in lib/apiClient; stub it so nothing hits a socket.
vi.mock("lib/apiClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/apiClient")>();
    return {
        ...actual,
        invoke: vi.fn(),
        onEvent: vi.fn(),
        offEvent: vi.fn(),
        apiClient: { request }
    };
});

// Toasts render via @mantine/notifications; stub so we can assert without a provider.
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

// The bridge/pairing API seams — the layout's whole behaviour is driven off these.
const { getRcsStatus, getRcsPairStatus, startRcsPairing, unpairRcs, reauthRcsCookies } = vi.hoisted(() => ({
    getRcsStatus: vi.fn(),
    getRcsPairStatus: vi.fn(),
    startRcsPairing: vi.fn(),
    unpairRcs: vi.fn(),
    reauthRcsCookies: vi.fn()
}));
vi.mock("../../actions/RcsActions", () => ({
    getRcsStatus,
    getRcsPairStatus,
    startRcsPairing,
    unpairRcs,
    reauthRcsCookies
}));

import { RcsLayout } from "./RcsLayout";
import { ApiError, apiClient } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { initialBootstrapState } from "../../bootstrap";

// One daemon boot ("generation"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";

// Like a running dashboard: it shows revision 1 of generation A.
const versionedBootstrap = () => ({
    ...initialBootstrapState,
    configAuthority: { generation: GEN_A, revision: 1 }
});

// What GET /api/v1/config/snapshot returns for a given saved revision and RCS preference.
const rcsSnapshot = (revision: number, rcsEnabled: boolean) => ({
    authority: { generation: GEN_A, revision },
    config: { ...SANITIZED_CONFIG_FIXTURE, rcsEnabled }
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});
beforeEach(() => {
    // Reset, not just clear: clearAllMocks keeps values a test queued with mockReturnValueOnce (and
    // the like) but never used, so one failing test could hand them to later tests and make those
    // hang. resetAllMocks drops them along with every implementation, so the defaults follow here.
    vi.resetAllMocks();
    // No RCS status arrives unless the test says so: a poll after a test's own values are used up
    // waits instead of crashing on an undefined status.
    getRcsStatus.mockReturnValue(new Promise(() => {}));
    request.mockImplementation(async (_method: string, _path: string, payload: unknown) => {
        const patch = payload as Record<string, unknown>;
        return {
            ...SANITIZED_CONFIG_FIXTURE,
            ...(Object.hasOwn(patch, "rcsEnabled") ? { rcsEnabled: patch.rcsEnabled } : {})
        };
    });
    getRcsPairStatus.mockResolvedValue({ state: "idle" });
    unpairRcs.mockResolvedValue({
        unpaired: true,
        quiesced: true,
        resumed: true,
        localDataCleared: true,
        databaseCleared: true,
        mediaCleared: true
    });
});

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

/**
 * Render RcsLayout without starting its real 3-second status poll and return the poll callback,
 * so a test can run a poll by hand. Tests that count status calls exactly use this: on a busy
 * machine a test can take longer than 3 seconds, and the real poll would add calls.
 */
function renderWithoutStatusPoll(): () => void {
    const intervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(123 as unknown as NodeJS.Timeout);
    renderWithProviders(<RcsLayout />);
    const pollCallback = intervalSpy.mock.calls.filter(([, delay]) => delay === 3000).at(-1)?.[0];
    intervalSpy.mockRestore();
    return pollCallback as () => void;
}

describe("RcsLayout", () => {
    test("shows a loading state until the first status arrives", () => {
        getRcsStatus.mockReturnValue(new Promise(() => {})); // never resolves
        renderWithProviders(<RcsLayout />);

        expect(screen.getByText(/Loading RCS bridge status/i)).toBeInTheDocument();
        expect(screen.getByRole("status", { name: "Loading RCS bridge status" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "true");
    });

    test("RCS status retry preserves focus and foreground ownership across polling, failure, and recovery", async () => {
        const strictModeInitial = deferred<{
            available: boolean;
            enabled: boolean;
            running: boolean;
            paired: boolean;
            connected: boolean;
            state: string;
        }>();
        const staleBackground = deferred<{
            available: boolean;
            enabled: boolean;
            running: boolean;
            paired: boolean;
            connected: boolean;
            state: string;
        }>();
        const failedRetry = deferred<{
            available: boolean;
            enabled: boolean;
            running: boolean;
            paired: boolean;
            connected: boolean;
            state: string;
        }>();
        const successfulRetry = deferred<{
            available: boolean;
            enabled: boolean;
            running: boolean;
            paired: boolean;
            connected: boolean;
            state: string;
        }>();
        const pendingPairStatus = deferred<{ state: string }>();
        const disabledStatus = {
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        };
        const unpairedStatus = {
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        };
        const privateCanary = "PRIVATE_RCS_STATUS_RETRY_CANARY /Users/alice/status.log";
        getRcsStatus
            .mockReturnValueOnce(strictModeInitial.promise)
            .mockRejectedValueOnce(new Error(privateCanary))
            .mockReturnValueOnce(staleBackground.promise)
            .mockReturnValueOnce(failedRetry.promise)
            .mockReturnValueOnce(successfulRetry.promise)
            .mockResolvedValueOnce(disabledStatus);
        getRcsPairStatus.mockReturnValueOnce(pendingPairStatus.promise);
        const intervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(123 as unknown as NodeJS.Timeout);
        renderWithProviders(
            <>
                <button type="button" autoFocus>
                    Outside focus target
                </button>
                <RcsLayout />
            </>,
            { reactStrictMode: true }
        );

        const pollCallback = intervalSpy.mock.calls.filter(([, delay]) => delay === 3000).at(-1)?.[0];
        intervalSpy.mockRestore();

        const outside = screen.getByRole("button", { name: "Outside focus target" });
        const region = screen.getByRole("region", { name: "RCS bridge status" });
        expect(await screen.findByRole("alert", { name: "RCS status unavailable" })).toHaveTextContent(
            /could not be loaded/i
        );
        expect(outside).toHaveFocus();
        expect(document.body).not.toHaveTextContent(privateCanary);

        expect(pollCallback).toBeTypeOf("function");
        act(() => (pollCallback as () => void)());
        await waitFor(() => expect(getRcsStatus).toHaveBeenCalledTimes(3));

        const retryButton = screen.getByRole("button", { name: "Retry status check" });
        retryButton.focus();
        act(() => {
            retryButton.click();
            retryButton.click();
        });

        expect(getRcsStatus).toHaveBeenCalledTimes(4);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("button", { name: "Retry status check" })).not.toBeInTheDocument();
        act(() => (pollCallback as () => void)());
        expect(getRcsStatus).toHaveBeenCalledTimes(4);

        await act(async () => {
            strictModeInitial.resolve(disabledStatus);
            staleBackground.resolve(disabledStatus);
            await Promise.all([strictModeInitial.promise, staleBackground.promise]);
        });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("button", { name: "Enable RCS bridge" })).not.toBeInTheDocument();
        act(() => (pollCallback as () => void)());
        expect(getRcsStatus).toHaveBeenCalledTimes(4);

        await act(async () => {
            failedRetry.reject(new Error(privateCanary));
            await failedRetry.promise.catch(() => undefined);
        });
        expect(screen.getByRole("alert", { name: "RCS status unavailable" })).toHaveTextContent(/could not be loaded/i);
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "false");

        await userEvent.click(screen.getByRole("button", { name: "Retry status check" }));
        expect(getRcsStatus).toHaveBeenCalledTimes(5);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        act(() => (pollCallback as () => void)());
        expect(getRcsStatus).toHaveBeenCalledTimes(5);

        outside.focus();
        await act(async () => {
            successfulRetry.resolve(unpairedStatus);
            await successfulRetry.promise;
        });
        expect(await screen.findByRole("button", { name: "Start pairing" })).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(outside).toHaveFocus();

        act(() => (pollCallback as () => void)());
        await waitFor(() => expect(getRcsStatus).toHaveBeenCalledTimes(6));
        expect(await screen.findByRole("button", { name: "Enable RCS bridge" })).toBeInTheDocument();
    });

    test("when disabled, offers to enable the bridge without reacting to a stale terminal write", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        });
        renderWithProviders(<RcsLayout />, {
            preloadedState: {
                configMutations: { rcsEnabled: { status: "confirmed", error: null } }
            }
        });

        const enableBtn = await screen.findByRole("button", { name: "Enable RCS bridge" });
        expect(enableBtn).toHaveAttribute("type", "button");
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "false");
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(
            screen.queryByText("The RCS preference was not saved. Review the current status and try again.")
        ).not.toBeInTheDocument();
    });

    test("waits for an exact enable confirmation and blocks same-turn duplicates", async () => {
        const write = deferred<unknown>();
        request.mockReturnValueOnce(write.promise);
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        });
        renderWithProviders(<RcsLayout />);

        const region = screen.getByRole("region", { name: "RCS bridge status" });
        const enable = await screen.findByRole("button", { name: "Enable RCS bridge" });
        act(() => {
            enable.click();
            enable.click();
        });

        await waitFor(() =>
            expect(apiClient.request).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", {
                rcsEnabled: true
            })
        );
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(enable).toBeDisabled();
        expect(region).toHaveTextContent("The RCS bridge is off");
        expect(showSuccessToast).not.toHaveBeenCalled();

        await act(async () => {
            write.resolve({ ...SANITIZED_CONFIG_FIXTURE, rcsEnabled: true });
            await write.promise;
        });

        expect(await screen.findByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "RCS preference saved. Runtime status will update when the bridge reports its state."
        });
    });

    test("waits for disable confirmation before showing the bridge as off", async () => {
        const write = deferred<unknown>();
        request.mockReturnValueOnce(write.promise);
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        renderWithProviders(<RcsLayout />);

        const region = screen.getByRole("region", { name: "RCS bridge status" });
        const disable = await screen.findByRole("button", { name: "Disable RCS bridge" });
        await userEvent.click(disable);

        expect(apiClient.request).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", {
            rcsEnabled: false
        });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(disable).toBeDisabled();
        expect(screen.getByPlaceholderText(/curl 'https:\/\/messages.google.com/)).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await act(async () => {
            write.resolve({ ...SANITIZED_CONFIG_FIXTURE, rcsEnabled: false });
            await write.promise;
        });

        expect(await screen.findByRole("button", { name: "Enable RCS bridge" })).toBeInTheDocument();
        expect(region).toHaveTextContent("The RCS bridge is off");
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "RCS preference saved. Runtime status will update when the bridge reports its state."
        });
    });

    test("RCS preference save preserves focus through progress, failure, and recovery", async () => {
        const rawFailure = "RCS_CONFIG_CANARY /Users/alice/config.db token=private";
        const failedWrite = deferred<unknown>();
        const successfulWrite = deferred<unknown>();
        let writeCount = 0;
        // The daemon's saved config stays at revision 1 until the second save succeeds.
        let savedSnapshot = rcsSnapshot(1, false);
        request.mockImplementation(async (method: string) => {
            if (method === "GET") {
                return savedSnapshot;
            }
            if (method === "POST") {
                const write = writeCount === 0 ? failedWrite.promise : successfulWrite.promise;
                writeCount += 1;
                const answer = await write;
                savedSnapshot = rcsSnapshot(2, true);
                return answer;
            }
            throw new Error(`Unexpected method: ${method}`);
        });
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        });
        const { store } = renderWithProviders(
            <>
                <button type="button">Outside focus target</button>
                <RcsLayout />
            </>,
            {
                preloadedState: {
                    bootstrap: versionedBootstrap(),
                    config: { rcsEnabled: false }
                }
            }
        );

        const region = screen.getByRole("region", { name: "RCS bridge status" });
        const enable = await screen.findByRole("button", { name: "Enable RCS bridge" });
        await userEvent.click(enable);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(enable).toBeDisabled();

        await act(async () => {
            failedWrite.reject(rawFailure);
            await failedWrite.promise.catch(() => undefined);
        });

        const alert = await screen.findByText(
            "The RCS preference was not saved. Review the current status and try again."
        );
        expect(alert).toHaveAttribute("role", "alert");
        expect(alert).toHaveTextContent("The RCS preference was not saved. Review the current status and try again.");
        expect(alert).toHaveFocus();
        expect(region).toHaveAttribute("aria-describedby", alert.id);
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(region).toHaveTextContent("The RCS bridge is off");
        expect(store.getState().config.rcsEnabled).toBe(false);
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showSuccessToast).not.toHaveBeenCalled();

        const retry = screen.getByRole("button", { name: "Enable RCS bridge" });
        await userEvent.click(retry);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(retry).toBeDisabled();
        expect(
            screen.queryByText("The RCS preference was not saved. Review the current status and try again.")
        ).not.toBeInTheDocument();
        expect(region).not.toHaveAttribute("aria-describedby");

        const outside = screen.getByRole("button", { name: "Outside focus target" });
        outside.focus();
        await act(async () => {
            successfulWrite.resolve({ ...SANITIZED_CONFIG_FIXTURE, rcsEnabled: true });
            await successfulWrite.promise;
        });

        expect(await screen.findByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();
        expect(outside).toHaveFocus();
        expect(request.mock.calls.filter(([method]) => method === "POST")).toHaveLength(2);
        // One reread after the failed save (revision 1 is unchanged, so the rollback shows the last
        // confirmed "off") and one after the confirmed save (it finds revision 2).
        expect(request.mock.calls.filter(([method]) => method === "GET").map(([, path]) => path)).toEqual([
            "/api/v1/config/snapshot",
            "/api/v1/config/snapshot"
        ]);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("shows the saved value when the config read back after an enable still has RCS off", async () => {
        // The first read back still has RCS off (another change won); after the retry it is on.
        const readBack = [rcsSnapshot(2, false), rcsSnapshot(3, true)];
        request.mockImplementation(async (method: string) =>
            method === "GET" ? readBack.shift() : { ...SANITIZED_CONFIG_FIXTURE, rcsEnabled: true }
        );
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        });
        const { store } = renderWithProviders(<RcsLayout />, {
            preloadedState: { config: { rcsEnabled: false } }
        });

        await userEvent.click(await screen.findByRole("button", { name: "Enable RCS bridge" }));

        const alert = await screen.findByText(
            "The RCS preference was not saved. Review the current status and try again."
        );
        const region = screen.getByRole("region", { name: "RCS bridge status" });
        expect(
            screen.getAllByText("The RCS preference was not saved. Review the current status and try again.")
        ).toHaveLength(1);
        expect(alert).toHaveAttribute("role", "alert");
        expect(alert).toHaveFocus();
        expect(region).toHaveAttribute("aria-describedby", alert.id);
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(region).toHaveTextContent("The RCS bridge is off");
        expect(store.getState().config.rcsEnabled).toBe(false);
        expect(document.body).not.toHaveTextContent('{"rcsEnabled":false}');
        expect(showSuccessToast).not.toHaveBeenCalled();

        const retry = screen.getByRole("button", { name: "Enable RCS bridge" });
        expect(retry).toBeEnabled();
        await userEvent.click(retry);

        expect(await screen.findByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(2);
        expect(store.getState().config.rcsEnabled).toBe(true);
        expect(
            screen.queryByText("The RCS preference was not saved. Review the current status and try again.")
        ).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("keeps the bridge button disabled after a remount while the preference saves", async () => {
        const write = deferred<unknown>();
        request.mockImplementation(async (method: string) =>
            method === "POST" ? write.promise : Promise.reject(new Error("no snapshot in this test"))
        );
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: false,
            running: false,
            paired: false,
            connected: false,
            state: "disabled"
        });
        const first = renderWithProviders(<RcsLayout />, { preloadedState: { config: { rcsEnabled: false } } });
        await userEvent.click(await screen.findByRole("button", { name: "Enable RCS bridge" }));
        first.unmount();

        renderWithProviders(<RcsLayout />, { store: first.store });
        expect(await screen.findByRole("button", { name: "Enable RCS bridge" })).toBeDisabled();

        write.resolve({ ...SANITIZED_CONFIG_FIXTURE, rcsEnabled: true });
        await waitFor(() =>
            expect(first.store.getState().configMutations.rcsEnabled?.status).toBe("confirmed")
        );
        expect(vi.mocked(apiClient.request).mock.calls.filter(([method]) => method === "POST")).toHaveLength(1);
    });

    test("ignores a status response that began before a confirmed enable", async () => {
        const staleStatus = deferred<{
            available: boolean;
            enabled: boolean;
            running: boolean;
            paired: boolean;
            connected: boolean;
            state: string;
        }>();
        getRcsStatus
            .mockResolvedValueOnce({
                available: true,
                enabled: false,
                running: false,
                paired: false,
                connected: false,
                state: "disabled"
            })
            .mockReturnValueOnce(staleStatus.promise);
        const pollCallback = renderWithoutStatusPoll();

        const enable = await screen.findByRole("button", { name: "Enable RCS bridge" });
        expect(pollCallback).toBeTypeOf("function");
        act(() => (pollCallback as () => void)());
        await waitFor(() => expect(getRcsStatus).toHaveBeenCalledTimes(2));

        await userEvent.click(enable);
        expect(await screen.findByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();

        await act(async () => {
            staleStatus.resolve({
                available: true,
                enabled: false,
                running: false,
                paired: false,
                connected: false,
                state: "disabled"
            });
            await staleStatus.promise;
        });

        expect(screen.getByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Enable RCS bridge" })).not.toBeInTheDocument();
    });

    test("when the sidecar is unavailable, explains the unsupported build without setup controls", async () => {
        // Keep enabled=true to cover an upgraded install with a stale saved preference: the
        // capability branch must win over the otherwise-infinite "starting" state.
        getRcsStatus.mockResolvedValue({
            available: false,
            enabled: true,
            running: false,
            paired: false,
            connected: false,
            state: "unavailable"
        });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByRole("alert", { name: "RCS is unavailable on this build" })).toHaveTextContent(
            /does not include a compatible RCS sidecar/i
        );
        expect(screen.queryByRole("button", { name: "Enable RCS bridge" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /pairing/i })).not.toBeInTheDocument();
        expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
        expect(getRcsPairStatus).not.toHaveBeenCalled();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "false");
    });

    test("an unavailable poll clears a stale in-flight pairing state", async () => {
        const intervalSpy = vi.spyOn(globalThis, "setInterval");
        getRcsStatus
            .mockResolvedValueOnce({
                available: true,
                enabled: true,
                running: true,
                paired: false,
                connected: false,
                state: "pairing"
            })
            .mockResolvedValueOnce({
                available: false,
                enabled: true,
                running: false,
                paired: false,
                connected: false,
                state: "unavailable"
            });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_emoji", emoji: "🎉" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText("🎉")).toBeInTheDocument();
        const pollCallback = intervalSpy.mock.calls.find(([, delay]) => delay === 3000)?.[0];
        expect(pollCallback).toBeTypeOf("function");
        (pollCallback as () => void)();

        expect(await screen.findByRole("alert", { name: "RCS is unavailable on this build" })).toBeInTheDocument();
        expect(screen.queryByText("🎉")).not.toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "false");
    });

    test("keeps Unpair pending and moves focus to the status region after confirmed state changes", async () => {
        const unpair = deferred<{
            unpaired: boolean;
            quiesced: boolean;
            resumed: boolean;
            localDataCleared: boolean;
            databaseCleared: boolean;
            mediaCleared: boolean;
        }>();
        unpairRcs.mockReturnValueOnce(unpair.promise);
        getRcsStatus
            .mockResolvedValueOnce({
                available: true,
                enabled: true,
                running: true,
                paired: true,
                connected: true,
                state: "connected",
                phoneID: "phone-abc"
            })
            .mockResolvedValueOnce({
                available: true,
                enabled: true,
                running: true,
                paired: false,
                connected: false,
                state: "unpaired"
            });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByRole("table", { name: "RCS health" })).toBeInTheDocument();
        expect(screen.getByText("Connected")).toBeInTheDocument();
        expect(screen.getByText("phone-abc")).toBeInTheDocument();
        expect(screen.getByRole("status", { name: "RCS bridge is paired and connected" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "false");

        const unpairButton = screen.getByRole("button", { name: "Unpair" });
        expect(unpairButton).toHaveAttribute("type", "button");
        expect(unpairButton.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(unpairButton.querySelector("svg")).toHaveAttribute("focusable", "false");
        expect(screen.getByText(/attachment keys, reactions, sync history, and decrypted media/i)).toBeInTheDocument();
        await userEvent.click(unpairButton);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(dialog).toHaveTextContent(/clears locally cached RCS conversations, messages, attachment keys/i);
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        const region = screen.getByRole("region", { name: "RCS bridge status" });

        act(() => {
            accept.click();
            accept.click();
        });

        expect(unpairRcs).toHaveBeenCalledTimes(1);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(region).toHaveTextContent("phone-abc");
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(unpairRcs).toHaveBeenCalledTimes(1);

        unpair.resolve({
            unpaired: true,
            quiesced: true,
            resumed: true,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        });

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(region).toHaveFocus());
        expect(screen.queryByRole("button", { name: "Unpair" })).not.toBeInTheDocument();
        expect(await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Unpaired from Google Messages and cleared the local RCS cache."
        });
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    // The health view reads its times against the moment the status arrived.
    const healthRow = (label: string): HTMLElement =>
        screen.getByRole("rowheader", { name: label }).closest("tr") as HTMLElement;

    test("the paired view shows one health table instead of separate badges and lines", async () => {
        // Two minutes after the fixture's last phone response (2026-08-05T12:34:56Z).
        vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-05T12:36:56Z"));
        getRcsStatus.mockResolvedValue(RCS_STATUS_RUNNING_FIXTURE);
        renderWithoutStatusPoll();

        const table = await screen.findByRole("table", { name: "RCS health" });
        expect(screen.getByRole("status", { name: "RCS bridge is paired and connected" })).toHaveTextContent("Connected");
        expect(healthRow("Connection")).toHaveTextContent("Connected");
        expect(healthRow("Phone")).toHaveTextContent("Responding; last heard from 2 minutes ago");
        // The fixture's message arrived at 12:33:10Z, and its refresh and cookie check ran at 12:31:02Z.
        expect(healthRow("Last message received")).toHaveTextContent("3 minutes ago");
        expect(healthRow("Firefox cookie age")).toHaveTextContent("4 minutes (checked 5 minutes ago)");
        expect(healthRow("Automatic cookie refresh")).toHaveTextContent("Fresh cookies applied, 5 minutes ago");
        expect(healthRow("Browser session")).toHaveTextContent("Active");
        expect(healthRow("Phone ID")).toHaveTextContent("pixel-9");
        expect(table.querySelectorAll("tr")).toHaveLength(7);

        // The old separate strings are gone, and no raw number reaches the page.
        expect(screen.queryByText("Paired")).not.toBeInTheDocument();
        expect(screen.queryByText(/Phone responding:|Browser session active:/)).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(/1785933|240000/);
        expect(screen.getByRole("button", { name: "Unpair" })).toBeInTheDocument();
    });

    test("the health view says when nothing has happened yet and flags a stale cookie or failed refresh", async () => {
        const now = Date.parse("2026-08-05T12:36:56Z");
        vi.spyOn(Date, "now").mockReturnValue(now);
        getRcsStatus
            .mockResolvedValueOnce({
                ...RCS_STATUS_RUNNING_FIXTURE,
                connected: false,
                lastPhoneResponse: "",
                browserActive: false,
                lastMessageReceivedAt: null,
                lastScheduledRefresh: null,
                firefoxCookie: null
            })
            .mockResolvedValueOnce({
                ...RCS_STATUS_RUNNING_FIXTURE,
                phoneResponding: false,
                lastScheduledRefresh: { result: "missing-cookies", at: now - 30_000 },
                firefoxCookie: { checkedAt: now - 30_000, ageMs: 50 * 60_000, stale: true }
            })
            .mockResolvedValueOnce({
                ...RCS_STATUS_RUNNING_FIXTURE,
                firefoxCookie: { checkedAt: now - 2 * 3_600_000, ageMs: null, stale: false }
            });
        const poll = renderWithoutStatusPoll();

        expect(await screen.findByRole("status", { name: "RCS bridge is paired and disconnected" })).toBeInTheDocument();
        expect(healthRow("Connection")).toHaveTextContent("DisconnectedThe phone may be offline or the cookies expired.");
        expect(healthRow("Phone")).toHaveTextContent("Not heard from since the bridge connected");
        expect(healthRow("Last message received")).toHaveTextContent("None since the server started");
        expect(healthRow("Firefox cookie age")).toHaveTextContent("Not checked yet");
        expect(healthRow("Automatic cookie refresh")).toHaveTextContent("Not run yet");
        expect(healthRow("Browser session")).toHaveTextContent("Not active");
        // The re-authenticate panel and its actions stay as they were.
        expect(screen.getByText(/Session expired — re-authenticate/)).toBeInTheDocument();

        act(() => poll());
        await waitFor(() => expect(healthRow("Phone")).toHaveTextContent("Not responding; last heard from 2 minutes ago"));
        expect(healthRow("Firefox cookie age")).toHaveTextContent(
            "50 minutes (checked just now) Stale: Firefox's Google tab may be stuck."
        );
        expect(healthRow("Automatic cookie refresh")).toHaveTextContent(
            "Failed: Firefox is not fully signed in to Google, just now"
        );

        act(() => poll());
        await waitFor(() =>
            expect(healthRow("Firefox cookie age")).toHaveTextContent("Cookie not found in Firefox (checked 2 hours ago)")
        );
        expect(healthRow("Firefox cookie age")).not.toHaveTextContent("Stale");
    });

    test("traps focus and returns it to Unpair after keyboard cancellation", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "connected",
            phoneID: "phone-abc"
        });
        renderWithProviders(<RcsLayout />);

        const opener = await screen.findByRole("button", { name: "Unpair" });
        opener.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const decline = screen.getByRole("button", { name: "No" });
        const accept = screen.getByRole("button", { name: "Yes" });
        await waitFor(() => expect(decline).toHaveFocus());
        await userEvent.tab();
        expect(accept).toHaveFocus();
        await userEvent.tab();
        expect(decline).toHaveFocus();
        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(unpairRcs).not.toHaveBeenCalled();
    });

    test("RCS pairing submission preserves focus and single-flight ownership through failure and recovery", async () => {
        const intervalSpy = vi.spyOn(globalThis, "setInterval");
        const failedPairing = deferred<{ state: string }>();
        const successfulPairing = deferred<{ state: string }>();
        const privateCanary = "SID=COOKIE_CANARY_7f42 /Users/example/Library/Cookies";
        const capturedCookies = "curl 'https://messages.google.com/' -H 'cookie: SID=x'";
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        startRcsPairing.mockReturnValueOnce(failedPairing.promise).mockReturnValueOnce(successfulPairing.promise);
        renderWithProviders(
            <>
                <button type="button">Later focus target</button>
                <RcsLayout />
            </>
        );

        const textarea = await screen.findByLabelText("Paste the copied cURL command or raw cookie header");
        const pollCallback = intervalSpy.mock.calls.find(([, delay]) => delay === 3000)?.[0];
        expect(pollCallback).toBeTypeOf("function");
        const devtoolsInstruction = screen
            .getAllByRole("listitem")
            .find(item => item.textContent?.includes("Shift+F10"));
        expect(devtoolsInstruction).toHaveTextContent(
            "select any request to messages.google.com, open its context menu with Shift+F10 (or right-click), " +
                "then choose Copy → Copy as cURL."
        );
        expect(devtoolsInstruction).not.toHaveTextContent("then right-click any request");
        const pairingInstruction = screen
            .getAllByRole("listitem")
            .find(item => item.textContent?.includes("Paste it below"));
        expect(pairingInstruction).toHaveTextContent("Paste it below and select Start pairing.");
        expect(pairingInstruction).not.toHaveTextContent("click Start pairing");
        await userEvent.type(textarea, capturedCookies);
        const region = screen.getByRole("region", { name: "RCS bridge status" });
        const startButton = screen.getByRole("button", { name: "Start pairing" });
        const disableButton = screen.getByRole("button", { name: "Disable RCS bridge" });
        expect(startButton).toHaveAttribute("type", "button");
        expect(disableButton).toHaveAttribute("type", "button");
        startButton.focus();
        act(() => {
            startButton.click();
            startButton.click();
            disableButton.click();
        });

        expect(startRcsPairing).toHaveBeenCalledExactlyOnceWith(capturedCookies);
        expect(apiClient.request).not.toHaveBeenCalled();
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(textarea).toBeDisabled();
        expect(startButton).toBeDisabled();
        expect(disableButton).toBeDisabled();

        await act(async () => {
            failedPairing.reject(new Error(privateCanary));
            await failedPairing.promise.catch(() => undefined);
        });

        expect(showErrorToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Could not start pairing. Check the cookie capture and try again."
        });
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(privateCanary);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(textarea).toHaveValue(capturedCookies);
        expect(textarea).toBeEnabled();
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(startButton).toBeEnabled();
        expect(disableButton).toBeEnabled();

        await userEvent.click(startButton);

        expect(startRcsPairing).toHaveBeenCalledTimes(2);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");

        const laterFocusTarget = screen.getByRole("button", { name: "Later focus target" });
        laterFocusTarget.focus();
        await act(async () => {
            successfulPairing.resolve({ state: "pairing" });
            await successfulPairing.promise;
        });

        expect(screen.getByRole("status", { name: "RCS pairing in progress" })).toBeInTheDocument();
        expect(screen.queryByPlaceholderText(/curl 'https:\/\/messages.google.com/)).not.toBeInTheDocument();
        expect(laterFocusTarget).toHaveFocus();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Pairing started — watch for the confirmation emoji."
        });

        act(() => (pollCallback as () => void)());
        const clearedTextarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        expect(clearedTextarea).toHaveValue("");
        expect(laterFocusTarget).toHaveFocus();
    });

    test("the cookie warning describes how the sign-in cookies are really stored", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        renderWithProviders(<RcsLayout />);

        await screen.findByLabelText("Paste the copied cURL command or raw cookie header");
        // The RCS bridge saves the cookies in rcs-session.json, an owner-only file that is NOT
        // encrypted. The warning must say so, and must not promise "never stored in plaintext".
        const warning = screen.getAllByRole("alert").find(alert => alert.textContent?.includes("Google"));
        expect(warning).toHaveTextContent("not encrypted");
        expect(warning).toHaveTextContent("rcs-session.json");
        expect(warning).toHaveTextContent("FileVault");
        expect(warning).not.toHaveTextContent(/stored in plaintext|never logged or stored|localhost/i);
    });

    test("start-pairing preserves daemon-vetted ApiError guidance", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_cookies" });
        startRcsPairing.mockRejectedValue(new ApiError("The captured cookies were rejected.", 400, "invalid_cookies"));
        renderWithProviders(<RcsLayout />);

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        await userEvent.click(screen.getByRole("button", { name: "Start pairing" }));

        expect(showErrorToast).toHaveBeenCalledWith({
            id: "rcs",
            description: "The captured cookies were rejected."
        });
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("when the pair state is 'failed', shows the failure alert and a Retry pairing form", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unpaired"
        });
        getRcsPairStatus.mockResolvedValue({ state: "failed", error: "cookies rejected by Google" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText("cookies rejected by Google")).toBeInTheDocument();
        expect(
            await screen.findByLabelText("Paste the copied cURL command or raw cookie header")
        ).toBeInTheDocument();
        expect(await screen.findByRole("button", { name: "Retry pairing" })).toHaveAttribute("type", "button");
    });

    test("when paired but disconnected, re-authenticates with fresh cookies", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: false,
            state: "disconnected",
            phoneID: "phone-abc"
        });
        reauthRcsCookies.mockResolvedValue({ reauthed: true, ok: true, connected: false });
        renderWithoutStatusPoll();

        expect(await screen.findByText(/Session expired — re-authenticate/i)).toBeInTheDocument();

        const textarea = await screen.findByLabelText("Paste the copied cURL command or raw cookie header");
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=fresh'");
        const reauthButton = screen.getByRole("button", { name: "Re-authenticate" });
        expect(reauthButton).toHaveAttribute("type", "button");
        await userEvent.click(reauthButton);

        expect(reauthRcsCookies).toHaveBeenCalledWith("curl 'https://messages.google.com/' -H 'cookie: SID=fresh'");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Fresh cookies applied — reconnecting…"
        });
        expect(textarea).toHaveValue("");
        await waitFor(() => {
            expect(getRcsStatus).toHaveBeenCalledTimes(2);
            expect(getRcsPairStatus).toHaveBeenCalledTimes(2);
        });
    });

    test("when fresh cookies are only staged, reports saved retry state without claiming reconnect", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: false,
            state: "disconnected",
            phoneID: "phone-abc"
        });
        reauthRcsCookies.mockResolvedValue({
            reauthed: false,
            connected: false,
            staged: true,
            message: "The RCS sidecar is restarting; cookies were staged for retry."
        });
        renderWithoutStatusPoll();

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=staged'");
        await userEvent.click(screen.getByRole("button", { name: "Re-authenticate" }));

        expect(reauthRcsCookies).toHaveBeenCalledWith("curl 'https://messages.google.com/' -H 'cookie: SID=staged'");
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Fresh cookies saved — staged for the next reconnect attempt."
        });
        expect(JSON.stringify(vi.mocked(showSuccessToast).mock.calls)).not.toMatch(/applied|reconnecting/i);
        expect(textarea).toHaveValue("");
        await waitFor(() => {
            expect(getRcsStatus).toHaveBeenCalledTimes(2);
            expect(getRcsPairStatus).toHaveBeenCalledTimes(2);
        });
    });

    test.each([
        ["explicitly not staged", { reauthed: false, connected: false, staged: false }],
        ["missing its staged confirmation", { reauthed: false, connected: false }]
    ])("when a failed re-auth is %s, treats the result as unconfirmed", async (_label, result) => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: false,
            state: "disconnected",
            phoneID: "phone-abc"
        });
        reauthRcsCookies.mockResolvedValue(result);
        renderWithoutStatusPoll();

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        const capturedCookies = "curl 'https://messages.google.com/' -H 'cookie: SID=unconfirmed'";
        await userEvent.type(textarea, capturedCookies);
        await userEvent.click(screen.getByRole("button", { name: "Re-authenticate" }));

        expect(showErrorToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Could not re-authenticate Google Messages. Capture fresh cookies and try again."
        });
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(textarea).toHaveValue(capturedCookies);
        expect(getRcsStatus).toHaveBeenCalledTimes(1);
        expect(getRcsPairStatus).toHaveBeenCalledTimes(1);
    });

    test("when re-authentication rejects with arbitrary prose, shows fixed guidance", async () => {
        const privateCanary = "__Secure-1PSID=REAUTH_COOKIE_CANARY_d911";
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: false,
            state: "disconnected",
            phoneID: "phone-abc"
        });
        reauthRcsCookies.mockRejectedValue(privateCanary);
        renderWithoutStatusPoll();

        const textarea = await screen.findByPlaceholderText(/curl 'https:\/\/messages.google.com/);
        await userEvent.type(textarea, "curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        await userEvent.click(screen.getByRole("button", { name: "Re-authenticate" }));

        expect(showErrorToast).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Could not re-authenticate Google Messages. Capture fresh cookies and try again."
            })
        );
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(privateCanary);
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(textarea).toHaveValue("curl 'https://messages.google.com/' -H 'cookie: SID=x'");
        expect(getRcsStatus).toHaveBeenCalledTimes(1);
        expect(getRcsPairStatus).toHaveBeenCalledTimes(1);
    });

    test("when enabled but the sidecar is not yet running, shows the starting spinner", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: false,
            paired: false,
            connected: false,
            state: "starting"
        });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText(/Starting the RCS sidecar/i)).toBeInTheDocument();
        expect(screen.getByRole("status", { name: "Starting RCS sidecar" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disable RCS bridge" })).toHaveAttribute("type", "button");
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "true");
    });

    test("when repeated launches fail, shows fixed recovery guidance instead of an endless starting spinner", async () => {
        const privateCanary = "/Users/alice/private/rcs.log?token=RCS_LAUNCH_CANARY";
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: false,
            paired: false,
            connected: false,
            state: "failed",
            error: "The RCS bridge could not remain running.",
            privateCanary
        });
        renderWithProviders(<RcsLayout />);

        const alert = await screen.findByRole("alert", { name: "RCS bridge failed to start" });
        expect(alert).toHaveTextContent("The RCS bridge could not remain running.");
        expect(alert).toHaveTextContent(/check the local server logs.*disable and re-enable RCS/i);
        expect(screen.getByRole("button", { name: "Disable RCS bridge" })).toHaveAttribute("type", "button");
        expect(screen.queryByRole("status", { name: "Starting RCS sidecar" })).not.toBeInTheDocument();
        expect(screen.queryByText(/Starting the RCS sidecar/i)).not.toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "false");
        expect(getRcsPairStatus).not.toHaveBeenCalled();
        expect(document.body).not.toHaveTextContent(privateCanary);
    });

    test("keeps a hostile Unpair rejection in the dialog and allows retry", async () => {
        const privateCanary = "/Users/example/Library/Application Support/RCS_UNPAIR_CANARY_29bc";
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "connected",
            phoneID: "phone-abc"
        });
        unpairRcs.mockRejectedValueOnce(new Error(privateCanary)).mockResolvedValueOnce({
            unpaired: true,
            quiesced: true,
            resumed: true,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        });
        renderWithProviders(<RcsLayout />);

        const opener = await screen.findByRole("button", { name: "Unpair" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        const region = screen.getByRole("region", { name: "RCS bridge status" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "The unpair result could not be confirmed. Review the current RCS status and try again if needed."
        );
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "false");
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(region).toHaveTextContent("phone-abc");
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();

        await userEvent.click(accept);

        await waitFor(() => expect(unpairRcs).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "rcs",
            description: "Unpaired from Google Messages and cleared the local RCS cache."
        });
    });

    test("when the sidecar unpairs but local media cleanup fails, reports the partial result honestly", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "connected",
            phoneID: "phone-abc"
        });
        unpairRcs.mockResolvedValue({
            unpaired: true,
            quiesced: true,
            resumed: true,
            localDataCleared: false,
            databaseCleared: true,
            mediaCleared: false
        });
        renderWithProviders(<RcsLayout />);

        await userEvent.click(await screen.findByRole("button", { name: "Unpair" }));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: expect.stringMatching(/was unpaired.*could not fully clear decrypted media/i)
                })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("when local data clears but RCS sync cannot resume, tells the operator to restart", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "connected",
            phoneID: "phone-abc"
        });
        unpairRcs.mockResolvedValue({
            unpaired: true,
            quiesced: true,
            resumed: false,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        });
        renderWithProviders(<RcsLayout />);

        await userEvent.click(await screen.findByRole("button", { name: "Unpair" }));
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: expect.stringMatching(/cache was cleared.*sync did not resume.*restart/i)
                })
            )
        );
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("awaiting the emoji tap, renders the emoji prompt", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "pairing"
        });
        getRcsPairStatus.mockResolvedValue({ state: "awaiting_emoji", emoji: "🎉" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByText(/Tap this emoji on your phone/i)).toBeInTheDocument();
        expect(screen.getByText("🎉")).toBeInTheDocument();
        expect(screen.getByRole("status", { name: "Waiting for RCS pairing confirmation" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "true");
    });

    test("marks the in-progress pairing state as busy", async () => {
        getRcsStatus.mockResolvedValue({
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "pairing"
        });
        getRcsPairStatus.mockResolvedValue({ state: "pairing" });
        renderWithProviders(<RcsLayout />);

        expect(await screen.findByRole("status", { name: "RCS pairing in progress" })).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "RCS bridge status" })).toHaveAttribute("aria-busy", "true");
    });

    test("retains the last-known state when a background status poll fails", async () => {
        getRcsStatus
            .mockResolvedValueOnce({
                available: true,
                enabled: true,
                running: true,
                paired: true,
                connected: true,
                state: "connected",
                phoneID: "phone-abc"
            })
            .mockRejectedValueOnce(new Error("temporary poll failure"));
        const pollCallback = renderWithoutStatusPoll();

        expect(await screen.findByRole("status", { name: "RCS bridge is paired and connected" })).toBeInTheDocument();
        expect(pollCallback).toBeTypeOf("function");
        (pollCallback as () => void)();

        await waitFor(() => expect(getRcsStatus).toHaveBeenCalledTimes(2));
        expect(screen.getByText("phone-abc")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(showErrorToast).not.toHaveBeenCalled();
    });
});
