import { useCallback, useEffect, useRef, useState } from 'react';
import { onDaemonReconnect } from 'lib/daemonConnection';

const READ_TIMEOUT_MS = 4000;
const AUTO_REFRESH_MS = 10_000;

export const useBoundedRead = <T>(
    read: () => Promise<T>,
    enabled = true,
    options?: { autoRefresh?: boolean }
): readonly [T | null | undefined, () => void] => {
    const autoRefresh = options?.autoRefresh ?? false;
    const [value, setValue] = useState<T | null | undefined>();
    const generationRef = useRef(0);
    const requestRef = useRef<Promise<T> | null>(null);
    const pendingReadsRef = useRef(0);

    const startRead = useCallback((automatic: boolean): void => {
        // The display deadline does not cancel HTTP or desktop-bridge work. Automatic refresh
        // waits for every underlying read to settle; explicit retry after timeout remains usable.
        if (!enabled) return;
        if (automatic && pendingReadsRef.current > 0) {
            // A successful manual retry can coexist with an older hung transport. Once the
            // next refresh is due, its result must not look current when polling cannot run.
            if (requestRef.current === null) setValue(null);
            return;
        }
        const generation = ++generationRef.current;
        if (!automatic) setValue(undefined);
        let request = requestRef.current;
        if (request === null) {
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<never>((_resolve, reject) => {
                timeoutId = setTimeout(() => reject(new Error()), READ_TIMEOUT_MS);
            });
            let readRequest: Promise<T>;
            try {
                readRequest = read();
            } catch (error) {
                readRequest = Promise.reject(error);
            }
            pendingReadsRef.current += 1;
            const settled = (): void => { pendingReadsRef.current -= 1; };
            void readRequest.then(settled, settled);
            request = Promise.race([readRequest, timeout]).finally(() => {
                if (timeoutId !== undefined) clearTimeout(timeoutId);
            });
            requestRef.current = request;
            const clearRequest = (): void => {
                if (requestRef.current === request) requestRef.current = null;
            };
            void request.then(clearRequest, clearRequest);
        }
        void request.then(
            result => {
                if (generation === generationRef.current) setValue(result);
            },
            () => {
                if (generation === generationRef.current) setValue(null);
            }
        );
    }, [enabled, read]);

    const refresh = useCallback((): void => { startRead(false); }, [startRead]);

    useEffect(() => {
        if (enabled && (!autoRefresh || document.visibilityState === 'visible')) refresh();
        if (!enabled || !autoRefresh) return () => { generationRef.current += 1; };

        const refreshVisible = (): void => {
            if (document.visibilityState === 'visible') startRead(true);
        };
        const interval = setInterval(refreshVisible, AUTO_REFRESH_MS);
        window.addEventListener('focus', refreshVisible);
        document.addEventListener('visibilitychange', refreshVisible);
        return () => {
            generationRef.current += 1;
            clearInterval(interval);
            window.removeEventListener('focus', refreshVisible);
            document.removeEventListener('visibilitychange', refreshVisible);
        };
    }, [autoRefresh, enabled, refresh, startRead]);

    // After a reconnect the daemon may have restarted: read again, like a refresh.
    useEffect(() => onDaemonReconnect(refresh), [refresh]);

    return [value, refresh];
};
