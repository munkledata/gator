import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderWithProviders, screen, waitFor, cleanup, userEvent } from "../../test/testUtils";

// AttachmentCacheBox reads cache info over IPC on mount, and refresh/clear are driven
// by two accessible buttons. Mock the exact specifiers the source imports.
vi.mock("../utils/IpcUtils", () => ({
    getAttachmentCacheInfo: vi.fn(),
    clearAttachmentCache: vi.fn()
}));
vi.mock("app/utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { getAttachmentCacheInfo, clearAttachmentCache } from "../utils/IpcUtils";
import { showSuccessToast, showErrorToast } from "app/utils/ToastUtils";
import { AttachmentCacheBox } from "./AttachmentCacheBox";

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 0, size: 0 } as never);
    vi.mocked(clearAttachmentCache).mockResolvedValue({
        removed: 3,
        bytesFreed: 2097152,
        remaining: { count: 0, size: 0 }
    });
});

describe("AttachmentCacheBox", () => {
    test("shows cache count and size (MB) once info loads on mount", async () => {
        // 2 MiB expressed in bytes -> "2.00" after the /1024/1024 conversion.
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 5, size: 2097152 } as never);
        renderWithProviders(<AttachmentCacheBox />);

        expect(await screen.findByText("5")).toBeInTheDocument();
        expect(screen.getByText("2.00")).toBeInTheDocument();
        expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1);
        const heading = screen.getByRole("heading", { level: 3, name: "RCS Attachment Cache" });
        const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
        expect(region).toHaveAttribute("aria-labelledby", heading.id);
        expect(region).toHaveAttribute("aria-busy", "false");
        const styles = window.getComputedStyle(region);
        expect(styles.width).toBe("100%");
        expect(styles.maxWidth).toContain("18.75rem");
    });

    test("marks the named card busy while the initial cache request is pending", async () => {
        let finishInitial!: (info: { count: number; size: number }) => void;
        vi.mocked(getAttachmentCacheInfo).mockReturnValueOnce(new Promise(resolve => {
            finishInitial = resolve;
        }));
        renderWithProviders(<AttachmentCacheBox />);

        const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
        const refreshButton = screen.getByRole("button", { name: "Refresh attachment cache information" });
        const clearButton = screen.getByRole("button", { name: "Clear attachment cache" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();
        expect(clearButton).toBeDisabled();

        finishInitial({ count: 4, size: 1048576 });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(refreshButton).toBeEnabled();
        expect(clearButton).toBeEnabled();
        expect(screen.getByText("4")).toBeInTheDocument();
        expect(screen.getByText("1.00")).toBeInTheDocument();
    });

    test("releases a timed-out cache read and ignores its late result after retry", async () => {
        vi.useFakeTimers();
        const staleInitial = deferred<{ count: number; size: number }>();
        vi.mocked(getAttachmentCacheInfo)
            .mockReturnValueOnce(staleInitial.promise)
            .mockResolvedValueOnce({ count: 7, size: 1048576 } as never);

        try {
            renderWithProviders(<AttachmentCacheBox />);
            const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
            const refresh = screen.getByRole("button", { name: "Refresh attachment cache information" });
            const clear = screen.getByRole("button", { name: "Clear attachment cache" });

            expect(region).toHaveAttribute("aria-busy", "true");
            expect(refresh).toBeDisabled();
            expect(clear).toBeDisabled();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(4_000);
            });

            expect(screen.getByRole("alert")).toHaveTextContent("Unable to load the RCS attachment cache information.");
            expect(region).toHaveAttribute("aria-busy", "false");
            expect(refresh).toBeEnabled();
            expect(clear).toBeEnabled();

            await act(async () => {
                refresh.click();
            });

            expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(2);
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            expect(screen.getByText("7")).toBeInTheDocument();
            expect(screen.getByText("1.00")).toBeInTheDocument();
            expect(region).toHaveAttribute("aria-busy", "false");

            await act(async () => {
                staleInitial.resolve({ count: 99, size: 9437184 });
                await staleInitial.promise;
            });

            expect(screen.getByText("7")).toBeInTheDocument();
            expect(screen.getByText("1.00")).toBeInTheDocument();
            expect(screen.queryByText("99")).not.toBeInTheDocument();
            expect(screen.queryByText("9.00")).not.toBeInTheDocument();
        } finally {
            vi.useRealTimers();
        }
    });

    test.each([
        { reducedMotion: false, expectedLoadingAnimation: true },
        { reducedMotion: true, expectedLoadingAnimation: false }
    ])(
        "keeps cache status feedback while reduced motion is $reducedMotion",
        async ({ reducedMotion, expectedLoadingAnimation }) => {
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
            let finishInitial!: (info: { count: number; size: number }) => void;
            vi.mocked(getAttachmentCacheInfo).mockReturnValueOnce(new Promise(resolve => {
                finishInitial = resolve;
            }));

            renderWithProviders(<AttachmentCacheBox />);

            const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
            const refreshButton = screen.getByRole("button", { name: "Refresh attachment cache information" });
            expect(region).toHaveAttribute("aria-busy", "true");
            expect(refreshButton.hasAttribute("data-loading")).toBe(expectedLoadingAnimation);

            finishInitial({ count: 1, size: 1024 });
            await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
            expect(refreshButton).not.toHaveAttribute("data-loading");
        }
    );

    test("shows N/A for both fields when info is null", async () => {
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue(null as never);
        renderWithProviders(<AttachmentCacheBox />);

        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalled());
        // A missing response leaves both count and size unknown, so both fields show the placeholder.
        expect(screen.getAllByText("N/A")).toHaveLength(2);
    });

    test("shows an exact zero size when size is zero", async () => {
        vi.mocked(getAttachmentCacheInfo).mockResolvedValue({ count: 3, size: 0 } as never);
        renderWithProviders(<AttachmentCacheBox />);

        expect(await screen.findByText("3")).toBeInTheDocument();
        expect(screen.getByText("0.00")).toBeInTheDocument();
    });

    test("the named refresh button works from the keyboard", async () => {
        renderWithProviders(<AttachmentCacheBox />);
        const refreshButton = screen.getByRole("button", { name: "Refresh attachment cache information" });
        await waitFor(() => expect(refreshButton).toBeEnabled());
        let finishRefresh!: (info: { count: number; size: number }) => void;
        vi.mocked(getAttachmentCacheInfo).mockReturnValueOnce(new Promise(resolve => {
            finishRefresh = resolve;
        }));

        refreshButton.focus();
        expect(refreshButton).toHaveFocus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(2));
        const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("button", { name: "Clear attachment cache" })).toBeDisabled();

        finishRefresh({ count: 2, size: 524288 });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText("2")).toBeInTheDocument();
        expect(screen.getByText("0.50")).toBeInTheDocument();
    });

    test("the named clear button works from the keyboard, toasts success, and updates the cache state", async () => {
        renderWithProviders(<AttachmentCacheBox />);
        const clearButton = screen.getByRole("button", { name: "Clear attachment cache" });
        await waitFor(() => expect(clearButton).toBeEnabled());

        clearButton.focus();
        expect(clearButton).toHaveFocus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(clearAttachmentCache).toHaveBeenCalledTimes(1));
        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "Cleared 3 cached RCS attachment(s)." })
            )
        );
        expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(1);
        expect(screen.getByText("0.00")).toBeInTheDocument();
    });

    test("attachment cache actions preserve focus through pending, failure, and recovery", async () => {
        const rawFailure = "CACHE_PATH_CANARY /Users/alice/private-cache token=secret";
        const rawClearFailure = "CACHE_CLEAR_CANARY /Users/alice/private-cache database=secret";
        const initial = deferred<{ count: number; size: number }>();
        const failedRefresh = deferred<{ count: number; size: number }>();
        const recoveredRefresh = deferred<{ count: number; size: number }>();
        const failedClear = deferred<{
            removed: number;
            bytesFreed: number;
            remaining: { count: number; size: number };
        }>();
        const cleared = deferred<{
            removed: number;
            bytesFreed: number;
            remaining: { count: number; size: number };
        }>();
        vi.mocked(getAttachmentCacheInfo)
            .mockReturnValueOnce(initial.promise)
            .mockReturnValueOnce(failedRefresh.promise)
            .mockReturnValueOnce(recoveredRefresh.promise);
        vi.mocked(clearAttachmentCache)
            .mockReturnValueOnce(failedClear.promise)
            .mockReturnValueOnce(cleared.promise);
        renderWithProviders(<>
            <button type="button" autoFocus>Outside focus target</button>
            <AttachmentCacheBox />
        </>);

        const region = screen.getByRole("region", { name: "RCS Attachment Cache" });
        const outside = screen.getByRole("button", { name: "Outside focus target" });
        const refresh = screen.getByRole("button", { name: "Refresh attachment cache information" });
        const clear = screen.getByRole("button", { name: "Clear attachment cache" });
        expect(outside).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        await act(async () => {
            initial.resolve({ count: 1, size: 1024 });
            await initial.promise;
        });
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(outside).toHaveFocus();

        const regionFocus = vi.spyOn(region, "focus");
        refresh.focus();
        act(() => {
            refresh.click();
            refresh.click();
            clear.click();
        });

        expect(region).toHaveFocus();
        expect(regionFocus).toHaveBeenCalledTimes(1);
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refresh).toBeDisabled();
        expect(clear).toBeDisabled();
        await waitFor(() => expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(2));
        expect(clearAttachmentCache).not.toHaveBeenCalled();

        await act(async () => {
            failedRefresh.reject(new Error(rawFailure));
            await failedRefresh.promise.catch(() => undefined);
        });

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Unable to load the RCS attachment cache information.");
        expect(region).toContainElement(alert);
        expect(region).toHaveFocus();
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(region).toHaveAttribute("aria-busy", "false");

        await userEvent.click(refresh);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        outside.focus();
        await act(async () => {
            recoveredRefresh.resolve({ count: 7, size: 1048576 });
            await recoveredRefresh.promise;
        });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(outside).toHaveFocus();
        expect(screen.getByText("7")).toBeInTheDocument();
        regionFocus.mockClear();
        clear.focus();
        act(() => {
            clear.click();
            clear.click();
            refresh.click();
        });

        expect(region).toHaveFocus();
        expect(regionFocus).toHaveBeenCalledTimes(1);
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refresh).toBeDisabled();
        expect(clear).toBeDisabled();
        await waitFor(() => expect(clearAttachmentCache).toHaveBeenCalledTimes(1));
        expect(getAttachmentCacheInfo).toHaveBeenCalledTimes(3);

        await act(async () => {
            failedClear.reject(new Error(rawClearFailure));
            await failedClear.promise.catch(() => undefined);
        });

        const clearAlert = await screen.findByRole("alert");
        expect(clearAlert).toHaveTextContent("Unable to clear the RCS attachment cache.");
        expect(region).toContainElement(clearAlert);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(document.body).not.toHaveTextContent(rawClearFailure);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
        expect(screen.getAllByRole("alert")).toHaveLength(1);

        await userEvent.click(clear);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        await waitFor(() => expect(clearAttachmentCache).toHaveBeenCalledTimes(2));

        outside.focus();
        await act(async () => {
            cleared.resolve({ removed: 2, bytesFreed: 512, remaining: { count: 0, size: 0 } });
            await cleared.promise;
        });

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(outside).toHaveFocus();
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            description: "Cleared 2 cached RCS attachment(s)."
        });
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("both icon actions are explicit buttons with decorative SVGs", async () => {
        renderWithProviders(<AttachmentCacheBox />);
        await waitFor(() => expect(screen.getByRole("button", { name: "Refresh attachment cache information" })).toBeEnabled());

        for (const name of ["Refresh attachment cache information", "Clear attachment cache"]) {
            const button = screen.getByRole("button", { name });
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        }
    });
});
