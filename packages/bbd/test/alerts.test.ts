import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AdminDashboardEvents } from "@bluebubbles/admin-contract";
import {
    AlertCondition,
    CHAT_DB_ACTIVE_AGAIN_ALERT,
    CHAT_DB_QUIET_ALERT,
    composeAlertMonitor,
    HELPER_DISCONNECTED_ALERT,
    HELPER_RECONNECTED_ALERT,
    type MessagesHelperStatus
} from "../src/api/alertMonitor";
import {
    composeAlerts,
    PUSH_CREDENTIALS_ACCEPTED_ALERT,
    PUSH_CREDENTIALS_REFUSED_ALERT,
    RCS_SYNC_FAILING_ALERT,
    RCS_SYNC_FAILING_ALERT_AFTER_MS,
    RCS_SYNC_RECOVERED_ALERT
} from "../src/api/composeAlerts";
import type { AlertSeverity } from "../src/api/operations/alertOperations";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import {
    IMESSAGE_ALIASES_REMOVED_KEY,
    IMESSAGE_ALIASES_REMOVED_MAX,
    IMessageAliasEventSource,
    parseRemovedIMessageAliases
} from "../src/private-api/IMessageAliasEventSource";
import { aliasesRemovedAlertText, composeAliasEventRelay } from "../src/private-api/composeAliasEventRelay";
import type { EventHandler } from "../src/private-api/PrivateApiTransport";

const silent = createConsoleLogger("alerts-test", { level: "fatal" });
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function capturingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const record = (level: string) => (message: string) => void lines.push(`[${level}] ${message}`);
    return {
        lines,
        logger: {
            ...silent,
            info: record("info"),
            warn: record("warn"),
            error: record("error")
        }
    };
}

type Raised = [AlertSeverity, string];

test("an alert condition raises once when it starts and once when it clears", () => {
    const raised: Raised[] = [];
    const condition = new AlertCondition(
        (type, value) => void raised.push([type, value]),
        { type: "warn", value: "down" },
        { type: "info", value: "up" }
    );
    condition.set(false);
    assert.deepEqual(raised, [], "fine from the start raises nothing");
    condition.set(true);
    condition.set(true);
    condition.set(false);
    condition.set(false);
    assert.deepEqual(raised, [
        ["warn", "down"],
        ["info", "up"]
    ]);
    assert.equal(condition.active, false);
});

function monitorHarness(t: TestContext) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let now = 1_000_000;
    let status: MessagesHelperStatus = { artifactAvailable: true, connected: false };
    const raised: Raised[] = [];
    const monitor = composeAlertMonitor({
        raise: (type, value) => void raised.push([type, value]),
        messagesHelperStatus: () => status,
        logger: silent,
        now: () => now,
        intervalMs: MINUTE
    });
    return {
        monitor,
        raised,
        setStatus: (next: MessagesHelperStatus) => {
            status = next;
        },
        advance: (ms: number, tick: (ms: number) => void) => {
            for (let elapsed = 0; elapsed < ms; elapsed += MINUTE) {
                now += MINUTE;
                tick(MINUTE);
            }
        }
    };
}

test("a helper that stays disconnected for 5 minutes raises one warning, and one notice when back", t => {
    const h = monitorHarness(t);
    const tick = (ms: number) => t.mock.timers.tick(ms);
    h.monitor.service.start();
    h.monitor.noteChatDbMessage();

    h.advance(4 * MINUTE, tick);
    assert.deepEqual(h.raised, [], "4 minutes is not enough");
    h.advance(1 * MINUTE, tick);
    assert.deepEqual(h.raised, [[HELPER_DISCONNECTED_ALERT.type, HELPER_DISCONNECTED_ALERT.value]]);
    h.advance(30 * MINUTE, tick);
    assert.equal(h.raised.length, 1, "no repeat while it stays down");

    h.setStatus({ artifactAvailable: true, connected: true });
    h.advance(MINUTE, tick);
    assert.deepEqual(h.raised.at(-1), [HELPER_RECONNECTED_ALERT.type, HELPER_RECONNECTED_ALERT.value]);

    // A short drop after that raises nothing.
    h.setStatus({ artifactAvailable: true, connected: false });
    h.advance(3 * MINUTE, tick);
    h.setStatus({ artifactAvailable: true, connected: true });
    h.advance(MINUTE, tick);
    assert.equal(h.raised.length, 2);

    // A long drop soon after it came back raises the warning again, so the newest alert is right.
    // The minute check first sees the drop a minute in, so the warning comes 5 to 6 minutes after it.
    h.setStatus({ artifactAvailable: true, connected: false });
    h.advance(5 * MINUTE, tick);
    assert.equal(h.raised.length, 2, "5 minutes after the drop, only 4 have been seen");
    h.advance(MINUTE, tick);
    assert.equal(h.raised.length, 3);
    assert.deepEqual(h.raised.at(-1), [HELPER_DISCONNECTED_ALERT.type, HELPER_DISCONNECTED_ALERT.value]);
    h.monitor.service.stop?.();
});

