import { afterEach, describe, expect, it, vi } from "vitest";
import { withTimeout } from "./TimeoutUtils";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

// A symbol is only ever equal to itself, so these checks prove the exact value is passed through.
const TIMEOUT = Symbol("test-timeout");

afterEach(() => {
    vi.useRealTimers();
});

describe("withTimeout", () => {
    it("resolves with the request's own value and clears its timer", async () => {
        vi.useFakeTimers();
        const request = deferred<string>();
        const waiting = withTimeout(request.promise, 4_000, TIMEOUT);
        expect(vi.getTimerCount()).toBe(1);

        request.resolve("status");

        await expect(waiting).resolves.toBe("status");
        expect(vi.getTimerCount()).toBe(0);
    });

    it("passes the request's own rejection through unchanged and clears its timer", async () => {
        vi.useFakeTimers();
        const failure = new Error("request failed");
        const request = deferred<string>();
        const waiting = withTimeout(request.promise, 4_000, TIMEOUT);

        request.reject(failure);

        await expect(waiting).rejects.toBe(failure);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("rejects with the exact timeout value when the deadline passes, and not before", async () => {
        vi.useFakeTimers();
        const request = deferred<string>();
        const outcome = vi.fn();
        void withTimeout(request.promise, 4_000, TIMEOUT).then(
            value => outcome("resolved", value),
            reason => outcome("rejected", reason)
        );

        await vi.advanceTimersByTimeAsync(3_999);
        expect(outcome).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toHaveBeenCalledExactlyOnceWith("rejected", TIMEOUT);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps watching the request after the deadline, so a late failure is not an unhandled rejection", async () => {
        const unhandled = vi.fn();
        process.on("unhandledRejection", unhandled);
        try {
            const request = deferred<string>();
            await expect(withTimeout(request.promise, 1, TIMEOUT)).rejects.toBe(TIMEOUT);

            request.reject(new Error("late failure"));
            // Node reports unhandled rejections after the current task, so wait for one real task.
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off("unhandledRejection", unhandled);
        }
    });
});
