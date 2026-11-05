import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import {
    ADMIN_ALERT_FIXTURE,
    CLEAR_ALERTS_SUCCESS_FIXTURE,
    LIST_ALERTS_SUCCESS_FIXTURE,
    MARK_ALERTS_READ_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import { mountFastify } from "../src/api/fastifyAdapter";
import {
    ALERT_HISTORY_MAX,
    ALERT_REPEAT_WINDOW_MS,
    buildAlertOperations,
    InMemoryAlertStore
} from "../src/api/operations/alertOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("alert-operations-test", { level: "fatal" });

class TrackingAlertStore extends InMemoryAlertStore {
    markReadCalls = 0;

    override markRead(ids: readonly string[]): number {
        this.markReadCalls += 1;
        return super.markRead(ids);
    }
}

test("alert operations expose the shared strict descriptors and exact mutation counts", async () => {
    const store = new InMemoryAlertStore([ADMIN_ALERT_FIXTURE]);
    const operations = buildAlertOperations({ store });
    assert.ok(
        operations.every(operation => operation.deviceScopes === undefined),
        "alert prose and every alert mutation stay outside scoped device credentials"
    );
    const registry = new OperationRegistry().registerAll(operations);
    const app = Fastify();
    mountFastify(app, registry, { logger, auth: { password: "pw" } });

    const listed = await app.inject({
        method: "GET",
        url: "/api/v1/alerts",
        headers: { authorization: "Bearer pw" }
    });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json().data, LIST_ALERTS_SUCCESS_FIXTURE);

    const marked = await app.inject({
        method: "POST",
        url: "/api/v1/alerts/read",
        headers: { authorization: "Bearer pw" },
        payload: { ids: [ADMIN_ALERT_FIXTURE.id] }
    });
    assert.equal(marked.statusCode, 200);
    assert.deepEqual(marked.json().data, MARK_ALERTS_READ_SUCCESS_FIXTURE);
    assert.equal(store.list()[0]?.isRead, true);

    const cleared = await app.inject({
        method: "DELETE",
        url: "/api/v1/alerts",
        headers: { authorization: "Bearer pw" }
    });
    assert.equal(cleared.statusCode, 200);
    assert.deepEqual(cleared.json().data, CLEAR_ALERTS_SUCCESS_FIXTURE);
    assert.deepEqual(store.list(), []);

    await app.close();
});

test("alert routes require authentication and reject malformed IDs before mutating state", async () => {
    const store = new InMemoryAlertStore([ADMIN_ALERT_FIXTURE]);
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildAlertOperations({ store })), {
        logger,
        auth: { password: "pw" }
    });

    const unauthenticated = await app.inject({ method: "DELETE", url: "/api/v1/alerts" });
    assert.equal(unauthenticated.statusCode, 401);
    assert.equal(store.list().length, 1);

    const malformed = await app.inject({
        method: "POST",
        url: "/api/v1/alerts/read",
        headers: { authorization: "Bearer pw" },
        payload: { ids: [7] }
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(store.list()[0]?.isRead, false);

    await app.close();
});

test("the first-class mark-read route treats an empty selection as a no-op", async () => {
    const secondAlert = {
        ...ADMIN_ALERT_FIXTURE,
        id: "alert-2",
        value: "Second unread alert",
        created: ADMIN_ALERT_FIXTURE.created + 1
    };
    const store = new TrackingAlertStore([ADMIN_ALERT_FIXTURE, secondAlert]);
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildAlertOperations({ store })), {
        logger,
        auth: { password: "pw" }
    });

    try {
        const empty = await app.inject({
            method: "POST",
            url: "/api/v1/alerts/read",
            headers: { authorization: "Bearer pw" },
            payload: { ids: [] }
        });
        assert.equal(empty.statusCode, 200);
        assert.deepEqual(empty.json().data, { updated: 0 });
        assert.equal(store.markReadCalls, 0, "the route retains its defense-in-depth empty-selection guard");
        assert.deepEqual(
            store.list().map(alert => ({ id: alert.id, isRead: alert.isRead })),
            [
                { id: ADMIN_ALERT_FIXTURE.id, isRead: false },
                { id: secondAlert.id, isRead: false }
            ]
        );

        const selected = await app.inject({
            method: "POST",
            url: "/api/v1/alerts/read",
            headers: { authorization: "Bearer pw" },
            payload: { ids: [secondAlert.id] }
        });
        assert.equal(selected.statusCode, 200);
        assert.deepEqual(selected.json().data, { updated: 1 });
        assert.equal(store.markReadCalls, 1);
        assert.deepEqual(
            store.list().map(alert => ({ id: alert.id, isRead: alert.isRead })),
            [
                { id: ADMIN_ALERT_FIXTURE.id, isRead: false },
                { id: secondAlert.id, isRead: true }
            ]
        );
    } finally {
        await app.close();
    }
});

