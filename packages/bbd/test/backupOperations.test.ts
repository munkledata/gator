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
import { InMemoryBackupStore, type Backup } from "../src/backups/Backup";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const CANONICAL_BACKUP_TIME = 1_800_000_000_000;

function setup(now?: () => number) {
    const store = new InMemoryBackupStore(now ? { now } : undefined);
    const events: Array<{ event: string; data: unknown }> = [];
    const ops = buildBackupOperations({ store, emit: (event, data) => events.push({ event, data }) });
    assert.ok(ops.every(op => op.outputSchema), "every client-backup response is runtime validated");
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
    pathname = operation.path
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
    assert.equal(response.statusCode, 200, `${operation.name} HTTP status`);
    return response.json();
}

test("saving a theme backup emits created, re-saving emits updated, and stores opaque JSON", async () => {
    const { events, by } = setup();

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

    // Same name again → updated event, not created.
    await executeOperation(by("create-theme-backup"), { input: { name: "Dark", data: { bg: "#111" } }, credential: "pw" }, ctx, auth);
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
            executeOperation(
                save,
                { input: { name: "Concurrent", data: "first-value" }, credential: "pw" },
                ctx,
                auth
            ),
            executeOperation(
                save,
                { input: { name: "Concurrent", data: "second-value" }, credential: "pw" },
                ctx,
                auth
            )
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
    await executeOperation(by("create-settings-backup"), { input: { name: "A", data: "y" }, credential: "pw" }, ctx, auth);

    const themeList = await executeOperation(by("get-theme-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((themeList.data as { backups: unknown[] }).backups.length, 1, "theme list is scoped to theme");

    const del = await executeOperation(by("delete-theme-backup"), { input: { name: "A" }, credential: "pw" }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, true);
    assert.deepEqual(events.at(-1), { event: "theme-backup-deleted", data: { name: "A" } });

    // The settings backup with the same name is untouched.
    const settingsList = await executeOperation(by("get-settings-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((settingsList.data as { backups: unknown[] }).backups.length, 1);
});

test("deleting an unknown backup returns removed:false and emits NOTHING", async () => {
    const { events, by } = setup();
    const del = await executeOperation(by("delete-settings-backup"), { input: { name: "ghost" }, credential: "pw" }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, false);
    assert.equal(events.length, 0, "no deleted event for a no-op delete");
});

test("backup operations require auth and a non-empty name", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("get-theme-backups"), { input: {} }, ctx, auth)).status, 401);
    assert.equal(
        (await executeOperation(by("create-theme-backup"), { input: { data: "x" }, credential: "pw" }, ctx, auth)).status,
        400
    );
    // Empty-string name is the specific boundary z.string().min(1) rejects — distinct from an omitted key.
    assert.equal(
        (await executeOperation(by("create-theme-backup"), { input: { name: "", data: "x" }, credential: "pw" }, ctx, auth)).status,
        400,
        "empty name is rejected on create (min(1))"
    );
    assert.equal(
        (await executeOperation(by("delete-theme-backup"), { input: { name: "" }, credential: "pw" }, ctx, auth)).status,
        400,
        "empty name is rejected on delete (min(1))"
    );
});

test("client backup CRUD stays exactly equivalent through real Fastify and Socket.IO adapters", async () => {
    const httpFixture = setup(() => CANONICAL_BACKUP_TIME);
    const socketFixture = setup(() => CANONICAL_BACKUP_TIME);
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

            const createInput = createExample.input as { name: string; data: unknown };
            const expectedCreate = {
                status: 200,
                message: "Success",
                data: createExample.output
            };
            const httpCreated = await callHttp(app, httpCreate, createInput);
            const socketCreated = await callSocket(socket, socketCreate, createInput);
            assert.deepEqual(httpCreated, expectedCreate, `${kind} create matches its canonical example`);
            assert.deepEqual(socketCreated, expectedCreate, `${kind} create matches over Socket.IO`);
            assert.deepEqual(socketCreated, httpCreated, `${kind} create envelopes are transport-equivalent`);

            const expectedList = {
                status: 200,
                message: "Success",
                data: listExample.output
            };
            const httpListed = await callHttp(app, httpList);
            const socketListed = await callSocket(socket, socketList);
            assert.deepEqual(httpListed, expectedList, `${kind} list matches its canonical example`);
            assert.deepEqual(socketListed, expectedList, `${kind} list matches over Socket.IO`);
            assert.deepEqual(socketListed, httpListed, `${kind} list envelopes are transport-equivalent`);

            const updateInput = {
                name: createInput.name,
                data: { appearance: `${kind}-updated` }
            };
            const expectedUpdate = {
                status: 200,
                message: "Success",
                data: {
                    ...(createExample.output as Record<string, unknown>),
                    data: updateInput.data
                }
            };
            const httpUpdated = await callHttp(app, httpCreate, updateInput);
            const socketUpdated = await callSocket(socket, socketCreate, updateInput);
            assert.deepEqual(httpUpdated, expectedUpdate, `${kind} update returns the exact saved overwrite`);
            assert.deepEqual(socketUpdated, expectedUpdate, `${kind} update matches over Socket.IO`);
            assert.deepEqual(socketUpdated, httpUpdated, `${kind} update envelopes are transport-equivalent`);

            const deleteInput = deleteExample.input as { name: string };
            const expectedDelete = {
                status: 200,
                message: "Success",
                data: deleteExample.output
            };
            const deletePath = httpDelete.path.replace(":name", encodeURIComponent(deleteInput.name));
            const httpDeleted = await callHttp(app, httpDelete, deleteInput, deletePath);
            const socketDeleted = await callSocket(socket, socketDelete, deleteInput);
            assert.deepEqual(httpDeleted, expectedDelete, `${kind} delete matches its canonical example`);
            assert.deepEqual(socketDeleted, expectedDelete, `${kind} delete matches over Socket.IO`);
            assert.deepEqual(socketDeleted, httpDeleted, `${kind} delete envelopes are transport-equivalent`);

            const expectedEmptyList = {
                status: 200,
                message: "Success",
                data: { backups: [] }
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
