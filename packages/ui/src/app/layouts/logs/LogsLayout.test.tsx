import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, renderWithProviders, screen, userEvent, waitFor } from "../../../test/testUtils";

const { request, isAdminRouteBridgeAvailable } = vi.hoisted(() => ({
    request: vi.fn(),
    isAdminRouteBridgeAvailable: vi.fn<() => boolean>(() => true)
}));

// The store singleton + IpcUtils pull in lib/apiClient; stub so nothing hits a socket.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    isAdminRouteBridgeAvailable,
    apiClient: { request }
}));

// LogsSlice.clear() and the layout both toast; stub to assert without a provider.
vi.mock("../../utils/ToastUtils", () => ({
    showSuccessToast: vi.fn(),
    showErrorToast: vi.fn()
}));

const { copyToClipboard } = vi.hoisted(() => ({ copyToClipboard: vi.fn() }));
vi.mock("../../utils/GenericUtils", async importOriginal => {
    const actual = await importOriginal<typeof import("../../utils/GenericUtils")>();
    return { ...actual, copyToClipboard };
});

// The restart/open/copy seams (and the clearDevices/getDevices that the store slices reach).
vi.mock("../../utils/IpcUtils", () => ({
    restartServices: vi.fn(),
    fullRestart: vi.fn(),
    restartViaTerminal: vi.fn(),
    openLogLocation: vi.fn(),
    openAppLocation: vi.fn(),
    getBinaryPath: vi.fn().mockResolvedValue("/path/to/binary"),
    clearDevices: vi.fn().mockResolvedValue(undefined),
    getDevices: vi.fn().mockResolvedValue([])
}));

import { LogsLayout } from "./LogsLayout";
import { getBinaryPath, openLogLocation, restartServices, restartViaTerminal } from "../../utils/IpcUtils";
import { showErrorToast, showSuccessToast } from "../../utils/ToastUtils";

afterEach(cleanup);
beforeEach(() => {
    vi.clearAllMocks();
    isAdminRouteBridgeAvailable.mockReturnValue(true);
    request.mockResolvedValue({
        memoryEntriesRemoved: 3,
        diskFilesRemoved: 2,
        diskBytesRemoved: 40,
        memoryCleared: true,
        diskCleared: true,
        complete: true
    });
});

const makeLogs = () => [
    { id: "1", message: "Server started", type: "info", timestamp: new Date("2024-01-01T00:00:00Z") },
    { id: "2", message: "A debug detail", type: "debug", timestamp: new Date("2024-01-01T00:01:00Z") },
    { id: "3", message: "[Messages] [std] chatty line", type: "info", timestamp: new Date("2024-01-01T00:02:00Z") }
];

const preloaded = (over: Record<string, unknown> = {}) => ({
    logStore: { max: 100, logs: makeLogs(), debug: false, messagesAppLogs: false, ...over }
});

