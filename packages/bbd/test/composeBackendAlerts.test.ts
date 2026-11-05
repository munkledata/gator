import assert from "node:assert/strict";
import { test } from "node:test";
import type { AdminAlert } from "@bluebubbles/admin-contract";
import {
    CHAT_DB_ACTIVE_AGAIN_ALERT,
    CHAT_DB_QUIET_ALERT,
    HELPER_DISCONNECTED_ALERT
} from "../src/api/alertMonitor";
import { composeAlerts } from "../src/api/composeAlerts";
import { composeBackendAlerts } from "../src/bootstrap/composeBackendAlerts";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";
import type { DomainEvents } from "../src/events";
import { IMessageAliasEventSource } from "../src/private-api/IMessageAliasEventSource";
import type { EventHandler } from "../src/private-api/PrivateApiTransport";

const silent = createConsoleLogger("backend-alerts-test", { level: "fatal" });
const MINUTE = 60_000;

test("the backend wiring turns helper, chat.db and alias events into dashboard alerts and phone notices", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let now = 10_000_000;
    let connected = false;
    const dashboard: AdminAlert[] = [];
    const alerts = composeAlerts({
        emitToDashboard: (_event, alert) => void dashboard.push(alert as AdminAlert),
        now: () => now
    });
    const helperHandlers: EventHandler[] = [];
    const bus = new EventBus<DomainEvents>();
    const phoneEvents: { scopes: readonly string[]; event: string; data: unknown }[] = [];
    const pushes: (readonly string[])[] = [];
    const wiring = composeBackendAlerts({
        alerts,
        privateApi: {
            imessageAvailabilityStatus: () => ({ artifactAvailable: true, listening: true, connected }),
            imessageAliasEvents: new IMessageAliasEventSource(
                { onEvent: handler => void helperHandlers.push(handler) },
                true
            )
        },
        domainBus: bus,
        emitToDeviceScopes: (scopes, event, data) => void phoneEvents.push({ scopes, event, data }),
        notifications: {
            pushAliasesRemoved: async aliases => {
                pushes.push(aliases);
            }
        },
        logger: silent,
        now: () => now,
        monitorIntervalMs: MINUTE
    });
    const advance = (ms: number): void => {
        for (let elapsed = 0; elapsed < ms; elapsed += MINUTE) {
            now += MINUTE;
            t.mock.timers.tick(MINUTE);
        }
    };

    wiring.monitorService.start();
    advance(5 * MINUTE);
    assert.deepEqual(
        dashboard.map(alert => alert.value),
        [HELPER_DISCONNECTED_ALERT.value],
        "the monitor reads the real helper status"
    );
    connected = true;

    advance(24 * 60 * MINUTE);
    assert.equal(dashboard.at(-1)?.value, CHAT_DB_QUIET_ALERT.value);
    bus.emit("new-message", { ROWID: 1 });
    assert.equal(dashboard.at(-1)?.value, CHAT_DB_ACTIVE_AGAIN_ALERT.value, "a chat.db message on the bus clears it");

    await Promise.all(
        helperHandlers.map(handler =>
            handler(
                "aliases-removed",
                { __kIMAccountAliasesRemovedKey: ["+15550001111"] },
                new AbortController().signal
            )
        )
    );
    assert.deepEqual(phoneEvents, [
        { scopes: ["server:read"], event: "imessage-aliases-removed", data: { aliases: ["+15550001111"] } }
    ]);
    assert.deepEqual(pushes, [["+15550001111"]]);
    const aliasAlert = dashboard.at(-1);
    assert.equal(aliasAlert?.type, "error");
    assert.match(aliasAlert?.value ?? "", /^Apple deregistered \+15550001111 from iMessage on this Mac/);
    wiring.monitorService.stop?.();
});
