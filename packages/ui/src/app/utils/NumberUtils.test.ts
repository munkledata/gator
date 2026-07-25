import { describe, it, expect } from "vitest";
import { formatNumber } from "./NumberUtils";

// Also import ConfigSlice here to prove the test setup can load the module graph
// that reaches lib/apiClient -> socket.io-client and touches window.bbShell without
// crashing under jsdom. If the import throws, this whole file fails to load.
import ConfigSlice from "app/slices/ConfigSlice";

describe("formatNumber", () => {
    it("returns the raw value as-is at or below 1000", () => {
        // 999 is not > 1000, so it takes the String(value) branch (no suffix).
        expect(formatNumber(999)).toBe("999");
    });

    it("returns the raw value at exactly 1000 (guard is > 1000, not >=)", () => {
        // 1000 is not > 1000, so it still takes the String(value) branch.
        // A change from `>` to `>=` would make this "1.0k" and fail here.
        expect(formatNumber(1000)).toBe("1000");
    });

    it("returns the raw value for 0 and negatives (String branch)", () => {
        expect(formatNumber(0)).toBe("0");
        expect(formatNumber(-5)).toBe("-5");
    });

    it("abbreviates values above 1000 with numeral's 0.0a format", () => {
        // 1500 > 1000 -> Numeral(1500).format("0.0a") === "1.5k" (lowercase k).
        expect(formatNumber(1500)).toBe("1.5k");
    });
});

describe("module graph import (window.bbShell / socket.io safety)", () => {
    it("loads ConfigSlice without crashing under jsdom", () => {
        expect(ConfigSlice).toBeTypeOf("function");
    });
});
