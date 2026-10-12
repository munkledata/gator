import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { SANITIZED_CONFIG_FIXTURE, type ConfigSnapshotResult } from "@bluebubbles/admin-contract";
import { act, fireEvent, renderWithProviders, screen, userEvent, cleanup, waitFor } from "../../../test/testUtils";

const { mockGetConfigSnapshot } = vi.hoisted(() => ({ mockGetConfigSnapshot: vi.fn() }));

// ConfigSlice's setConfig reducer fires invoke; the dialogs' save flows go through IpcUtils.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable: vi.fn(() => true),
    apiClient: {}
}));
vi.mock("../../capabilities", () => ({
    useCapability: vi.fn(() => ({
        status: "ready",
        capability: { availability: "available" },
        available: true
    }))
}));
// These tests send no live config event, so a confirmed mode change is shown after the
// versioned reread of the daemon's config.
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: { getConfigSnapshot: mockGetConfigSnapshot }
}));
vi.mock("app/utils/IpcUtils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("app/utils/IpcUtils")>()),
    // The real activateZrokProfile waits for the saved selection to be confirmed before it
    // starts Zrok, so these mocks wait for that confirmation too.
    activateZrokProfile: vi.fn().mockImplementation(async (onSelectionSaved?: () => void | Promise<void>) => {
        await onSelectionSaved?.();
        return {
            running: true,
            url: "https://share.example.test",
            available: true,
            readiness: "ready"
        };
    }),
    activateLan: vi.fn().mockResolvedValue({
        success: true,
        serverAddress: "http://192.168.1.2:1234",
        proxyService: "lan-url",
        tunnelProvider: "none",
        restartRequired: true
    }),
    updateConfig: vi.fn().mockResolvedValue({ proxy_service: "lan-url" })
}));
vi.mock("../../utils/GenericUtils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../utils/GenericUtils")>()),
    copyToClipboard: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { activateLan, activateZrokProfile, updateConfig, ZrokActivationError } from "app/utils/IpcUtils";
import { copyToClipboard } from "../../utils/GenericUtils";
import { initialBootstrapState } from "../../bootstrap";
import { ProxySetupField } from "./ProxySetupField";

const resolveUncheckedConfigUpdateOnce = (value: unknown): void => {
    vi.mocked(updateConfig).mockResolvedValueOnce(
        value as Awaited<ReturnType<typeof updateConfig>>
    );
};

// The two embedded dialogs make this file's import graph heavy; first-render tests
// can exceed the default 5s under load (same as the modal tests — see D4 notes).
vi.setConfig({ testTimeout: 15_000 });

// One daemon boot ("generation"). Each boot numbers its saved config changes 1, 2, 3, ...
const GEN_A = "11111111-1111-4111-8111-111111111111";

// Like a running dashboard: revision 1 of generation A is the accepted config.
const versionedBootstrap = () => ({
    ...initialBootstrapState,
    configAuthorityMode: "versioned" as const,
    configAuthority: { generation: GEN_A, revision: 1 }
});

// The reread after a mode change finds the daemon's config with that change saved as revision 2.
const answerConfigRereadWith = (saved: Partial<ConfigSnapshotResult["config"]>): void => {
    mockGetConfigSnapshot.mockResolvedValue({
        authority: { generation: GEN_A, revision: 2 },
        config: { ...SANITIZED_CONFIG_FIXTURE, ...saved }
    });
};
const SAVED_LAN_URL = {
    proxyService: "lan-url",
    serverAddress: "http://192.168.1.2:1234",
    tunnelProvider: "none"
} as const;
const SAVED_ZROK = { proxyService: "Zrok", tunnelProvider: "zrok" } as const;

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    answerConfigRereadWith(SAVED_LAN_URL);
    vi.mocked(activateZrokProfile).mockImplementation(async (onSelectionSaved?: () => void | Promise<void>) => {
        await onSelectionSaved?.();
        return {
            running: true,
            url: "https://share.example.test",
            available: true,
            readiness: "ready"
        };
    });
    vi.mocked(activateLan).mockResolvedValue({
        success: true,
        serverAddress: "http://192.168.1.2:1234",
        proxyService: "lan-url",
        tunnelProvider: "none",
        restartRequired: true
    });
    vi.mocked(updateConfig).mockResolvedValue({ proxy_service: "lan-url" });
});

