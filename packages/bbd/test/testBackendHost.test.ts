import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createECDH, createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { test } from "node:test";
import Database from "better-sqlite3";
import { io, type Socket } from "socket.io-client";

import {
    ADMIN_CAPABILITY_DEFINITIONS,
    AdminDashboardEvents,
    AdminDashboardOperations,
    CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    CREATE_WEBHOOK_INPUT_FIXTURE,
    DEFAULT_DEVICE_CREDENTIAL_SCOPES,
    DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE,
    DELETE_WEBHOOK_SUCCESS_FIXTURE,
    LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
    SCHEDULED_MESSAGE_FIXTURE,
    UPDATED_SCHEDULED_MESSAGE_FIXTURE,
    UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
    UPDATE_WEBHOOK_INPUT_FIXTURE,
    type Contact,
    type DeviceCredentialSummary,
    type IssueDeviceCredentialResult,
    type MessageBackupStatusResult,
    type RunMessageBackupNowResult
} from "@bluebubbles/admin-contract";
import {
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_KEY_ROTATION_OVERLAP_MS
} from "@bluebubbles/protocol";
import { buildDeviceCredentialOperations } from "../src/api/operations/deviceCredentialOperations";
import { BackendStartupError } from "../src/bootstrap/startupFailure";
import { createConsoleLogger } from "../src/core/logger";
import type { FcmResponse } from "../src/notifications/FcmProvider";
import { SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE } from "../src/scheduled/ScheduledMessage";

import { DARWIN_SOCKADDR_UN_PATH_BYTES, TestBackendHost, testBackendHostRoots } from "./support/TestBackendHost";

const contact = (id: string, displayName: string, email: string): Contact => ({
    id,
    displayName,
    firstName: displayName,
    lastName: null,
    phoneNumbers: [],
    emails: [email],
    hasAvatar: false,
    avatarEtag: null
});

type OperationDescriptor = { name: string; method: string; path: string };
async function callHttp(host: TestBackendHost, operation: OperationDescriptor, input?: unknown): Promise<unknown> {
    const init: RequestInit = { method: operation.method };
    if (input !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(input);
    }
    const response = await host.fetch(operation.path, init);
    assert.equal(response.status, 200, `${operation.name} HTTP status`);
    return await response.json();
}

function availableLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                server.close();
                reject(new Error("could not reserve a loopback TCP port"));
                return;
            }
            server.close(error => (error ? reject(error) : resolve(address.port)));
        });
    });
}

async function connectSocketWithAuth(
    host: TestBackendHost,
    auth: { password?: string; token?: string },
    extraHeaders: Record<string, string> = {}
): Promise<Socket> {
    const socket = io(host.baseUrl, {
        auth,
        extraHeaders,
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"]
    });
    await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            socket.off("connect", onConnect);
            socket.off("connect_error", onError);
        };
        const onConnect = (): void => {
            cleanup();
            resolve();
        };
        const onError = (error: Error): void => {
            cleanup();
            socket.disconnect();
            reject(error);
        };
        const timeout = setTimeout(() => onError(new Error("real test socket connection timed out")), 5_000);
        socket.once("connect", onConnect);
        socket.once("connect_error", onError);
        socket.connect();
    });
    return socket;
}

async function connectSocket(host: TestBackendHost): Promise<Socket> {
    return await connectSocketWithAuth(host, { password: host.password });
}

/** Connect the way the dashboard does: no auth object, and the session header Electron injects. */
async function connectDashboardSocket(host: TestBackendHost): Promise<Socket> {
    assert.ok(host.uiSessionToken, "the host was created with a dashboard session");
    return await connectSocketWithAuth(host, {}, { "x-bbd-ui-session": host.uiSessionToken });
}

async function callSocket(socket: Socket, operation: OperationDescriptor, input: unknown = {}): Promise<unknown> {
    return await new Promise((resolve, reject) => {
        const timeout = setTimeout(
            () => reject(new Error(`${operation.name} socket acknowledgement timed out`)),
            5_000
        );
        socket.emit(operation.name, input, (response: unknown) => {
            clearTimeout(timeout);
            resolve(response);
        });
    });
}

function nextSocketEvent(socket: Socket, event: string): Promise<unknown> {
    const promise = new Promise<unknown>((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            socket.off(event, onEvent);
            socket.off("disconnect", onDisconnect);
        };
        const onEvent = (data: unknown): void => {
            cleanup();
            resolve(data);
        };
        const onDisconnect = (): void => {
            cleanup();
            reject(new Error(`${event} socket disconnected before event`));
        };
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`${event} event timed out`));
        }, 5_000);
        socket.once(event, onEvent);
        socket.once("disconnect", onDisconnect);
    });
    // Preserve rejection for the awaiting assertion while preventing a failure earlier in the test
    // from leaving this already-created waiter as an unhandled rejection during `finally` cleanup.
    void promise.catch(() => undefined);
    return promise;
}

async function waitForTestPromise<T>(promise: Promise<T>, message: string): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 5_000);
    });
    try {
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
    }
}

interface MessageBackupStatusEnvelope {
    status: number;
    message: string;
    data: MessageBackupStatusResult;
}

async function waitForSuccessfulMessageBackup(host: TestBackendHost): Promise<MessageBackupStatusEnvelope> {
    const deadline = Date.now() + 10_000;
    let latest: MessageBackupStatusEnvelope | undefined;
    while (Date.now() < deadline) {
        const response = await host.fetch(
            AdminDashboardOperations.getMessageBackupStatus.path,
            { method: AdminDashboardOperations.getMessageBackupStatus.method },
            "local-admin"
        );
        assert.equal(response.status, 200);
        latest = (await response.json()) as MessageBackupStatusEnvelope;
        const run = latest.data.runs[0];
        if (run?.status === "success") return latest;
        if (run?.status === "failed") {
            assert.fail(`real-composition Message Backup failed: ${JSON.stringify(latest)}`);
        }
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`real-composition Message Backup did not finish: ${JSON.stringify(latest)}`);
}

interface PrivateApiHostPaths {
    homeDir: string;
    messagesContainer: string;
    facetimeContainer: string;
    messagesSocket: string;
    facetimeSocket: string;
    messagesHandshake: string;
    facetimeHandshake: string;
}

function privateApiPathsForHome(homeDir: string): PrivateApiHostPaths {
    const messagesContainer = path.join(homeDir, "Library", "Containers", "com.apple.MobileSMS", "Data");
    const facetimeContainer = path.join(homeDir, "Library", "Containers", "com.apple.FaceTime", "Data");
    const helperDir = (container: string): string =>
        path.join(container, "Library", "Application Support", "bluebubbles-helper");
    return {
        homeDir,
        messagesContainer,
        facetimeContainer,
        messagesSocket: path.join(messagesContainer, "bb-pa.sock"),
        facetimeSocket: path.join(facetimeContainer, "bb-pa-ft.sock"),
        messagesHandshake: path.join(helperDir(messagesContainer), "handshake.json"),
        facetimeHandshake: path.join(helperDir(facetimeContainer), "handshake-ft.json")
    };
}

function isPathWithin(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return (
        relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

function assertPrivateApiPathsRetired(paths: PrivateApiHostPaths): void {
    assert.ok(Buffer.byteLength(paths.messagesSocket) < DARWIN_SOCKADDR_UN_PATH_BYTES);
    assert.ok(Buffer.byteLength(paths.facetimeSocket) < DARWIN_SOCKADDR_UN_PATH_BYTES);
    assert.equal(fs.statSync(paths.messagesContainer).isDirectory(), true);
    assert.equal(fs.statSync(paths.facetimeContainer).isDirectory(), true);
    assert.equal(fs.existsSync(paths.messagesSocket), false);
    assert.equal(fs.existsSync(paths.facetimeSocket), false);
    assert.equal(fs.existsSync(paths.messagesHandshake), false);
    assert.equal(fs.existsSync(paths.facetimeHandshake), false);
}

test("a real test host rolls back partial startup and recovers on the same port", { concurrency: false }, async t => {
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen({ host: "127.0.0.1", port: 0 }, () => {
            blocker.off("error", reject);
            resolve();
        });
    });
    t.after(async () => {
        if (!blocker.listening) return;
        await new Promise<void>((resolve, reject) => {
            blocker.close(error => (error ? reject(error) : resolve()));
        });
    });
    const address = blocker.address();
    assert.ok(address && typeof address === "object");
    const blockedPort = address.port;
    const foreignRoot = fs.mkdtempSync(path.join("/tmp", "bbd-th-0-"));
    t.after(() => fs.rmSync(foreignRoot, { recursive: true, force: true }));
    const rootsBefore = testBackendHostRoots();
    assert.equal(rootsBefore.includes(foreignRoot), false, "the inventory ignores another process's root");
    const baselineSigtermListeners = process.listenerCount("SIGTERM");
    const baselineSigintListeners = process.listenerCount("SIGINT");
    let recovered: TestBackendHost | null = null;
    let recoveredRoot: string | undefined;

    try {
        await assert.rejects(
            () => TestBackendHost.create({ port: blockedPort }),
            (error: unknown) =>
                error instanceof BackendStartupError &&
                error.part === "services" &&
                (error.cause as NodeJS.ErrnoException).code === "EADDRINUSE"
        );
        assert.deepEqual(testBackendHostRoots(), rootsBefore, "failed create removes its exact owned root");
        assert.equal(fs.existsSync(foreignRoot), true, "failed create leaves another process's root untouched");
        assert.equal(process.listenerCount("SIGTERM"), baselineSigtermListeners);
        assert.equal(process.listenerCount("SIGINT"), baselineSigintListeners);
    } finally {
        await new Promise<void>((resolve, reject) => {
            blocker.close(error => (error ? reject(error) : resolve()));
        });
    }

    try {
        recovered = await TestBackendHost.create({ port: blockedPort });
        recoveredRoot = recovered.userDataPath;
        assert.equal(recovered.port, blockedPort);
        const health = await recovered.fetch("/api/v1/health", {}, "none");
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true });
    } finally {
        await recovered?.close();
    }

    if (recoveredRoot) assert.equal(fs.existsSync(recoveredRoot), false);
    assert.deepEqual(testBackendHostRoots(), rootsBefore, "recovered close removes its exact owned root");
    assert.equal(fs.existsSync(foreignRoot), true, "recovered close leaves another process's root untouched");
    assert.equal(process.listenerCount("SIGTERM"), baselineSigtermListeners);
    assert.equal(process.listenerCount("SIGINT"), baselineSigintListeners);
});

test("real test hosts use independent ports, adapters, credentials, state, and cleanup", async () => {
    const baselineSigtermListeners = process.listenerCount("SIGTERM");
    const baselineSigintListeners = process.listenerCount("SIGINT");
    let alpha: TestBackendHost | null = null;
    let beta: TestBackendHost | null = null;
    let alphaSocket: Socket | null = null;

    try {
        alpha = await TestBackendHost.create({
            contacts: [contact("alpha-contact", "Alpha", "alpha@example.test")],
            contactPermission: "authorized"
        });
        beta = await TestBackendHost.create({
            contacts: [contact("beta-contact", "Beta", "beta@example.test")],
            contactPermission: "denied"
        });

        assert.notEqual(alpha.port, beta.port);
        assert.notEqual(alpha.userDataPath, beta.userDataPath);
        assert.notEqual(alpha.privateApiHomeDir, beta.privateApiHomeDir);

        const alphaPrivateApiPaths = privateApiPathsForHome(alpha.privateApiHomeDir);
        const betaPrivateApiPaths = privateApiPathsForHome(beta.privateApiHomeDir);
        const realHomePrivateApiPaths = privateApiPathsForHome(os.homedir());
        assertPrivateApiPathsRetired(alphaPrivateApiPaths);
        assertPrivateApiPathsRetired(betaPrivateApiPaths);
        assert.equal(isPathWithin(os.homedir(), alpha.privateApiHomeDir), false);
        assert.equal(isPathWithin(os.homedir(), beta.privateApiHomeDir), false);
        for (const key of Object.keys(alphaPrivateApiPaths) as Array<keyof PrivateApiHostPaths>) {
            assert.notEqual(alphaPrivateApiPaths[key], betaPrivateApiPaths[key]);
            assert.notEqual(alphaPrivateApiPaths[key], realHomePrivateApiPaths[key]);
            assert.equal(isPathWithin(alpha.userDataPath, alphaPrivateApiPaths[key]), true);
            assert.equal(isPathWithin(beta.userDataPath, betaPrivateApiPaths[key]), true);
        }

        const [alphaContactsResponse, betaContactsResponse] = await Promise.all([
            alpha.fetch(AdminDashboardOperations.listContacts.path),
            beta.fetch(AdminDashboardOperations.listContacts.path)
        ]);
        assert.equal(alphaContactsResponse.status, 200);
        assert.equal(betaContactsResponse.status, 200);
        const alphaContacts = (await alphaContactsResponse.json()) as { data: { contacts: Contact[] } };
        const betaContacts = (await betaContactsResponse.json()) as { data: { contacts: Contact[] } };
        assert.deepEqual(
            alphaContacts.data.contacts.map(item => item.id),
            ["alpha-contact"]
        );
        assert.deepEqual(
            betaContacts.data.contacts.map(item => item.id),
            ["beta-contact"]
        );

        alphaSocket = await connectSocket(alpha);
        assert.deepEqual(
            await callSocket(alphaSocket, AdminDashboardOperations.listContacts),
            alphaContacts,
            "the real Contacts list is identical over HTTP and Socket.IO"
        );
        const alphaContactQuery = await callHttp(alpha, AdminDashboardOperations.queryContacts, {
            addresses: ["alpha@example.test"]
        });
        assert.deepEqual(alphaContactQuery, alphaContacts, "the alpha-address query returns the exact alpha contact");
        assert.deepEqual(
            await callSocket(alphaSocket, AdminDashboardOperations.queryContacts, {
                addresses: ["alpha@example.test"]
            }),
            alphaContactQuery,
            "the real Contacts query is identical over HTTP and Socket.IO"
        );

        const crossCredential = await beta.fetch(
            AdminDashboardOperations.listContacts.path,
            { headers: { authorization: `Bearer ${alpha.password}` } },
            "none"
        );
        assert.equal(crossCredential.status, 401, "one host's password must not authenticate to another host");

        const register = await alpha.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Alpha phone", provider: "fcm", token: "alpha-test-token" })
        });
        assert.equal(register.status, 200);

        const [alphaDevicesResponse, betaDevicesResponse] = await Promise.all([
            alpha.fetch(AdminDashboardOperations.listDevices.path),
            beta.fetch(AdminDashboardOperations.listDevices.path)
        ]);
        assert.equal(alphaDevicesResponse.status, 200);
        assert.equal(betaDevicesResponse.status, 200);
        const alphaDevices = (await alphaDevicesResponse.json()) as { data: { devices: unknown[] } };
        const betaDevices = (await betaDevicesResponse.json()) as { data: { devices: unknown[] } };
        assert.equal(alphaDevices.data.devices.length, 1);
        assert.equal(betaDevices.data.devices.length, 0, "durable state must not cross host roots");
        const [alphaDevice] = alphaDevices.data.devices as Array<Record<string, unknown>>;
        assert.ok(alphaDevice, "the registered device has a summary");
        assert.equal(Object.hasOwn(alphaDevice, "token"), false, "device summaries exclude delivery credentials");
        assert.deepEqual(
            await callSocket(alphaSocket, AdminDashboardOperations.listDevices),
            alphaDevices,
            "the real Devices list is identical over HTTP and Socket.IO"
        );

        const [alphaPermissionResponse, betaPermissionResponse] = await Promise.all([
            alpha.fetch(AdminDashboardOperations.contactPermissionStatus.path),
            beta.fetch(AdminDashboardOperations.contactPermissionStatus.path)
        ]);
        assert.equal(alphaPermissionResponse.status, 200);
        assert.equal(betaPermissionResponse.status, 200);
        const alphaPermission = await alphaPermissionResponse.json();
        const betaPermission = await betaPermissionResponse.json();
        assert.deepEqual(alphaPermission, {
            status: 200,
            message: "Success",
            data: { status: "authorized" }
        });
        assert.deepEqual(betaPermission, {
            status: 200,
            message: "Success",
            data: { status: "denied" }
        });
        assert.deepEqual(
            await callSocket(alphaSocket, AdminDashboardOperations.contactPermissionStatus),
            alphaPermission,
            "the real Contacts permission status is identical over HTTP and Socket.IO"
        );

        const adminOnlyDenied = {
            status: 403,
            message: "Forbidden",
            error: {
                type: "admin_only",
                message: "admin operation requires local access"
            }
        };
        const passwordPermissionRequest = await alpha.fetch(AdminDashboardOperations.requestContactPermission.path, {
            method: AdminDashboardOperations.requestContactPermission.method,
            headers: { "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(passwordPermissionRequest.status, 403);
        assert.deepEqual(await passwordPermissionRequest.json(), adminOnlyDenied);
        assert.equal(alpha.permissions.contactRequests, 0, "password HTTP cannot open the native permission seam");
        assert.deepEqual(
            await callSocket(alphaSocket, AdminDashboardOperations.requestContactPermission),
            adminOnlyDenied,
            "password Socket.IO receives the same exact admin-only denial"
        );
        assert.equal(alpha.permissions.contactRequests, 0, "Socket.IO cannot open the native permission seam");

        const permissionRequest = await alpha.fetch(
            AdminDashboardOperations.requestContactPermission.path,
            {
                method: AdminDashboardOperations.requestContactPermission.method,
                headers: { "content-type": "application/json" },
                body: "{}"
            },
            "local-admin"
        );
        assert.equal(permissionRequest.status, 200);
        assert.deepEqual(await permissionRequest.json(), alphaPermission);
        assert.equal(alpha.permissions.contactRequests, 1, "the real route reaches the injected permission seam");

        const alphaOldRoot = alpha.userDataPath;
        const alphaOldPrivateApiHome = alpha.privateApiHomeDir;
        const resetAlpha = alpha.reset();
        assert.throws(
            () => alpha!.triggerScheduledMessageTick(),
            /test backend host scheduler is not running/,
            "reset revokes the previous Scheduler generation before awaiting shutdown"
        );
        await resetAlpha;
        const firstResetTick = alpha.triggerScheduledMessageTick();
        const secondResetTick = alpha.triggerScheduledMessageTick();
        assert.notEqual(firstResetTick, secondResetTick, "manual triggers are not coalesced");
        assert.deepEqual(await Promise.all([firstResetTick, secondResetTick]), [0, 0]);
        assert.equal(fs.existsSync(alphaOldRoot), false, "reset removes the previous helper-owned root");
        assert.equal(fs.existsSync(alphaOldPrivateApiHome), false, "reset removes the old private-API root");
        assert.notEqual(alpha.userDataPath, alphaOldRoot);
        assertPrivateApiPathsRetired(privateApiPathsForHome(alpha.privateApiHomeDir));
        assertPrivateApiPathsRetired(betaPrivateApiPaths);

        const resetDevicesResponse = await alpha.fetch(AdminDashboardOperations.listDevices.path);
        const resetDevices = (await resetDevicesResponse.json()) as { data: { devices: unknown[] } };
        assert.equal(resetDevices.data.devices.length, 0, "reset starts with a fresh application database");

        const betaAfterReset = await beta.fetch(AdminDashboardOperations.listContacts.path);
        assert.equal(betaAfterReset.status, 200, "resetting one host must not interrupt a concurrent host");
    } finally {
        alphaSocket?.disconnect();
        const alphaRoot = alpha?.userDataPath;
        const betaRoot = beta?.userDataPath;
        const closingAlpha = alpha;
        const closingBeta = beta;
        const closeAlpha = closingAlpha?.close();
        const closeBeta = closingBeta?.close();
        try {
            if (closingAlpha) {
                assert.throws(() => closingAlpha.triggerScheduledMessageTick(), /test backend host is closed/);
            }
            if (closingBeta) {
                assert.throws(() => closingBeta.triggerScheduledMessageTick(), /test backend host is closed/);
            }
        } finally {
            await Promise.all([closeAlpha, closeBeta]);
        }
        if (alphaRoot) assert.equal(fs.existsSync(alphaRoot), false);
        if (betaRoot) assert.equal(fs.existsSync(betaRoot), false);
    }

    assert.equal(process.listenerCount("SIGTERM"), baselineSigtermListeners);
    assert.equal(process.listenerCount("SIGINT"), baselineSigintListeners);
});

test("real test hosts fail closed outbound by default and preserve an explicit preview adapter", async () => {
    const defaultHost = await TestBackendHost.create();
    try {
        assert.deepEqual(await callHttp(defaultHost, AdminDashboardOperations.getPublicIp), {
            status: 200,
            message: "Success",
            data: { ip: null }
        });
        const rejected = await defaultHost.fetch("/api/v1/url-preview", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: "https://must-not-resolve.example.test" })
        });
        assert.equal(rejected.status, 500);
        assert.equal(((await rejected.json()) as { error?: { type?: string } }).error?.type, "internal_error");
    } finally {
        await defaultHost.close();
    }

    const previewCalls: string[] = [];
    const injectedHost = await TestBackendHost.create({
        urlPreviewProxy: {
            service: { name: "injected-preview", start: () => undefined, stop: () => undefined },
            preview: async url => {
                previewCalls.push(url);
                return {
                    url,
                    title: "Injected preview",
                    description: null,
                    siteName: null,
                    imageDataUrl: null
                };
            }
        }
    });
    try {
        const requestPreview = async (): Promise<void> => {
            const response = await injectedHost.fetch("/api/v1/url-preview", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ url: "https://fixture.example.test/article" })
            });
            assert.equal(response.status, 200);
        };
        await requestPreview();
        await injectedHost.reset();
        await requestPreview();
        assert.deepEqual(previewCalls, [
            "https://fixture.example.test/article",
            "https://fixture.example.test/article"
        ]);
    } finally {
        await injectedHost.close();
    }
});

