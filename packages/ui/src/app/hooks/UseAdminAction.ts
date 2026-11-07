import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A settings action: a POST, PUT or DELETE that the desktop shell confirms with a native prompt
 * (apply keep-awake, update DNS, issue a certificate, run a backup...).
 *
 * The shell shows its prompts one at a time and cannot cancel a request once it has it, and after
 * "Continue" the work can run for minutes and outlive the page. So this hook keeps the action for the
 * whole loaded page, not for one mounted field:
 *
 * - One action per group. While an action of a group runs, `start` sends nothing for that group, from
 *   any mounted field, also after the field was left and shown again. A second click would only queue
 *   a second prompt. Actions that must exclude one another (Backup's run and test) share a group.
 * - It never stops waiting. `busy` stays true until the request answers. With `overdueMs`, `overdue`
 *   turns true after that long; it changes nothing else.
 * - The answer goes to `onSettled` of every field of the group that is mounted then, and `announce` is
 *   true for exactly one of them (for a one-time toast). If none is mounted, the answer waits and the
 *   next field to mount gets it, with `announce` and `adopted`. An unmounted field gets nothing.
 */

export type AdminActionResult<R> = { ok: true; result: R } | { ok: false; error: unknown };

export type AdminActionOutcome<A extends unknown[], R> = AdminActionResult<R> & {
    /** What `start` was called with. */
    args: A;
    /** True for exactly one field: the one that may show a toast. */
    announce: boolean;
    /** The answer came while no field of the group was mounted and waited for this one. */
    adopted: boolean;
    /** The answer came after `overdueMs`. */
    late: boolean;
};

export interface AdminActionRun<A extends unknown[]> {
    args: A;
    /** The action has run longer than `overdueMs`. */
    overdue: boolean;
}

export interface AdminActionOptions<A extends unknown[], R> {
    onSettled?: (outcome: AdminActionOutcome<A, R>) => void;
    overdueMs?: number;
}

export interface AdminAction<A extends unknown[]> {
    /** The group's action, from its start until its answer reaches a mounted field; else null. */
    running: AdminActionRun<A> | null;
    /** `running !== null`. While busy, `start` does nothing. */
    busy: boolean;
    /** Calls the action unless the group is busy. Returns whether it did. */
    start: (...args: A) => boolean;
    /** `busy` as of now, for a handler that runs in the same event as a `start` (before React renders). */
    busyNow: () => boolean;
}

type AnyOutcome = AdminActionOutcome<unknown[], unknown>;

interface Task {
    /** Replaced, never changed, so that React sees each change. */
    run: AdminActionRun<unknown[]>;
    /** Set when the answer came while no field of the group was mounted. */
    waiting: (AdminActionResult<unknown> & { args: unknown[]; late: boolean }) | null;
    overdueTimer?: ReturnType<typeof setTimeout>;
}

interface Member {
    update: () => void;
    deliver: (outcome: AnyOutcome) => void;
}

const tasks = new Map<string, Task>();
const members = new Map<string, Set<Member>>();

const runOf = (group: string): AdminActionRun<unknown[]> | null => tasks.get(group)?.run ?? null;

const notify = (group: string): void => {
    for (const member of members.get(group) ?? []) member.update();
};

const settle = (group: string, task: Task, result: AdminActionResult<unknown>): void => {
    clearTimeout(task.overdueTimer);
    const outcome = { ...result, args: task.run.args, late: task.run.overdue };
    const receivers = [...(members.get(group) ?? [])];
    if (receivers.length === 0) {
        task.waiting = outcome;
        return;
    }
    tasks.delete(group);
    try {
        receivers.forEach((member, index) => member.deliver({ ...outcome, announce: index === 0, adopted: false }));
    } finally {
        notify(group);
    }
};

export function useAdminAction<A extends unknown[], R>(
    group: string,
    call: (...args: A) => Promise<R>,
    options: AdminActionOptions<A, R> = {}
): AdminAction<A> {
    const callRef = useRef(call);
    callRef.current = call;
    const optionsRef = useRef(options);
    optionsRef.current = options;
    const [run, setRun] = useState(() => runOf(group));

    useEffect(() => {
        const member: Member = {
            update: () => setRun(runOf(group)),
            deliver: outcome => optionsRef.current.onSettled?.(outcome as AdminActionOutcome<A, R>)
        };
        const groupMembers = members.get(group) ?? new Set<Member>();
        members.set(group, groupMembers);
        groupMembers.add(member);
        // Catch up with a start or an answer between this field's render and now.
        member.update();
        const task = tasks.get(group);
        if (task?.waiting) {
            tasks.delete(group);
            try {
                member.deliver({ ...task.waiting, announce: true, adopted: true });
            } finally {
                notify(group);
            }
        }
        return () => {
            groupMembers.delete(member);
        };
    }, [group]);

    const start = useCallback((...args: A): boolean => {
        if (tasks.has(group)) return false;
        const task: Task = { run: { args, overdue: false }, waiting: null };
        tasks.set(group, task);
        const { overdueMs } = optionsRef.current;
        if (overdueMs !== undefined) {
            task.overdueTimer = setTimeout(() => {
                task.run = { ...task.run, overdue: true };
                notify(group);
            }, overdueMs);
        }
        let request: Promise<R>;
        try {
            request = callRef.current(...args);
        } catch (error) {
            request = Promise.reject(error);
        }
        void Promise.resolve(request).then(
            result => settle(group, task, { ok: true, result }),
            (error: unknown) => settle(group, task, { ok: false, error })
        );
        notify(group);
        return true;
    }, [group]);

    const busyNow = useCallback((): boolean => tasks.has(group), [group]);

    return {
        running: run as AdminActionRun<A> | null,
        busy: run !== null,
        start,
        busyNow
    };
}
