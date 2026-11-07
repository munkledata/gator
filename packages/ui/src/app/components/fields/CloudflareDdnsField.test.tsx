import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import {
    SANITIZED_CONFIG_FIXTURE,
    type CloudflareDdnsSyncResult
} from "@bluebubbles/admin-contract";
import {
    act,
    renderWithProviders,
    screen,
    userEvent,
    fireEvent,
    cleanup,
    waitFor
} from "../../../test/testUtils";

// Shared typed-client outcomes whose per-route behavior tests tweak via these mutables.
const successfulSyncResult = (): CloudflareDdnsSyncResult => ({
    ok: true,
    changed: true,
    ip: "9.9.9.9",
    record: "bb.example.com",
    previous: "8.8.8.8",
    message: "record ABC updated"
});
let syncResult: CloudflareDdnsSyncResult = successfulSyncResult();
let syncRejection: unknown = null;
let publicIpShouldReject = false;
let publicIpPromise: Promise<any> | null = null;
let syncPromise: Promise<CloudflareDdnsSyncResult> | null = null;

vi.mock("lib/apiClient", () => ({
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {
        request: vi.fn(async (_method: string, _path: string, patch: Record<string, unknown>) => {
            const canonical: Record<string, unknown> = {};
            if (Object.hasOwn(patch, "cloudflareDdnsEnabled")) {
                canonical.cloudflareDdnsEnabled = patch.cloudflareDdnsEnabled;
            }
            if (Object.hasOwn(patch, "cloudflareDdnsRecord")) {
                canonical.cloudflareDdnsRecord = patch.cloudflareDdnsRecord;
            }
            if (Object.hasOwn(patch, "cloudflareDdnsProxied")) {
                canonical.cloudflareDdnsProxied = patch.cloudflareDdnsProxied;
            }
            if (Object.hasOwn(patch, "cloudflareDdnsIntervalSeconds")) {
                canonical.cloudflareDdnsIntervalSeconds = patch.cloudflareDdnsIntervalSeconds;
            }
            // The canonical route deliberately omits cloudflareDdnsApiToken.
            return {
                ...SANITIZED_CONFIG_FIXTURE,
                cloudflareDdnsEnabled: true,
                ...canonical
            };
        })
    }
}));
vi.mock("lib/adminContractClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/adminContractClient")>();
    return {
        ...actual,
        adminContractClient: {
            ...actual.adminContractClient,
            getPublicIp: vi.fn(() => {
                if (publicIpPromise) return publicIpPromise;
                return publicIpShouldReject
                    ? Promise.reject(new Error("no network"))
                    : Promise.resolve({ ip: "1.2.3.4" });
            }),
            syncCloudflareDdns: vi.fn(() => {
                if (syncPromise) return syncPromise;
                return syncRejection === null ? Promise.resolve(syncResult) : Promise.reject(syncRejection);
            })
        }
    };
});
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { apiClient } from "lib/apiClient";
import { adminContractClient } from "lib/adminContractClient";
import { configItem } from "../../configContract";
import { setConfig } from "../../slices/ConfigSlice";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { CloudflareDdnsField } from "./CloudflareDdnsField";

const INTERVAL_ERROR = "Enter a whole number of seconds from 60 to 2,147,483. The saved interval was kept.";

/** The body of every config write, in order. */
const configWritePatches = () =>
    vi
        .mocked(apiClient.request)
        .mock.calls.filter(([method, path]) => method === "POST" && path === "/api/v1/admin/config")
        .map(([, , patch]) => patch);

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    syncResult = successfulSyncResult();
    syncRejection = null;
    publicIpShouldReject = false;
    publicIpPromise = null;
    syncPromise = null;
});

const enabledState = { config: { cloudflareDdnsEnabled: true } };
const configuredState = {
    config: { cloudflareDdnsEnabled: true, cloudflareDdnsRecord: "bb.example.com" }
};

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