test("a real test host shares one deterministic scheduled-message clock and manual tick", async () => {
    let scheduledMessageNow = 4_000_000_000_000;
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;

    try {
        host = await TestBackendHost.create({
            scheduledMessageNow: () => scheduledMessageNow,
            schedulerIntervalMs: 2_147_483_647
        });

        const boundaryResponse = await host.fetch(AdminDashboardOperations.createScheduledMessage.path, {
            method: AdminDashboardOperations.createScheduledMessage.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                chatGuid: "iMessage;-;+15550000001",
                text: "boundary",
                scheduledFor: scheduledMessageNow,
                method: "apple-script"
            })
        });
        assert.equal(boundaryResponse.status, 400, "API validation uses the injected exact-now boundary");
        const boundaryEnvelope = (await boundaryResponse.json()) as {
            error?: { type?: string; message?: string };
        };
        assert.equal(boundaryEnvelope.error?.type, "invalid_scheduled_message");
        assert.equal(boundaryEnvelope.error?.message, "scheduledFor must be strictly in the future");

        socket = await connectSocket(host);
        const createUpdate = nextSocketEvent(socket, AdminDashboardEvents.scheduledMessageUpdate.name);
        const dueAt = scheduledMessageNow + 1;
        const createResponse = await host.fetch(AdminDashboardOperations.createScheduledMessage.path, {
            method: AdminDashboardOperations.createScheduledMessage.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                chatGuid: "iMessage;-;+15550000002",
                text: "dispatch at the exact boundary",
                scheduledFor: dueAt,
                method: "apple-script"
            })
        });
        assert.equal(createResponse.status, 200);
        const createEnvelope = (await createResponse.json()) as {
            data: { id: string; scheduledFor: number; status: string; method?: string };
        };
        assert.equal(createEnvelope.data.scheduledFor, dueAt);
        assert.equal(createEnvelope.data.status, "pending");
        assert.equal(createEnvelope.data.method, "apple-script");
        assert.equal(await createUpdate, null, "the durable create emits its established null event");

        const configDbPath = path.join(host.userDataPath, "config.db");
        const legacyWriter = new Database(configDbPath);
        try {
            legacyWriter
                .prepare("UPDATE scheduled_messages SET method = 'private-api' WHERE id = ?")
                .run(createEnvelope.data.id);
        } finally {
            legacyWriter.close();
        }
        const readAuditTimes = (): { createdAt: number; sentAt: number | null } => {
            const sqlite = new Database(configDbPath, { readonly: true, fileMustExist: true });
            try {
                const row = sqlite
                    .prepare("SELECT created_at AS createdAt, sent_at AS sentAt FROM scheduled_messages WHERE id = ?")
                    .get(createEnvelope.data.id) as { createdAt: number; sentAt: number | null } | undefined;
                assert.ok(row, "the created scheduled row exists in the isolated application database");
                return row;
            } finally {
                sqlite.close();
            }
        };
        assert.deepEqual(
            readAuditTimes(),
            {
                createdAt: scheduledMessageNow,
                sentAt: null
            },
            "the real Drizzle store uses the same injected clock while createdAt stays persistence-only"
        );

        // Exercise the exact composed Scheduler repeatedly while its shared clock remains one
        // millisecond early. No wall-clock sleep or replacement timer controls this assertion.
        for (let attempt = 0; attempt < 3; attempt++) {
            assert.equal(await host.triggerScheduledMessageTick(), 0);
        }
        const beforeDue = (await callHttp(host, AdminDashboardOperations.listScheduledMessages)) as {
            data: { scheduledMessages: Array<{ id: string; status: string; method?: string }> };
        };
        assert.equal(beforeDue.data.scheduledMessages.length, 1);
        assert.equal(beforeDue.data.scheduledMessages[0]!.id, createEnvelope.data.id);
        assert.equal(beforeDue.data.scheduledMessages[0]!.status, "pending");
        assert.equal(
            beforeDue.data.scheduledMessages[0]!.method,
            "private-api",
            "the durable row cannot enter AppleScript fallback"
        );

        const dispatchUpdate = nextSocketEvent(socket, AdminDashboardEvents.scheduledMessageUpdate.name);
        scheduledMessageNow = dueAt;
        const tickResult = await host.triggerScheduledMessageTick();
        assert.equal(tickResult, 0, "a failed provider dispatch is terminal but not counted as sent");
        assert.equal(await dispatchUpdate, null, "the exact due boundary emits after terminal persistence");

        const afterDue = (await callHttp(host, AdminDashboardOperations.listScheduledMessages)) as {
            data: {
                scheduledMessages: Array<{
                    id: string;
                    scheduledFor: number;
                    status: string;
                    error?: string;
                }>;
            };
        };
        assert.equal(afterDue.data.scheduledMessages.length, 1);
        const terminal = afterDue.data.scheduledMessages[0]!;
        assert.equal(terminal.id, createEnvelope.data.id);
        assert.equal(terminal.scheduledFor, dueAt);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.error, SCHEDULED_DELIVERY_UNCONFIRMED_MESSAGE);
        assert.deepEqual(
            readAuditTimes(),
            {
                createdAt: 4_000_000_000_000,
                sentAt: null
            },
            "failed dispatch preserves creation time and does not invent a successful sentAt"
        );
        const terminalObserver = new Database(configDbPath, { readonly: true, fileMustExist: true });
        try {
            const dataVersionBefore = terminalObserver.pragma("data_version", { simple: true }) as number;
            assert.equal(
                await host.triggerScheduledMessageTick(),
                0,
                "a later manual tick finds no sendable scheduled row"
            );
            assert.equal(
                terminalObserver.pragma("data_version", { simple: true }) as number,
                dataVersionBefore,
                "the terminal tick causes no SQLite commit"
            );
        } finally {
            terminalObserver.close();
        }
        const afterTerminalTick = (await callHttp(host, AdminDashboardOperations.listScheduledMessages)) as {
            data: { scheduledMessages: typeof afterDue.data.scheduledMessages };
        };
        assert.deepEqual(
            afterTerminalTick.data.scheduledMessages,
            [terminal],
            "the terminal row remains byte-for-value unchanged after the later tick"
        );
        assert.deepEqual(
            readAuditTimes(),
            {
                createdAt: 4_000_000_000_000,
                sentAt: null
            },
            "the later tick leaves both persisted audit timestamps unchanged"
        );
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend keeps scheduled CRUD equivalent over HTTP and Socket.IO", async () => {
    const scheduledNow = 1_700_000_000_000;
    const ownedRoots: string[] = [];
    const generatedIds = new Set<string>();
    let httpHost: TestBackendHost | null = null;
    let socketHost: TestBackendHost | null = null;
    let httpHostSocket: Socket | null = null;
    let socketHostSocket: Socket | null = null;
    let bodyFailed = false;

    const successEnvelope = (data: unknown): unknown => ({
        status: 200,
        message: "Success",
        data
    });
    const rememberGeneratedId = (envelope: unknown, label: string): string => {
        const data = (envelope as { data?: unknown }).data;
        assert.equal(
            AdminDashboardOperations.createScheduledMessage.outputSchema.safeParse(data).success,
            true,
            `${label} satisfies the shared scheduled-message output contract`
        );
        const id = (data as { id?: unknown }).id;
        assert.ok(typeof id === "string", `${label} returns a string id`);
        assert.equal(generatedIds.has(id), false, `${label} returns a new id owned by only one row`);
        generatedIds.add(id);
        return id;
    };
    const normalizeExpectedIds = (value: unknown, expectedIds: readonly string[], label: string): unknown => {
        const remainingIds = new Set(expectedIds);
        const normalize = (candidate: unknown): unknown => {
            if (Array.isArray(candidate)) return candidate.map(normalize);
            if (candidate === null || typeof candidate !== "object") return candidate;
            return Object.fromEntries(
                Object.entries(candidate as Record<string, unknown>).map(([key, nested]) => {
                    if (key === "id" && typeof nested === "string" && remainingIds.delete(nested)) {
                        return [key, SCHEDULED_MESSAGE_FIXTURE.id];
                    }
                    return [key, normalize(nested)];
                })
            );
        };
        const normalized = normalize(value);
        assert.deepEqual([...remainingIds], [], `${label} contains every exact expected generated id once`);
        return normalized;
    };
    const assertCanonicalPair = (
        httpEnvelope: unknown,
        socketEnvelope: unknown,
        expectedData: unknown,
        label: string,
        httpIds: readonly string[] = [],
        socketIds: readonly string[] = []
    ): void => {
        const expected = successEnvelope(expectedData);
        const normalizedHttp = normalizeExpectedIds(httpEnvelope, httpIds, `${label} HTTP envelope`);
        const normalizedSocket = normalizeExpectedIds(socketEnvelope, socketIds, `${label} Socket.IO envelope`);
        assert.deepEqual(normalizedHttp, expected, `${label} HTTP envelope matches the canonical success shape`);
        assert.deepEqual(normalizedSocket, expected, `${label} Socket.IO envelope matches the canonical success shape`);
        assert.deepEqual(normalizedSocket, normalizedHttp, `${label} envelopes remain transport-equivalent`);
    };

    try {
        httpHost = await TestBackendHost.create({
            scheduledMessageNow: () => scheduledNow,
            schedulerIntervalMs: 2_147_483_647
        });
        ownedRoots.push(httpHost.userDataPath);
        socketHost = await TestBackendHost.create({
            scheduledMessageNow: () => scheduledNow,
            schedulerIntervalMs: 2_147_483_647
        });
        ownedRoots.push(socketHost.userDataPath);
        const httpTransportHost = httpHost;
        const socketTransportHost = socketHost;
        assert.notEqual(
            httpTransportHost.userDataPath,
            socketTransportHost.userDataPath,
            "the two transport hosts own isolated roots"
        );
        assert.ok(
            ownedRoots.every(root => fs.existsSync(root)),
            "both isolated roots exist while their hosts run"
        );

        httpHostSocket = await connectSocket(httpTransportHost);
        socketHostSocket = await connectSocket(socketTransportHost);
        assert.equal(httpHostSocket.connected, true, "the HTTP host owns one authenticated real socket client");
        assert.equal(socketHostSocket.connected, true, "the Socket.IO host owns one authenticated real socket client");

        const callScheduledHttp = async (
            operation: OperationDescriptor,
            input?: unknown,
            pathname = operation.path
        ): Promise<unknown> => {
            const init: RequestInit = { method: operation.method };
            if (input !== undefined) {
                init.headers = { "content-type": "application/json" };
                init.body = JSON.stringify(input);
            }
            const response = await httpTransportHost.fetch(pathname, init);
            assert.equal(response.status, 200, `${operation.name} HTTP status`);
            return await response.json();
        };

        const anonymousList = await httpTransportHost.fetch(
            AdminDashboardOperations.listScheduledMessages.path,
            {},
            "none"
        );
        assert.equal(anonymousList.status, 401, "the scheduled inventory rejects anonymous HTTP");
        assert.deepEqual(await anonymousList.json(), {
            status: 401,
            message: "Unauthorized"
        });

        const httpCreate = await callScheduledHttp(
            AdminDashboardOperations.createScheduledMessage,
            CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
        );
        const socketCreate = await callSocket(
            socketHostSocket,
            AdminDashboardOperations.createScheduledMessage,
            CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
        );
        const httpId = rememberGeneratedId(httpCreate, "HTTP create");
        const socketId = rememberGeneratedId(socketCreate, "Socket.IO create");
        assertCanonicalPair(
            httpCreate,
            socketCreate,
            SCHEDULED_MESSAGE_FIXTURE,
            "scheduled create",
            [httpId],
            [socketId]
        );

        const httpList = await callScheduledHttp(AdminDashboardOperations.listScheduledMessages);
        const socketList = await callSocket(socketHostSocket, AdminDashboardOperations.listScheduledMessages);
        assertCanonicalPair(
            httpList,
            socketList,
            LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
            "scheduled list",
            [httpId],
            [socketId]
        );

        const httpUpdate = await callScheduledHttp(
            AdminDashboardOperations.updateScheduledMessage,
            { text: UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE.text },
            AdminDashboardOperations.updateScheduledMessage.path.replace(":id", encodeURIComponent(httpId))
        );
        const socketUpdate = await callSocket(socketHostSocket, AdminDashboardOperations.updateScheduledMessage, {
            ...UPDATE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            id: socketId
        });
        assertCanonicalPair(
            httpUpdate,
            socketUpdate,
            UPDATED_SCHEDULED_MESSAGE_FIXTURE,
            "scheduled update",
            [httpId],
            [socketId]
        );
        const updatedScheduledMessages = {
            ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
            scheduledMessages: [UPDATED_SCHEDULED_MESSAGE_FIXTURE]
        };
        assertCanonicalPair(
            await callScheduledHttp(AdminDashboardOperations.listScheduledMessages),
            await callSocket(socketHostSocket, AdminDashboardOperations.listScheduledMessages),
            updatedScheduledMessages,
            "scheduled post-update list",
            [httpId],
            [socketId]
        );

        const httpDelete = await callScheduledHttp(
            AdminDashboardOperations.deleteScheduledMessage,
            undefined,
            AdminDashboardOperations.deleteScheduledMessage.path.replace(":id", encodeURIComponent(httpId))
        );
        const socketDelete = await callSocket(socketHostSocket, AdminDashboardOperations.deleteScheduledMessage, {
            ...DELETE_SCHEDULED_MESSAGE_INPUT_FIXTURE,
            id: socketId
        });
        assertCanonicalPair(
            httpDelete,
            socketDelete,
            DELETE_SCHEDULED_MESSAGE_SUCCESS_FIXTURE,
            "scheduled single delete"
        );

        const emptyScheduledMessages = {
            ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
            scheduledMessages: []
        };
        assertCanonicalPair(
            await callScheduledHttp(AdminDashboardOperations.listScheduledMessages),
            await callSocket(socketHostSocket, AdminDashboardOperations.listScheduledMessages),
            emptyScheduledMessages,
            "scheduled post-delete list"
        );

        const httpPurgeIds: string[] = [];
        const socketPurgeIds: string[] = [];
        for (let index = 0; index < 2; index++) {
            const seededHttp = await callScheduledHttp(
                AdminDashboardOperations.createScheduledMessage,
                CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
            );
            const seededSocket = await callSocket(
                socketHostSocket,
                AdminDashboardOperations.createScheduledMessage,
                CREATE_SCHEDULED_MESSAGE_INPUT_FIXTURE
            );
            const seededHttpId = rememberGeneratedId(seededHttp, `HTTP purge seed ${index + 1}`);
            const seededSocketId = rememberGeneratedId(seededSocket, `Socket.IO purge seed ${index + 1}`);
            httpPurgeIds.push(seededHttpId);
            socketPurgeIds.push(seededSocketId);
            assertCanonicalPair(
                seededHttp,
                seededSocket,
                SCHEDULED_MESSAGE_FIXTURE,
                `scheduled purge seed ${index + 1}`,
                [seededHttpId],
                [seededSocketId]
            );
        }

        const twoScheduledMessages = {
            ...LIST_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
            scheduledMessages: [SCHEDULED_MESSAGE_FIXTURE, SCHEDULED_MESSAGE_FIXTURE]
        };
        assertCanonicalPair(
            await callScheduledHttp(AdminDashboardOperations.listScheduledMessages),
            await callSocket(socketHostSocket, AdminDashboardOperations.listScheduledMessages),
            twoScheduledMessages,
            "scheduled pre-purge list",
            httpPurgeIds,
            socketPurgeIds
        );

        const httpDeleteAll = await callScheduledHttp(AdminDashboardOperations.deleteAllScheduledMessages);
        const socketDeleteAll = await callSocket(socketHostSocket, AdminDashboardOperations.deleteAllScheduledMessages);
        assertCanonicalPair(
            httpDeleteAll,
            socketDeleteAll,
            DELETE_ALL_SCHEDULED_MESSAGES_SUCCESS_FIXTURE,
            "scheduled delete all"
        );

        assertCanonicalPair(
            await callScheduledHttp(AdminDashboardOperations.listScheduledMessages),
            await callSocket(socketHostSocket, AdminDashboardOperations.listScheduledMessages),
            emptyScheduledMessages,
            "scheduled final empty list"
        );
    } catch (error) {
        bodyFailed = true;
        throw error;
    } finally {
        httpHostSocket?.disconnect();
        socketHostSocket?.disconnect();
        const cleanup = await Promise.allSettled([httpHost?.close(), socketHost?.close()]);
        const cleanupFailure = cleanup.find(result => result.status === "rejected");
        if (!bodyFailed && cleanupFailure?.status === "rejected") {
            const reason =
                cleanupFailure.reason instanceof Error ? cleanupFailure.reason.message : String(cleanupFailure.reason);
            assert.fail(`scheduled transport host cleanup failed: ${reason}`);
        }
    }

    for (const root of ownedRoots) {
        assert.equal(fs.existsSync(root), false, `host cleanup removes isolated root ${path.basename(root)}`);
    }
});

test("the real backend composes host-owned Message Backup and Statistics through live adapters", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    let ownedRoot: string | undefined;
    let backupRoot: string | undefined;
    try {
        host = await TestBackendHost.create({ messageBackupFixture: true });
        ownedRoot = host.userDataPath;
        backupRoot = path.join(host.messageBackupDestination, "GatorMessageBackup");

        const messageBackupOperations = [
            AdminDashboardOperations.runMessageBackupNow,
            AdminDashboardOperations.getMessageBackupStatus,
            AdminDashboardOperations.testMessageBackupConnection
        ] as const;
        for (const operation of messageBackupOperations) {
            const init: RequestInit = { method: operation.method };
            if (operation.method === "POST") {
                init.headers = { "content-type": "application/json" };
                init.body = "{}";
            }
            const passwordOnly: Response = await host.fetch(operation.path, init);
            assert.equal(passwordOnly.status, 403, `${operation.name} password HTTP status`);
            assert.deepEqual(await passwordOnly.json(), {
                status: 403,
                message: "Forbidden",
                error: {
                    type: "admin_only",
                    message: "admin operation requires local access"
                }
            });
        }
        socket = await connectSocket(host);
        for (const operation of messageBackupOperations) {
            assert.deepEqual(await callSocket(socket, operation), {
                status: 403,
                message: "Forbidden",
                error: {
                    type: "admin_only",
                    message: "admin operation requires local access"
                }
            });
        }

        const statisticsOperation = AdminDashboardOperations.getStatisticsSnapshot;
        const statisticsInput = { range: "all-time" } as const;
        const anonymousStatistics = await host.fetch(
            statisticsOperation.path,
            {
                method: statisticsOperation.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(statisticsInput)
            },
            "none"
        );
        assert.equal(anonymousStatistics.status, 401, "Statistics rejects anonymous HTTP");
        const expectedStatistics = {
            status: 200,
            message: "Success",
            data: {
                range: "all-time",
                after: null,
                messageCount: 1,
                chatCount: 1,
                handleCount: 0,
                attachmentCount: 1,
                imageCount: 1,
                videoCount: 0,
                locationCount: 0,
                topGroup: "Synthetic Backup",
                bestFriend: "N/A"
            }
        };
        const httpStatistics = await callHttp(host, statisticsOperation, statisticsInput);
        const socketStatistics = await callSocket(socket, statisticsOperation, statisticsInput);
        assert.deepEqual(httpStatistics, expectedStatistics, "Statistics reads the real synthetic chat.db over HTTP");
        assert.deepEqual(
            socketStatistics,
            expectedStatistics,
            "Statistics returns the same exact fixture-backed result over Socket.IO"
        );
        assert.deepEqual(socketStatistics, httpStatistics, "Statistics envelopes match across supported transports");
        assert.equal(fs.existsSync(backupRoot), false, "password auth must not start or stage a backup");

        const configResponse = await host.fetch(
            "/api/v1/admin/config",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    messageBackupEnabled: true,
                    messageBackupDestinationType: "folder",
                    messageBackupFolderPath: host.messageBackupDestination,
                    messageBackupInterval: "daily",
                    messageBackupRetainSnapshots: 2
                })
            },
            "local-admin"
        );
        assert.equal(configResponse.status, 200);
        const configEnvelope = (await configResponse.json()) as {
            status: number;
            message: string;
            data: Record<string, unknown>;
        };
        assert.equal(configEnvelope.status, 200);
        assert.equal(configEnvelope.message, "Success");
        assert.equal(configEnvelope.data.messageBackupEnabled, true);
        assert.equal(configEnvelope.data.messageBackupDestinationType, "folder");
        assert.equal(configEnvelope.data.messageBackupFolderPath, host.messageBackupDestination);
        assert.equal(configEnvelope.data.messageBackupRetainSnapshots, 2);

        const startResponse = await host.fetch(
            AdminDashboardOperations.runMessageBackupNow.path,
            {
                method: AdminDashboardOperations.runMessageBackupNow.method,
                headers: { "content-type": "application/json" },
                body: "{}"
            },
            "local-admin"
        );
        assert.equal(startResponse.status, 200);
        const startEnvelope = (await startResponse.json()) as {
            status: number;
            message: string;
            data: RunMessageBackupNowResult;
        };
        assert.equal(startEnvelope.status, 200);
        assert.equal(startEnvelope.message, "Success");
        assert.deepEqual(Object.keys(startEnvelope.data).sort(), ["alreadyRunning", "runId", "started"]);
        assert.equal(startEnvelope.data.started, true);
        assert.equal(startEnvelope.data.alreadyRunning, false);
        assert.equal(typeof startEnvelope.data.runId, "string");
        assert.match(startEnvelope.data.runId!, /^[0-9a-f-]{36}$/i);

        const terminal = await waitForSuccessfulMessageBackup(host);
        assert.equal(terminal.status, 200);
        assert.equal(terminal.message, "Success");
        assert.equal(terminal.data.running, false);
        assert.equal(terminal.data.testing, false);
        assert.equal(terminal.data.runId, null);
        assert.ok(Number.isSafeInteger(terminal.data.nextDueAt) && terminal.data.nextDueAt! > Date.now());
        assert.equal(terminal.data.runs.length, 1);
        const run = terminal.data.runs[0]!;
        assert.deepEqual(Object.keys(run).sort(), [
            "attachmentsCopied",
            "bytesCopied",
            "chatsExported",
            "finishedAt",
            "id",
            "snapshotName",
            "startedAt",
            "status",
            "trigger"
        ]);
        assert.equal(run.id, startEnvelope.data.runId);
        assert.equal(run.trigger, "manual");
        assert.equal(run.status, "success");
        assert.ok(Number.isSafeInteger(run.startedAt) && run.startedAt >= 0);
        assert.ok(Number.isSafeInteger(run.finishedAt) && run.finishedAt! >= run.startedAt);
        assert.equal(run.chatsExported, 1);
        assert.equal(run.attachmentsCopied, 1);
        assert.equal(run.bytesCopied, 9);
        assert.match(run.snapshotName!, /^chat-.*\.db$/);

        const snapshots = fs.readdirSync(path.join(backupRoot, "snapshots"));
        assert.deepEqual(snapshots, [run.snapshotName]);
        const snapshotBytes = fs.statSync(path.join(backupRoot, "snapshots", run.snapshotName!)).size;
        assert.ok(snapshotBytes > 0);

        const conversations = fs.readdirSync(path.join(backupRoot, "conversations"));
        assert.equal(conversations.length, 1);
        assert.match(conversations[0]!, /^Synthetic_Backup-[0-9a-f]{8}\.json$/);
        const conversation = JSON.parse(
            fs.readFileSync(path.join(backupRoot, "conversations", conversations[0]!), "utf8")
        ) as { chat: { guid: string }; messages: Array<{ guid: string; text: string }> };
        assert.equal(conversation.chat.guid, "iMessage;-;synthetic-backup");
        assert.deepEqual(
            conversation.messages.map(message => ({ guid: message.guid, text: message.text })),
            [{ guid: "synthetic-message", text: "synthetic message" }]
        );

        assert.equal(fs.readFileSync(path.join(backupRoot, "attachments", "ab", "pic.png"), "utf8"), "png-bytes");
        const manifest = JSON.parse(fs.readFileSync(path.join(backupRoot, "attachments-manifest.json"), "utf8"));
        const chatManifest = manifest.chats["iMessage;-;synthetic-backup"];
        const payload = fs.readFileSync(path.join(backupRoot, "conversations", conversations[0]!));
        assert.match(chatManifest.contentSha256, /^[a-f0-9]{64}$/u);
        assert.equal(chatManifest.payloadBytes, payload.length);
        assert.equal(chatManifest.payloadSha256, createHash("sha256").update(payload).digest("hex"));
        assert.deepEqual(manifest, {
            version: 1,
            chats: {
                "iMessage;-;synthetic-backup": {
                    maxMessageDate: 1_000, messageCount: 1,
                    contentSha256: chatManifest.contentSha256,
                    payloadBytes: payload.length,
                    payloadSha256: chatManifest.payloadSha256
                }
            },
            attachments: {
                "synthetic-attachment": {
                    path: path.join("ab", "pic.png"),
                    size: 9,
                    sha256: "ea80334363eed145dfeee51ebae7dc3f1cd7d0c7879f8bfd2070c061d3c33f56"
                }
            }
        });
        const info = JSON.parse(fs.readFileSync(path.join(backupRoot, "backup-info.json"), "utf8")) as {
            finishedAt: number;
            snapshotName: string;
            snapshotBytes: number;
            chatsExported: number;
            chatsSkipped: number;
            attachmentsCopied: number;
            attachmentsMissing: number;
            bytesCopied: number;
        };
        assert.deepEqual(Object.keys(info).sort(), [
            "attachmentsCopied",
            "attachmentsMissing",
            "bytesCopied",
            "chatsExported",
            "chatsSkipped",
            "finishedAt",
            "snapshotBytes",
            "snapshotName"
        ]);
        assert.ok(Number.isSafeInteger(info.finishedAt) && info.finishedAt >= run.startedAt);
        assert.ok(run.finishedAt! >= info.finishedAt);
        assert.equal(info.snapshotName, run.snapshotName);
        assert.equal(info.snapshotBytes, snapshotBytes);
        assert.equal(info.chatsExported, 1);
        assert.equal(info.chatsSkipped, 0);
        assert.equal(info.attachmentsCopied, 1);
        assert.equal(info.attachmentsMissing, 0);
        assert.equal(info.bytesCopied, 9);
    } finally {
        socket?.disconnect();
        await host?.close();
        if (backupRoot) assert.equal(fs.existsSync(backupRoot), false, "host cleanup removes backup output");
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "host cleanup removes its full root");
    }
});

test("real backend server-info advertises RCS attempt ownership from its durable send ledger", async () => {
    let host: TestBackendHost | null = null;
    let ownedRoot: string | undefined;

    try {
        host = await TestBackendHost.create({ messageBackupFixture: true });
        ownedRoot = host.userDataPath;
        const response = await host.fetch("/api/v1/server/info");
        assert.equal(response.status, 200);
        const envelope = (await response.json()) as {
            data: { supports_rcs_send_attempt_ownership?: boolean };
        };
        assert.equal(
            envelope.data.supports_rcs_send_attempt_ownership,
            true,
            "the production composition derives attempt ownership from its SQLite-backed send ledger"
        );
    } finally {
        await host?.close();
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "host cleanup removes its full root");
    }
});