describe("LogsLayout", () => {
    test("shows a desktop-only explanation without log data or actions in a remote browser", () => {
        isAdminRouteBridgeAvailable.mockReturnValue(false);

        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        expect(screen.getByRole("heading", { level: 1, name: "Logs & Debugging" })).toBeInTheDocument();
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(screen.getByText(/available only in the Gator desktop app on the server Mac/i)).toHaveTextContent(
            /Remote browsers and clients cannot view or export server logs/i
        );
        expect(screen.queryByRole("region", { name: "Logs table" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Manage" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Debug Actions" })).not.toBeInTheDocument();
        expect(screen.queryByRole("checkbox", { name: "Show Debug Logs" })).not.toBeInTheDocument();
        expect(screen.queryByText("Server started")).not.toBeInTheDocument();
    });

    test("renders info logs but hides debug and Messages-app logs by default", () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

        expect(screen.getByText("Server started")).toBeInTheDocument();
        expect(screen.queryByText("A debug detail")).not.toBeInTheDocument();
        expect(screen.queryByText("[Messages] [std] chatty line")).not.toBeInTheDocument();
    });

    test("toggling Show Debug Logs reveals debug entries", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("checkbox", { name: "Show Debug Logs" }));

        expect(screen.getByText("A debug detail")).toBeInTheDocument();
    });

    test("toggling Show Messages App Logs reveals Messages-app entries", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("checkbox", { name: "Show Messages App Logs" }));

        expect(screen.getByText("[Messages] [std] chatty line")).toBeInTheDocument();
    });

    test("exposes every disclosure trigger as a named native button with a decorative icon", () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        const triggerNames = [
            "About log controls",
            "Manage",
            "Debug Actions",
            "About debug logs",
            "About Messages app logs"
        ];

        for (const name of triggerNames) {
            const button = screen.getByRole("button", { name });
            expect(button.tagName).toBe("BUTTON");
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(button.querySelector("svg")).toHaveAttribute("focusable", "false");
        }
    });

    test("opens each help popover from the keyboard", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        const cases = [
            ["About log controls", /perform debugging actions/i],
            ["About debug logs", /displays DEBUG-level entries when available/i],
            ["About Messages app logs", /logs coming from the Messages app/i]
        ] as const;

        for (const [name, content] of cases) {
            const button = screen.getByRole("button", { name });
            button.focus();
            await userEvent.keyboard("{Enter}");
            const dialog = await screen.findByRole("dialog", { name });
            expect(await screen.findByText(content)).toBeInTheDocument();
            await userEvent.keyboard("{Escape}");
            await waitFor(() => expect(dialog).not.toBeInTheDocument());
            await waitFor(() => expect(button).toHaveFocus());
        }
    });

    test("debug-log help accurately describes the default retained levels without malformed copy", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "About debug logs" }));

        const explanation = await screen.findByText(/dashboard retains and displays INFO-level/i);
        expect(explanation).toHaveTextContent(
            "Enabling this option displays DEBUG-level entries when available. " +
                "When it is disabled, the dashboard retains and displays INFO-level and higher entries " +
                "(INFO, WARN, ERROR, and FATAL), while omitting DEBUG entries."
        );
        expect(document.body).not.toHaveTextContent("this disabled will only INFO");
    });

    test("opens the Manage menu from the keyboard and keeps its actions semantic", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        const manageButton = screen.getByRole("button", { name: "Manage" });
        manageButton.focus();
        await userEvent.keyboard("{Enter}");

        const actionNames = [
            "Restart Services",
            "Full Restart",
            "Open Log Location",
            "Open App Location",
            "Copy Binary Path",
            "Clear Logs"
        ];
        for (const name of actionNames) {
            const item = await screen.findByRole("menuitem", { name });
            expect(item.tagName).toBe("BUTTON");
            expect(item).toHaveAttribute("type", "button");
            expect(item.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
            expect(item.querySelector("svg")).toHaveAttribute("focusable", "false");
        }

        const openLogsItem = screen.getByRole("menuitem", { name: "Open Log Location" });
        openLogsItem.focus();
        await userEvent.keyboard("{Enter}");

        expect(openLogLocation).toHaveBeenCalledTimes(1);
    });

    test("opens Debug Actions from the keyboard and confirms its service action", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        const debugButton = screen.getByRole("button", { name: "Debug Actions" });
        debugButton.focus();
        await userEvent.keyboard("{Enter}");

        const restartItem = await screen.findByRole("menuitem", { name: "Restart via Terminal" });
        expect(restartItem.tagName).toBe("BUTTON");
        expect(restartItem).toHaveAttribute("type", "button");
        expect(restartItem.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        restartItem.focus();
        await userEvent.keyboard("{Enter}");
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        expect(dialog).toHaveTextContent("restart the installed app in a Terminal window with live server output");
        expect(dialog).toHaveTextContent("Your configuration and pairing are preserved");
        expect(dialog).toHaveTextContent("Closing that Terminal session may stop Gator");
        await userEvent.click(await screen.findByRole("button", { name: "Yes" }));

        expect(restartViaTerminal).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(debugButton).toHaveFocus());
    });

    test("copies the resolved binary path through the Manage action", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: "Copy Binary Path" }));

        expect(getBinaryPath).toHaveBeenCalledTimes(1);
        expect(copyToClipboard).toHaveBeenCalledWith("/path/to/binary");
    });

    test("focuses a generic action failure after the Manage menu closes and preserves retry focus", async () => {
        vi.mocked(openLogLocation).mockRejectedValueOnce(new Error("sensitive IPC detail"));
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Open Log Location" }));

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Unable to complete the requested log action. Please try again.");
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/sensitive IPC detail/i)).not.toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        await waitFor(() => expect(alert).toHaveFocus());

        await userEvent.click(manage);
        await userEvent.click(await screen.findByRole("menuitem", { name: "Open Log Location" }));

        expect(openLogLocation).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        await waitFor(() => expect(manage).toHaveFocus());

        await userEvent.click(manage);
        const item = await screen.findByRole("menuitem", { name: "Open Log Location" });
        item.focus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
    });

    test("Clear Logs calls the real endpoint, clears visible memory entries, and reports complete success", async () => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Logs"));

        await waitFor(() => expect(request).toHaveBeenCalledWith("DELETE", "/api/v1/diagnostics/logs"));
        expect(screen.queryByText("Server started")).not.toBeInTheDocument();
        expect(showSuccessToast).toHaveBeenCalledWith({
            id: "logs",
            description: "Cleared 3 in-memory log entries and 2 retained disk files (40 bytes)."
        });
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("Clear Logs removes visible entries after a partial response when memory was cleared", async () => {
        request.mockResolvedValueOnce({
            memoryEntriesRemoved: 3,
            diskFilesRemoved: 1,
            diskBytesRemoved: 20,
            memoryCleared: true,
            diskCleared: false,
            complete: false
        });
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Logs"));

        await waitFor(() => expect(screen.queryByText("Server started")).not.toBeInTheDocument());
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).toHaveBeenCalledWith({
            id: "logs",
            description:
                "Logs were only partially cleared: memory cleared (3 entries removed); " +
                "disk cleanup incomplete (1 file and 20 bytes removed)."
        });
    });

    test("Clear Logs retains visible entries when memory cleanup did not complete", async () => {
        request.mockResolvedValueOnce({
            memoryEntriesRemoved: 0,
            diskFilesRemoved: 2,
            diskBytesRemoved: 40,
            memoryCleared: false,
            diskCleared: true,
            complete: false
        });
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        await userEvent.click(screen.getByRole("button", { name: "Manage" }));
        await userEvent.click(await screen.findByText("Clear Logs"));

        await waitFor(() => expect(showErrorToast).toHaveBeenCalled());
        expect(screen.getByText("Server started")).toBeInTheDocument();
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).toHaveBeenCalledWith({
            id: "logs",
            description:
                "Logs were only partially cleared: memory logs were not cleared; " +
                "disk cleared (2 files and 40 bytes removed)."
        });
    });

    test("keeps Restart Services pending and guarded until its test acknowledgement", async () => {
        let resolveRestart!: () => void;
        vi.mocked(restartServices).mockReturnValueOnce(
            new Promise<void>(resolve => {
                resolveRestart = resolve;
            })
        );
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Restart Services"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const accept = screen.getByRole("button", { name: "Yes" });
        const decline = screen.getByRole("button", { name: "No" });
        const actions = screen.getByRole("group", { name: "Confirmation actions" });

        act(() => {
            accept.click();
            accept.click();
        });

        await waitFor(() => expect(restartServices).toHaveBeenCalledTimes(1));
        expect(dialog).toBeInTheDocument();
        expect(actions).toHaveAttribute("aria-busy", "true");
        expect(accept).toBeDisabled();
        expect(decline).toBeDisabled();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        await userEvent.keyboard("{Escape}");
        const overlay = document.querySelector(".mantine-Modal-overlay");
        expect(overlay).not.toBeNull();
        fireEvent.click(overlay as Element);
        fireEvent.click(decline);
        fireEvent.click(accept);
        expect(dialog).toBeInTheDocument();
        expect(restartServices).toHaveBeenCalledTimes(1);

        await act(async () => resolveRestart());

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test("contains a hostile restart rejection in the dialog and requires review before retry", async () => {
        const privateCanary = "RESTART_CANARY /Users/alice/private/process.log token=secret";
        vi.mocked(restartServices).mockRejectedValueOnce(new Error(privateCanary));
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });
        const manage = screen.getByRole("button", { name: "Manage" });

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Restart Services"));
        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        await userEvent.click(screen.getByRole("button", { name: "Yes" }));

        const alert = await screen.findByRole("alert");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(alert).toHaveTextContent(
            "Restart was not confirmed. If Gator reported an error, review it before trying again."
        );
        expect(alert).toHaveFocus();
        expect(dialog).toContainElement(alert);
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(
            screen.queryByText("Unable to complete the requested log action. Please try again.")
        ).not.toBeInTheDocument();
        expect(screen.getByRole("group", { name: "Confirmation actions" })).toHaveAttribute("aria-busy", "false");
        expect(screen.queryByRole("button", { name: "Yes" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "No" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
        expect(restartServices).toHaveBeenCalledTimes(1);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Close" }));
        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());

        await userEvent.click(manage);
        await userEvent.click(await screen.findByText("Restart Services"));
        const retryDialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        await userEvent.click(screen.getByRole("button", { name: "Yes" }));

        await waitFor(() => expect(restartServices).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(retryDialog).not.toBeInTheDocument());
        await waitFor(() => expect(manage).toHaveFocus());
        expect(document.body).not.toHaveTextContent(privateCanary);
        expect(showSuccessToast).not.toHaveBeenCalled();
        expect(showErrorToast).not.toHaveBeenCalled();
    });

    test.each([
        ["Manage", "Restart Services"],
        ["Debug Actions", "Restart via Terminal"]
    ])("returns focus to %s after cancelling %s from its removed menu item", async (triggerName, actionName) => {
        renderWithProviders(<LogsLayout />, { preloadedState: preloaded() });

        const trigger = screen.getByRole("button", { name: triggerName });
        trigger.focus();
        await userEvent.keyboard("{Enter}");
        const action = await screen.findByRole("menuitem", { name: actionName });
        action.focus();
        await userEvent.keyboard("{Enter}");

        const dialog = await screen.findByRole("dialog", { name: "Are you sure?" });
        const decline = screen.getByRole("button", { name: "No" });
        const accept = screen.getByRole("button", { name: "Yes" });
        await waitFor(() => expect(decline).toHaveFocus());
        await userEvent.tab();
        expect(accept).toHaveFocus();
        await userEvent.tab();
        expect(decline).toHaveFocus();
        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(dialog).not.toBeInTheDocument());
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(restartServices).not.toHaveBeenCalled();
        expect(restartViaTerminal).not.toHaveBeenCalled();
    });
});
