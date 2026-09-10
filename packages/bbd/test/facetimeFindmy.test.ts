import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIND_MY_KEYS_IMPORT_FIXTURE, FIND_MY_KEYS_STATUS_FIXTURE } from "@bluebubbles/admin-contract";
import { FaceTimeService } from "../src/facetime/FaceTimeService";
import { FindMyService as ProductionFindMyService } from "../src/findmy/FindMyService";
import { FindMyDevicesReader } from "../src/findmy/FindMyDevicesReader";
import { FindMyItemsReader } from "../src/findmy/FindMyItemsReader";
import { FindMyItemGroupsReader } from "../src/findmy/FindMyItemGroupsReader";
import { FindMyLauncher } from "../src/findmy/FindMyLauncher";
import { buildFaceTimeOperations } from "../src/api/operations/facetimeOperations";
import { buildFindMyOperations, createFindMyKeyImportCoordinator } from "../src/api/operations/findmyOperations";
import { executeOperation } from "../src/api/execute";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { assertGenericInternalError } from "./fixtures/assertInternalError";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const TEST_PRIVATE_TEMPORARY_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-private-tmp-"));

after(() => fs.rmSync(TEST_PRIVATE_TEMPORARY_DIRECTORY, { recursive: true, force: true }));

/** Preserve the pre-migration test call shape while keeping production scratch ownership required. */
class FindMyService extends ProductionFindMyService {
    constructor(
        transport: PrivateApiTransport,
        logger: Logger,
        encrypted?: boolean,
        intervalMs?: number,
        shutdownTimeoutMs?: number
    ) {
        super(transport, logger, TEST_PRIVATE_TEMPORARY_DIRECTORY, encrypted, intervalMs, shutdownTimeoutMs);
    }
}

const FINDMY_REFRESH_UNAVAILABLE_MESSAGE = "Find My could not be launched. Try again in a moment.";
const FINDMY_REFRESH_UNAVAILABLE_CONTRACT = {
    status: 503,
    description: "Find My.app could not be launched to request fresh device or item coordinates.",
    type: "findmy_refresh_unavailable",
    retryable: true,
    exampleMessage: FINDMY_REFRESH_UNAVAILABLE_MESSAGE,
    fallbackMessage: FINDMY_REFRESH_UNAVAILABLE_MESSAGE
} as const;
const FINDMY_REFRESH_UNAVAILABLE_RESPONSE = {
    status: 503,
    message: "Service Unavailable",
    error: {
        message: FINDMY_REFRESH_UNAVAILABLE_MESSAGE,
        type: "findmy_refresh_unavailable",
        retryable: true
    }
} as const;

type RecordedLog = { level: LogLevel; args: unknown[] };

function recordingLogger(): { logger: Logger; calls: RecordedLog[] } {
    const calls: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, args: [message, ...args] });
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {};
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

type DeferredTransportCall = {
    resolve: (response: TransportResponse) => void;
    reject: (error: unknown) => void;
};

class DeferredTransport extends FakeTransport {
    readonly pending: DeferredTransportCall[] = [];

    override send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    }

    resolveNext(response: TransportResponse): void {
        const call = this.pending.shift();
        assert.ok(call, "a deferred Find My request must be pending");
        call.resolve(response);
    }

    rejectNext(error: unknown): void {
        const call = this.pending.shift();
        assert.ok(call, "a deferred Find My request must be pending");
        call.reject(error);
    }
}

class CountingDevicesReader extends FindMyDevicesReader {
    calls = 0;

    override async read() {
        this.calls += 1;
        return await super.read();
    }
}

class CountingItemsReader extends FindMyItemsReader {
    calls = 0;

    override async read() {
        this.calls += 1;
        return await super.read();
    }
}