test("real backend message reads and actions preserve HTTP and Socket.IO parity without live dispatch", async () => {
    type AdapterCase = {
        operation: OperationDescriptor;
        url: string;
        httpInput?: unknown;
        socketInput: unknown;
    };

    const rcsChatGuid = "RCS;-;test-no-dispatch";
    const encodedRcsChatGuid = encodeURIComponent(rcsChatGuid);
    const rcsProviderEpoch = `gpe1_${"A".repeat(43)}`;
    const syntheticChatGuid = "iMessage;-;synthetic-backup";
    const encodedSyntheticChatGuid = encodeURIComponent(syntheticChatGuid);
    const syntheticMessageGuid = "synthetic-message";
    const encodedSyntheticMessageGuid = encodeURIComponent(syntheticMessageGuid);
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    let ownedRoot: string | undefined;

    try {
        host = await TestBackendHost.create({ messageBackupFixture: true });
        ownedRoot = host.userDataPath;
        socket = await connectSocket(host);

        const serverInfoResponse = await host.fetch("/api/v1/server/info");
        assert.equal(serverInfoResponse.status, 200);
        const serverInfo = (await serverInfoResponse.json()) as {
            data: { supports_message_search?: boolean };
        };
        assert.equal(
            serverInfo.data.supports_message_search,
            true,
            "real composition advertises bounded search only for its complete routable chat.db schema"
        );

        const callHttpCase = async (scenario: AdapterCase): Promise<unknown> => {
            const init: RequestInit = { method: scenario.operation.method };
            if (scenario.httpInput !== undefined) {
                init.headers = { "content-type": "application/json" };
                init.body = JSON.stringify(scenario.httpInput);
            }
            const response = await host!.fetch(scenario.url, init);
            const envelope = (await response.json()) as { status?: unknown };
            assert.equal(
                response.status,
                envelope.status,
                `${scenario.operation.name} HTTP status matches its envelope`
            );
            return envelope;
        };
        const callBoth = async (scenario: AdapterCase): Promise<unknown> => {
            const httpEnvelope = await callHttpCase(scenario);
            const socketEnvelope = await callSocket(socket!, scenario.operation, scenario.socketInput);
            assert.deepEqual(
                socketEnvelope,
                httpEnvelope,
                `${scenario.operation.name} returns the exact same HTTP and Socket.IO envelope`
            );
            return httpEnvelope;
        };

        const readCases: ReadonlyArray<AdapterCase & { verify(data: unknown): void }> = [
            {
                operation: { name: "get-chats", method: "POST", path: "/api/v1/chat/query" },
                url: "/api/v1/chat/query",
                httpInput: { limit: 10, offset: 0 },
                socketInput: { limit: 10, offset: 0 },
                verify(data) {
                    assert.deepEqual(
                        (data as { chats: Array<{ guid: string }> }).chats.map(chat => chat.guid),
                        [syntheticChatGuid]
                    );
                }
            },
            {
                operation: { name: "get-chat", method: "GET", path: "/api/v1/chat/:guid" },
                url: `/api/v1/chat/${encodedSyntheticChatGuid}`,
                socketInput: { guid: syntheticChatGuid },
                verify(data) {
                    assert.equal((data as { chat: { guid: string } }).chat.guid, syntheticChatGuid);
                }
            },
            {
                operation: {
                    name: "get-chat-messages",
                    method: "GET",
                    path: "/api/v1/chat/:guid/message"
                },
                url: `/api/v1/chat/${encodedSyntheticChatGuid}/message?limit=10&offset=0`,
                socketInput: { guid: syntheticChatGuid, limit: 10, offset: 0 },
                verify(data) {
                    assert.deepEqual(
                        (data as { messages: Array<{ guid: string }> }).messages.map(message => message.guid),
                        [syntheticMessageGuid]
                    );
                }
            },
            {
                operation: { name: "query-messages", method: "POST", path: "/api/v1/message/query" },
                url: "/api/v1/message/query",
                httpInput: { afterRowId: 0, limit: 10 },
                socketInput: { afterRowId: 0, limit: 10 },
                verify(data) {
                    assert.deepEqual(
                        (data as { messages: Array<{ guid: string }> }).messages.map(message => message.guid),
                        [syntheticMessageGuid]
                    );
                }
            },
            {
                operation: { name: "search-messages", method: "POST", path: "/api/v1/message/search" },
                url: "/api/v1/message/search",
                httpInput: { text: "synthetic", limit: 10, offset: 0, sort: "desc" },
                socketInput: { text: "synthetic", limit: 10, offset: 0, sort: "desc" },
                verify(data) {
                    assert.deepEqual(
                        (data as { messages: Array<{ guid: string }> }).messages.map(message => message.guid),
                        [syntheticMessageGuid]
                    );
                }
            },
            {
                operation: {
                    name: "search-messages-bounded",
                    method: "POST",
                    path: "/api/v1/message/search/bounded"
                },
                url: "/api/v1/message/search/bounded",
                httpInput: { text: "synthetic", limit: 50 },
                socketInput: { text: "synthetic", limit: 50 },
                verify(data) {
                    const messages = (
                        data as {
                            messages: Array<{
                                guid: string;
                                chats: Array<{ guid: string }>;
                                handle: unknown | null;
                            }>;
                        }
                    ).messages;
                    assert.deepEqual(
                        messages.map(message => message.guid),
                        [syntheticMessageGuid]
                    );
                    assert.deepEqual(
                        messages.map(message => message.chats[0]?.guid),
                        [syntheticChatGuid]
                    );
                    assert.equal(messages[0]?.handle, null);
                }
            },
            {
                operation: {
                    name: "get-deleted-messages",
                    method: "GET",
                    path: "/api/v1/message/deleted"
                },
                url: "/api/v1/message/deleted?after=0",
                socketInput: { after: 0 },
                verify(data) {
                    assert.deepEqual((data as { deleted: unknown[] }).deleted, []);
                }
            },
            {
                operation: { name: "get-handles", method: "POST", path: "/api/v1/handle/query" },
                url: "/api/v1/handle/query",
                httpInput: { limit: 10, offset: 0 },
                socketInput: { limit: 10, offset: 0 },
                verify(data) {
                    assert.deepEqual((data as { handles: unknown[] }).handles, []);
                }
            },
            {
                operation: {
                    name: "get-message-attachments",
                    method: "GET",
                    path: "/api/v1/message/:guid/attachment"
                },
                url: `/api/v1/message/${encodedSyntheticMessageGuid}/attachment`,
                socketInput: { guid: syntheticMessageGuid },
                verify(data) {
                    assert.deepEqual(
                        (data as { attachments: Array<{ guid: string }> }).attachments.map(item => item.guid),
                        ["synthetic-attachment"]
                    );
                }
            }
        ];

        let originalChatMessagesEnvelope: unknown;
        for (const scenario of readCases) {
            const envelope = (await callBoth(scenario)) as { status: number; message: string; data: unknown };
            assert.equal(envelope.status, 200, `${scenario.operation.name} succeeds over both adapters`);
            assert.equal(envelope.message, "Success");
            scenario.verify(envelope.data);
            if (scenario.operation.name === "get-chat-messages") {
                originalChatMessagesEnvelope = envelope;
            }
        }
        assert.notEqual(originalChatMessagesEnvelope, undefined, "the baseline message read was captured");

        const rcsUnavailableEnvelope = {
            status: 503,
            message: "Service Unavailable",
            error: {
                message: "The RCS bridge is temporarily unavailable. Try again in a moment.",
                type: "rcs_unavailable",
                retryable: true
            }
        };
        const unavailableActions: readonly AdapterCase[] = [
            {
                operation: { name: "send-message", method: "POST", path: "/api/v1/message/text" },
                url: "/api/v1/message/text",
                httpInput: { chatGuid: rcsChatGuid, text: "must not send" },
                socketInput: { chatGuid: rcsChatGuid, text: "must not send" }
            },
            {
                operation: { name: "new-chat", method: "POST", path: "/api/v1/chat/new" },
                url: "/api/v1/chat/new",
                httpInput: {
                    addresses: ["+15550000000"],
                    message: "must not send",
                    service: "RCS",
                    providerEpoch: rcsProviderEpoch
                },
                socketInput: {
                    addresses: ["+15550000000"],
                    message: "must not send",
                    service: "RCS",
                    providerEpoch: rcsProviderEpoch
                }
            },
            {
                operation: {
                    name: "send-attachment",
                    method: "POST",
                    path: "/api/v1/message/attachment"
                },
                url: "/api/v1/message/attachment",
                httpInput: { chatGuid: rcsChatGuid, name: "safe.txt", data: "U0FGRQ==" },
                socketInput: { chatGuid: rcsChatGuid, name: "safe.txt", data: "U0FGRQ==" }
            },
            {
                operation: { name: "send-contact", method: "POST", path: "/api/v1/message/contact" },
                url: "/api/v1/message/contact",
                httpInput: { chatGuid: rcsChatGuid, firstName: "Safe" },
                socketInput: { chatGuid: rcsChatGuid, firstName: "Safe" }
            },
            {
                operation: { name: "send-reaction", method: "POST", path: "/api/v1/message/react" },
                url: "/api/v1/message/react",
                httpInput: { chatGuid: rcsChatGuid, messageGuid: "rcs-test-message", reactionType: "love" },
                socketInput: { chatGuid: rcsChatGuid, messageGuid: "rcs-test-message", reactionType: "love" }
            },
            {
                operation: { name: "start-typing", method: "POST", path: "/api/v1/chat/:guid/typing" },
                url: `/api/v1/chat/${encodedRcsChatGuid}/typing`,
                httpInput: {},
                socketInput: { guid: rcsChatGuid }
            },
            {
                operation: { name: "mark-chat-read", method: "POST", path: "/api/v1/chat/:guid/read" },
                url: `/api/v1/chat/${encodedRcsChatGuid}/read`,
                httpInput: {},
                socketInput: { guid: rcsChatGuid }
            }
        ];
        assert.deepEqual(
            unavailableActions.map(item => item.operation.name),
            [
                "send-message",
                "new-chat",
                "send-attachment",
                "send-contact",
                "send-reaction",
                "start-typing",
                "mark-chat-read"
            ],
            "the complete RCS-capable action group is covered"
        );
        for (const scenario of unavailableActions) {
            assert.deepEqual(
                await callBoth(scenario),
                rcsUnavailableEnvelope,
                `${scenario.operation.name} fails closed`
            );
        }

        const unsupportedActions: ReadonlyArray<AdapterCase & { detail: string }> = [
            {
                operation: { name: "stop-typing", method: "DELETE", path: "/api/v1/chat/:guid/typing" },
                url: `/api/v1/chat/${encodedRcsChatGuid}/typing`,
                socketInput: { guid: rcsChatGuid },
                detail: "Stopping typing is not supported for RCS."
            },
            {
                operation: { name: "mark-chat-unread", method: "POST", path: "/api/v1/chat/:guid/unread" },
                url: `/api/v1/chat/${encodedRcsChatGuid}/unread`,
                httpInput: {},
                socketInput: { guid: rcsChatGuid },
                detail: "Marking a chat unread is not supported for RCS."
            },
            {
                operation: { name: "edit-message", method: "POST", path: "/api/v1/message/:guid/edit" },
                url: `/api/v1/message/${encodedSyntheticMessageGuid}/edit`,
                httpInput: { chatGuid: rcsChatGuid, editedText: "must not edit" },
                socketInput: { guid: syntheticMessageGuid, chatGuid: rcsChatGuid, editedText: "must not edit" },
                detail: "This action is not supported for RCS."
            },
            {
                operation: {
                    name: "unsend-message",
                    method: "POST",
                    path: "/api/v1/message/:guid/unsend"
                },
                url: `/api/v1/message/${encodedSyntheticMessageGuid}/unsend`,
                httpInput: { chatGuid: rcsChatGuid },
                socketInput: { guid: syntheticMessageGuid, chatGuid: rcsChatGuid },
                detail: "This action is not supported for RCS."
            },
            {
                operation: {
                    name: "remove-group-icon",
                    method: "DELETE",
                    path: "/api/v1/chat/:guid/icon"
                },
                url: `/api/v1/chat/${encodedRcsChatGuid}/icon`,
                httpInput: { tempGuid: "remove-icon-no-dispatch" },
                socketInput: { guid: rcsChatGuid, tempGuid: "remove-icon-no-dispatch" },
                detail: "This action is not supported for RCS."
            }
        ];
        assert.deepEqual(
            unsupportedActions.map(item => item.operation.name),
            [
                "stop-typing",
                "mark-chat-unread",
                "edit-message",
                "unsend-message",
                "remove-group-icon"
            ],
            "the complete permanently unsupported RCS action group is covered"
        );
        for (const scenario of unsupportedActions) {
            // Narrow group-photo mutations are REST-only. Preserve that boundary instead of
            // inventing a socket handler just to maintain a historical parity fixture.
            const restOnly = scenario.operation.name === "remove-group-icon";
            if (restOnly) {
                await assert.rejects(
                    socket!.timeout(100).emitWithAck(scenario.operation.name, scenario.socketInput),
                    /timed out/u
                );
                assert.equal(socket!.connected, true);
            }
            assert.deepEqual(
                restOnly ? await callHttpCase(scenario) : await callBoth(scenario),
                {
                    status: 400,
                    message: "Bad Request",
                    error: {
                        message: scenario.detail,
                        type: "unsupported_rcs_action",
                        retryable: false
                    }
                },
                `${scenario.operation.name} is rejected before live dispatch`
            );
        }

        const messageRead = readCases.find(item => item.operation.name === "get-chat-messages");
        assert.ok(messageRead);
        const finalChatMessagesEnvelope = await callBoth(messageRead);
        assert.deepEqual(
            finalChatMessagesEnvelope,
            originalChatMessagesEnvelope,
            "the complete action matrix leaves the synthetic message unchanged"
        );
    } finally {
        socket?.disconnect();
        await host?.close();
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "host cleanup removes its full root");
    }
});

