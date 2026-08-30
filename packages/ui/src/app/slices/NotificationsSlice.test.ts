import { describe, it, expect } from "vitest";

import NotificationsReducer, {
    add,
    addAll,
    clear,
    markReadLocally,
    type NotificationItem
} from "./NotificationsSlice";

const note = (id: string | number, secondsAfterEpoch: number, read?: boolean): NotificationItem => ({
    id,
    message: `msg-${id}`,
    type: "info",
    timestamp: new Date(secondsAfterEpoch * 1000),
    ...(read === undefined ? {} : { read })
});

const baseState = (notifications: NotificationItem[] = [], max = 25) => ({ max, notifications });

describe("NotificationsSlice.add", () => {
    it("adds a notification to the empty initial state", () => {
        const next = NotificationsReducer(undefined, add(note(1, 10)));
        expect(next.notifications.map(n => n.id)).toEqual([1]);
        expect(next.max).toBe(25);
    });

    it("dedups by id (identical id is ignored)", () => {
        const next = NotificationsReducer(baseState([note(1, 10)]), add(note(1, 99)));
        expect(next.notifications).toHaveLength(1);
        // The original (t=10) is retained; the duplicate is dropped entirely.
        expect(next.notifications[0].timestamp).toEqual(new Date(10 * 1000));
    });

    it("orders the list newest-first after adding", () => {
        let state = NotificationsReducer(baseState(), add(note(1, 10)));
        state = NotificationsReducer(state, add(note(2, 30)));
        state = NotificationsReducer(state, add(note(3, 20)));
        expect(state.notifications.map(n => n.id)).toEqual([2, 3, 1]);
    });

    it("caps at max by keeping the NEWEST entries", () => {
        let state = baseState([], 2);
        state = NotificationsReducer(state, add(note(1, 10)));
        state = NotificationsReducer(state, add(note(2, 30)));
        state = NotificationsReducer(state, add(note(3, 20)));
        // The two most-recent (t=30, t=20) survive, newest first; the oldest (t=10) is dropped.
        expect(state.notifications.map(n => n.id)).toEqual([2, 3]);
    });
});

describe("NotificationsSlice.addAll", () => {
    it("adds many, dedups by id, and orders newest-first", () => {
        const next = NotificationsReducer(
            baseState([note(1, 10)]),
            addAll([note(1, 999), note(2, 30), note(3, 20)])
        );
        expect(next.notifications.map(n => n.id)).toEqual([2, 3, 1]);
    });

    it("leaves state untouched when every incoming id already exists (added === 0)", () => {
        // Non-obvious: the sort/cap/reverse block only runs when `added > 0`, so a no-op
        // addAll does not reorder the existing list.
        const prev = baseState([note(2, 30), note(1, 10)]);
        const next = NotificationsReducer(prev, addAll([note(1, 10), note(2, 30)]));
        expect(next.notifications.map(n => n.id)).toEqual([2, 1]);
    });
});

describe("NotificationsSlice.clear", () => {
    it("purely empties the list with its payload-free local action", () => {
        const prev = baseState([note(1, 10)], 10);
        const before = structuredClone(prev);
        const action = clear();
        const next = NotificationsReducer(prev, action);

        expect(next.notifications).toEqual([]);
        expect(next.max).toBe(10);
        expect(prev).toEqual(before);
        expect(action).toEqual({ type: "notifications/clear", payload: undefined });
    });
});

describe("NotificationsSlice.markReadLocally", () => {
    it("marks only the exact requested ids without any remote side effect", () => {
        const prev = baseState([
            note(1, 10, false),
            note("1", 20, false),
            note(2, 30, true),
            note(3, 40, false)
        ]);
        const next = NotificationsReducer(prev, markReadLocally([1, 2, 999]));

        expect(next.notifications.map(notification => [notification.id, notification.read])).toEqual([
            [1, true],
            ["1", false],
            [2, true],
            [3, false]
        ]);
    });

    it("does not mutate caller-owned state and preserves untouched notification objects", () => {
        const prev = baseState([note(1, 10, false), note(2, 20, false)]);
        const before = structuredClone(prev);
        const next = NotificationsReducer(prev, markReadLocally([1]));

        expect(prev).toEqual(before);
        expect(next).not.toBe(prev);
        expect(next.notifications[0]).not.toBe(prev.notifications[0]);
        expect(next.notifications[1]).toBe(prev.notifications[1]);
        expect(next.notifications.map(notification => notification.read)).toEqual([true, false]);
    });

    it("returns the existing state when no id matches", () => {
        const prev = baseState([note(1, 10, false)]);
        const next = NotificationsReducer(prev, markReadLocally(["missing"]));

        expect(next).toBe(prev);
        expect(prev.notifications[0].read).toBe(false);
    });
});
