import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, waitFor, cleanup } from "../../test/testUtils";

// The component imports the app store singleton (which pulls in lib/apiClient) and the
// IPC helpers. Stub the socket layer and the IPC calls.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../utils/IpcUtils", () => ({
    checkPermissions: vi.fn().mockResolvedValue([]),
    openAccessibilityPrefs: vi.fn(),
    openFullDiskPrefs: vi.fn()
}));

import { checkPermissions, openAccessibilityPrefs, openFullDiskPrefs } from "../utils/IpcUtils";
import { PermissionRequirements } from "./PermissionRequirements";
import { store } from "../store";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

// The list is read from Redux (state.config.permissions), so seed it via preloadedState.
const withPermissions = (permissions: Array<Record<string, unknown>>) => ({
    preloadedState: { config: { permissions } }
});

describe("PermissionRequirements", () => {
    test("renders each permission with its Pass/Fail status", () => {
        renderWithProviders(
            <PermissionRequirements />,
            withPermissions([
                { name: "Accessibility", pass: false, solution: "Grant accessibility" },
                { name: "Full Disk Access", pass: true, solution: "" }
            ])
        );

        expect(screen.getByText("Accessibility")).toBeInTheDocument();
        expect(screen.getByText("Fail")).toBeInTheDocument();
        expect(screen.getByText("Full Disk Access")).toBeInTheDocument();
        expect(screen.getByText("Pass")).toBeInTheDocument();
    });

    test("renders no list items when there are no permissions", () => {
        renderWithProviders(<PermissionRequirements />);

        expect(screen.getByText("macOS Permissions")).toBeInTheDocument();
        expect(screen.queryByText("Pass")).not.toBeInTheDocument();
        expect(screen.queryByText("Fail")).not.toBeInTheDocument();
    });

    test("clicking the refresh icon re-checks permissions and stores the result", async () => {
        // Positive control for the guard test below: when checkPermissions resolves a
        // (truthy) list, the refresh handler dispatches it into the config store.
        (checkPermissions as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
        const dispatchSpy = vi.spyOn(store, "dispatch");
        const { container } = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: true, solution: "" }])
        );

        // Header refresh icon is the first svg on the page.
        const icons = container.querySelectorAll("svg");
        icons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(checkPermissions).toHaveBeenCalledTimes(1));
        await waitFor(() =>
            expect(dispatchSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    payload: expect.objectContaining({ name: "permissions", value: [] })
                })
            )
        );
        dispatchSpy.mockRestore();
    });

    test("refresh does not store anything when checkPermissions returns nothing", async () => {
        // Exercises the `if (!permissions) return;` guard: a null result must NOT be
        // dispatched into the store. Without the guard, dispatch would fire with null.
        (checkPermissions as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
        const dispatchSpy = vi.spyOn(store, "dispatch");
        const { container } = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: true, solution: "" }])
        );

        const icons = container.querySelectorAll("svg");
        icons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(checkPermissions).toHaveBeenCalledTimes(1));
        // Flush the .then() microtask so any (erroneous) dispatch would have happened.
        await Promise.resolve();
        await Promise.resolve();

        expect(dispatchSpy).not.toHaveBeenCalled();
        dispatchSpy.mockRestore();
    });

    test("the gear on a failing Accessibility row opens accessibility prefs", () => {
        const { container } = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Accessibility", pass: false, solution: "Grant it" }])
        );

        // For a failing row the svgs are: [0] refresh, [1] info circle, [2] gear.
        const gear = container.querySelectorAll("svg")[2];
        gear.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        expect(openAccessibilityPrefs).toHaveBeenCalledTimes(1);
        expect(openFullDiskPrefs).not.toHaveBeenCalled();
    });

    test("the gear on a failing Full Disk Access row opens full disk prefs", () => {
        const { container } = renderWithProviders(
            <PermissionRequirements />,
            withPermissions([{ name: "Full Disk Access", pass: false, solution: "Grant it" }])
        );

        const gear = container.querySelectorAll("svg")[2];
        gear.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        expect(openFullDiskPrefs).toHaveBeenCalledTimes(1);
        expect(openAccessibilityPrefs).not.toHaveBeenCalled();
    });
});