test("the real backend enforces the full scoped device-credential lifecycle", async () => {
    const inventory = buildDeviceCredentialOperations({
        store: {
            list: () => [],
            issue: () => {
                throw new Error("inventory-only device credential store");
            },
            revoke: () => null
        },
        configStore: { removeDevice: async () => undefined },
        sockets: { disconnectDeviceCredential: () => 0 },
        logger: { warn: () => undefined }
    });
    const adminInventory = inventory.filter(operation => operation.adminOnly);
    assert.deepEqual(
        adminInventory.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path,
            adminOnly: operation.adminOnly
        })),
        [
            {
                name: "admin-list-device-credentials",
                method: "GET",
                path: "/api/v1/admin/device-credentials",
                adminOnly: true
            },
            {
                name: "admin-issue-device-credential",
                method: "POST",
                path: "/api/v1/admin/device-credentials/issue",
                adminOnly: true
            },
            {
                name: "admin-revoke-device-credential",
                method: "POST",
                path: "/api/v1/admin/device-credentials/revoke",
                adminOnly: true
            }
        ],
        "the complete three-operation device-credential inventory remains local-admin-only"
    );
    const selfRevoke = inventory.find(operation => operation.name === "revoke-current-device-credential");
    assert.deepEqual(
        selfRevoke && {
            method: selfRevoke.method,
            path: selfRevoke.path,
            restOnly: selfRevoke.restOnly,
            adminOnly: selfRevoke.adminOnly,
            deviceScopes: selfRevoke.deviceScopes
        },
        {
            method: "POST",
            path: "/api/v1/device-credentials/revoke-self",
            restOnly: true,
            adminOnly: undefined,
            deviceScopes: ["push:self"]
        },
        "current-device revocation is a narrow REST-only scoped operation"
    );

    const adminOnlyDenied = {
        status: 403,
        message: "Forbidden",
        error: {
            type: "admin_only",
            message: "admin operation requires local access"
        }
    };
    const issueInput = {
        name: "Lifecycle phone",
        scopes: [...DEFAULT_DEVICE_CREDENTIAL_SCOPES]
    };
    const deniedInputs = new Map<string, unknown>([
        ["admin-issue-device-credential", issueInput],
        ["admin-revoke-device-credential", { id: "00000000-0000-4000-8000-000000000001" }]
    ]);
    const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    let host: TestBackendHost | null = null;
    let deviceSocket: Socket | null = null;
    let compatibilitySocket: Socket | null = null;
    let dashboardSocket: Socket | null = null;
    let ownedRoot: string | undefined;
    let cancelDisconnectWait: (() => void) | undefined;

    try {
        host = await TestBackendHost.create({ uiSessionToken: `test-ui-session-${randomBytes(16).toString("hex")}` });
        ownedRoot = host.userDataPath;

        for (const operation of adminInventory) {
            const input = deniedInputs.get(operation.name);
            const init: RequestInit = { method: operation.method };
            if (input !== undefined) {
                init.headers = { "content-type": "application/json" };
                init.body = JSON.stringify(input);
            }
            const response = await host.fetch(operation.path, init);
            assert.equal(response.status, 403, `${operation.name} rejects password HTTP`);
            assert.deepEqual(
                await response.json(),
                adminOnlyDenied,
                `${operation.name} returns the exact local-admin-only envelope`
            );
        }

        const emptyCredentialResponse = await host.fetch(
            AdminDashboardOperations.listDeviceCredentials.path,
            {},
            "local-admin"
        );
        assert.equal(emptyCredentialResponse.status, 200);
        assert.deepEqual(
            await emptyCredentialResponse.json(),
            {
                status: 200,
                message: "Success",
                data: { credentials: [] }
            },
            "password requests cannot create or revoke a credential"
        );
        const emptyDeviceResponse = await host.fetch(AdminDashboardOperations.listDevices.path, {}, "local-admin");
        assert.equal(emptyDeviceResponse.status, 200);
        assert.deepEqual(
            await emptyDeviceResponse.json(),
            {
                status: 200,
                message: "Success",
                data: { devices: [] }
            },
            "password requests leave push registration state untouched"
        );

        const issueResponse = await host.fetch(
            AdminDashboardOperations.issueDeviceCredential.path,
            {
                method: AdminDashboardOperations.issueDeviceCredential.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(issueInput)
            },
            "local-admin"
        );
        assert.equal(issueResponse.status, 200);
        const issueEnvelope = (await issueResponse.json()) as {
            status: number;
            message: string;
            data: IssueDeviceCredentialResult;
        };
        const issuedCredential: DeviceCredentialSummary = issueEnvelope.data.credential;
        const issuedToken = issueEnvelope.data.token;
        assert.match(issuedCredential.id, uuidV4Pattern);
        assert.match(issuedCredential.deviceId, uuidV4Pattern);
        assert.notEqual(issuedCredential.id, issuedCredential.deviceId);
        assert.ok(Number.isSafeInteger(issuedCredential.createdAt) && issuedCredential.createdAt >= 0);
        assert.match(issuedToken, /^bbd_device_v1_[A-Za-z0-9_-]{43}$/);
        assert.deepEqual(
            issueEnvelope,
            {
                status: 200,
                message: "Success",
                data: {
                    credential: {
                        id: issuedCredential.id,
                        deviceId: issuedCredential.deviceId,
                        name: issueInput.name,
                        scopes: [...DEFAULT_DEVICE_CREDENTIAL_SCOPES],
                        createdAt: issuedCredential.createdAt,
                        lastUsedAt: null,
                        revokedAt: null
                    },
                    token: issuedToken
                }
            },
            "local issuance returns the full strict one-time bearer envelope"
        );

        const listedCredentialResponse = await host.fetch(
            AdminDashboardOperations.listDeviceCredentials.path,
            {},
            "local-admin"
        );
        assert.equal(listedCredentialResponse.status, 200);
        const listedCredentialEnvelope = await listedCredentialResponse.json();
        assert.deepEqual(
            listedCredentialEnvelope,
            {
                status: 200,
                message: "Success",
                data: { credentials: [issuedCredential] }
            },
            "the dashboard can list the exact safe credential summary"
        );
        const serializedCredentialList = JSON.stringify(listedCredentialEnvelope);
        assert.equal(serializedCredentialList.includes(issuedToken), false, "the one-time bearer is not listable");
        assert.doesNotMatch(
            serializedCredentialList,
            /"(?:token|verifier)"/i,
            "the safe list exposes no bearer material"
        );

        const inertPushToken = "inert-device-credential-registration";
        const legacyPushEncryptionKey = Buffer.alloc(32, 23).toString("base64url");
        const legacyRegisterResponse = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "Lifecycle phone before scoped credential",
                provider: "fcm",
                token: inertPushToken,
                pushEncryption: {
                    type: FCM_PUSH_ENCRYPTION_TYPE,
                    key: legacyPushEncryptionKey
                }
            })
        });
        assert.equal(legacyRegisterResponse.status, 200);
        const legacyRegisterEnvelope = (await legacyRegisterResponse.json()) as {
            data: { id: string; pushEncryptionType?: string };
        };
        assert.notEqual(legacyRegisterEnvelope.data.id, issuedCredential.deviceId);
        assert.equal(legacyRegisterEnvelope.data.pushEncryptionType, FCM_PUSH_ENCRYPTION_TYPE);

        const registerResponse = await host.fetch(
            "/api/v1/devices",
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${issuedToken}`,
                    "content-type": "application/json"
                },
                body: JSON.stringify({
                    name: "Lifecycle phone",
                    provider: "fcm",
                    token: inertPushToken
                })
            },
            "none"
        );
        assert.equal(registerResponse.status, 200);
        assert.deepEqual(
            await registerResponse.json(),
            {
                status: 200,
                message: "Success",
                data: { id: issuedCredential.deviceId }
            },
            "the scoped push:self bearer registers only its bound device ID"
        );

        const v3PushEncryptionKey = Buffer.alloc(32, 29).toString("base64url");
        const v3RegistrationBody = JSON.stringify({
            name: "Lifecycle phone",
            provider: "fcm",
            token: inertPushToken,
            pushEncryption: {
                type: FCM_PUSH_ENCRYPTION_TYPE_V3,
                key: v3PushEncryptionKey
            }
        });
        const registerV3 = () =>
            host!.fetch(
                "/api/v1/devices",
                {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${issuedToken}`,
                        "content-type": "application/json"
                    },
                    body: v3RegistrationBody
                },
                "none"
            );
        const v3RegisterResponse = await registerV3();
        assert.equal(v3RegisterResponse.status, 200);
        const v3RegisterEnvelope = (await v3RegisterResponse.json()) as {
            status: number;
            message: string;
            data: {
                id: string;
                pushEncryptionType: string;
                pushEncryptionIdentity: { serverInstallationId: string; principalId: string; deviceId: string };
                pushEncryptionKeyVersion: number;
            };
        };
        assert.match(v3RegisterEnvelope.data.pushEncryptionIdentity.serverInstallationId, uuidV4Pattern);
        assert.deepEqual(v3RegisterEnvelope, {
            status: 200,
            message: "Success",
            data: {
                id: issuedCredential.deviceId,
                pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                pushEncryptionIdentity: {
                    serverInstallationId: v3RegisterEnvelope.data.pushEncryptionIdentity.serverInstallationId,
                    principalId: issuedCredential.id,
                    deviceId: issuedCredential.deviceId
                },
                pushEncryptionKeyVersion: 1
            }
        });
        const repeatedV3RegisterResponse = await registerV3();
        assert.equal(repeatedV3RegisterResponse.status, 200);
        assert.deepEqual(
            await repeatedV3RegisterResponse.json(),
            v3RegisterEnvelope,
            "a vaulted V3 key reload keeps the exact acknowledged installation/principal/device binding"
        );

        const rotatedV3PushEncryptionKey = Buffer.alloc(32, 31).toString("base64url");
        const rotationId = "81000000-0000-4000-8000-000000000081";
        const v3RotationBody = JSON.stringify({
            name: "Lifecycle phone",
            provider: "fcm",
            token: inertPushToken,
            pushEncryption: {
                type: FCM_PUSH_ENCRYPTION_TYPE_V3,
                key: rotatedV3PushEncryptionKey,
                rotation: { id: rotationId, previousKeyVersion: 1 }
            }
        });
        const rotateV3 = () =>
            host!.fetch(
                "/api/v1/devices",
                {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${issuedToken}`,
                        "content-type": "application/json"
                    },
                    body: v3RotationBody
                },
                "none"
            );
        const rotationStartedAt = Date.now();
        const v3RotationResponse = await rotateV3();
        const rotationFinishedAt = Date.now();
        assert.equal(v3RotationResponse.status, 200);
        const v3RotationEnvelope = (await v3RotationResponse.json()) as {
            status: number;
            message: string;
            data: {
                id: string;
                pushEncryptionType: string;
                pushEncryptionIdentity: { serverInstallationId: string; principalId: string; deviceId: string };
                pushEncryptionKeyVersion: number;
                pushEncryptionRotationId: string;
                pushEncryptionPreviousKeyExpiresAt: number;
            };
        };
        assert.equal(v3RotationEnvelope.data.pushEncryptionKeyVersion, 2);
        assert.equal(v3RotationEnvelope.data.pushEncryptionRotationId, rotationId);
        assert.ok(
            v3RotationEnvelope.data.pushEncryptionPreviousKeyExpiresAt >=
                rotationStartedAt + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
        );
        assert.ok(
            v3RotationEnvelope.data.pushEncryptionPreviousKeyExpiresAt <=
                rotationFinishedAt + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
        );
        const repeatedV3RotationResponse = await rotateV3();
        assert.equal(repeatedV3RotationResponse.status, 200);
        assert.deepEqual(
            await repeatedV3RotationResponse.json(),
            v3RotationEnvelope,
            "the persisted key version and rotation id make a lost acknowledgement retry idempotent"
        );

        const registeredDeviceResponse = await host.fetch(AdminDashboardOperations.listDevices.path, {}, "local-admin");
        assert.equal(registeredDeviceResponse.status, 200);
        const registeredDeviceEnvelope = (await registeredDeviceResponse.json()) as {
            status: number;
            message: string;
            data: { devices: Array<Record<string, unknown>> };
        };
        const registeredDevice = registeredDeviceEnvelope.data.devices[0];
        assert.ok(registeredDevice);
        assert.ok(Number.isSafeInteger(registeredDevice.createdAt) && Number(registeredDevice.createdAt) >= 0);
        assert.ok(Number.isSafeInteger(registeredDevice.lastActiveAt) && Number(registeredDevice.lastActiveAt) >= 0);
        assert.deepEqual(
            registeredDeviceEnvelope,
            {
                status: 200,
                message: "Success",
                data: {
                    devices: [
                        {
                            id: issuedCredential.deviceId,
                            name: "Lifecycle phone",
                            provider: "fcm",
                            createdAt: registeredDevice.createdAt,
                            lastActiveAt: registeredDevice.lastActiveAt
                        }
                    ]
                }
            },
            "the push inventory exposes only the safe device summary"
        );
        const serializedDeviceList = JSON.stringify(registeredDeviceEnvelope);
        assert.equal(serializedDeviceList.includes(inertPushToken), false, "the push target stays private");
        assert.doesNotMatch(serializedDeviceList, /"verifier"/i);
        const configDatabase = new Database(path.join(host.userDataPath, "config.db"), { readonly: true });
        try {
            const durableRows = configDatabase
                .prepare(
                    "SELECT id, registration, push_encryption_key_envelope AS pushEncryptionKeyEnvelope " +
                        "FROM devices ORDER BY id"
                )
                .all() as Array<{ id: string; registration: string; pushEncryptionKeyEnvelope: unknown }>;
            assert.equal(durableRows.length, 1);
            assert.equal(durableRows[0]?.id, issuedCredential.deviceId);
            assert.equal(typeof durableRows[0]?.pushEncryptionKeyEnvelope, "string");
            assert.notEqual(
                durableRows[0]?.pushEncryptionKeyEnvelope,
                rotatedV3PushEncryptionKey,
                "the rotated V3 key stays in its encrypted envelope"
            );
            assert.equal(
                String(durableRows[0]?.pushEncryptionKeyEnvelope).includes(rotatedV3PushEncryptionKey),
                false,
                "the durable envelope exposes no V3 key substring"
            );
            assert.equal(
                String(durableRows[0]?.pushEncryptionKeyEnvelope).includes(v3PushEncryptionKey),
                false,
                "the previous V3 key is absent from current server custody"
            );
            assert.equal(
                String(durableRows[0]?.pushEncryptionKeyEnvelope).includes(legacyPushEncryptionKey),
                false,
                "the superseded V2 key is absent from the durable V3 row"
            );
            assert.deepEqual(JSON.parse(durableRows[0]!.registration), {
                token: inertPushToken,
                pushEncryptionKeyVersion: 2,
                pushEncryptionRotationId: rotationId,
                pushEncryptionPreviousKeyExpiresAt: v3RotationEnvelope.data.pushEncryptionPreviousKeyExpiresAt
            });
        } finally {
            configDatabase.close();
        }

        deviceSocket = await connectSocketWithAuth(host, { token: issuedToken });
        assert.equal(deviceSocket.connected, true, "the issued bearer opens a real scoped Socket.IO connection");
        const scopedInfoResponse = await host.fetch(
            "/api/v1/server/info",
            {
                headers: { authorization: `Bearer ${issuedToken}` }
            },
            "none"
        );
        assert.equal(scopedInfoResponse.status, 200);
        const scopedInfoEnvelope = await scopedInfoResponse.json();
        assert.deepEqual(
            await callSocket(deviceSocket, {
                name: "server-info",
                method: "GET",
                path: "/api/v1/server/info"
            }),
            scopedInfoEnvelope,
            "the real device socket can invoke an operation granted by server:read"
        );

        for (const path of ["/api/v1/config", "/api/v1/config/snapshot"] as const) {
            const deniedConfigRead = await host.fetch(
                path,
                { headers: { authorization: `Bearer ${issuedToken}` } },
                "none"
            );
            assert.equal(deniedConfigRead.status, 403, `${path} stays outside normal device authority`);
            assert.deepEqual(await deniedConfigRead.json(), {
                status: 403,
                message: "Forbidden",
                error: {
                    type: "insufficient_scope",
                    message: "device credential does not permit this operation"
                }
            });
        }

        compatibilitySocket = await connectSocket(host);
        dashboardSocket = await connectDashboardSocket(host);
        const undeliveredConfigEvents: string[] = [];
        const onDeviceConfigSnapshot = (): void => {
            undeliveredConfigEvents.push("device");
        };
        const onSharedPasswordConfigSnapshot = (): void => {
            undeliveredConfigEvents.push("shared password");
        };
        deviceSocket.on("config-snapshot", onDeviceConfigSnapshot);
        compatibilitySocket.on("config-snapshot", onSharedPasswordConfigSnapshot);
        const dashboardConfigSnapshot = nextSocketEvent(dashboardSocket, "config-snapshot");
        const configMutation = await host.fetch(
            AdminDashboardOperations.updateConfig.path,
            {
                method: AdminDashboardOperations.updateConfig.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ startMinimized: true })
            },
            "local-admin"
        );
        assert.equal(configMutation.status, 200);
        const snapshot = (await dashboardConfigSnapshot) as { config: { startMinimized?: boolean } };
        assert.equal(snapshot.config.startMinimized, true, "the dashboard's socket receives the committed config");
        // The server sent the snapshot before it answers these calls, and each connection keeps its
        // order, so a snapshot sent to either socket would have arrived before its answer.
        for (const socket of [compatibilitySocket, deviceSocket]) {
            await callSocket(socket, { name: "server-info", method: "GET", path: "/api/v1/server/info" });
        }
        deviceSocket.off("config-snapshot", onDeviceConfigSnapshot);
        compatibilitySocket.off("config-snapshot", onSharedPasswordConfigSnapshot);
        assert.deepEqual(
            undeliveredConfigEvents,
            [],
            "config snapshots reach only the dashboard's socket, never the shared password or a device"
        );

        // The other dashboard-only events take the same path. Firebase setup progress names the
        // Google Cloud project and Message Backup status says when backups run and how much they copy.
        const undeliveredDashboardEvents: string[] = [];
        const dashboardEventWatchers = [
            AdminDashboardEvents.firebaseSetupStatus.name,
            AdminDashboardEvents.messageBackupStatus.name
        ].flatMap(event => [
            {
                socket: deviceSocket!,
                event,
                listener: (): void => {
                    undeliveredDashboardEvents.push(`device: ${event}`);
                }
            },
            {
                socket: compatibilitySocket!,
                event,
                listener: (): void => {
                    undeliveredDashboardEvents.push(`shared password: ${event}`);
                }
            }
        ]);
        for (const { socket, event, listener } of dashboardEventWatchers) socket.on(event, listener);

        // Starting setup with a saved OAuth client reports "awaiting-consent" without any network call.
        const dashboardSetupStatus = nextSocketEvent(dashboardSocket, AdminDashboardEvents.firebaseSetupStatus.name);
        const saveOAuthClient = await host.fetch(
            AdminDashboardOperations.setFcmOAuthClient.path,
            {
                method: AdminDashboardOperations.setFcmOAuthClient.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ clientId: "dashboard-room.apps.googleusercontent.com" })
            },
            "local-admin"
        );
        assert.equal(saveOAuthClient.status, 200);
        const startSetup = await host.fetch(
            AdminDashboardOperations.startFirebaseSetup.path,
            {
                method: AdminDashboardOperations.startFirebaseSetup.method,
                headers: { "content-type": "application/json" },
                body: "{}"
            },
            "local-admin"
        );
        assert.equal(startSetup.status, 200);
        assert.deepEqual(await dashboardSetupStatus, { status: "awaiting-consent" });

        // A backup run with no folder chosen reports "running" and then "failed".
        const dashboardBackupStates: unknown[] = [];
        const dashboardBackupFinished = new Promise<void>((resolve, reject) => {
            const event = AdminDashboardEvents.messageBackupStatus.name;
            const cleanup = (): void => {
                clearTimeout(timeout);
                dashboardSocket?.off(event, onStatus);
            };
            const onStatus = (data: unknown): void => {
                const state = (data as { state?: unknown }).state;
                dashboardBackupStates.push(state);
                if (state !== "running") {
                    cleanup();
                    resolve();
                }
            };
            const timeout = setTimeout(() => {
                cleanup();
                reject(new Error("the dashboard's socket did not see the backup run end"));
            }, 10_000);
            dashboardSocket!.on(event, onStatus);
        });
        void dashboardBackupFinished.catch(() => undefined);
        const backupConfig = (messageBackupEnabled: boolean) =>
            host!.fetch(
                AdminDashboardOperations.updateConfig.path,
                {
                    method: AdminDashboardOperations.updateConfig.method,
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ messageBackupEnabled })
                },
                "local-admin"
            );
        assert.equal((await backupConfig(true)).status, 200);
        const backupRun = await host.fetch(
            AdminDashboardOperations.runMessageBackupNow.path,
            { method: AdminDashboardOperations.runMessageBackupNow.method },
            "local-admin"
        );
        assert.equal(backupRun.status, 200);
        await dashboardBackupFinished;
        assert.deepEqual(dashboardBackupStates, ["running", "failed"]);
        assert.equal((await backupConfig(false)).status, 200);

        // As above: each connection keeps its order, so an event sent to either socket would have
        // arrived before its answer to this call.
        for (const socket of [compatibilitySocket, deviceSocket]) {
            await callSocket(socket, { name: "server-info", method: "GET", path: "/api/v1/server/info" });
        }
        for (const { socket, event, listener } of dashboardEventWatchers) socket.off(event, listener);
        assert.deepEqual(
            undeliveredDashboardEvents,
            [],
            "Firebase setup and backup status reach only the dashboard's socket, never the shared password or a device"
        );

        const disconnected = new Promise<string>((resolve, reject) => {
            const onDisconnect = (reason: string): void => {
                cleanup();
                resolve(reason);
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error("revoked device socket did not disconnect"));
            }, 5_000);
            const cleanup = (): void => {
                clearTimeout(timer);
                deviceSocket?.off("disconnect", onDisconnect);
            };
            cancelDisconnectWait = cleanup;
            deviceSocket!.once("disconnect", onDisconnect);
        });
        void disconnected.catch(() => undefined);

        const revokeResponse = await host.fetch(
            AdminDashboardOperations.revokeDeviceCredential.path,
            {
                method: AdminDashboardOperations.revokeDeviceCredential.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id: issuedCredential.id })
            },
            "local-admin"
        );
        assert.equal(revokeResponse.status, 200);
        assert.deepEqual(await revokeResponse.json(), {
            status: 200,
            message: "Success",
            data: {
                revoked: true,
                deviceId: issuedCredential.deviceId,
                deviceRemoved: true
            }
        });
        await disconnected;
        assert.equal(deviceSocket.connected, false);

        const devicesAfterRevoke = await host.fetch(AdminDashboardOperations.listDevices.path, {}, "local-admin");
        assert.equal(devicesAfterRevoke.status, 200);
        assert.deepEqual(
            await devicesAfterRevoke.json(),
            {
                status: 200,
                message: "Success",
                data: { devices: [] }
            },
            "revocation removes the credential-bound push row"
        );

        const rejectedTokenResponse = await host.fetch(
            "/api/v1/server/info",
            {
                headers: { authorization: `Bearer ${issuedToken}` }
            },
            "none"
        );
        assert.equal(rejectedTokenResponse.status, 401);
        assert.deepEqual(
            await rejectedTokenResponse.json(),
            {
                status: 401,
                message: "Unauthorized"
            },
            "the revoked one-time bearer cannot authenticate again"
        );

        const claimantIssueResponse = await host.fetch(
            AdminDashboardOperations.issueDeviceCredential.path,
            {
                method: AdminDashboardOperations.issueDeviceCredential.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name: "Claimant phone", scopes: ["push:self"] })
            },
            "local-admin"
        );
        assert.equal(claimantIssueResponse.status, 200);
        const claimantIssue = (await claimantIssueResponse.json()) as {
            data: IssueDeviceCredentialResult;
        };
        const staleDatabase = new Database(path.join(host.userDataPath, "config.db"));
        try {
            staleDatabase
                .prepare(
                    "INSERT INTO devices " +
                        "(id, name, provider, registration, created_at, last_active_at) " +
                        "VALUES (?, ?, 'fcm', ?, ?, NULL)"
                )
                .run(
                    issuedCredential.deviceId,
                    "Restored revoked phone",
                    JSON.stringify({ token: inertPushToken }),
                    issuedCredential.createdAt
                );
        } finally {
            staleDatabase.close();
        }
        const revokedTargetClaim = await host.fetch(
            "/api/v1/devices",
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${claimantIssue.data.token}`,
                    "content-type": "application/json"
                },
                body: JSON.stringify({
                    name: "Claimant phone",
                    provider: "fcm",
                    token: inertPushToken
                })
            },
            "none"
        );
        assert.equal(revokedTargetClaim.status, 409);
        assert.deepEqual(await revokedTargetClaim.json(), {
            status: 409,
            message: "Conflict",
            error: {
                message: "push delivery target is already owned by another device",
                type: "device_target_owned",
                retryable: false
            }
        });

        const selfRevokeResponse = await host.fetch(
            "/api/v1/device-credentials/revoke-self",
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${claimantIssue.data.token}`,
                    "content-type": "application/json"
                },
                body: "{}"
            },
            "none"
        );
        assert.equal(selfRevokeResponse.status, 200);
        assert.deepEqual(await selfRevokeResponse.json(), {
            status: 200,
            message: "Success",
            data: {
                revoked: true,
                deviceId: claimantIssue.data.credential.deviceId,
                deviceRemoved: true
            }
        });
        const selfRevokedBearer = await host.fetch(
            "/api/v1/server/info",
            { headers: { authorization: `Bearer ${claimantIssue.data.token}` } },
            "none"
        );
        assert.equal(selfRevokedBearer.status, 401, "self-revocation invalidates the exact bearer before return");
    } finally {
        cancelDisconnectWait?.();
        compatibilitySocket?.disconnect();
        dashboardSocket?.disconnect();
        deviceSocket?.disconnect();
        await host?.close();
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "credential lifecycle host removes its root");
    }
});

test("the real backend closes the final five dual-transport operation residuals", async () => {
    const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const environmentOperation = AdminDashboardOperations.getEnvironment;
    const capabilityOperation = AdminDashboardOperations.getCapabilityMatrix;
    const snapshotOperation = AdminDashboardOperations.getConfigSnapshot;
    const removeDeviceOperation: OperationDescriptor = {
        name: "remove-device",
        method: "DELETE",
        path: "/api/v1/devices/:id"
    };
    const rcsReauthOperation: OperationDescriptor = {
        name: "rcs-reauth-now",
        method: "POST",
        path: "/api/v1/rcs/reauth-now"
    };
    const residualOperations: readonly OperationDescriptor[] = [
        environmentOperation,
        capabilityOperation,
        snapshotOperation,
        removeDeviceOperation,
        rcsReauthOperation
    ];
    assert.deepEqual(
        residualOperations.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path
        })),
        [
            {
                name: "admin-get-environment",
                method: "GET",
                path: "/api/v1/server/environment"
            },
            {
                name: "admin-get-capability-matrix",
                method: "GET",
                path: "/api/v1/server/capabilities"
            },
            {
                name: "get-config-snapshot",
                method: "GET",
                path: "/api/v1/config/snapshot"
            },
            {
                name: "remove-device",
                method: "DELETE",
                path: "/api/v1/devices/:id"
            },
            {
                name: "rcs-reauth-now",
                method: "POST",
                path: "/api/v1/rcs/reauth-now"
            }
        ],
        "the complete five-operation dual-transport residual set is pinned"
    );
    assert.equal(
        residualOperations.some(operation => operation.path.startsWith("/api/v1/admin/")),
        false,
        "the five socket expectations exclude every intentionally REST-only admin-prefix operation"
    );

    const capturedLogs: string[] = [];
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    let ownedRoot: string | undefined;

    try {
        host = await TestBackendHost.create({
            logger: createConsoleLogger("test02-final-dual-transport", {
                level: "trace",
                sink: (_level, line) => capturedLogs.push(line)
            })
        });
        ownedRoot = host.userDataPath;
        socket = await connectSocket(host);

        const readEnvelopes = new Map<string, unknown>();
        for (const operation of [environmentOperation, capabilityOperation]) {
            const httpEnvelope = await callHttp(host, operation);
            const socketEnvelope = await callSocket(socket, operation);
            assert.deepEqual(
                socketEnvelope,
                httpEnvelope,
                `${operation.name} returns the exact same HTTP and Socket.IO envelope`
            );
            readEnvelopes.set(operation.name, httpEnvelope);
        }
        // The configuration snapshot is dashboard-only: the shared password gets the identical 403 on
        // both transports, and the dashboard's local-admin token reads it over HTTP.
        const deniedSnapshotResponse = await host.fetch(snapshotOperation.path);
        assert.equal(deniedSnapshotResponse.status, 403, "get-config-snapshot refuses the shared password");
        const deniedSnapshotEnvelope = (await deniedSnapshotResponse.json()) as { error?: { type?: string } };
        assert.equal(deniedSnapshotEnvelope.error?.type, "dashboard_only");
        assert.deepEqual(
            await callSocket(socket, snapshotOperation),
            deniedSnapshotEnvelope,
            `${snapshotOperation.name} returns the exact same HTTP and Socket.IO envelope`
        );
        const snapshotResponse = await host.fetch(snapshotOperation.path, {}, "local-admin");
        assert.equal(snapshotResponse.status, 200, "get-config-snapshot HTTP status");
        readEnvelopes.set(snapshotOperation.name, await snapshotResponse.json());

        const environmentEnvelope = readEnvelopes.get(environmentOperation.name) as {
            status: number;
            message: string;
            data: {
                version: string;
                platform: string;
                node: string;
                findmyNeedsKeys: boolean;
                isMinMonterey: boolean;
            };
        };
        assert.equal(environmentEnvelope.status, 200);
        assert.equal(environmentEnvelope.message, "Success");
        assert.deepEqual(Object.keys(environmentEnvelope.data).sort(), [
            "findmyNeedsKeys",
            "isMinMonterey",
            "node",
            "platform",
            "version"
        ]);
        assert.ok(environmentEnvelope.data.version.length > 0);
        assert.equal(environmentEnvelope.data.platform, process.platform);
        assert.equal(environmentEnvelope.data.node, process.versions.node);
        assert.equal(typeof environmentEnvelope.data.findmyNeedsKeys, "boolean");
        assert.equal(typeof environmentEnvelope.data.isMinMonterey, "boolean");

        const capabilityEnvelope = readEnvelopes.get(capabilityOperation.name) as {
            status: number;
            message: string;
            data: {
                schemaVersion: number;
                runtime: Record<string, unknown>;
                capabilities: Array<{ id: string }>;
            };
        };
        assert.equal(capabilityEnvelope.status, 200);
        assert.equal(capabilityEnvelope.message, "Success");
        assert.equal(capabilityEnvelope.data.schemaVersion, 1);
        assert.deepEqual(capabilityEnvelope.data.runtime, {
            platform: process.platform === "darwin" ? "darwin" : "other",
            architecture: process.arch === "arm64" || process.arch === "x64" ? process.arch : "other",
            deploymentMode: "headless",
            primaryListener: "loopback",
            localAdminAvailable: true
        });
        assert.deepEqual(
            capabilityEnvelope.data.capabilities.map(capability => capability.id),
            ADMIN_CAPABILITY_DEFINITIONS.map(capability => capability.id),
            "the complete ordered capability catalog crosses both adapters"
        );

        const snapshotEnvelope = readEnvelopes.get(snapshotOperation.name) as {
            status: number;
            message: string;
            data: {
                authority: { generation: string; revision: number };
                config: Record<string, unknown>;
            };
        };
        assert.equal(snapshotEnvelope.status, 200);
        assert.equal(snapshotEnvelope.message, "Success");
        assert.match(snapshotEnvelope.data.authority.generation, uuidV4Pattern);
        const normalizedAuthority = {
            ...snapshotEnvelope.data.authority,
            generation: "<boot-random-generation>"
        };
        assert.deepEqual(
            normalizedAuthority,
            {
                generation: "<boot-random-generation>",
                revision: 0
            },
            "only the boot-random authority generation is normalized"
        );
        assert.equal(snapshotEnvelope.data.config.setupState, "required");
        assert.equal(snapshotEnvelope.data.config.socketPort, 1234);
        assert.equal(snapshotEnvelope.data.config.rcsEnabled, false);
        assert.equal(Object.hasOwn(snapshotEnvelope.data.config, "password"), false);
        assert.equal(Object.hasOwn(snapshotEnvelope.data.config, "cloudflareDdnsApiToken"), false);
        assert.equal(Object.hasOwn(snapshotEnvelope.data.config, "messageBackupSmbPassword"), false);

        const inertTargets = ["test02-final-http-inert-push-target", "test02-final-socket-inert-push-target"] as const;
        const registerInertDevice = async (name: string, token: string): Promise<string> => {
            const response = await host!.fetch("/api/v1/devices", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name, provider: "fcm", token })
            });
            assert.equal(response.status, 200);
            const envelope = (await response.json()) as {
                status: number;
                message: string;
                data: { id: string };
            };
            assert.equal(envelope.status, 200);
            assert.equal(envelope.message, "Success");
            assert.match(envelope.data.id, uuidV4Pattern);
            return envelope.data.id;
        };
        const httpDeviceId = await registerInertDevice("TEST-02 HTTP inert device", inertTargets[0]);
        const socketDeviceId = await registerInertDevice("TEST-02 Socket inert device", inertTargets[1]);
        assert.notEqual(httpDeviceId, socketDeviceId);

        const seededDeviceResponse = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(seededDeviceResponse.status, 200);
        const seededDeviceEnvelope = (await seededDeviceResponse.json()) as {
            data: { devices: Array<Record<string, unknown>> };
        };
        assert.equal(seededDeviceEnvelope.data.devices.length, 2);
        assert.deepEqual(
            new Set(seededDeviceEnvelope.data.devices.map(device => device.id)),
            new Set([httpDeviceId, socketDeviceId])
        );
        for (const inertTarget of inertTargets) {
            assert.equal(JSON.stringify(seededDeviceEnvelope).includes(inertTarget), false);
        }

        const removePath = removeDeviceOperation.path.replace(":id", encodeURIComponent(httpDeviceId));
        const httpRemoveResponse = await host.fetch(removePath, { method: removeDeviceOperation.method });
        assert.equal(httpRemoveResponse.status, 200);
        const httpRemoveEnvelope = await httpRemoveResponse.json();
        assert.deepEqual(httpRemoveEnvelope, {
            status: 200,
            message: "Success",
            data: { removed: httpDeviceId }
        });
        const devicesAfterHttpRemove = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(devicesAfterHttpRemove.status, 200);
        const devicesAfterHttpEnvelope = (await devicesAfterHttpRemove.json()) as {
            data: { devices: Array<Record<string, unknown>> };
        };
        assert.deepEqual(
            devicesAfterHttpEnvelope.data.devices.map(device => device.id),
            [socketDeviceId],
            "HTTP removes its existing row while leaving the Socket.IO fixture row"
        );

        const socketRemoveEnvelope = await callSocket(socket, removeDeviceOperation, { id: socketDeviceId });
        assert.deepEqual(socketRemoveEnvelope, {
            status: 200,
            message: "Success",
            data: { removed: socketDeviceId }
        });
        const normalizeRemovedId = (envelope: unknown): unknown => {
            const value = structuredClone(envelope) as { data: { removed: string } };
            value.data.removed = "<existing-device-id>";
            return value;
        };
        assert.deepEqual(
            normalizeRemovedId(socketRemoveEnvelope),
            normalizeRemovedId(httpRemoveEnvelope),
            "remove-device is exact over both adapters after normalizing their distinct existing rows"
        );
        const devicesAfterRemove = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(devicesAfterRemove.status, 200);
        assert.deepEqual(
            await devicesAfterRemove.json(),
            {
                status: 200,
                message: "Success",
                data: { devices: [] }
            },
            "both isolated inert push rows are removed without contacting a provider"
        );
        for (const inertTarget of inertTargets) {
            assert.equal(capturedLogs.join("\n").includes(inertTarget), false, "device tokens stay out of logs");
        }

        assert.equal(snapshotEnvelope.data.config.rcsEnabled, false, "the RCS bridge remains disabled");
        const logBoundary = capturedLogs.length;
        const httpRcsResponse = await host.fetch(rcsReauthOperation.path, {
            method: rcsReauthOperation.method,
            headers: { "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(httpRcsResponse.status, 503);
        const httpRcsEnvelope = await httpRcsResponse.json();
        const socketRcsEnvelope = await callSocket(socket, rcsReauthOperation, {});
        const expectedRcsEnvelope = {
            status: 503,
            message: "Service Unavailable",
            error: {
                message: "The RCS bridge is temporarily unavailable. Try again in a moment.",
                type: "rcs_unavailable",
                retryable: true
            }
        };
        assert.deepEqual(httpRcsEnvelope, expectedRcsEnvelope);
        assert.deepEqual(socketRcsEnvelope, expectedRcsEnvelope);
        assert.deepEqual(socketRcsEnvelope, httpRcsEnvelope, "disabled RCS reauth is exact over both adapters");
        assert.doesNotMatch(
            capturedLogs.slice(logBoundary).join("\n"),
            /Firefox cookie scan complete|applying fresh cookies|reauth-cookies/,
            "disabled reauthentication emits no cookie-scan or sidecar-work log marker"
        );
    } finally {
        socket?.disconnect();
        await host?.close();
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "final dual-transport host removes its root");
    }
});

test("the real backend covers the six remaining Socket.IO operation residuals safely", async () => {
    const pingOperation: OperationDescriptor = {
        name: "ping",
        method: "GET",
        path: "/api/v1/ping"
    };
    const registerDeviceOperation: OperationDescriptor = {
        name: "register-device",
        method: "POST",
        path: "/api/v1/devices"
    };
    const testNotificationOperation = AdminDashboardOperations.sendTestNotification;
    const downloadGrantOperation: OperationDescriptor = {
        name: "create-download-grant",
        method: "POST",
        path: "/api/v1/download-grants"
    };
    const runtimeIdentityOperation = AdminDashboardOperations.getRuntimeIdentity;
    const rcsReauthCookiesOperation = AdminDashboardOperations.reauthRcsCookies;
    const residualOperations: readonly OperationDescriptor[] = [
        pingOperation,
        registerDeviceOperation,
        testNotificationOperation,
        downloadGrantOperation,
        runtimeIdentityOperation,
        rcsReauthCookiesOperation
    ];
    assert.deepEqual(
        residualOperations.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path
        })),
        [
            { name: "ping", method: "GET", path: "/api/v1/ping" },
            { name: "register-device", method: "POST", path: "/api/v1/devices" },
            {
                name: "admin-send-test-notification",
                method: "POST",
                path: "/api/v1/devices/test-notification"
            },
            {
                name: "create-download-grant",
                method: "POST",
                path: "/api/v1/download-grants"
            },
            {
                name: "admin-get-runtime-identity",
                method: "GET",
                path: "/api/v1/system/identity"
            },
            {
                name: "rcs-reauth-cookies",
                method: "POST",
                path: "/api/v1/rcs/reauth-cookies"
            }
        ],
        "the independently derived six-name Socket.IO residual is pinned to production descriptors"
    );
    assert.equal(
        residualOperations.some(operation => operation.path.startsWith("/api/v1/admin/")),
        false,
        "none is excluded by the intentional REST-only admin prefix"
    );

    const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const adminOnlyDenied = {
        status: 403,
        message: "Forbidden",
        error: {
            type: "admin_only",
            message: "admin operation requires local access"
        }
    };
    const grantContactId = "test02-download-grant-contact";
    const avatarBytes = Buffer.from("synthetic-contact-avatar");
    const capturedLogs: string[] = [];
    let fcmProviderCalls = 0;
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    let ownedRoot: string | undefined;

    try {
        host = await TestBackendHost.create({
            contacts: [
                {
                    ...contact(grantContactId, "Grant Contact", "grant-contact@example.test"),
                    hasAvatar: true,
                    avatarEtag: "synthetic-avatar-etag"
                }
            ],
            avatars: { [grantContactId]: avatarBytes },
            fcmFetch: async () => {
                fcmProviderCalls += 1;
                throw new Error("the residual test must not contact FCM");
            },
            logger: createConsoleLogger("test02-six-socket-residuals", {
                level: "trace",
                sink: (_level, line) => capturedLogs.push(line)
            })
        });
        ownedRoot = host.userDataPath;
        socket = await connectSocket(host);

        const publicPingResponse = await host.fetch(pingOperation.path, { method: pingOperation.method }, "none");
        assert.equal(publicPingResponse.status, 200);
        const publicPingEnvelope = await publicPingResponse.json();
        const socketPingEnvelope = await callSocket(socket, pingOperation);
        assert.deepEqual(publicPingEnvelope, {
            status: 200,
            message: "Success",
            data: { pong: true }
        });
        assert.deepEqual(socketPingEnvelope, publicPingEnvelope, "ping is exact over public HTTP and Socket.IO");

        const passwordNotificationResponse = await host.fetch(testNotificationOperation.path, {
            method: testNotificationOperation.method
        });
        assert.equal(passwordNotificationResponse.status, 403);
        const passwordNotificationEnvelope = await passwordNotificationResponse.json();
        const socketNotificationEnvelope = await callSocket(socket, testNotificationOperation);
        assert.deepEqual(passwordNotificationEnvelope, adminOnlyDenied);
        assert.deepEqual(
            socketNotificationEnvelope,
            passwordNotificationEnvelope,
            "test notification has the same local-admin denial over password HTTP and Socket.IO"
        );

        const localNotificationResponse = await host.fetch(
            testNotificationOperation.path,
            { method: testNotificationOperation.method },
            "local-admin"
        );
        assert.equal(localNotificationResponse.status, 200);
        assert.deepEqual(
            await localNotificationResponse.json(),
            {
                status: 200,
                message: "Success",
                data: { total: 0, sent: 0, failed: 0, configured: false }
            },
            "the local-admin success contract remains safe with an empty isolated registry"
        );
        assert.equal(fcmProviderCalls, 0, "no notification request reaches the injected provider transport");

        const httpIdentityEnvelope = await callHttp(host, runtimeIdentityOperation);
        const socketIdentityEnvelope = await callSocket(socket, runtimeIdentityOperation);
        assert.deepEqual(
            httpIdentityEnvelope,
            {
                status: 200,
                message: "Success",
                data: {
                    computerId: os.hostname(),
                    imessageAccount: { status: "unavailable" }
                }
            },
            "runtime identity reads only the hostname and isolated degraded chat database"
        );
        assert.deepEqual(
            socketIdentityEnvelope,
            httpIdentityEnvelope,
            "runtime identity is exact over HTTP and Socket.IO"
        );

        const grantInput = { target: "contact-avatar", resourceId: grantContactId };
        const httpGrantResponse = await host.fetch(downloadGrantOperation.path, {
            method: downloadGrantOperation.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(grantInput)
        });
        assert.equal(httpGrantResponse.status, 200);
        assert.equal(httpGrantResponse.headers.get("cache-control"), "no-store");
        assert.equal(httpGrantResponse.headers.get("referrer-policy"), "no-referrer");
        const httpGrantEnvelope = await httpGrantResponse.json();
        const socketGrantEnvelope = await callSocket(socket, downloadGrantOperation, grantInput);
        type GrantEnvelope = {
            status: number;
            message: string;
            data: { url: string; expiresAt: number };
        };
        const inspectGrant = (
            value: unknown
        ): {
            raw: GrantEnvelope;
            token: string;
            normalized: unknown;
        } => {
            const envelope = value as GrantEnvelope;
            assert.equal(envelope.status, 200);
            assert.equal(envelope.message, "Success");
            assert.ok(envelope.data.url.startsWith("/"), "download grants remain same-origin relative URLs");
            const parsed = new URL(envelope.data.url, host!.baseUrl);
            assert.equal(parsed.pathname, `/api/v1/contact/${grantContactId}/avatar`);
            assert.deepEqual([...parsed.searchParams.keys()], ["downloadGrant"]);
            const token = parsed.searchParams.get("downloadGrant");
            assert.ok(token);
            const tokenMatch = /^1\.([1-9][0-9]{0,10})\.([A-Za-z0-9_-]{43})$/.exec(token);
            assert.ok(tokenMatch, "the grant is a versioned expiry plus a fixed-size signature");
            assert.equal(envelope.data.expiresAt, Number(tokenMatch[1]) * 1_000);
            return {
                raw: envelope,
                token,
                normalized: {
                    status: envelope.status,
                    message: envelope.message,
                    data: {
                        url: `${parsed.pathname}?downloadGrant=<signed-grant>`,
                        expiresAt: "<short-lived-expiry>"
                    }
                }
            };
        };
        const httpGrant = inspectGrant(httpGrantEnvelope);
        const socketGrant = inspectGrant(socketGrantEnvelope);
        assert.deepEqual(
            socketGrant.normalized,
            httpGrant.normalized,
            "download-grant envelopes match after normalizing only their time-bound authority"
        );
        for (const grant of [httpGrant, socketGrant]) {
            const avatarResponse = await host.fetch(grant.raw.data.url, {}, "none");
            assert.equal(avatarResponse.status, 200, "each minted grant authenticates its exact avatar resource");
            assert.deepEqual(Buffer.from(await avatarResponse.arrayBuffer()), avatarBytes);
        }

        const deviceTokens = ["test02-six-http-inert-device-token", "test02-six-socket-inert-device-token"] as const;
        const httpRegistrationEnvelope = (await callHttp(host, registerDeviceOperation, {
            name: "TEST-02 HTTP inert device",
            provider: "fcm",
            token: deviceTokens[0]
        })) as { status: number; message: string; data: { id: string } };
        const socketRegistrationEnvelope = (await callSocket(socket, registerDeviceOperation, {
            name: "TEST-02 Socket inert device",
            provider: "fcm",
            token: deviceTokens[1]
        })) as { status: number; message: string; data: { id: string } };
        for (const envelope of [httpRegistrationEnvelope, socketRegistrationEnvelope]) {
            assert.equal(envelope.status, 200);
            assert.equal(envelope.message, "Success");
            assert.match(envelope.data.id, uuidV4Pattern);
        }
        assert.notEqual(httpRegistrationEnvelope.data.id, socketRegistrationEnvelope.data.id);
        const normalizeRegistration = (envelope: typeof httpRegistrationEnvelope): unknown => ({
            ...envelope,
            data: { id: "<generated-device-id>" }
        });
        assert.deepEqual(
            normalizeRegistration(socketRegistrationEnvelope),
            normalizeRegistration(httpRegistrationEnvelope),
            "register-device is exact after normalizing only independently generated IDs"
        );
        const registeredDevicesResponse = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(registeredDevicesResponse.status, 200);
        const registeredDevicesEnvelope = (await registeredDevicesResponse.json()) as {
            data: { devices: Array<{ id: string }> };
        };
        assert.deepEqual(
            new Set(registeredDevicesEnvelope.data.devices.map(device => device.id)),
            new Set([httpRegistrationEnvelope.data.id, socketRegistrationEnvelope.data.id]),
            "both transports persist their distinct isolated device row"
        );
        for (const token of deviceTokens) {
            assert.equal(JSON.stringify(registeredDevicesEnvelope).includes(token), false);
        }
        assert.equal(fcmProviderCalls, 0, "device registration performs no provider delivery work");

        const configBeforeRcsResponse = await host.fetch(AdminDashboardOperations.getConfig.path, {}, "local-admin");
        assert.equal(configBeforeRcsResponse.status, 200);
        const configBeforeRcsEnvelope = (await configBeforeRcsResponse.json()) as {
            data: { rcsEnabled: boolean };
        };
        assert.equal(configBeforeRcsEnvelope.data.rcsEnabled, false, "the isolated RCS bridge is disabled");
        const cookieCanary = "SID=PRIVATE_TEST02_RCS_COOKIE; HSID=PRIVATE_TEST02_RCS_COOKIE";
        const rcsInput = { cookies: cookieCanary };
        const passwordRcsResponse = await host.fetch(rcsReauthCookiesOperation.path, {
            method: rcsReauthCookiesOperation.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(rcsInput)
        });
        assert.equal(passwordRcsResponse.status, 403);
        const passwordRcsEnvelope = await passwordRcsResponse.json();
        const socketRcsEnvelope = await callSocket(socket, rcsReauthCookiesOperation, rcsInput);
        assert.deepEqual(passwordRcsEnvelope, adminOnlyDenied);
        assert.deepEqual(
            socketRcsEnvelope,
            passwordRcsEnvelope,
            "caller-supplied cookie reauthentication is local-admin-only on both public transports"
        );

        const rcsLogBoundary = capturedLogs.length;
        const localRcsResponse = await host.fetch(
            rcsReauthCookiesOperation.path,
            {
                method: rcsReauthCookiesOperation.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(rcsInput)
            },
            "local-admin"
        );
        assert.equal(localRcsResponse.status, 503);
        assert.deepEqual(
            await localRcsResponse.json(),
            {
                status: 503,
                message: "Service Unavailable",
                error: {
                    message: "The RCS bridge is temporarily unavailable. Try again in a moment.",
                    type: "rcs_unavailable",
                    retryable: true
                }
            },
            "disabled RCS fails closed before staging or sending caller-owned cookies"
        );
        assert.doesNotMatch(
            capturedLogs.slice(rcsLogBoundary).join("\n"),
            /applying fresh cookies|sidecar.*reauth/i,
            "disabled RCS emits no live-sidecar work marker"
        );

        const privateLogCanaries = [cookieCanary, ...deviceTokens, httpGrant.token, socketGrant.token];
        for (const canary of privateLogCanaries) {
            assert.equal(capturedLogs.join("\n").includes(canary), false, "private operation input stays out of logs");
        }
    } finally {
        socket?.disconnect();
        await host?.close();
        if (ownedRoot) assert.equal(fs.existsSync(ownedRoot), false, "six-residual host removes its isolated root");
    }
});

test("the real backend keeps Alerts envelopes equivalent over HTTP and Socket.IO", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);

        const cases = [
            {
                operation: AdminDashboardOperations.listAlerts,
                expected: { status: 200, message: "Success", data: { alerts: [] } }
            },
            {
                operation: AdminDashboardOperations.markAlertsAsRead,
                input: { ids: [] },
                expected: { status: 200, message: "Success", data: { updated: 0 } }
            },
            {
                operation: AdminDashboardOperations.clearAlerts,
                expected: { status: 200, message: "Success", data: { removed: 0 } }
            }
        ] as const;

        for (const scenario of cases) {
            const input = "input" in scenario ? scenario.input : undefined;
            const httpEnvelope = await callHttp(host, scenario.operation, input);
            const socketEnvelope = await callSocket(socket, scenario.operation, input ?? {});
            assert.deepEqual(httpEnvelope, scenario.expected, `${scenario.operation.name} HTTP envelope`);
            assert.deepEqual(
                socketEnvelope,
                httpEnvelope,
                `${scenario.operation.name} must return the same envelope over both transports`
            );
        }

        const finalHttp = await callHttp(host, AdminDashboardOperations.listAlerts);
        const finalSocket = await callSocket(socket, AdminDashboardOperations.listAlerts);
        assert.deepEqual(finalSocket, finalHttp);
        assert.deepEqual(finalHttp, { status: 200, message: "Success", data: { alerts: [] } });
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend keeps fresh-install notification statuses exact across supported transports", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);
        const publicEnvelopes: unknown[] = [];
        const dualTransportScenarios = [
            {
                operation: AdminDashboardOperations.getFcmStatus,
                expected: {
                    configured: false,
                    projectId: null,
                    clientEmail: null,
                    oauthClientConfigured: false
                }
            },
            {
                operation: AdminDashboardOperations.getWebPushStatus,
                expected: {
                    publicKey: null,
                    enabled: false,
                    configured: false,
                    subject: ""
                }
            }
        ] as const;

        for (const scenario of dualTransportScenarios) {
            const denied = await host.fetch(scenario.operation.path, { method: scenario.operation.method }, "none");
            assert.equal(denied.status, 401, `${scenario.operation.name} rejects anonymous HTTP`);

            const httpEnvelope = await callHttp(host, scenario.operation);
            const socketEnvelope = await callSocket(socket, scenario.operation);
            assert.deepEqual(
                httpEnvelope,
                {
                    status: 200,
                    message: "Success",
                    data: scenario.expected
                },
                `${scenario.operation.name} HTTP envelope`
            );
            assert.deepEqual(
                socketEnvelope,
                httpEnvelope,
                `${scenario.operation.name} must return the same envelope over both transports`
            );
            publicEnvelopes.push(httpEnvelope, socketEnvelope);
        }

        const firebaseSetupOperation = AdminDashboardOperations.getFirebaseSetupStatus;
        const deniedFirebaseSetup = await host.fetch(
            firebaseSetupOperation.path,
            { method: firebaseSetupOperation.method },
            "none"
        );
        assert.equal(deniedFirebaseSetup.status, 401, "Firebase Setup status rejects anonymous HTTP");
        const firebaseSetupEnvelope = await callHttp(host, firebaseSetupOperation);
        assert.deepEqual(firebaseSetupEnvelope, {
            status: 200,
            message: "Success",
            data: { status: "idle" }
        });
        publicEnvelopes.push(firebaseSetupEnvelope);

        const publicText = JSON.stringify(publicEnvelopes);
        assert.equal(publicText.includes(host.password), false, "status envelopes omit the password");
        assert.equal(publicText.includes(host.localAuthToken), false, "status envelopes omit the local-admin token");
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend keeps FCM writes local-admin-only and never echoes the in-memory secret", async () => {
    let host: TestBackendHost | null = null;
    try {
        host = await TestBackendHost.create();
        const serviceAccount = {
            projectId: "host-fcm-project",
            clientEmail: "firebase-adminsdk@host-fcm-project.iam.gserviceaccount.com",
            privateKey: "HOST_FCM_PRIVATE_KEY_NEVER_ECHOED"
        };

        const anonymousStatus = await host.fetch(AdminDashboardOperations.getFirebaseSetupStatus.path, {}, "none");
        assert.equal(anonymousStatus.status, 401);
        assert.deepEqual(await callHttp(host, AdminDashboardOperations.getFirebaseSetupStatus), {
            status: 200,
            message: "Success",
            data: { status: "idle" }
        });

        const passwordWrites = [
            {
                operation: AdminDashboardOperations.setFcmServiceAccount,
                input: serviceAccount
            },
            {
                operation: AdminDashboardOperations.clearFcmServiceAccount,
                input: undefined
            },
            {
                operation: AdminDashboardOperations.setFcmOAuthClient,
                input: { clientId: "host-fcm-client" }
            },
            {
                operation: AdminDashboardOperations.startFirebaseSetup,
                input: {}
            }
        ] as const;
        for (const { operation, input } of passwordWrites) {
            const init: RequestInit = { method: operation.method };
            if (input !== undefined) {
                init.headers = { "content-type": "application/json" };
                init.body = JSON.stringify(input);
            }
            const response = await host.fetch(operation.path, init);
            assert.equal(response.status, 403, `${operation.name} requires local-admin trust`);
        }

        const saved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(serviceAccount)
            },
            "local-admin"
        );
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.deepEqual(JSON.parse(savedText), {
            status: 200,
            message: "Success",
            data: {
                success: true,
                projectId: serviceAccount.projectId,
                clientEmail: serviceAccount.clientEmail
            }
        });
        assert.equal(savedText.includes(serviceAccount.privateKey), false, "the private key is never echoed");
        assert.doesNotMatch(savedText, /privateKey|private_key/i);

        assert.deepEqual(await callHttp(host, AdminDashboardOperations.getFcmStatus), {
            status: 200,
            message: "Success",
            data: {
                configured: true,
                projectId: serviceAccount.projectId,
                clientEmail: serviceAccount.clientEmail,
                oauthClientConfigured: false
            }
        });

        const cleared = await host.fetch(
            AdminDashboardOperations.clearFcmServiceAccount.path,
            { method: AdminDashboardOperations.clearFcmServiceAccount.method },
            "local-admin"
        );
        assert.equal(cleared.status, 200);
        const clearedText = await cleared.text();
        assert.deepEqual(JSON.parse(clearedText), {
            status: 200,
            message: "Success",
            data: { success: true }
        });
        assert.equal(clearedText.includes(serviceAccount.privateKey), false);
        assert.doesNotMatch(clearedText, /privateKey|private_key/i);
        assert.deepEqual(await callHttp(host, AdminDashboardOperations.getFcmStatus), {
            status: 200,
            message: "Success",
            data: {
                configured: false,
                projectId: null,
                clientEmail: null,
                oauthClientConfigured: false
            }
        });
    } finally {
        await host?.close();
    }
});

test("the real test host retains injected Firebase setup transport across reset", async () => {
    let host: TestBackendHost | null = null;
    const port = await availableLoopbackPort();
    const projectId = "host-firebase-setup-project";
    const accountId = "HOST_FIREBASE_SETUP_ACCOUNT";
    const clientId = "host-firebase-setup-client.apps.googleusercontent.com";
    const clientSecret = "HOST_FIREBASE_SETUP_CLIENT_SECRET_NEVER_ECHOED";
    const authorizationCode = "HOST_FIREBASE_SETUP_CODE_NEVER_ECHOED";
    const accessToken = "HOST_FIREBASE_SETUP_ACCESS_TOKEN_NEVER_ECHOED";
    const privateKey = "HOST_FIREBASE_SETUP_PRIVATE_KEY_NEVER_ECHOED";
    const clientEmail = `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`;
    const serviceAccount = {
        project_id: projectId,
        client_email: clientEmail,
        private_key: privateKey
    };
    const providerRequests: string[] = [];
    const responseTexts: string[] = [];
    let oauthRequestMatched = false;
    let authorizedProviderRequests = 0;

    try {
        host = await TestBackendHost.create({
            port,
            firebaseSetupFetch: async (url, init) => {
                providerRequests.push(`${init.method} ${url}`);
                let body: unknown = {};
                if (url === "https://oauth2.googleapis.com/token") {
                    const form = new URLSearchParams(init.body);
                    oauthRequestMatched =
                        form.get("grant_type") === "authorization_code" &&
                        form.get("client_id") === clientId &&
                        form.get("client_secret") === clientSecret &&
                        form.get("code") === authorizationCode &&
                        Boolean(form.get("code_verifier"));
                    body = { access_token: accessToken };
                } else {
                    if (init.headers.Authorization === `Bearer ${accessToken}`) authorizedProviderRequests += 1;
                    if (url.includes("cloudresourcemanager.googleapis.com/v1/projects?filter=")) {
                        body = { projects: [{ projectId, name: "Gator", lifecycleState: "ACTIVE" }] };
                    } else if (url.endsWith(":enable")) {
                        const service = url.split("/services/")[1]?.replace(":enable", "") ?? "unknown";
                        body = { name: `operations/enable-${service.replaceAll(".", "-")}` };
                    } else if (url.endsWith(":addFirebase")) {
                        body = { name: "operations/add-firebase" };
                    } else if (url.includes("/operations/")) {
                        body = { name: url.split("/v1/")[1] ?? url.split("/v1beta1/")[1], done: true, response: {} };
                    } else if (url.endsWith(`/projects/${projectId}/serviceAccounts`)) {
                        body = { accounts: [{ displayName: "firebase-adminsdk-host", uniqueId: accountId }] };
                    } else if (url.endsWith(`/serviceAccounts/${accountId}/keys`)) {
                        body = { privateKeyData: Buffer.from(JSON.stringify(serviceAccount)).toString("base64") };
                    }
                }
                return new Response(JSON.stringify(body), {
                    status: 200,
                    headers: { "content-type": "application/json" }
                });
            }
        });
        assert.deepEqual(providerRequests, [], "boot performs no automatic Firebase provider work");

        const originalRoot = host.userDataPath;
        await host.reset();
        assert.equal(fs.existsSync(originalRoot), false, "reset removes the previous isolated host root");
        assert.equal(host.port, port, "reset keeps the configured OAuth callback listener");
        assert.deepEqual(providerRequests, [], "reset preserves the adapter without invoking it");

        const saveClient = await host.fetch(
            AdminDashboardOperations.setFcmOAuthClient.path,
            {
                method: AdminDashboardOperations.setFcmOAuthClient.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ clientId, clientSecret })
            },
            "local-admin"
        );
        assert.equal(saveClient.status, 200);
        responseTexts.push(await saveClient.text());
        assert.deepEqual(providerRequests, [], "saving the OAuth client performs no provider request");

        const startSetup = await host.fetch(
            AdminDashboardOperations.startFirebaseSetup.path,
            {
                method: AdminDashboardOperations.startFirebaseSetup.method,
                headers: { "content-type": "application/json" },
                body: "{}"
            },
            "local-admin"
        );
        assert.equal(startSetup.status, 200);
        const startText = await startSetup.text();
        responseTexts.push(startText);
        const startEnvelope = JSON.parse(startText) as { data: { success: boolean; url: string } };
        assert.equal(startEnvelope.data.success, true);
        const consentUrl = new URL(startEnvelope.data.url);
        assert.equal(
            consentUrl.searchParams.get("redirect_uri"),
            `${host.baseUrl}/oauth/callback`,
            "the provider returns to the live loopback listener"
        );
        const state = consentUrl.searchParams.get("state");
        assert.ok(state, "the accepted setup owns one OAuth state token");
        assert.deepEqual(providerRequests, [], "consent creation remains local until the callback is accepted");

        const callback = await host.fetch(
            `/oauth/callback?${new URLSearchParams({ code: authorizationCode, state })}`,
            {},
            "none"
        );
        assert.equal(callback.status, 200);
        responseTexts.push(await callback.text());

        const deadline = Date.now() + 5_000;
        let setupStatus: Record<string, unknown> | undefined;
        while (Date.now() < deadline) {
            const statusResponse = await host.fetch(AdminDashboardOperations.getFirebaseSetupStatus.path);
            assert.equal(statusResponse.status, 200);
            const statusText = await statusResponse.text();
            responseTexts.push(statusText);
            setupStatus = (JSON.parse(statusText) as { data: Record<string, unknown> }).data;
            if (setupStatus.status === "completed") break;
            if (setupStatus.status === "error") {
                assert.fail(`automatic Firebase setup failed: ${JSON.stringify(setupStatus)}`);
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.deepEqual(setupStatus, { status: "completed", projectId });

        const expectedProviderRequests = [
            "POST https://oauth2.googleapis.com/token",
            `GET https://cloudresourcemanager.googleapis.com/v1/projects?filter=${encodeURIComponent("name:Gator AND lifecycleState:ACTIVE")}`,
            `POST https://serviceusage.googleapis.com/v1/projects/${projectId}/services/cloudresourcemanager.googleapis.com:enable`,
            "GET https://serviceusage.googleapis.com/v1/operations/enable-cloudresourcemanager-googleapis-com",
            `POST https://serviceusage.googleapis.com/v1/projects/${projectId}/services/firebase.googleapis.com:enable`,
            "GET https://serviceusage.googleapis.com/v1/operations/enable-firebase-googleapis-com",
            `POST https://serviceusage.googleapis.com/v1/projects/${projectId}/services/fcm.googleapis.com:enable`,
            "GET https://serviceusage.googleapis.com/v1/operations/enable-fcm-googleapis-com",
            `POST https://serviceusage.googleapis.com/v1/projects/${projectId}/services/iam.googleapis.com:enable`,
            "GET https://serviceusage.googleapis.com/v1/operations/enable-iam-googleapis-com",
            `POST https://firebase.googleapis.com/v1beta1/projects/${projectId}:addFirebase`,
            "GET https://firebase.googleapis.com/v1beta1/operations/add-firebase",
            `GET https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts`,
            `POST https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts/${accountId}/keys`
        ];
        assert.deepEqual(providerRequests, expectedProviderRequests);
        assert.equal(oauthRequestMatched, true, "the injected adapter receives the accepted OAuth exchange");
        assert.equal(authorizedProviderRequests, 13, "every provisioning request uses the injected access token");

        const fcmStatus = await host.fetch(AdminDashboardOperations.getFcmStatus.path);
        assert.equal(fcmStatus.status, 200);
        const fcmStatusText = await fcmStatus.text();
        responseTexts.push(fcmStatusText);
        assert.deepEqual(JSON.parse(fcmStatusText), {
            status: 200,
            message: "Success",
            data: {
                configured: true,
                projectId,
                clientEmail,
                oauthClientConfigured: true
            }
        });

        const publicText = responseTexts.join("\n");
        const privateValues = [
            ["OAuth client secret", clientSecret],
            ["authorization code", authorizationCode],
            ["access token", accessToken],
            ["generated private key", privateKey]
        ] as const;
        for (const [label, value] of privateValues) {
            assert.equal(publicText.includes(value), false, `HTTP responses must omit the ${label}`);
        }

        const finalRoot = host.userDataPath;
        await host.close();
        host = null;
        assert.equal(fs.existsSync(finalRoot), false, "close removes the final isolated host root");
    } finally {
        await host?.close();
    }
});