const withConfig = (config: Record<string, unknown>) => ({
    preloadedState: { bootstrap: versionedBootstrap(), config }
});
const LAN_SAVE_ERROR = (
    "Could not finish selecting LAN URL. Zrok may already be stopped; review the settings and try again."
);
const DYNAMIC_DNS_SAVE_ERROR = (
    "The Dynamic DNS address could not be confirmed and may already be saved. " +
    "Review the connection settings before trying again."
);

const deferred = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

describe("ProxySetupField", () => {
    test("starts unselected and renders the three connection modes, the address, and help text", () => {
        renderWithProviders(<ProxySetupField />, withConfig({ server_address: "http://10.0.0.5:1234" }));

        const select = screen.getByRole("combobox", { name: "Connection Mode" });
        const options = screen.getAllByRole("option").map(o => o.textContent);
        expect(options).toEqual([
            "Select a connection mode",
            "Zrok (manual enrollment required)",
            "Dynamic DNS / Custom URL",
            "LAN URL"
        ]);
        expect(select).toHaveValue("");
        expect(select).toHaveAccessibleDescription(
            "Choose how devices reach this server. LAN URL is limited to your local network. " +
            "Zrok and Dynamic DNS / Custom URL can make the server reachable from the internet. " +
            "Use a strong server password for any internet-accessible connection."
        );
        expect(screen.getByText(/Address: http:\/\/10\.0\.0\.5:1234/)).toHaveStyle({
            color: "var(--mantine-color-dark-1)",
            minWidth: "0",
            overflowWrap: "anywhere"
        });
        expect(screen.getByText(/LAN URL is limited to your local network/)).toBeInTheDocument();
        expect(screen.getByText(/Zrok and Dynamic DNS \/ Custom URL can make the server reachable from the internet/))
            .toBeInTheDocument();
        expect(screen.getByText(/Use a strong server password for any internet-accessible connection/))
            .toBeInTheDocument();
        expect(screen.queryByRole("combobox", { name: "Proxy Setup" })).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent("Select a proxy service to make your server internet-accessible");
        expect(document.body).not.toHaveTextContent("Without one selected");
    });

    test("associates custom help text with the named selector", () => {
        renderWithProviders(<ProxySetupField helpText="Choose how devices reach this server." />);

        expect(screen.getByRole("combobox", { name: "Connection Mode" })).toHaveAccessibleDescription(
            "Choose how devices reach this server."
        );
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

    test("choosing LAN URL makes one transition and shows only its confirmed result", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({}));

        const select = screen.getByRole("combobox", { name: "Connection Mode" });
        await userEvent.selectOptions(select, "lan-url");

        await waitFor(() => expect(select).toHaveValue("lan-url"));
        expect(activateLan).toHaveBeenCalledTimes(1);
        expect(updateConfig).not.toHaveBeenCalled();
        expect(screen.getByText("Address: http://192.168.1.2:1234")).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent(
            "Restart Gator before other devices connect using this LAN URL."
        );
        expect(invoke).not.toHaveBeenCalled();
    });

    test("LAN selection is single-flight and stays busy until the one route settles", async () => {
        const transition = deferred<Awaited<ReturnType<typeof activateLan>>>();
        vi.mocked(activateLan).mockReturnValueOnce(transition.promise);
        renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "zrok", server_address: "http://before.test:1234" })
        );
        const select = screen.getByRole("combobox", { name: "Connection Mode" }) as HTMLSelectElement;

        act(() => {
            select.value = "lan-url";
            select.dispatchEvent(new Event("change", { bubbles: true }));
            select.value = "lan-url";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(activateLan).toHaveBeenCalledTimes(1);
        expect(select).toBeDisabled();
        expect(select).toHaveValue("zrok");
        transition.resolve({
            success: true,
            serverAddress: "http://192.168.1.2:1234",
            proxyService: "lan-url",
            tunnelProvider: "none",
            restartRequired: true
        });
        await waitFor(() => expect(select).toBeEnabled());
        expect(select).toHaveValue("lan-url");
    });

    test("a failed transition keeps old local state, fixed partial guidance, and permits retry", async () => {
        const privateFailure = "/Users/example/private/LAN_TRANSITION_CANARY";
        vi.mocked(activateLan).mockRejectedValueOnce(new Error(privateFailure));
        const { container } = renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "zrok", server_address: "http://before.test:1234" })
        );
        const select = screen.getByRole("combobox", { name: "Connection Mode" });

        await userEvent.selectOptions(select, "lan-url");

        expect(await screen.findByRole("alert")).toHaveTextContent(LAN_SAVE_ERROR);
        expect(select).toHaveValue("zrok");
        expect(screen.getByText("Address: http://before.test:1234")).toBeInTheDocument();
        expect(container).not.toHaveTextContent(privateFailure);
        await userEvent.selectOptions(select, "lan-url");
        await waitFor(() => expect(select).toHaveValue("lan-url"));
        expect(activateLan).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("the authoritative LAN transition completes after the field unmounts", async () => {
        const transition = deferred<Awaited<ReturnType<typeof activateLan>>>();
        vi.mocked(activateLan).mockReturnValueOnce(transition.promise);
        const { store, unmount } = renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "zrok", server_address: "http://before.test:1234" })
        );
        await userEvent.selectOptions(screen.getByRole("combobox", { name: "Connection Mode" }), "lan-url");
        unmount();

        await act(async () => {
            transition.resolve({
                success: true,
                serverAddress: "http://192.168.1.2:1234",
                proxyService: "lan-url",
                tunnelProvider: "none",
                restartRequired: true
            });
            await transition.promise;
        });

        expect(store.getState().config).toMatchObject({
            proxy_service: "lan-url",
            server_address: "http://192.168.1.2:1234",
            tunnel_provider: "none"
        });
    });

    test("choosing Dynamic DNS opens the DNS dialog instead of saving", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "dynamic-dns");

        expect(await screen.findByText("Set Dynamic DNS / Custom URL")).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({ proxy_service: expect.anything() }));
    });

    test("returns focus to the connection-mode selector after cancelling its DNS dialog", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url" }));

        const select = screen.getByRole("combobox");
        select.focus();
        await userEvent.selectOptions(select, "dynamic-dns");
        const dialog = await screen.findByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(select).toHaveFocus());
    });

    test("saves Dynamic DNS atomically and keeps the dialog guarded until confirmation", async () => {
        answerConfigRereadWith({
            proxyService: "Dynamic DNS",
            serverAddress: "https://confirmed.example.test:1234"
        });
        let finishSave: (() => void) | undefined;
        vi.mocked(updateConfig).mockReturnValueOnce(
            new Promise<Awaited<ReturnType<typeof updateConfig>>>((resolve) => {
                finishSave = () => resolve({
                    proxy_service: "Dynamic DNS",
                    server_address: "https://confirmed.example.test:1234",
                    socket_port: 1234
                });
            })
        );
        renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "lan-url", server_address: "http://before.test:1234" })
        );

        const select = screen.getByRole("combobox", { name: "Connection Mode" });
        select.focus();
        await userEvent.selectOptions(select, "dynamic-dns");
        const dialog = await screen.findByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
        const input = screen.getByLabelText("Dynamic DNS / Custom URL");
        const save = screen.getByRole("button", { name: "Save" });
        const cancel = screen.getByRole("button", { name: "Cancel" });
        await userEvent.type(input, "https://confirmed.example.test:1234");

        fireEvent.click(save);
        fireEvent.click(save);

        expect(updateConfig).toHaveBeenCalledExactlyOnceWith({
            proxy_service: "Dynamic DNS",
            server_address: "https://confirmed.example.test:1234"
        });
        expect(screen.getByRole("group", { name: "Dynamic DNS actions" }))
            .toHaveAttribute("aria-busy", "true");
        expect(input).toBeDisabled();
        expect(save).toBeDisabled();
        expect(cancel).toBeDisabled();
        expect(select).toHaveValue("lan-url");
        expect(screen.getByText("Address: http://before.test:1234")).toBeInTheDocument();

        fireEvent.click(cancel);
        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        if (overlay) fireEvent.click(overlay);
        expect(dialog).toBeInTheDocument();
        expect(updateConfig).toHaveBeenCalledTimes(1);

        finishSave?.();

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(select).toHaveValue("dynamic-dns");
        expect(screen.getByText("Address: https://confirmed.example.test:1234")).toBeInTheDocument();
        await waitFor(() => expect(select).toHaveFocus());
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({
            proxy_service: "Dynamic DNS"
        }));
    });

    const accessorConfirmation = Object.defineProperty(
        { server_address: "https://requested.example.test:1234" },
        "proxy_service",
        {
            enumerable: true,
            get: () => "Dynamic DNS"
        }
    );
    const throwingDescriptorProxy = new Proxy(
        {
            proxy_service: "Dynamic DNS",
            server_address: "https://requested.example.test:1234"
        },
        {
            getOwnPropertyDescriptor: () => {
                throw new Error("PRIVATE_DESCRIPTOR_TRAP_CANARY");
            }
        }
    );

    test.each([
        ["missing proxy selection", { server_address: "https://requested.example.test:1234" }],
        ["missing server address", { proxy_service: "Dynamic DNS" }],
        ["contradicting proxy selection", {
            proxy_service: "lan-url",
            server_address: "https://requested.example.test:1234"
        }],
        ["contradicting server address", {
            proxy_service: "Dynamic DNS",
            server_address: "https://different.example.test:1234"
        }],
        ["malformed proxy selection", {
            proxy_service: 17,
            server_address: "https://requested.example.test:1234"
        }],
        ["malformed server address", {
            proxy_service: "Dynamic DNS",
            server_address: { url: "https://requested.example.test:1234" }
        }],
        ["accessor-backed proxy selection", accessorConfirmation],
        ["throwing descriptor proxy", throwingDescriptorProxy]
    ])("keeps the Dynamic DNS dialog open for a %s response", async (_case, response) => {
        // Exercise the runtime confirmation guard with values a typed caller cannot normally supply.
        resolveUncheckedConfigUpdateOnce(response);
        renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "lan-url", server_address: "http://before.test:1234" })
        );

        const select = screen.getByRole("combobox", { name: "Connection Mode" });
        await userEvent.selectOptions(select, "dynamic-dns");
        const dialog = await screen.findByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
        const input = screen.getByLabelText("Dynamic DNS / Custom URL");
        await userEvent.type(input, "https://requested.example.test:1234");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            DYNAMIC_DNS_SAVE_ERROR
        );
        expect(dialog).toBeInTheDocument();
        expect(input).toHaveValue("https://requested.example.test:1234");
        expect(select).toHaveValue("lan-url");
        expect(screen.getByText("Address: http://before.test:1234")).toBeInTheDocument();
        expect(updateConfig).toHaveBeenCalledExactlyOnceWith({
            proxy_service: "Dynamic DNS",
            server_address: "https://requested.example.test:1234"
        });
        expect(invoke).not.toHaveBeenCalled();
    });

    test("keeps a failed Dynamic DNS edit open with fixed focused guidance and allows retry", async () => {
        answerConfigRereadWith({
            proxyService: "Dynamic DNS",
            serverAddress: "https://retry.example.test:1234"
        });
        const privateFailure = "/Users/example/private/DYNAMIC_DNS_TOKEN_canary";
        vi.mocked(updateConfig)
            .mockRejectedValueOnce(new Error(privateFailure))
            .mockResolvedValueOnce({
                proxy_service: "Dynamic DNS",
                server_address: "https://retry.example.test:1234"
            });
        renderWithProviders(
            <ProxySetupField />,
            withConfig({ proxy_service: "lan-url", server_address: "http://before.test:1234" })
        );

        const select = screen.getByRole("combobox", { name: "Connection Mode" });
        await userEvent.selectOptions(select, "dynamic-dns");
        const dialog = await screen.findByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
        const input = screen.getByLabelText("Dynamic DNS / Custom URL");
        await userEvent.type(input, "https://retry.example.test:1234");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(DYNAMIC_DNS_SAVE_ERROR);
        expect(input).toHaveAccessibleDescription(DYNAMIC_DNS_SAVE_ERROR);
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(input).toHaveValue("https://retry.example.test:1234");
        await waitFor(() => expect(input).toHaveFocus());
        expect(dialog).toBeInTheDocument();
        expect(screen.getByRole("group", { name: "Dynamic DNS actions" }))
            .toHaveAttribute("aria-busy", "false");
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
        expect(select).toHaveValue("lan-url");
        expect(screen.getByText("Address: http://before.test:1234")).toBeInTheDocument();
        expect(document.body).not.toHaveTextContent(privateFailure);

        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(updateConfig).toHaveBeenCalledTimes(2);
        expect(updateConfig).toHaveBeenLastCalledWith({
            proxy_service: "Dynamic DNS",
            server_address: "https://retry.example.test:1234"
        });
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(select).toHaveValue("dynamic-dns");
        expect(screen.getByText("Address: https://retry.example.test:1234")).toBeInTheDocument();
        await waitFor(() => expect(select).toHaveFocus());
    });

    test("choosing Zrok requires confirmation before activating the enrolled profile", async () => {
        answerConfigRereadWith(SAVED_ZROK);
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");

        expect(await screen.findByText("Use an existing zrok enrollment")).toBeInTheDocument();
        expect(screen.getByText(/never requests or stores an enrollment token/))
            .toBeInTheDocument();
        expect(activateZrokProfile).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({ proxy_service: expect.anything() }));

        await userEvent.click(screen.getByRole("button", { name: "Use enrolled profile" }));

        expect(activateZrokProfile).toHaveBeenCalledTimes(1);
        expect(invoke).not.toHaveBeenCalledWith("set-config", expect.objectContaining({ zrok_token: expect.anything() }));
        expect(screen.getByRole("combobox")).toHaveValue("zrok");
        await waitFor(() => {
            expect(screen.queryByRole("dialog", { name: "Use an existing zrok enrollment" })).toBeNull();
        });
        await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
    });

    test("a post-save timeout keeps the truthful Zrok selection and open guidance", async () => {
        answerConfigRereadWith(SAVED_ZROK);
        vi.mocked(activateZrokProfile).mockImplementationOnce(async (onSelectionSaved?: () => void | Promise<void>) => {
            await onSelectionSaved?.();
            throw new ZrokActivationError("readiness_timeout");
        });
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url", tunnel_provider: "none" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");
        await userEvent.click(await screen.findByRole("button", { name: "Use enrolled profile" }));

        const dialog = await screen.findByRole("dialog", { name: "Use an existing zrok enrollment" });
        expect(dialog).toBeInTheDocument();
        expect(screen.getByRole("combobox")).toHaveValue("zrok");
        expect(screen.getByRole("alert")).toHaveTextContent(
            "was stopped. Zrok remains selected and will try again when Gator restarts."
        );
    });

    test("an unconfirmed post-save stop stays selected and warns that the tunnel may remain public", async () => {
        answerConfigRereadWith(SAVED_ZROK);
        vi.mocked(activateZrokProfile).mockImplementationOnce(async (onSelectionSaved?: () => void | Promise<void>) => {
            await onSelectionSaved?.();
            throw new ZrokActivationError("shutdown_unconfirmed");
        });
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url", tunnel_provider: "none" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");
        await userEvent.click(await screen.findByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent("may still be publicly reachable");
        expect(screen.getByRole("combobox")).toHaveValue("zrok");
        expect(screen.getByRole("dialog", { name: "Use an existing zrok enrollment" })).toBeInTheDocument();
    });

    test("a post-save start or native-confirmation failure keeps the saved selection visible", async () => {
        answerConfigRereadWith(SAVED_ZROK);
        vi.mocked(activateZrokProfile).mockImplementationOnce(async (onSelectionSaved?: () => void | Promise<void>) => {
            await onSelectionSaved?.();
            throw new ZrokActivationError("start_failed");
        });
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url", tunnel_provider: "none" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");
        await userEvent.click(await screen.findByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The saved Zrok selection may be active now or retry when Gator restarts."
        );
        expect(screen.getByRole("combobox")).toHaveValue("zrok");
        expect(screen.getByRole("dialog", { name: "Use an existing zrok enrollment" })).toBeInTheDocument();
    });

    test("a selection-save failure starts nothing and leaves the previous mode selected", async () => {
        vi.mocked(activateZrokProfile).mockRejectedValueOnce(new ZrokActivationError("selection_failed"));
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "lan-url", tunnel_provider: "none" }));

        await userEvent.selectOptions(screen.getByRole("combobox"), "zrok");
        await userEvent.click(await screen.findByRole("button", { name: "Use enrolled profile" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "The Zrok selection could not be confirmed and may already be saved."
        );
        expect(screen.getByRole("combobox")).toHaveValue("lan-url");
        expect(activateZrokProfile).toHaveBeenCalledTimes(1);
    });

    test("when Dynamic DNS is active, the edit icon reopens the DNS dialog", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "Dynamic DNS" }));

        await userEvent.click(screen.getByRole("button", { name: "Set address" }));

        expect(await screen.findByText("Set Dynamic DNS / Custom URL")).toBeInTheDocument();
    });

    test("returns focus to the exact address edit button after cancelling its DNS dialog", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ proxy_service: "Dynamic DNS" }));

        const edit = screen.getByRole("button", { name: "Set address" });
        edit.focus();
        await userEvent.keyboard("{Enter}");
        const dialog = await screen.findByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(edit).toHaveFocus());
    });

    test("the copy button copies the current address", async () => {
        renderWithProviders(<ProxySetupField />, withConfig({ server_address: "http://copy.me:1234" }));

        await userEvent.click(screen.getByRole("button", { name: "Copy address" }));

        expect(copyToClipboard).toHaveBeenCalledWith("http://copy.me:1234");
    });
});