test("FaceTime answer/leave/createLink route to the right actions", async () => {
    const t = new FakeTransport();
    t.response = { data: { link: "https://facetime.apple.com/abc" } };
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    assert.ok(
        ft.every(op => op.outputSchema),
        "every FaceTime response is runtime validated"
    );
    const by = (n: string) => ft.find(o => o.name === n)!;

    await executeOperation(by("answer-facetime"), { input: { uuid: "u1" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("leave-facetime"), { input: { uuid: "u1" }, credential: "pw" }, ctx, auth);
    const link = await executeOperation(by("create-facetime-link"), { input: {}, credential: "pw" }, ctx, auth);

    assert.deepEqual(
        t.requests.map(r => r.action),
        ["answer-facetime", "leave-facetime", "create-facetime-link"]
    );
    assert.equal((link.data as { link: string }).link, "https://facetime.apple.com/abc");
});

test("start-facetime passes call_uuid/link through and keeps snake_case wire keys", async () => {
    const t = new FakeTransport();
    t.response = { data: { call_uuid: "call-123", link: "https://facetime.apple.com/xyz" } };
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "start-facetime")!,
        { input: { addresses: ["+15551234567"], video: true }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(t.requests[0]!.action, "start-facetime");
    assert.deepEqual(r.data, { call_uuid: "call-123", link: "https://facetime.apple.com/xyz" });
});

test("start-facetime coerces a helper response that omits call_uuid/link to nulls (snake_case)", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // dial succeeded but the helper minted neither field
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "start-facetime")!,
        { input: { addresses: ["+15551234567"], video: false }, credential: "pw" },
        ctx,
        auth
    );
    // Both fields present on the wire as explicit nulls (never dropped, never undefined).
    assert.deepEqual(r.data, { call_uuid: null, link: null });
    assert.ok(r.data && "call_uuid" in (r.data as object) && "link" in (r.data as object));
});

test("create-facetime-link returns { link: null } when the helper omits a link", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // no `link` field in the helper response
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "create-facetime-link")!,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.deepEqual(r.data, { link: null });
});

test("FaceTime errors cleanly when the helper isn't connected", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "answer-facetime")!,
        { input: { uuid: "u" }, credential: "pw" },
        ctx,
        auth
    );
    assertGenericInternalError(r, ["requires the Private API"]);
});

