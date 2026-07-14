import { describe, it, expect } from "vitest";
import StatsReducer, { setStat } from "./StatsSlice";

// StatsSlice is a pure key/value bag with no side-effects (unlike ConfigSlice).

describe("StatsSlice.setStat", () => {
    it("starts from an empty object and stores a new stat", () => {
        const next = StatsReducer(undefined, setStat({ name: "messages", value: 42 }));
        expect(next).toEqual({ messages: 42 });
    });

    it("overwrites an existing stat with a changed value", () => {
        const next = StatsReducer({ messages: 42 }, setStat({ name: "messages", value: 43 }));
        expect(next.messages).toBe(43);
    });

    it("short-circuits (no mutation) when the value is unchanged", () => {
        const prev = { messages: 42 };
        const next = StatsReducer(prev, setStat({ name: "messages", value: 42 }));
        // Immer returns the original state reference when the reducer returns without mutating.
        expect(next).toBe(prev);
    });

    it("treats strict-equality strictly: 42 (number) vs '42' (string) is a change", () => {
        const prev: NodeJS.Dict<any> = { messages: 42 };
        const next = StatsReducer(prev, setStat({ name: "messages", value: "42" }));
        expect(next).not.toBe(prev);
        expect(next.messages).toBe("42");
    });
});
