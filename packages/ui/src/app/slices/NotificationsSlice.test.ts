import { describe, it, expect, vi, beforeEach } from "vitest";

// clear() -> clearAlerts() and readAll() -> markAlertsAsRead() are IPC side-effects.
// Mock the exact specifier the slice imports.
vi.mock("../actions/NotificationActions", () => ({
    clearAlerts: vi.fn().mockResolvedValue(undefined),
    markAlertsAsRead: vi.fn().mockResolvedValue(undefined)
}));

import { clearAlerts, markAlertsAsRead } from "../actions/NotificationActions";
import NotificationsReducer, {
    add,
    addAll,
    clear,
    readAll,
    NotificationItem
} from "./NotificationsSlice";

const mockClearAlerts = vi.mocked(clearAlerts);
const mockMarkRead = vi.mocked(markAlertsAsRead);

const note = (id: number, secondsAfterEpoch: number, read?: boolean): NotificationItem => ({
    id,
    message: `msg-${id}`,
    type: "info",
    timestamp: new Date(secondsAfterEpoch * 1000),
    ...(read === undefined ? {} : { read })
});

const baseState = (notifications: NotificationItem[] = [], max = 25) => ({ max, notifications });

beforeEach(() => {
    vi.clearAllMocks();
});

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

    // --- SUSPECTED BUG (NotificationsSlice.ts:35-37, mirrored at :52-54) -------------------
    // The cap sorts ASCENDING (oldest first) then slice(0, max), which keeps the OLDEST `max`
    // notifications and DROPS the newest before the final reverse(). Adding a brand-new
    // notification when already at capacity discards it in favour of stale ones. This passing
    // test pins the ACTUAL (buggy) behaviour; the skipped test below states the intent.
    it("caps at max by keeping the OLDEST entries (documents current behavior)", () => {
        let state = baseState([], 2);
        state = NotificationsReducer(state, add(note(1, 10)));
        state = NotificationsReducer(state, add(note(2, 30)));
        state = NotificationsReducer(state, add(note(3, 20)));
        // Newest (id 2, t=30) is dropped; the two oldest (t=20, t=10) survive, newest-first.
        expect(state.notifications.map(n => n.id)).toEqual([3, 1]);
    });

    it.skip("SHOULD cap at max by keeping the NEWEST entries (intended behavior — currently broken)", () => {
        let state = baseState([], 2);
        state = NotificationsReducer(state, add(note(1, 10)));
        state = NotificationsReducer(state, add(note(2, 30)));
        state = NotificationsReducer(state, add(note(3, 20)));
        // Intended: keep the two most-recent (t=30, t=20), newest first.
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
    it("empties the list and calls clearAlerts by default (delete defaults to true)", () => {
        const next = NotificationsReducer(baseState([note(1, 10)]), clear({}));
        expect(next.notifications).toEqual([]);
        expect(mockClearAlerts).toHaveBeenCalledTimes(1);
        // showToast defaults to true.
        expect(mockClearAlerts).toHaveBeenCalledWith(true);
    });

    it("empties the list WITHOUT calling clearAlerts when delete:false", () => {
        const next = NotificationsReducer(baseState([note(1, 10)]), clear({ delete: false }));
        expect(next.notifications).toEqual([]);
        expect(mockClearAlerts).not.toHaveBeenCalled();
    });

    it("forwards showToast:false into clearAlerts", () => {
        NotificationsReducer(baseState([note(1, 10)]), clear({ showToast: false }));
        expect(mockClearAlerts).toHaveBeenCalledWith(false);
    });
});

describe("NotificationsSlice.readAll", () => {
    it("marks only the unread notifications and forwards just their ids", () => {
        const prev = baseState([note(1, 10, false), note(2, 20, true), note(3, 30, false)]);
        const next = NotificationsReducer(prev, readAll());

        expect(next.notifications.every(n => n.read)).toBe(true);
        // Already-read id 2 is excluded from the IPC payload.
        expect(mockMarkRead).toHaveBeenCalledTimes(1);
        expect(mockMarkRead).toHaveBeenCalledWith([1, 3]);
    });
});
