import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, renderWithProviders, screen, userEvent, waitFor, cleanup } from "../../../test/testUtils";

// The confirmed local mirror must never trigger the config-persistence listener.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue({ success: true }),
    isAdminRouteBridgeAvailable: vi.fn(() => true),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../../capabilities", () => ({
    useCapability: vi.fn(() => ({
        status: "ready",
        capability: { availability: "available" },
        available: true
    }))
}));
vi.mock("app/utils/IpcUtils", () => ({
    activateLan: vi.fn()
}));
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

import { invoke } from "lib/apiClient";
import { activateLan } from "app/utils/IpcUtils";
import { useAppSelector } from "app/hooks";
import { showSuccessToast } from "../../utils/ToastUtils";
import { initialBootstrapState } from "../../bootstrap";
import { ProxySetupField } from "./ProxySetupField";
import { ZrokDisableField } from "./ZrokDisableField";

const activateLanMock = vi.mocked(activateLan);
const invokeMock = vi.mocked(invoke);

const initialConfig = {
    tunnel_provider: "zrok" as const,
    server_address: "https://old.example.test",
    proxy_service: "Zrok"
};
const partialOutcomeError =
    "The switch to LAN URL mode could not be confirmed. Zrok may already be stopped. " +
    "Review the settings before trying again.";
const successResult = {
    success: true as const,
    serverAddress: "http://192.168.1.5:1234",
    proxyService: "lan-url" as const,
    tunnelProvider: "none" as const,
    restartRequired: true as const
};
const legacyBootstrap = () => ({
    ...initialBootstrapState,
    configAuthorityMode: "legacy" as const,
    configLegacyCompatibilityConfirmed: true,
    configAuthorityRereadInFlight: false,
    configRevision: 0
});

// Like ConnectionSettings: the Connection Mode select stays on the page, and the Zrok field
// is shown only while Zrok is the saved connection mode.
const ConnectionModeWithZrokField = () => {
    const zrokSelected = useAppSelector(state => state.config.proxy_service === "Zrok");
    return (
        <>
            <ProxySetupField />
            {zrokSelected ? <ZrokDisableField /> : null}
        </>
    );
};

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    activateLanMock.mockReset().mockResolvedValue(successResult);
    invokeMock.mockReset().mockResolvedValue({ success: true });
});