test("an empty alert store reports no alerts", () => {
    const store = new InMemoryAlertStore();
    assert.deepEqual(store.list(), []);
    assert.equal(store.markRead([]), 0);
    assert.equal(store.clear(), 0);
});

test("the store fail-closes empty selections and counts only selected unread IDs", () => {
    const secondAlert = {
        ...ADMIN_ALERT_FIXTURE,
        id: "alert-2",
        value: "Second unread alert",
        created: ADMIN_ALERT_FIXTURE.created + 1
    };
    const alreadyRead = {
        ...ADMIN_ALERT_FIXTURE,
        id: "alert-3",
        value: "Already read alert",
        isRead: true,
        created: ADMIN_ALERT_FIXTURE.created + 2
    };
    const store = new InMemoryAlertStore([ADMIN_ALERT_FIXTURE, secondAlert, alreadyRead]);

    assert.equal(store.markRead([]), 0);
    assert.deepEqual(store.list().map(alert => alert.isRead), [false, false, true]);

    assert.equal(store.markRead([ADMIN_ALERT_FIXTURE.id, ADMIN_ALERT_FIXTURE.id, "unknown", alreadyRead.id]), 1);
    assert.deepEqual(store.list().map(alert => alert.isRead), [true, false, true]);

    assert.equal(store.markRead([ADMIN_ALERT_FIXTURE.id, secondAlert.id]), 1);
    assert.deepEqual(store.list().map(alert => alert.isRead), [true, true, true]);
});

test("add() records an unread alert with its own id and time and returns a copy", () => {
    let id = 0;
    const store = new InMemoryAlertStore([], { now: () => 1_000, newId: () => `alert-${++id}` });

    const added = store.add("warn", "The Messages helper has been disconnected");
    assert.deepEqual(added, {
        id: "alert-1",
        type: "warn",
        value: "The Messages helper has been disconnected",
        created: 1_000,
        isRead: false
    });
    added!.isRead = true;
    assert.equal(store.list()[0]?.isRead, false, "the caller's copy cannot change the store");
    assert.equal(store.markRead(["alert-1"]), 1, "dashboard controls work on added alerts");
});

test("add() skips the same alert within an hour and keeps different ones", () => {
    let now = 0;
    let id = 0;
    const store = new InMemoryAlertStore([], { now: () => now, newId: () => `alert-${++id}` });

    assert.ok(store.add("warn", "helper down"));
    now = ALERT_REPEAT_WINDOW_MS - 1;
    assert.equal(store.add("warn", "helper down"), null, "a repeat inside the hour is skipped");
    assert.ok(store.add("info", "helper down"), "another type is another alert");
    assert.ok(store.add("warn", "chat.db quiet"), "another text is another alert");
    now = ALERT_REPEAT_WINDOW_MS;
    assert.ok(store.add("warn", "helper down"), "an hour later it is recorded again");
    assert.deepEqual(
        store.list().map(alert => [alert.type, alert.value]),
        [
            ["warn", "helper down"],
            ["info", "helper down"],
            ["warn", "chat.db quiet"],
            ["warn", "helper down"]
        ]
    );
});

test("add() keeps only the newest alerts", () => {
    let now = 0;
    const store = new InMemoryAlertStore();
    const timed = new InMemoryAlertStore([], { now: () => now });
    for (let index = 0; index < ALERT_HISTORY_MAX + 5; index += 1) {
        now = index;
        timed.add("info", `alert number ${index}`);
    }
    const kept = timed.list();
    assert.equal(kept.length, ALERT_HISTORY_MAX);
    assert.equal(kept[0]?.value, "alert number 5", "the oldest five were dropped");
    assert.equal(kept.at(-1)?.value, `alert number ${ALERT_HISTORY_MAX + 4}`);
    assert.equal(new Set(kept.map(alert => alert.id)).size, ALERT_HISTORY_MAX, "real ids are unique");
    assert.deepEqual(store.list(), [], "a store with no alerts added stays empty");
});
