import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, cleanup } from "../../../test/testUtils";

// testUtils transitively loads lib/apiClient (slice -> IpcUtils). Mock it so importing
// never touches the network/socket at module load.
vi.mock("lib/apiClient", () => ({
    invoke: vi.fn(() => new Promise(() => {})),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: {}
}));

import { DevicesTable } from "./DevicesTable";
import type { DeviceItem } from "../../slices/DevicesSlice";

afterEach(cleanup);

const makeDevices = (): DeviceItem[] => [
    { id: "device-token-abc", name: "Pixel 7", lastActive: new Date("2024-01-02T03:04:05Z") },
    { id: "device-token-xyz", name: "Galaxy S23", lastActive: new Date("2024-02-03T04:05:06Z") }
];

describe("DevicesTable", () => {
    test("renders a row per device with name and id", () => {
        renderWithProviders(<DevicesTable devices={makeDevices()} />);

        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(screen.getByText("Galaxy S23")).toBeInTheDocument();
        // Short ids fit within the 100-char cap, so the full id is shown with a trailing ellipsis.
        expect(screen.getByText("device-token-abc...")).toBeInTheDocument();
        expect(screen.getByText("device-token-xyz...")).toBeInTheDocument();
    });

    test("truncates ids longer than 100 chars to the first 100 chars before the ellipsis", () => {
        const longId = "z".repeat(150);
        const devices: DeviceItem[] = [
            { id: longId, name: "Long Device", lastActive: new Date("2024-03-04T05:06:07Z") }
        ];
        renderWithProviders(<DevicesTable devices={devices} />);

        // Exactly the first 100 chars, then the ellipsis — the full 150-char id must not appear.
        expect(screen.getByText(`${"z".repeat(100)}...`)).toBeInTheDocument();
        expect(screen.queryByText(`${longId}...`)).not.toBeInTheDocument();
    });

    test("renders the explanatory caption", () => {
        renderWithProviders(<DevicesTable devices={makeDevices()} />);
        expect(
            screen.getByText("Devices registered for notifications over Google Play Services")
        ).toBeInTheDocument();
    });

    test("renders an empty table body without crashing when there are no devices", () => {
        renderWithProviders(<DevicesTable devices={[]} />);
        expect(screen.getByText("Name")).toBeInTheDocument();
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
    });
});
