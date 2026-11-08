import { useCallback, useEffect, useRef, useState } from 'react';
import { onDaemonReconnect } from 'lib/daemonConnection';
import { withTimeout } from '../utils/TimeoutUtils';

/**
 * The live status a settings widget shows beside its setting and action (keep-awake, Auto Start, the
 * public IP). Unlike useBoundedRead, whose panels hide the last result while they read again and
 * after a failure, this keeps showing the last value and says when it is no longer current.
 *
 * - The first read starts when the widget mounts, unless `paused`.
 * - One request at a time: a refresh while a read runs joins it.
 * - After `timeoutMs` (default 4 s; null: never) it stops waiting, without cancelling the request; its
 *   late answer is not used, and polls wait until the widget asks for a read again.
 * - A failed read keeps the last value, which stops being `fresh`, and sets `failed`. `alert` says a
 *   read that was not `quiet` failed (the widget shows its "unavailable, try again" line).
 * - `invalidate()`: a save or an action is about to change what the server reports. The answer of a
 *   read already sent is not used and the value stops being fresh. It does not read again.
 * - `accept(value)`: show a value that came another way (an action's answer) as current.
 * - An answer that arrives after a newer refresh, `invalidate` or `accept`, or after the widget
 *   unmounted, is not used.
 * - With `pollMs` it reads again, quietly, every `pollMs`, unless `paused`, a read is running or the
 *   last read ran out of time.
 * - After the dashboard reconnects to the daemon (it may have restarted) it reads again, quietly,
 *   unless `paused`.
 */

export interface StatusReadOptions {
    timeoutMs?: number | null;
    pollMs?: number;
    /** No first read and no polls while true (a save or an action will bring the news); `refresh` still reads. */
    paused?: boolean;
}

export interface StatusReadState<T> {
    /** The last value read or accepted; null before the first one. */
    value: T | null;
    /** `value` came from the newest read or `accept`, and nothing has made it out of date since. */
    fresh: boolean;
    /** A read is running and its answer will be used. */
    pending: boolean;
    /** The newest read failed or ran out of time. */
    failed: boolean;
    /** A read that was not quiet failed. Cleared when such a read starts, a read succeeds, or by invalidate/accept. */
    alert: boolean;
}

export interface StatusRead<T> extends StatusReadState<T> {
    refresh: (options?: { quiet?: boolean }) => void;
    invalidate: () => void;
    accept: (value: T) => void;
}

const DEFAULT_TIMEOUT_MS = 4000;
const TIMED_OUT = Symbol('status-read-timed-out');

export const useStatusRead = <T>(read: () => Promise<T>, options: StatusReadOptions = {}): StatusRead<T> => {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs, paused = false } = options;
    const [state, setState] = useState<StatusReadState<T>>(() => ({
        value: null,
        fresh: false,
        pending: !paused,
        failed: false,
        alert: false
    }));
    const readRef = useRef(read);
    readRef.current = read;
    const timeoutRef = useRef(timeoutMs);
    timeoutRef.current = timeoutMs;
    const pausedRef = useRef(paused);
    pausedRef.current = paused;
    const generationRef = useRef(0);
    const requestRef = useRef<Promise<T> | null>(null);
    const pendingRef = useRef(false);
    const timedOutRef = useRef(false);

    const startRead = useCallback((kind: 'asked' | 'quiet' | 'poll'): void => {
        const generation = ++generationRef.current;
        if (kind !== 'poll') timedOutRef.current = false;
        let request = requestRef.current;
        if (request === null) {
            const sent = Promise.resolve().then(() => readRef.current());
            const ms = timeoutRef.current;
            const bounded = ms === null ? sent : withTimeout(sent, ms, TIMED_OUT);
            request = bounded;
            requestRef.current = bounded;
            const forget = (): void => {
                if (requestRef.current === bounded) requestRef.current = null;
            };
            void bounded.then(forget, forget);
        }
        pendingRef.current = true;
        setState(s => ({ ...s, pending: true, failed: false, alert: kind === 'asked' ? false : s.alert }));
        void request.then(
            value => {
                if (generation !== generationRef.current) return;
                pendingRef.current = false;
                timedOutRef.current = false;
                setState({ value, fresh: true, pending: false, failed: false, alert: false });
            },
            (error: unknown) => {
                if (generation !== generationRef.current) return;
                pendingRef.current = false;
                if (error === TIMED_OUT) timedOutRef.current = true;
                setState(s => ({ ...s, fresh: false, pending: false, failed: true, alert: s.alert || kind === 'asked' }));
            }
        );
    }, []);

    const refresh = useCallback(
        (refreshOptions?: { quiet?: boolean }): void => startRead(refreshOptions?.quiet ? 'quiet' : 'asked'),
        [startRead]
    );

    const invalidate = useCallback((): void => {
        generationRef.current += 1;
        requestRef.current = null;
        pendingRef.current = false;
        setState(s => ({ ...s, fresh: false, pending: false, alert: false }));
    }, []);

    const accept = useCallback((value: T): void => {
        generationRef.current += 1;
        requestRef.current = null;
        pendingRef.current = false;
        timedOutRef.current = false;
        setState({ value, fresh: true, pending: false, failed: false, alert: false });
    }, []);

    useEffect(() => {
        if (!pausedRef.current) startRead('asked');
        const poll =
            pollMs === undefined
                ? undefined
                : setInterval(() => {
                      if (pausedRef.current || pendingRef.current || timedOutRef.current) return;
                      startRead('poll');
                  }, pollMs);
        return () => clearInterval(poll);
    }, [pollMs, startRead]);

    useEffect(() => onDaemonReconnect(() => {
        if (!pausedRef.current) startRead('quiet');
    }), [startRead]);

    return { ...state, refresh, invalidate, accept };
};