test("FindMy refresh caches friends; get returns the cache", async () => {
    const t = new FakeTransport();
    t.response = { data: { locations: [{ handle: "alice", coordinates: [1, 2] }] } };
    // `false` = Private API path (the host may be macOS 14.4+, where the default gate decrypts).
    const svc = new FindMyService(t, silent, false);
    const devices = new FindMyDevicesReader("/nonexistent/Devices.data", false);
    const items = new FindMyItemsReader("/nonexistent/Items.data", false);
    const itemGroups = new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false);
    const fm = buildFindMyOperations({ findmy: svc, devices, items, itemGroups });
    assert.ok(
        fm.every(op => op.outputSchema),
        "every Find My response is runtime validated"
    );
    const by = (n: string) => fm.find(o => o.name === n)!;

    assert.deepEqual(
        (await executeOperation(by("get-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth)).data,
        {
            friends: []
        }
    );
    const refreshed = await executeOperation(by("refresh-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((refreshed.data as { friends: unknown[] }).friends.length, 1);
    const cached = await executeOperation(by("get-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((cached.data as { friends: unknown[] }).friends.length, 1);
});

test("Find My key status is an exact authenticated REST-only operation with contained failures", async () => {
    const privateCanary = "PRIVATE_FINDMY_STATUS_READER_CANARY /Users/example/FindMyKeys";
    const captured = recordingLogger();
    let reads = 0;
    let next: unknown = FIND_MY_KEYS_STATUS_FIXTURE;
    const operations = buildFindMyOperations({
        findmy: new FindMyService(new FakeTransport(), silent, false),
        devices: new FindMyDevicesReader("/nonexistent/Devices.data", false),
        items: new FindMyItemsReader("/nonexistent/Items.data", false),
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false),
        keyStatusReader: {
            getStatus: async () => {
                reads += 1;
                if (next instanceof Error) throw next;
                return next as never;
            }
        }
    });
    assert.equal(operations.length, 9);
    const operation = operations.find(candidate => candidate.name === "admin-get-findmy-key-status")!;
    assert.ok(operation);
    assert.equal(operation.method, "GET");
    assert.equal(operation.path, "/api/v1/admin/findmy/keys/status");
    assert.equal(operation.auth, true);
    assert.notEqual(operation.adminOnly, true);
    assert.deepEqual(operation.deviceScopes, ["server:read"]);

    const importOperation = operations.find(candidate => candidate.name === "admin-import-findmy-keys")!;
    assert.ok(importOperation);
    assert.equal(importOperation.method, "POST");
    assert.equal(importOperation.path, "/api/v1/admin/findmy/keys/import");
    assert.equal(importOperation.auth, true);
    assert.equal(importOperation.adminOnly, true);

    const denied = await executeOperation(
        operation,
        { input: {}, credential: "wrong" },
        { logger: captured.logger },
        auth
    );
    assert.equal(denied.status, 401);
    assert.equal(reads, 0, "authentication happens before the key directory reader");

    const malformedInput = await executeOperation(
        operation,
        { input: { privatePath: privateCanary }, credential: "pw" },
        { logger: captured.logger },
        auth
    );
    assert.equal(malformedInput.status, 400);
    assert.equal(reads, 0, "strict query validation happens before the key directory reader");

    const success = await executeOperation(
        operation,
        { input: {}, credential: "pw" },
        { logger: captured.logger },
        auth
    );
    assert.deepEqual(success.data, FIND_MY_KEYS_STATUS_FIXTURE);
    assert.equal(reads, 1);

    next = {
        ...FIND_MY_KEYS_STATUS_FIXTURE,
        FMF: { present: false, valid: true },
        privatePath: privateCanary
    };
    const invalidOutput = await executeOperation(
        operation,
        { input: {}, credential: "pw" },
        { logger: captured.logger },
        auth
    );
    assert.equal(invalidOutput.status, 500);
    assert.equal(invalidOutput.error?.type, "contract_violation");
    assert.equal(invalidOutput.error?.message, "operation returned an invalid response");
    assert.equal(JSON.stringify(invalidOutput).includes(privateCanary), false);

    next = new Error(privateCanary);
    const thrown = await executeOperation(
        operation,
        { input: {}, credential: "pw" },
        { logger: captured.logger },
        auth
    );
    assertGenericInternalError(thrown, [privateCanary]);

    next = FIND_MY_KEYS_STATUS_FIXTURE;
    const recovered = await executeOperation(
        operation,
        { input: {}, credential: "pw" },
        { logger: captured.logger },
        auth
    );
    assert.deepEqual(recovered.data, FIND_MY_KEYS_STATUS_FIXTURE);
    assert.equal(reads, 4, "a prior failure cannot poison later status reads");
    assert.equal(JSON.stringify(captured.calls).includes(privateCanary), false);
});

test("Find My key imports are local-admin-only and validate before the shared importer", async () => {
    const privateCanary = "PRIVATE_FINDMY_IMPORT_CANARY /Users/example/extractor/keys";
    const captured = recordingLogger();
    const sourceDir = "/Users/example/extractor/keys";
    let calls = 0;
    let next: unknown = FIND_MY_KEYS_IMPORT_FIXTURE;
    const keyImporter = createFindMyKeyImportCoordinator({
        importFromDir: async requestedDir => {
            calls += 1;
            assert.equal(requestedDir, sourceDir);
            if (next instanceof Error) throw next;
            return next as never;
        }
    });
    const operations = buildFindMyOperations({
        findmy: new FindMyService(new FakeTransport(), silent, false),
        devices: new FindMyDevicesReader("/nonexistent/Devices.data", false),
        items: new FindMyItemsReader("/nonexistent/Items.data", false),
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false),
        keyImporter
    });
    const operation = operations.find(candidate => candidate.name === "admin-import-findmy-keys")!;
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/admin/findmy/keys/import");
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);

    assert.equal(
        (
            await executeOperation(
                operation,
                { input: { sourceDir }, credential: "wrong" },
                { logger: captured.logger },
                auth
            )
        ).status,
        401
    );
    assert.equal(
        (
            await executeOperation(
                operation,
                { input: { sourceDir }, credential: "pw" },
                { logger: captured.logger },
                auth
            )
        ).status,
        403
    );
    for (const input of [
        {},
        { sourceDir: "relative/keys" },
        { sourceDir: `${sourceDir}\0private` },
        { sourceDir, privatePath: privateCanary }
    ]) {
        assert.equal(
            (await executeOperation(operation, { input, trusted: true }, { logger: captured.logger }, auth)).status,
            400
        );
    }
    assert.equal(calls, 0, "authentication, admin policy, and strict body checks precede import");

    const success = await executeOperation(
        operation,
        { input: { sourceDir }, trusted: true },
        { logger: captured.logger },
        auth
    );
    assert.deepEqual(success.data, FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.equal(calls, 1);

    next = { ...FIND_MY_KEYS_IMPORT_FIXTURE, LocalStorage: "copied", privatePath: privateCanary };
    const invalidOutput = await executeOperation(
        operation,
        { input: { sourceDir }, trusted: true },
        { logger: captured.logger },
        auth
    );
    assert.equal(invalidOutput.status, 500);
    assert.equal(invalidOutput.error?.type, "contract_violation");
    assert.doesNotMatch(JSON.stringify(invalidOutput), /PRIVATE_FINDMY_IMPORT_CANARY|copied/);

    next = new Error(privateCanary);
    const thrown = await executeOperation(
        operation,
        { input: { sourceDir }, trusted: true },
        { logger: captured.logger },
        auth
    );
    assertGenericInternalError(thrown, [privateCanary, sourceDir]);

    next = FIND_MY_KEYS_IMPORT_FIXTURE;
    const recovered = await executeOperation(
        operation,
        { input: { sourceDir }, trusted: true },
        { logger: captured.logger },
        auth
    );
    assert.deepEqual(recovered.data, FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.equal(calls, 4, "a failed import does not poison the shared FIFO");
    assert.equal(JSON.stringify(captured.calls).includes(privateCanary), false);
});

test("Find My key import coordinator serializes distinct folders without coalescing and recovers", async () => {
    const calls: string[] = [];
    let finishFirst!: (value: typeof FIND_MY_KEYS_IMPORT_FIXTURE) => void;
    const firstGate = new Promise<typeof FIND_MY_KEYS_IMPORT_FIXTURE>(resolve => {
        finishFirst = resolve;
    });
    const privateCanary = "PRIVATE_FINDMY_FIFO_CANARY /Users/private/keys";
    const coordinator = createFindMyKeyImportCoordinator({
        importFromDir: async sourceDir => {
            calls.push(sourceDir);
            if (sourceDir === "/first/keys") return await firstGate;
            if (sourceDir === "/failing/keys") throw new Error(privateCanary);
            return FIND_MY_KEYS_IMPORT_FIXTURE;
        }
    });

    const first = coordinator.importFromDir("/first/keys");
    const second = coordinator.importFromDir("/second/keys");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ["/first/keys"], "the second distinct folder waits for the first effect");
    finishFirst(FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.deepEqual(await first, FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.deepEqual(await second, FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.deepEqual(calls, ["/first/keys", "/second/keys"], "distinct folders are never coalesced");

    const failing = coordinator.importFromDir("/failing/keys");
    const recovered = coordinator.importFromDir("/after-failure/keys");
    const error = (await failing.catch(reason => reason)) as Error & { cause?: unknown };
    assert.equal(error.message, "Find My key import failed");
    assert.equal(Object.hasOwn(error, "cause"), false);
    assert.doesNotMatch(error.message, /PRIVATE_FINDMY_FIFO_CANARY|Users\/private/);
    assert.deepEqual(await recovered, FIND_MY_KEYS_IMPORT_FIXTURE);
    assert.deepEqual(calls, ["/first/keys", "/second/keys", "/failing/keys", "/after-failure/keys"]);
});

test("FindMy refresh degrades to [] when the helper response has no locations array", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // helper connected but returned no `locations`
    const svc = new FindMyService(t, silent, false);
    const fm = buildFindMyOperations({
        findmy: svc,
        devices: new FindMyDevicesReader("/nonexistent/Devices.data", false),
        items: new FindMyItemsReader("/nonexistent/Items.data", false),
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false)
    });
    const refreshed = await executeOperation(
        fm.find(o => o.name === "refresh-findmy-friends")!,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.deepEqual(refreshed.data, { friends: [] });
    assert.deepEqual(svc.getFriends(), []);
});

test("FindMy devices reader degrades to [] on a corrupt (non-JSON) cache file", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-corrupt-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, "this is not json {{{");
    try {
        assert.deepEqual(await new FindMyDevicesReader(file, false).read(), []);
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy start() warms the cache before any GET, then stop() halts refreshes", async () => {
    const t = new FakeTransport();
    t.response = { data: { locations: [{ handle: "bob", coordinates: [5, 6] }] } };
    // `false` = Private API path; tiny interval so the re-arm is observable.
    const svc = new FindMyService(t, silent, false, 10_000);
    assert.deepEqual(svc.getFriends(), []); // cold — nothing fetched yet

    svc.start();
    // start() kicks an immediate refresh (a microtask); let it settle.
    await new Promise(r => setTimeout(r, 0));
    assert.equal(svc.getFriends().length, 1); // warmed WITHOUT any client POST
    const afterWarm = t.requests.length;

    await svc.stop();
    // A refresh after stop() must be ignored (no further private-api calls queued).
    await new Promise(r => setTimeout(r, 0));
    assert.equal(t.requests.length, afterWarm);

    svc.start(); // idempotent-ish: restart works
    await svc.stop();
});

test("FindMy stop drains admitted refreshes and generation-guards restart work", async () => {
    const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const { logger, calls } = recordingLogger();
    const transport = new DeferredTransport();
    const svc = new FindMyService(transport, logger, false, 10);

    svc.start();
    assert.equal(transport.requests.length, 1, "start admits one immediate refresh");
    let stopSettled = false;
    const stopping = svc.stop().then(() => {
        stopSettled = true;
    });
    let concurrentStopSettled = false;
    const concurrentStopping = svc.stop().then(() => {
        concurrentStopSettled = true;
    });
    await turn();
    assert.equal(stopSettled, false, "stop waits for the refresh that start already admitted");
    assert.equal(concurrentStopSettled, false, "a concurrent stop drains the same admitted refresh");

    transport.resolveNext({ data: { locations: [{ handle: "stale-first", coordinates: [1, 2] }] } });
    await Promise.all([stopping, concurrentStopping]);
    assert.deepEqual(svc.getFriends(), [], "a refresh invalidated by stop cannot mutate the cache");
    assert.deepEqual(calls, [], "a stale successful refresh cannot log after stop");
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(transport.requests.length, 1, "stale completion cannot re-arm the stopped timer");

    // Exercise a restart that races an un-awaited stop. Its first refresh must queue behind the old
    // generation instead of overlapping, and the old generation's result must remain stale.
    svc.start();
    assert.equal(transport.requests.length, 2);
    const stoppingForRestart = svc.stop();
    svc.start();
    assert.equal(transport.requests.length, 2, "restart does not overlap admitted old-generation work");
    transport.resolveNext({ data: { locations: [{ handle: "stale-restart", coordinates: [3, 4] }] } });
    await stoppingForRestart;
    await turn();
    assert.equal(transport.requests.length, 3, "the current generation begins after stale work drains");
    assert.deepEqual(svc.getFriends(), [], "stale restart work cannot overwrite the cache");
    assert.deepEqual(calls, [], "stale restart work cannot report success");

    transport.resolveNext({ data: { locations: [{ handle: "current", coordinates: [5, 6] }] } });
    await turn();
    assert.deepEqual(svc.getFriends(), [{ handle: "current", coordinates: [5, 6] }]);
    assert.deepEqual(calls, [{ level: "debug", args: ["refreshed 1 FindMy friend(s) via compatibility transport"] }]);
    await svc.stop();
    const stoppedCache = svc.getFriends();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(transport.requests.length, 3, "the final stop prevents timer re-arm");
    assert.deepEqual(svc.getFriends(), stoppedCache, "the cache stays unchanged after stop resolves");
    assert.equal(calls.length, 1, "no success log is emitted after the final stop");
});

test("FindMy stop bounds a hostile refresh and suppresses its stale rejection", { timeout: 500 }, async () => {
    const privateCanary = "PRIVATE_FINDMY_LATE_REJECTION_81be";
    const { logger, calls } = recordingLogger();
    const transport = new DeferredTransport();
    const svc = new FindMyService(transport, logger, false, 60_000, 5);

    svc.start();
    const firstStop = svc.stop();
    const concurrentStop = svc.stop();
    assert.equal(concurrentStop, firstStop, "concurrent stops share one bounded drain");
    await assert.rejects(
        firstStop,
        error => error instanceof Error && error.message === "Find My background refresh shutdown did not complete"
    );
    assert.deepEqual(calls, [
        {
            level: "warn",
            args: ["FindMy background refresh drain timed out; result=detached"]
        }
    ]);

    await svc.stop();
    assert.equal(calls.length, 1, "a repeated stop neither waits nor logs the detached task again");
    const lateError = Object.assign(new Error(`${privateCanary} /Users/private/findmy.db`), { code: "EIO" });
    transport.rejectNext(lateError);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1, "a stale rejection after stop is silent");
    assert.equal(JSON.stringify(calls).includes(privateCanary), false);
    assert.deepEqual(svc.getFriends(), []);
    assert.equal(transport.requests.length, 1, "detached stale work cannot re-arm the timer");
});

test("FindMy background refresh logs safe metadata without private helper error prose", async () => {
    const privateCanary = "PRIVATE_FINDMY_MESSAGE_53d1";
    const privatePath = "/Users/private-person/Library/findmy.db";
    const privateUrl = "https://user:password@example.invalid/friends?token=secret";
    const { logger, calls } = recordingLogger();

    class RejectingTransport extends FakeTransport {
        override async send(req: TransportRequest): Promise<TransportResponse> {
            this.requests.push(req);
            const error = new Error(`${privateCanary} ${privatePath} ${privateUrl}`) as Error & { code: string };
            error.code = "EACCES";
            throw error;
        }
    }

    const transport = new RejectingTransport();
    const svc = new FindMyService(transport, logger, false, 60_000);
    svc.start();
    await new Promise<void>(resolve => setImmediate(resolve));
    await svc.stop();

    assert.equal(transport.requests.length, 1, "the canary must traverse the helper failure path");
    assert.deepEqual(calls, [
        {
            level: "debug",
            args: ["FindMy friends refresh failed; code=EACCES"]
        }
    ]);
    const rendered = JSON.stringify(calls);
    for (const canary of [privateCanary, privatePath, privateUrl, "password", "token=secret"]) {
        assert.ok(!rendered.includes(canary), `logger must omit private canary: ${canary}`);
    }
});

test("FindMy devices reader parses the plaintext cache file and degrades to [] on absence", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([
            { name: "iPhone", deviceModel: "iPhone15,2", batteryLevel: 0.8, location: { latitude: 1, longitude: 2 } }
        ])
    );
    try {
        // `false` = plaintext path (the host may be macOS 14.4+, where the default gate would decrypt).
        const devices = await new FindMyDevicesReader(file, false).read();
        assert.equal(devices.length, 1);
        assert.equal(devices[0]!.name, "iPhone");
        assert.deepEqual(devices[0]!.coordinates, [1, 2]);
    } finally {
        fs.rmSync(file, { force: true });
    }
    assert.deepEqual(await new FindMyDevicesReader("/definitely/missing.json", false).read(), []);
});

test("FindMy items reader parses Items.data (AirTags) incl. address passthrough", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-items-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([{ name: "Keys", location: { latitude: 3, longitude: 4 }, address: { label: "Home" } }])
    );
    try {
        const items = await new FindMyItemsReader(file, false).read();
        assert.equal(items.length, 1);
        assert.equal(items[0]!.name, "Keys");
        assert.deepEqual(items[0]!.coordinates, [3, 4]);
        assert.deepEqual(items[0]!.address, { label: "Home" });
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy reader surfaces richer fields (battery status, fix timestamp/accuracy, staleness)", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-rich-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([
            {
                name: "iPhone",
                deviceModel: "iPhone15,2",
                batteryLevel: 0.8,
                batteryStatus: "high",
                id: "abc-123",
                location: {
                    latitude: 1,
                    longitude: 2,
                    timeStamp: 1_700_000_000_000,
                    horizontalAccuracy: 12,
                    isInaccurate: false,
                    isOld: true
                }
            }
        ])
    );
    try {
        const [d] = await new FindMyDevicesReader(file, false).read();
        assert.equal(d!.batteryStatus, "high");
        assert.equal(d!.id, "abc-123");
        assert.equal(d!.locationTimestamp, 1_700_000_000_000);
        assert.equal(d!.horizontalAccuracy, 12);
        assert.equal(d!.isInaccurate, false);
        assert.equal(d!.isOld, true);
        // Older caches lacking these fields → nulls, never undefined (additive wire shape).
        const bare = path.join(os.tmpdir(), `bbd-findmy-bare-${process.pid}-${Date.now()}.json`);
        fs.writeFileSync(bare, JSON.stringify([{ name: "iPad", location: { latitude: 1, longitude: 2 } }]));
        const [b] = await new FindMyDevicesReader(bare, false).read();
        assert.equal(b!.batteryStatus, null);
        assert.equal(b!.locationTimestamp, null);
        assert.equal(b!.isOld, null);
        fs.rmSync(bare, { force: true });
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy item-groups reader returns raw group objects (name/role/emoji), degrades to []", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-groups-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([{ name: "Keys", role: { emoji: "🔑", name: "Keys" }, items: ["airtag-1"] }])
    );
    try {
        const groups = await new FindMyItemGroupsReader(file, false).read();
        assert.equal(groups.length, 1);
        assert.equal(groups[0]!.name, "Keys");
        assert.deepEqual(groups[0]!.role, { emoji: "🔑", name: "Keys" });
    } finally {
        fs.rmSync(file, { force: true });
    }
    assert.deepEqual(await new FindMyItemGroupsReader("/definitely/missing.data", false).read(), []);
});