test("the real test host retains injected FCM transport/signing and composes failures across reset", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    const projectId = "host-fcm-delivery-project";
    const privateKey = "HOST_FCM_DELIVERY_PRIVATE_KEY_NEVER_ECHOED";
    const deviceToken = "HOST_FCM_DEVICE_TOKEN_NEVER_ECHOED";
    const deviceName = "HOST_FCM_DEVICE_NAME_NEVER_ECHOED";
    const liveFailureCanary = "HOST_FCM_LIVE_FAILURE_BODY_NEVER_ECHOED";
    const deadFailureCanary = "HOST_FCM_DEAD_FAILURE_BODY_NEVER_ECHOED";
    const accessToken = "host-fcm-delivery-access-token";
    let providerStatus: 200 | 400 | 404 = 200;
    const outboundUrls: string[] = [];
    const outboundBodies: Array<{
        message: {
            token: string;
            data: Record<string, string>;
            android: { priority: string };
        };
    }> = [];
    let signatures = 0;
    let signerReceivedConfiguredKey = false;
    let oauthGrantMatched = false;
    let fcmAuthorizationMatched = true;
    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                outboundUrls.push(url);
                if (url === "https://oauth2.googleapis.com/token") {
                    const form = new URLSearchParams(init.body);
                    oauthGrantMatched =
                        form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
                        Boolean(form.get("assertion"));
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ access_token: accessToken, expires_in: 3600 })
                    };
                }

                assert.equal(url, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`);
                fcmAuthorizationMatched &&= init.headers.Authorization === `Bearer ${accessToken}`;
                outboundBodies.push(JSON.parse(init.body) as (typeof outboundBodies)[number]);
                const responseText =
                    providerStatus === 400 ? liveFailureCanary : providerStatus === 404 ? deadFailureCanary : "{}";
                return {
                    ok: providerStatus === 200,
                    status: providerStatus,
                    text: async () => responseText
                };
            },
            fcmSign: (_signingInput, receivedPrivateKey) => {
                signatures += 1;
                signerReceivedConfiguredKey = receivedPrivateKey === privateKey;
                return "HOST_FCM_DELIVERY_SIGNATURE";
            }
        });
        assert.deepEqual(outboundUrls, [], "an unconfigured host performs no FCM transport work");
        assert.equal(signatures, 0, "an unconfigured host performs no FCM signing");

        const originalRoot = host.userDataPath;
        await host.reset();
        assert.equal(fs.existsSync(originalRoot), false, "reset removes the previous isolated host root");
        assert.deepEqual(outboundUrls, [], "reset performs no FCM provider request before configuration");
        assert.equal(signatures, 0, "reset does not sign before FCM is configured");

        const serviceAccount = {
            projectId,
            clientEmail: "firebase-adminsdk@host-fcm-delivery-project.iam.gserviceaccount.com",
            privateKey
        };
        const saved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(serviceAccount)
            },
            "local-admin"
        );
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.equal(savedText.includes(privateKey), false, "the save response never echoes the private key");
        assert.equal(savedText.includes(deviceToken), false, "the save response never echoes the device token");
        assert.deepEqual(outboundUrls, [], "saving credentials does not contact FCM");

        const registered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: deviceName, provider: "fcm", token: deviceToken })
        });
        assert.equal(registered.status, 200);
        const registeredText = await registered.text();
        const registeredEnvelope = JSON.parse(registeredText) as { data: { id: string } };
        assert.ok(registeredEnvelope.data.id);
        assert.equal(registeredText.includes(privateKey), false, "the registration response never echoes the key");
        assert.equal(registeredText.includes(deviceToken), false, "the registration response never echoes the token");

        const providerWorkBeforeStatus = {
            urls: outboundUrls.length,
            bodies: outboundBodies.length,
            signatures
        };
        socket = await connectSocket(host);
        const httpStatus = await callHttp(host, AdminDashboardOperations.getFcmStatus);
        const socketStatus = await callSocket(socket, AdminDashboardOperations.getFcmStatus);
        assert.deepEqual(
            httpStatus,
            {
                status: 200,
                message: "Success",
                data: {
                    configured: true,
                    projectId,
                    clientEmail: serviceAccount.clientEmail,
                    oauthClientConfigured: false
                }
            },
            "configured FCM HTTP status stays exact"
        );
        assert.deepEqual(socketStatus, httpStatus, "configured FCM status must match over HTTP and Socket.IO");
        assert.deepEqual(
            { urls: outboundUrls.length, bodies: outboundBodies.length, signatures },
            providerWorkBeforeStatus,
            "connecting and reading configured FCM status performs no OAuth, signing, or provider work"
        );
        const statusText = JSON.stringify([httpStatus, socketStatus]);
        for (const value of [
            privateKey,
            deviceToken,
            registeredEnvelope.data.id,
            deviceName,
            host.password,
            host.localAuthToken
        ]) {
            assert.equal(statusText.includes(value), false, "FCM status omits host secrets and unrelated device data");
        }

        const delivered = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(delivered.status, 200);
        const deliveredText = await delivered.text();
        assert.deepEqual(JSON.parse(deliveredText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 1, failed: 0, configured: true }
        });
        assert.equal(deliveredText.includes(privateKey), false, "the delivery response never echoes the key");
        assert.equal(deliveredText.includes(deviceToken), false, "the delivery response never echoes the token");

        assert.equal(signatures, 1, "one delivery mints one signed OAuth assertion");
        assert.equal(signerReceivedConfiguredKey, true, "the injected signer receives the configured key");
        assert.equal(oauthGrantMatched, true, "the injected transport receives the OAuth JWT grant");
        assert.equal(fcmAuthorizationMatched, true, "the FCM send uses the injected OAuth response");
        assert.deepEqual(outboundUrls, [
            "https://oauth2.googleapis.com/token",
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
        ]);
        assert.equal(outboundBodies.length, 1);
        assert.deepEqual(Object.keys(outboundBodies[0] ?? {}), ["message"]);
        assert.deepEqual(
            Object.keys(outboundBodies[0]?.message ?? {}).sort(),
            ["android", "data", "token"],
            "the FCM message is data-only and has no notification block"
        );
        assert.equal(outboundBodies[0]?.message.token === deviceToken, true);
        assert.deepEqual(outboundBodies[0]?.message.data, {
            type: "test-notification",
            data: "{}"
        });
        assert.deepEqual(outboundBodies[0]?.message.android, { priority: "high" });

        providerStatus = 400;
        const liveFailure = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(liveFailure.status, 200);
        const liveFailureText = await liveFailure.text();
        assert.deepEqual(JSON.parse(liveFailureText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        for (const value of [liveFailureCanary, privateKey, deviceToken, registeredEnvelope.data.id, deviceName]) {
            assert.equal(liveFailureText.includes(value), false, "live-target failure output stays counts-only");
        }
        assert.equal(outboundBodies.length, 2, "the non-retryable 400 performs exactly one FCM request");
        assert.equal(outboundUrls.length, 3, "the 400 reuses the existing OAuth token without another mint");
        assert.equal(signatures, 1, "the 400 performs no new signing work");

        const retainedDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retainedDevices.status, 200);
        const retainedDevicesText = await retainedDevices.text();
        const retainedEnvelope = JSON.parse(retainedDevicesText) as {
            data: { devices: Array<{ id: string; name: string; provider: string; createdAt: number }> };
        };
        assert.equal(retainedEnvelope.data.devices.length, 1, "a non-retryable live-target 400 retains the device");
        assert.equal(retainedEnvelope.data.devices[0]?.id, registeredEnvelope.data.id);
        assert.equal(retainedEnvelope.data.devices[0]?.name, deviceName);
        assert.equal(retainedEnvelope.data.devices[0]?.provider, "fcm");
        assert.equal(Number.isSafeInteger(retainedEnvelope.data.devices[0]?.createdAt), true);
        assert.equal(retainedDevicesText.includes(privateKey), false);
        assert.equal(retainedDevicesText.includes(deviceToken), false);

        providerStatus = 404;
        const deadFailure = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(deadFailure.status, 200);
        const deadFailureText = await deadFailure.text();
        assert.deepEqual(JSON.parse(deadFailureText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        for (const value of [deadFailureCanary, privateKey, deviceToken, registeredEnvelope.data.id, deviceName]) {
            assert.equal(deadFailureText.includes(value), false, "dead-target failure output stays counts-only");
        }
        assert.equal(outboundBodies.length, 3, "the non-retryable 404 performs exactly one FCM request");
        assert.equal(outboundUrls.length, 4, "the 404 reuses the existing OAuth token without another mint");
        assert.equal(signatures, 1, "the 404 performs no new signing work");

        const prunedDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(prunedDevices.status, 200);
        assert.deepEqual(
            (JSON.parse(await prunedDevices.text()) as { data: { devices: unknown[] } }).data.devices,
            [],
            "the 404 target is absent from the immediate real-store device list"
        );

        assert.equal(signatures, 1, "the cached OAuth token prevents another signing operation");
        assert.equal(outboundBodies.length, 3, "each configured target delivery performs one FCM request");
        assert.equal(fcmAuthorizationMatched, true, "every FCM request uses the cached OAuth bearer token");
        assert.deepEqual(outboundUrls, [
            "https://oauth2.googleapis.com/token",
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
        ]);
        assert.equal(
            outboundBodies.every(body => body.message.token === deviceToken),
            true
        );
        const providerWorkBeforeNoTargets = {
            urls: outboundUrls.length,
            bodies: outboundBodies.length,
            signatures
        };

        const noTargets = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(noTargets.status, 200);
        assert.deepEqual(JSON.parse(await noTargets.text()), {
            status: 200,
            message: "Success",
            data: { total: 0, sent: 0, failed: 0, configured: true }
        });
        assert.deepEqual(
            { urls: outboundUrls.length, bodies: outboundBodies.length, signatures },
            providerWorkBeforeNoTargets,
            "a configured send with no devices performs no OAuth, signing, or FCM work"
        );

        socket.disconnect();
        socket = null;
        const finalRoot = host.userDataPath;
        await host.close();
        host = null;
        assert.equal(fs.existsSync(finalRoot), false, "close removes the final isolated host root");
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend recovers one FCM test push after a transient retry", async () => {
    let host: TestBackendHost | null = null;
    const projectId = "host-fcm-retry-project";
    const clientEmail = "firebase-adminsdk@host-fcm-retry-project.iam.gserviceaccount.com";
    const privateKey = "HOST_FCM_RETRY_PRIVATE_KEY_NEVER_ECHOED";
    const accessToken = "HOST_FCM_RETRY_ACCESS_TOKEN_NEVER_ECHOED";
    const deviceToken = "HOST_FCM_RETRY_DEVICE_TOKEN_NEVER_ECHOED";
    const deviceName = "HOST_FCM_RETRY_DEVICE_NAME_NEVER_ECHOED";
    const providerCanary = "HOST_FCM_RETRY_PROVIDER_BODY_NEVER_ECHOED";
    const sendStatuses: Array<503 | 200> = [503, 200];
    const outboundUrls: string[] = [];
    const outboundAuthorizations: string[] = [];
    const retryHeaderReads: string[] = [];
    const capturedLogs: string[] = [];
    const outboundBodies: Array<{
        message: {
            token: string;
            data: Record<string, string>;
            android: { priority: string };
        };
    }> = [];
    let signatures = 0;
    let signerReceivedConfiguredKey = false;
    let oauthGrantMatched = false;

    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                outboundUrls.push(url);
                if (url === "https://oauth2.googleapis.com/token") {
                    const form = new URLSearchParams(init.body);
                    oauthGrantMatched =
                        form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
                        Boolean(form.get("assertion"));
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ access_token: accessToken, expires_in: 3600 })
                    };
                }

                assert.equal(url, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`);
                outboundAuthorizations.push(init.headers.Authorization ?? "");
                outboundBodies.push(JSON.parse(init.body) as (typeof outboundBodies)[number]);
                const status = sendStatuses.shift();
                assert.ok(status, "the deterministic FCM response queue must cover every send attempt");
                if (status === 503) {
                    return {
                        ok: false,
                        status,
                        headers: {
                            get: name => {
                                retryHeaderReads.push(name);
                                return name === "retry-after" ? "0" : null;
                            }
                        },
                        text: async () => providerCanary
                    };
                }
                return { ok: true, status, text: async () => "{}" };
            },
            fcmSign: (_signingInput, receivedPrivateKey) => {
                signatures += 1;
                signerReceivedConfiguredKey = receivedPrivateKey === privateKey;
                return "HOST_FCM_RETRY_SIGNATURE";
            },
            logger: createConsoleLogger("host-fcm-retry-test", {
                level: "trace",
                sink: (_level, line) => capturedLogs.push(line)
            })
        });

        assert.deepEqual(outboundUrls, [], "an unconfigured retry host performs no FCM request");
        assert.equal(signatures, 0, "an unconfigured retry host performs no FCM signing");

        const saved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, clientEmail, privateKey })
            },
            "local-admin"
        );
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.equal(savedText.includes(privateKey), false, "the credential response omits the private key");

        const registered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: deviceName, provider: "fcm", token: deviceToken })
        });
        assert.equal(registered.status, 200);
        const registeredText = await registered.text();
        const registeredEnvelope = JSON.parse(registeredText) as { data: { id: string } };
        assert.ok(registeredEnvelope.data.id);
        assert.equal(registeredText.includes(deviceToken), false, "the registration response omits the device token");
        assert.deepEqual(outboundUrls, [], "configuration and registration perform no FCM request");
        assert.equal(signatures, 0, "configuration and registration perform no FCM signing");

        const recovered = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(recovered.status, 200);
        const recoveredText = await recovered.text();
        assert.deepEqual(JSON.parse(recoveredText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 1, failed: 0, configured: true }
        });
        for (const value of [
            privateKey,
            accessToken,
            deviceToken,
            deviceName,
            providerCanary,
            registeredEnvelope.data.id,
            host.password,
            host.localAuthToken
        ]) {
            assert.equal(recoveredText.includes(value), false, "the recovered result stays counts-only");
        }

        assert.equal(signatures, 1, "the retry reuses one signed OAuth mint");
        assert.equal(signerReceivedConfiguredKey, true, "the signer receives the configured private key");
        assert.equal(oauthGrantMatched, true, "the OAuth request carries the JWT bearer grant");
        assert.deepEqual(retryHeaderReads, ["retry-after"], "the transient response's retry header is read once");
        assert.deepEqual(sendStatuses, [], "both deterministic provider responses are consumed");
        assert.deepEqual(outboundUrls, [
            "https://oauth2.googleapis.com/token",
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
        ]);
        assert.deepEqual(
            outboundAuthorizations,
            [`Bearer ${accessToken}`, `Bearer ${accessToken}`],
            "both provider attempts reuse the same OAuth bearer token"
        );
        assert.equal(outboundBodies.length, 2, "one transient response produces exactly one retry");
        assert.deepEqual(outboundBodies[1], outboundBodies[0], "the retry preserves the exact data-only message");
        assert.deepEqual(outboundBodies[0], {
            message: {
                token: deviceToken,
                data: { type: "test-notification", data: "{}" },
                android: { priority: "high" }
            }
        });

        const retained = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retained.status, 200);
        const retainedText = await retained.text();
        const retainedEnvelope = JSON.parse(retainedText) as {
            data: { devices: Array<{ id: string; name: string; provider: string; createdAt: number }> };
        };
        assert.equal(retainedEnvelope.data.devices.length, 1, "a recovered transient failure retains the live target");
        assert.equal(retainedEnvelope.data.devices[0]?.id, registeredEnvelope.data.id);
        assert.equal(retainedEnvelope.data.devices[0]?.name, deviceName);
        assert.equal(retainedEnvelope.data.devices[0]?.provider, "fcm");
        assert.equal(Number.isSafeInteger(retainedEnvelope.data.devices[0]?.createdAt), true);
        for (const value of [privateKey, accessToken, deviceToken, providerCanary]) {
            assert.equal(retainedText.includes(value), false, "the retained summary omits provider secrets");
        }

        const capturedLogText = capturedLogs.join("\n");
        for (const value of [
            privateKey,
            accessToken,
            deviceToken,
            deviceName,
            providerCanary,
            registeredEnvelope.data.id
        ]) {
            assert.equal(capturedLogText.includes(value), false, "the recovered retry logs omit private delivery data");
        }
        assert.equal(
            capturedLogs.some(line => line.includes("push delivery failed")),
            false,
            "a recovered provider retry does not publish a false terminal-delivery warning"
        );
    } finally {
        const finalRoot = host?.userDataPath;
        await host?.close();
        if (finalRoot) assert.equal(fs.existsSync(finalRoot), false, "FCM retry cleanup removes the isolated root");
    }
});

