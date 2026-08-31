import { useCallback, useEffect, useRef, useState } from 'react';

const READ_TIMEOUT_MS = 4000;

export const useBoundedRead = <T>(
    read: () => Promise<T>,
    enabled = true
): readonly [T | null | undefined, () => void] => {
    const [value, setValue] = useState<T | null | undefined>();
    const generationRef = useRef(0);
    const requestRef = useRef<Promise<T> | null>(null);

    const refresh = useCallback((): void => {
        if (!enabled) return;
        const generation = ++generationRef.current;
        setValue(undefined);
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

    useEffect(() => {
        if (enabled) refresh();
        return () => {
            generationRef.current += 1;
        };
    }, [enabled, refresh]);

    return [value, refresh];
};
