import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import {
    MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE,
    MESSAGE_BACKUP_STATUS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE
} from "@bluebubbles/admin-contract";
import jsQR from "jsqr";
import React from "react";
import { act, renderWithProviders, screen, userEvent, cleanup, waitFor, within } from "../../../test/testUtils";

const {
    getEnvironment,
    getRuntimeIdentity,
    getPrivateApiStatus,
    getTlsStatus,
    getMessageBackupStatus,
    getConfigSnapshot,
    updateConfig,
    startZrok,
    invoke,
    apiRequest
} = vi.hoisted(() => ({
    getEnvironment: vi.fn(),
    getRuntimeIdentity: vi.fn(),
    getPrivateApiStatus: vi.fn(),
    getTlsStatus: vi.fn(),
    getMessageBackupStatus: vi.fn(),
    getConfigSnapshot: vi.fn(),
    updateConfig: vi.fn(),
    startZrok: vi.fn(),
    invoke: vi.fn(),
    apiRequest: vi.fn()
}));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        getEnvironment,
        getRuntimeIdentity,
        getPrivateApiStatus,
        getTlsStatus,
        getMessageBackupStatus,
        getConfigSnapshot,
        updateConfig,
        startZrok
    }
}));
vi.mock("lib/apiClient", () => ({
    invoke,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable: vi.fn(() => false),
    apiClient: { request: apiRequest }
}));

const { buildQrData, copyToClipboard } = vi.hoisted(() => ({
    buildQrData: vi.fn(() => "qr-payload"),
    copyToClipboard: vi.fn()
}));
vi.mock("../../utils/GenericUtils", () => ({ buildQrData, copyToClipboard }));

vi.mock("app/components/stats", () => ({
    StatsSnapshotCards: () => <div>Stats snapshot</div>
}));
vi.mock("app/components/fields/TimeframeDropdownField", () => ({
    TimeframeDropdownField: () => <div>Timeframe selector</div>
}));

import { HomeLayout } from "./HomeLayout";
import { receiveStatsSnapshot, startStatsRequest } from "../../slices/StatsSlice";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    getEnvironment.mockReset();
    getEnvironment.mockResolvedValue(environmentInfo);
    getRuntimeIdentity.mockReset();
    getRuntimeIdentity.mockResolvedValue(detectedIdentity);
    getPrivateApiStatus.mockReset();
    getPrivateApiStatus.mockResolvedValue({
        ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
        messages_helper: { state: 'unavailable' }
    });
    getTlsStatus.mockReset();
    getMessageBackupStatus.mockReset();
    getConfigSnapshot.mockReset();
    updateConfig.mockReset();
    startZrok.mockReset();
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    apiRequest.mockReset();
    buildQrData.mockReset();
    buildQrData.mockReturnValue("qr-payload");
    copyToClipboard.mockReset();
});

const config = {
    serverAddress: "http://example.com",
    password: "secret",
    socketPort: 1234,
    computer_id: "STALE_CONFIG_COMPUTER_CANARY",
    detected_imessage: "STALE_CONFIG_ACCOUNT_CANARY"
};

const renderHome = () =>
    renderWithProviders(<HomeLayout />, {
        preloadedState: { config }
    });

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

const detectedIdentity = {
    computerId: "live-bluebubbles-mac.local",
    imessageAccount: { status: "detected" as const, address: "live-account@example.test" }
};

const environmentInfo = {
    version: "2.0.15-bbd",
    platform: "darwin",
    node: "24.19.0",
    findmyNeedsKeys: false,
    isMinMonterey: true
};

const expectNoUnrelatedIdentityCalls = (): void => {
    expect(getEnvironment).toHaveBeenCalledExactlyOnceWith();
    expect(getConfigSnapshot).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
    expect(startZrok).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(apiRequest).not.toHaveBeenCalled();
};

