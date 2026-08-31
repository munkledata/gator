import { describe, it, expect } from "vitest";
import DevicesReducer, { clear, removeById, replaceAll, type DeviceItem } from "./DevicesSlice";

const dev = (id: string, name: string): DeviceItem => ({
    id,
    name,
    provider: "fcm",
    createdAt: 1_700_000_000_000
});

describe("DevicesSlice.replaceAll", () => {
    it("uses the server snapshot as the source of truth", () => {
        const previous = { devices: [dev("old", "Old phone")] };
        const next = DevicesReducer(previous, replaceAll([dev("1", "iPhone"), dev("2", "iPad")]));
        expect(next.devices.map(device => device.id)).toEqual(["1", "2"]);
    });

    it("replaces a renamed device instead of retaining a stale duplicate", () => {
        const previous = { devices: [dev("1", "iPhone")] };
        const next = DevicesReducer(previous, replaceAll([dev("1", "iPhone 15")]));
        expect(next.devices.map(device => device.name)).toEqual(["iPhone 15"]);
    });

    it("keeps the complete server snapshot instead of silently truncating it", () => {
        const previous = { devices: [] as DeviceItem[] };
        const next = DevicesReducer(previous, replaceAll([dev("1", "One"), dev("2", "Two"), dev("3", "Three")]));
        expect(next.devices.map(device => device.id)).toEqual(["1", "2", "3"]);
    });
});

describe("DevicesSlice.clear", () => {
    it("is a pure state update after the backend has confirmed deletion", () => {
        const previous = { devices: [dev("1", "iPhone")] };
        expect(DevicesReducer(previous, clear()).devices).toEqual([]);
    });
});

describe("DevicesSlice.removeById", () => {
    it("removes only the exact opaque device id", () => {
        const previous = {
            devices: [dev("device-1", "Phone"), dev("device-10", "Tablet"), dev("DEVICE-1", "Browser")]
        };

        const next = DevicesReducer(previous, removeById("device-1"));

        expect(next.devices.map(device => device.id)).toEqual(["device-10", "DEVICE-1"]);
    });

    it("is idempotent when the exact registration is already absent", () => {
        const previous = { devices: [dev("device-2", "Tablet")] };
        expect(DevicesReducer(previous, removeById("device-1"))).toEqual(previous);
    });
});
