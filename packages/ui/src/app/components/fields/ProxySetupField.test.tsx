import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

// ConfigSlice's setConfig reducer fires invoke; the dialogs' save flows go through IpcUtils.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("app/utils/IpcUtils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("app/utils/IpcUtils")>()),
    saveLanUrl: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("../../utils/GenericUtils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/GenericUtils")>()),
    copyToClipboard: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { saveLanUrl } from "app/utils/IpcUtils";
import { copyToClipboard } from "../../utils/GenericUtils";
import { ProxySetupField } from "./ProxySetupField";

// The two embedded dialogs make this file's import graph heavy; first-render tests
// can exceed the default 5s under load (same as the modal tests — see D4 notes).
vi.setConfig({ testTimeout: 15_000 });

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
});

const withConfig = (config: Record<string, unknown>) => ({ preloadedState: { config } });

describe("ProxySetupField", () => {
    test("renders the three proxy options, the address, and help text", () => {
        renderWithProviders(<ProxySetupField />, withConfig({ server_address: "http://10.0.0.5:1234" }));

        const select = screen.getByRole("combobox");
        const options = screen.getAllByRole("option").map(o => o.textContent);
        expect(options).toEqual(["Zrok (Recommended)", "Dynamic DNS / Custom URL", "LAN URL"]);
        expect(select).toBeInTheDocument();
        expect(screen.getByText(/Address: http:\/\/10\.0\.0\.5:1234/)).toBeInTheDocument();
        expect(screen.getByText(/Select a proxy service/)).toBeInTheDocument();
    });

    test("showAddress=false hides the address row and copy button", () => {
        renderWithProviders(<ProxySetupField showAddress={false} />, withConfig({ server_address: "http://x" }));
        expect(screen.queryByText(/Address:/)).toBeNull();
        expect(screen.queryByRole("button", { name: "Copy address" })).toBeNull();
    });

    test("the select reflects the stored proxy_service (normalized to the option value)", () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "Dynamic DNS" }));
        expect(screen.getByRole("combobox")).toHaveValue("dynamic-dns");
    });

    test("choosing LAN URL saves proxy_service directly and stores the LAN address", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({}));

        await userEvent.selectOptions(screen.getByRole("combobox"), "lan-url");

        // Set DIRECTLY via setConfig (not the guarded onSelectChange) — see the source comment
        // about the walkthrough's Next gate on a fresh server.
        expect(invoke).toHaveBeenCalledWith("set-config", { proxy_service: "lan-url" });
        expect(saveLanUrl).toHaveBeenCalledTimes(1);
    });

    test("choosing Dynamic DNS opens the DNS dialog instead of saving", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({}));

        await userEvent.selectOptions(screen.getByRole("combobox"), "dynamic-dns");

        expect(await screen.findByText("Set Dynamic DNS / Custom URL")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({ proxy_service: expect.anything() }));
    });

    test("choosing Zrok opens the Zrok setup dialog instead of saving", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({}));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");

        expect(await screen.findByText("Register Your Zrok Account")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({ proxy_service: expect.anything() }));
    });

    test("when Dynamic DNS is active, the edit icon reopens the DNS dialog", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "Dynamic DNS" }));

        await userEvent.click(screen.getByRole("button", { name: "Set address" }));

        expect(await screen.findByText("Set Dynamic DNS / Custom URL")).toBeInTheDocument();
    });

    test("the copy button copies the current address", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ server_address: "http://copy.me:1234" }));

        await userEvent.click(screen.getByRole("button", { name: "Copy address" }));

        expect(copyToClipboard).toHaveBeenCalledWith("http://copy.me:1234");
    });
});
