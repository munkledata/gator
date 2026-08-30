import type { AdminHealthResult } from "@bluebubbles/admin-contract";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { act, cleanup, renderWithProviders, screen, userEvent, within } from "../../test/testUtils";

const { getAdminHealth, isAdminRouteBridgeAvailable } = vi.hoisted(() => ({
    getAdminHealth: vi.fn<() => Promise<AdminHealthResult>>(),
    isAdminRouteBridgeAvailable: vi.fn<() => boolean>(() => true)
}));

vi.mock("lib/adminContractClient", () => ({
    adminContractClient: { getAdminHealth }
}));

vi.mock("lib/apiClient", () => ({
    apiClient: { request: vi.fn() },
    invoke: vi.fn(),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable
}));

import { ServiceHealthPanel } from "./ServiceHealthPanel";

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
};

const healthyResult = (): AdminHealthResult => ({
    ready: true,
    state: "healthy",
    services: {
        database: {
            ok: true,
            classification: { state: "healthy", requirement: "required" }
        }
    }
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

beforeEach(() => {
    vi.clearAllMocks();
    isAdminRouteBridgeAvailable.mockReturnValue(true);
    getAdminHealth.mockResolvedValue(healthyResult());
});

describe("ServiceHealthPanel", () => {
    test("renders required, optional, and unclassified reporter states", async () => {
        getAdminHealth.mockResolvedValueOnce({
            ready: false,
            state: "unhealthy",
            services: {
                cache: {
                    ok: false,
                    classification: { state: "degraded", requirement: "optional" }
                },
                database: {
                    ok: false,
                    classification: { state: "unhealthy", requirement: "required" }
                },
                legacy: { ok: true }
            }
        });

        renderWithProviders(<ServiceHealthPanel />);

        expect(await screen.findByText("Overall: Unhealthy")).toBeInTheDocument();
        expect(screen.getByText("Readiness: Not ready")).toBeInTheDocument();
        const table = within(screen.getByRole("region", { name: "Service status table" }));
        const rows = table.getAllByRole("row");
        expect(rows).toHaveLength(4);
        expect(rows[1]).toHaveTextContent("cacheDegradedOptional");
        expect(rows[2]).toHaveTextContent("databaseUnhealthyRequired");
        expect(rows[3]).toHaveTextContent("legacyUnclassifiedUnclassified");
    });

    test("contains request details on failure and recovers through retry", async () => {
        const rawFailure = "HEALTH_CANARY /Users/private/service.sock token=secret";
        getAdminHealth.mockRejectedValueOnce(new Error(rawFailure)).mockResolvedValueOnce(healthyResult());

        renderWithProviders(<ServiceHealthPanel />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "Could not load service status. Check that the server is still running, then try again."
        );
        expect(document.body).not.toHaveTextContent(rawFailure);

        await userEvent.click(within(alert).getByRole("button", { name: "Retry service status" }));

        expect(await screen.findByText("Overall: Healthy")).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(getAdminHealth).toHaveBeenCalledTimes(2);
    });

    test("turns an overdue request into the fixed retryable failure state", async () => {
        vi.useFakeTimers();
        getAdminHealth.mockReturnValueOnce(deferred<AdminHealthResult>().promise);

        renderWithProviders(<ServiceHealthPanel />);
        expect(screen.getByRole("status", { name: "Loading service status" })).toBeInTheDocument();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(4_000);
        });

        const alert = screen.getByRole("alert");
        expect(alert).toHaveTextContent("Service status unavailable");
        expect(alert).toHaveTextContent(
            "Could not load service status. Check that the server is still running, then try again."
        );
        expect(within(alert).getByRole("button", { name: "Retry service status" })).toBeEnabled();
    });

    test("ignores a stale response after the desktop bridge becomes unavailable", async () => {
        const request = deferred<AdminHealthResult>();
        getAdminHealth.mockReturnValueOnce(request.promise);
        const rendered = renderWithProviders(<ServiceHealthPanel />);
        expect(getAdminHealth).toHaveBeenCalledTimes(1);

        isAdminRouteBridgeAvailable.mockReturnValue(false);
        rendered.rerender(<ServiceHealthPanel />);
        const desktopOnlyAlert = screen.getByRole("alert", { name: "Desktop app only" });
        expect(desktopOnlyAlert).toHaveTextContent(
            "Detailed service status is available only in the Gator desktop app."
        );

        await act(async () => {
            request.resolve(healthyResult());
            await request.promise;
            await Promise.resolve();
        });

        expect(screen.getByRole("alert", { name: "Desktop app only" })).toBe(desktopOnlyAlert);
        expect(screen.queryByText("Overall: Healthy")).not.toBeInTheDocument();
        expect(screen.queryByText("database")).not.toBeInTheDocument();
    });

    test("ignores a late response after unmount", async () => {
        const request = deferred<AdminHealthResult>();
        getAdminHealth.mockReturnValueOnce(request.promise);
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const rendered = renderWithProviders(<ServiceHealthPanel />);
            expect(getAdminHealth).toHaveBeenCalledTimes(1);
            rendered.unmount();

            await act(async () => {
                request.resolve(healthyResult());
                await request.promise;
                await Promise.resolve();
            });

            expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/unmounted|not wrapped in act/i);
        } finally {
            consoleError.mockRestore();
        }
    });
});
