import { describe, expect, it } from "vitest";

import LogsReducer, { add, clear, setDebug, setMessagesAppLogs, type LogItem } from "./LogsSlice";

// timestamps are compared with `>` in the reducer; ascending seconds give predictable ordering.
const log = (id: string, secondsAfterEpoch: number, type = "info"): LogItem => ({
    id,
    message: `msg-${id}`,
    type,
    timestamp: new Date(secondsAfterEpoch * 1000)
});

const baseState = (over: Partial<ReturnType<typeof LogsReducer>> = {}) => ({
    max: 100,
    logs: [] as LogItem[],
    debug: false,
    messagesAppLogs: false,
    ...over
});

describe("LogsSlice.add", () => {
    it("appends a log and keeps newest-first ordering by timestamp", () => {
        let state = LogsReducer(baseState(), add(log("a", 10)));
        state = LogsReducer(state, add(log("b", 30)));
        state = LogsReducer(state, add(log("c", 20)));
        // sort comparator is `a > b ? -1 : 1` -> descending (newest first).
        expect(state.logs.map(l => l.id)).toEqual(["b", "c", "a"]);
    });

    it("drops debug logs while debug mode is OFF", () => {
        const state = LogsReducer(baseState({ debug: false }), add(log("d", 5, "debug")));
        expect(state.logs).toHaveLength(0);
    });

    it("keeps debug logs once debug mode is ON", () => {
        const state = LogsReducer(baseState({ debug: true }), add(log("d", 5, "debug")));
        expect(state.logs.map(l => l.id)).toEqual(["d"]);
    });

    it("caps the log list at state.max, keeping the newest entries", () => {
        // Non-obvious: after descending sort the slice(0, max) keeps the newest `max` logs.
        let state = baseState({ max: 2 });
        state = LogsReducer(state, add(log("old", 10)));
        state = LogsReducer(state, add(log("mid", 20)));
        state = LogsReducer(state, add(log("new", 30)));
        expect(state.logs.map(l => l.id)).toEqual(["new", "mid"]);
        expect(state.logs).toHaveLength(2);
    });
});

describe("LogsSlice flags", () => {
    it("setDebug toggles the debug flag", () => {
        expect(LogsReducer(baseState(), setDebug(true)).debug).toBe(true);
    });

    it("setMessagesAppLogs toggles the messagesAppLogs flag", () => {
        expect(LogsReducer(baseState(), setMessagesAppLogs(true)).messagesAppLogs).toBe(true);
    });
});

describe("LogsSlice.clear", () => {
    it("empties logs locally while preserving log settings", () => {
        const previous = baseState({
            max: 5,
            logs: [log("a", 1)],
            debug: true,
            messagesAppLogs: true
        });
        const next = LogsReducer(previous, clear());

        expect(next.logs).toEqual([]);
        expect(next).toMatchObject({ max: 5, debug: true, messagesAppLogs: true });
        expect(previous.logs).toHaveLength(1);
    });
});
