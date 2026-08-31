import { describe, test, expect, vi, afterEach } from "vitest";
import { renderWithProviders, screen, userEvent, cleanup } from "../../../test/testUtils";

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
        renderWithProviders(<DevicesTable devices={makeDevices()} onRemove={vi.fn()} />);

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
        renderWithProviders(<DevicesTable devices={devices} onRemove={vi.fn()} />);

        expect(screen.getByText(id)).toBeInTheDocument();
    });

    test("renders the explanatory caption", () => {
        renderWithProviders(<DevicesTable devices={makeDevices()} onRemove={vi.fn()} />);
        expect(
            screen.getByText("Devices registered for push notifications")
        ).toBeInTheDocument();
    });

    test("renders an empty table body without crashing when there are no devices", () => {
        renderWithProviders(<DevicesTable devices={[]} onRemove={vi.fn()} />);
        expect(screen.getByText("Name")).toBeInTheDocument();
        expect(screen.queryByText("Pixel 7")).not.toBeInTheDocument();
    });

    test("exposes one uniquely named native removal action and reports the selected registration", async () => {
        const devices = makeDevices();
        const onRemove = vi.fn();
        renderWithProviders(<DevicesTable devices={devices} onRemove={onRemove} />);

        const pixelAction = screen.getByRole("button", {
            name: "Remove notification registration for Pixel 7 (device-id-abc)"
        });
        const browserAction = screen.getByRole("button", {
            name: "Remove notification registration for Browser (device-id-xyz)"
        });
        expect(pixelAction.tagName).toBe("BUTTON");
        expect(pixelAction).toHaveAttribute("type", "button");
        expect(pixelAction.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
        expect(pixelAction.querySelector("svg")).toHaveAttribute("focusable", "false");
        expect(browserAction).toBeEnabled();

        await userEvent.click(pixelAction);

        expect(onRemove).toHaveBeenCalledExactlyOnceWith(devices[0]);
    });

    test("disables every removal action while one registration removal is pending", () => {
        const onRemove = vi.fn();
        renderWithProviders(
            <DevicesTable
                devices={makeDevices()}
                pendingRemovalId="device-id-abc"
                onRemove={onRemove}
            />
        );

        for (const action of screen.getAllByRole("button", { name: /Remove notification registration for/ })) {
            expect(action).toBeDisabled();
        }
    });
});
