import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderWithProviders, screen, userEvent, waitFor, cleanup } from "../../test/testUtils";

// Stub the transport layer and native requirements call used by the component.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../utils/IpcUtils", () => ({
    getPrivateApiRequirements: vi.fn().mockResolvedValue([])
}));

import { invoke } from "lib/apiClient";
import { getPrivateApiRequirements } from "../utils/IpcUtils";
import { PrivateApiRequirements } from "./PrivateApiRequirements";
import type { PrivateApiRequirementStatus } from "../slices/RuntimeStatusSlice";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});
beforeEach(() => vi.clearAllMocks());

// The list is live host status, separate from persisted configuration.
const withRequirements = (requirements: PrivateApiRequirementStatus[]) => ({
    preloadedState: { runtimeStatus: { permissions: [], privateApiRequirements: requirements } }
});

describe("PrivateApiRequirements", () => {
    test("renders each requirement with its Pass/Fail status", () => {
        renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([
                { name: "Helper Installed", pass: true, solution: "" },
                { name: "SIP Disabled", pass: false, solution: "Disable SIP" }
            ])
        );

        expect(screen.getByText("Helper Installed")).toBeInTheDocument();
        expect(screen.getByText("Pass")).toBeInTheDocument();
        expect(screen.getByText("SIP Disabled")).toBeInTheDocument();
        expect(screen.getByText("Fail")).toBeInTheDocument();
        const heading = screen.getByRole("heading", { level: 3, name: "Legacy Private API Requirements" });
        const region = screen.getByRole("region", { name: "Legacy Private API Requirements" });
        expect(region).toHaveAttribute("aria-labelledby", heading.id);
        expect(region).toHaveAttribute("aria-busy", "false");
        const styles = window.getComputedStyle(region);
        expect(styles.width).toBe("100%");
        expect(styles.maxWidth).toContain("20.3125rem");
    });

    test("renders no list items when there are no requirements", () => {
        renderWithProviders(<PrivateApiRequirements />);

        expect(screen.getByText("Legacy Private API Requirements")).toBeInTheDocument();
        expect(screen.queryByText("Pass")).not.toBeInTheDocument();
        expect(screen.queryByText("Fail")).not.toBeInTheDocument();
    });

    test("the named refresh button re-fetches requirements from the keyboard", async () => {
        renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([{ name: "Helper Installed", pass: true, solution: "" }])
        );

        const refreshButton = screen.getByRole("button", { name: "Refresh legacy Private API requirements" });
        expect(refreshButton.tagName).toBe("BUTTON");
        expect(refreshButton).toHaveAttribute("type", "button");
        expect(refreshButton.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(refreshButton.querySelector("svg")).toHaveAttribute("focusable", "false");
        refreshButton.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(getPrivateApiRequirements).toHaveBeenCalledTimes(1));
    });

    test("the help button reveals and closes a failing requirement's solution from the keyboard", async () => {
        renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([{ name: "SIP Disabled", pass: false, solution: "Please disable SIP" }])
        );

        const helpButton = screen.getByRole("button", { name: "How to fix SIP Disabled" });
        expect(helpButton.tagName).toBe("BUTTON");
        expect(helpButton).toHaveAttribute("type", "button");
        expect(helpButton.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(helpButton.querySelector("svg")).toHaveAttribute("focusable", "false");
        helpButton.focus();
        await userEvent.keyboard("{Enter}");

        const solution = await screen.findByText("Please disable SIP");
        expect(solution).toBeInTheDocument();
        expect(screen.getByText("How to Fix")).toBeInTheDocument();
        expect(helpButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(solution).not.toBeInTheDocument());
        await waitFor(() => expect(helpButton).toHaveFocus());
        expect(helpButton).toHaveAttribute("aria-expanded", "false");
    });

    test("requirements refresh preserves focus through progress, failure, and recovery", async () => {
        const refreshedRequirements = [{ name: "Helper Installed", pass: true, solution: "" }];
        const controlledRequest = () => {
            let resolve!: (value: unknown) => void;
            let reject!: (reason?: unknown) => void;
            const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            return { promise, resolve, reject };
        };
        const failedRequest = controlledRequest();
        const successfulRequest = controlledRequest();
        (getPrivateApiRequirements as ReturnType<typeof vi.fn>)
            .mockReturnValueOnce(failedRequest.promise)
            .mockReturnValueOnce(successfulRequest.promise);
        const rendered = renderWithProviders(<>
            <button type="button">Outside focus target</button>
            <PrivateApiRequirements />
        </>);

        const region = screen.getByRole("region", { name: "Legacy Private API Requirements" });
        const refreshButton = screen.getByRole("button", { name: "Refresh legacy Private API requirements" });
        await userEvent.click(refreshButton);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();

        await act(async () => {
            failedRequest.reject(new Error("sensitive IPC detail"));
            await failedRequest.promise.catch(() => undefined);
        });

        expect(await screen.findByRole("alert"))
            .toHaveTextContent("Unable to check legacy Private API requirements.");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/sensitive IPC detail/i)).not.toBeInTheDocument();
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "false");
        await waitFor(() => expect(refreshButton).not.toBeDisabled());

        await userEvent.click(refreshButton);
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        const outside = screen.getByRole("button", { name: "Outside focus target" });
        outside.focus();
        await act(async () => {
            successfulRequest.resolve(refreshedRequirements);
            await successfulRequest.promise;
        });

        await waitFor(() => expect(getPrivateApiRequirements).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(rendered.store.getState().runtimeStatus.privateApiRequirements)
            .toEqual(refreshedRequirements));
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(outside).toHaveFocus();
        expect(invoke).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("marks the named requirements region busy only while refresh is pending", async () => {
        let resolveRefresh: (value: Array<Record<string, unknown>>) => void = () => undefined;
        (getPrivateApiRequirements as ReturnType<typeof vi.fn>).mockReturnValueOnce(
            new Promise(resolve => { resolveRefresh = resolve; })
        );
        renderWithProviders(<PrivateApiRequirements />);

        const region = screen.getByRole("region", { name: "Legacy Private API Requirements" });
        const refreshButton = screen.getByRole("button", { name: "Refresh legacy Private API requirements" });
        expect(region).toHaveAttribute("aria-busy", "false");

        await userEvent.click(refreshButton);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();

        await act(async () => resolveRefresh([]));

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(refreshButton).not.toBeDisabled();
    });

    test("releases a hung refresh at the visible deadline and ignores its late settlement after retry", async () => {
        vi.useFakeTimers();
        let resolveTimedOut!: (value: PrivateApiRequirementStatus[]) => void;
        let resolveRetry!: (value: PrivateApiRequirementStatus[]) => void;
        const timedOutRequest = new Promise<PrivateApiRequirementStatus[]>(resolve => {
            resolveTimedOut = resolve;
        });
        const retryRequest = new Promise<PrivateApiRequirementStatus[]>(resolve => {
            resolveRetry = resolve;
        });
        (getPrivateApiRequirements as ReturnType<typeof vi.fn>)
            .mockReturnValueOnce(timedOutRequest)
            .mockReturnValueOnce(retryRequest);
        const initialRequirements = [{ name: "Initial requirement", pass: true, solution: "" }];
        const lateRequirements = [{ name: "Late stale requirement", pass: false, solution: "Stale" }];
        const refreshedRequirements = [{ name: "Current requirement", pass: true, solution: "" }];
        const rendered = renderWithProviders(<PrivateApiRequirements />, withRequirements(initialRequirements));

        const region = screen.getByRole("region", { name: "Legacy Private API Requirements" });
        const refreshButton = screen.getByRole("button", { name: "Refresh legacy Private API requirements" });
        await act(async () => {
            refreshButton.click();
            await Promise.resolve();
        });
        expect(getPrivateApiRequirements).toHaveBeenCalledTimes(1);
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();

        await act(async () => vi.advanceTimersByTimeAsync(4_000));

        expect(region).toHaveAttribute("aria-busy", "false");
        expect(refreshButton).toBeEnabled();
        expect(screen.getByRole("alert")).toHaveTextContent("Unable to check legacy Private API requirements.");
        expect(rendered.store.getState().runtimeStatus.privateApiRequirements).toEqual(initialRequirements);

        await act(async () => {
            refreshButton.click();
            await Promise.resolve();
        });
        expect(getPrivateApiRequirements).toHaveBeenCalledTimes(2);
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        await act(async () => {
            resolveTimedOut(lateRequirements);
            await timedOutRequest;
            await Promise.resolve();
        });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(rendered.store.getState().runtimeStatus.privateApiRequirements).toEqual(initialRequirements);

        await act(async () => {
            resolveRetry(refreshedRequirements);
            await retryRequest;
            await Promise.resolve();
        });
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(refreshButton).toBeEnabled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(rendered.store.getState().runtimeStatus.privateApiRequirements).toEqual(refreshedRequirements);
    });
});