test("no helper in this deployment means no helper alerts", t => {
    const h = monitorHarness(t);
    h.setStatus({ artifactAvailable: false, connected: false });
    h.monitor.service.start();
    h.advance(60 * MINUTE, ms => t.mock.timers.tick(ms));
    assert.deepEqual(h.raised, []);
    h.monitor.service.stop?.();
});

test("24 hours without a chat.db message raises one warning, and one notice when messages return", t => {
    const h = monitorHarness(t);
    const tick = (ms: number) => t.mock.timers.tick(ms);
    h.setStatus({ artifactAvailable: true, connected: true });
    h.monitor.service.start();

    h.advance(23 * HOUR, tick);
    h.monitor.noteChatDbMessage();
    h.advance(23 * HOUR + 59 * MINUTE, tick);
    assert.deepEqual(h.raised, [], "a message resets the 24-hour clock");
    h.advance(MINUTE, tick);
    assert.deepEqual(h.raised, [[CHAT_DB_QUIET_ALERT.type, CHAT_DB_QUIET_ALERT.value]]);
    h.advance(5 * HOUR, tick);
    assert.equal(h.raised.length, 1, "no repeat while it stays quiet");

    h.monitor.noteChatDbMessage();
    assert.deepEqual(h.raised.at(-1), [CHAT_DB_ACTIVE_AGAIN_ALERT.type, CHAT_DB_ACTIVE_AGAIN_ALERT.value]);
    h.monitor.noteChatDbMessage();
    assert.equal(h.raised.length, 2, "later messages raise nothing more");
    h.monitor.service.stop?.();
});

test("a stopped monitor checks nothing, and a failing check is logged without stopping the timer", t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let failing = true;
    let checks = 0;
    const { logger, lines } = capturingLogger();
    const monitor = composeAlertMonitor({
        raise: () => undefined,
        messagesHelperStatus: () => {
            checks += 1;
            if (failing) throw new Error("planted status failure");
            return { artifactAvailable: true, connected: true };
        },
        logger,
        intervalMs: MINUTE
    });
    monitor.service.start();
    t.mock.timers.tick(MINUTE);
    assert.equal(checks, 2, "the start check and one tick");
    assert.equal(lines.filter(line => line.startsWith("[warn] alerts: monitor check failed; check=helper;")).length, 2);
    failing = false;
    t.mock.timers.tick(MINUTE);
    assert.equal(checks, 3, "the timer survived the failures");
    monitor.service.stop?.();
    t.mock.timers.tick(5 * MINUTE);
    assert.equal(checks, 3, "no checks after stop");
});

test("a failing helper check does not stop the chat.db quiet check", t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let now = 0;
    const raised: Raised[] = [];
    const monitor = composeAlertMonitor({
        raise: (type, value) => void raised.push([type, value]),
        messagesHelperStatus: () => {
            throw new Error("planted status failure");
        },
        logger: silent,
        now: () => now,
        intervalMs: MINUTE
    });
    monitor.service.start();
    for (let minute = 0; minute < 24 * 60; minute += 1) {
        now += MINUTE;
        t.mock.timers.tick(MINUTE);
    }
    assert.deepEqual(raised, [[CHAT_DB_QUIET_ALERT.type, CHAT_DB_QUIET_ALERT.value]]);
    monitor.service.stop?.();
});

test("every raised alert is stored and sent to an open dashboard", () => {
    const emitted: [string, unknown][] = [];
    const alerts = composeAlerts({ emitToDashboard: (event, data) => void emitted.push([event, data]), now: () => 5 });
    alerts.raise("warn", "helper down");
    alerts.raise("warn", "helper down");
    assert.equal(emitted.length, 2, "the sources decide when to raise; the store keeps every alert");
    const [event, alert] = emitted[0]!;
    assert.equal(event, AdminDashboardEvents.newAlert.name);
    assert.deepEqual(
        { ...(alert as object), id: "id" },
        {
            id: "id",
            type: "warn",
            value: "helper down",
            created: 5,
            isRead: false
        }
    );
});

test("a failing dashboard event is logged and the alert is still stored", async () => {
    const { logger, lines } = capturingLogger();
    const alerts = composeAlerts({
        emitToDashboard: () => {
            throw new Error("planted socket failure");
        },
        logger
    });
    alerts.raise("error", "push refused");
    assert.equal(lines.filter(line => line.startsWith("[warn] alerts: live alert event failed;")).length, 1);
    const list = alerts.operations.find(operation => operation.method === "GET");
    assert.ok(list);
    const listed = (await list.handler({} as never, {} as never)) as { alerts: { value: string }[] };
    assert.deepEqual(
        listed.alerts.map(alert => alert.value),
        ["push refused"]
    );
});

