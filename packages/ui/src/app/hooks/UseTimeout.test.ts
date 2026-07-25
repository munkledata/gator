import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

import { useTimeout } from "./UseTimeout";

// useTimeout schedules `callback` once via setTimeout(delay). It keeps the latest
// callback in a ref (so a re-render swaps the callback without restarting the timer),
// skips scheduling when delay is null, and clears the timeout on unmount.
describe("useTimeout", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test("fires the callback once after the delay elapses", () => {
        const callback = vi.fn();
        renderHook(() => useTimeout(callback, 1000));

        expect(callback).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(999);
        });
        expect(callback).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(callback).toHaveBeenCalledTimes(1);

        // A timeout does not repeat.
        act(() => {
            vi.advanceTimersByTime(5000);
        });
        expect(callback).toHaveBeenCalledTimes(1);
    });

    test("invokes the latest callback after a rerender, not the original", () => {
        const first = vi.fn();
        const second = vi.fn();

        const { rerender } = renderHook(({ cb }) => useTimeout(cb, 1000), {
            initialProps: { cb: first }
        });

        // Swap in a brand-new callback before the timeout fires.
        rerender({ cb: second });

        act(() => {
            vi.advanceTimersByTime(1000);
        });

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });

    test("does not schedule anything when delay is null", () => {
        const callback = vi.fn();
        renderHook(() => useTimeout(callback, null));

        act(() => {
            vi.advanceTimersByTime(10000);
        });

        expect(callback).not.toHaveBeenCalled();
    });

    test("schedules the timeout when delay is 0 (0 is a valid delay, unlike null)", () => {
        const callback = vi.fn();
        renderHook(() => useTimeout(callback, 0));

        expect(callback).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(0);
        });

        expect(callback).toHaveBeenCalledTimes(1);
    });

    test("does not fire after the hook unmounts", () => {
        const callback = vi.fn();
        const { unmount } = renderHook(() => useTimeout(callback, 1000));

        unmount();

        act(() => {
            vi.advanceTimersByTime(5000);
        });

        expect(callback).not.toHaveBeenCalled();
    });
});
