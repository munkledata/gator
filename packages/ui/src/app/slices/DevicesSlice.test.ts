import { describe, it, expect, vi, beforeEach } from "vitest";

// clear() calls clearDevices() (an IPC round-trip) and then a toast on success.
// Mock both exact specifiers the slice imports so nothing hits the real transport.
vi.mock("../utils/IpcUtils", () => ({ clearDevices: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../utils/ToastUtils", () => ({ showSuccessToast: vi.fn() }));

import { clearDevices } from "../utils/IpcUtils";
import { showSuccessToast } from "../utils/ToastUtils";
import DevicesReducer, { addAll, clear, DeviceItem } from "./DevicesSlice";

const mockClearDevices = vi.mocked(clearDevices);
const mockToast = vi.mocked(showSuccessToast);

const dev = (id: string, name: string): DeviceItem => ({ id, name, lastActive: new Date() });

beforeEach(() => {
    vi.clearAllMocks();
});

describe("DevicesSlice.addAll", () => {
    it("appends new devices to the empty initial state", () => {
        const next = DevicesReducer(undefined, addAll([dev("1", "iPhone"), dev("2", "iPad")]));
        expect(next.devices.map(d => d.id)).toEqual(["1", "2"]);
        expect(next.max).toBe(25); // initial cap constant is preserved
    });

    it("dedups when BOTH id AND name match an existing device", () => {
        const prev = { max: 25, devices: [dev("1", "iPhone")] };
        const next = DevicesReducer(prev, addAll([dev("1", "iPhone")]));
        expect(next.devices).toHaveLength(1);
    });

    it("does NOT dedup when the id matches but the name differs (dedup key is id+name)", () => {
        // Non-obvious: deviceExists() requires id === AND name ===, so the same phone
        // that was renamed is treated as a brand-new device and added again.
        const prev = { max: 25, devices: [dev("1", "iPhone")] };
        const next = DevicesReducer(prev, addAll([dev("1", "iPhone 15")]));
        expect(next.devices.map(d => d.name)).toEqual(["iPhone", "iPhone 15"]);
    });
});

describe("DevicesSlice.clear", () => {
    it("empties the devices list and triggers the clearDevices IPC call", async () => {
        const prev = { max: 25, devices: [dev("1", "iPhone")] };
        const next = DevicesReducer(prev, clear());

        expect(next.devices).toEqual([]);
        expect(mockClearDevices).toHaveBeenCalledTimes(1);

        // The success toast is chained off the resolved promise; flush microtasks to observe it.
        await Promise.resolve();
        expect(mockToast).toHaveBeenCalledWith(
            expect.objectContaining({ id: "devices" })
        );
    });
});