test("Find My cached GETs remain available while unwired manual refreshes return a declared 503", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-unwired-"));
    const devicesPath = path.join(directory, "Devices.data");
    const itemsPath = path.join(directory, "Items.data");
    fs.writeFileSync(devicesPath, JSON.stringify([{ name: "Cached iPhone", location: { latitude: 1, longitude: 2 } }]));
    fs.writeFileSync(itemsPath, JSON.stringify([{ name: "Cached Keys", location: { latitude: 3, longitude: 4 } }]));
    const devices = new CountingDevicesReader(devicesPath, false);
    const items = new CountingItemsReader(itemsPath, false);
    const operations = buildFindMyOperations({
        findmy: new FindMyService(new FakeTransport(), silent, false),
        devices,
        items,
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false)
    });
    const by = (name: string) => operations.find(operation => operation.name === name)!;

    try {
        assert.equal(
            (
                (await executeOperation(by("get-findmy-devices"), { input: {}, credential: "pw" }, ctx, auth)).data as {
                    devices: unknown[];
                }
            ).devices.length,
            1
        );
        assert.equal(
            (
                (await executeOperation(by("get-findmy-items"), { input: {}, credential: "pw" }, ctx, auth)).data as {
                    items: unknown[];
                }
            ).items.length,
            1
        );
        assert.equal(devices.calls, 1);
        assert.equal(items.calls, 1);

        for (const name of ["refresh-findmy-devices", "refresh-findmy-items"] as const) {
            const operation = by(name);
            assert.deepEqual(operation.errors, [FINDMY_REFRESH_UNAVAILABLE_CONTRACT]);
            const response = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
            assert.deepEqual(
                response,
                FINDMY_REFRESH_UNAVAILABLE_RESPONSE,
                `${name} must not report cached data as fresh`
            );
        }
        assert.equal(devices.calls, 1, "a failed refresh does not re-read and relabel cached devices as fresh");
        assert.equal(items.calls, 1, "a failed refresh does not re-read and relabel cached items as fresh");
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("Find My manual refresh hides private launch failures behind the fixed retryable 503", async () => {
    const privateCanary = "PRIVATE_FINDMY_REFRESH_TOKEN_9c72";
    const privatePath = "/Users/private-person/Applications/FindMy.app";
    const { logger, calls: logCalls } = recordingLogger();
    let openCalls = 0;
    const launcher = new FindMyLauncher(logger, {
        run: async cmd => {
            assert.equal(cmd, "/usr/bin/open", "a failed open must not continue to the hide command");
            openCalls += 1;
            const error = new Error(`${privateCanary} ${privatePath}`) as Error & { code: string };
            error.code = "EACCES";
            throw error;
        },
        settleMs: 0
    });
    const devices = new CountingDevicesReader("/nonexistent/Devices.data", false);
    const items = new CountingItemsReader("/nonexistent/Items.data", false);
    const operations = buildFindMyOperations({
        findmy: new FindMyService(new FakeTransport(), silent, false),
        devices,
        items,
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false),
        launcher
    });

    for (const name of ["refresh-findmy-devices", "refresh-findmy-items"] as const) {
        const operation = operations.find(candidate => candidate.name === name)!;
        const response = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
        assert.deepEqual(response, FINDMY_REFRESH_UNAVAILABLE_RESPONSE);
        const rendered = JSON.stringify({ response, logCalls });
        assert.equal(rendered.includes(privateCanary), false);
        assert.equal(rendered.includes(privatePath), false);
    }
    assert.equal(openCalls, 2);
    assert.equal(devices.calls, 0, "failed launch cannot return the cached device list as fresh");
    assert.equal(items.calls, 0, "failed launch cannot return the cached item list as fresh");
    assert.deepEqual(logCalls, [
        { level: "warn", args: ["Find My launch failed; code=EACCES"] },
        { level: "warn", args: ["Find My launch failed; code=EACCES"] }
    ]);
});

