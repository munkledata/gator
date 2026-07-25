import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

// A shared invoke stub whose per-channel behavior tests tweak via these mutables.
let syncResult: any = { ok: true, ip: "9.9.9.9", message: "record ABC updated" };
let syncShouldThrow = false;
let publicIpShouldReject = false;

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn((channel: string) => {
        if (channel === "get-public-ip") {
            return publicIpShouldReject
                ? Promise.reject(new Error("no network"))
                : Promise.resolve({ ip: "1.2.3.4" });
        }
        if (channel === "cloudflare-ddns-sync-now") {
            return syncShouldThrow ? Promise.reject(new Error("boom")) : Promise.resolve(syncResult);
        }
        return Promise.resolve(undefined); // set-config
    }),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { showSuccessToast, showErrorToast } from "../../utils/ToastUtils";
import { CloudflareDdnsField } from "./CloudflareDdnsField";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    syncResult = { ok: true, ip: "9.9.9.9", message: "record ABC updated" };
    syncShouldThrow = false;
    publicIpShouldReject = false;
});

const enabledState = { config: { cloudflare_ddns_enabled: true } };

describe("CloudflareDdnsField", () => {
    test("collapsed when disabled; shows the fetched public IP", async () => {
        renderWithProviders(<CloudflareDdnsField />);

        expect(screen.getByRole("switch", { name: /pointed at this server/i })).not.toBeChecked();
        expect(screen.queryByPlaceholderText(/Token scoped to Zone/i)).not.toBeInTheDocument();
        expect(await screen.findByText(/currently 1\.2\.3\.4/)).toBeInTheDocument();
    });

    test("omits the current-IP text when the public IP lookup fails", async () => {
        publicIpShouldReject = true;
        renderWithProviders(<CloudflareDdnsField />);

        // Let the rejected get-public-ip promise settle.
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("get-public-ip"));
        expect(screen.queryByText(/currently/)).not.toBeInTheDocument();
    });

    test("enabling the switch saves the config flag", async () => {
        renderWithProviders(<CloudflareDdnsField />);

        await userEvent.click(screen.getByRole("switch", { name: /pointed at this server/i }));

        expect(invoke).toHaveBeenCalledWith("set-config", { cloudflare_ddns_enabled: true });
    });

    test("reveals the config fields when enabled", () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        expect(screen.getByPlaceholderText("Token scoped to Zone · DNS · Edit")).toBeInTheDocument();
        expect(screen.getByPlaceholderText("bb.example.com")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Update DNS now" })).toBeInTheDocument();
    });

    test("saves the API token (trimmed) on blur", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const token = screen.getByPlaceholderText("Token scoped to Zone · DNS · Edit");
        await userEvent.type(token, "  secret-token  ");
        await userEvent.tab();

        expect(invoke).toHaveBeenCalledWith("set-config", { cloudflare_ddns_api_token: "secret-token" });
    });

    test("saves the subdomain record (trimmed) on blur", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        const rec = screen.getByPlaceholderText("bb.example.com");
        await userEvent.type(rec, "  bb.example.com  ");
        await userEvent.tab();

        expect(invoke).toHaveBeenCalledWith("set-config", { cloudflare_ddns_record: "bb.example.com" });
    });

    test("toggling the proxied switch saves it", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("switch", { name: /Proxy through Cloudflare/i }));

        expect(invoke).toHaveBeenCalledWith("set-config", { cloudflare_ddns_proxied: true });
    });

    test("a successful manual sync shows a success toast", async () => {
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() =>
            expect(showSuccessToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "record ABC updated" })
            )
        );
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("a failed manual sync shows an error toast", async () => {
        syncResult = { ok: false, message: "zone not found" };
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "zone not found" })
            )
        );
    });

    test("a thrown manual sync error shows an error toast", async () => {
        syncShouldThrow = true;
        renderWithProviders(<CloudflareDdnsField />, { preloadedState: enabledState });

        await userEvent.click(screen.getByRole("button", { name: "Update DNS now" }));

        await waitFor(() =>
            expect(showErrorToast).toHaveBeenCalledWith(
                expect.objectContaining({ description: "boom" })
            )
        );
    });
});
