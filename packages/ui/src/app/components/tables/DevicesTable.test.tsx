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
    { id: "device-id-abc", name: "Pixel 7", provider: "fcm", createdAt: 1704067200000, lastActiveAt: 1704164645000 },
    { id: "device-id-xyz", name: "Browser", provider: "webpush", createdAt: 1706745600000 }
];

describe("DevicesTable", () => {
    test("renders a row per device with name and id", () => {
        renderWithProviders(<DevicesTable devices={makeDevices()} />);

        expect(screen.getByRole("region", { name: "Devices table" }))
            .toHaveAttribute("tabindex", "0");
        expect(screen.getByText("Pixel 7")).toBeInTheDocument();
        expect(screen.getByText("Browser")).toBeInTheDocument();
        expect(screen.getByText("device-id-abc")).toBeInTheDocument();
        expect(screen.getByText("device-id-xyz")).toBeInTheDocument();
        expect(screen.getByText("FCM")).toBeInTheDocument();
        expect(screen.getByText("Web Push")).toBeInTheDocument();
        expect(screen.getByText("Never")).toBeInTheDocument();
    });

    test("renders the opaque safe id without treating it as a push token", () => {
        const id = "8da81eca-5aec-4fa0-bb37-ac13e10a42ee";
        const devices: DeviceItem[] = [
            { id, name: "Phone", provider: "fcm", createdAt: 1709517967000 }
        ];
        renderWithProviders(<DevicesTable devices={devices} />);

        expect(screen.getByText(id)).toBeInTheDocument();
    });

    test("renders the explanatory caption", () => {
        renderWithProviders(<DevicesTable devices={makeDevices()} />);
        expect(
            screen.getByText("Devices registered for push notifications")
        ).toBeInTheDocument();
    });

    test("renders an empty table body without crashing when there are no devices", () => {
        renderWithProviders(<DevicesTable devices={[]} />);
        expect(screen.getByText("Name")).toBeInTheDocument();
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
    });
});
