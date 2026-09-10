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

test("an empty alert store truthfully reports no generated alert history", () => {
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