test("the real backend contains an FCM OAuth failure and recovers on the next test push", async () => {
    let host: TestBackendHost | null = null;
    const tokenUrl = "https://oauth2.googleapis.com/token";
    const projectId = "host-fcm-oauth-recovery-project";
    const clientEmail = "firebase-adminsdk@host-fcm-oauth-recovery-project.iam.gserviceaccount.com";
    const privateKey = "HOST_FCM_OAUTH_RECOVERY_PRIVATE_KEY_NEVER_ECHOED";
    const accessToken = "HOST_FCM_OAUTH_RECOVERY_ACCESS_TOKEN_NEVER_ECHOED";
    const signedAssertion = "HOST_FCM_OAUTH_RECOVERY_SIGNATURE_NEVER_ECHOED";
    const deviceToken = "HOST_FCM_OAUTH_RECOVERY_DEVICE_TOKEN_NEVER_ECHOED";
    const deviceName = "HOST_FCM_OAUTH_RECOVERY_DEVICE_NAME";
    const oauthFailureCanary = "HOST_FCM_OAUTH_FAILURE_BODY_NEVER_ECHOED";
    const oauthResponses = [
        { ok: false, status: 401, body: oauthFailureCanary },
        { ok: true, status: 200, body: JSON.stringify({ access_token: accessToken, expires_in: 3600 }) }
    ];
    const providerResponses = [{ ok: true, status: 200, body: "{}" }];
    const outboundRequests: Array<{
        url: string;
        method: string;
        authorization: string | undefined;
        contentType: string | undefined;
        body: string;
        signalWasLive: boolean;
    }> = [];
    const signingInputs: string[] = [];
    const signingPrivateKeys: string[] = [];
    const capturedLogs: Array<{ level: string; line: string }> = [];

    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                outboundRequests.push({
                    url,
                    method: init.method,
                    authorization: init.headers.Authorization,
                    contentType: init.headers["Content-Type"],
                    body: init.body,
                    signalWasLive: !init.signal.aborted
                });
                const queue = url === tokenUrl ? oauthResponses : providerResponses;
                const response = queue.shift() ?? { ok: false, status: 400, body: "" };
                return {
                    ok: response.ok,
                    status: response.status,
                    text: async () => response.body
                };
            },
            fcmSign: (signingInput, receivedPrivateKey) => {
                signingInputs.push(signingInput);
                signingPrivateKeys.push(receivedPrivateKey);
                return signedAssertion;
            },
            logger: createConsoleLogger("host-fcm-oauth-recovery-test", {
                level: "trace",
                sink: (level, line) => capturedLogs.push({ level, line })
            })
        });

        assert.equal(outboundRequests.length, 0, "an unconfigured OAuth-recovery host performs no FCM request");
        assert.equal(signingInputs.length, 0, "an unconfigured OAuth-recovery host performs no FCM signing");

        const saved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, clientEmail, privateKey })
            },
            "local-admin"
        );
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.equal(savedText.includes(privateKey), false, "the credential response omits the private key");

        const registered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: deviceName, provider: "fcm", token: deviceToken })
        });
        assert.equal(registered.status, 200);
        const registeredText = await registered.text();
        const registeredEnvelope = JSON.parse(registeredText) as { data: { id: string } };
        assert.ok(registeredEnvelope.data.id);
        assert.equal(registeredText.includes(deviceToken), false, "the registration response omits the device token");
        assert.equal(outboundRequests.length, 0, "configuration and registration perform no FCM request");
        assert.equal(signingInputs.length, 0, "configuration and registration perform no FCM signing");

        const failed = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(failed.status, 200);
        const failedText = await failed.text();
        assert.deepEqual(JSON.parse(failedText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        const privateValues = [
            privateKey,
            accessToken,
            signedAssertion,
            deviceToken,
            deviceName,
            oauthFailureCanary,
            registeredEnvelope.data.id,
            host.password,
            host.localAuthToken
        ];
        for (const value of privateValues) {
            assert.equal(failedText.includes(value), false, "the OAuth failure result stays counts-only");
        }

        assert.equal(signingInputs.length, 1, "the failed send signs exactly one OAuth assertion");
        assert.deepEqual(signingPrivateKeys, [privateKey], "the failed mint uses the configured private key once");
        const requestsAfterFailure = outboundRequests.slice();
        const oauthAfterFailure = requestsAfterFailure.filter(request => request.url === tokenUrl);
        const providerAfterFailure = requestsAfterFailure.filter(request => request.url !== tokenUrl);
        assert.equal(oauthAfterFailure.length, 1, "the failed send performs exactly one OAuth request");
        assert.deepEqual(providerAfterFailure, [], "a rejected OAuth mint cannot reach an FCM send");
        assert.deepEqual(
            oauthResponses,
            [{ ok: true, status: 200, body: JSON.stringify({ access_token: accessToken, expires_in: 3600 }) }],
            "the failed send consumes only the deterministic 401 response"
        );
        assert.deepEqual(
            providerResponses,
            [{ ok: true, status: 200, body: "{}" }],
            "the failed mint leaves the provider response untouched"
        );
        const failedOauthForm = new URLSearchParams(oauthAfterFailure[0]?.body);
        assert.equal(oauthAfterFailure[0]?.method, "POST");
        assert.equal(oauthAfterFailure[0]?.contentType, "application/x-www-form-urlencoded");
        assert.equal(oauthAfterFailure[0]?.authorization, undefined);
        assert.equal(oauthAfterFailure[0]?.signalWasLive, true);
        assert.equal(failedOauthForm.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(failedOauthForm.get("assertion")?.endsWith(`.${signedAssertion}`), true);

        const failureWarnings = capturedLogs.filter(entry => entry.line.includes("push delivery failed;"));
        assert.deepEqual(
            failureWarnings,
            [
                {
                    level: "warn",
                    line: "[warn] host-fcm-oauth-recovery-test: push delivery failed; provider=fcm target_state=live; details=omitted"
                }
            ],
            "the OAuth rejection emits one sanitized live-target warning"
        );
        const logsAfterFailure = capturedLogs.map(entry => entry.line).join("\n");
        for (const value of privateValues) {
            assert.equal(logsAfterFailure.includes(value), false, "the OAuth failure logs omit private data");
        }

        const retainedAfterFailure = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retainedAfterFailure.status, 200);
        const retainedAfterFailureText = await retainedAfterFailure.text();
        const retainedAfterFailureEnvelope = JSON.parse(retainedAfterFailureText) as {
            data: { devices: Array<{ id: string; name: string; provider: string; createdAt: number }> };
        };
        assert.deepEqual(
            retainedAfterFailureEnvelope.data.devices,
            [
                {
                    id: registeredEnvelope.data.id,
                    name: deviceName,
                    provider: "fcm",
                    createdAt: retainedAfterFailureEnvelope.data.devices[0]?.createdAt
                }
            ],
            "an OAuth configuration failure retains the live target"
        );
        assert.equal(Number.isSafeInteger(retainedAfterFailureEnvelope.data.devices[0]?.createdAt), true);
        for (const value of [privateKey, accessToken, signedAssertion, deviceToken, oauthFailureCanary]) {
            assert.equal(
                retainedAfterFailureText.includes(value),
                false,
                "the retained summary omits provider secrets"
            );
        }

        const recovered = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(recovered.status, 200);
        const recoveredText = await recovered.text();
        assert.deepEqual(JSON.parse(recoveredText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 1, failed: 0, configured: true }
        });
        for (const value of privateValues) {
            assert.equal(recoveredText.includes(value), false, "the recovered result stays counts-only");
        }

        assert.equal(signingInputs.length, 2, "the recovered send signs a fresh OAuth assertion");
        assert.deepEqual(
            signingPrivateKeys,
            [privateKey, privateKey],
            "the failed mint neither caches nor poisons the configured signing authority"
        );
        const oauthRequests = outboundRequests.filter(request => request.url === tokenUrl);
        const providerRequests = outboundRequests.filter(request => request.url !== tokenUrl);
        assert.equal(oauthRequests.length, 2, "recovery performs a second OAuth exchange");
        assert.equal(providerRequests.length, 1, "only the recovered send reaches FCM");
        assert.deepEqual(
            outboundRequests.map(request => request.url),
            [tokenUrl, tokenUrl, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`]
        );
        assert.deepEqual(oauthResponses, [], "both deterministic OAuth responses are consumed");
        assert.deepEqual(providerResponses, [], "the recovered send consumes the sole provider response");
        const recoveredOauthForm = new URLSearchParams(oauthRequests[1]?.body);
        assert.equal(recoveredOauthForm.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(recoveredOauthForm.get("assertion")?.endsWith(`.${signedAssertion}`), true);
        assert.equal(providerRequests[0]?.method, "POST");
        assert.equal(providerRequests[0]?.authorization, `Bearer ${accessToken}`);
        assert.equal(providerRequests[0]?.contentType, "application/json");
        assert.equal(providerRequests[0]?.signalWasLive, true);
        assert.deepEqual(
            JSON.parse(providerRequests[0]?.body ?? "null"),
            {
                message: {
                    token: deviceToken,
                    data: { type: "test-notification", data: "{}" },
                    android: { priority: "high" }
                }
            },
            "the recovered send preserves the exact data-only high-priority message"
        );

        assert.deepEqual(
            capturedLogs.filter(entry => entry.line.includes("push delivery failed;")),
            failureWarnings,
            "recovery emits no new terminal-delivery warning"
        );

        const retainedAfterRecovery = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retainedAfterRecovery.status, 200);
        const retainedAfterRecoveryText = await retainedAfterRecovery.text();
        const retainedAfterRecoveryEnvelope = JSON.parse(retainedAfterRecoveryText) as {
            data: { devices: Array<{ id: string; name: string; provider: string; createdAt: number }> };
        };
        assert.deepEqual(
            retainedAfterRecoveryEnvelope.data.devices,
            retainedAfterFailureEnvelope.data.devices,
            "the recovered send keeps the same registered target"
        );
        for (const value of [privateKey, accessToken, signedAssertion, deviceToken, oauthFailureCanary]) {
            assert.equal(
                retainedAfterRecoveryText.includes(value),
                false,
                "the final retained summary omits provider secrets"
            );
        }
        const finalLogText = capturedLogs.map(entry => entry.line).join("\n");
        for (const value of privateValues) {
            assert.equal(finalLogText.includes(value), false, "the recovered logs omit private data");
        }
    } finally {
        const finalRoot = host?.userDataPath;
        await host?.close();
        if (finalRoot) {
            assert.equal(fs.existsSync(finalRoot), false, "FCM OAuth-recovery cleanup removes the isolated root");
        }
    }
});

test("the real backend aborts and drains an active FCM send before reset starts a fresh generation", async () => {
    let host: TestBackendHost | null = null;
    let resetTask: Promise<void> | null = null;
    let oldClientTask: Promise<void> | null = null;
    const oldClientController = new AbortController();
    const tokenUrl = "https://oauth2.googleapis.com/token";
    const oldProjectId = "host-fcm-active-reset-old-project";
    const newProjectId = "host-fcm-active-reset-new-project";
    const oldClientEmail = "firebase-adminsdk@host-fcm-active-reset-old-project.iam.gserviceaccount.com";
    const newClientEmail = "firebase-adminsdk@host-fcm-active-reset-new-project.iam.gserviceaccount.com";
    const oldPrivateKey = "HOST_FCM_ACTIVE_RESET_OLD_PRIVATE_KEY_NEVER_ECHOED";
    const newPrivateKey = "HOST_FCM_ACTIVE_RESET_NEW_PRIVATE_KEY_NEVER_ECHOED";
    const oldAccessToken = "HOST_FCM_ACTIVE_RESET_OLD_ACCESS_TOKEN_NEVER_ECHOED";
    const newAccessToken = "HOST_FCM_ACTIVE_RESET_NEW_ACCESS_TOKEN_NEVER_ECHOED";
    const oldSignature = "HOST_FCM_ACTIVE_RESET_OLD_SIGNATURE_NEVER_ECHOED";
    const newSignature = "HOST_FCM_ACTIVE_RESET_NEW_SIGNATURE_NEVER_ECHOED";
    const oldDeviceToken = "HOST_FCM_ACTIVE_RESET_OLD_DEVICE_TOKEN_NEVER_ECHOED";
    const newDeviceToken = "HOST_FCM_ACTIVE_RESET_NEW_DEVICE_TOKEN_NEVER_ECHOED";
    const oldDeviceName = "HOST_FCM_ACTIVE_RESET_OLD_DEVICE_NAME";
    const newDeviceName = "HOST_FCM_ACTIVE_RESET_NEW_DEVICE_NAME";
    const oauthResponseBodies = [
        JSON.stringify({ access_token: oldAccessToken, expires_in: 3600 }),
        JSON.stringify({ access_token: newAccessToken, expires_in: 3600 })
    ];
    const outboundRequests: Array<{
        url: string;
        method: string;
        authorization: string | undefined;
        contentType: string | undefined;
        body: string;
        signalWasLive: boolean;
    }> = [];
    const signingInputs: string[] = [];
    const signingPrivateKeys: string[] = [];
    const capturedLogs: Array<{ level: string; line: string }> = [];
    const setupPublicTexts: string[] = [];
    const nonIdentityPublicTexts: string[] = [];
    let oldClientText: string | null = null;
    let oldProviderSignal: AbortSignal | undefined;
    let providerPostCalls = 0;
    let resolveOldPostStarted!: () => void;
    let resolveOldPostAborted!: () => void;
    let resolveOldPostResponse!: (response: FcmResponse) => void;
    const oldPostStarted = new Promise<void>(resolve => {
        resolveOldPostStarted = resolve;
    });
    const oldPostAborted = new Promise<void>(resolve => {
        resolveOldPostAborted = resolve;
    });
    const oldPostResponse = new Promise<FcmResponse>(resolve => {
        resolveOldPostResponse = resolve;
    });
    let oldPostReleased = false;
    const releaseOldPost = (): void => {
        if (oldPostReleased) return;
        oldPostReleased = true;
        resolveOldPostResponse({ ok: true, status: 200, text: async () => "{}" });
    };

    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                outboundRequests.push({
                    url,
                    method: init.method,
                    authorization: init.headers.Authorization,
                    contentType: init.headers["Content-Type"],
                    body: init.body,
                    signalWasLive: !init.signal.aborted
                });
                if (url === tokenUrl) {
                    const responseBody = oauthResponseBodies.shift();
                    return responseBody === undefined
                        ? { ok: false, status: 400, text: async () => "" }
                        : { ok: true, status: 200, text: async () => responseBody };
                }

                providerPostCalls += 1;
                if (providerPostCalls === 1) {
                    oldProviderSignal = init.signal;
                    if (init.signal.aborted) resolveOldPostAborted();
                    else init.signal.addEventListener("abort", resolveOldPostAborted, { once: true });
                    resolveOldPostStarted();
                    return oldPostResponse;
                }
                if (providerPostCalls === 2) {
                    return { ok: true, status: 200, text: async () => "{}" };
                }
                return { ok: false, status: 400, text: async () => "" };
            },
            fcmSign: (signingInput, receivedPrivateKey) => {
                signingInputs.push(signingInput);
                signingPrivateKeys.push(receivedPrivateKey);
                if (receivedPrivateKey === oldPrivateKey) return oldSignature;
                if (receivedPrivateKey === newPrivateKey) return newSignature;
                return "HOST_FCM_ACTIVE_RESET_UNEXPECTED_SIGNATURE";
            },
            logger: createConsoleLogger("host-fcm-active-reset-test", {
                level: "trace",
                sink: (level, line) => capturedLogs.push({ level, line })
            })
        });

        assert.equal(outboundRequests.length, 0, "an unconfigured active-reset host performs no FCM request");
        assert.equal(signingInputs.length, 0, "an unconfigured active-reset host performs no FCM signing");

        const oldSaved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    projectId: oldProjectId,
                    clientEmail: oldClientEmail,
                    privateKey: oldPrivateKey
                })
            },
            "local-admin"
        );
        assert.equal(oldSaved.status, 200);
        const oldSavedText = await oldSaved.text();
        setupPublicTexts.push(oldSavedText);
        assert.equal(oldSavedText.includes(oldPrivateKey), false, "the old credential response omits its private key");

        const oldRegistered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: oldDeviceName, provider: "fcm", token: oldDeviceToken })
        });
        assert.equal(oldRegistered.status, 200);
        const oldRegisteredText = await oldRegistered.text();
        setupPublicTexts.push(oldRegisteredText);
        const oldRegisteredEnvelope = JSON.parse(oldRegisteredText) as { data: { id: string } };
        assert.ok(oldRegisteredEnvelope.data.id);
        assert.equal(
            oldRegisteredText.includes(oldDeviceToken),
            false,
            "the old registration response omits its token"
        );
        assert.equal(outboundRequests.length, 0, "old configuration and registration perform no FCM request");
        assert.equal(signingInputs.length, 0, "old configuration and registration perform no FCM signing");

        const oldRoot = host.userDataPath;
        const oldClientRequest = host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method,
                signal: oldClientController.signal
            },
            "local-admin"
        );
        const oldClientCompletion = oldClientRequest.then(
            async response => {
                oldClientText = await response.text();
            },
            () => undefined
        );
        oldClientTask = oldClientCompletion;
        await waitForTestPromise(oldPostStarted, "the old-generation FCM POST did not start");

        const resetCompletion = host.reset();
        resetTask = resetCompletion;
        await waitForTestPromise(oldPostAborted, "reset did not abort the admitted old-generation FCM POST");
        assert.equal(oldProviderSignal?.aborted, true, "reset aborts the exact admitted provider POST");

        oldClientController.abort();
        await waitForTestPromise(oldClientCompletion, "the aborted old-generation client request did not settle");
        releaseOldPost();
        await waitForTestPromise(resetCompletion, "the active-send host reset did not settle");

        const newRoot = host.userDataPath;
        assert.equal(fs.existsSync(oldRoot), false, "reset removes the old active-send root");
        assert.notEqual(newRoot, oldRoot, "reset allocates a distinct fresh root");
        assert.equal(fs.existsSync(newRoot), true, "the fresh reset root exists while the host is running");
        assert.equal(providerPostCalls, 1, "the cancelled old generation schedules no retry");
        assert.equal(signingInputs.length, 1, "reset performs no signing for the unconfigured fresh generation");
        assert.equal(oauthResponseBodies.length, 1, "reset leaves the fresh generation's OAuth response unused");

        const unconfigured = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(unconfigured.status, 200);
        const unconfiguredText = await unconfigured.text();
        nonIdentityPublicTexts.push(unconfiguredText);
        assert.deepEqual(JSON.parse(unconfiguredText), {
            status: 200,
            message: "Success",
            data: { total: 0, sent: 0, failed: 0, configured: false }
        });
        assert.equal(outboundRequests.length, 2, "an unconfigured fresh root performs no provider work");

        const emptyDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(emptyDevices.status, 200);
        const emptyDevicesText = await emptyDevices.text();
        nonIdentityPublicTexts.push(emptyDevicesText);
        assert.deepEqual(
            (JSON.parse(emptyDevicesText) as { data: { devices: unknown[] } }).data.devices,
            [],
            "the fresh root contains no device from the cancelled generation"
        );

        const newSaved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    projectId: newProjectId,
                    clientEmail: newClientEmail,
                    privateKey: newPrivateKey
                })
            },
            "local-admin"
        );
        assert.equal(newSaved.status, 200);
        const newSavedText = await newSaved.text();
        setupPublicTexts.push(newSavedText);
        assert.equal(newSavedText.includes(newPrivateKey), false, "the new credential response omits its private key");

        const newRegistered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: newDeviceName, provider: "fcm", token: newDeviceToken })
        });
        assert.equal(newRegistered.status, 200);
        const newRegisteredText = await newRegistered.text();
        setupPublicTexts.push(newRegisteredText);
        const newRegisteredEnvelope = JSON.parse(newRegisteredText) as { data: { id: string } };
        assert.ok(newRegisteredEnvelope.data.id);
        assert.notEqual(
            newRegisteredEnvelope.data.id,
            oldRegisteredEnvelope.data.id,
            "the fresh root owns a distinct device row"
        );
        assert.equal(
            newRegisteredText.includes(newDeviceToken),
            false,
            "the new registration response omits its token"
        );
        assert.equal(outboundRequests.length, 2, "fresh configuration and registration perform no provider work");

        const recovered = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(recovered.status, 200);
        const recoveredText = await recovered.text();
        nonIdentityPublicTexts.push(recoveredText);
        assert.deepEqual(JSON.parse(recoveredText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 1, failed: 0, configured: true }
        });

        assert.deepEqual(signingPrivateKeys, [oldPrivateKey, newPrivateKey]);
        assert.equal(signingInputs.length, 2, "the fresh generation signs independently after reset");
        const signingClaims = signingInputs.map(signingInput => {
            const segments = signingInput.split(".");
            assert.equal(segments.length, 2, "each captured signing input is a JWT header and payload");
            assert.ok(segments[1], "each captured signing input has a JWT payload");
            return JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8")) as { iss?: unknown };
        });
        assert.deepEqual(
            signingClaims.map(claims => claims.iss),
            [oldClientEmail, newClientEmail],
            "each generation signs with its own service-account email"
        );
        assert.deepEqual(
            outboundRequests.map(request => request.url),
            [
                tokenUrl,
                `https://fcm.googleapis.com/v1/projects/${oldProjectId}/messages:send`,
                tokenUrl,
                `https://fcm.googleapis.com/v1/projects/${newProjectId}/messages:send`
            ]
        );
        assert.equal(oauthResponseBodies.length, 0, "old and fresh generations consume their own OAuth responses");
        assert.equal(providerPostCalls, 2, "each generation admits exactly one FCM POST");

        const oauthRequests = outboundRequests.filter(request => request.url === tokenUrl);
        const providerRequests = outboundRequests.filter(request => request.url !== tokenUrl);
        assert.equal(oauthRequests.length, 2);
        assert.equal(providerRequests.length, 2);
        for (const request of oauthRequests) {
            assert.equal(request.method, "POST");
            assert.equal(request.authorization, undefined);
            assert.equal(request.contentType, "application/x-www-form-urlencoded");
            assert.equal(request.signalWasLive, true);
        }
        const oldOauthForm = new URLSearchParams(oauthRequests[0]?.body);
        const newOauthForm = new URLSearchParams(oauthRequests[1]?.body);
        assert.equal(oldOauthForm.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(newOauthForm.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        assert.equal(oldOauthForm.get("assertion"), `${signingInputs[0]}.${oldSignature}`);
        assert.equal(newOauthForm.get("assertion"), `${signingInputs[1]}.${newSignature}`);

        assert.deepEqual(
            providerRequests.map(request => ({
                method: request.method,
                authorization: request.authorization,
                contentType: request.contentType,
                signalWasLive: request.signalWasLive,
                body: JSON.parse(request.body)
            })),
            [
                {
                    method: "POST",
                    authorization: `Bearer ${oldAccessToken}`,
                    contentType: "application/json",
                    signalWasLive: true,
                    body: {
                        message: {
                            token: oldDeviceToken,
                            data: { type: "test-notification", data: "{}" },
                            android: { priority: "high" }
                        }
                    }
                },
                {
                    method: "POST",
                    authorization: `Bearer ${newAccessToken}`,
                    contentType: "application/json",
                    signalWasLive: true,
                    body: {
                        message: {
                            token: newDeviceToken,
                            data: { type: "test-notification", data: "{}" },
                            android: { priority: "high" }
                        }
                    }
                }
            ],
            "the drained old send and fresh restart use their own authority and target"
        );

        const finalDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(finalDevices.status, 200);
        const finalDevicesText = await finalDevices.text();
        const finalDevicesEnvelope = JSON.parse(finalDevicesText) as {
            data: { devices: Array<{ id: string; name: string; provider: string; createdAt: number }> };
        };
        assert.deepEqual(
            finalDevicesEnvelope.data.devices,
            [
                {
                    id: newRegisteredEnvelope.data.id,
                    name: newDeviceName,
                    provider: "fcm",
                    createdAt: finalDevicesEnvelope.data.devices[0]?.createdAt
                }
            ],
            "only the fresh generation's target remains in the fresh root"
        );
        assert.equal(Number.isSafeInteger(finalDevicesEnvelope.data.devices[0]?.createdAt), true);

        const authorityPrivateValues = [
            oldPrivateKey,
            newPrivateKey,
            oldAccessToken,
            newAccessToken,
            oldSignature,
            newSignature,
            oldDeviceToken,
            newDeviceToken,
            host.password,
            host.localAuthToken
        ];
        const deliveryPrivateValues = [
            ...authorityPrivateValues,
            oldDeviceName,
            newDeviceName,
            oldRegisteredEnvelope.data.id,
            newRegisteredEnvelope.data.id
        ];
        if (oldClientText !== null) nonIdentityPublicTexts.push(oldClientText);
        const nonIdentityPublicText = nonIdentityPublicTexts.join("\n");
        for (const value of deliveryPrivateValues) {
            assert.equal(
                nonIdentityPublicText.includes(value),
                false,
                "non-identity public results omit delivery data"
            );
        }
        const setupPublicText = setupPublicTexts.join("\n");
        for (const value of authorityPrivateValues) {
            assert.equal(setupPublicText.includes(value), false, "setup public results omit delivery authority");
            assert.equal(
                finalDevicesText.includes(value),
                false,
                "the final safe device list omits delivery authority"
            );
        }

        const capturedLogText = capturedLogs.map(entry => entry.line).join("\n");
        for (const value of deliveryPrivateValues) {
            assert.equal(capturedLogText.includes(value), false, "active-reset logs omit private delivery data");
        }
        assert.deepEqual(
            capturedLogs.filter(
                entry => entry.line.includes("push delivery failed;") || entry.line.includes("push dead target prune")
            ),
            [],
            "reset cancellation and the abort-ignoring old transport's drain emit no delivery or prune warning"
        );
    } finally {
        oldClientController.abort();
        resolveOldPostStarted();
        resolveOldPostAborted();
        releaseOldPost();
        try {
            await waitForTestPromise(
                Promise.allSettled([
                    oldClientTask ?? Promise.resolve(),
                    oldPostStarted,
                    oldPostAborted,
                    oldPostResponse,
                    resetTask ?? Promise.resolve()
                ]),
                "active-reset deferred work did not settle during cleanup"
            );
        } finally {
            const finalRoot = host?.userDataPath;
            await waitForTestPromise(host?.close() ?? Promise.resolve(), "active-reset host close did not settle");
            if (finalRoot) {
                assert.equal(fs.existsSync(finalRoot), false, "active-reset cleanup removes the final isolated root");
            }
        }
    }
});

