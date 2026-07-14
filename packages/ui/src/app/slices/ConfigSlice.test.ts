import { describe, it, expect, vi, beforeEach } from "vitest";

// ConfigSlice reducers fire a network side-effect: `invoke('set-config', ...)` from
// 'lib/apiClient' is called INSIDE the reducer when saveToDb !== false. Mock the exact
// specifier the slice imports so no real socket traffic happens and we can assert calls.
vi.mock("lib/apiClient", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

import { invoke } from "lib/apiClient";
import ConfigReducer, { setConfig, setConfigBulk } from "./ConfigSlice";

const mockInvoke = vi.mocked(invoke);

beforeEach(() => {
    vi.clearAllMocks();
});

describe("ConfigSlice.setConfig", () => {
    it("writes the value into state and fires invoke('set-config') by default (saveToDb undefined)", () => {
        const next = ConfigReducer({}, setConfig({ name: "foo", value: "bar" }));

        expect(next.foo).toBe("bar");
        // saveToDb ?? true -> true, so the change is pushed to the backend.
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(mockInvoke).toHaveBeenCalledWith("set-config", { foo: "bar" });
    });

    it("writes the value but does NOT invoke when saveToDb is false (server-originated update)", () => {
        const next = ConfigReducer({}, setConfig({ name: "foo", value: "bar", saveToDb: false }));

        expect(next.foo).toBe("bar");
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it("short-circuits the state write when the value is unchanged (no mutation)", () => {
        const prev = { foo: "bar" };
        // saveToDb: false so invoke is not a factor; the early `return` skips the assignment.
        const next = ConfigReducer(prev, setConfig({ name: "foo", value: "bar", saveToDb: false }));

        // Immer returns the ORIGINAL state object when nothing is mutated.
        expect(next).toBe(prev);
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it("still invokes for an unchanged value when saveToDb is true, even though state is not rewritten", () => {
        // Non-obvious ordering: the invoke() call happens BEFORE the `state === value` early return,
        // so an unchanged value with saveToDb:true still pushes to the backend but skips the write.
        const prev = { foo: "bar" };
        const next = ConfigReducer(prev, setConfig({ name: "foo", value: "bar" }));

        expect(next).toBe(prev); // no state mutation
        expect(mockInvoke).toHaveBeenCalledExactlyOnceWith("set-config", { foo: "bar" });
    });
});

describe("ConfigSlice.setConfigBulk", () => {
    it("applies every item, invoking only for those with saveToDb !== false", () => {
        const next = ConfigReducer(
            {},
            setConfigBulk([
                { name: "a", value: 1 }, // default -> invoke
                { name: "b", value: 2, saveToDb: false }, // server-originated -> no invoke
                { name: "c", value: 3, saveToDb: true } // explicit -> invoke
            ])
        );

        expect(next).toEqual({ a: 1, b: 2, c: 3 });
        expect(mockInvoke).toHaveBeenCalledTimes(2);
        expect(mockInvoke).toHaveBeenCalledWith("set-config", { a: 1 });
        expect(mockInvoke).toHaveBeenCalledWith("set-config", { c: 3 });
        expect(mockInvoke).not.toHaveBeenCalledWith("set-config", { b: 2 });
    });

    it("skips the state write for an unchanged item via `continue` but still invokes it", () => {
        // Non-obvious: the per-item invoke fires before the `state === value` continue,
        // so an unchanged item is re-pushed to the backend while a changed sibling is written.
        const prev = { a: 1 };
        const next = ConfigReducer(
            prev,
            setConfigBulk([
                { name: "a", value: 1 }, // unchanged -> invoke, but no write
                { name: "b", value: 2 } // new -> invoke + write
            ])
        );

        expect(next).toEqual({ a: 1, b: 2 });
        expect(mockInvoke).toHaveBeenCalledTimes(2);
    });
});
