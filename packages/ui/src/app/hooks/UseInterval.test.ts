import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

import { useInterval } from "./UseInterval";

// useInterval schedules `callback` on a repeating setInterval(delay). It keeps the
// latest callback in a ref (so a re-render swaps the callback without resetting the
// timer), skips scheduling when delay is null, and clears the interval on unmount.
describe("useInterval", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test("fires the callback repeatedly on the given delay", () => {
        const callback = vi.fn();
        renderHook(() => useInterval(callback, 1000));

        expect(callback).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(1000);
        });
        expect(callback).toHaveBeenCalledTimes(1);

        act(() => {
            vi.advanceTimersByTime(2000);
        });
        expect(callback).toHaveBeenCalledTimes(3);
    });

    test("invokes the latest callback after a rerender, not the original", () => {
        const first = vi.fn();
        const second = vi.fn();

        const { rerender } = renderHook(({ cb }) => useInterval(cb, 1000), {
            initialProps: { cb: first }
        });

        // Swap in a brand-new callback before any tick fires.
        rerender({ cb: second });

        act(() => {
            vi.advanceTimersByTime(1000);
        });

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });

    test("does not schedule anything when delay is null", () => {
        const callback = vi.fn();
        renderHook(() => useInterval(callback, null));

        act(() => {
            vi.advanceTimersByTime(10000);
        });

        expect(callback).not.toHaveBeenCalled();
    });

    test("still schedules when delay is 0 (0 is a valid delay, unlike null)", () => {
        // A 0-delay interval fires continuously, so advancing fake timers would
        // loop forever. Instead assert the source's `delay !== 0` carve-out
        // directly: delay=0 must still call setInterval (with 0), whereas null
        // must not schedule anything at all.
        const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

        const callback = vi.fn();
        renderHook(() => useInterval(callback, 0));

        // If 0 were treated like null, setInterval would never be called.
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 0);

        setIntervalSpy.mockRestore();
    });

    test("does not schedule anything (no setInterval) when delay is null", () => {
        const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

        const callback = vi.fn();
        renderHook(() => useInterval(callback, null));

        // The null branch returns before setInterval; contrast with delay=0.
        expect(setIntervalSpy).not.toHaveBeenCalled();

        setIntervalSpy.mockRestore();
    });

    test("stops firing after the hook unmounts", () => {
        const callback = vi.fn();
        const { unmount } = renderHook(() => useInterval(callback, 1000));

        act(() => {
            vi.advanceTimersByTime(1000);
        });
        expect(callback).toHaveBeenCalledTimes(1);

        unmount();

        act(() => {
            vi.advanceTimersByTime(5000);
        });
        // No further calls once the interval is cleared.
        expect(callback).toHaveBeenCalledTimes(1);
    });
});