describe("ZrokDisableField", () => {
    test("renders the label, disable button, and default help text", () => {
        const { container } = renderWithProviders(<ZrokDisableField />);

        expect(screen.getByRole("group", { name: "Zrok Management" })).toBeInTheDocument();
        expect(container.querySelector('label[for="zrok_disable"]')).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disable Zrok" })).toHaveAccessibleDescription(
            "Stop Gator's current share. Clean up the local profile and any old remote reservation separately."
        );
        expect(screen.getByText(/Clean up the local profile and any old remote reservation separately/)).toBeInTheDocument();
    });

    test("renders custom help text", () => {
        renderWithProviders(<ZrokDisableField helpText="custom disable help" />);
        expect(screen.getByRole("button", { name: "Disable Zrok" })).toHaveAccessibleDescription("custom disable help");
    });

    test("hovering the disable button shows the hint tooltip without triggering anything", async () => {
        renderWithProviders(<ZrokDisableField />);

        await userEvent.hover(screen.getByRole("button", { name: "Disable Zrok" }));

        expect(await screen.findByText("Stop the Zrok share")).toBeInTheDocument();
        expect(activateLan).not.toHaveBeenCalled();
    });

    test("cancels without performing any part of the switch", async () => {
        renderWithProviders(<ZrokDisableField />, {
            preloadedState: { bootstrap: legacyBootstrap(), config: initialConfig }
        });

        const opener = screen.getByRole("button", { name: "Disable Zrok" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });

        await userEvent.click(screen.getByRole("button", { name: "No" }));

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(activateLan).not.toHaveBeenCalled();
        expect(showSuccessToast).not.toHaveBeenCalled();
    });

    test("awaits one confirmed transition and blocks pending dismissal and duplicates", async () => {
        const transition = deferred<typeof successResult>();
        activateLanMock.mockReturnValueOnce(transition.promise);
        const { store } = renderWithProviders(<ZrokDisableField />, {
            preloadedState: { bootstrap: legacyBootstrap(), config: initialConfig }
        });

        const opener = screen.getByRole("button", { name: "Disable Zrok" });
        await userEvent.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(dialog).toHaveTextContent(
            "Are you sure you want to stop the Zrok share and switch the connection mode to LAN URL?"
        );
        expect(dialog).toHaveTextContent("This does not remove the local Zrok profile");
        expect(dialog).toHaveTextContent("or any old remote reservation. Clean those up separately.");
        expect(dialog).not.toHaveTextContent("switch your proxy service to LAN URL");
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });
        await userEvent.click(accept);

        expect(activateLan).toHaveBeenCalledTimes(1);
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(store.getState().config).toMatchObject(initialConfig);

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(activateLan).toHaveBeenCalledTimes(1);

        transition.resolve(successResult);

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(store.getState().config).toMatchObject({
            tunnel_provider: "none",
            server_address: "http://192.168.1.5:1234",
            proxy_service: "lan-url"
        });
        expect(showSuccessToast).toHaveBeenCalledExactlyOnceWith({
            id: "settings",
            duration: 4000,
            description: "Stopped Zrok and saved LAN URL mode. Restart Gator before other devices connect."
        });
        expect(invoke).not.toHaveBeenCalled();
    });

    test("keeps fixed partial-outcome guidance and permits retry after a hostile rejection", async () => {
        const rawFailure = "ZROK_DISABLE_CANARY token=private /Users/private/zrok";
        activateLanMock.mockRejectedValueOnce(new Error(rawFailure));
        const { store } = renderWithProviders(<ZrokDisableField />, {
            preloadedState: { bootstrap: legacyBootstrap(), config: initialConfig }
        });

        await userEvent.click(screen.getByRole("button", { name: "Disable Zrok" }));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        await userEvent.click(accept);

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(partialOutcomeError);
        expect(alert).toHaveFocus();
        expect(document.body).not.toHaveTextContent(rawFailure);
        expect(alert).not.toHaveTextContent(/rolled back|restored|unchanged/i);
        expect(dialog).toBeInTheDocument();
        expect(accept).toBeEnabled();
        expect(decline).toBeEnabled();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(store.getState().config).toMatchObject(initialConfig);
        expect(activateLan).toHaveBeenCalledTimes(1);

        await userEvent.click(accept);

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        expect(activateLan).toHaveBeenCalledTimes(2);
        expect(showSuccessToast).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    test("after Zrok is disabled and the field unmounts, keyboard focus moves to the Connection Mode select", async () => {
        renderWithProviders(<ConnectionModeWithZrokField />, {
            preloadedState: { bootstrap: legacyBootstrap(), config: initialConfig }
        });
        const connectionMode = screen.getByRole("combobox", { name: "Connection Mode" });
        expect(connectionMode).toHaveValue("zrok");

        await userEvent.click(screen.getByRole("button", { name: "Disable Zrok" }));
        await screen.findByRole("dialog", { name: "Are you sure?" });
        await userEvent.click(screen.getByRole("button", { name: "Yes" }));

        // The saved LAN mode removes the Zrok field, its dialog and the Disable Zrok opener,
        // so focus cannot go back to the opener. It moves to the Connection Mode select instead.
        await waitFor(() => expect(connectionMode).toHaveFocus());
        expect(connectionMode).toHaveValue("lan-url");
        expect(screen.queryByRole("button", { name: "Disable Zrok" })).not.toBeInTheDocument();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(activateLan).toHaveBeenCalledTimes(1);
    });
});