test("confirmed Find My launches refresh devices and items even when hiding the window fails", async () => {
    const t = new FakeTransport();
    const svc = new FindMyService(t, silent, false);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-refresh-"));
    const devicesPath = path.join(directory, "Devices.data");
    const itemsPath = path.join(directory, "Items.data");
    fs.writeFileSync(devicesPath, JSON.stringify([{ name: "iPhone", location: { latitude: 9, longitude: 9 } }]));
    fs.writeFileSync(itemsPath, JSON.stringify([{ name: "Keys", location: { latitude: 8, longitude: 8 } }]));
    const privateHideCanary = "PRIVATE_FINDMY_HIDE_FAILURE_2e5b";
    const { logger, calls: logCalls } = recordingLogger();
    const runnerCalls: string[] = [];
    // Fake runner records the shell commands; settleMs:0 so the test doesn't wait.
    const launcher = new FindMyLauncher(logger, {
        run: async cmd => {
            runnerCalls.push(cmd);
            if (cmd === "/usr/bin/osascript") throw new Error(privateHideCanary);
        },
        settleMs: 0
    });
    try {
        const fm = buildFindMyOperations({
            findmy: svc,
            devices: new FindMyDevicesReader(devicesPath, false),
            items: new FindMyItemsReader(itemsPath, false),
            itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false),
            launcher
        });
        const deviceResponse = await executeOperation(
            fm.find(operation => operation.name === "refresh-findmy-devices")!,
            { input: {}, credential: "pw" },
            ctx,
            auth
        );
        const itemResponse = await executeOperation(
            fm.find(operation => operation.name === "refresh-findmy-items")!,
            { input: {}, credential: "pw" },
            ctx,
            auth
        );
        assert.equal(deviceResponse.status, 200);
        assert.equal(
            (deviceResponse.data as { devices: unknown[] }).devices.length,
            1,
            "re-read devices after refresh"
        );
        assert.equal(itemResponse.status, 200);
        assert.equal((itemResponse.data as { items: unknown[] }).items.length, 1, "re-read items after refresh");
        assert.deepEqual(runnerCalls, ["/usr/bin/open", "/usr/bin/osascript", "/usr/bin/open", "/usr/bin/osascript"]);
        assert.deepEqual(logCalls, [], "a cosmetic hide failure remains best-effort and private");
        assert.equal(JSON.stringify({ deviceResponse, itemResponse, logCalls }).includes(privateHideCanary), false);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("FindMyLauncher.launchAndHide swallows a launch failure (never throws)", async () => {
    const privateCanary = "PRIVATE_FINDMY_LAUNCH_512a";
    const privatePath = "/Users/private-person/Applications/FindMy.app";
    const { logger, calls } = recordingLogger();
    const launcher = new FindMyLauncher(logger, {
        run: async cmd => {
            if (cmd === "/usr/bin/open") {
                const error = new Error(`${privateCanary} ${privatePath}`) as Error & { code: string };
                error.code = "EACCES";
                throw error;
            }
        },
        settleMs: 0
    });
    await launcher.launchAndHide(); // must resolve, not reject
    assert.deepEqual(calls, [{ level: "warn", args: ["Find My launch failed; code=EACCES"] }]);
    assert.ok(!JSON.stringify(calls).includes(privateCanary));
    assert.ok(!JSON.stringify(calls).includes(privatePath));
});
