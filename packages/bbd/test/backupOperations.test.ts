import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import Fastify from "fastify";
import { Server as SocketIOServer } from "socket.io";
import { io as connectSocketIo, type Socket } from "socket.io-client";
import type { Operation } from "../src/api/Operation";
import { buildBackupOperations } from "../src/api/operations/backupOperations";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { mountSocket } from "../src/api/socketAdapter";
import { DrizzleBackupStore } from "../src/backups/DrizzleBackupStore";
import {
    BACKUP_SLOT_LIMITS,
    BackupCapacityExceededError,
    InMemoryBackupStore,
    type Backup
} from "../src/backups/Backup";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const CANONICAL_BACKUP_TIME = 1_800_000_000_000;
const CONFLICT_ENVELOPE = {
    status: 409,
    message: "Conflict",
    error: {
        type: "backup_revision_conflict",
        message: "the backup slot changed; refresh before trying again",
        retryable: false
    }
};
const CAPACITY_ENVELOPE = {
    status: 413,
    message: "Payload Too Large",
    error: {
        type: "backup_capacity_exceeded",
        message: "backup capacity exceeded; delete a slot or use a shorter name or smaller backup",
        retryable: false
    }
};

function sequentialRevisions(): () => string {
    let revision = 0;
    return () => (++revision).toString(16).padStart(32, "0");
}

function setup(options: { now?: () => number; genRevision?: () => string } = {}) {
    const store = new InMemoryBackupStore(options);
    const events: Array<{ event: string; data: unknown }> = [];
    const ops = buildBackupOperations({ store, emit: (event, data) => events.push({ event, data }) });
    assert.ok(
        ops.every(op => op.outputSchema),
        "every client-backup response is runtime validated"
    );
    return { store, events, ops, by: (n: string) => ops.find(o => o.name === n)! };
}

function listenLoopback(server: HttpServer): Promise<string> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
            server.off("error", reject);
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("client-backup Socket.IO test server did not bind a TCP port"));
                return;
            }
            resolve(`http://127.0.0.1:${address.port}`);
        });
    });
}

function connectPasswordSocket(baseUrl: string): Promise<Socket> {
    const socket = connectSocketIo(baseUrl, {
        auth: { password: auth.password },
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"]
    });
    return new Promise((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            socket.off("connect", onConnect);
            socket.off("connect_error", onError);
        };
        const onConnect = (): void => {
            cleanup();
            resolve(socket);
        };
        const onError = (error: Error): void => {
            cleanup();
            socket.disconnect();
            reject(error);
        };
        const timeout = setTimeout(
            () => onError(new Error("client-backup Socket.IO test connection timed out")),
            5_000
        );
        socket.once("connect", onConnect);
        socket.once("connect_error", onError);
        socket.connect();
    });
}

function callSocket(socket: Socket, operation: Operation, input: unknown = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(
            () => reject(new Error(`${operation.name} Socket.IO acknowledgement timed out`)),
            5_000
        );
        socket.emit(operation.socketEvent ?? operation.name, input, (response: unknown) => {
            clearTimeout(timeout);
            resolve(response);
        });
    });
}

async function callHttp(
    app: ReturnType<typeof Fastify>,
    operation: Operation,
    input: unknown = {},
    pathname = operation.path,
    expectedStatus = 200
): Promise<unknown> {
    const response = await app.inject({
        method: operation.method,
        url: pathname,
        headers: {
            authorization: `Bearer ${auth.password}`,
            ...(operation.method === "POST" ? { "content-type": "application/json" } : {})
        },
        ...(operation.method === "POST" ? { payload: input } : {})
    });
    assert.equal(response.statusCode, expectedStatus, `${operation.name} HTTP status`);
    return response.json();
}

