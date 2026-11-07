import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { useAdminAction, type AdminAction, type AdminActionOutcome } from './UseAdminAction';

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
    return { promise, resolve, reject };
};

// The hook keeps its actions for the whole page (this module), so every test uses its own group.
let groups = 0;
const newGroup = (): string => `test-group-${++groups}`;

type Outcome = AdminActionOutcome<unknown[], string>;

/** Mounts one field of `group`; `renders` records `busy` as of each render. */
const mountField = (
    group: string,
    call: (...args: unknown[]) => Promise<string>,
    options: { overdueMs?: number; strict?: boolean } = {}
) => {
    const onSettled = vi.fn<(outcome: Outcome) => void>();
    const renders: boolean[] = [];
    const view = renderHook(
        () => {
            const action = useAdminAction(group, call, { onSettled, overdueMs: options.overdueMs });
            renders.push(action.busy);
            return action;
        },
        options.strict ? { wrapper: StrictMode } : undefined
    );
    return { ...view, onSettled, renders };
};

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe('useAdminAction', () => {
    test('start calls the action once and hands its answer to onSettled', async () => {
        const request = deferred<string>();
        const call = vi.fn((..._args: unknown[]) => request.promise);
        const field = mountField(newGroup(), call);
        expect(field.result.current.busy).toBe(false);

        let started = false;
        act(() => { started = field.result.current.start('backup', 7); });
        expect(started).toBe(true);
        expect(call).toHaveBeenCalledExactlyOnceWith('backup', 7);
        expect(field.result.current.busy).toBe(true);
        expect(field.result.current.running).toEqual({ args: ['backup', 7], overdue: false });

        await act(async () => { request.resolve('done'); });
        expect(field.onSettled).toHaveBeenCalledExactlyOnceWith({
            ok: true,
            result: 'done',
            args: ['backup', 7],
            announce: true,
            adopted: false,
            late: false
        });
        expect(field.result.current.busy).toBe(false);
        expect(field.result.current.running).toBeNull();
    });

    test('a second start while the action runs sends nothing, also in the same event', async () => {
        const request = deferred<string>();
        const call = vi.fn(() => request.promise);
        const field = mountField(newGroup(), call);

        const results: boolean[] = [];
        act(() => {
            results.push(field.result.current.start());
            // Same event, before React renders "busy": busy still says false, busyNow already knows.
            expect(field.result.current.busy).toBe(false);
            expect(field.result.current.busyNow()).toBe(true);
            results.push(field.result.current.start());
        });
        expect(results).toEqual([true, false]);
        expect(field.result.current.start()).toBe(false);
        expect(call).toHaveBeenCalledTimes(1);

        await act(async () => { request.resolve('done'); });
        expect(field.onSettled).toHaveBeenCalledTimes(1);
        expect(field.result.current.busyNow()).toBe(false);
    });

    test('a failed or throwing action reports ok: false and frees its group', async () => {
        const failure = new Error('declined');
        const request = deferred<string>();
        const field = mountField(newGroup(), () => request.promise);

        act(() => { field.result.current.start(); });
        await act(async () => { request.reject(failure); });
        expect(field.onSettled).toHaveBeenLastCalledWith(expect.objectContaining({ ok: false, error: failure }));
        expect(field.result.current.busy).toBe(false);

        const thrown = new Error('thrown before any request');
        const throwing = mountField(newGroup(), () => { throw thrown; });
        let started = false;
        await act(async () => { started = throwing.result.current.start(); });
        expect(started).toBe(true);
        expect(throwing.onSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: false, error: thrown }));
        expect(throwing.result.current.busy).toBe(false);
        expect(throwing.result.current.busyNow()).toBe(false);
    });

    test('actions of one group exclude one another; other groups are not affected', async () => {
        const group = newGroup();
        const run = deferred<string>();
        const runCall = vi.fn(() => run.promise);
        const testCall = vi.fn(async () => 'tested');
        const otherCall = vi.fn(async () => 'other');
        const runField = mountField(group, runCall);
        const testField = mountField(group, testCall);
        const otherField = mountField(newGroup(), otherCall);

        act(() => { runField.result.current.start(); });
        expect(testField.result.current.busy).toBe(true);
        expect(testField.result.current.start()).toBe(false);
        expect(testCall).not.toHaveBeenCalled();

        await act(async () => { otherField.result.current.start(); });
        expect(otherCall).toHaveBeenCalledTimes(1);
        expect(otherField.onSettled).toHaveBeenCalledWith(expect.objectContaining({ ok: true, result: 'other' }));

        await act(async () => { run.resolve('ran'); });
        expect(testField.result.current.busy).toBe(false);
        await act(async () => { testField.result.current.start(); });
        expect(testCall).toHaveBeenCalledTimes(1);
    });

    test('every mounted field sees the action, and exactly one of them announces its answer', async () => {
        const group = newGroup();
        const request = deferred<string>();
        const call = vi.fn(() => request.promise);
        const first = mountField(group, call);
        const second = mountField(group, call);

        act(() => { first.result.current.start(); });
        expect(second.result.current.busy).toBe(true);
        expect(second.result.current.start()).toBe(false);

        await act(async () => { request.resolve('done'); });
        expect(first.onSettled).toHaveBeenCalledTimes(1);
        expect(second.onSettled).toHaveBeenCalledTimes(1);
        const announced = [first, second].filter(field => field.onSettled.mock.calls[0][0].announce);
        expect(announced).toHaveLength(1);
        expect(second.onSettled).toHaveBeenCalledWith(expect.objectContaining({ ok: true, result: 'done' }));
        expect(first.result.current.busy).toBe(false);
        expect(second.result.current.busy).toBe(false);
        expect(call).toHaveBeenCalledTimes(1);
    });

    test('an unmounted field gets nothing; a field mounted again is busy from its first render and gets the answer', async () => {
        const group = newGroup();
        const request = deferred<string>();
        const call = vi.fn(() => request.promise);
        const first = mountField(group, call);
        act(() => { first.result.current.start(); });
        first.unmount();

        const again = mountField(group, call);
        expect(again.renders[0]).toBe(true);
        expect(again.result.current.start()).toBe(false);
        expect(call).toHaveBeenCalledTimes(1);

        await act(async () => { request.resolve('done'); });
        expect(first.onSettled).not.toHaveBeenCalled();
        expect(again.onSettled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ ok: true, result: 'done', announce: true, adopted: false })
        );
        expect(again.result.current.busy).toBe(false);
    });

    test('an answer that comes while no field is mounted waits for the next one, which gets it once', async () => {
        const group = newGroup();
        const request = deferred<string>();
        const call = vi.fn(() => request.promise);
        const first = mountField(group, call);
        act(() => { first.result.current.start(); });
        first.unmount();
        await act(async () => { request.resolve('done while away'); });

        const next = mountField(group, call, { strict: true });
        // Busy until the answer is handed over, so the field does not act on a stale view meanwhile.
        expect(next.renders[0]).toBe(true);
        expect(next.onSettled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ ok: true, result: 'done while away', announce: true, adopted: true })
        );
        expect(next.result.current.busy).toBe(false);
        expect(first.onSettled).not.toHaveBeenCalled();

        const later = mountField(group, call);
        expect(later.renders[0]).toBe(false);
        expect(later.onSettled).not.toHaveBeenCalled();
    });

    test('it never stops waiting; overdue only reports a slow action', async () => {
        vi.useFakeTimers();
        const slow = deferred<string>();
        const field = mountField(newGroup(), () => slow.promise, { overdueMs: 4000 });
        act(() => { field.result.current.start(); });

        await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
        expect(field.result.current.running?.overdue).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(field.result.current.running?.overdue).toBe(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
        expect(field.result.current.busy).toBe(true);
        expect(field.onSettled).not.toHaveBeenCalled();

        await act(async () => { slow.resolve('finally'); });
        expect(field.onSettled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ ok: true, result: 'finally', late: true })
        );

        const quick = deferred<string>();
        const unbounded = mountField(newGroup(), () => quick.promise);
        act(() => { unbounded.result.current.start(); });
        expect(vi.getTimerCount()).toBe(0);
        await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
        expect(unbounded.result.current.running).toEqual({ args: [], overdue: false });
        await act(async () => { quick.resolve('answered'); });
        expect(unbounded.onSettled).toHaveBeenCalledWith(expect.objectContaining({ late: false }));
    });

    test('an action started before a field finished mounting still reaches it', async () => {
        const group = newGroup();
        const request = deferred<string>();
        const onSettled = vi.fn();
        const view = renderHook(() => {
            const action: AdminAction<[]> = useAdminAction(group, () => request.promise, { onSettled });
            const { start } = action;
            // A layout effect runs before the hook's own (passive) effect has joined the group.
            useLayoutEffect(() => { start(); }, [start]);
            return action;
        });
        expect(view.result.current.busy).toBe(true);
        await act(async () => { request.resolve('done'); });
        expect(onSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true, result: 'done' }));
        expect(view.result.current.busy).toBe(false);
    });
});