test("the real backend deduplicates dead FCM targets and survives one prune failure", async () => {
    let host: TestBackendHost | null = null;
    const projectId = "host-fcm-prune-project";
    const clientEmail = "firebase-adminsdk@host-fcm-prune-project.iam.gserviceaccount.com";
    const privateKey = "HOST_FCM_PRUNE_PRIVATE_KEY_NEVER_ECHOED";
    const accessToken = "HOST_FCM_PRUNE_ACCESS_TOKEN_NEVER_ECHOED";
    const providerCanary = "HOST_FCM_PRUNE_PROVIDER_BODY_NEVER_ECHOED";
    const triggerCanary = "HOST_FCM_PRUNE_TRIGGER_ERROR_NEVER_ECHOED";
    const duplicateToken = "HOST_FCM_PRUNE_DUPLICATE_TOKEN_NEVER_ECHOED";
    const independentToken = "HOST_FCM_PRUNE_INDEPENDENT_TOKEN_NEVER_ECHOED";
    const blockedId = "host-fcm-prune-blocked";
    const blockedName = "HOST_FCM_PRUNE_BLOCKED_NAME";
    const seededDevices = [
        { id: blockedId, name: blockedName, token: duplicateToken, createdAt: 100 },
        {
            id: "host-fcm-prune-duplicate-2",
            name: "HOST_FCM_PRUNE_DUPLICATE_NAME_2",
            token: duplicateToken,
            createdAt: 101
        },
        {
            id: "host-fcm-prune-duplicate-3",
            name: "HOST_FCM_PRUNE_DUPLICATE_NAME_3",
            token: duplicateToken,
            createdAt: 102
        },
        {
            id: "host-fcm-prune-independent",
            name: "HOST_FCM_PRUNE_INDEPENDENT_NAME",
            token: independentToken,
            createdAt: 200
        }
    ] as const;
    const outboundUrls: string[] = [];
    const outboundTokens: string[] = [];
    const capturedLogs: Array<{ level: string; line: string }> = [];
    let signatures = 0;
    let signerReceivedConfiguredKey = false;

    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                outboundUrls.push(url);
                if (url === "https://oauth2.googleapis.com/token") {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ access_token: accessToken, expires_in: 3600 })
                    };
                }

                assert.equal(url, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`);
                assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
                const body = JSON.parse(init.body) as { message: { token: string } };
                outboundTokens.push(body.message.token);
                return {
                    ok: false,
                    status: 404,
                    text: async () => providerCanary
                };
            },
            fcmSign: (_signingInput, receivedPrivateKey) => {
                signatures += 1;
                signerReceivedConfiguredKey = receivedPrivateKey === privateKey;
                return "HOST_FCM_PRUNE_SIGNATURE";
            },
            logger: createConsoleLogger("host-fcm-prune-test", {
                level: "trace",
                sink: (level, line) => capturedLogs.push({ level, line })
            })
        });

        const saved = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, clientEmail, privateKey })
            },
            "local-admin"
        );
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.equal(savedText.includes(privateKey), false, "the credential response omits the private key");
        assert.equal(outboundUrls.length, 0, "saving FCM credentials performs no provider work");

        const configDbPath = path.join(host.userDataPath, "config.db");
        const setupDb = new Database(configDbPath, { fileMustExist: true });
        try {
            const insert = setupDb.prepare(
                "INSERT INTO devices (id, name, provider, registration, created_at) VALUES (?, ?, 'fcm', ?, ?)"
            );
            setupDb.transaction(() => {
                for (const device of seededDevices) {
                    insert.run(device.id, device.name, JSON.stringify({ token: device.token }), device.createdAt);
                }
            })();
            setupDb.exec(`
                CREATE TRIGGER host_fcm_prune_block
                BEFORE DELETE ON devices
                WHEN OLD.id = 'host-fcm-prune-blocked'
                BEGIN
                    SELECT RAISE(ABORT, '${triggerCanary}');
                END;
            `);
        } finally {
            setupDb.close();
        }

        const seededList = (await callHttp(host, AdminDashboardOperations.listDevices)) as {
            data: { devices: Array<{ id: string }> };
        };
        assert.deepEqual(
            seededList.data.devices.map(device => device.id).sort(),
            seededDevices.map(device => device.id).sort(),
            "the real store starts with all four physical registrations"
        );

        const firstFailure = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(firstFailure.status, 200);
        const firstFailureText = await firstFailure.text();
        assert.deepEqual(JSON.parse(firstFailureText), {
            status: 200,
            message: "Success",
            data: { total: 2, sent: 0, failed: 2, configured: true }
        });
        for (const value of [
            privateKey,
            accessToken,
            providerCanary,
            triggerCanary,
            ...seededDevices.flatMap(device => [device.id, device.name, device.token])
        ]) {
            assert.equal(firstFailureText.includes(value), false, "the aggregate failure stays counts-only");
        }
        assert.equal(signatures, 1, "both unique sends use one signed OAuth mint");
        assert.equal(signerReceivedConfiguredKey, true, "the signer receives the configured private key");
        assert.equal(
            outboundUrls.filter(url => url === "https://oauth2.googleapis.com/token").length,
            1,
            "both sends share one OAuth request"
        );
        assert.equal(
            outboundUrls.filter(url => url.includes(":send")).length,
            2,
            "four rows collapse to two unique provider sends"
        );
        assert.deepEqual(outboundTokens.slice().sort(), [duplicateToken, independentToken].sort());
        const pruneFailureLogs = capturedLogs.filter(
            entry =>
                entry.level === "warn" &&
                entry.line.includes("push dead target prune failed; provider=fcm target_state=dead; details=omitted")
        );
        assert.equal(pruneFailureLogs.length, 1, "the blocked row reaches and rejects the real prune callback once");
        const capturedLogText = capturedLogs.map(entry => entry.line).join("\n");
        for (const value of [
            privateKey,
            accessToken,
            providerCanary,
            triggerCanary,
            ...seededDevices.flatMap(device => [device.id, device.name, device.token])
        ]) {
            assert.equal(capturedLogText.includes(value), false, "the composed host logs omit private prune data");
        }

        const retained = (await callHttp(host, AdminDashboardOperations.listDevices)) as {
            data: {
                devices: Array<{
                    id: string;
                    name: string;
                    provider: string;
                    createdAt: number;
                }>;
            };
        };
        assert.deepEqual(
            retained.data.devices,
            [{ id: blockedId, name: blockedName, provider: "fcm", createdAt: 100 }],
            "one blocked deletion does not prevent the other duplicate or independent cleanup"
        );
        const retainedText = JSON.stringify(retained);
        for (const value of [privateKey, duplicateToken, independentToken, providerCanary, triggerCanary]) {
            assert.equal(
                retainedText.includes(value),
                false,
                "the safe device list omits provider and cleanup secrets"
            );
        }

        const dropTriggerDb = new Database(configDbPath, { fileMustExist: true });
        try {
            dropTriggerDb.exec("DROP TRIGGER host_fcm_prune_block");
        } finally {
            dropTriggerDb.close();
        }
        const providerWorkBeforeRetry = {
            urls: outboundUrls.length,
            tokens: outboundTokens.length,
            signatures
        };
        const retry = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(retry.status, 200);
        const retryText = await retry.text();
        assert.deepEqual(JSON.parse(retryText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        for (const value of [privateKey, duplicateToken, providerCanary, triggerCanary, blockedId, blockedName]) {
            assert.equal(retryText.includes(value), false, "the cleanup retry stays counts-only");
        }
        assert.deepEqual(
            { urls: outboundUrls.length, tokens: outboundTokens.length, signatures },
            {
                urls: providerWorkBeforeRetry.urls + 1,
                tokens: providerWorkBeforeRetry.tokens + 1,
                signatures: providerWorkBeforeRetry.signatures
            },
            "the retry sends once with the cached OAuth token"
        );
        assert.equal(outboundTokens.at(-1), duplicateToken);
        assert.deepEqual(
            ((await callHttp(host, AdminDashboardOperations.listDevices)) as { data: { devices: unknown[] } }).data
                .devices,
            [],
            "the retry removes the formerly blocked row"
        );

        const providerWorkBeforeNoTargets = {
            urls: outboundUrls.length,
            tokens: outboundTokens.length,
            signatures
        };
        const noTargets = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(noTargets.status, 200);
        assert.deepEqual(JSON.parse(await noTargets.text()), {
            status: 200,
            message: "Success",
            data: { total: 0, sent: 0, failed: 0, configured: true }
        });
        assert.deepEqual(
            { urls: outboundUrls.length, tokens: outboundTokens.length, signatures },
            providerWorkBeforeNoTargets,
            "the final no-target request performs no OAuth, signing, or FCM work"
        );
    } finally {
        await host?.close();
    }
});

test("the real backend composes mixed FCM and Web Push partial fanout", async () => {
    let host: TestBackendHost | null = null;
    const projectId = "host-mixed-fanout-project";
    const clientEmail = "firebase-adminsdk@host-mixed-fanout-project.iam.gserviceaccount.com";
    const privateKey = "HOST_MIXED_FANOUT_FCM_PRIVATE_KEY_NEVER_ECHOED";
    const accessToken = "HOST_MIXED_FANOUT_FCM_ACCESS_TOKEN_NEVER_ECHOED";
    const fcmToken = "HOST_MIXED_FANOUT_FCM_TOKEN_NEVER_ECHOED";
    const fcmName = "HOST_MIXED_FANOUT_FCM_NAME";
    const fcmProviderCanary = "HOST_MIXED_FANOUT_FCM_PROVIDER_BODY_NEVER_ECHOED";
    const publicAddress = "93.184.216.34";
    const webPushEndpoint = "https://push.example.com/sub/HOST_MIXED_FANOUT_ENDPOINT_NEVER_ECHOED";
    const webPushName = "HOST_MIXED_FANOUT_WEB_PUSH_NAME";
    const webPushSubject = "mailto:host-mixed-fanout@example.com";
    const userAgent = createECDH("prime256v1");
    userAgent.generateKeys();
    const p256dh = userAgent.getPublicKey().toString("base64url");
    const auth = randomBytes(16).toString("base64url");
    const fcmUrls: string[] = [];
    const fcmTokens: string[] = [];
    const resolvedHostnames: string[] = [];
    const webPushRequests: Array<{ url: string; signalWasLive: boolean }> = [];
    const capturedLogs: Array<{ level: string; line: string }> = [];
    let signatures = 0;
    let signerReceivedConfiguredKey = false;
    let oauthGrantMatched = false;
    let fcmAuthorizationMatched = false;

    try {
        host = await TestBackendHost.create({
            fcmFetch: async (url, init) => {
                fcmUrls.push(url);
                if (url === "https://oauth2.googleapis.com/token") {
                    const form = new URLSearchParams(init.body);
                    oauthGrantMatched =
                        form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
                        Boolean(form.get("assertion"));
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ access_token: accessToken, expires_in: 3600 })
                    };
                }

                assert.equal(url, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`);
                fcmAuthorizationMatched = init.headers.Authorization === `Bearer ${accessToken}`;
                const body = JSON.parse(init.body) as { message: { token: string } };
                fcmTokens.push(body.message.token);
                return {
                    ok: false,
                    status: 400,
                    text: async () => fcmProviderCanary
                };
            },
            fcmSign: (_signingInput, receivedPrivateKey) => {
                signatures += 1;
                signerReceivedConfiguredKey = receivedPrivateKey === privateKey;
                return "HOST_MIXED_FANOUT_FCM_SIGNATURE";
            },
            webPushTestAdapter: {
                resolver: async hostname => {
                    resolvedHostnames.push(hostname);
                    return [{ address: publicAddress, family: 4 }];
                },
                fetch: async (url, init) => {
                    webPushRequests.push({
                        url,
                        signalWasLive: init.signal instanceof AbortSignal && !init.signal.aborted
                    });
                    return {
                        ok: true,
                        status: 201,
                        peerAddress: publicAddress,
                        text: async () => ""
                    };
                }
            },
            logger: createConsoleLogger("host-mixed-fanout-test", {
                level: "trace",
                sink: (level, line) => capturedLogs.push({ level, line })
            })
        });

        assert.deepEqual(fcmUrls, [], "an unconfigured mixed host performs no FCM work");
        assert.equal(signatures, 0, "an unconfigured mixed host performs no FCM signing");
        assert.deepEqual(resolvedHostnames, [], "an unconfigured mixed host performs no Web Push DNS work");
        assert.deepEqual(webPushRequests, [], "an unconfigured mixed host performs no Web Push request");

        const savedFcm = await host.fetch(
            AdminDashboardOperations.setFcmServiceAccount.path,
            {
                method: AdminDashboardOperations.setFcmServiceAccount.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId, clientEmail, privateKey })
            },
            "local-admin"
        );
        assert.equal(savedFcm.status, 200);
        const savedFcmText = await savedFcm.text();
        assert.equal(savedFcmText.includes(privateKey), false, "the FCM save response omits the private key");

        const generatedVapid = await host.fetch(
            AdminDashboardOperations.generateVapidKeys.path,
            {
                method: AdminDashboardOperations.generateVapidKeys.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ subject: webPushSubject })
            },
            "local-admin"
        );
        assert.equal(generatedVapid.status, 200);
        const generatedVapidText = await generatedVapid.text();
        assert.doesNotMatch(generatedVapidText, /privateKey|vapidPrivateKey/i);

        const registeredFcm = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: fcmName, provider: "fcm", token: fcmToken })
        });
        assert.equal(registeredFcm.status, 200);
        const registeredFcmText = await registeredFcm.text();
        const registeredFcmEnvelope = JSON.parse(registeredFcmText) as { data: { id: string } };
        assert.ok(registeredFcmEnvelope.data.id);
        assert.equal(registeredFcmText.includes(fcmToken), false, "the FCM registration omits its token");

        const registeredWebPush = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: webPushName,
                provider: "webpush",
                subscription: { endpoint: webPushEndpoint, keys: { p256dh, auth } }
            })
        });
        assert.equal(registeredWebPush.status, 200);
        const registeredWebPushText = await registeredWebPush.text();
        const registeredWebPushEnvelope = JSON.parse(registeredWebPushText) as { data: { id: string } };
        assert.ok(registeredWebPushEnvelope.data.id);
        for (const value of [webPushEndpoint, p256dh, auth]) {
            assert.equal(
                registeredWebPushText.includes(value),
                false,
                "the Web Push registration omits subscription data"
            );
        }

        assert.deepEqual(fcmUrls, [], "configuration and registration perform no FCM request");
        assert.equal(signatures, 0, "configuration and registration perform no FCM signing");
        assert.deepEqual(resolvedHostnames, [], "configuration and registration perform no Web Push DNS work");
        assert.deepEqual(webPushRequests, [], "configuration and registration perform no Web Push request");

        const partial = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(partial.status, 200);
        const partialText = await partial.text();
        assert.deepEqual(JSON.parse(partialText), {
            status: 200,
            message: "Success",
            data: { total: 2, sent: 1, failed: 1, configured: true }
        });
        for (const value of [
            privateKey,
            accessToken,
            fcmToken,
            fcmName,
            fcmProviderCanary,
            registeredFcmEnvelope.data.id,
            webPushEndpoint,
            p256dh,
            auth,
            webPushName,
            registeredWebPushEnvelope.data.id,
            host.password,
            host.localAuthToken
        ]) {
            assert.equal(partialText.includes(value), false, "the mixed partial result stays counts-only");
        }

        const deliveryFailureLogs = capturedLogs.filter(entry => entry.line.includes("push delivery failed;"));
        assert.deepEqual(
            deliveryFailureLogs,
            [
                {
                    level: "warn",
                    line: "[warn] host-mixed-fanout-test: push delivery failed; provider=fcm target_state=live; status=400"
                }
            ],
            "the aggregate failure is attributable only to the FCM branch"
        );
        const capturedLogText = capturedLogs.map(entry => entry.line).join("\n");
        for (const value of [
            privateKey,
            accessToken,
            fcmToken,
            fcmName,
            fcmProviderCanary,
            registeredFcmEnvelope.data.id,
            webPushEndpoint,
            p256dh,
            auth,
            webPushName,
            registeredWebPushEnvelope.data.id
        ]) {
            assert.equal(capturedLogText.includes(value), false, "the mixed dispatch logs omit private target data");
        }

        assert.equal(signatures, 1, "the FCM branch mints exactly one OAuth signature");
        assert.equal(signerReceivedConfiguredKey, true, "the FCM signer receives the configured private key");
        assert.equal(oauthGrantMatched, true, "the FCM OAuth request carries the JWT bearer grant");
        assert.equal(fcmAuthorizationMatched, true, "the FCM send carries the minted bearer token");
        assert.deepEqual(fcmUrls, [
            "https://oauth2.googleapis.com/token",
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
        ]);
        assert.deepEqual(fcmTokens, [fcmToken], "the FCM target receives exactly one provider attempt");
        assert.deepEqual(resolvedHostnames, ["push.example.com"], "the Web Push target is resolved exactly once");
        assert.deepEqual(
            webPushRequests,
            [{ url: webPushEndpoint, signalWasLive: true }],
            "the independent Web Push target succeeds through one live request"
        );

        const retained = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retained.status, 200);
        const retainedText = await retained.text();
        const retainedEnvelope = JSON.parse(retainedText) as {
            data: {
                devices: Array<{ id: string; name: string; provider: string; createdAt: number }>;
            };
        };
        assert.equal(
            retainedEnvelope.data.devices.length,
            2,
            "a live FCM failure and Web Push success retain both targets"
        );
        const retainedById = new Map(retainedEnvelope.data.devices.map(device => [device.id, device]));
        assert.deepEqual(retainedById.get(registeredFcmEnvelope.data.id), {
            id: registeredFcmEnvelope.data.id,
            name: fcmName,
            provider: "fcm",
            createdAt: retainedById.get(registeredFcmEnvelope.data.id)?.createdAt
        });
        assert.deepEqual(retainedById.get(registeredWebPushEnvelope.data.id), {
            id: registeredWebPushEnvelope.data.id,
            name: webPushName,
            provider: "webpush",
            createdAt: retainedById.get(registeredWebPushEnvelope.data.id)?.createdAt
        });
        assert.equal(Number.isSafeInteger(retainedById.get(registeredFcmEnvelope.data.id)?.createdAt), true);
        assert.equal(Number.isSafeInteger(retainedById.get(registeredWebPushEnvelope.data.id)?.createdAt), true);
        for (const value of [privateKey, accessToken, fcmToken, fcmProviderCanary, webPushEndpoint, p256dh, auth]) {
            assert.equal(retainedText.includes(value), false, "the retained device summaries omit provider secrets");
        }
    } finally {
        const finalRoot = host?.userDataPath;
        await host?.close();
        if (finalRoot) {
            assert.equal(fs.existsSync(finalRoot), false, "mixed-fanout cleanup removes the isolated root");
        }
    }
});