describe("HomeLayout", () => {
    test("helper polling and focus refresh do not poll identity or environment", async () => {
        vi.useFakeTimers();
        try {
            renderHome();
            await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
            expect(getPrivateApiStatus).toHaveBeenCalledTimes(3);
            await act(async () => { window.dispatchEvent(new Event("focus")); });
            expect(getPrivateApiStatus).toHaveBeenCalledTimes(4);
            expect(getRuntimeIdentity).toHaveBeenCalledTimes(1);
            expectNoUnrelatedIdentityCalls();
        } finally {
            cleanup();
            vi.useRealTimers();
        }
    });

    test("renders the authoritative running version independently from persisted configuration", async () => {
        const request = deferred<typeof environmentInfo>();
        getEnvironment.mockReturnValueOnce(request.promise);
        renderHome();

        const region = screen.getByRole("region", { name: "Current Gator version" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(region.querySelector(".mantine-Skeleton-root")).toBeInTheDocument();
        expect(getEnvironment).toHaveBeenCalledExactlyOnceWith();

        await act(async () => {
            request.resolve(environmentInfo);
            await request.promise;
        });

        expect(await within(region).findByText(environmentInfo.version)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByText("Version unavailable.")).not.toBeInTheDocument();
    });

    test("contains a failed version read and retries it without hiding live identity", async () => {
        const retry = deferred<typeof environmentInfo>();
        const privateFailure = "PRIVATE_VERSION_PATH /Users/alice/Gator.app";
        getEnvironment
            .mockRejectedValueOnce(new Error(privateFailure))
            .mockReturnValueOnce(retry.promise);
        renderHome();

        const region = screen.getByRole("region", { name: "Current Gator version" });
        expect(await within(region).findByRole("alert")).toHaveTextContent("Version unavailable.");
        expect(document.body).not.toHaveTextContent(privateFailure);
        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();

        await userEvent.click(within(region).getByRole("button", { name: "Retry version check" }));
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(getEnvironment).toHaveBeenCalledTimes(2);

        await act(async () => {
            retry.resolve(environmentInfo);
            await retry.promise;
        });

        expect(await within(region).findByText(environmentInfo.version)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
        expect(getRuntimeIdentity).toHaveBeenCalledExactlyOnceWith();
    });

    test("times out a hung version read, retries, and ignores the old late result", async () => {
        vi.useFakeTimers();
        const firstRequest = deferred<typeof environmentInfo>();
        const currentEnvironment = { ...environmentInfo, version: "2.0.16-bbd" };
        const staleEnvironment = { ...environmentInfo, version: "STALE_VERSION_CANARY" };
        getEnvironment
            .mockReturnValueOnce(firstRequest.promise)
            .mockResolvedValueOnce(currentEnvironment);

        try {
            renderHome();
            const region = screen.getByRole("region", { name: "Current Gator version" });

            await act(async () => {
                await vi.advanceTimersByTimeAsync(3999);
            });
            expect(region).toHaveAttribute("aria-busy", "true");
            expect(within(region).queryByRole("alert")).not.toBeInTheDocument();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1);
            });
            expect(region).toHaveAttribute("aria-busy", "false");
            expect(within(region).getByRole("alert")).toHaveTextContent("Version unavailable.");
            expect(document.body).not.toHaveTextContent("deadline exceeded");

            await act(async () => {
                within(region).getByRole("button", { name: "Retry version check" }).click();
                await vi.advanceTimersByTimeAsync(0);
            });
            expect(getEnvironment).toHaveBeenCalledTimes(2);
            expect(within(region).getByText(currentEnvironment.version)).toBeInTheDocument();

            await act(async () => {
                firstRequest.resolve(staleEnvironment);
                await firstRequest.promise;
                await Promise.resolve();
            });
            expect(within(region).getByText(currentEnvironment.version)).toBeInTheDocument();
            expect(document.body).not.toHaveTextContent(staleEnvironment.version);
        } finally {
            vi.useRealTimers();
        }
    });

    test("marks the named identity region busy while its live read is pending", async () => {
        const request = deferred<typeof detectedIdentity>();
        getRuntimeIdentity.mockReturnValueOnce(request.promise);
        renderHome();

        const region = screen.getByRole("region", { name: "Current server identity" });
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(region.querySelectorAll(".mantine-Skeleton-root")).toHaveLength(2);
        expect(getRuntimeIdentity).toHaveBeenCalledExactlyOnceWith();
        expectNoUnrelatedIdentityCalls();

        await act(async () => {
            request.resolve(detectedIdentity);
            await request.promise;
        });
    });

    test("renders detected live identity without reading conflicting persisted config values", async () => {
        getRuntimeIdentity.mockResolvedValueOnce(detectedIdentity);
        renderHome();

        const region = screen.getByRole("region", { name: "Current server identity" });
        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
        expect(screen.getByText(detectedIdentity.imessageAccount.address)).toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByText("STALE_CONFIG_COMPUTER_CANARY")).not.toBeInTheDocument();
        expect(screen.queryByText("STALE_CONFIG_ACCOUNT_CANARY")).not.toBeInTheDocument();
        expect(getRuntimeIdentity).toHaveBeenCalledExactlyOnceWith();
        expectNoUnrelatedIdentityCalls();
    });

    test("distinguishes a live not-detected account from loading", async () => {
        getRuntimeIdentity.mockResolvedValueOnce({
            computerId: "not-detected-mac.local",
            imessageAccount: { status: "not_detected" }
        });
        renderHome();

        expect(await screen.findByText("not-detected-mac.local")).toBeInTheDocument();
        expect(screen.getByText("Not detected")).toBeInTheDocument();
        expect(within(screen.getByRole('region', { name: 'Current server identity' })).queryByText("Unavailable"))
            .not.toBeInTheDocument();
    });

    test("shows an unavailable account distinctly while retaining the live computer ID", async () => {
        getRuntimeIdentity.mockResolvedValueOnce({
            computerId: "unavailable-account-mac.local",
            imessageAccount: { status: "unavailable" }
        });
        renderHome();

        expect(await screen.findByText("unavailable-account-mac.local")).toBeInTheDocument();
        expect(within(screen.getByRole('region', { name: 'Current server identity' })).getByText("Unavailable"))
            .toBeInTheDocument();
        expect(screen.queryByText("Not detected")).not.toBeInTheDocument();
    });

    test("manual identity retry preserves focus through progress, failure, and recovery", async () => {
        const initialRequest = deferred<typeof detectedIdentity>();
        const failedRetry = deferred<typeof detectedIdentity>();
        const successfulRetry = deferred<typeof detectedIdentity>();
        getRuntimeIdentity
            .mockReturnValueOnce(initialRequest.promise)
            .mockReturnValueOnce(failedRetry.promise)
            .mockReturnValueOnce(successfulRetry.promise);
        renderHome();

        const region = screen.getByRole("region", { name: "Current server identity" });
        const copyAddress = screen.getByRole("button", { name: "Copy Address" });
        copyAddress.focus();
        await act(async () => {
            initialRequest.reject(new Error("PRIVATE_IDENTITY_PATH /Users/alice/Library/Messages/chat.db"));
            await initialRequest.promise.catch(() => undefined);
        });

        const alert = await within(region).findByRole("alert");
        expect(alert).toHaveTextContent("Could not load current server identity. Try again.");
        expect(copyAddress).toHaveFocus();
        expect(document.body).not.toHaveTextContent("PRIVATE_IDENTITY_PATH");
        expect(document.body).not.toHaveTextContent("/Users/alice/Library/Messages/chat.db");

        await userEvent.click(screen.getByRole("button", { name: "Retry identity check" }));
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");

        await act(async () => {
            failedRetry.reject(new Error("PRIVATE_MANUAL_IDENTITY_FAILURE"));
            await failedRetry.promise.catch(() => undefined);
        });
        const retryAlert = await within(region).findByRole("alert");
        expect(retryAlert).toHaveFocus();
        expect(retryAlert).toHaveTextContent("Could not load current server identity. Try again.");
        expect(document.body).not.toHaveTextContent("PRIVATE_MANUAL_IDENTITY_FAILURE");

        await userEvent.click(screen.getByRole("button", { name: "Retry identity check" }));
        expect(region).toHaveFocus();
        expect(region).toHaveAttribute("aria-busy", "true");
        copyAddress.focus();

        await act(async () => {
            successfulRetry.resolve(detectedIdentity);
            await successfulRetry.promise;
        });

        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
        expect(copyAddress).toHaveFocus();
        expect(within(region).queryByRole("alert")).not.toBeInTheDocument();
        expect(getRuntimeIdentity).toHaveBeenCalledTimes(3);
        expectNoUnrelatedIdentityCalls();
    });

    test("turns a hung identity read into the fixed retry state and ignores its late result", async () => {
        vi.useFakeTimers();
        const firstRequest = deferred<typeof detectedIdentity>();
        const staleIdentity = {
            computerId: "STALE_TIMED_OUT_COMPUTER_CANARY",
            imessageAccount: { status: "detected" as const, address: "stale-timeout@example.test" }
        };
        getRuntimeIdentity.mockReturnValueOnce(firstRequest.promise).mockResolvedValueOnce(detectedIdentity);

        try {
            renderHome();
            const region = screen.getByRole("region", { name: "Current server identity" });

            await act(async () => {
                await vi.advanceTimersByTimeAsync(3999);
            });
            expect(region).toHaveAttribute("aria-busy", "true");
            expect(within(region).queryByRole("alert")).not.toBeInTheDocument();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(1);
            });
            expect(region).toHaveAttribute("aria-busy", "false");
            expect(region.querySelectorAll(".mantine-Skeleton-root")).toHaveLength(0);
            expect(within(region).getByRole("alert")).toHaveTextContent(
                "Could not load current server identity. Try again."
            );
            expect(document.body).not.toHaveTextContent("deadline exceeded");
            expect(getRuntimeIdentity).toHaveBeenCalledTimes(1);

            await act(async () => {
                screen.getByRole("button", { name: "Retry identity check" }).click();
                await vi.advanceTimersByTimeAsync(0);
            });
            expect(getRuntimeIdentity).toHaveBeenCalledTimes(2);
            expect(screen.getByText(detectedIdentity.computerId)).toBeInTheDocument();

            await act(async () => {
                firstRequest.resolve(staleIdentity);
                await firstRequest.promise;
                await Promise.resolve();
            });
            expect(screen.getByText(detectedIdentity.computerId)).toBeInTheDocument();
            expect(document.body).not.toHaveTextContent(staleIdentity.computerId);
            expect(document.body).not.toHaveTextContent(staleIdentity.imessageAccount.address);
            expectNoUnrelatedIdentityCalls();
        } finally {
            vi.useRealTimers();
        }
    });

    test("coalesces React StrictMode effect replay into one physical identity request", async () => {
        const request = deferred<typeof detectedIdentity>();
        getRuntimeIdentity.mockReturnValueOnce(request.promise);
        renderWithProviders(
            <React.StrictMode>
                <HomeLayout />
            </React.StrictMode>,
            { preloadedState: { config } }
        );

        expect(getRuntimeIdentity).toHaveBeenCalledExactlyOnceWith();
        expect(getEnvironment).toHaveBeenCalledExactlyOnceWith();
        await act(async () => {
            request.resolve(detectedIdentity);
            await request.promise;
        });
        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
    });

    test("ignores a late identity response after Home unmounts", async () => {
        const request = deferred<typeof detectedIdentity>();
        getRuntimeIdentity.mockReturnValueOnce(request.promise);
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const rendered = renderHome();
            expect(getRuntimeIdentity).toHaveBeenCalledExactlyOnceWith();
            rendered.unmount();

            await act(async () => {
                request.resolve(detectedIdentity);
                await request.promise;
                await Promise.resolve();
            });

            expect(consoleError.mock.calls.flat().join(" ")).not.toMatch(/unmounted|not wrapped in act/i);
        } finally {
            consoleError.mockRestore();
        }
    });

    test("marks one named statistics region busy only while its shared snapshot is pending", () => {
        const rendered = renderHome();
        const region = screen.getByRole("region", { name: "iMessage statistics" });
        expect(screen.getAllByRole("region", { name: "iMessage statistics" })).toHaveLength(1);
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(region).not.toHaveAttribute("aria-live");

        act(() => rendered.store.dispatch(startStatsRequest("30-days")));
        expect(region).toHaveAttribute("aria-busy", "true");

        act(() =>
            rendered.store.dispatch(
                receiveStatsSnapshot({
                    range: "30-days",
                    after: 1_786_000_000_000,
                    messageCount: 1200,
                    imageCount: 23,
                    videoCount: 7,
                    chatCount: 14,
                    handleCount: 28,
                    attachmentCount: 36,
                    locationCount: 4,
                    topGroup: "Family Chat",
                    bestFriend: "Ada"
                })
            )
        );
        expect(region).toHaveAttribute("aria-busy", "false");
    });

    test("exposes every icon action as a named native button with a decorative icon", () => {
        renderHome();

        const names = [
            "About server information",
            "Show insecure connection warning",
            "Copy Address",
            "Show QR Code",
            "About iMessage highlights"
        ];

        for (const name of names) {
            const button = screen.getByRole("button", { name });
            expect(button.tagName).toBe("BUTTON");
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(button.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("opens the insecure connection warning from the keyboard", async () => {
        renderHome();

        const warningButton = screen.getByRole("button", { name: "Show insecure connection warning" });
        warningButton.focus();
        await userEvent.keyboard("{Enter}");

        const warning = await screen.findByText("Connection security warning");
        expect(warning).toBeInTheDocument();
        expect(screen.getByText(/messages could be intercepted by a man-in-the-middle attack/i)).toBeInTheDocument();
        expect(warningButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(warning).not.toBeInTheDocument());
        await waitFor(() => expect(warningButton).toHaveFocus());
        expect(warningButton).toHaveAttribute("aria-expanded", "false");
    });

    test("copies the server address with the native Space-key button behavior", async () => {
        renderHome();

        const copyButton = screen.getByRole("button", { name: "Copy Address" });
        copyButton.focus();
        await userEvent.keyboard(" ");

        expect(copyToClipboard).toHaveBeenCalledWith("http://example.com");
    });

    test("generates the QR only from an explicitly entered password, never the Redux secret", async () => {
        renderHome();

        const qrButton = screen.getByRole("button", { name: "Show QR Code" });
        qrButton.focus();
        await userEvent.keyboard("{Enter}");

        const passwordInput = await screen.findByLabelText("Current server password");
        expect(passwordInput).toHaveAttribute("type", "password");
        expect(passwordInput).toHaveValue("");
        expect(screen.queryByRole("img", { name: "Server connection QR code" })).not.toBeInTheDocument();
        expect(buildQrData).not.toHaveBeenCalled();

        await userEvent.type(passwordInput, "explicit-password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));

        expect(await screen.findByRole("img", { name: "Server connection QR code" })).toBeInTheDocument();
        expect(screen.getByText(/contains your server address and reusable password/i)).toBeInTheDocument();
        expect(buildQrData).toHaveBeenCalledExactlyOnceWith("explicit-password", "http://example.com");
        expect(buildQrData).not.toHaveBeenCalledWith("secret", expect.anything());
    });

    test("toggles QR password visibility with both Space and Enter", async () => {
        renderHome();

        const qrButton = screen.getByRole("button", { name: "Show QR Code" });
        qrButton.focus();
        await userEvent.keyboard("{Enter}");

        const passwordInput = await screen.findByLabelText("Current server password");
        const showPassword = screen.getByRole("button", { name: "Show password" });
        showPassword.focus();
        await userEvent.keyboard(" ");
        expect(passwordInput).toHaveAttribute("type", "text");

        const hidePassword = screen.getByRole("button", { name: "Hide password" });
        expect(hidePassword).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        expect(passwordInput).toHaveAttribute("type", "password");
    });

    test.each([
        { label: "ASCII pairing", payload: JSON.stringify(["synthetic-password", "https://example.test"]) },
        { label: "UTF-8 pairing", payload: JSON.stringify(["🔒 café 日本語", "https://example.test/path"]) },
        // Version 40-L byte mode holds 2,953 bytes; the JSON syntax/address account for 7 bytes.
        { label: "largest byte-mode pairing", payload: JSON.stringify(["x".repeat(2_946), ""]) }
    ])("independently decodes the $label QR and preserves its SVG display contract", async ({ payload }) => {
        buildQrData.mockReturnValue(payload);
        renderHome();
        await userEvent.click(screen.getByRole("button", { name: "Show QR Code" }));
        await userEvent.type(await screen.findByLabelText("Current server password"), "explicit-password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));

        const svg = await screen.findByRole("img", { name: "Server connection QR code" });
        expect(svg.tagName.toLowerCase()).toBe("svg");
        expect(svg).toHaveAttribute("width", "256");
        expect(svg).toHaveAttribute("height", "256");
        expect(svg).toHaveAttribute("shape-rendering", "crispEdges");
        expect(svg.querySelector('[fill="#FFFFFF"]')).not.toBeNull();
        const modules = Number(svg.getAttribute("viewBox")?.split(" ")[2]);
        expect(modules).toBeGreaterThanOrEqual(29);
        const pathData = svg.querySelector('path[fill="#000000"]')?.getAttribute("d") ?? "";
        // Rasterize the SVG's exact module coordinates, including its own white quiet zone.
        // The test adds no margin and uses a separate decoder, not encoder output, as its oracle.
        const scale = 4;
        const width = modules * scale;
        const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
        for (const match of pathData.matchAll(/M (\d+) (\d+) l 1 0 0 1 -1 0 Z/g)) {
            const moduleX = Number(match[1]);
            const moduleY = Number(match[2]);
            expect(moduleX).toBeGreaterThanOrEqual(4);
            expect(moduleY).toBeGreaterThanOrEqual(4);
            expect(moduleX).toBeLessThan(modules - 4);
            expect(moduleY).toBeLessThan(modules - 4);
            const x = moduleX * scale;
            const y = moduleY * scale;
            for (let dy = 0; dy < scale; dy += 1) {
                for (let dx = 0; dx < scale; dx += 1) {
                    const offset = ((y + dy) * width + x + dx) * 4;
                    pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
                }
            }
        }
        const decoded = jsQR(pixels, width, width, { inversionAttempts: "dontInvert" });
        expect(decoded?.data).toBe(payload);
        expect(decoded?.binaryData).toEqual(Array.from(new TextEncoder().encode(payload)));
    });

    test("rejects a pairing payload one byte above capacity without rendering or exposing it", async () => {
        const payload = JSON.stringify(["x".repeat(2_947), ""]);
        expect(new TextEncoder().encode(payload)).toHaveLength(2_954);
        buildQrData.mockReturnValue(payload);
        renderHome();
        await userEvent.click(screen.getByRole("button", { name: "Show QR Code" }));
        const input = await screen.findByLabelText("Current server password");
        await userEvent.type(input, "temporary-password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));

        const error = within(screen.getByRole("dialog", { name: "QR Code" })).getByRole("alert");
        expect(error).toHaveTextContent("The server address and password are too long to fit in a QR code.");
        expect(error).not.toHaveTextContent(payload);
        expect(screen.queryByRole("img", { name: "Server connection QR code" })).not.toBeInTheDocument();
        expect(input).toHaveFocus();
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAttribute("aria-describedby", expect.stringContaining(error.id));
    });

    test("associates an empty-password error with the field and focuses it", async () => {
        renderHome();
        await userEvent.click(screen.getByRole("button", { name: "Show QR Code" }));

        const input = await screen.findByLabelText("Current server password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));

        const error = within(screen.getByRole("dialog", { name: "QR Code" })).getByRole("alert");
        expect(error).toHaveTextContent("Enter your current server password to generate the QR code.");
        expect(input).toHaveFocus();
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveAttribute("aria-describedby", expect.stringContaining(error.id));
        expect(buildQrData).not.toHaveBeenCalled();
    });

    test("clears the entered secret and generated payload whenever the QR panel closes", async () => {
        renderHome();
        const qrButton = screen.getByRole("button", { name: "Show QR Code" });

        await userEvent.click(qrButton);
        await userEvent.type(await screen.findByLabelText("Current server password"), "temporary-password");
        await userEvent.click(screen.getByRole("button", { name: "Generate QR code" }));
        expect(await screen.findByRole("img", { name: "Server connection QR code" })).toBeInTheDocument();

        const closeButton = screen.getByRole("button", { name: "Close QR code" });
        await waitFor(() => expect(closeButton).toHaveFocus());
        await userEvent.keyboard(" ");
        await waitFor(() => {
            expect(screen.queryByRole("dialog", { name: "QR Code" })).not.toBeInTheDocument();
        });
        await waitFor(() => expect(qrButton).toHaveFocus());
        await userEvent.click(qrButton);

        const reopenedInput = await screen.findByLabelText("Current server password");
        expect(reopenedInput).toHaveValue("");
        expect(screen.queryByRole("img", { name: "Server connection QR code" })).not.toBeInTheDocument();
    });

    test("traps QR keyboard focus and clears an unsubmitted secret when Escape closes it", async () => {
        renderHome();
        const qrButton = screen.getByRole("button", { name: "Show QR Code" });
        qrButton.focus();
        await userEvent.keyboard("{Enter}");

        const passwordInput = await screen.findByLabelText("Current server password");
        const visibilityButton = screen.getByRole("button", { name: "Show password" });
        const generateButton = screen.getByRole("button", { name: "Generate QR code" });
        await waitFor(() => expect(passwordInput).toHaveFocus());

        await userEvent.tab();
        expect(visibilityButton).toHaveFocus();
        await userEvent.tab();
        expect(generateButton).toHaveFocus();
        await userEvent.tab();
        expect(passwordInput).toHaveFocus();
        await userEvent.tab({ shift: true });
        expect(generateButton).toHaveFocus();
        await userEvent.tab({ shift: true });
        expect(visibilityButton).toHaveFocus();
        await userEvent.tab({ shift: true });
        expect(passwordInput).toHaveFocus();

        await userEvent.type(passwordInput, "unsubmitted-password");
        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(screen.queryByRole("dialog", { name: "QR Code" })).not.toBeInTheDocument());
        await waitFor(() => expect(qrButton).toHaveFocus());

        await userEvent.keyboard("{Enter}");
        expect(await screen.findByLabelText("Current server password")).toHaveValue("");
        expect(within(screen.getByRole("dialog", { name: "QR Code" })).queryByRole("alert")).not.toBeInTheDocument();
        expect(screen.queryByRole("img", { name: "Server connection QR code" })).not.toBeInTheDocument();
    });

    test("keeps both information popovers keyboard operable", async () => {
        renderHome();

        const serverInfoButton = screen.getByRole("button", { name: "About server information" });
        serverInfoButton.focus();
        await userEvent.keyboard("{Enter}");
        const serverInformationDialog = await screen.findByRole("dialog", { name: "About server information" });
        expect(await screen.findByText(/shows your current connection details/i)).toBeInTheDocument();
        expect(screen.getByText(/The address clients use to connect/i)).toBeInTheDocument();
        expect(screen.getByText(/If you configure Dynamic DNS and port forwarding/i)).toHaveTextContent(
            "If you configure Dynamic DNS and port forwarding, forward this port from your router."
        );

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(serverInformationDialog).not.toBeInTheDocument());
        await waitFor(() => expect(serverInfoButton).toHaveFocus());
        const highlightsButton = screen.getByRole("button", { name: "About iMessage highlights" });
        highlightsButton.focus();
        await userEvent.keyboard("{Enter}");
        const highlightsInformation = await screen.findByText(/quick snapshot of your local iMessage history/i);
        expect(highlightsInformation).toHaveTextContent(
            "These statistics provide a quick snapshot of your local iMessage history on this Mac. " +
                "They do not include messages stored only on Apple's servers."
        );

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(highlightsInformation).not.toBeInTheDocument());
        await waitFor(() => expect(highlightsButton).toHaveFocus());
    });

    test("allows long live identity values and server action controls to wrap on narrow screens", async () => {
        const longComputerId = `live-${"c".repeat(220)}.local`;
        const longAccountAddress = `${"a".repeat(460)}@example.test`;
        getRuntimeIdentity.mockResolvedValueOnce({
            computerId: longComputerId,
            imessageAccount: { status: "detected", address: longAccountAddress }
        });
        renderHome();

        const serverUrlLabel = screen.getByText("Server URL:");
        expect(serverUrlLabel.parentElement).toHaveStyle({ flexWrap: "wrap" });
        expect(screen.getByText("http://example.com")).toHaveStyle({ overflowWrap: "anywhere", minWidth: 0 });
        expect(await screen.findByText(longAccountAddress)).toHaveStyle({ overflowWrap: "anywhere", minWidth: 0 });
        expect(screen.getByText(longComputerId)).toHaveStyle({ overflowWrap: "anywhere", minWidth: 0 });
        expect(screen.queryByText("STALE_CONFIG_COMPUTER_CANARY")).not.toBeInTheDocument();
        expect(screen.queryByText("STALE_CONFIG_ACCOUNT_CANARY")).not.toBeInTheDocument();
    });
});

describe("HomeLayout certificate and backup line", () => {
    const DAY_MS = 86_400_000;
    const servingCertificate = (certExpiry: string | null) => ({
        ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
        certificate: { ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE.certificate!, certExpiry }
    });
    const backupStatus = (runs: unknown[]) => ({ ...MESSAGE_BACKUP_STATUS_FIXTURE, runs });
    const renderHomeWith = (features: { tlsEnabled: boolean; messageBackupEnabled: boolean }) =>
        renderWithProviders(<HomeLayout />, { preloadedState: { config: { ...config, ...features } } });
    const lineOf = (label: HTMLElement): HTMLElement => label.closest("p")!;
    const dateTime = (iso: string): string => `${new Date(iso).toLocaleDateString()} ${new Date(iso).toLocaleTimeString()}`;

    test("shows nothing while built-in HTTPS and message backup are off, as on production", async () => {
        renderHomeWith({ tlsEnabled: false, messageBackupEnabled: false });

        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
        expect(screen.queryByText(/HTTPS certificate/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Last backup/)).not.toBeInTheDocument();
        expect(getTlsStatus).not.toHaveBeenCalled();
        expect(getMessageBackupStatus).not.toHaveBeenCalled();
    });

    test("shows when the served HTTPS certificate expires, or that it has expired", async () => {
        const valid = new Date(Date.now() + 66 * DAY_MS - 60_000).toISOString();
        getTlsStatus.mockResolvedValueOnce(servingCertificate(valid));
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: false });

        const line = lineOf(await screen.findByText("HTTPS certificate:"));
        expect(line.textContent).toBe(`HTTPS certificate: valid until ${dateTime(valid)} (in 66 days)`);
        expect(screen.queryByText(/Last backup/)).not.toBeInTheDocument();
        expect(getMessageBackupStatus).not.toHaveBeenCalled();
        cleanup();

        const expired = new Date(Date.now() - 6 * DAY_MS - 60_000).toISOString();
        getTlsStatus.mockResolvedValueOnce(servingCertificate(expired));
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: false });
        expect(lineOf(await screen.findByText("HTTPS certificate:")).textContent).toBe(
            `HTTPS certificate: expired ${dateTime(expired)} (6 days ago)`
        );
        cleanup();

        getTlsStatus.mockResolvedValueOnce(servingCertificate(null));
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: false });
        expect(lineOf(await screen.findByText("HTTPS certificate:")).textContent).toBe("HTTPS certificate: expiry unknown");
    });

    test("shows no certificate while HTTPS is on but not serving, or its status cannot be read", async () => {
        getTlsStatus.mockResolvedValueOnce({
            ...TLS_RUNTIME_STATUS_SELF_SIGNED_RECOVERY_FIXTURE,
            serving: false,
            boundPort: null,
            effectiveCertificateSource: null,
            certificate: null,
            fallback: false
        });
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: false });
        await waitFor(() => expect(getTlsStatus).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
        expect(screen.queryByText(/HTTPS certificate/)).not.toBeInTheDocument();
        cleanup();

        getTlsStatus.mockRejectedValueOnce(new Error("PRIVATE_TLS_FAILURE"));
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: false });
        await waitFor(() => expect(getTlsStatus).toHaveBeenCalledTimes(2));
        expect(await screen.findByText(detectedIdentity.computerId)).toBeInTheDocument();
        expect(screen.queryByText(/HTTPS certificate/)).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("PRIVATE_TLS_FAILURE");
    });

    test("shows the result of the newest finished message backup, and a fixed word for a failure", async () => {
        const finished = new Date(MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE.finishedAt!).toLocaleString();
        const running = { ...MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE, id: "running-run", status: "running", finishedAt: undefined };
        const failed = { ...MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE, status: "failed", error: "PRIVATE_SMB_ERROR //nas/share" };
        const cases = [
            { runs: [running, MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE], text: `Last backup: ${finished} — succeeded` },
            { runs: [failed], text: `Last backup: ${finished} — failed` },
            { runs: [], text: "Last backup: none yet" }
        ];
        for (const { runs, text } of cases) {
            getMessageBackupStatus.mockResolvedValueOnce(backupStatus(runs));
            renderHomeWith({ tlsEnabled: false, messageBackupEnabled: true });
            expect(lineOf(await screen.findByText("Last backup:")).textContent).toBe(text);
            expect(document.body).not.toHaveTextContent("PRIVATE_SMB_ERROR");
            expect(screen.queryByText(/HTTPS certificate/)).not.toBeInTheDocument();
            cleanup();
        }
        expect(getTlsStatus).not.toHaveBeenCalled();
    });

    test("puts both on one line when both features are on", async () => {
        const valid = new Date(Date.now() + 30 * DAY_MS - 60_000).toISOString();
        getTlsStatus.mockResolvedValueOnce(servingCertificate(valid));
        getMessageBackupStatus.mockResolvedValueOnce(MESSAGE_BACKUP_STATUS_FIXTURE);
        renderHomeWith({ tlsEnabled: true, messageBackupEnabled: true });

        const line = lineOf(await screen.findByText("Last backup:"));
        expect(within(line).getByText("HTTPS certificate:")).toBeInTheDocument();
        expect(line.textContent).toBe(
            `HTTPS certificate: valid until ${dateTime(valid)} (in 30 days) · Last backup: ` +
                `${new Date(MESSAGE_BACKUP_RUN_SUCCESS_FIXTURE.finishedAt!).toLocaleString()} — succeeded`
        );
        // The dot only separates the two parts on screen.
        expect(within(line).getByText("·")).toHaveAttribute("aria-hidden", "true");
    });
});
