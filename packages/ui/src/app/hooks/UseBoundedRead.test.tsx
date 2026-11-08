import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { daemonConnected, daemonDisconnected } from 'lib/daemonConnection';
import { useBoundedRead } from './UseBoundedRead';

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
    return { promise, resolve, reject };
};

let visibility: DocumentVisibilityState;

beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

const advance = async (milliseconds: number): Promise<void> => {
    await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
};

describe('useBoundedRead automatic refresh', () => {
    test('default reads remain manual even when time, focus, and visibility change', async () => {
        const read = vi.fn(async () => 'current');
        const { result } = renderHook(() => useBoundedRead(read));
        await advance(30_000);
        await act(async () => {
            window.dispatchEvent(new Event('focus'));
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.current[0]).toBe('current');
        await act(async () => { result.current[1](); });
        expect(read).toHaveBeenCalledTimes(2);
    });

    test('polls every ten visible seconds without hiding the last result during the bounded read', async () => {
        const next = deferred<string>();
        const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('healthy').mockReturnValueOnce(next.promise);
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        await advance(9_999);
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.current[0]).toBe('healthy');
        await advance(1);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current[0]).toBe('healthy');
        await act(async () => { next.resolve('degraded'); });
        expect(result.current[0]).toBe('degraded');
    });

    test('hidden panels do not read and visibility return plus focus coalesce immediately', async () => {
        visibility = 'hidden';
        const pending = deferred<string>();
        const read = vi.fn(() => pending.promise);
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        await advance(30_000);
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        expect(read).not.toHaveBeenCalled();
        await act(async () => {
            visibility = 'visible';
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('focus'));
        });
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => { pending.resolve('current'); });
        expect(result.current[0]).toBe('current');
        await act(async () => {
            visibility = 'hidden';
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await advance(30_000);
        expect(read).toHaveBeenCalledTimes(1);
    });

    test('a failed automatic read removes the old success and a later tick can recover', async () => {
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('healthy').mockRejectedValueOnce(new Error('private detail'))
            .mockResolvedValueOnce('recovered');
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        await advance(10_000);
        expect(result.current[0]).toBeNull();
        await advance(10_000);
        expect(result.current[0]).toBe('recovered');
        expect(read).toHaveBeenCalledTimes(3);
    });

    test('timeout removes old success without overlapping or accepting the abandoned physical response', async () => {
        const stuck = deferred<string>();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('healthy').mockReturnValueOnce(stuck.promise).mockResolvedValueOnce('fresh');
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        await advance(10_000);
        await advance(4_000);
        expect(result.current[0]).toBeNull();
        await act(async () => {
            window.dispatchEvent(new Event('focus'));
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await advance(20_000);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current[0]).toBeNull();
        await act(async () => { stuck.resolve('abandoned'); });
        expect(result.current[0]).toBeNull();
        await advance(6_000);
        expect(read).toHaveBeenCalledTimes(3);
        expect(result.current[0]).toBe('fresh');
    });

    test('manual retry after timeout works while automatic reads wait for all abandoned requests', async () => {
        const first = deferred<string>();
        const retry = deferred<string>();
        const read = vi.fn<() => Promise<string>>()
            .mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise).mockResolvedValue('fresh');
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        await act(async () => { result.current[1](); });
        expect(read).toHaveBeenCalledTimes(1);
        await advance(4_000);
        expect(result.current[0]).toBeNull();
        await act(async () => { result.current[1](); });
        expect(read).toHaveBeenCalledTimes(2);
        await act(async () => { retry.resolve('retried'); });
        expect(result.current[0]).toBe('retried');
        await advance(26_000);
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current[0]).toBeNull();
        await act(async () => { first.resolve('abandoned'); });
        expect(result.current[0]).toBeNull();
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        expect(read).toHaveBeenCalledTimes(3);
        expect(result.current[0]).toBe('fresh');
    });

    test('disabled reads admit no initial, timer, focus, or visibility request', async () => {
        const read = vi.fn(async () => 'current');
        renderHook(() => useBoundedRead(read, false, { autoRefresh: true }));
        await advance(30_000);
        await act(async () => {
            window.dispatchEvent(new Event('focus'));
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(read).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('unmount removes recurring timers and event listeners and fences a late response', async () => {
        const pending = deferred<string>();
        const read = vi.fn(() => pending.promise);
        const { result, unmount } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }));
        unmount();
        await advance(30_000);
        await act(async () => {
            pending.resolve('late');
            window.dispatchEvent(new Event('focus'));
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.current[0]).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a reconnect reads again like a refresh, but not while disabled or after unmounting', async () => {
        const reconnect = (): void => act(() => {
            daemonDisconnected();
            daemonConnected();
        });
        // The first connect; the reconnects below come after it.
        daemonConnected();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('before the restart')
            .mockResolvedValueOnce('after the restart');
        const { result, rerender, unmount } = renderHook(
            ({ enabled }: { enabled: boolean }) => useBoundedRead(read, enabled),
            { initialProps: { enabled: true } }
        );
        await advance(0);
        expect(result.current[0]).toBe('before the restart');

        reconnect();
        // Like a refresh, the answer from before the restart is no longer shown while the new read runs.
        expect(result.current[0]).toBeUndefined();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current[0]).toBe('after the restart');

        rerender({ enabled: false });
        reconnect();
        await advance(0);
        unmount();
        reconnect();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(2);
    });

    test('StrictMode effect replay shares the pending read and leaves one polling lifetime', async () => {
        const pending = deferred<string>();
        const read = vi.fn<() => Promise<string>>().mockReturnValueOnce(pending.promise).mockResolvedValue('current');
        const { result } = renderHook(() => useBoundedRead(read, true, { autoRefresh: true }), {
            wrapper: StrictMode
        });
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => { pending.resolve('initial'); });
        expect(result.current[0]).toBe('initial');
        await advance(10_000);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current[0]).toBe('current');
    });
});
