import {
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    type PrivateApiStatus as PrivateApiStatusResult
} from "@bluebubbles/admin-contract";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
    act,
    cleanup,
    fireEvent,
    renderWithProviders,
    screen,
    userEvent,
    waitFor
} from "../../test/testUtils";

const retiredStatus = (
    enabled = false,
    faceTimeEnabled = false
): PrivateApiStatusResult => ({
    ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    enabled,
    ft_enabled: faceTimeEnabled
});

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

vi.mock("../utils/IpcUtils", () => ({
    getPrivateApiStatus: vi.fn()
}));

import { getPrivateApiStatus } from "../utils/IpcUtils";
import { PrivateApiStatus } from "./PrivateApiStatus";

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getPrivateApiStatus).mockResolvedValue(retiredStatus());
});

describe("PrivateApiStatus", () => {
    test.each([
        { reducedMotion: false, expectedAnimation: true },
        { reducedMotion: true, expectedAnimation: false }
    ])(
        "keeps refresh busy feedback while reduced motion is $reducedMotion",
        async ({ reducedMotion, expectedAnimation }) => {
            vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
                matches: reducedMotion && query === "(prefers-reduced-motion: reduce)",
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn()
            }));
            const request = deferred<PrivateApiStatusResult>();
            vi.mocked(getPrivateApiStatus).mockReturnValueOnce(request.promise);

            renderWithProviders(<PrivateApiStatus />);

            const region = screen.getByRole("region", { name: "Legacy Private API Status" });
            const refreshButton = screen.getByRole("button", {
                name: "Refresh legacy Private API status"
            });
            const refreshIcon = refreshButton.querySelector("svg");
            expect(refreshIcon).not.toBeNull();
            await waitFor(() => expect(region).toHaveAttribute("aria-busy", "true"));
            await waitFor(() => {
                expect(refreshIcon?.classList.contains("private-api-status-refresh-icon"))
                    .toBe(expectedAnimation);
            });

            await act(async () => request.resolve(retiredStatus()));

            await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        }
    );

    test("renders the strict retired status as unavailable even for older enabled preferences", async () => {
        const onConfirmedStatus = vi.fn();
        const result = retiredStatus(true, true);
        vi.mocked(getPrivateApiStatus).mockResolvedValueOnce(result);

        renderWithProviders(<PrivateApiStatus onConfirmedStatus={onConfirmedStatus} />);

        const heading = screen.getByRole("heading", { level: 3, name: "Legacy Private API Status" });
        const region = screen.getByRole("region", { name: "Legacy Private API Status" });
        expect(region).toHaveAttribute("aria-labelledby", heading.id);
        const styles = window.getComputedStyle(region);
        expect(styles.width).toBe("100%");
        expect(styles.maxWidth).toContain("20.3125rem");
        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);
        expect(screen.getByRole("status")).toHaveTextContent(
            "The legacy all-purpose Private API mode is retired. This build includes a reviewed " +
                "Messages helper for separately approved features."
        );
        expect(screen.queryByText("Yes")).not.toBeInTheDocument();
        expect(screen.queryByText("No")).not.toBeInTheDocument();
        expect(onConfirmedStatus).toHaveBeenCalledExactlyOnceWith({
            available: result.available,
            connected: result.connected,
            enabled: result.enabled,
            ft_available: result.ft_available,
            ft_connected: result.ft_connected,
            ft_enabled: result.ft_enabled
        });
    });

    test("fails closed with fixed guidance when the strict client rejects the initial status", async () => {
        const rawFailure = "PRIVATE_STATUS_CANARY /Users/private/helper.sock token=secret";
        vi.mocked(getPrivateApiStatus).mockRejectedValueOnce(new Error(rawFailure));

        renderWithProviders(<PrivateApiStatus />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Unable to refresh legacy Private API status. Try again."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(screen.getAllByText("...")).toHaveLength(2);
        expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Refresh legacy Private API status" })).toBeEnabled();
    });

    test("preserves a confirmed retired snapshot when a manual refresh rejects", async () => {
        renderWithProviders(<PrivateApiStatus />);
        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);

        const rawFailure = "PRIVATE_REFRESH_CANARY /tmp/private-helper";
        vi.mocked(getPrivateApiStatus).mockRejectedValueOnce(new Error(rawFailure));
        const refreshButton = screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        });
        await userEvent.click(refreshButton);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Unable to refresh legacy Private API status. Try again."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
        expect(screen.queryByText("...")).not.toBeInTheDocument();
        expect(screen.getByRole("region", { name: "Legacy Private API Status" })).toHaveFocus();
        expect(refreshButton).toBeEnabled();
    });

    test("the refresh action is keyboard-native and re-fetches the retired status", async () => {
        renderWithProviders(<PrivateApiStatus />);
        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalledTimes(1));
        const refreshButton = screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        });
        await waitFor(() => expect(refreshButton).toBeEnabled());

        refreshButton.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(getPrivateApiStatus).toHaveBeenCalledTimes(2));
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    });

    test("marks the named status region busy only while a request is pending", async () => {
        const request = deferred<PrivateApiStatusResult>();
        vi.mocked(getPrivateApiStatus).mockReturnValueOnce(request.promise);
        renderWithProviders(<PrivateApiStatus />);

        const region = screen.getByRole("region", { name: "Legacy Private API Status" });
        const refreshButton = screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        });
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "true"));
        expect(refreshButton).toBeDisabled();
        expect(screen.getAllByText("...")).toHaveLength(2);

        await act(async () => request.resolve(retiredStatus()));

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(refreshButton).toBeEnabled();
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    });

    test("manual refresh single-flights, preserves focus, contains failure, and recovers", async () => {
        const failedRequest = deferred<PrivateApiStatusResult>();
        const successfulRequest = deferred<PrivateApiStatusResult>();
        renderWithProviders(
            <>
                <button type="button">Outside focus target</button>
                <PrivateApiStatus />
            </>
        );
        expect(await screen.findAllByText("Unavailable")).toHaveLength(2);

        const region = screen.getByRole("region", { name: "Legacy Private API Status" });
        const outside = screen.getByRole("button", { name: "Outside focus target" });
        const refreshButton = screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        });
        vi.mocked(getPrivateApiStatus)
            .mockReturnValueOnce(failedRequest.promise)
            .mockReturnValueOnce(successfulRequest.promise);

        refreshButton.focus();
        act(() => {
            refreshButton.click();
            refreshButton.click();
        });

        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);

        const rawFailure = "PRIVATE_MANUAL_CANARY /Users/private/helper";
        await act(async () => {
            failedRequest.reject(new Error(rawFailure));
            await failedRequest.promise.catch(() => undefined);
        });

        expect(screen.getByRole("alert")).toHaveTextContent(
            "Unable to refresh legacy Private API status. Try again."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(region).toHaveFocus();
        expect(refreshButton).toBeEnabled();
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);

        fireEvent.click(refreshButton);
        outside.focus();
        await act(async () => successfulRequest.resolve(retiredStatus(true)));

        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(outside).toHaveFocus();
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(3);
    });

    test("times out a hung initial request and accepts an explicit retry", async () => {
        vi.useFakeTimers();
        const initialRequest = deferred<PrivateApiStatusResult>();
        vi.mocked(getPrivateApiStatus)
            .mockReturnValueOnce(initialRequest.promise)
            .mockResolvedValueOnce(retiredStatus());
        renderWithProviders(<PrivateApiStatus />);

        const region = screen.getByRole("region", { name: "Legacy Private API Status" });
        const refreshButton = screen.getByRole("button", {
            name: "Refresh legacy Private API status"
        });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();

        await act(async () => vi.advanceTimersByTimeAsync(4000));

        expect(region).toHaveAttribute("aria-busy", "false");
        expect(refreshButton).toBeEnabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "Unable to refresh legacy Private API status. Try again."
        );
        expect(screen.getAllByText("...")).toHaveLength(2);

        fireEvent.click(refreshButton);
        await act(async () => Promise.resolve());

        expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);

        initialRequest.resolve(retiredStatus(true, true));
        await act(async () => Promise.resolve());
        expect(screen.getAllByText("Unavailable")).toHaveLength(2);
    });

    test("does not poll a retired capability and refreshes only on explicit request", async () => {
        vi.useFakeTimers();
        renderWithProviders(<PrivateApiStatus />);
        await act(async () => Promise.resolve());
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(1);

        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button", { name: "Refresh legacy Private API status" }));
        await act(async () => Promise.resolve());
        expect(getPrivateApiStatus).toHaveBeenCalledTimes(2);
    });

    test("ignores a status request that settles after unmount", async () => {
        const request = deferred<PrivateApiStatusResult>();
        const onConfirmedStatus = vi.fn();
        vi.mocked(getPrivateApiStatus).mockReturnValueOnce(request.promise);
        const { unmount } = renderWithProviders(
            <PrivateApiStatus onConfirmedStatus={onConfirmedStatus} />
        );

        expect(getPrivateApiStatus).toHaveBeenCalledTimes(1);
        unmount();
        request.resolve(retiredStatus(true, true));
        await act(async () => Promise.resolve());

        expect(onConfirmedStatus).not.toHaveBeenCalled();
    });
});
