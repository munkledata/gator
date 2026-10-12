/**
 * Wait for a request the caller has already started or queued (for example with
 * Promise.resolve().then(...)), but stop waiting after `ms` milliseconds.
 *
 * - If the request settles first, its own result or rejection is passed through unchanged.
 * - Otherwise the returned promise rejects with exactly `timeoutValue`.
 * - Stopping the wait does not cancel the request. Promise.race keeps a handler on it, so a late
 *   result is ignored and a late rejection is not reported as unhandled.
 * - The timer is cleared when the wait ends.
 */
export const withTimeout = async <T>(request: Promise<T>, ms: number, timeoutValue: unknown): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(timeoutValue), ms);
    });
    try {
        return await Promise.race([request, timeout]);
    } finally {
        clearTimeout(timeoutId);
    }
};