describe("CloudflareDdnsField", () => {
    test("collapsed when disabled; shows the fetched public IP", async () => {
        renderWithProviders(<CloudflareDdnsField />);

        const enabledSwitch = screen.getByRole("switch", { name: /pointed at this server/i });
        expect(enabledSwitch).not.toBeChecked();
        expect(enabledSwitch).toHaveAccessibleDescription(/For a home \/ dynamic-IP server/i);
        expect(screen.queryByPlaceholderText(/Token scoped to Zone/i)).not.toBeInTheDocument();
        expect(await screen.findByText("Current public IP: 1.2.3.4")).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent("Current public IP: 1.2.3.4");
    });

    test("names the status region and keeps it busy until the public IP lookup settles", async () => {
        let resolvePublicIp!: (value: { ip: string }) => void;
        publicIpPromise = new Promise(resolve => {
            resolvePublicIp = resolve;
        });
        renderWithProviders(<CloudflareDdnsField />);
        const region = screen.getByRole("region", { name: "Cloudflare DDNS status and settings" });

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(screen.getByText("Current public IP: Checking…")).toBeInTheDocument();

        resolvePublicIp({ ip: "1.2.3.4" });
        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText("Current public IP: 1.2.3.4")).toBeInTheDocument();
    });

    test("keeps checking the public IP for as long as the lookup takes", async () => {
        vi.useFakeTimers();
        try {
            const lookup = deferred<{ ip: string }>();
            publicIpPromise = lookup.promise;
            renderWithProviders(<CloudflareDdnsField />);

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
            expect(screen.getByText("Current public IP: Checking…")).toBeInTheDocument();
            await act(async () => { lookup.resolve({ ip: "1.2.3.4" }); });
            expect(screen.getByText("Current public IP: 1.2.3.4")).toBeInTheDocument();
        } finally {
            vi.useRealTimers();
        }
    });

    test("shows Unavailable when the server knows no public address", async () => {
        publicIpPromise = Promise.resolve({ ip: null });
        renderWithProviders(<CloudflareDdnsField />);

        expect(await screen.findByText("Current public IP: Unavailable")).toBeInTheDocument();
    });

    test("omits the current-IP text when the public IP lookup fails", async () => {
        publicIpShouldReject = true;
        renderWithProviders(<CloudflareDdnsField />);

        // Let the rejected get-public-ip promise settle.
        await waitFor(() => expect(adminContractClient.getPublicIp).toHaveBeenCalledWith());
        expect(await screen.findByText("Current public IP: Unavailable")).toBeInTheDocument();
    });

    test("enabling the switch saves the config flag", async () => {
        renderWithProviders(<CloudflareDdnsField />);

        await userEvent.click(screen.getByRole("switch", { name: /pointed at this server/i }));

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsEnabled: true }
        );
    });

    test("reveals the config fields when enabled", () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        expect(screen.getByLabelText("Cloudflare API token")).toHaveAccessibleDescription(
            /Stored tokens are never displayed/
        );
        expect(screen.getByLabelText("Cloudflare subdomain")).toHaveAccessibleDescription(
            /fully qualified hostname/
        );
        expect(screen.getByRole("button", { name: "Update DNS now" })).toBeInTheDocument();
    });

    test("saves the API token (trimmed) on blur", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const token = screen.getByLabelText("Cloudflare API token");
        await userEvent.type(token, "  secret-token  ");
        await userEvent.tab();

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsApiToken: "secret-token" }
        );
    });

    test("leaving the redacted token blank keeps the stored token", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const token = screen.getByLabelText("Cloudflare API token");
        token.focus();
        await userEvent.tab();

        expect(apiClient.request).not.toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsApiToken: "" }
        );
    });

    test("saves the subdomain record (trimmed) on blur", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const rec = screen.getByLabelText("Cloudflare subdomain");
        await userEvent.type(rec, "  bb.example.com  ");
        await userEvent.tab();

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsRecord: "bb.example.com" }
        );
    });

    test("disables a setting's control while it saves, and only that control", async () => {
        const defaultRequest = vi.mocked(apiClient.request).getMockImplementation();
        let finishSave!: () => void;
        const held = new Promise<void>(resolve => {
            finishSave = resolve;
        });
        vi.mocked(apiClient.request).mockImplementation(async (method, path, body) => {
            if (method === "POST" && path === "/api/v1/admin/config") await held;
            return defaultRequest?.(method, path, body);
        });
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });
        const rec = screen.getByLabelText("Cloudflare subdomain");

        await userEvent.type(rec, "bb.example.com");
        await userEvent.tab();

        await waitFor(() => expect(rec).toBeDisabled());
        expect(screen.getByLabelText("Cloudflare API token")).toBeEnabled();
        expect(screen.getByLabelText("Proxy through Cloudflare")).toBeEnabled();
        finishSave();
        await waitFor(() => expect(rec).toBeEnabled());
    });

    test("leaving the unchanged subdomain saves nothing", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");

        await userEvent.click(screen.getByLabelText("Cloudflare subdomain"));
        await userEvent.tab();

        expect(configWritePatches()).toEqual([]);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("uses a native number input for the interval, saves it on blur, and refuses invalid values", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const intervalInput = screen.getByRole("spinbutton", { name: "Check every (seconds)" });
        expect(intervalInput).toHaveAttribute("min", "60");
        expect(intervalInput).toHaveAttribute("max", "2147483");
        expect(intervalInput).toHaveAttribute("step", "1");

        fireEvent.change(intervalInput, { target: { value: "120" } });
        fireEvent.blur(intervalInput);
        await waitFor(() => expect(configWritePatches()).toEqual([{ cloudflareDdnsIntervalSeconds: 120 }]));
        await waitFor(() => expect(intervalInput).toHaveValue(120));

        // Out-of-range and non-whole values are refused, never clamped: no write, saved value back.
        for (const value of ["59", "60.5", "-1", "2147484"]) {
            fireEvent.change(intervalInput, { target: { value } });
            fireEvent.blur(intervalInput);
            expect(intervalInput).toHaveValue(120);
            expect(screen.getByRole("alert")).toHaveTextContent(INTERVAL_ERROR);
            expect(intervalInput).toHaveAccessibleDescription(INTERVAL_ERROR);
        }
        expect(configWritePatches()).toHaveLength(1);

        fireEvent.change(intervalInput, { target: { value: "2147483" } });
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        fireEvent.blur(intervalInput);
        await waitFor(() => expect(configWritePatches()).toEqual([
            { cloudflareDdnsIntervalSeconds: 120 },
            { cloudflareDdnsIntervalSeconds: 2147483 }
        ]));
        expect(intervalInput).toHaveValue(2147483);
    });

    test("the interval saves exactly the typed value once, when the box is left", async () => {
        renderWithProviders(<CloudflareDdnsField />, {
            preloadedState: { config: { ...configuredState.config, cloudflareDdnsIntervalSeconds: 600 } }
        });
        const intervalInput = screen.getByRole("spinbutton", { name: "Check every (seconds)" });
        expect(intervalInput).toHaveValue(600);

        await userEvent.clear(intervalInput);
        expect(intervalInput).toHaveValue(null);
        await userEvent.type(intervalInput, "900");
        expect(intervalInput).toHaveValue(900);
        expect(configWritePatches()).toEqual([]);

        await userEvent.tab();
        await waitFor(() => expect(configWritePatches()).toEqual([{ cloudflareDdnsIntervalSeconds: 900 }]));
        expect(intervalInput).toHaveValue(900);
    });

    test.each(["", "0", "59"])("leaving the interval as %j saves nothing and keeps the saved interval", async typed => {
        renderWithProviders(<CloudflareDdnsField />, {
            preloadedState: { config: { ...configuredState.config, cloudflareDdnsIntervalSeconds: 600 } }
        });
        const intervalInput = screen.getByRole("spinbutton", { name: "Check every (seconds)" });

        await userEvent.clear(intervalInput);
        if (typed !== "") await userEvent.type(intervalInput, typed);
        await userEvent.tab();

        expect(intervalInput).toHaveValue(600);
        expect(screen.getByRole("alert")).toHaveTextContent(INTERVAL_ERROR);
        expect(configWritePatches()).toEqual([]);
    });

    test("after an unconfirmed interval write, leaving the unchanged box re-saves it", async () => {
        renderWithProviders(<CloudflareDdnsField />, {
            preloadedState: {
                config: { ...configuredState.config, cloudflareDdnsIntervalSeconds: 600 },
                configMutations: { cloudflareDdnsIntervalSeconds: { status: "failed", error: null } }
            }
        });
        const intervalInput = screen.getByRole("spinbutton", { name: "Check every (seconds)" });

        await userEvent.click(intervalInput);
        await userEvent.tab();

        await waitFor(() => expect(configWritePatches()).toEqual([{ cloudflareDdnsIntervalSeconds: 600 }]));
    });

    test("toggling the proxied switch saves it", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const proxiedSwitch = screen.getByRole("switch", { name: /Proxy through Cloudflare/i });
        expect(proxiedSwitch).toHaveAccessibleDescription(/Leave the proxy off/i);
        await userEvent.click(proxiedSwitch);

        expect(apiClient.request).toHaveBeenCalledWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsProxied: true }
        );
    });

    test("a successful manual sync shows a success toast", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        syncPromise = request.promise;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");
        const region = screen.getByRole("region", { name: "Cloudflare DDNS status and settings" });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        expect(region).toHaveAttribute("aria-busy", "true");

        request.resolve(syncResult);

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "record ABC updated" })
            )
        );
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledExactlyOnceWith();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(screen.getByText("record ABC updated")).toBeInTheDocument();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("a completed sync IP wins over an older public-IP lookup", async () => {
        let resolvePublicIp!: (value: { ip: string }) => void;
        publicIpPromise = new Promise(resolve => {
            resolvePublicIp = resolve;
        });
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });

        expect(screen.getByText("Current public IP: Checking…")).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalled());

        resolvePublicIp({ ip: "1.2.3.4" });
        await waitFor(() => expect(screen.getByRole("region", { name: "Cloudflare DDNS status and settings" }))
            .toHaveAttribute("aria-busy", "false"));
        expect(screen.getByText("Current public IP: 9.9.9.9")).toBeInTheDocument();
        expect(screen.queryByText("Current public IP: 1.2.3.4")).not.toBeInTheDocument();
    });

    test("a completed sync IP ends visible loading when the older public-IP lookup hangs", async () => {
        const publicIpRequest = deferred<{ ip: string }>();
        publicIpPromise = publicIpRequest.promise;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        const region = screen.getByRole("region", { name: "Cloudflare DDNS status and settings" });

        expect(region).toHaveAttribute("aria-busy", "true");
        fireEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
        expect(screen.getByText("Current public IP: 9.9.9.9")).toBeInTheDocument();
        expect(screen.queryByText("Current public IP: Checking…")).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
    });

    test("manual sync associates a missing-subdomain error and focuses that field", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        const record = screen.getByLabelText("Cloudflare subdomain");
        const error = screen.getByRole("alert");
        expect(error).toHaveTextContent("Enter the Cloudflare subdomain to update.");
        expect(record).toHaveAttribute("aria-invalid", "true");
        expect(record).toHaveAccessibleDescription(/Enter the Cloudflare subdomain to update\./);
        expect(record).toHaveFocus();
        expect(adminContractClient.syncCloudflareDdns).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("a failed manual sync shows an error toast", async () => {
        const reviewedMessage =
            "Cloudflare DDNS request failed; operation=zone_lookup; status=403; code=HTTP_ERROR";
        syncResult = { ok: false, changed: false, message: reviewedMessage };
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: reviewedMessage })
            )
        );
    });

    test.each([
        new Error("DDNS_REJECTION_CANARY /Users/alice/.cloudflare token=private"),
        "DDNS_REJECTION_STRING_CANARY token=private"
    ])("an untrusted manual sync rejection uses fixed guidance", async rejection => {
        const rawDetail = rejection instanceof Error ? rejection.message : rejection;
        syncRejection = rejection;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: "DNS sync outcome could not be confirmed. The record may already have changed. Check Cloudflare before trying again."
                })
            )
        );
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledExactlyOnceWith();
        expect(screen.getByText(
            "DNS sync outcome could not be confirmed. The record may already have changed. Check Cloudflare before trying again."
        )).toBeInTheDocument();
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
        expect(document.body.textContent).not.toContain(rawDetail);
    });

    test("admits only one manual sync for two same-turn activations", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        syncPromise = request.promise;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");
        const button = screen.getByRole("button", { name: "Update DNS now" });

        act(() => {
            fireEvent.click(button);
            fireEvent.click(button);
        });

        await waitFor(() =>
            expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledExactlyOnceWith()
        );
        expect(button).toBeDisabled();
        expect(screen.getByRole("region", { name: "Cloudflare DDNS status and settings" }))
            .toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent("DNS update in progress…");

        await act(async () => {
            request.resolve(syncResult);
            await request.promise;
        });
        await waitFor(() => expect(button).toBeEnabled());
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
    });

    test("keeps a pending manual sync single-flight across an unmount and remount", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        syncPromise = request.promise;
        const first = renderWithProviders(
            <CloudflareDdnsField />,
            { preloadedState: configuredState }
        );
        await screen.findByText("Current public IP: 1.2.3.4");
        fireEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        await waitFor(() =>
            expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledExactlyOnceWith()
        );
        first.unmount();

        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        const inheritedButton = screen.getByRole("button", { name: "Update DNS now" });
        expect(inheritedButton).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent("DNS update in progress…");
        fireEvent.click(inheritedButton);
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1);

        await act(async () => {
            request.resolve(syncResult);
            await request.promise;
        });
        await waitFor(() => expect(inheritedButton).toBeEnabled());
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        expect(screen.getByText("record ABC updated")).toBeInTheDocument();
    });

    test("adopts a sync admitted after render but before effects and settles both observers", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        syncPromise = request.promise;
        const StartSyncBeforePassiveEffects = (): null => {
            React.useLayoutEffect(() => {
                fireEvent.click(screen.getAllByRole("button", { name: "Update DNS now" })[0]);
            }, []);
            return null;
        };

        renderWithProviders(
            <>
                <CloudflareDdnsField />
                <CloudflareDdnsField />
                <StartSyncBeforePassiveEffects />
            </>,
            { preloadedState: configuredState }
        );
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1));

        const buttons = screen.getAllByRole("button", { name: "Update DNS now" });
        expect(buttons).toHaveLength(2);
        expect(buttons.every(button => button.hasAttribute("disabled"))).toBe(true);

        await act(async () => {
            request.resolve(syncResult);
            await request.promise;
        });

        await waitFor(() => expect(buttons.every(button => !button.hasAttribute("disabled"))).toBe(true));
        expect(screen.getAllByText("record ABC updated")).toHaveLength(2);
        expect(screen.queryByText("DNS update in progress…")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1);
    });

    test("adopts a sync result that settled while no field was mounted", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        syncPromise = request.promise;
        const first = renderWithProviders(
            <CloudflareDdnsField />,
            { preloadedState: configuredState }
        );
        await screen.findByText("Current public IP: 1.2.3.4");
        fireEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1));
        first.unmount();

        await act(async () => {
            request.resolve(syncResult);
            await request.promise;
        });
        expect(showSuccessToast).not.toHaveBeenCalled();

        const freshPublicIp = deferred<{ ip: string }>();
        publicIpPromise = freshPublicIp.promise;
        renderWithProviders(
            <React.StrictMode><CloudflareDdnsField /></React.StrictMode>,
            { preloadedState: configuredState }
        );
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
        expect(screen.getByText("record ABC updated")).toBeInTheDocument();
        expect(screen.getByText("Current public IP: Checking…")).toBeInTheDocument();

        await act(async () => {
            freshPublicIp.resolve({ ip: "1.2.3.4" });
            await freshPublicIp.promise;
        });
        expect(await screen.findByText("Current public IP: 1.2.3.4")).toBeInTheDocument();
        expect(screen.queryByText("Current public IP: 9.9.9.9")).not.toBeInTheDocument();
    });

    test("adopts a private-safe rejection after remount and admits one retry", async () => {
        const request = deferred<CloudflareDdnsSyncResult>();
        const rawDetail = "PRIVATE_UNMOUNTED_DDNS_CANARY token=secret";
        syncPromise = request.promise;
        const first = renderWithProviders(
            <CloudflareDdnsField />,
            { preloadedState: configuredState }
        );
        await screen.findByText("Current public IP: 1.2.3.4");
        fireEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1));
        first.unmount();

        await act(async () => {
            request.reject(new Error(rawDetail));
            await request.promise.catch(() => undefined);
        });
        renderWithProviders(
            <React.StrictMode><CloudflareDdnsField /></React.StrictMode>,
            { preloadedState: configuredState }
        );

        const guidance =
            "DNS sync outcome could not be confirmed. The record may already have changed. Check Cloudflare before trying again.";
        expect(await screen.findByText(guidance)).toBeInTheDocument();
        expect(showErrorToast).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(vi.mocked(showErrorToast).mock.calls)).not.toContain(rawDetail);
        expect(document.body).not.toHaveTextContent(rawDetail);
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1);

        syncPromise = null;
        fireEvent.click(screen.getByRole("button", { name: "Update DNS now" }));
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("a second click during an unconfirmed sync sends nothing, and one retry goes out after it ends", async () => {
        const firstRequest = deferred<CloudflareDdnsSyncResult>();
        syncPromise = firstRequest.promise;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");
        const button = screen.getByRole("button", { name: "Update DNS now" });
        fireEvent.click(button);
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1));

        fireEvent.click(button);
        expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(1);
        await act(async () => {
            firstRequest.reject(new Error("PRIVATE_DDNS_RETRY_CANARY token=secret"));
            await firstRequest.promise.catch(() => undefined);
        });
        await waitFor(() => expect(button).toBeEnabled());
        expect(document.body).not.toHaveTextContent("PRIVATE_DDNS_RETRY_CANARY");

        syncPromise = null;
        syncRejection = null;
        fireEvent.click(button);
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(showSuccessToast).toHaveBeenCalledTimes(1));
    });

    test("blocks manual sync while a Cloudflare config write is pending", () => {
        renderWithProviders(<CloudflareDdnsField />, {
            preloadedState: {
                ...configuredState,
                configMutations: {
                    cloudflareDdnsRecord: { status: "pending", error: null }
                }
            }
        });

        const button = screen.getByRole("button", { name: "Update DNS now" });
        expect(button).toBeDisabled();
        expect(screen.getByRole("region", { name: "Cloudflare DDNS status and settings" }))
            .toHaveAttribute("aria-busy", "true");
        expect(screen.getByRole("status")).toHaveTextContent(
            "Finish editing and wait for the Cloudflare settings to save before updating DNS."
        );
        fireEvent.click(button);
        expect(adminContractClient.syncCloudflareDdns).not.toHaveBeenCalled();
    });

    test("blocks a same-turn sync until the new Cloudflare config is confirmed", async () => {
        const configRequest = deferred<any>();
        vi.mocked(apiClient.request).mockImplementationOnce(() => configRequest.promise);
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");
        const proxiedSwitch = screen.getByRole("switch", { name: /Proxy through Cloudflare/i });
        const button = screen.getByRole("button", { name: "Update DNS now" });

        act(() => {
            fireEvent.click(proxiedSwitch);
            fireEvent.click(button);
        });

        expect(adminContractClient.syncCloudflareDdns).not.toHaveBeenCalled();
        expect(button).toBeDisabled();
        expect(screen.getByRole("status")).toHaveTextContent(
            "Finish editing and wait for the Cloudflare settings to save before updating DNS."
        );
        await waitFor(() => expect(apiClient.request).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/config",
            { cloudflareDdnsProxied: true }
        ));

        await act(async () => {
            configRequest.resolve({
                ...SANITIZED_CONFIG_FIXTURE,
                cloudflareDdnsEnabled: true,
                cloudflareDdnsRecord: "bb.example.com",
                cloudflareDdnsProxied: true
            });
            await configRequest.promise;
        });
        await waitFor(() => expect(button).toBeEnabled());

        fireEvent.click(button);
        await waitFor(() => expect(adminContractClient.syncCloudflareDdns).toHaveBeenCalledExactlyOnceWith());
    });

    test("a sync in the same event as a Cloudflare settings save sends nothing", async () => {
        vi.mocked(apiClient.request).mockImplementationOnce(() => new Promise(() => undefined));
        const { store } = renderWithProviders(<CloudflareDdnsField />, { preloadedState: configuredState });
        await screen.findByText("Current public IP: 1.2.3.4");
        const button = screen.getByRole("button", { name: "Update DNS now" });

        // One event, no render in between: the click handler still sees the field as before the save.
        act(() => {
            store.dispatch(setConfig(configItem("cloudflareDdnsProxied", true)));
            button.click();
        });
        expect(configWritePatches()).toEqual([{ cloudflareDdnsProxied: true }]);
        expect(adminContractClient.syncCloudflareDdns).not.toHaveBeenCalled();
        expect(button).toBeDisabled();
    });

    test("blocks sync after an unconfirmed Cloudflare config write without reflecting its error", () => {
        renderWithProviders(<CloudflareDdnsField />, {
            preloadedState: {
                ...configuredState,
                configMutations: {
                    cloudflareDdnsRecord: {
                        status: "failed",
                        error: "PRIVATE_CONFIG_REJECTION_CANARY token=secret"
                    }
                }
            }
        });

        const button = screen.getByRole("button", { name: "Update DNS now" });
        expect(button).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent(
            "A Cloudflare setting update could not be confirmed. Retry or reload these settings before updating DNS."
        );
        expect(document.body).not.toHaveTextContent("PRIVATE_CONFIG_REJECTION_CANARY");
        fireEvent.click(button);
        expect(adminContractClient.syncCloudflareDdns).not.toHaveBeenCalled();
    });
});
