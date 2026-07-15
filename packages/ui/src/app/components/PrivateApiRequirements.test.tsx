import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, waitFor, cleanup } from "../../test/testUtils";

// The component imports the app store singleton (pulls in lib/apiClient) and one IPC
// helper. Stub the socket layer and the IPC call.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));
vi.mock("../utils/IpcUtils", () => ({
    getPrivateApiRequirements: vi.fn().mockResolvedValue([])
}));

import { getPrivateApiRequirements } from "../utils/IpcUtils";
import { PrivateApiRequirements } from "./PrivateApiRequirements";

// globals:false disables Testing Library's automatic per-test cleanup, so do it here.
afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

// The list is read from Redux (state.config.private_api_requirements).
const withRequirements = (requirements: Array<Record<string, unknown>>) => ({
    preloadedState: { config: { private_api_requirements: requirements } }
});

describe("PrivateApiRequirements", () => {
    test("renders each requirement with its Pass/Fail status", () => {
        renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([
                { name: "Helper Installed", pass: true, solution: "" },
                { name: "SIP Disabled", pass: false, solution: "Disable SIP" }
            ])
        );

        expect(screen.getByText("Helper Installed")).toBeInTheDocument();
        expect(screen.getByText("Pass")).toBeInTheDocument();
        expect(screen.getByText("SIP Disabled")).toBeInTheDocument();
        expect(screen.getByText("Fail")).toBeInTheDocument();
    });

    test("renders no list items when there are no requirements", () => {
        renderWithProviders(<PrivateApiRequirements />);

        expect(screen.getByText("Private API Requirements")).toBeInTheDocument();
        expect(screen.queryByText("Pass")).not.toBeInTheDocument();
        expect(screen.queryByText("Fail")).not.toBeInTheDocument();
    });

    test("clicking the refresh icon re-fetches the requirements", async () => {
        const { container } = renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([{ name: "Helper Installed", pass: true, solution: "" }])
        );

        // Header refresh icon is the first svg on the page.
        const icons = container.querySelectorAll("svg");
        icons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));

        await waitFor(() => expect(getPrivateApiRequirements).toHaveBeenCalledTimes(1));
    });

    test("clicking the info icon on a failing row reveals its solution", async () => {
        const { container } = renderWithProviders(
            <PrivateApiRequirements />,
            withRequirements([{ name: "SIP Disabled", pass: false, solution: "Please disable SIP" }])
        );

        // For a failing row the svgs are: [0] refresh, [1] info circle. The Mantine
        // Popover opens on click (its `trigger` prop is not honored), so click it.
        const info = container.querySelectorAll("svg")[1];
        await userEvent.click(info);

        // Popover dropdown renders into a portal at the document level.
        expect(await screen.findByText("Please disable SIP")).toBeInTheDocument();
        expect(screen.getByText("How to Fix")).toBeInTheDocument();
    });
});
