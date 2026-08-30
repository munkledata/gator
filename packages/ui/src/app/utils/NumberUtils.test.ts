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

    it("returns non-finite values as readable strings", () => {
        expect(formatNumber(Number.NaN)).toBe("NaN");
        expect(formatNumber(Number.POSITIVE_INFINITY)).toBe("Infinity");
        expect(formatNumber(Number.NEGATIVE_INFINITY)).toBe("-Infinity");
    });

    it.each([
        [1000.1, "1.0k"],
        [1500, "1.5k"],
        [1_000_000, "1.0m"],
        [1_000_000_000, "1.0b"],
        [1_000_000_000_000, "1.0t"],
    ])("abbreviates %s with one decimal and a lowercase suffix", (value, expected) => {
        expect(formatNumber(value)).toBe(expected);
    });

    it.each([
        [1_150, "1.2k"],
        [2_550, "2.6k"],
        [1_150_000, "1.2m"],
        [2_550_000, "2.6m"],
        [1_150_000_000, "1.2b"],
        [2_550_000_000, "2.6b"],
        [1_150_000_000_000, "1.2t"],
        [2_550_000_000_000, "2.6t"],
    ])("rounds the supported integer midpoint %s up", (value, expected) => {
        expect(formatNumber(value)).toBe(expected);
    });

    it.each([
        [999_949, "999.9k"],
        [999_950, "1.0m"],
        [999_949_999, "999.9m"],
        [999_950_000, "1.0b"],
        [999_949_999_999, "999.9b"],
        [999_950_000_000, "1.0t"],
    ])("preserves suffix promotion at the rounding boundary %s", (value, expected) => {
        expect(formatNumber(value)).toBe(expected);
    });

    it("caps the abbreviation at trillions", () => {
        expect(formatNumber(999_950_000_000_000)).toBe("1000.0t");
        expect(formatNumber(Number.MAX_SAFE_INTEGER)).toBe("9007.2t");
    });
});

describe("module graph import (window.bbShell / socket.io safety)", () => {
    it("loads ConfigSlice without crashing under jsdom", () => {
        expect(ConfigSlice).toBeTypeOf("function");
    });
});
