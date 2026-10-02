import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderWithProviders, screen, userEvent, waitFor, cleanup } from "../../test/testUtils";

// Stub the transport layer and native permission helpers used by the component.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../utils/IpcUtils", () => ({
    checkPermissions: vi.fn().mockResolvedValue([]),
    openAccessibilityPrefs: vi.fn(),
    openFullDiskPrefs: vi.fn(),
    openContactsPrefs: vi.fn(),
    openAutomationPrefs: vi.fn(),
    openNotificationPrefs: vi.fn()
}));

import {
    checkPermissions,
    openAccessibilityPrefs,
    openAutomationPrefs,
    openContactsPrefs,
    openFullDiskPrefs,
    openNotificationPrefs
} from "../utils/IpcUtils";
import { PermissionRequirements } from "./PermissionRequirements";
import type { RequirementStatus } from "../slices/RuntimeStatusSlice";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

// The list is live host status, separate from persisted configuration.
const withPermissions = (permissions: RequirementStatus[]) => ({
    preloadedState: { runtimeStatus: { permissions, privateApiRequirements: [] } }
});

describe("PermissionRequirements", () => {
    test.each([2, 3] as const)("uses the requested level-%s heading to name its region", headingLevel => {
        renderWithProviders(<PermissionRequirements headingLevel={headingLevel} />);

        const heading = screen.getByRole("heading", { level: headingLevel, name: "macOS Permissions" });
        const region = screen.getByRole("region", { name: "macOS Permissions" });
        expect(region).toHaveAttribute("aria-labelledby", heading.id);
        const styles = window.getComputedStyle(region);
        expect(styles.width).toBe("100%");
        expect(styles.maxWidth).toContain("21.875rem");
    });

    test("renders each permission with its Pass/Fail status", () => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([
                { name: "Accessibility", pass: false },
                { name: "Full Disk Access", pass: true }
            ])
        );

        expect(screen.getByText("Accessibility")).toBeInTheDocument();
        expect(screen.getByText("Fail")).toBeInTheDocument();
        expect(screen.getByText("Full Disk Access")).toBeInTheDocument();
        expect(screen.getByText("Pass")).toBeInTheDocument();
        expect(screen.getByRole("region", { name: "macOS Permissions" }))
            .toHaveAttribute("aria-busy", "false");
    });

    test("renders no list items when there are no permissions", () => {
        renderWithProviders(<PermissionRequirements />);

        expect(screen.getByText("macOS Permissions")).toBeInTheDocument();
        expect(screen.queryByText("Pass")).not.toBeInTheDocument();
        expect(screen.queryByText("Fail")).not.toBeInTheDocument();
    });

    test("the named refresh button re-checks permissions from the keyboard and stores the result", async () => {
        // Positive control for the guard test below: when checkPermissions resolves a
        // (truthy) list, the refresh handler dispatches it into the config store.
        (checkPermissions as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
        const rendered = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: true }])
        );

        const refreshButton = screen.getByRole("button", { name: "Refresh macOS permissions" });
        refreshButton.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(checkPermissions).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(rendered.store.getState().runtimeStatus.permissions).toEqual([]));
    });

    test("the permissions card is busy only while a refresh is pending", async () => {
        let finishRefresh!: (permissions: Array<never>) => void;
        (checkPermissions as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise(resolve => {
            finishRefresh = resolve;
        }));
        renderWithProviders(<PermissionRequirements />);

        const region = screen.getByRole("region", { name: "macOS Permissions" });
        const refreshButton = screen.getByRole("button", { name: "Refresh macOS permissions" });
        await userEvent.click(refreshButton);

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(refreshButton).toBeDisabled();
        finishRefresh([]);

        await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
        expect(refreshButton).toBeEnabled();
    });

    test("refresh does not store anything when checkPermissions returns nothing", async () => {
        // Exercises the `if (!permissions) return;` guard: a null result must NOT be
        // dispatched into the store. Without the guard, dispatch would fire with null.
        (checkPermissions as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
        const rendered = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: true }])
        );

        await userEvent.click(screen.getByRole("button", { name: "Refresh macOS permissions" }));

        await waitFor(() => expect(checkPermissions).toHaveBeenCalledTimes(1));
        expect(rendered.store.getState().runtimeStatus.permissions)
            .toEqual([{ name: "Accessibility", pass: true }]);
    });

    test("the named Accessibility shortcut opens accessibility prefs from the keyboard", async () => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: false }])
        );

        const settingsButton = screen.getByRole("button", { name: "Open Accessibility settings" });
        settingsButton.focus();
        await userEvent.keyboard("{Enter}");

        await waitFor(() => expect(openAccessibilityPrefs).toHaveBeenCalledTimes(1));
        expect(openFullDiskPrefs).not.toHaveBeenCalled();
    });

    test("System Settings actions preserve focus and single-flight ownership through failure and recovery", async () => {
        let rejectOpen!: (reason: Error) => void;
        let finishRetry!: () => void;
        (openFullDiskPrefs as ReturnType<typeof vi.fn>)
            .mockReturnValueOnce(new Promise<void>((_resolve, reject) => {
                rejectOpen = reject;
            }))
            .mockReturnValueOnce(new Promise<void>(resolve => {
                finishRetry = resolve;
            }));
        renderWithProviders(
            <>
                <button type="button">Later focus target</button>
                <PermissionRequirements />
            </>,
            withPermissions([
                { name: "Accessibility", pass: false },
                { name: "Full Disk Access", pass: false }
            ])
        );

        const region = screen.getByRole("region", { name: "macOS Permissions" });
        const accessibilityButton = screen.getByRole("button", { name: "Open Accessibility settings" });
        const fullDiskButton = screen.getByRole("button", { name: "Open Full Disk Access settings" });
        fullDiskButton.focus();
        act(() => {
            fullDiskButton.click();
            fullDiskButton.click();
            accessibilityButton.click();
        });

        expect(region).toHaveAttribute("aria-busy", "true");
        expect(fullDiskButton).toHaveFocus();
        expect(fullDiskButton).toBeEnabled();
        expect(fullDiskButton).toHaveAttribute("aria-busy", "true");
        expect(fullDiskButton).toHaveAttribute("aria-disabled", "true");
        expect(accessibilityButton).toBeDisabled();
        expect(accessibilityButton).toHaveAttribute("aria-disabled", "true");
        expect(fullDiskButton.querySelector('[aria-hidden="true"]')).toBeInTheDocument();
        expect(openFullDiskPrefs).toHaveBeenCalledTimes(1);
        expect(openAccessibilityPrefs).not.toHaveBeenCalled();

        await act(async () => {
            rejectOpen(new Error("private system detail"));
            await Promise.resolve();
        });

        expect(screen.getByRole("alert")).toHaveTextContent("Unable to open Full Disk Access settings.");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/private system detail/i)).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "false");
        expect(fullDiskButton).toHaveFocus();
        expect(fullDiskButton).toBeEnabled();
        expect(accessibilityButton).toBeEnabled();

        await userEvent.click(fullDiskButton);

        expect(openFullDiskPrefs).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(region).toHaveAttribute("aria-busy", "true");
        expect(fullDiskButton).toHaveFocus();

        const laterFocusTarget = screen.getByRole("button", { name: "Later focus target" });
        laterFocusTarget.focus();
        await act(async () => {
            finishRetry();
            await Promise.resolve();
        });

        expect(region).toHaveAttribute("aria-busy", "false");
        expect(laterFocusTarget).toHaveFocus();
        expect(openAccessibilityPrefs).not.toHaveBeenCalled();
    });

    test.each([
        ["Full Disk Access", openFullDiskPrefs],
        ["Accessibility", openAccessibilityPrefs],
        ["Contacts", openContactsPrefs],
        ["Automation", openAutomationPrefs],
        ["Notifications", openNotificationPrefs]
    ] as const)("the %s shortcut stays reachable after permissions pass and invokes only its fixed action", async (name, open) => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([
                { name: "Full Disk Access", pass: true },
                { name: "Accessibility", pass: true },
                { name: "Contacts", pass: true }
            ])
        );

        const shortcuts = screen.getByRole("group", { name: "Permission settings shortcuts" });
        expect(shortcuts).toContainElement(screen.getByRole("button", { name: `Open ${name} settings` }));
        await userEvent.click(screen.getByRole("button", { name: `Open ${name} settings` }));

        await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith());
        for (const other of [openFullDiskPrefs, openAccessibilityPrefs, openContactsPrefs, openAutomationPrefs, openNotificationPrefs]) {
            if (other !== open) expect(other).not.toHaveBeenCalled();
        }
        expect(checkPermissions).not.toHaveBeenCalled();
        expect(screen.getAllByText("Pass")).toHaveLength(3);
        expect(screen.queryByText("Fail")).not.toBeInTheDocument();
    });

    test("the help button reveals and closes the fixed local permission guidance from the keyboard", async () => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: false }])
        );

        const helpButton = screen.getByRole("button", { name: "How to fix Accessibility" });
        helpButton.focus();
        await userEvent.keyboard("{Enter}");

        const guidance = await screen.findByText("Review this permission in System Settings.");
        expect(guidance).toBeInTheDocument();
        expect(helpButton).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("{Escape}");

        await waitFor(() => expect(guidance).not.toBeInTheDocument());
        await waitFor(() => expect(helpButton).toHaveFocus());
        expect(helpButton).toHaveAttribute("aria-expanded", "false");
    });

    test("all icon actions are named native buttons with decorative graphics", () => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: false }])
        );

        for (const name of [
            "Refresh macOS permissions",
            "How to fix Accessibility",
            "Open Accessibility settings"
        ]) {
            const button = screen.getByRole("button", { name });
            expect(button).toHaveAttribute("type", "button");
            expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        }
    });

    test("reports a generic refresh failure once and clears it after recovery", async () => {
        (checkPermissions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("secret helper path"));
        renderWithProviders(<PermissionRequirements />);

        const region = screen.getByRole("region", { name: "macOS Permissions" });
        const refreshButton = screen.getByRole("button", { name: "Refresh macOS permissions" });
        await userEvent.click(refreshButton);

        expect(await screen.findByRole("alert")).toHaveTextContent("Unable to check macOS permissions.");
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByText(/secret helper path/i)).not.toBeInTheDocument();
        await waitFor(() => expect(refreshButton).not.toBeDisabled());
        expect(region).toHaveAttribute("aria-busy", "false");

        (checkPermissions as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
        await userEvent.click(refreshButton);

        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
        expect(region).toHaveAttribute("aria-busy", "false");
    });

});
