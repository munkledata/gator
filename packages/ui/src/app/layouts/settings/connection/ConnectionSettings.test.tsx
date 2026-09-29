import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, renderWithProviders, screen, userEvent, waitFor } from "../../../../test/testUtils";

vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

vi.mock("../../../components/fields/ProxySetupField", () => ({
    ProxySetupField: () => <div>Proxy setup field</div>
}));
vi.mock("../../../components/fields/ServerPasswordField", () => ({
    ServerPasswordField: () => <div>Server password field</div>
}));
vi.mock("../../../components/fields/LocalPortField", () => ({
    LocalPortField: () => <div>Local port field</div>
}));
vi.mock("../../../components/fields/TlsField", () => ({
    TlsField: () => <div>TLS settings fields</div>
}));
vi.mock("app/components/fields/ZrokDisableField", () => ({
    ZrokDisableField: () => <div>Zrok disable field</div>
}));
vi.mock("app/components/fields/CloudflareDdnsField", () => ({
    CloudflareDdnsField: () => <div>Cloudflare DDNS field</div>
}));

import { ConnectionSettings } from "./ConnectionSettings";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

describe("ConnectionSettings", () => {
    test("exposes its information and TLS disclosure controls as named native buttons", () => {
        renderWithProviders(<ConnectionSettings />);

        const infoButton = screen.getByRole("button", { name: "About connection settings" });
        expect(infoButton.tagName).toBe("BUTTON");
        expect(infoButton).toHaveAttribute("type", "button");
        expect(infoButton.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(infoButton.querySelector("svg")).toHaveAttribute("focusable", "false");

        const tlsButton = screen.getByRole("button", { name: "TLS / HTTPS" });
        expect(tlsButton.tagName).toBe("BUTTON");
        expect(tlsButton).toHaveAttribute("type", "button");
        expect(tlsButton).toHaveAttribute("aria-expanded", "false");
    });

    test("opens the information popover with both Enter and Space", async () => {
        renderWithProviders(<ConnectionSettings />);

        const infoButton = screen.getByRole("button", { name: "About connection settings" });
        infoButton.focus();
        await userEvent.keyboard("{Enter}");
        const informationDialog = await screen.findByRole("dialog", { name: "About connection settings" });
        expect(await screen.findByText(/determine how your clients will connect to the server/i)).toBeInTheDocument();

        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(informationDialog).not.toBeInTheDocument());
        await waitFor(() => expect(infoButton).toHaveFocus());

        await userEvent.keyboard(" ");
        expect(await screen.findByText(/determine how your clients will connect to the server/i)).toBeInTheDocument();
    });

    test("toggles the TLS accordion with native keyboard activation", async () => {
        renderWithProviders(<ConnectionSettings />);

        const tlsButton = screen.getByRole("button", { name: "TLS / HTTPS" });
        tlsButton.focus();
        await userEvent.keyboard(" ");
        expect(tlsButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Enter}");
        expect(tlsButton).toHaveAttribute("aria-expanded", "false");
    });

    test("shows only public-share guidance and the disable control for zrok", () => {
        const { unmount } = renderWithProviders(<ConnectionSettings />, {
            preloadedState: { config: { proxy_service: "zrok" } }
        });

        expect(screen.getByText(/Zrok uses the v2 profile already enrolled on this Mac/)).toBeInTheDocument();
        expect(screen.getByText(/Gator creates open public shares only/)).toBeInTheDocument();
        expect(screen.getByText(/provider-assigned URL is.*not reserved.*may change/s)).toBeInTheDocument();
        expect(screen.getByText(/never requests or stores an enrollment token/)).toBeInTheDocument();
        expect(screen.getByText(/does not alter names in your profile/)).toBeInTheDocument();
        expect(screen.queryByRole("checkbox", { name: /reserved/i })).not.toBeInTheDocument();
        expect(screen.queryByRole("textbox", { name: /reserved/i })).not.toBeInTheDocument();
        expect(screen.getByText("Zrok disable field")).toBeInTheDocument();
        expect(screen.queryByText("Cloudflare DDNS field")).not.toBeInTheDocument();

        unmount();
        renderWithProviders(<ConnectionSettings />, {
            preloadedState: { config: { proxy_service: "dynamic-dns" } }
        });

        expect(screen.getByText("Cloudflare DDNS field")).toBeInTheDocument();
        expect(screen.queryByText(/Zrok uses the v2 profile already enrolled on this Mac/)).not.toBeInTheDocument();
    });
});