test("push credential reports raise one alert when refusals start and one when a push gets through", () => {
    const emitted: unknown[] = [];
    const alerts = composeAlerts({ emitToDashboard: (_event, data) => void emitted.push(data) });
    alerts.reportPushCredentials(false);
    assert.equal(emitted.length, 0, "working credentials raise nothing");
    alerts.reportPushCredentials(true);
    alerts.reportPushCredentials(true);
    alerts.reportPushCredentials(false);
    alerts.reportPushCredentials(false);
    assert.deepEqual(
        emitted.map(alert => [(alert as { type: string }).type, (alert as { value: string }).value]),
        [
            [PUSH_CREDENTIALS_REFUSED_ALERT.type, PUSH_CREDENTIALS_REFUSED_ALERT.value],
            [PUSH_CREDENTIALS_ACCEPTED_ALERT.type, PUSH_CREDENTIALS_ACCEPTED_ALERT.value]
        ]
    );
});

test("RCS sync reports raise one alert after 30 minutes of failures and one when a list works again", () => {
    const emitted: unknown[] = [];
    let at = 1_000_000;
    const alerts = composeAlerts({ emitToDashboard: (_event, data) => void emitted.push(data), now: () => at });
    alerts.reportRcsSync(true);
    alerts.reportRcsSync(false);
    at += RCS_SYNC_FAILING_ALERT_AFTER_MS - 1;
    alerts.reportRcsSync(false);
    assert.equal(emitted.length, 0, "a short outage raises nothing");
    at += 1;
    alerts.reportRcsSync(false);
    alerts.reportRcsSync(false);
    alerts.reportRcsSync(true);
    alerts.reportRcsSync(false);
    assert.deepEqual(
        emitted.map(alert => [(alert as { type: string }).type, (alert as { value: string }).value]),
        [
            [RCS_SYNC_FAILING_ALERT.type, RCS_SYNC_FAILING_ALERT.value],
            [RCS_SYNC_RECOVERED_ALERT.type, RCS_SYNC_RECOVERED_ALERT.value]
        ],
        "a success restarts the 30 minutes"
    );
});

test("only a clean list of address strings under the removed-aliases key is read", () => {
    const key = IMESSAGE_ALIASES_REMOVED_KEY;
    assert.deepEqual(parseRemovedIMessageAliases({ [key]: ["+15551234567"] }), ["+15551234567"]);
    assert.deepEqual(
        parseRemovedIMessageAliases({
            [key]: [" someone@example.com ", "someone@example.com", "+15551234567"],
            other: 1
        }),
        ["someone@example.com", "+15551234567"],
        "trimmed, de-duplicated, other userInfo keys ignored"
    );
    for (const data of [
        {},
        { aliases: ["+15551234567"] },
        { [key]: "+15551234567" },
        { [key]: [] },
        { [key]: [42] },
        { [key]: [{ alias: "+15551234567" }] },
        { [key]: ["  "] },
        { [key]: ["+1555\n1234567"] },
        { [key]: ["x".repeat(321)] },
        { [key]: Array.from({ length: IMESSAGE_ALIASES_REMOVED_MAX + 1 }, (_, i) => `+1555000${i}`) }
    ]) {
        assert.equal(
            parseRemovedIMessageAliases(data as Record<string, unknown>),
            null,
            JSON.stringify(data).slice(0, 80)
        );
    }
});

function helperSocket() {
    const handlers: EventHandler[] = [];
    return {
        handlers,
        transport: { onEvent: (handler: EventHandler) => void handlers.push(handler) },
        send: (event: string, data: Record<string, unknown>, signal = new AbortController().signal) =>
            handlers.map(handler => handler(event, data, signal))
    };
}

test("the alias source passes only aliases-removed, and only when the helper is enabled", () => {
    const socket = helperSocket();
    const seen: string[][] = [];
    new IMessageAliasEventSource(socket.transport, true).onAliasesRemoved(aliases => void seen.push(aliases));
    const valid = { [IMESSAGE_ALIASES_REMOVED_KEY]: ["+15551234567"] };
    socket.send("typing-indicator", valid);
    socket.send("aliases-removed", { [IMESSAGE_ALIASES_REMOVED_KEY]: [42] });
    const aborted = new AbortController();
    aborted.abort();
    socket.send("aliases-removed", valid, aborted.signal);
    socket.send("aliases-removed", valid);
    assert.deepEqual(seen, [["+15551234567"]]);

    const off = helperSocket();
    new IMessageAliasEventSource(off.transport, false).onAliasesRemoved(aliases => void seen.push(aliases));
    off.send("aliases-removed", valid);
    assert.equal(seen.length, 1, "a deployment without the helper relays nothing");
});

