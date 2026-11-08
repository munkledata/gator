import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { daemonConnected, daemonDisconnected } from 'lib/daemonConnection';
import { useStatusRead, type StatusReadOptions } from './UseStatusRead';

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
    return { promise, resolve, reject };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

const advance = async (milliseconds: number): Promise<void> => {
    await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
};

const mountRead = (read: () => Promise<string>, options?: StatusReadOptions, strict = false) =>
    renderHook((props: StatusReadOptions | undefined) => useStatusRead(read, props), {
        initialProps: options,
        ...(strict ? { wrapper: StrictMode } : {})
    });

describe('useStatusRead', () => {
    test('reads once when it mounts and shows the answer as fresh', async () => {
        const first = deferred<string>();
        const read = vi.fn(() => first.promise);
        const { result } = mountRead(read);
        expect(result.current).toMatchObject({ value: null, fresh: false, pending: true, failed: false, alert: false });

        await act(async () => { first.resolve('running'); });
        expect(read).toHaveBeenCalledTimes(1);
        expect(result.current).toMatchObject({ value: 'running', fresh: true, pending: false, failed: false });
    });

    test('Strict Mode replays the mount with one request, and a refresh while a read runs joins it', async () => {
        const first = deferred<string>();
        const read = vi.fn(() => first.promise);
        const { result } = mountRead(read, undefined, true);
        await advance(0);
        act(() => {
            result.current.refresh();
            result.current.refresh();
        });
        await advance(0);
        expect(read).toHaveBeenCalledTimes(1);

        await act(async () => { first.resolve('one answer'); });
        expect(result.current).toMatchObject({ value: 'one answer', fresh: true, pending: false });
    });

    test('stops waiting after the deadline, keeps the last value, and ignores the late answer', async () => {
        const hung = deferred<string>();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('running')
            .mockReturnValueOnce(hung.promise)
            .mockResolvedValueOnce('stopped');
        const { result } = mountRead(read);
        await advance(0);
        act(() => { result.current.refresh(); });

        await advance(3999);
        expect(result.current.pending).toBe(true);
        await advance(1);
        expect(result.current).toMatchObject({ value: 'running', fresh: false, pending: false, failed: true, alert: true });

        await act(async () => { hung.resolve('late'); });
        expect(result.current.value).toBe('running');

        // The abandoned request is not joined: a new read goes out.
        act(() => { result.current.refresh(); });
        await advance(0);
        expect(read).toHaveBeenCalledTimes(3);
        expect(result.current).toMatchObject({ value: 'stopped', fresh: true, failed: false, alert: false });
    });

    test('with timeoutMs null it waits as long as the request takes', async () => {
        const slow = deferred<string>();
        const { result } = mountRead(() => slow.promise, { timeoutMs: null });
        await advance(10 * 60_000);
        expect(result.current).toMatchObject({ pending: true, failed: false });
        await act(async () => { slow.resolve('1.2.3.4'); });
        expect(result.current).toMatchObject({ value: '1.2.3.4', fresh: true, pending: false });
    });

    test('a failed read keeps the last value; only a read that is not quiet raises the alert', async () => {
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('running')
            .mockRejectedValueOnce(new Error('quiet failure'))
            .mockRejectedValueOnce(new Error('asked failure'))
            .mockResolvedValueOnce('recovered');
        const { result } = mountRead(read);
        await advance(0);

        act(() => { result.current.refresh({ quiet: true }); });
        await advance(0);
        expect(result.current).toMatchObject({ value: 'running', fresh: false, failed: true, alert: false });

        act(() => { result.current.refresh(); });
        await advance(0);
        expect(result.current).toMatchObject({ value: 'running', fresh: false, failed: true, alert: true });

        act(() => { result.current.refresh({ quiet: true }); });
        expect(result.current).toMatchObject({ pending: true, failed: false, alert: true });
        await advance(0);
        expect(result.current).toMatchObject({ value: 'recovered', fresh: true, failed: false, alert: false });
    });

    test('a read that throws before sending anything is a failed read', async () => {
        const { result } = mountRead(() => { throw new Error('no client'); });
        await advance(0);
        expect(result.current).toMatchObject({ value: null, pending: false, failed: true, alert: true });
    });

    test('invalidate drops the answer of a read already sent, and the next refresh sends a new one', async () => {
        const before = deferred<string>();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('disabled')
            .mockReturnValueOnce(before.promise)
            .mockResolvedValueOnce('running');
        const { result } = mountRead(read);
        await advance(0);
        act(() => { result.current.refresh(); });

        act(() => { result.current.invalidate(); });
        expect(result.current).toMatchObject({ value: 'disabled', fresh: false, pending: false, alert: false });
        await act(async () => { before.resolve('answer from before the change'); });
        expect(result.current).toMatchObject({ value: 'disabled', fresh: false });

        act(() => { result.current.refresh(); });
        await advance(0);
        expect(read).toHaveBeenCalledTimes(3);
        expect(result.current).toMatchObject({ value: 'running', fresh: true });
    });

    test('accept shows a value as current and drops an older read', async () => {
        const older = deferred<string>();
        const { result } = mountRead(() => older.promise);
        act(() => { result.current.accept('from the action'); });
        expect(result.current).toMatchObject({ value: 'from the action', fresh: true, pending: false, failed: false });

        await act(async () => { older.resolve('older read'); });
        expect(result.current.value).toBe('from the action');
    });

    test('paused at mount sends no first read', async () => {
        const read = vi.fn(async () => 'never');
        const { result } = mountRead(read, { paused: true, pollMs: 5000 });
        expect(result.current.pending).toBe(false);
        await advance(30_000);
        expect(read).not.toHaveBeenCalled();
    });

    test('polls every pollMs while not paused, not overlapping a read, and not after a timeout', async () => {
        const hung = deferred<string>();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('first')
            .mockResolvedValueOnce('second')
            .mockReturnValueOnce(hung.promise)
            .mockResolvedValueOnce('retried')
            .mockResolvedValue('later');
        const view = mountRead(read, { pollMs: 5000 });
        await advance(0);
        expect(read).toHaveBeenCalledTimes(1);

        await advance(5000);
        expect(read).toHaveBeenCalledTimes(2);
        expect(view.result.current.value).toBe('second');

        view.rerender({ pollMs: 5000, paused: true });
        await advance(10_000);
        expect(read).toHaveBeenCalledTimes(2);

        view.rerender({ pollMs: 5000 });
        await advance(5000);
        expect(read).toHaveBeenCalledTimes(3);
        // The poll ran out of time: quietly stale, and no further polls until a read is asked for.
        await advance(4000);
        expect(view.result.current).toMatchObject({ value: 'second', fresh: false, failed: true, alert: false });
        await advance(20_000);
        expect(read).toHaveBeenCalledTimes(3);

        act(() => { view.result.current.refresh(); });
        await advance(0);
        expect(read).toHaveBeenCalledTimes(4);
        await advance(5000);
        expect(read).toHaveBeenCalledTimes(5);
        expect(view.result.current.value).toBe('later');
    });

    test('a poll does not join a running read, so that read can still raise the alert', async () => {
        const asked = deferred<string>();
        const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('first').mockReturnValueOnce(asked.promise);
        const { result } = mountRead(read, { pollMs: 1000, timeoutMs: null });
        await advance(0);
        act(() => { result.current.refresh(); });
        await advance(3000);
        expect(read).toHaveBeenCalledTimes(2);

        await act(async () => { asked.reject(new Error('down')); });
        expect(result.current).toMatchObject({ failed: true, alert: true });
    });

    test('after a reconnect it reads again, quietly, unless paused, and not after unmounting', async () => {
        const reconnect = (): void => act(() => {
            daemonDisconnected();
            daemonConnected();
        });
        // The first connect; the reconnects below come after it.
        daemonConnected();
        const read = vi.fn<() => Promise<string>>()
            .mockResolvedValueOnce('before the restart')
            .mockRejectedValueOnce(new Error('the daemon is still starting'))
            .mockResolvedValueOnce('after the restart');
        const { result, rerender, unmount } = mountRead(read);
        await advance(0);
        expect(result.current).toMatchObject({ value: 'before the restart', fresh: true });

        // Paused: a save or an action will bring the news.
        rerender({ paused: true });
        reconnect();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(1);

        rerender({ paused: false });
        reconnect();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(2);
        expect(result.current).toMatchObject({ value: 'before the restart', fresh: false, failed: true, alert: false });

        reconnect();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(3);
        expect(result.current).toMatchObject({ value: 'after the restart', fresh: true, failed: false });

        unmount();
        reconnect();
        await advance(0);
        expect(read).toHaveBeenCalledTimes(3);
    });

    test('unmounting stops polling and a late answer changes nothing', async () => {
        const pending = deferred<string>();
        const read = vi.fn(() => pending.promise);
        const view = mountRead(read, { pollMs: 5000 });
        view.unmount();
        await advance(30_000);
        await act(async () => { pending.resolve('late'); });
        expect(read).toHaveBeenCalledTimes(1);
        expect(view.result.current.value).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });
});