test("saving a theme backup emits created, re-saving emits updated, and stores opaque JSON", async () => {
    const { events, by } = setup({ genRevision: sequentialRevisions() });

    const created = await executeOperation(
        by("create-theme-backup"),
        { input: { name: "Dark", data: { bg: "#000" } }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(created.status, 200);
    assert.equal((created.data as { name: string }).name, "Dark");
    assert.deepEqual((created.data as { data: unknown }).data, { bg: "#000" }, "JSON data round-trips as an object");
    assert.deepEqual(events.at(-1), { event: "theme-backup-created", data: { name: "Dark" } });

    // Omitting expectedRevision preserves the legacy overwrite behavior.
    const updated = await executeOperation(
        by("create-theme-backup"),
        { input: { name: "Dark", data: { bg: "#111" } }, credential: "pw" },
        ctx,
        auth
    );
    assert.notEqual(
        (updated.data as { revision: string }).revision,
        (created.data as { revision: string }).revision,
        "every successful overwrite advances the revision"
    );
    assert.deepEqual(events.at(-1), { event: "theme-backup-updated", data: { name: "Dark" } });
});

test("concurrent real backup operation calls emit one created and one updated event", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-operation-race-"));
    const database = new TestApplicationDatabase(path.join(dir, "store.db"));
    try {
        const store = new DrizzleBackupStore(database.connection);
        const events: Array<{ event: string; data: unknown }> = [];
        const ops = buildBackupOperations({ store, emit: (event, data) => events.push({ event, data }) });
        const save = ops.find(op => op.name === "create-theme-backup")!;
        let now = 1_900_000_000_000;
        t.mock.method(Date, "now", () => now++);

        const [first, second] = await Promise.all([
            executeOperation(save, { input: { name: "Concurrent", data: "first-value" }, credential: "pw" }, ctx, auth),
            executeOperation(save, { input: { name: "Concurrent", data: "second-value" }, credential: "pw" }, ctx, auth)
        ]);

        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.deepEqual(
            events,
            [
                { event: "theme-backup-created", data: { name: "Concurrent" } },
                { event: "theme-backup-updated", data: { name: "Concurrent" } }
            ],
            "the public event stream classifies both commits truthfully"
        );

        const firstResponse = first.data as Omit<Backup, "kind">;
        const secondResponse = second.data as Omit<Backup, "kind">;
        assert.equal(firstResponse.data, "first-value");
        assert.equal(secondResponse.data, "second-value");
        assert.equal(firstResponse.updatedAt, 1_900_000_000_000);
        assert.equal(secondResponse.updatedAt, 1_900_000_000_001, "the two commits use distinct test-clock ticks");
        assert.equal(secondResponse.createdAt, firstResponse.createdAt, "the update returns the durable creation time");

        const durable = await store.get("theme", "Concurrent");
        assert.deepEqual(
            durable,
            { kind: "theme", ...secondResponse },
            "the final row matches the last committed operation response"
        );
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("listing returns saved backups; deleting emits deleted (and is scoped by kind)", async () => {
    const { events, by } = setup();
    await executeOperation(by("create-theme-backup"), { input: { name: "A", data: "x" }, credential: "pw" }, ctx, auth);
    await executeOperation(
        by("create-settings-backup"),
        { input: { name: "A", data: "y" }, credential: "pw" },
        ctx,
        auth
    );

    const themeList = await executeOperation(by("get-theme-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((themeList.data as { backups: unknown[] }).backups.length, 1, "theme list is scoped to theme");
    assert.equal(
        (themeList.data as { revisionFence: boolean }).revisionFence,
        true,
        "the list advertises guarded revision support"
    );

    const del = await executeOperation(
        by("delete-theme-backup"),
        { input: { name: "A" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal((del.data as { removed: boolean }).removed, true);
    assert.deepEqual(events.at(-1), { event: "theme-backup-deleted", data: { name: "A" } });

    // The settings backup with the same name is untouched.
    const settingsList = await executeOperation(by("get-settings-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((settingsList.data as { backups: unknown[] }).backups.length, 1);
});

test("backup text that parses to a number too large for JSON comes back as the stored text", async () => {
    // JSON.parse("1e999") is Infinity, which the response check refuses (Zod 4) and JSON cannot carry.
    const { by } = setup();
    const cases: [data: string, wire: unknown][] = [
        ["1e999", "1e999"],
        ["-1e999", "-1e999"],
        ["42", 42],
        ["[1e999]", [null]]
    ];
    for (const [data, wire] of cases) {
        const saved = await executeOperation(
            by("create-settings-backup"),
            { input: { name: `Backup ${data}`, data }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(saved.status, 200, `saving ${data} succeeds`);
        assert.deepEqual(JSON.parse(JSON.stringify(saved.data)).data, wire, `saving ${data} answers its wire value`);
    }
    const listed = await executeOperation(by("get-settings-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(listed.status, 200, "one such backup cannot break the list");
    const backups: { name: string; data: unknown }[] = JSON.parse(JSON.stringify(listed.data)).backups;
    assert.deepEqual(
        Object.fromEntries(backups.map(backup => [backup.name, backup.data])),
        Object.fromEntries(cases.map(([data, wire]) => [`Backup ${data}`, wire]))
    );
});

test("deleting an unknown backup returns removed:false and emits NOTHING", async () => {
    const { events, by } = setup();
    const del = await executeOperation(
        by("delete-settings-backup"),
        { input: { name: "ghost" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal((del.data as { removed: boolean }).removed, false);
    assert.equal(events.length, 0, "no deleted event for a no-op delete");
});

test("revision guards reach the store and conflicts neither mutate nor emit", async () => {
    const { store, events, by } = setup({
        now: () => CANONICAL_BACKUP_TIME,
        genRevision: sequentialRevisions()
    });
    const save = by("create-theme-backup");
    const remove = by("delete-theme-backup");

    const created = await executeOperation(
        save,
        {
            input: { name: "Guarded", data: "first", expectedRevision: null },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(created.status, 200);
    const firstRevision = (created.data as { revision: string }).revision;
    const afterCreate = await store.get("theme", "Guarded");
    assert.ok(afterCreate);
    const eventCountAfterCreate = events.length;
    assert.equal(eventCountAfterCreate, 1, "the successful create emits once");

    assert.deepEqual(
        await executeOperation(
            save,
            {
                input: { name: "Guarded", data: "create-race", expectedRevision: null },
                credential: "pw"
            },
            ctx,
            auth
        ),
        CONFLICT_ENVELOPE,
        "create-only loses cleanly when the name already exists"
    );
    assert.deepEqual(
        await executeOperation(
            save,
            {
                input: {
                    name: "Guarded",
                    data: "stale-update",
                    expectedRevision: "ffffffffffffffffffffffffffffffff"
                },
                credential: "pw"
            },
            ctx,
            auth
        ),
        CONFLICT_ENVELOPE,
        "a stale update is rejected"
    );
    assert.deepEqual(
        await executeOperation(
            remove,
            {
                input: { name: "Guarded", expectedRevision: "ffffffffffffffffffffffffffffffff" },
                credential: "pw"
            },
            ctx,
            auth
        ),
        CONFLICT_ENVELOPE,
        "a stale delete is rejected"
    );
    assert.equal(firstRevision, afterCreate.revision);
    assert.deepEqual(await store.get("theme", "Guarded"), afterCreate);
    assert.equal(events.length, eventCountAfterCreate, "all three rejected mutations emit nothing");
});

test("escaped backup data cannot commit an unreadable in-memory list", async () => {
    const { store, events, by } = setup({ genRevision: sequentialRevisions() });
    const save = by("create-settings-backup");
    const escapedData = "\\".repeat(700 * 1024);

    for (let index = 0; index < 8; index += 1) {
        const result = await executeOperation(
            save,
            { input: { name: `Escaped ${index}`, data: escapedData, expectedRevision: null }, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(result.status, 200);
    }
    const eventCount = events.length;
    const rejected = await executeOperation(
        save,
        { input: { name: "Escaped 8", data: escapedData, expectedRevision: null }, credential: "pw" },
        ctx,
        auth
    );

    assert.deepEqual(rejected, CAPACITY_ENVELOPE);
    assert.equal(await store.get("settings", "Escaped 8"), null, "the response-limit write stores nothing");
    assert.equal((await store.list("settings")).length, 8, "the prior complete list remains readable");
    assert.equal(events.length, eventCount, "the response-limit rejection emits nothing");
});

test("backup operations require auth and a non-empty name", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("get-theme-backups"), { input: {} }, ctx, auth)).status, 401);
    assert.equal(
        (await executeOperation(by("create-theme-backup"), { input: { data: "x" }, credential: "pw" }, ctx, auth))
            .status,
        400
    );
    // Empty-string name is the specific boundary z.string().min(1) rejects — distinct from an omitted key.
    assert.equal(
        (
            await executeOperation(
                by("create-theme-backup"),
                { input: { name: "", data: "x" }, credential: "pw" },
                ctx,
                auth
            )
        ).status,
        400,
        "empty name is rejected on create (min(1))"
    );
    assert.equal(
        (await executeOperation(by("delete-theme-backup"), { input: { name: "" }, credential: "pw" }, ctx, auth))
            .status,
        400,
        "empty name is rejected on delete (min(1))"
    );
    assert.equal(
        (
            await executeOperation(
                by("create-theme-backup"),
                { input: { name: "A", data: "x", expectedRevision: "not-a-revision" }, credential: "pw" },
                ctx,
                auth
            )
        ).status,
        400,
        "create rejects malformed revisions"
    );
    assert.equal(
        (
            await executeOperation(
                by("delete-theme-backup"),
                { input: { name: "A", expectedRevision: "ABCDEF" }, credential: "pw" },
                ctx,
                auth
            )
        ).status,
        400,
        "delete rejects malformed revisions"
    );
});

test("client backup CRUD stays exactly equivalent through real Fastify and Socket.IO adapters", async t => {
    const httpFixture = setup({
        now: () => CANONICAL_BACKUP_TIME,
        genRevision: sequentialRevisions()
    });
    const socketFixture = setup({
        now: () => CANONICAL_BACKUP_TIME,
        genRevision: sequentialRevisions()
    });
    const expectedOperationNames = [
        "create-settings-backup",
        "create-theme-backup",
        "delete-settings-backup",
        "delete-theme-backup",
        "get-settings-backups",
        "get-theme-backups"
    ];
    for (const [adapter, fixture] of [
        ["HTTP", httpFixture],
        ["Socket.IO", socketFixture]
    ] as const) {
        assert.equal(fixture.ops.length, 6, `${adapter} mounts exactly six client-backup operations`);
        assert.deepEqual(
            fixture.ops.map(operation => operation.name).sort(),
            expectedOperationNames,
            `${adapter} mounts the exact reviewed client-backup operation set`
        );
    }
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(httpFixture.ops), {
        logger: silent,
        auth
    });
    const socketHttpServer = createServer();
    const socketServer = new SocketIOServer(socketHttpServer);
    mountSocket(socketServer, new OperationRegistry().registerAll(socketFixture.ops), {
        logger: silent,
        auth
    });
    let socket: Socket | undefined;

    try {
        const socketUrl = await listenLoopback(socketHttpServer);
        socket = await connectPasswordSocket(socketUrl);

        let revisionOrdinal = 0;
        for (const kind of ["theme", "settings"] as const) {
            const httpCreate = httpFixture.by(`create-${kind}-backup`);
            const socketCreate = socketFixture.by(`create-${kind}-backup`);
            const httpList = httpFixture.by(`get-${kind}-backups`);
            const socketList = socketFixture.by(`get-${kind}-backups`);
            const httpDelete = httpFixture.by(`delete-${kind}-backup`);
            const socketDelete = socketFixture.by(`delete-${kind}-backup`);
            const createExample = httpCreate.examples?.[0];
            const listExample = httpList.examples?.[0];
            const deleteExample = httpDelete.examples?.[0];
            assert.ok(createExample, `${kind} create has a canonical operation example`);
            assert.ok(listExample, `${kind} list has a canonical operation example`);
            assert.ok(deleteExample, `${kind} delete has a canonical operation example`);
            assert.deepEqual(socketCreate.examples?.[0], createExample);
            assert.deepEqual(socketList.examples?.[0], listExample);
            assert.deepEqual(socketDelete.examples?.[0], deleteExample);

            const createInput = createExample.input as {
                name: string;
                data: unknown;
                expectedRevision: null;
            };
            assert.equal(createInput.expectedRevision, null, "the canonical save is create-only");
            const createdRevision = (++revisionOrdinal).toString(16).padStart(32, "0");
            const expectedCreate = {
                status: 200,
                message: "Success",
                data: {
                    name: createInput.name,
                    data: createInput.data,
                    revision: createdRevision,
                    createdAt: CANONICAL_BACKUP_TIME,
                    updatedAt: CANONICAL_BACKUP_TIME
                }
            };
            const httpCreated = await callHttp(app, httpCreate, createInput);
            const socketCreated = await callSocket(socket, socketCreate, createInput);
            assert.deepEqual(httpCreated, expectedCreate, `${kind} guarded create returns its new revision`);
            assert.deepEqual(socketCreated, expectedCreate, `${kind} guarded create matches over Socket.IO`);
            assert.deepEqual(socketCreated, httpCreated, `${kind} create envelopes are transport-equivalent`);

            const expectedList = {
                status: 200,
                message: "Success",
                data: { backups: [expectedCreate.data], revisionFence: true }
            };
            const httpListed = await callHttp(app, httpList);
            const socketListed = await callSocket(socket, socketList);
            assert.deepEqual(httpListed, expectedList, `${kind} list returns revisions and its capability flag`);
            assert.deepEqual(socketListed, expectedList, `${kind} list matches over Socket.IO`);
            assert.deepEqual(socketListed, httpListed, `${kind} list envelopes are transport-equivalent`);

            const updateInput = {
                name: createInput.name,
                data: { appearance: `${kind}-updated` },
                expectedRevision: createdRevision
            };
            const updatedRevision = (++revisionOrdinal).toString(16).padStart(32, "0");
            const expectedUpdate = {
                status: 200,
                message: "Success",
                data: {
                    ...expectedCreate.data,
                    data: updateInput.data,
                    revision: updatedRevision,
                    updatedAt: CANONICAL_BACKUP_TIME + 1
                }
            };
            const httpUpdated = await callHttp(app, httpCreate, updateInput);
            const socketUpdated = await callSocket(socket, socketCreate, updateInput);
            assert.deepEqual(httpUpdated, expectedUpdate, `${kind} matching revision updates the slot`);
            assert.deepEqual(socketUpdated, expectedUpdate, `${kind} matching update works over Socket.IO`);
            assert.deepEqual(socketUpdated, httpUpdated, `${kind} update envelopes are transport-equivalent`);

            const deleteInput = { name: createInput.name, expectedRevision: updatedRevision };
            const expectedDelete = {
                status: 200,
                message: "Success",
                data: deleteExample.output
            };
            const deleteBasePath = httpDelete.path.replace(":name", encodeURIComponent(deleteInput.name));
            if (kind === "theme") {
                const eventCount = httpFixture.events.length;
                const staleDeletePath = `${deleteBasePath}?expectedRevision=${createdRevision}`;
                const httpDeleteConflict = await callHttp(app, httpDelete, {}, staleDeletePath, 409);
                const socketDeleteConflict = await callSocket(socket, socketDelete, {
                    name: deleteInput.name,
                    expectedRevision: createdRevision
                });
                assert.deepEqual(httpDeleteConflict, CONFLICT_ENVELOPE, "HTTP returns the exact stale-delete 409");
                assert.deepEqual(socketDeleteConflict, httpDeleteConflict, "Socket.IO returns the same conflict");
                assert.equal(httpFixture.events.length, eventCount, "HTTP conflict emits nothing");
                assert.equal(socketFixture.events.length, eventCount, "Socket.IO conflict emits nothing");
            }

            const deletePath = `${deleteBasePath}?expectedRevision=${updatedRevision}`;
            const httpDeleted = await callHttp(app, httpDelete, {}, deletePath);
            const socketDeleted = await callSocket(socket, socketDelete, deleteInput);
            assert.deepEqual(httpDeleted, expectedDelete, `${kind} query-string revision permits HTTP delete`);
            assert.deepEqual(socketDeleted, expectedDelete, `${kind} matching delete works over Socket.IO`);
            assert.deepEqual(socketDeleted, httpDeleted, `${kind} delete envelopes are transport-equivalent`);

            const expectedEmptyList = {
                status: 200,
                message: "Success",
                data: { backups: [], revisionFence: true }
            };
            const httpAfterDelete = await callHttp(app, httpList);
            const socketAfterDelete = await callSocket(socket, socketList);
            assert.deepEqual(httpAfterDelete, expectedEmptyList, `${kind} HTTP list is empty after deletion`);
            assert.deepEqual(socketAfterDelete, expectedEmptyList, `${kind} Socket.IO list is empty after deletion`);
            assert.deepEqual(
                socketAfterDelete,
                httpAfterDelete,
                `${kind} post-delete list envelopes are transport-equivalent`
            );
        }

        const capacityInput = { name: "One too many", data: "opaque", expectedRevision: null };
        for (let index = 0; index < BACKUP_SLOT_LIMITS.slotsPerKind; index += 1) {
            const name = `Capacity ${index}`;
            await httpFixture.store.upsert("settings", name, "opaque", { expectedRevision: null });
            await socketFixture.store.upsert("settings", name, "opaque", { expectedRevision: null });
        }
        const httpEventCount = httpFixture.events.length;
        const socketEventCount = socketFixture.events.length;
        const httpCapacity = await callHttp(
            app,
            httpFixture.by("create-settings-backup"),
            capacityInput,
            httpFixture.by("create-settings-backup").path,
            413
        );
        const socketCapacity = await callSocket(socket, socketFixture.by("create-settings-backup"), capacityInput);
        assert.deepEqual(httpCapacity, CAPACITY_ENVELOPE, "HTTP returns the fixed backup-capacity 413");
        assert.deepEqual(socketCapacity, httpCapacity, "Socket.IO returns the same backup-capacity 413");
        assert.equal(httpFixture.events.length, httpEventCount, "HTTP capacity rejection emits nothing");
        assert.equal(socketFixture.events.length, socketEventCount, "Socket.IO capacity rejection emits nothing");
        assert.equal(
            await httpFixture.store.get("settings", capacityInput.name),
            null,
            "HTTP rejection stores nothing"
        );
        assert.equal(
            await socketFixture.store.get("settings", capacityInput.name),
            null,
            "Socket.IO rejection stores nothing"
        );

        t.mock.method(httpFixture.store, "list", async () => {
            throw new BackupCapacityExceededError();
        });
        t.mock.method(socketFixture.store, "list", async () => {
            throw new BackupCapacityExceededError();
        });
        const httpListCapacity = await callHttp(
            app,
            httpFixture.by("get-settings-backups"),
            {},
            httpFixture.by("get-settings-backups").path,
            413
        );
        const socketListCapacity = await callSocket(socket, socketFixture.by("get-settings-backups"));
        assert.deepEqual(httpListCapacity, CAPACITY_ENVELOPE, "HTTP maps an unsafe complete list to the fixed 413");
        assert.deepEqual(
            socketListCapacity,
            httpListCapacity,
            "Socket.IO maps the same unsafe complete list to the fixed 413"
        );

        // These capture the injected operation-domain callback. They do not observe downstream
        // Socket.IO or webhook fanout, which is owned by separate composition tests.
        const expectedDomainCallbacks = [
            { event: "theme-backup-created", data: { name: "Example" } },
            { event: "theme-backup-updated", data: { name: "Example" } },
            { event: "theme-backup-deleted", data: { name: "Example" } },
            { event: "settings-backup-created", data: { name: "Example" } },
            { event: "settings-backup-updated", data: { name: "Example" } },
            { event: "settings-backup-deleted", data: { name: "Example" } }
        ];
        assert.deepEqual(
            httpFixture.events,
            expectedDomainCallbacks,
            "HTTP invokes the exact reviewed backup domain-callback sequence"
        );
        assert.deepEqual(
            socketFixture.events,
            expectedDomainCallbacks,
            "Socket.IO invokes the exact reviewed backup domain-callback sequence"
        );
        assert.deepEqual(
            socketFixture.events,
            httpFixture.events,
            "injected backup domain callbacks are adapter-equivalent; network fanout is out of scope"
        );
    } finally {
        socket?.disconnect();
        await new Promise<void>(resolve => socketServer.close(() => resolve()));
        await app.close();
    }
});