test("removed aliases reach the phones, the push and the dashboard, and the log never names them", async () => {
    const socket = helperSocket();
    const { logger, lines } = capturingLogger();
    const phoneEvents: [string, unknown][] = [];
    const pushes: (readonly string[])[] = [];
    const raised: Raised[] = [];
    composeAliasEventRelay({
        aliasEvents: new IMessageAliasEventSource(socket.transport, true),
        emitToPhones: (event, data) => void phoneEvents.push([event, data]),
        pushAliasesRemoved: async aliases => {
            pushes.push(aliases);
        },
        raiseAlert: (type, value) => void raised.push([type, value]),
        logger
    });
    const aliases = ["+15551234567", "someone@example.com"];
    await Promise.all(socket.send("aliases-removed", { [IMESSAGE_ALIASES_REMOVED_KEY]: aliases }));

    assert.deepEqual(phoneEvents, [["imessage-aliases-removed", { aliases }]], "the event the app already handles");
    assert.deepEqual(pushes, [aliases]);
    assert.deepEqual(raised, [["error", aliasesRemovedAlertText(aliases)]]);
    assert.match(raised[0]![1], /^Apple deregistered \+15551234567, someone@example\.com from iMessage/);
    assert.deepEqual(lines, ["[warn] imessage: Apple deregistered iMessage addresses on this Mac; count=2"]);
    assert.ok(lines.every(line => !line.includes("5551234567") && !line.includes("example.com")));
});

test("the same removed list again within an hour is skipped, a different one is not", async () => {
    const socket = helperSocket();
    let now = 0;
    const phoneEvents: unknown[] = [];
    const pushes: (readonly string[])[] = [];
    const raised: Raised[] = [];
    composeAliasEventRelay({
        aliasEvents: new IMessageAliasEventSource(socket.transport, true),
        emitToPhones: (_event, data) => void phoneEvents.push(data),
        pushAliasesRemoved: async aliases => {
            pushes.push(aliases);
        },
        raiseAlert: (type, value) => void raised.push([type, value]),
        logger: silent,
        now: () => now
    });
    const send = (aliases: string[]) =>
        Promise.all(socket.send("aliases-removed", { [IMESSAGE_ALIASES_REMOVED_KEY]: aliases }));
    await send(["+15551234567", "someone@example.com"]);
    now = 59 * MINUTE;
    await send(["someone@example.com", "+15551234567"]);
    assert.equal(raised.length, 1, "Messages repeating the same change, in any order, is skipped");
    await send(["+15551234567"]);
    assert.equal(raised.length, 2, "a different list goes through");
    now = 2 * HOUR;
    await send(["+15551234567"]);
    assert.equal(raised.length, 3, "an hour later the same list goes through again");
    assert.equal(phoneEvents.length, 3);
    assert.equal(pushes.length, 3);
});

test("a failed phone event is logged and the alert and push still happen", async () => {
    const socket = helperSocket();
    const { logger, lines } = capturingLogger();
    const pushes: (readonly string[])[] = [];
    const raised: Raised[] = [];
    composeAliasEventRelay({
        aliasEvents: new IMessageAliasEventSource(socket.transport, true),
        emitToPhones: () => {
            throw new Error("planted socket failure");
        },
        pushAliasesRemoved: async aliases => {
            pushes.push(aliases);
        },
        raiseAlert: (type, value) => void raised.push([type, value]),
        logger
    });
    await Promise.all(socket.send("aliases-removed", { [IMESSAGE_ALIASES_REMOVED_KEY]: ["+15551234567"] }));
    assert.equal(raised.length, 1);
    assert.deepEqual(pushes, [["+15551234567"]]);
    assert.equal(
        lines.filter(line => line.startsWith("[error] imessage: alias relay step failed; step=phones;")).length,
        1
    );
});

test("a failed alias push is logged once and the other two still happen", async () => {
    const socket = helperSocket();
    const { logger, lines } = capturingLogger();
    const phoneEvents: string[] = [];
    const raised: Raised[] = [];
    composeAliasEventRelay({
        aliasEvents: new IMessageAliasEventSource(socket.transport, true),
        emitToPhones: event => void phoneEvents.push(event),
        pushAliasesRemoved: async () => {
            throw new Error("planted push failure");
        },
        raiseAlert: (type, value) => void raised.push([type, value]),
        logger
    });
    await Promise.all(socket.send("aliases-removed", { [IMESSAGE_ALIASES_REMOVED_KEY]: ["+15551234567"] }));
    assert.deepEqual(phoneEvents, ["imessage-aliases-removed"]);
    assert.equal(raised.length, 1);
    assert.match(raised[0]![1], /messages sent to it may not arrive/);
    assert.equal(
        lines.filter(line => line.startsWith("[error] backend: push fanout (imessage-aliases-removed) failed;")).length,
        1
    );
});