test("the real test host retains paired Web Push adapters and composes provider failures across reset", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    const publicAddress = "93.184.216.34";
    const endpoint = "https://push.example.com/sub/HOST_WEB_PUSH_ENDPOINT_NEVER_ECHOED";
    const deviceName = "HOST_WEB_PUSH_DEVICE_NAME_NEVER_ECHOED";
    const subject = "mailto:host-webpush@example.com";
    const userAgent = createECDH("prime256v1");
    userAgent.generateKeys();
    const p256dh = userAgent.getPublicKey().toString("base64url");
    const auth = randomBytes(16).toString("base64url");
    const transientProviderCanary = "HOST_WEB_PUSH_TRANSIENT_BODY_NEVER_ECHOED";
    const deadProviderCanary = "HOST_WEB_PUSH_DEAD_BODY_NEVER_ECHOED";
    let providerStatus: 201 | 410 | 503 = 201;
    const resolvedHostnames: string[] = [];
    const requests: Array<{
        url: string;
        method: string;
        headers: Record<string, string>;
        body: Buffer;
        redirect: "manual";
        signalWasLive: boolean;
    }> = [];
    const responseTexts: string[] = [];

    try {
        host = await TestBackendHost.create({
            webPushTestAdapter: {
                resolver: async hostname => {
                    resolvedHostnames.push(hostname);
                    return [{ address: publicAddress, family: 4 }];
                },
                fetch: async (url, init) => {
                    const responseStatus = providerStatus;
                    const responseText =
                        responseStatus === 503
                            ? transientProviderCanary
                            : responseStatus === 410
                              ? deadProviderCanary
                              : "";
                    requests.push({
                        url,
                        method: init.method,
                        headers: { ...init.headers },
                        body: Buffer.from(init.body),
                        redirect: init.redirect,
                        signalWasLive: init.signal instanceof AbortSignal && !init.signal.aborted
                    });
                    return {
                        ok: responseStatus === 201,
                        status: responseStatus,
                        peerAddress: publicAddress,
                        text: async () => responseText
                    };
                }
            }
        });
        assert.deepEqual(resolvedHostnames, [], "an unconfigured host performs no Web Push DNS work");
        assert.deepEqual(
            requests.map(request => request.url),
            [],
            "an unconfigured host performs no Web Push request"
        );

        const originalRoot = host.userDataPath;
        await host.reset();
        assert.equal(fs.existsSync(originalRoot), false, "reset removes the previous isolated host root");
        assert.deepEqual(resolvedHostnames, [], "reset does not resolve a Web Push endpoint");
        assert.deepEqual(
            requests.map(request => request.url),
            [],
            "reset preserves the request adapter without invoking it"
        );

        const generated = await host.fetch(
            AdminDashboardOperations.generateVapidKeys.path,
            {
                method: AdminDashboardOperations.generateVapidKeys.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ subject })
            },
            "local-admin"
        );
        assert.equal(generated.status, 200);
        const generatedText = await generated.text();
        responseTexts.push(generatedText);
        const generatedEnvelope = JSON.parse(generatedText) as {
            data: { success: boolean; publicKey: string };
        };
        assert.deepEqual(Object.keys(generatedEnvelope.data).sort(), ["publicKey", "success"]);
        assert.equal(generatedEnvelope.data.success, true);
        assert.ok(generatedEnvelope.data.publicKey.length > 0);
        assert.doesNotMatch(generatedText, /privateKey|vapidPrivateKey/i);

        const registered = await host.fetch("/api/v1/devices", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: deviceName,
                provider: "webpush",
                subscription: { endpoint, keys: { p256dh, auth } }
            })
        });
        assert.equal(registered.status, 200);
        const registeredText = await registered.text();
        responseTexts.push(registeredText);
        const registeredEnvelope = JSON.parse(registeredText) as { data: { id: string } };
        assert.ok(registeredEnvelope.data.id);
        assert.deepEqual(resolvedHostnames, [], "configuration and registration perform no DNS work");
        assert.deepEqual(
            requests.map(request => request.url),
            [],
            "configuration and registration perform no provider request"
        );

        const providerWorkBeforeStatus = {
            requests: requests.length,
            resolutions: resolvedHostnames.length
        };
        socket = await connectSocket(host);
        const httpStatus = await callHttp(host, AdminDashboardOperations.getWebPushStatus);
        const socketStatus = await callSocket(socket, AdminDashboardOperations.getWebPushStatus);
        assert.deepEqual(
            httpStatus,
            {
                status: 200,
                message: "Success",
                data: {
                    publicKey: generatedEnvelope.data.publicKey,
                    enabled: true,
                    configured: true,
                    subject
                }
            },
            "configured Web Push HTTP status stays exact"
        );
        assert.deepEqual(socketStatus, httpStatus, "configured Web Push status must match over HTTP and Socket.IO");
        assert.deepEqual(
            { requests: requests.length, resolutions: resolvedHostnames.length },
            providerWorkBeforeStatus,
            "connecting and reading configured Web Push status performs no DNS or provider work"
        );
        const statusText = JSON.stringify([httpStatus, socketStatus]);
        assert.doesNotMatch(statusText, /privateKey|vapidPrivateKey/i);
        for (const value of [
            endpoint,
            p256dh,
            auth,
            registeredEnvelope.data.id,
            deviceName,
            host.password,
            host.localAuthToken
        ]) {
            assert.equal(
                statusText.includes(value),
                false,
                "Web Push status omits host secrets and unrelated subscription data"
            );
        }
        responseTexts.push(statusText);

        const delivered = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(delivered.status, 200);
        const deliveredText = await delivered.text();
        responseTexts.push(deliveredText);
        assert.deepEqual(JSON.parse(deliveredText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 1, failed: 0, configured: true }
        });

        assert.deepEqual(resolvedHostnames, ["push.example.com"]);
        const request = requests.at(0);
        assert.equal(requests.length, 1);
        assert.ok(request);
        assert.equal(request.url, endpoint);
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "manual");
        assert.equal(request.signalWasLive, true, "the provider request carries a live deadline signal");
        assert.deepEqual(Object.keys(request.headers).sort(), [
            "Authorization",
            "Content-Encoding",
            "Content-Type",
            "TTL",
            "Urgency"
        ]);
        assert.match(request.headers.Authorization ?? "", /^vapid t=/);
        assert.equal(
            request.headers.Authorization?.endsWith(`, k=${generatedEnvelope.data.publicKey}`),
            true,
            "the VAPID authorization names the generated public key"
        );
        assert.equal(request.headers["Content-Encoding"], "aes128gcm");
        assert.equal(request.headers["Content-Type"], "application/octet-stream");
        assert.equal(request.headers.TTL, "2419200");
        assert.equal(request.headers.Urgency, "high");
        assert.ok(request.body.length > 80, "the request contains an encrypted Web Push record");
        assert.equal(
            request.body.includes(Buffer.from("Test notification from your Gator server")),
            false,
            "the provider adapter does not receive the notification body in plaintext"
        );

        providerStatus = 503;
        const transientFailure = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(transientFailure.status, 200);
        const transientFailureText = await transientFailure.text();
        responseTexts.push(transientFailureText);
        assert.deepEqual(JSON.parse(transientFailureText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        for (const value of [transientProviderCanary, registeredEnvelope.data.id, deviceName, endpoint, p256dh, auth]) {
            assert.equal(transientFailureText.includes(value), false, "transient failure output stays counts-only");
        }

        const retainedDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(retainedDevices.status, 200);
        const retainedDevicesText = await retainedDevices.text();
        const retainedEnvelope = JSON.parse(retainedDevicesText) as {
            data: { devices: Array<{ id: string; name: string; provider: string }> };
        };
        assert.equal(retainedEnvelope.data.devices.length, 1, "a transient provider failure retains the target");
        assert.equal(retainedEnvelope.data.devices[0]?.id, registeredEnvelope.data.id);
        assert.equal(retainedEnvelope.data.devices[0]?.name, deviceName);
        assert.equal(retainedEnvelope.data.devices[0]?.provider, "webpush");
        assert.equal(retainedDevicesText.includes(endpoint), false);
        assert.equal(retainedDevicesText.includes(p256dh), false);
        assert.equal(retainedDevicesText.includes(auth), false);

        providerStatus = 410;
        const deadFailure = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(deadFailure.status, 200);
        const deadFailureText = await deadFailure.text();
        responseTexts.push(deadFailureText);
        assert.deepEqual(JSON.parse(deadFailureText), {
            status: 200,
            message: "Success",
            data: { total: 1, sent: 0, failed: 1, configured: true }
        });
        for (const value of [deadProviderCanary, registeredEnvelope.data.id, deviceName, endpoint, p256dh, auth]) {
            assert.equal(deadFailureText.includes(value), false, "dead-target failure output stays counts-only");
        }

        const prunedDevices = await host.fetch(AdminDashboardOperations.listDevices.path);
        assert.equal(prunedDevices.status, 200);
        const prunedDevicesText = await prunedDevices.text();
        assert.deepEqual((JSON.parse(prunedDevicesText) as { data: { devices: unknown[] } }).data.devices, []);

        assert.equal(requests.length, 3, "each configured delivery attempt performs one provider request");
        assert.equal(resolvedHostnames.length, 3, "each configured delivery attempt resolves its endpoint");
        const providerTrafficBeforeNoTargets = {
            requests: requests.length,
            resolutions: resolvedHostnames.length
        };

        const noTargets = await host.fetch(
            AdminDashboardOperations.sendTestNotification.path,
            {
                method: AdminDashboardOperations.sendTestNotification.method
            },
            "local-admin"
        );
        assert.equal(noTargets.status, 200);
        const noTargetsText = await noTargets.text();
        responseTexts.push(noTargetsText);
        assert.deepEqual(JSON.parse(noTargetsText), {
            status: 200,
            message: "Success",
            data: { total: 0, sent: 0, failed: 0, configured: true }
        });
        assert.deepEqual(
            { requests: requests.length, resolutions: resolvedHostnames.length },
            providerTrafficBeforeNoTargets,
            "a configured send with no targets performs no provider traffic"
        );
        assert.deepEqual(resolvedHostnames, ["push.example.com", "push.example.com", "push.example.com"]);
        assert.deepEqual(
            requests.map(item => item.url),
            [endpoint, endpoint, endpoint]
        );
        assert.equal(
            requests.every(item => item.signalWasLive),
            true
        );

        const selectedPublicText = responseTexts.join("\n");
        const privateValues = [
            ["subscription endpoint", endpoint],
            ["subscription public key", p256dh],
            ["subscription auth secret", auth],
            ["transient provider body", transientProviderCanary],
            ["dead provider body", deadProviderCanary]
        ] as const;
        for (const [label, value] of privateValues) {
            assert.equal(
                selectedPublicText.includes(value),
                false,
                `configuration and delivery responses must omit the ${label}`
            );
        }

        socket.disconnect();
        socket = null;
        const finalRoot = host.userDataPath;
        await host.close();
        host = null;
        assert.equal(fs.existsSync(finalRoot), false, "close removes the final isolated host root");
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend shares runtime-status snapshots across HTTP and Socket.IO", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);
        host.permissions.list = () => [
            { name: "Full Disk Access", pass: true },
            { name: "Accessibility", pass: false },
            { name: "Contacts", pass: true }
        ];
        const operations = [
            AdminDashboardOperations.getPermissions,
            AdminDashboardOperations.getPrivateApiRequirements,
            AdminDashboardOperations.getPrivateApiStatus
        ] as const;

        for (const operation of operations) {
            const denied = await host.fetch(operation.path, {}, "none");
            assert.equal(denied.status, 401, `${operation.name} requires password authentication`);

            const firstClass = await callHttp(host, operation);
            const firstClassSocket = await callSocket(socket, operation);
            assert.deepEqual(
                firstClassSocket,
                firstClass,
                `${operation.name} must return the same envelope over HTTP and Socket.IO`
            );
        }

        assert.deepEqual(await callHttp(host, AdminDashboardOperations.getPermissions), {
            status: 200,
            message: "Success",
            data: [
                { name: "Full Disk Access", pass: true },
                { name: "Accessibility", pass: false },
                { name: "Contacts", pass: true }
            ]
        });

        assert.deepEqual(await callHttp(host, AdminDashboardOperations.getPrivateApiStatus), {
            status: 200,
            message: "Success",
            data: {
                available: false,
                connected: false,
                enabled: false,
                unavailable_reason: "trusted_helper_unavailable",
                ft_available: false,
                ft_connected: false,
                ft_enabled: false,
                ft_unavailable_reason: "trusted_helper_unavailable",
                messages_helper: { state: "unavailable" }
            }
        });
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend enforces shared list, create, and update webhook contracts over HTTP and Socket.IO", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);
        const createSecret = CREATE_WEBHOOK_INPUT_FIXTURE.secret;
        assert.ok(typeof createSecret === "string", "canonical webhook fixture must include its signing secret");
        const deniedEnvelope = {
            status: 403,
            message: "Forbidden",
            error: {
                type: "admin_only",
                message: "admin operation requires local access"
            }
        };
        const socketInputs = [
            [AdminDashboardOperations.listWebhooks, {}],
            [AdminDashboardOperations.createWebhook, CREATE_WEBHOOK_INPUT_FIXTURE],
            [AdminDashboardOperations.updateWebhook, { id: "password-denied", events: [] }]
        ] as const;
        for (const [operation, input] of socketInputs) {
            assert.deepEqual(
                await callSocket(socket, operation, input),
                deniedEnvelope,
                `${operation.name} must remain local-admin-only over Socket.IO`
            );
        }

        const passwordList = await host.fetch(AdminDashboardOperations.listWebhooks.path);
        assert.equal(passwordList.status, 403);
        assert.deepEqual(await passwordList.json(), deniedEnvelope);
        const passwordCreate = await host.fetch(AdminDashboardOperations.createWebhook.path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(CREATE_WEBHOOK_INPUT_FIXTURE)
        });
        assert.equal(passwordCreate.status, 403);
        assert.deepEqual(await passwordCreate.json(), deniedEnvelope);
        const passwordUpdate = await host.fetch(
            AdminDashboardOperations.updateWebhook.path.replace(":id", "password-denied"),
            {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ events: [] })
            }
        );
        assert.equal(passwordUpdate.status, 403);
        assert.deepEqual(await passwordUpdate.json(), deniedEnvelope);

        const empty = await host.fetch(AdminDashboardOperations.listWebhooks.path, {}, "local-admin");
        assert.equal(empty.status, 200);
        assert.deepEqual(await empty.json(), {
            status: 200,
            message: "Success",
            data: { webhooks: [] }
        });

        const create = await host.fetch(
            AdminDashboardOperations.createWebhook.path,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(CREATE_WEBHOOK_INPUT_FIXTURE)
            },
            "local-admin"
        );
        assert.equal(create.status, 200);
        const createBody = (await create.json()) as {
            data: {
                id: string;
                url: string;
                events: string[];
                createdAt: number;
                lastUsedAt: number | null;
                secretConfigured: boolean;
            };
        };
        assert.deepEqual(createBody.data, {
            id: createBody.data.id,
            url: CREATE_WEBHOOK_INPUT_FIXTURE.url,
            events: CREATE_WEBHOOK_INPUT_FIXTURE.events,
            createdAt: createBody.data.createdAt,
            lastUsedAt: null,
            secretConfigured: true
        });
        assert.equal(typeof createBody.data.id, "string");
        assert.equal(typeof createBody.data.createdAt, "number");
        assert.doesNotMatch(JSON.stringify(createBody), new RegExp(createSecret));

        const updatePath = AdminDashboardOperations.updateWebhook.path.replace(
            ":id",
            encodeURIComponent(createBody.data.id)
        );
        const update = await host.fetch(
            updatePath,
            {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ events: UPDATE_WEBHOOK_INPUT_FIXTURE.events })
            },
            "local-admin"
        );
        assert.equal(update.status, 200);
        const updateBody = (await update.json()) as { data: Record<string, unknown> };
        assert.deepEqual(updateBody.data, {
            id: createBody.data.id,
            url: CREATE_WEBHOOK_INPUT_FIXTURE.url,
            events: UPDATE_WEBHOOK_INPUT_FIXTURE.events,
            createdAt: createBody.data.createdAt,
            lastUsedAt: null,
            secretConfigured: true
        });
        assert.doesNotMatch(JSON.stringify(updateBody), new RegExp(createSecret));

        const invalidCanary = "PRIVATE_INVALID_WEBHOOK_CANARY";
        const invalid = await host.fetch(
            AdminDashboardOperations.createWebhook.path,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ url: "https://127.0.0.1/private", privateCanary: invalidCanary })
            },
            "local-admin"
        );
        assert.equal(invalid.status, 400);
        assert.doesNotMatch(await invalid.text(), new RegExp(invalidCanary));

        const list = await host.fetch(AdminDashboardOperations.listWebhooks.path, {}, "local-admin");
        assert.equal(list.status, 200);
        const listBody = (await list.json()) as { data: { webhooks: unknown[] } };
        assert.equal(listBody.data.webhooks.length, 1, "denied and invalid calls have no store effects");
        assert.deepEqual(listBody.data.webhooks[0], updateBody.data);
        assert.doesNotMatch(JSON.stringify(listBody), new RegExp(createSecret));
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend enforces the shared local-admin webhook deletion contract", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);
        const create = await host.fetch(
            "/api/v1/webhook",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    url: "https://hooks.example.com/delete-contract",
                    events: ["new-message"]
                })
            },
            "local-admin"
        );
        assert.equal(create.status, 200);
        const created = (await create.json()) as { data: { id: string } };
        const itemPath = AdminDashboardOperations.deleteWebhook.path.replace(
            ":id",
            encodeURIComponent(created.data.id)
        );

        const denied = await host.fetch(itemPath, { method: "DELETE" });
        assert.equal(denied.status, 403);
        const deniedEnvelope = await denied.json();
        assert.equal((deniedEnvelope as { error?: { type?: string } }).error?.type, "admin_only");
        assert.deepEqual(
            await callSocket(socket, AdminDashboardOperations.deleteWebhook, { id: created.data.id }),
            deniedEnvelope,
            "a password-authenticated socket cannot delete a webhook"
        );

        const listAfterDenied = await host.fetch("/api/v1/webhook", {}, "local-admin");
        assert.equal(listAfterDenied.status, 200);
        assert.equal(((await listAfterDenied.json()) as { data: { webhooks: unknown[] } }).data.webhooks.length, 1);

        const invalidPath = AdminDashboardOperations.deleteWebhook.path.replace(
            ":id",
            encodeURIComponent("legacy/webhook")
        );
        const invalid = await host.fetch(invalidPath, { method: "DELETE" }, "local-admin");
        assert.equal(invalid.status, 400);

        const removed = await host.fetch(itemPath, { method: "DELETE" }, "local-admin");
        assert.equal(removed.status, 200);
        assert.deepEqual(await removed.json(), {
            status: 200,
            message: "Success",
            data: DELETE_WEBHOOK_SUCCESS_FIXTURE
        });

        const missing = await host.fetch(itemPath, { method: "DELETE" }, "local-admin");
        assert.equal(missing.status, 404);
        assert.equal(((await missing.json()) as { error?: { type?: string } }).error?.type, "webhook_not_found");
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend keeps fresh-install RCS status local-admin-only and truthful", async () => {
    let host: TestBackendHost | null = null;
    let socket: Socket | null = null;
    try {
        host = await TestBackendHost.create();
        socket = await connectSocket(host);

        const deniedEnvelope = {
            status: 403,
            message: "Forbidden",
            error: {
                type: "admin_only",
                message: "admin operation requires local access"
            }
        };
        for (const operation of [AdminDashboardOperations.getRcsStatus, AdminDashboardOperations.getRcsPairStatus]) {
            const passwordResponse = await host.fetch(operation.path);
            assert.equal(passwordResponse.status, 403);
            assert.deepEqual(await passwordResponse.json(), deniedEnvelope);
            assert.deepEqual(
                await callSocket(socket, operation),
                deniedEnvelope,
                `a password-authenticated socket cannot acquire ${operation.name}`
            );
        }

        const pairStartInput = { cookies: "SID=PRIVATE_PAIR_AUTH_CANARY" };
        const pairStartPassword = await host.fetch(AdminDashboardOperations.startRcsPairing.path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(pairStartInput)
        });
        assert.equal(pairStartPassword.status, 403);
        assert.deepEqual(await pairStartPassword.json(), deniedEnvelope);
        assert.deepEqual(
            await callSocket(socket, AdminDashboardOperations.startRcsPairing, pairStartInput),
            deniedEnvelope,
            "a password-authenticated socket cannot start RCS pairing"
        );

        const unpairPassword = await host.fetch(AdminDashboardOperations.unpairRcs.path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(unpairPassword.status, 403);
        assert.deepEqual(await unpairPassword.json(), deniedEnvelope);
        assert.deepEqual(
            await callSocket(socket, AdminDashboardOperations.unpairRcs),
            deniedEnvelope,
            "a password-authenticated socket cannot destructively unpair RCS"
        );

        const statusResponse = await host.fetch(AdminDashboardOperations.getRcsStatus.path, {}, "local-admin");
        assert.equal(statusResponse.status, 200);
        const statusEnvelope = (await statusResponse.json()) as {
            status: number;
            message: string;
            data: Record<string, unknown>;
        };
        assert.equal(typeof statusEnvelope.data.available, "boolean");
        const statusData = statusEnvelope.data.available
            ? {
                  available: true,
                  enabled: false,
                  running: false,
                  paired: false,
                  connected: false,
                  state: "disabled"
              }
            : {
                  available: false,
                  enabled: false,
                  running: false,
                  paired: false,
                  connected: false,
                  state: "unavailable"
              };
        assert.deepEqual(statusEnvelope, {
            status: 200,
            message: "Success",
            data: statusData
        });

        const pairStatusResponse = await host.fetch(AdminDashboardOperations.getRcsPairStatus.path, {}, "local-admin");
        assert.equal(pairStatusResponse.status, 200);
        assert.deepEqual(await pairStatusResponse.json(), {
            status: 200,
            message: "Success",
            data: { state: "disabled" }
        });
    } finally {
        socket?.disconnect();
        await host?.close();
    }
});

test("the real backend rejects fresh-install RCS mutations with one safe retryable envelope", async () => {
    let host: TestBackendHost | null = null;
    try {
        host = await TestBackendHost.create();
        const privateCookieCanary = ["RCS_REAL_HOST_", "PRIVATE_CANARY"].join("");
        const cookies = `SID=${privateCookieCanary}`;
        const invalidUnpairResponse = await host.fetch(
            AdminDashboardOperations.unpairRcs.path,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ privateCanary: privateCookieCanary })
            },
            "local-admin"
        );
        assert.equal(invalidUnpairResponse.status, 400);
        assert.equal((await invalidUnpairResponse.text()).includes(privateCookieCanary), false);
        const scenarios = [
            {
                name: "start pairing",
                path: AdminDashboardOperations.startRcsPairing.path,
                input: { cookies }
            },
            { name: "reauthenticate", path: "/api/v1/rcs/reauth-cookies", input: { cookies } },
            { name: "unpair", path: AdminDashboardOperations.unpairRcs.path, input: {} }
        ] as const;
        const unavailableEnvelope = {
            status: 503,
            message: "Service Unavailable",
            error: {
                message: "The RCS bridge is temporarily unavailable. Try again in a moment.",
                type: "rcs_unavailable",
                retryable: true
            }
        };

        for (const scenario of scenarios) {
            const response = await host.fetch(
                scenario.path,
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(scenario.input)
                },
                "local-admin"
            );
            assert.equal(response.status, 503, `${scenario.name} HTTP status`);
            const serialized = await response.text();
            assert.deepEqual(JSON.parse(serialized), unavailableEnvelope, `${scenario.name} envelope`);
            assert.equal(serialized.includes(privateCookieCanary), false, `${scenario.name} echoed private cookies`);
            assert.equal(
                serialized.includes("cannot be paused safely"),
                false,
                `${scenario.name} exposed internal state`
            );
        }

        const statusResponse = await host.fetch(AdminDashboardOperations.getRcsStatus.path, {}, "local-admin");
        assert.equal(statusResponse.status, 200);
        const statusEnvelope = (await statusResponse.json()) as { data: Record<string, unknown> };
        assert.equal(statusEnvelope.data.enabled, false);
        assert.equal(statusEnvelope.data.running, false);
        assert.equal(statusEnvelope.data.paired, false);
        assert.equal(statusEnvelope.data.connected, false);
    } finally {
        await host?.close();
    }
});
