import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { request as httpRequest } from "node:http";
import https from "node:https";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import Database from "better-sqlite3";
import { io } from "socket.io-client";
import ts from "typescript";
import {
    isLanProxyMode,
    startBbdBackend as startProductionBbdBackend,
    type BackendOptions,
    type RendererLogEntry
} from "../src/backend";
import { toLegacyConfigResponse } from "../src/config/configCompatibility";
import { ApplicationDatabase } from "../src/data/config-db/ApplicationDatabase";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { err, ok } from "../src/core/result";
import { LogBuffer } from "../src/core/logBuffer";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import { NotificationRegistry, type DeliveryResult } from "../src/notifications/NotificationRegistry";
import type { Device, NotificationPayload } from "../src/notifications/types";
import { decryptFcmPayload, FCM_ENCRYPTION_TYPE } from "../src/notifications/fcm/fcmPayloadCrypto";
import { WebhookSubscriber } from "../src/webhooks/WebhookSubscriber";
import { FindMyLauncher } from "../src/findmy/FindMyLauncher";
import { FindMyKeyManager } from "../src/findmy/FindMyKeyManager";
import { AutoStartService } from "../src/host-platform/autoStart";
import { IMessageListener } from "../src/data/imessage/IMessageListener";
import { MANUAL_ROUTE_CONTRACTS } from "../src/api/manualOpenApi";
import type { DdnsFetch } from "../src/networking/CloudflareDdns";
import { AcmeService } from "../src/networking/AcmeService";
import { CertificateService } from "../src/networking/CertificateService";
import { FIND_MY_KEYS_IMPORT_FIXTURE, FIND_MY_KEYS_STATUS_FIXTURE } from "@bluebubbles/admin-contract";

const silent = createConsoleLogger("t", { level: "fatal" });
const realNotificationDispatch = NotificationRegistry.prototype.dispatch;
const NOOP_AUTO_START_RECONCILER: NonNullable<BackendOptions["autoStartReconciler"]> = {
    apply: async () => undefined,
    status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
};
// A backend whose saved settings open Find My at startup would otherwise run /usr/bin/open -a FindMy
// on this Mac, and then ask System Events to hide the app. This runner only records the commands.
const smokeFindMyCommands: string[] = [];
const RECORDING_FIND_MY_RUNNER: NonNullable<BackendOptions["findMyRunner"]> = async command => {
    smokeFindMyCommands.push(command);
};

// A throwaway home for the Messages and FaceTime containers, so no smoke test touches the real ones:
// Gator's upload staging folder and the helpers' socket and handshake files belong inside them. It is
// in /tmp, like the other test homes in this file, because macOS caps socket paths at about 104 bytes.
const SMOKE_PRIVATE_API_HOME = fs.mkdtempSync(path.join("/tmp", "bbd-smoke-home-"));
for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
    fs.mkdirSync(path.join(SMOKE_PRIVATE_API_HOME, "Library", "Containers", bundleId, "Data"), { recursive: true });
}
after(() => fs.rmSync(SMOKE_PRIVATE_API_HOME, { recursive: true, force: true }));

/** Keep every real-composition smoke test inside its declared temporary host boundaries. */
const startBbdBackend = (options: BackendOptions = {}) =>
    startProductionBbdBackend({
        ...options,
        privateApiHomeDir: options.privateApiHomeDir ?? SMOKE_PRIVATE_API_HOME,
        autoStartReconciler: options.autoStartReconciler ?? NOOP_AUTO_START_RECONCILER,
        findMyRunner: options.findMyRunner ?? RECORDING_FIND_MY_RUNNER
    });

test("only string proxy values can opt the primary listener into LAN exposure", () => {
    const probeMalformedConfig = (config: Record<string, unknown>): boolean =>
        isLanProxyMode(config as Parameters<typeof isLanProxyMode>[0]);

    assert.equal(isLanProxyMode({ proxyService: "lan-url" }), true);
    assert.equal(isLanProxyMode({ proxyService: "LAN-URL" }), true, "historical casing remains accepted");
    assert.equal(isLanProxyMode({ proxy_service: "lan-url" }), true, "the healthy legacy fallback remains accepted");
    assert.equal(
        isLanProxyMode({ proxyService: null, proxy_service: "lan-url" }),
        false,
        "an explicit canonical clear prevents a stale LAN alias from broadening exposure"
    );
    assert.equal(
        isLanProxyMode({ proxyService: undefined, proxy_service: "lan-url" }),
        true,
        "the internal canonical deletion marker leaves a healthy legacy fallback available"
    );
    assert.equal(
        isLanProxyMode({ proxyService: "Zrok", proxy_service: "lan-url" }),
        false,
        "an existing non-null canonical value keeps its historical precedence"
    );
    assert.equal(
        isLanProxyMode({ proxyService: "lan-url", proxy_service: "Zrok" }),
        true,
        "the reverse healthy collision keeps canonical LAN exposure"
    );
    assert.equal(
        isLanProxyMode({ proxyService: "lan-url", proxy_service: null }),
        true,
        "a legacy null does not override an existing non-null canonical LAN value"
    );
    assert.equal(
        probeMalformedConfig({ tunnelProvider: "lan" }),
        false,
        "the canonical tunnel label is not listener-exposure authority"
    );
    assert.equal(
        probeMalformedConfig({ tunnel_provider: "lan" }),
        false,
        "the projection-only tunnel alias cannot broaden listener exposure"
    );
    assert.equal(
        probeMalformedConfig({ proxyService: { provider: "lan-url" } }),
        false,
        "an object cannot opt into LAN"
    );
    assert.equal(
        probeMalformedConfig({ proxyService: { provider: "invalid" }, proxy_service: "lan-url" }),
        false,
        "a malformed canonical value cannot reveal a valid LAN alias"
    );
    assert.equal(
        probeMalformedConfig({ proxyService: ["lan-url"] }),
        false,
        "an array that stringifies like the LAN label cannot opt into LAN"
    );
});

function createCloudflareDdnsFetch(): { fetch: DdnsFetch; requests: string[] } {
    const requests: string[] = [];
    const fetch: DdnsFetch = async (url, init = { redirect: "manual" }) => {
        requests.push(`${init.method ?? "GET"} ${url}`);
        let body: unknown;
        if (url === "https://1.1.1.1/cdn-cgi/trace") {
            return new Response("fl=1\nip=8.8.4.4\nts=1\n", {
                status: 200,
                headers: { "content-type": "text/plain" }
            }) as Awaited<ReturnType<DdnsFetch>>;
        }
        if (url === "https://api.ipify.org?format=json") {
            body = { ip: "8.8.4.4" };
        } else if (url.includes("/zones?name=")) {
            body = { success: true, result: [{ id: "smoke-zone" }] };
        } else if (url.includes("/dns_records?") && (init.method ?? "GET") === "GET") {
            body = { success: true, result: [] };
        } else if (url.endsWith("/zones/smoke-zone/dns_records") && init.method === "POST") {
            const request = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
            body = { success: true, result: { id: "smoke-record", ...request } };
        } else {
            throw new Error("unexpected smoke Cloudflare request");
        }
        return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" }
        }) as Awaited<ReturnType<DdnsFetch>>;
    };
    return { fetch, requests };
}

function sameCanonicalPath(left: string, right: string): boolean {
    // macOS commonly exposes the temp directory as /var/... while realpath-secured stores open
    // the same inode through /private/var/.... Compare filesystem identities, not lexical aliases.
    return fs.realpathSync.native(left) === fs.realpathSync.native(right);
}

const BACKEND_PRIVATE_CANARIES = [
    "PRIVATE-backend-recipient-+15551234567",
    "PRIVATE-backend-message-body-never-log",
    "PRIVATE-backend-event-name-never-log",
    "PRIVATE-backend-callback-prose-never-log",
    "PRIVATE-backend-cert-path-never-log",
    "https://private:credential@example.test/backend?token=PRIVATE-backend-token"
] as const;

interface BackendLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

function makeBackendLogCapture(): { logger: Logger; entries: BackendLogEntry[] } {
    const entries: BackendLogEntry[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
        };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child: () => logger
    };
    return { logger, entries };
}

function backendPrivateError(code: "EACCES" | "ECONNREFUSED" | "EIO" | "ENOSPC" | "EPERM"): Error {
    return Object.assign(new Error(BACKEND_PRIVATE_CANARIES.join(" | ")), { code, errno: 5 });
}

function assertBackendLogBoundary(capture: { entries: BackendLogEntry[] }): string[] {
    const backendEntries = capture.entries.filter(entry => entry.message.startsWith("backend:"));
    assert.ok(backendEntries.length > 0, "the real composition root emitted reviewed backend logs");
    for (const entry of backendEntries) {
        assert.equal(entry.message.includes("\n"), false, "backend logs stay on one line");
        assert.deepEqual(entry.args, [], "each backend Logger call receives exactly one string");
        for (const canary of BACKEND_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into backend log: ${canary}`);
        }
    }
    return backendEntries.map(entry => `${entry.level}:${entry.message}`);
}

const hasOpenssl = (() => {
    try {
        execFileSync("openssl", ["version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
})();

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function deferred<T>(): {
    promise: Promise<T>;
    resolve(value: T | PromiseLike<T>): void;
    reject(reason?: unknown): void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

async function seedStoredConfig(
    userDataPath: string,
    patch: Parameters<DrizzleConfigStore["setConfig"]>[0]
): Promise<void> {
    const database = new ApplicationDatabase(path.join(userDataPath, "config.db"));
    try {
        await new DrizzleConfigStore(database.connection).setConfig(patch);
    } finally {
        database.close();
    }
}

function seedRawConfigPayload(userDataPath: string, payload: Record<string, unknown>): void {
    const database = new Database(path.join(userDataPath, "config.db"));
    try {
        database.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        database.prepare("INSERT INTO config (key, value) VALUES (?, ?)").run("config", JSON.stringify(payload));
    } finally {
        database.close();
    }
}

function readRawConfigPayload(userDataPath: string): Record<string, unknown> {
    const database = new Database(path.join(userDataPath, "config.db"), {
        readonly: true,
        fileMustExist: true
    });
    try {
        const row = database.prepare("SELECT value FROM config WHERE key = ?").get("config") as { value: string };
        return JSON.parse(row.value) as Record<string, unknown>;
    } finally {
        database.close();
    }
}

/** GET over HTTPS, ignoring the self-signed cert (we only verify the listener serves TLS). */
function httpsGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number }> {
    return new Promise(resolve => {
        https
            .get(url, { rejectUnauthorized: false, headers }, res => {
                res.resume();
                resolve({ status: res.statusCode ?? 0 });
            })
            .on("error", () => resolve({ status: 0 }));
    });
}

function availableLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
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

interface ReservedLoopbackPort {
    server: net.Server;
    port: number;
    close(): Promise<void>;
}

function reserveLoopbackPort(): Promise<ReservedLoopbackPort> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        const onError = (error: Error): void => reject(error);
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", onError);
            const address = server.address();
            if (!address || typeof address === "string") {
                server.close();
                reject(new Error("could not reserve a loopback TCP port"));
                return;
            }
            let closeWork: Promise<void> | undefined;
            resolve({
                server,
                port: address.port,
                close: () => {
                    closeWork ??= new Promise<void>((resolveClose, rejectClose) => {
                        server.close(error => (error ? rejectClose(error) : resolveClose()));
                    });
                    return closeWork;
                }
            });
        });
    });
}

/**
 * Send only an HTTP request's headers and wait for the server's response.
 *
 * Fastify rejects a declared Content-Length above the route limit before reading the body. Using a
 * raw request here makes that production behavior deterministic: no client is still streaming a
 * megabyte after the server has intentionally closed the connection, so an EPIPE cannot hide the
 * 413 response we need to assert.
 */
function postDeclaredJsonLength(url: string, contentLength: number, authorization: string): Promise<number> {
    const target = new URL(url);
    return new Promise((resolve, reject) => {
        let settled = false;
        const request = httpRequest({
            hostname: target.hostname,
            port: Number(target.port),
            path: `${target.pathname}${target.search}`,
            method: "POST",
            headers: {
                "content-type": "application/json",
                "content-length": String(contentLength),
                authorization,
                connection: "close"
            }
        });
        const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            request.destroy();
            reject(new Error("production body-limit response timed out"));
        }, 5_000);

        request.once("response", response => {
            response.resume();
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(response.statusCode ?? 0);
        });
        request.once("error", error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(error);
        });
        request.flushHeaders();
    });
}

/**
 * Boots the REAL composition root (startBbdBackend) over a real loopback socket and
 * exercises the wired auth, not just components in isolation — the gap the audit flagged
 * (no test imported backend.ts, so "tested but never mounted" controls were invisible).
 */
test("composition root boots; ping/health open, password + local-token trusted, anon rejected", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-smoke-"));
    const separateLogsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-smoke-logs-"));
    const logsDir = path.join(separateLogsRoot, "Gator");
    let backupRoots: readonly string[] | undefined;
    let rendererSocket: ReturnType<typeof io> | undefined;
    const rendererLogs: RendererLogEntry[] = [];
    const cloudflare = createCloudflareDdnsFetch();
    let findMyKeyStatusReads = 0;
    let autoStartApplyCalls = 0;
    let autoStartStatusReads = 0;
    const autoStartAppliedMethods: Array<string | undefined> = [];
    const findMyKeyImportCalls: string[] = [];
    const findMyKeyStatusReader = {
        getStatus: async () => {
            findMyKeyStatusReads += 1;
            return FIND_MY_KEYS_STATUS_FIXTURE;
        }
    };
    fs.chmodSync(dir, 0o755); // migrated install: startup must narrow this before deriving paths
    const retiredIdentityConfig = {
        computerId: "PRIVATE_STARTUP_COMPUTER_CANARY",
        computer_id: "PRIVATE_STARTUP_COMPUTER_ALIAS_CANARY",
        detectedImessage: "PRIVATE_STARTUP_ACCOUNT_CANARY@example.test",
        detected_imessage: "PRIVATE_STARTUP_ACCOUNT_ALIAS_CANARY@example.test"
    };
    const retiredZrokConfig = {
        zrokReserveTunnel: false,
        zrok_reserve_tunnel: true,
        zrokReservedName: "canonical-reserved-name",
        zrok_reserved_name: "legacy-reserved-name"
    };
    const retiredAutoLockConfig = {
        autoLockMac: true,
        auto_lock_mac: false
    };
    seedRawConfigPayload(dir, {
        tutorial_is_done: false,
        ...retiredIdentityConfig,
        ...retiredZrokConfig,
        ...retiredAutoLockConfig
    });
    const logBuffer = new LogBuffer(10);
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"), // absent chat.db -> read path degrades gracefully
        logsDir,
        port: 0, // OS-assigned free port
        password: "smoke-pass-123",
        localAuthToken: "smoke-local-token",
        uiSessionToken: "smoke-ui-session",
        contactsSource: {
            getAllContacts: async () => [],
            getAvatar: async id => (id === "smoke-contact" ? Buffer.from([0xff, 0xd8, 0xff, 0xd9]) : null)
        },
        secretStore: new InMemorySecretStore(),
        cloudflareDdnsFetch: cloudflare.fetch,
        getLanIpv4: () => "192.168.50.12",
        findMyKeyStatusReader,
        findMyKeyImporter: {
            importFromDir: async sourceDir => {
                findMyKeyImportCalls.push(sourceDir);
                return FIND_MY_KEYS_IMPORT_FIXTURE;
            }
        },
        zrokBinPath: path.join(dir, "missing-zrok"),
        autoStartReconciler: {
            apply: async method => {
                autoStartApplyCalls += 1;
                autoStartAppliedMethods.push(method);
            },
            status: () => {
                autoStartStatusReads += 1;
                return { configuredMethod: "unset", state: "disabled_next_login" };
            }
        },
        backupExcluder: async directories => {
            backupRoots = [...directories];
        },
        onRendererLog: entry => rendererLogs.push(entry),
        logBuffer,
        logger: silent
    });
    try {
        assert.equal(autoStartApplyCalls, 1, "boot admits exactly one injected Auto Start reconciliation");
        assert.deepEqual(autoStartAppliedMethods, ["unset"], "boot applies the canonical saved Auto Start method");
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700, "the shared user-data root is canonicalized owner-only");
        assert.deepEqual(backupRoots, [
            fs.realpathSync(dir),
            logsDir,
            path.join(fs.realpathSync(dir), "FindMyKeys"),
            path.join(fs.realpathSync(dir), "cache", "private-temp"),
            path.join(
                SMOKE_PRIVATE_API_HOME,
                "Library",
                "Containers",
                "com.apple.MobileSMS",
                "Data",
                "Library",
                "Application Support",
                "bluebubbles-helper",
                "uploads",
                "gator-server"
            )
        ]);
        for (const suffix of ["", "-wal", "-shm"]) {
            const sqlitePath = path.join(dir, `config.db${suffix}`);
            assert.equal(fs.statSync(sqlitePath).mode & 0o777, 0o600, `${path.basename(sqlitePath)} is owner-only`);
        }
        const base = `http://127.0.0.1:${running.port}`;
        const autoStartStatusUrl = `${base}/api/v1/system/auto-start/status`;
        const autoStartReconcileUrl = `${base}/api/v1/admin/system/auto-start/reconcile`;
        const keepAwakeStatusUrl = `${base}/api/v1/system/keep-awake/status`;
        const keepAwakeReconcileUrl = `${base}/api/v1/admin/system/keep-awake/reconcile`;

        const removedCompatibility = await fetch(`${base}/api/v1/admin/command`, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({ channel: "set-config", data: { hide_dock_icon: true } })
        });
        assert.equal(removedCompatibility.status, 404, "the removed compatibility dispatcher stays absent");

        // Public health is deliberately liveness-only, even while this fixture's absent chat.db
        // makes required read services unhealthy in the local-admin readiness diagnostic.
        assert.equal((await fetch(`${base}/api/v1/ping`)).status, 200);
        const publicHealth = await fetch(`${base}/api/v1/health`);
        assert.equal(publicHealth.status, 200, "public liveness stays HTTP 200 during a required-service failure");
        const health = (await publicHealth.json()) as Record<string, unknown>;
        assert.deepEqual(health, { ok: true }, "public health exposes only daemon liveness");
        assert.equal("degraded" in health, false, "public health does not expose local chat.db state");
        assert.equal("uptimeMs" in health, false, "public health does not expose a reboot fingerprint");

        const adminHealthResponse = await fetch(`${base}/api/v1/admin/health`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(
            adminHealthResponse.status,
            200,
            "the local-admin diagnostic returns its snapshot instead of a machine-oriented 503"
        );
        const adminHealth = (await adminHealthResponse.json()) as {
            status: number;
            data: {
                ready: boolean;
                state: string;
                services: Record<string, unknown>;
            };
        };
        assert.equal(adminHealth.status, 200);
        assert.deepEqual(
            { ready: adminHealth.data.ready, state: adminHealth.data.state },
            { ready: false, state: "unhealthy" },
            "an unavailable required chat database makes the composed daemon not ready"
        );
        assert.deepEqual(adminHealth.data.services["chat-database"], {
            ok: false,
            classification: { state: "unhealthy", requirement: "required" }
        });
        assert.deepEqual(adminHealth.data.services["read-path"], {
            ok: false,
            classification: { state: "unhealthy", requirement: "required" }
        });
        assert.equal(
            JSON.stringify(adminHealth).includes("chat database is unavailable"),
            false,
            "the authenticated diagnostic exposes classifications, not reporter detail prose"
        );

        const adminStatusResponse = await fetch(`${base}/api/v1/admin/status`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(adminStatusResponse.status, 200);
        const adminStatus = (await adminStatusResponse.json()) as { data: Record<string, unknown> };
        assert.deepEqual(
            adminStatus.data.sendLedger,
            { reserved: 0, provisional: 0, success: 0, failure: 0, legacyUnknown: 0 },
            "the composed daemon reports its real (empty) send ledger"
        );

        const autoStartReadBaseline = autoStartStatusReads;
        assert.equal(autoStartReadBaseline, 1, "the local-admin health snapshot reads Auto Start once");

        // Auth-gated op: anonymous -> 401.
        assert.equal((await fetch(`${base}/api/v1/config`)).status, 401);
        assert.equal((await fetch(`${base}/api/v1/system/identity`)).status, 401);
        assert.equal((await fetch(autoStartStatusUrl)).status, 401);
        assert.equal(autoStartStatusReads, autoStartReadBaseline, "anonymous callers cannot read the Auto Start snapshot");
        assert.equal(
            (
                await fetch(autoStartReconcileUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: "{}"
                })
            ).status,
            401
        );
        assert.equal(autoStartApplyCalls, 1, "anonymous callers cannot reconcile Auto Start");
        assert.equal(autoStartStatusReads, autoStartReadBaseline, "anonymous reconciliation cannot read the result snapshot");
        assert.equal((await fetch(keepAwakeStatusUrl)).status, 401);
        assert.equal(
            (
                await fetch(keepAwakeReconcileUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: "{}"
                })
            ).status,
            401
        );
        assert.equal((await fetch(`${base}/api/v1/tls/status`)).status, 401);
        assert.equal((await fetch(`${base}/api/v1/admin/findmy/keys/status`)).status, 401);
        const tlsIssuanceUrl = `${base}/api/v1/admin/tls/letsencrypt/issue`;
        const tlsIssuanceBody = {
            email: "  owner@example.test  ",
            domain: "  bb.example.test  ",
            staging: true
        };
        assert.equal(
            (
                await fetch(tlsIssuanceUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(tlsIssuanceBody)
                })
            ).status,
            401
        );
        assert.equal(
            (
                await fetch(tlsIssuanceUrl, {
                    method: "POST",
                    headers: {
                        authorization: "Bearer smoke-pass-123",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify(tlsIssuanceBody)
                })
            ).status,
            403
        );
        assert.equal(
            (
                await fetch(tlsIssuanceUrl, {
                    method: "POST",
                    headers: {
                        "x-bbd-ui-session": "smoke-ui-session",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify(tlsIssuanceBody)
                })
            ).status,
            403
        );
        assert.equal(
            (
                await fetch(tlsIssuanceUrl, {
                    method: "POST",
                    headers: {
                        "x-bbd-local-auth": "smoke-local-token",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({ ...tlsIssuanceBody, privatePath: "PRIVATE_TLS_INPUT_CANARY" })
                })
            ).status,
            400
        );
        assert.equal(
            running.tlsStatus.configuredEnabled,
            false,
            "auth and strict input validation precede any issuance config effect"
        );
        assert.equal(
            (
                await fetch(`${base}/api/v1/admin/network/zrok/start`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({})
                })
            ).status,
            401
        );
        const findMyImportUrl = `${base}/api/v1/admin/findmy/keys/import`;
        assert.equal(
            (
                await fetch(findMyImportUrl, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ sourceDir: "/Users/smoke/extractor/keys" })
                })
            ).status,
            401
        );
        assert.equal(
            (
                await fetch(findMyImportUrl, {
                    method: "POST",
                    headers: {
                        authorization: "Bearer smoke-pass-123",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({ sourceDir: "/Users/smoke/extractor/keys" })
                })
            ).status,
            403
        );
        assert.equal(
            (
                await fetch(findMyImportUrl, {
                    method: "POST",
                    headers: {
                        "x-bbd-ui-session": "smoke-ui-session",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({ sourceDir: "/Users/smoke/extractor/keys" })
                })
            ).status,
            403
        );
        assert.equal(
            (
                await fetch(findMyImportUrl, {
                    method: "POST",
                    headers: {
                        "x-bbd-local-auth": "smoke-local-token",
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({ sourceDir: "relative/private-keys" })
                })
            ).status,
            400
        );
        assert.deepEqual(findMyKeyImportCalls, [], "auth, local-admin policy, and body validation precede import");
        assert.equal(findMyKeyStatusReads, 0, "unauthenticated status cannot touch the key reader");
        const malformedFindMyStatus = await fetch(
            `${base}/api/v1/admin/findmy/keys/status?privatePath=PRIVATE_FINDMY_QUERY_CANARY`,
            { headers: { authorization: "Bearer smoke-pass-123" } }
        );
        assert.equal(malformedFindMyStatus.status, 400);
        assert.equal(findMyKeyStatusReads, 0, "strict query validation precedes the key reader");
        // Loopback IP alone is NOT trusted (audit S1).
        // (the request above already came from 127.0.0.1 and still got 401)

        // Correct password (Bearer header) -> 200 on the phone-facing probe; the configuration read is
        // dashboard-only (403 dashboard_only) because it carries paths, share addresses and hostnames.
        const infoWithPw = await fetch(`${base}/api/v1/server/info`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(infoWithPw.status, 200);
        const configWithPw = await fetch(`${base}/api/v1/config`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(configWithPw.status, 403);
        assert.equal(((await configWithPw.json()) as { error?: { type?: string } }).error?.type, "dashboard_only");
        // The dashboard's local-admin token reads it with secrets stripped.
        const withPw = await fetch(`${base}/api/v1/config`, { headers: { "x-bbd-local-auth": "smoke-local-token" } });
        assert.equal(withPw.status, 200);
        const cfg = (await withPw.json()) as { data: Record<string, unknown> };
        assert.equal(cfg.data.password, undefined, "password not leaked");
        assert.equal(cfg.data.autoCaffeinate, false, "the smoke backend keeps real caffeinate disabled");
        for (const key of Object.keys(retiredIdentityConfig)) {
            assert.equal(Object.hasOwn(cfg.data, key), false, `${key} is absent from public configuration`);
        }
        for (const key of Object.keys(retiredZrokConfig)) {
            assert.equal(Object.hasOwn(cfg.data, key), false, `${key} is absent from public configuration`);
        }
        for (const key of Object.keys(retiredAutoLockConfig)) {
            assert.equal(Object.hasOwn(cfg.data, key), false, `${key} is absent from public configuration`);
        }
        const rawAfterStartup = readRawConfigPayload(dir);
        for (const key of Object.keys(retiredIdentityConfig)) {
            assert.equal(Object.hasOwn(rawAfterStartup, key), false, `${key} is removed from the live config row`);
        }
        for (const key of Object.keys(retiredZrokConfig)) {
            assert.equal(Object.hasOwn(rawAfterStartup, key), false, `${key} is removed from the live config row`);
        }
        for (const key of Object.keys(retiredAutoLockConfig)) {
            assert.equal(Object.hasOwn(rawAfterStartup, key), false, `${key} is removed from the live config row`);
        }

        for (const key of Object.keys(retiredIdentityConfig)) {
            const privateCanary = `PRIVATE_RETIRED_WRITE_${key}_CANARY`;
            const rejected = await fetch(`${base}/api/v1/admin/config`, {
                method: "POST",
                headers: {
                    "x-bbd-local-auth": "smoke-local-token",
                    "content-type": "application/json"
                },
                body: JSON.stringify({ autoCaffeinate: true, password: privateCanary, [key]: privateCanary })
            });
            assert.equal(rejected.status, 400, `${key} write is rejected`);
            assert.equal((await rejected.text()).includes(privateCanary), false, `${key} write is not reflected`);
        }
        const configAfterRejectedIdentityWrites = await fetch(`${base}/api/v1/config`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(configAfterRejectedIdentityWrites.status, 200);
        assert.deepEqual(
            ((await configAfterRejectedIdentityWrites.json()) as { data: Record<string, unknown> }).data,
            cfg.data,
            "retired identity writes have no config or credential effect"
        );
        assert.deepEqual(
            readRawConfigPayload(dir),
            rawAfterStartup,
            "retired identity writes have no durable config effect"
        );
        const configBeforeIdentity = structuredClone(cfg.data);
        const tlsBeforeIdentity = structuredClone(running.tlsStatus);
        const identity = await fetch(`${base}/api/v1/system/identity`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(identity.status, 200);
        assert.deepEqual(((await identity.json()) as { data: unknown }).data, {
            computerId: os.hostname(),
            imessageAccount: { status: "unavailable" }
        });
        const configAfterIdentityResponse = await fetch(`${base}/api/v1/config`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(configAfterIdentityResponse.status, 200);
        const configAfterIdentity = ((await configAfterIdentityResponse.json()) as { data: Record<string, unknown> })
            .data;
        assert.deepEqual(configAfterIdentity, configBeforeIdentity, "the identity read does not write configuration");
        assert.deepEqual(running.tlsStatus, tlsBeforeIdentity, "the identity read has no listener/process effect");
        assert.equal(
            fs.existsSync(path.join(dir, "missing-zrok")),
            false,
            "the identity read cannot create a helper process target"
        );
        assert.equal(findMyKeyStatusReads, 0, "the identity read reaches no unrelated live helper");
        const rawBeforeKeepAwakeRead = structuredClone(readRawConfigPayload(dir));
        const tlsBeforeKeepAwakeRead = structuredClone(running.tlsStatus);
        const keepAwakeStatus = await fetch(keepAwakeStatusUrl, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(keepAwakeStatus.status, 200);
        assert.deepEqual(((await keepAwakeStatus.json()) as { data: unknown }).data, {
            configuredEnabled: false,
            state: "disabled"
        });
        assert.deepEqual(
            readRawConfigPayload(dir),
            rawBeforeKeepAwakeRead,
            "the keep-awake status read cannot write configuration"
        );
        assert.deepEqual(
            running.tlsStatus,
            tlsBeforeKeepAwakeRead,
            "the keep-awake status read reaches no unrelated listener authority"
        );
        const rawBeforeAutoStartRead = structuredClone(readRawConfigPayload(dir));
        const tlsBeforeAutoStartRead = structuredClone(running.tlsStatus);
        const appliesBeforeAutoStartRead = autoStartApplyCalls;
        const autoStartStatus = await fetch(autoStartStatusUrl, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(autoStartStatus.status, 200);
        assert.deepEqual(((await autoStartStatus.json()) as { data: unknown }).data, {
            configuredMethod: "unset",
            state: "disabled_next_login"
        });
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 1, "the GET reads one detached in-process snapshot");
        assert.equal(
            autoStartApplyCalls,
            appliesBeforeAutoStartRead,
            "the Auto Start status GET cannot reconcile the LaunchAgent"
        );
        assert.deepEqual(
            readRawConfigPayload(dir),
            rawBeforeAutoStartRead,
            "the Auto Start status GET cannot write configuration"
        );
        assert.deepEqual(
            running.tlsStatus,
            tlsBeforeAutoStartRead,
            "the Auto Start status GET reaches no unrelated listener authority"
        );
        const passwordAutoStartReconcile = await fetch(autoStartReconcileUrl, {
            method: "POST",
            headers: {
                authorization: "Bearer smoke-pass-123",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(passwordAutoStartReconcile.status, 403, "a reusable password cannot reconcile Auto Start");
        assert.equal(autoStartApplyCalls, 1);
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 1);
        const passwordReconcile = await fetch(keepAwakeReconcileUrl, {
            method: "POST",
            headers: {
                authorization: "Bearer smoke-pass-123",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(passwordReconcile.status, 403, "a reusable password cannot reconcile keep-awake");
        const tlsStatus = await fetch(`${base}/api/v1/tls/status`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(tlsStatus.status, 200);
        assert.deepEqual(
            ((await tlsStatus.json()) as { data: unknown }).data,
            running.tlsStatus,
            "the typed route returns the live listener snapshot rather than rereading certificate paths"
        );
        const findMyStatus = await fetch(`${base}/api/v1/admin/findmy/keys/status`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(findMyStatus.status, 200);
        const findMyStatusData = ((await findMyStatus.json()) as { data: unknown }).data;
        assert.deepEqual(findMyStatusData, FIND_MY_KEYS_STATUS_FIXTURE);
        assert.equal(findMyKeyStatusReads, 1);
        assert.equal(findMyKeyStatusReads, 1, "the typed route performs exactly one shared-reader call");

        const importedFindMy = await fetch(findMyImportUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({ sourceDir: "/Users/smoke/extractor/keys" })
        });
        assert.equal(importedFindMy.status, 200);
        const typedImportData = ((await importedFindMy.json()) as { data: unknown }).data;
        assert.deepEqual(typedImportData, FIND_MY_KEYS_IMPORT_FIXTURE);
        assert.deepEqual(findMyKeyImportCalls, ["/Users/smoke/extractor/keys"]);

        // SEC-03: the real composition root shares one per-boot grant signer across the minting
        // operation and separately-mounted concealed byte routes. The returned URL is relative,
        // carries no reusable password alias, and remains usable when query auth is disabled.
        const grantResponse = await fetch(`${base}/api/v1/download-grants`, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: JSON.stringify({ target: "contact-avatar", resourceId: "smoke-contact" })
        });
        assert.equal(grantResponse.status, 200);
        assert.equal(grantResponse.headers.get("cache-control"), "no-store");
        const grantEnvelope = (await grantResponse.json()) as { data: { url: string; expiresAt: number } };
        assert.match(grantEnvelope.data.url, /^\/api\/v1\/contact\/smoke-contact\/avatar\?downloadGrant=/);
        assert.doesNotMatch(grantEnvelope.data.url, /[?&](?:password|guid|token)=/i);
        assert.ok(grantEnvelope.data.expiresAt > Date.now());
        const grantedAvatar = await fetch(`${base}${grantEnvelope.data.url}`);
        assert.equal(grantedAvatar.status, 200);
        assert.equal(grantedAvatar.headers.get("cache-control"), "no-store");
        assert.equal(grantedAvatar.headers.get("referrer-policy"), "no-referrer");
        assert.deepEqual(Buffer.from(await grantedAvatar.arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        const crossResource = await fetch(`${base}${grantEnvelope.data.url.replace("smoke-contact", "other-contact")}`);
        assert.equal(crossResource.status, 404, "a grant cannot be replayed for another resource id");

        // FEATURE-06: the dashboard statistics endpoint is mounted as a first-class authenticated
        // operation. This degraded fixture has no chat.db, so a truthful snapshot is all zeroes.
        const statistics = await fetch(`${base}/api/v1/statistics/snapshot`, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: JSON.stringify({ range: "today" })
        });
        assert.equal(statistics.status, 200);
        const statisticsEnvelope = (await statistics.json()) as {
            data: { range: string; after: number | null; messageCount: number; imageCount: number };
        };
        assert.equal(statisticsEnvelope.data.range, "today");
        assert.equal(typeof statisticsEnvelope.data.after, "number");
        assert.equal(statisticsEnvelope.data.messageCount, 0);
        assert.equal(statisticsEnvelope.data.imageCount, 0);

        const invalidStatisticsRange = await fetch(`${base}/api/v1/statistics/snapshot`, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: JSON.stringify({ range: "six-months" })
        });
        assert.equal(invalidStatisticsRange.status, 400, "unknown statistics ranges are rejected");

        // Local-trust token -> 200 without a password.
        const withTok = await fetch(`${base}/api/v1/config`, { headers: { "x-bbd-local-auth": "smoke-local-token" } });
        assert.equal(withTok.status, 200);
        const malformedKeepAwakeReconcile = await fetch(keepAwakeReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({ force: "PRIVATE_KEEP_AWAKE_INPUT_CANARY" })
        });
        assert.equal(malformedKeepAwakeReconcile.status, 400);
        assert.doesNotMatch(await malformedKeepAwakeReconcile.text(), /PRIVATE_KEEP_AWAKE_INPUT_CANARY/);
        const rawBeforeKeepAwakeReconcile = structuredClone(readRawConfigPayload(dir));
        const reconciledKeepAwake = await fetch(keepAwakeReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(reconciledKeepAwake.status, 200);
        assert.deepEqual(
            ((await reconciledKeepAwake.json()) as { data: unknown }).data,
            {
                configuredEnabled: false,
                state: "disabled"
            },
            "disabled reconciliation reports the supervisor's stable disabled state"
        );
        assert.deepEqual(
            readRawConfigPayload(dir),
            rawBeforeKeepAwakeReconcile,
            "keep-awake reconciliation never writes saved configuration"
        );

        // The Web Push writes are now first-class local-admin routes. A reusable password remains
        // insufficient, the private VAPID key never crosses the wire, and all three mutations are
        // live in the real registry rather than only in unit-level builders.
        const generateWebPushUrl = `${base}/api/v1/admin/notifications/webpush/keys`;
        const passwordGenerate = await fetch(generateWebPushUrl, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: JSON.stringify({ subject: "mailto:smoke@example.test" })
        });
        assert.equal(passwordGenerate.status, 403);
        const generatedWebPush = await fetch(generateWebPushUrl, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: JSON.stringify({ subject: "  mailto:smoke@example.test  " })
        });
        assert.equal(generatedWebPush.status, 200);
        const generatedWebPushEnvelope = (await generatedWebPush.json()) as {
            data: { success: boolean; publicKey: string };
        };
        assert.equal(generatedWebPushEnvelope.data.success, true);
        assert.ok(generatedWebPushEnvelope.data.publicKey.length > 0);
        assert.doesNotMatch(JSON.stringify(generatedWebPushEnvelope), /privateKey|vapidPrivateKey/i);

        const setWebPushSubject = await fetch(`${base}/api/v1/admin/notifications/webpush/subject`, {
            method: "PUT",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: JSON.stringify({ subject: "https://example.test/smoke-contact" })
        });
        assert.equal(setWebPushSubject.status, 200);
        const disableWebPush = await fetch(`${base}/api/v1/admin/notifications/webpush/disable`, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(disableWebPush.status, 200);
        const webPushStatus = await fetch(`${base}/api/v1/notifications/webpush/status`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(webPushStatus.status, 200);
        const webPushStatusEnvelope = (await webPushStatus.json()) as {
            data: { publicKey: string | null; enabled: boolean; configured: boolean; subject: string };
        };
        assert.deepEqual(webPushStatusEnvelope.data, {
            publicKey: generatedWebPushEnvelope.data.publicKey,
            enabled: false,
            configured: true,
            subject: "https://example.test/smoke-contact"
        });

        const publicIpAnon = await fetch(`${base}/api/v1/admin/network/public-ip`);
        assert.equal(publicIpAnon.status, 401);
        const publicIp = await fetch(`${base}/api/v1/admin/network/public-ip`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(publicIp.status, 200);
        assert.deepEqual(((await publicIp.json()) as { data: unknown }).data, { ip: "8.8.4.4" });

        const configureCloudflare = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: JSON.stringify({
                cloudflareDdnsEnabled: true,
                cloudflareDdnsApiToken: "SMOKE_CLOUDFLARE_TOKEN",
                cloudflareDdnsRecord: "bb.example.com",
                cloudflareDdnsZone: "example.com",
                cloudflareDdnsProxied: false
            })
        });
        assert.equal(configureCloudflare.status, 200);
        assert.doesNotMatch(await configureCloudflare.text(), /SMOKE_CLOUDFLARE_TOKEN/);
        const passwordCloudflareSync = await fetch(`${base}/api/v1/admin/network/cloudflare-ddns/sync`, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(passwordCloudflareSync.status, 403);
        const cloudflareSync = await fetch(`${base}/api/v1/admin/network/cloudflare-ddns/sync`, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(cloudflareSync.status, 200);
        assert.deepEqual(
            ((await cloudflareSync.json()) as { data: unknown }).data,
            {
                ok: true,
                changed: false,
                ip: "8.8.4.4",
                record: "bb.example.com",
                message: "bb.example.com will point at 8.8.4.4 once the next sync confirms the address"
            },
            "the first sighting of the address writes nothing and carries no internal pending marker"
        );
        const confirmedCloudflareSync = await fetch(`${base}/api/v1/admin/network/cloudflare-ddns/sync`, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(confirmedCloudflareSync.status, 200);
        assert.deepEqual(((await confirmedCloudflareSync.json()) as { data: unknown }).data, {
            ok: true,
            changed: true,
            ip: "8.8.4.4",
            record: "bb.example.com",
            message: "bb.example.com -> 8.8.4.4"
        });
        assert.equal(
            cloudflare.requests.some(request => request.includes("1.1.1.1/cdn-cgi/trace")),
            true,
            "the Cloudflare trace endpoint is the primary public-address source"
        );
        assert.equal(
            cloudflare.requests.some(request => request.includes("api.ipify.org")),
            false,
            "ipify is only a fallback"
        );
        assert.equal(
            cloudflare.requests.some(request => request.includes("api.cloudflare.com")),
            true
        );

        const passwordLan = await fetch(`${base}/api/v1/admin/network/lan/activate`, {
            method: "POST",
            headers: { authorization: "Bearer smoke-pass-123", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(passwordLan.status, 403);
        const activateLan = await fetch(`${base}/api/v1/admin/network/lan/activate`, {
            method: "POST",
            headers: { "x-bbd-local-auth": "smoke-local-token", "content-type": "application/json" },
            body: "{}"
        });
        assert.equal(activateLan.status, 200);
        assert.deepEqual(((await activateLan.json()) as { data: unknown }).data, {
            success: true,
            serverAddress: "http://192.168.50.12:1234",
            proxyService: "lan-url",
            tunnelProvider: "none",
            restartRequired: true
        });
        const durableLanConfig = await fetch(`${base}/api/v1/config`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        const durableLanData = ((await durableLanConfig.json()) as { data: Record<string, unknown> }).data;
        assert.equal(durableLanData.serverAddress, "http://192.168.50.12:1234");
        assert.equal(durableLanData.proxyService, "lan-url");
        assert.equal(durableLanData.tunnelProvider, "none");

        // SEC-07: Electron's primary-listener session is password-free for ordinary renderer work,
        // but is deliberately NOT local-admin trust. The session is injected as a network header;
        // it is never sent in a Socket.IO auth object or operation payload.
        const withUiSession = await fetch(`${base}/api/v1/config`, {
            headers: { "x-bbd-ui-session": "smoke-ui-session" }
        });
        assert.equal(withUiSession.status, 200);
        const tlsWithUiSession = await fetch(`${base}/api/v1/tls/status`, {
            headers: { "x-bbd-ui-session": "smoke-ui-session" }
        });
        assert.equal(tlsWithUiSession.status, 200, "ordinary renderer auth can read TLS runtime status");
        const autoStartWithUiSession = await fetch(autoStartStatusUrl, {
            headers: { "x-bbd-ui-session": "smoke-ui-session" }
        });
        assert.equal(autoStartWithUiSession.status, 200, "ordinary renderer auth can read Auto Start status");
        assert.deepEqual(((await autoStartWithUiSession.json()) as { data: unknown }).data, {
            configuredMethod: "unset",
            state: "disabled_next_login"
        });
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 2);
        assert.equal(autoStartApplyCalls, 1, "renderer status reads cannot reapply Auto Start");
        const uiAutoStartReconcile = await fetch(autoStartReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-ui-session": "smoke-ui-session",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(uiAutoStartReconcile.status, 403, "an ordinary renderer session cannot reconcile Auto Start");
        assert.equal(autoStartApplyCalls, 1);
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 2);
        const malformedAutoStartReconcile = await fetch(autoStartReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({ method: "login-item", privatePath: "PRIVATE_AUTO_START_INPUT_CANARY" })
        });
        assert.equal(malformedAutoStartReconcile.status, 400);
        assert.doesNotMatch(await malformedAutoStartReconcile.text(), /PRIVATE_AUTO_START_INPUT_CANARY/);
        assert.equal(autoStartApplyCalls, 1, "strict input validation runs before Auto Start admission");
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 2);
        const nullAutoStartReconcile = await fetch(autoStartReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: "null"
        });
        assert.equal(nullAutoStartReconcile.status, 400, "JSON null cannot masquerade as an empty request");
        assert.equal(autoStartApplyCalls, 1);
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 2);
        const rawBeforeAutoStartReconcile = structuredClone(readRawConfigPayload(dir));
        const tlsBeforeAutoStartReconcile = structuredClone(running.tlsStatus);
        const reconciledAutoStart = await fetch(autoStartReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(reconciledAutoStart.status, 200);
        assert.deepEqual(((await reconciledAutoStart.json()) as { data: unknown }).data, {
            configuredMethod: "unset",
            state: "disabled_next_login"
        });
        assert.equal(autoStartApplyCalls, 2, "one trusted request admits exactly one reconciliation");
        assert.deepEqual(
            autoStartAppliedMethods,
            ["unset", "unset"],
            "manual reconciliation uses the canonical saved method rather than request data"
        );
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 3, "the response reads one post-apply status snapshot");
        assert.deepEqual(
            readRawConfigPayload(dir),
            rawBeforeAutoStartReconcile,
            "manual Auto Start reconciliation never writes saved configuration"
        );
        assert.deepEqual(
            running.tlsStatus,
            tlsBeforeAutoStartReconcile,
            "manual Auto Start reconciliation reaches no unrelated listener authority"
        );
        const keepAwakeWithUiSession = await fetch(keepAwakeStatusUrl, {
            headers: { "x-bbd-ui-session": "smoke-ui-session" }
        });
        assert.equal(keepAwakeWithUiSession.status, 200, "ordinary renderer auth can read keep-awake status");
        assert.deepEqual(((await keepAwakeWithUiSession.json()) as { data: unknown }).data, {
            configuredEnabled: false,
            state: "disabled"
        });
        const uiReconcile = await fetch(keepAwakeReconcileUrl, {
            method: "POST",
            headers: {
                "x-bbd-ui-session": "smoke-ui-session",
                "content-type": "application/json"
            },
            body: "{}"
        });
        assert.equal(uiReconcile.status, 403, "an ordinary renderer session cannot reconcile keep-awake");
        const findMyWithUiSession = await fetch(`${base}/api/v1/admin/findmy/keys/status`, {
            headers: { "x-bbd-ui-session": "smoke-ui-session" }
        });
        assert.equal(findMyWithUiSession.status, 200, "ordinary renderer auth can read Find My key status");
        assert.equal(findMyKeyStatusReads, 2);
        const passwordZrokStart = await fetch(`${base}/api/v1/admin/network/zrok/start`, {
            method: "POST",
            headers: {
                authorization: "Bearer smoke-pass-123",
                "content-type": "application/json"
            },
            body: JSON.stringify({})
        });
        assert.equal(passwordZrokStart.status, 403, "Zrok start requires local-admin trust");
        const malformedZrokStart = await fetch(`${base}/api/v1/admin/network/zrok/start`, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({ token: "PRIVATE_ZROK_INPUT_CANARY" })
        });
        assert.equal(malformedZrokStart.status, 400, "Zrok start validates its strict empty input first");
        const localZrokStart = await fetch(`${base}/api/v1/admin/network/zrok/start`, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": "smoke-local-token",
                "content-type": "application/json"
            },
            body: JSON.stringify({})
        });
        assert.equal(localZrokStart.status, 200);
        const localZrokStartData = ((await localZrokStart.json()) as { data: unknown }).data;
        assert.deepEqual(
            localZrokStartData,
            {
                running: false,
                url: null,
                available: false,
                readiness: "disabled"
            },
            "the real disabled branch performs no external Zrok work"
        );
        rendererSocket = io(base, {
            extraHeaders: { "x-bbd-ui-session": "smoke-ui-session" },
            transports: ["websocket"],
            forceNew: true
        });
        await waitFor(() => rendererSocket?.connected === true, "renderer-session Socket.IO client did not connect");
        const socketConfig = await new Promise<{ status: number }>(resolve => {
            rendererSocket!.emit("get-config", {}, resolve);
        });
        assert.equal(socketConfig.status, 200);
        const socketAdmin = await new Promise<{ status: number; error?: { type?: string } }>(resolve => {
            rendererSocket!.emit("diagnostics-clear-logs", {}, resolve);
        });
        assert.equal(socketAdmin.status, 403);
        assert.equal(socketAdmin.error?.type, "admin_only");
        const socketTlsStatus = await new Promise<{ status: number; data?: unknown }>(resolve => {
            rendererSocket!.emit("admin-get-tls-status", {}, resolve);
        });
        assert.equal(socketTlsStatus.status, 200);
        assert.deepEqual(
            socketTlsStatus.data,
            running.tlsStatus,
            "the non-admin TLS path remains eligible for authenticated Socket.IO parity"
        );
        const socketAutoStartStatus = await new Promise<{ status: number; data?: unknown }>(resolve => {
            rendererSocket!.emit("admin-get-auto-start-status", {}, resolve);
        });
        assert.equal(socketAutoStartStatus.status, 200);
        assert.deepEqual(
            socketAutoStartStatus.data,
            {
                configuredMethod: "unset",
                state: "disabled_next_login"
            },
            "the non-admin Auto Start status path retains authenticated Socket.IO parity"
        );
        assert.equal(autoStartStatusReads, autoStartReadBaseline + 4);
        assert.equal(autoStartApplyCalls, 2, "Socket status reads cannot reapply Auto Start");
        const socketKeepAwakeStatus = await new Promise<{ status: number; data?: unknown }>(resolve => {
            rendererSocket!.emit("admin-get-keep-awake-status", {}, resolve);
        });
        assert.equal(socketKeepAwakeStatus.status, 200);
        assert.deepEqual(
            socketKeepAwakeStatus.data,
            {
                configuredEnabled: false,
                state: "disabled"
            },
            "the non-admin keep-awake status path retains authenticated Socket.IO parity"
        );
        let reconcileKeepAwakeSocketAcked = false;
        rendererSocket.emit("admin-reconcile-keep-awake", {}, () => {
            reconcileKeepAwakeSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(
            reconcileKeepAwakeSocketAcked,
            false,
            "the admin-prefixed keep-awake reconcile route remains REST-only"
        );
        let reconcileAutoStartSocketAcked = false;
        rendererSocket.emit("admin-reconcile-auto-start", {}, () => {
            reconcileAutoStartSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(
            reconcileAutoStartSocketAcked,
            false,
            "the admin-prefixed Auto Start reconcile route remains REST-only"
        );
        assert.equal(autoStartApplyCalls, 2, "an unregistered Socket event cannot reconcile Auto Start");
        let findMyStatusSocketAcked = false;
        rendererSocket.emit("admin-get-findmy-key-status", {}, () => {
            findMyStatusSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(
            findMyStatusSocketAcked,
            false,
            "the admin-prefixed Find My status route intentionally remains REST-only"
        );
        assert.equal(findMyKeyStatusReads, 2, "an unregistered socket event cannot invoke the reader");
        let findMyImportSocketAcked = false;
        rendererSocket.emit("admin-import-findmy-keys", { sourceDir: "/Users/smoke/socket/keys" }, () => {
            findMyImportSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(findMyImportSocketAcked, false, "the admin-prefixed Find My import remains REST-only");
        assert.deepEqual(
            findMyKeyImportCalls,
            ["/Users/smoke/extractor/keys"],
            "an unregistered socket event cannot invoke the importer"
        );
        let cloudflareSocketAcked = false;
        rendererSocket.emit("admin-get-public-ip", {}, () => {
            cloudflareSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(
            cloudflareSocketAcked,
            false,
            "admin-prefix public-IP read stays REST-only even though it is not adminOnly"
        );
        let activateLanSocketAcked = false;
        rendererSocket.emit("admin-activate-lan", {}, () => {
            activateLanSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(
            activateLanSocketAcked,
            false,
            "LAN activation stays REST-only instead of becoming a renderer Socket.IO command"
        );
        let startZrokSocketAcked = false;
        rendererSocket.emit("admin-start-zrok", {}, () => {
            startZrokSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(startZrokSocketAcked, false, "admin-prefixed Zrok start stays REST-only");
        let tlsIssuanceSocketAcked = false;
        rendererSocket.emit("admin-issue-letsencrypt", tlsIssuanceBody, () => {
            tlsIssuanceSocketAcked = true;
        });
        await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(tlsIssuanceSocketAcked, false, "admin-prefixed Let's Encrypt issuance stays REST-only");
        assert.equal(
            running.tlsStatus.configuredEnabled,
            false,
            "an unregistered socket event cannot commit issuance settings"
        );
        rendererSocket.close();
        rendererSocket = undefined;

        // SEC-11: the destructive diagnostics endpoint is mounted in the real composition root,
        // rejects an ordinary password-authenticated client, and removes memory logs, disk logs,
        // and stored error reports only for the shell's per-boot local-admin token. The exact extra
        // filename is the Electron shell's bounded last-resort startup log; unrelated neighbors
        // must survive.
        logBuffer.push("info", "memory-log-canary");
        assert.deepEqual(rendererLogs.at(-1), { message: "memory-log-canary", type: "info" });
        const diskFiles = ["bbd.log", "bbd.log.7", "startup-error.log"];
        for (const [index, fileName] of diskFiles.entries()) {
            fs.writeFileSync(path.join(logsDir, fileName), `disk-log-${index}`, { mode: 0o600 });
        }
        fs.writeFileSync(path.join(logsDir, "unrelated.txt"), "keep", { mode: 0o600 });
        const reportsDir = path.join(dir, "error-reports");
        const reportFiles = [
            path.join(reportsDir, "index.json"),
            path.join(reportsDir, "categories", "0123456789abcdef.jsonl")
        ];
        fs.writeFileSync(reportFiles[0]!, '{"report":"rollup-canary"}', { mode: 0o600 });
        fs.writeFileSync(reportFiles[1]!, '{"report":"sample-canary"}\n', { mode: 0o600 });
        const retainedFiles = [...diskFiles.map(fileName => path.join(logsDir, fileName)), ...reportFiles];
        const diskBytes = retainedFiles.reduce((total, file) => total + fs.statSync(file).size, 0);

        const passwordPurge = await fetch(`${base}/api/v1/diagnostics/logs`, {
            method: "DELETE",
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(passwordPurge.status, 403);
        assert.equal(logBuffer.recent().length, 1);
        assert.ok(diskFiles.every(fileName => fs.existsSync(path.join(logsDir, fileName))));
        assert.ok(reportFiles.every(file => fs.existsSync(file)));

        const localPurge = await fetch(`${base}/api/v1/diagnostics/logs`, {
            method: "DELETE",
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(localPurge.status, 200);
        const localPurgeEnvelope = (await localPurge.json()) as { data: Record<string, unknown> };
        assert.deepEqual(localPurgeEnvelope.data, {
            memoryEntriesRemoved: 1,
            diskFilesRemoved: 5,
            diskBytesRemoved: diskBytes,
            memoryCleared: true,
            diskCleared: true,
            complete: true
        });
        assert.deepEqual(logBuffer.recent(), []);
        assert.ok(diskFiles.every(fileName => !fs.existsSync(path.join(logsDir, fileName))));
        assert.ok(reportFiles.every(file => !fs.existsSync(file)));
        assert.equal(fs.readFileSync(path.join(logsDir, "unrelated.txt"), "utf8"), "keep");

        // FEATURE-07: the real production registry generates one complete local document. The
        // shared password cannot retrieve it, while the shell's per-boot local token can.
        assert.equal((await fetch(`${base}/api/v1/openapi.json`)).status, 401);
        assert.equal(
            (
                await fetch(`${base}/api/v1/openapi.json`, {
                    headers: { authorization: "Bearer smoke-pass-123" }
                })
            ).status,
            403
        );
        const openApiResponse = await fetch(`${base}/api/v1/openapi.json`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(openApiResponse.status, 200);
        assert.equal(openApiResponse.headers.get("cache-control"), "no-store");
        const openApi = (await openApiResponse.json()) as {
            openapi: string;
            paths: Record<
                string,
                Record<
                    string,
                    {
                        operationId?: string;
                        security?: Array<Record<string, unknown>>;
                    }
                >
            >;
            components: { securitySchemes: Record<string, unknown> };
        };
        assert.equal(openApi.openapi, "3.0.3");
        assert.equal(openApi.paths["/api/v1/config"]?.get?.operationId, "get-config");
        assert.equal(openApi.paths["/api/v1/diagnostics/logs"]?.delete?.operationId, "diagnostics-clear-logs");
        assert.equal(
            openApi.paths["/api/v1/message/attachment/upload"]?.post?.operationId,
            "upload-message-attachment"
        );
        assert.equal(openApi.paths["/oauth/callback"]?.get?.operationId, "firebase-oauth-callback");
        assert.equal(openApi.paths["/api/v1/admin/devices/remove"]?.post?.operationId, "admin-remove-device");
        assert.equal(
            openApi.paths["/api/v1/admin/notifications/fcm/service-account"]?.post?.operationId,
            "admin-set-fcm-service-account"
        );
        assert.equal(
            openApi.paths["/api/v1/admin/notifications/fcm/service-account"]?.delete?.operationId,
            "admin-clear-fcm-service-account"
        );
        assert.equal(
            openApi.paths["/api/v1/admin/notifications/fcm/oauth-client"]?.put?.operationId,
            "admin-set-fcm-oauth-client"
        );
        assert.equal(
            openApi.paths["/api/v1/admin/notifications/fcm/setup"]?.post?.operationId,
            "admin-start-firebase-setup"
        );
        assert.equal(
            openApi.paths["/api/v1/admin/notifications/fcm/setup/status"]?.get?.operationId,
            "admin-get-firebase-setup-status"
        );
        assert.equal(openApi.paths["/api/v1/admin/network/public-ip"]?.get?.operationId, "admin-get-public-ip");
        assert.equal(
            openApi.paths["/api/v1/admin/network/cloudflare-ddns/sync"]?.post?.operationId,
            "admin-sync-cloudflare-ddns"
        );
        assert.equal(openApi.paths["/api/v1/admin/network/lan/activate"]?.post?.operationId, "admin-activate-lan");
        assert.equal(openApi.paths["/api/v1/admin/network/zrok/start"]?.post?.operationId, "admin-start-zrok");
        assert.equal(openApi.paths["/api/v1/admin/private-api/reinject"], undefined, "the retired reinject route is gone");
        assert.equal(openApi.paths["/api/v1/system/identity"]?.get?.operationId, "admin-get-runtime-identity");
        assert.equal(
            openApi.paths["/api/v1/system/auto-start/status"]?.get?.operationId,
            "admin-get-auto-start-status"
        );
        assert.deepEqual(openApi.paths["/api/v1/system/auto-start/status"]?.get?.security, [
            { bearerAuth: [] },
            { localAdmin: [] }
        ]);
        assert.equal(
            openApi.paths["/api/v1/admin/system/auto-start/reconcile"]?.post?.operationId,
            "admin-reconcile-auto-start"
        );
        assert.deepEqual(openApi.paths["/api/v1/admin/system/auto-start/reconcile"]?.post?.security, [
            { localAdmin: [] }
        ]);
        const autoStartOpenApiOperation = openApi.paths["/api/v1/system/auto-start/status"]?.get as {
            responses: {
                "200": {
                    content: {
                        "application/json": {
                            schema: {
                                properties: {
                                    data: {
                                        anyOf: Array<{
                                            properties: {
                                                configuredMethod: {
                                                    type?: string;
                                                    enum: Array<string | null>;
                                                    nullable?: boolean;
                                                };
                                                state: { enum: string[] };
                                            };
                                            additionalProperties: boolean;
                                        }>;
                                    };
                                };
                            };
                        };
                    };
                };
            };
        };
        const autoStartOpenApiBranches =
            autoStartOpenApiOperation.responses["200"].content["application/json"].schema.properties.data.anyOf;
        assert.deepEqual(
            autoStartOpenApiBranches.map(branch => ({
                configuredMethod: branch.properties.configuredMethod.enum,
                type: branch.properties.configuredMethod.type ?? null,
                state: branch.properties.state.enum,
                nullable: branch.properties.configuredMethod.nullable ?? false,
                additionalProperties: branch.additionalProperties
            })),
            [
                {
                    configuredMethod: [null],
                    type: "string",
                    state: ["not_reconciled"],
                    nullable: true,
                    additionalProperties: false
                },
                {
                    configuredMethod: ["login-item"],
                    type: "string",
                    state: [
                        "reconciling",
                        "enabled_next_login",
                        "program_unavailable",
                        "failed",
                        "outcome_unconfirmed"
                    ],
                    nullable: false,
                    additionalProperties: false
                },
                {
                    configuredMethod: ["unset"],
                    type: "string",
                    state: ["reconciling", "disabled_next_login", "failed", "outcome_unconfirmed"],
                    nullable: false,
                    additionalProperties: false
                }
            ],
            "OpenAPI retains the three relational Auto Start status branches"
        );
        assert.equal(
            openApi.paths["/api/v1/system/keep-awake/status"]?.get?.operationId,
            "admin-get-keep-awake-status"
        );
        assert.deepEqual(openApi.paths["/api/v1/system/keep-awake/status"]?.get?.security, [
            { bearerAuth: [] },
            { localAdmin: [] }
        ]);
        assert.equal(
            openApi.paths["/api/v1/admin/system/keep-awake/reconcile"]?.post?.operationId,
            "admin-reconcile-keep-awake"
        );
        assert.deepEqual(openApi.paths["/api/v1/admin/system/keep-awake/reconcile"]?.post?.security, [
            { localAdmin: [] }
        ]);
        assert.equal(openApi.paths["/api/v1/tls/status"]?.get?.operationId, "admin-get-tls-status");
        assert.equal(
            openApi.paths["/api/v1/admin/tls/letsencrypt/issue"]?.post?.operationId,
            "admin-issue-letsencrypt"
        );
        assert.equal(
            openApi.paths["/api/v1/admin/findmy/keys/status"]?.get?.operationId,
            "admin-get-findmy-key-status"
        );
        assert.equal(openApi.paths["/api/v1/admin/findmy/keys/import"]?.post?.operationId, "admin-import-findmy-keys");
        for (const [path, method, operationId] of [
            ["/api/v1/message/imessage-text", "post", "send-imessage-text"],
            ["/api/v1/message/search/bounded", "post", "search-messages-bounded"],
            ["/api/v1/sync/repair-snapshot", "post", "repair-snapshot"],
            ["/api/v1/sync/message-state", "post", "sync-message-state"],
            ["/api/v1/sync/message-state/message", "post", "get-message-state-message"],
            ["/api/v1/sync/message-state/presence", "post", "get-message-state-presence"],
            ["/api/v1/admin/sync/message-state/prune", "post", "prune-message-state"],
            ["/api/v1/admin/device-credentials", "get", "admin-list-device-credentials"],
            ["/api/v1/admin/device-credentials/issue", "post", "admin-issue-device-credential"],
            ["/api/v1/admin/device-credentials/revoke", "post", "admin-revoke-device-credential"],
            ["/api/v1/rcs/chat/find-or-create", "post", "find-or-create-rcs-chat"],
            ["/api/v1/attachment/{guid}/poster", "get", "read-attachment-video-poster"],
            ["/api/v1/chat/{guid}/rename/clear", "post", "clear-imessage-group-name"],
            ["/api/v1/chat/new-group", "post", "create-imessage-group"]
        ] as const) {
            assert.equal(openApi.paths[path]?.[method]?.operationId, operationId);
        }
        assert.equal(Object.keys(openApi.paths).length, 136, "the complete document has every reviewed path");
        const operationIds = Object.values(openApi.paths).flatMap(pathItem =>
            Object.values(pathItem).flatMap(operation =>
                operation.operationId === undefined ? [] : [operation.operationId]
            )
        );
        assert.equal(operationIds.length, 149, "the complete document has every reviewed operation");
        const manualOperationIds = new Set(MANUAL_ROUTE_CONTRACTS.map(route => route.operationId));
        assert.equal(manualOperationIds.size, 13, "the manual-route inventory remains exact");
        assert.equal(
            operationIds.filter(operationId => !manualOperationIds.has(operationId)).length,
            136,
            "the real OperationRegistry contributes exactly 136 operations"
        );
        assert.equal(openApi.components.securitySchemes["apiKey"], undefined, "query-password auth is not advertised");
        assert.doesNotMatch(JSON.stringify(openApi), /[?&](?:password|guid|token)=/i);

        // The legacy JSON attachment operation stays available for small compatibility payloads,
        // but it must never restore the old 100 MiB parser exception. Large files use multipart.
        const oversizedLegacyBody = JSON.stringify({
            chatGuid: "iMessage;-;+15551234567",
            name: "oversized.bin",
            data: "A".repeat(1024 * 1024)
        });
        const oversizedLegacyLength = Buffer.byteLength(oversizedLegacyBody);
        assert.ok(oversizedLegacyLength > 1024 * 1024, "fixture must exceed the 1 MiB production limit");
        assert.ok(oversizedLegacyLength < 100 * 1024 * 1024, "fixture distinguishes the removed 100 MiB exception");
        const oversizedLegacyStatus = await postDeclaredJsonLength(
            `${base}/api/v1/message/attachment`,
            oversizedLegacyLength,
            "Bearer smoke-pass-123"
        );
        assert.equal(oversizedLegacyStatus, 413, "legacy JSON attachments share the 1 MiB API limit");

        // The loopback (withUi:true) listener still mounts the OAuth callback for the local
        // Firebase setup flow — an unverified callback yields the reviewed 400 page, NOT a 404
        // (which would mean the route is absent). This proves withUi:true still serves it while
        // the tunnel/TLS (withUi:false) listeners do not (audit F17).
        const callback = await fetch(`${base}/oauth/callback`);
        assert.equal(
            callback.status,
            400,
            "OAuth callback is mounted and rejects missing state on the local UI listener"
        );
        assert.equal(callback.headers.get("cache-control"), "no-store");
        assert.ok(callback.headers.get("content-security-policy"));
        assert.match(await callback.text(), /Something went wrong/i);

        // The daemon surfaces the shell-only settings it reports to the Electron host in its
        // `ready` message (dock/window/OS behaviors the shell applies). Default config → all false.
        assert.deepEqual(running.shellSettings, { hideDockIcon: false, startMinimized: false });
    } finally {
        rendererSocket?.close();
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(separateLogsRoot, { recursive: true, force: true });
    }
});

test("canonical public Zrok intent erases stale reserved fields and still targets the dedicated listener", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-zrok-server-address-"));
    const zrokBinPath = path.join(dir, "fake-zrok");
    const argvPath = path.join(dir, "zrok-argv.txt");
    const environmentPath = path.join(dir, "zrok-environment.txt");
    const invocationPath = path.join(dir, "zrok-invocations.txt");
    const freshAddress = "https://fresh-zrok.example.test";
    const staleAlias = "https://stale-zrok.example.test";
    const secrets = new InMemorySecretStore();
    const capture = makeBackendLogCapture();
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    fs.writeFileSync(
        zrokBinPath,
        [
            "#!/bin/sh",
            `printf '%s\\n' "$@" > ${JSON.stringify(argvPath)}`,
            `/usr/bin/env > ${JSON.stringify(environmentPath)}`,
            `printf '%s\\n' invoked >> ${JSON.stringify(invocationPath)}`,
            "/bin/sleep 0.1",
            `printf '%s\\n' 'access your zrok share at the following endpoints: ${freshAddress}'`,
            "trap 'exit 0' TERM INT",
            "while :; do /bin/sleep 1; done",
            ""
        ].join("\n"),
        { mode: 0o700 }
    );

    try {
        seedRawConfigPayload(dir, {
            tunnelProvider: "zrok",
            serverAddress: "https://canonical-zrok.example.test",
            server_address: staleAlias,
            zrokReserveTunnel: false,
            zrok_reserve_tunnel: true,
            zrokReservedName: "",
            zrok_reserved_name: ""
        });

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "zrok-server-address-pass",
            localAuthToken: "zrok-server-address-local",
            zrokBinPath,
            secretStore: secrets,
            logger: capture.logger
        });

        const configUrl = `http://127.0.0.1:${running.port}/api/v1/config`;
        const deadline = Date.now() + 3_000;
        let projected: Record<string, unknown> | undefined;
        do {
            const response = await fetch(configUrl, {
                headers: { "x-bbd-local-auth": "zrok-server-address-local" }
            });
            assert.equal(response.status, 200);
            projected = ((await response.json()) as { data: Record<string, unknown> }).data;
            if (projected.serverAddress === freshAddress && !Object.hasOwn(projected, "server_address")) break;
            await new Promise(resolve => setTimeout(resolve, 10));
        } while (Date.now() < deadline);

        assert.equal(projected?.serverAddress, freshAddress, "the production callback commits the observed URL");
        for (const key of [
            "zrokReserveTunnel",
            "zrok_reserve_tunnel",
            "zrokReservedName",
            "zrok_reserved_name"
        ] as const) {
            assert.equal(Object.hasOwn(projected ?? {}, key), false, `${key} is absent from public configuration`);
        }
        assert.equal(fs.existsSync(argvPath), true, "the isolated fake records the admitted child argv");
        assert.equal(fs.existsSync(environmentPath), true, "the isolated fake records the admitted child environment");
        const childArgs = fs.readFileSync(argvPath, "utf8").trimEnd().split("\n");
        assert.equal(childArgs.length, 6);
        assert.deepEqual(childArgs.slice(0, 2), ["share", "public"]);
        assert.deepEqual(childArgs.slice(3), ["--headless", "--open", "--force-local"]);
        const target = /^127\.0\.0\.1:(\d+)$/.exec(childArgs[2] ?? "");
        assert.ok(target, "the public child receives one exact loopback target");
        assert.notEqual(Number(target[1]), running.port, "Zrok targets the dedicated API-only listener");
        assert.deepEqual(fs.readFileSync(invocationPath, "utf8").trim().split("\n"), ["invoked"]);
        assert.equal(
            Object.hasOwn(projected ?? {}, "server_address"),
            false,
            "the authenticated UI-facing config cannot advertise the stale alias"
        );
        assert.notEqual(projected?.serverAddress, staleAlias);
        const legacyProjected = toLegacyConfigResponse(projected ?? {});
        assert.equal(legacyProjected.server_address, freshAddress, "the legacy UI projection carries the fresh URL");
        assert.equal(
            Object.hasOwn(legacyProjected, "serverAddress"),
            false,
            "the legacy UI projection does not expose the canonical spelling"
        );

        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row, "the durable config row exists");
            const rawConfig = JSON.parse(row.value) as Record<string, unknown>;
            assert.equal(rawConfig.serverAddress, freshAddress, "the raw durable row contains the fresh URL");
            for (const key of [
                "zrokReserveTunnel",
                "zrok_reserve_tunnel",
                "zrokReservedName",
                "zrok_reserved_name"
            ] as const) {
                assert.equal(Object.hasOwn(rawConfig, key), false, `${key} is erased from the durable row`);
            }
            assert.equal(
                Object.hasOwn(rawConfig, "server_address"),
                false,
                "the callback tombstone reaches the raw durable row"
            );
        } finally {
            rawDatabase.close();
        }

        await running.stop();
        running = undefined;

        const reopenedDatabase = new ApplicationDatabase(path.join(dir, "config.db"));
        try {
            const reopenedDrizzle = new DrizzleConfigStore(reopenedDatabase.connection);
            const drizzleConfig = reopenedDrizzle.getConfig() as unknown as Record<string, unknown>;
            assert.equal(drizzleConfig.serverAddress, freshAddress);
            assert.equal(Object.hasOwn(drizzleConfig, "server_address"), false);

            const reopenedVault = await VaultedConfigStore.create(reopenedDrizzle, secrets, silent);
            const vaultedConfig = reopenedVault.getConfig() as unknown as Record<string, unknown>;
            assert.equal(vaultedConfig.serverAddress, freshAddress);
            assert.equal(Object.hasOwn(vaultedConfig, "server_address"), false);
            for (const key of [
                "zrokReserveTunnel",
                "zrok_reserve_tunnel",
                "zrokReservedName",
                "zrok_reserved_name"
            ] as const) {
                assert.equal(Object.hasOwn(drizzleConfig, key), false, `Drizzle reopen keeps ${key} absent`);
                assert.equal(Object.hasOwn(vaultedConfig, key), false, `vaulted reopen keeps ${key} absent`);
            }
        } finally {
            reopenedDatabase.close();
        }
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("alias-only retired Zrok name migrates disabled before any child or remote action", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-zrok-reserved-block-"));
    const zrokBinPath = path.join(dir, "fake-zrok");
    const invocationMarker = path.join(dir, "zrok-was-invoked");
    const aliasName = "ZROK_BLOCKED_ALIAS_NAME_CANARY_5c72";
    const capture = makeBackendLogCapture();
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    fs.writeFileSync(
        zrokBinPath,
        ["#!/bin/sh", `printf '%s\\n' invoked > ${JSON.stringify(invocationMarker)}`, "exit 91", ""].join("\n"),
        { mode: 0o700 }
    );
    seedRawConfigPayload(dir, {
        tunnelProvider: "zrok",
        tunnel_provider: "zrok",
        enableZrok: true,
        enable_zrok: true,
        proxyService: "Zrok",
        proxy_service: "Zrok",
        zrok_reserved_name: aliasName
    });

    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "zrok-reserved-block-pass",
            localAuthToken: "zrok-reserved-block-local",
            zrokBinPath,
            secretStore: new InMemorySecretStore(),
            logger: capture.logger
        });
        assert.equal(fs.existsSync(invocationMarker), false, "boot does not invoke the available executable");

        const response = await fetch(`http://127.0.0.1:${running.port}/api/v1/admin/network/zrok/start`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bbd-local-auth": "zrok-reserved-block-local"
            },
            body: JSON.stringify({})
        });
        assert.equal(response.status, 200);
        assert.deepEqual(((await response.json()) as { data: Record<string, unknown> }).data, {
            running: false,
            url: null,
            available: true,
            readiness: "disabled"
        });
        assert.equal(fs.existsSync(invocationMarker), false, "an explicit start also performs no child or CLI action");

        const relevantLogs = capture.entries
            .map(entry => entry.message)
            .filter(message => message.startsWith("zrok tunnel start skipped;"));
        assert.deepEqual(relevantLogs, [], "disabled admission returns before child-process diagnostics");
        assert.equal(
            capture.entries.some(entry => entry.message.includes(aliasName)),
            false
        );

        const rawConfig = readRawConfigPayload(dir);
        assert.equal(rawConfig.tunnelProvider, "none", "canonical provider admission is disabled");
        assert.notEqual(rawConfig.tunnel_provider, "zrok", "legacy provider admission is neutralized");
        assert.equal(rawConfig.enableZrok, false, "canonical enable flag is disabled");
        assert.equal(rawConfig.enable_zrok, false, "legacy enable flag is disabled");
        assert.equal(rawConfig.proxyService, null, "canonical Zrok dashboard selection is cleared");
        assert.notEqual(rawConfig.proxy_service, "Zrok", "legacy dashboard selection is neutralized");
        for (const key of [
            "zrokReserveTunnel",
            "zrok_reserve_tunnel",
            "zrokReservedName",
            "zrok_reserved_name"
        ] as const) {
            assert.equal(Object.hasOwn(rawConfig, key), false, `${key} is erased before runtime admission`);
        }
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("tunnel-provider alias remains projection-only until a canonical save and restart", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tunnel-provider-alias-"));
    const hostHome = fs.mkdtempSync(path.join("/tmp", "bbd-tunnel-home-"));
    const zrokBinPath = path.join(dir, "missing-zrok");
    const password = "tunnel-provider-runtime-pass";
    const localAuthToken = "tunnel-provider-runtime-local-token";
    const malformedCanary = "BACKEND_TUNNEL_PROVIDER_MALFORMED_CANARY";
    const passwordCanary = "BACKEND_TUNNEL_PROVIDER_PASSWORD_CANARY";
    const secrets = new InMemorySecretStore();
    const secretStoreMutations: string[] = [];
    const capture = makeBackendLogCapture();
    let findMyLocalStorageReads = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(hostHome, "Library", "Containers", bundleId, "Data"), { recursive: true });
    }
    t.mock.method(os, "homedir", () => hostHome);
    t.mock.method(FindMyKeyManager, "loadLocalStorageKey", () => {
        findMyLocalStorageReads += 1;
        return null;
    });
    const realSecretSet = secrets.set.bind(secrets);
    const realSecretDelete = secrets.delete.bind(secrets);
    t.mock.method(secrets, "set", async (...args: Parameters<InMemorySecretStore["set"]>) => {
        secretStoreMutations.push(`set:${args[0]}`);
        await realSecretSet(...args);
    });
    t.mock.method(secrets, "delete", async (...args: Parameters<InMemorySecretStore["delete"]>) => {
        secretStoreMutations.push(`delete:${args[0]}`);
        await realSecretDelete(...args);
    });

    const readRawDatabaseRow = (key: "config" | "secrets"): string | undefined => {
        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get(key) as
                { value: string } | undefined;
            return row?.value;
        } finally {
            rawDatabase.close();
        }
    };
    const readRawConfig = (): Record<string, unknown> => {
        const value = readRawDatabaseRow("config");
        assert.ok(value !== undefined, "the durable config row exists");
        return JSON.parse(value) as Record<string, unknown>;
    };
    const binaryMissingLogCount = (): number =>
        capture.entries.filter(entry => entry.message.includes("zrok tunnel start skipped; result=binary_missing"))
            .length;

    try {
        assert.equal(fs.existsSync(zrokBinPath), false, "the test cannot spawn a Zrok executable");
        await seedStoredConfig(dir, { tunnel_provider: "zrok" });
        const seedDatabase = new Database(path.join(dir, "config.db"));
        try {
            const row = seedDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row, "the seeded config row exists");
            const aliasOnly = JSON.parse(row.value) as Record<string, unknown>;
            delete aliasOnly.tunnelProvider;
            assert.equal(aliasOnly.tunnel_provider, "zrok");
            seedDatabase.prepare("UPDATE config SET value = ? WHERE key = ?").run(JSON.stringify(aliasOnly), "config");
        } finally {
            seedDatabase.close();
        }
        const aliasOnlyRaw = readRawConfig();
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "tunnelProvider"),
            false,
            "the production fixture is genuinely alias-only before boot"
        );
        assert.equal(aliasOnlyRaw.tunnel_provider, "zrok");

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            zrokBinPath,
            secretStore: secrets,
            logger: capture.logger
        });

        let base = `http://127.0.0.1:${running.port}`;
        const passwordHeaders = { authorization: `Bearer ${password}` };
        const localHeaders = {
            "content-type": "application/json",
            "x-bbd-local-auth": localAuthToken
        };
        const readConfig = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/config`, { headers: localHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const readServerInfo = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/server/info`, { headers: passwordHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const startZrok = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/admin/network/zrok/start`, {
                method: "POST",
                headers: localHeaders,
                body: JSON.stringify({})
            });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };

        const aliasOnlyConfig = await readConfig();
        assert.equal(aliasOnlyConfig.tunnelProvider, "none", "the alias cannot select the runtime tunnel");
        assert.equal(aliasOnlyConfig.tunnel_provider, "zrok", "the healthy compatibility value remains visible");
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tunnel_provider,
            "zrok",
            "the dashboard projection preserves the historical alias"
        );
        assert.equal((await readServerInfo()).proxy_service, null, "server info follows canonical runtime authority");
        assert.deepEqual(
            await startZrok(),
            {
                running: false,
                url: null,
                available: false,
                readiness: "disabled"
            },
            "an explicit start still sees canonical none while only the alias is zrok"
        );
        assert.equal(binaryMissingLogCount(), 0, "alias-only boot and explicit start never reach binary admission");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My boot performs no key read");

        const savedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tunnel_provider: "zrok" })
        });
        assert.equal(savedResponse.status, 200, "the generic snake-case save succeeds");
        const savedConfig = ((await savedResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(savedConfig.tunnelProvider, "zrok", "the request boundary commits the canonical provider");
        assert.equal(Object.hasOwn(savedConfig, "tunnel_provider"), false, "the alias is retired in the same commit");
        assert.equal((await readServerInfo()).proxy_service, "zrok", "server info sees the canonical save");
        await nextTurn();
        assert.equal(
            binaryMissingLogCount(),
            0,
            "a generic config save does not implicitly start or restart the tunnel"
        );
        const savedRaw = readRawConfig();
        assert.equal(savedRaw.tunnelProvider, "zrok", "the raw row contains canonical tunnel authority");
        assert.equal(Object.hasOwn(savedRaw, "tunnel_provider"), false, "the raw row cannot resurrect the alias");

        assert.deepEqual(
            await startZrok(),
            {
                running: false,
                url: null,
                available: false,
                readiness: "unavailable"
            },
            "the explicit start now observes canonical zrok but the isolated binary is unavailable"
        );
        assert.equal(binaryMissingLogCount(), 1, "only the explicit canonical start reaches binary admission");

        const configBeforeRejection = await readConfig();
        const serverInfoBeforeRejection = await readServerInfo();
        const configRowBeforeRejection = readRawDatabaseRow("config");
        const encryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const dataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const secretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const rejectedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                tunnel_provider: { marker: malformedCanary },
                password: passwordCanary
            })
        });
        assert.equal(rejectedResponse.status, 400, "a malformed effective provider is rejected");
        const rejectedBody = await rejectedResponse.text();
        assert.equal(rejectedBody.includes(malformedCanary), false, "the malformed provider is not reflected");
        assert.equal(rejectedBody.includes(passwordCanary), false, "the mixed password is not reflected");
        assert.deepEqual(await readConfig(), configBeforeRejection, "the in-memory config remains exact");
        assert.equal(
            (await readServerInfo()).proxy_service,
            serverInfoBeforeRejection.proxy_service,
            "server info remains on the canonical provider"
        );
        assert.equal(binaryMissingLogCount(), 1, "rejection performs no tunnel attempt");
        assert.equal(
            readRawDatabaseRow("config"),
            configRowBeforeRejection,
            "the rejected mixed patch leaves the config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            encryptedSecretsBeforeRejection,
            "the rejected mixed patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            dataKeyBeforeRejection,
            "the rejected mixed patch leaves the Vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            secretStoreMutationsBeforeRejection,
            "the rejected mixed patch performs no SecretStore mutation"
        );

        await running.stop();
        running = undefined;
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            zrokBinPath,
            secretStore: secrets,
            logger: capture.logger
        });
        base = `http://127.0.0.1:${running.port}`;
        const restartedConfig = await readConfig();
        assert.equal(restartedConfig.tunnelProvider, "zrok", "restart reloads canonical authority");
        assert.equal(Object.hasOwn(restartedConfig, "tunnel_provider"), false, "restart cannot restore the alias");
        assert.equal((await readServerInfo()).proxy_service, "zrok", "restart metadata remains canonical");
        assert.equal(binaryMissingLogCount(), 2, "canonical zrok is admitted once during restart boot");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My remains idle across restart");
        assert.equal(fs.existsSync(zrokBinPath), false, "no executable was created or launched");
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(hostHome, { recursive: true, force: true });
    }
});

test("TLS enable, port, mode, and custom-path aliases remain projection-only and restart-only in isolated composition", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tls-enabled-alias-"));
    const hostHome = fs.mkdtempSync(path.join("/tmp", "bbd-tls-enabled-home-"));
    const password = "tls-enabled-runtime-pass";
    const localAuthToken = "tls-enabled-runtime-local-token";
    const aliasPort = 8443;
    const desiredPort = 9443;
    const desiredMode = "letsencrypt";
    const aliasCertPath = path.join(dir, "missing-alias-cert.pem");
    const aliasKeyPath = path.join(dir, "missing-alias-key.pem");
    const desiredCertPath = path.join(dir, "missing-canonical-cert.pem");
    const desiredKeyPath = path.join(dir, "missing-canonical-key.pem");
    const portMalformedCanary = "BACKEND_TLS_PORT_MALFORMED_CANARY";
    const portPasswordCanary = "BACKEND_TLS_PORT_PASSWORD_CANARY";
    const modeMalformedCanary = "BACKEND_TLS_MODE_MALFORMED_CANARY";
    const modePasswordCanary = "BACKEND_TLS_MODE_PASSWORD_CANARY";
    const certPathMalformedCanary = "BACKEND_TLS_CERT_PATH_MALFORMED_CANARY";
    const certPathPasswordCanary = "BACKEND_TLS_CERT_PATH_PASSWORD_CANARY";
    const secrets = new InMemorySecretStore();
    const secretStoreMutations: string[] = [];
    const certificateCalls: string[] = [];
    const customCertificateLoads: Array<{ certPath: string; keyPath: string }> = [];
    const acmeCalls: string[] = [];
    const capture = makeBackendLogCapture();
    let findMyLocalStorageReads = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(hostHome, "Library", "Containers", bundleId, "Data"), { recursive: true });
    }
    t.mock.method(os, "homedir", () => hostHome);
    t.mock.method(FindMyKeyManager, "loadLocalStorageKey", () => {
        findMyLocalStorageReads += 1;
        return null;
    });
    t.mock.method(
        CertificateService.prototype,
        "ensureSelfSigned",
        async (..._args: Parameters<CertificateService["ensureSelfSigned"]>) => {
            certificateCalls.push("ensure-self-signed");
            throw new Error("isolated TLS test blocks certificate acquisition");
        }
    );
    t.mock.method(CertificateService.prototype, "loadFrom", (...args: Parameters<CertificateService["loadFrom"]>) => {
        customCertificateLoads.push({ certPath: args[0], keyPath: args[1] });
        throw new Error("isolated TLS test blocks custom certificate reads");
    });
    t.mock.method(AcmeService.prototype, "ensure", async () => {
        acmeCalls.push("ensure");
        throw new Error("isolated TLS test blocks ACME certificate acquisition");
    });
    t.mock.method(AcmeService.prototype, "issue", async () => {
        acmeCalls.push("issue");
        throw new Error("isolated TLS test blocks ACME certificate issuance");
    });
    t.mock.method(AcmeService.prototype, "startRenewal", () => {
        acmeCalls.push("start-renewal");
    });
    const realSecretSet = secrets.set.bind(secrets);
    const realSecretDelete = secrets.delete.bind(secrets);
    t.mock.method(secrets, "set", async (...args: Parameters<InMemorySecretStore["set"]>) => {
        secretStoreMutations.push(`set:${args[0]}`);
        await realSecretSet(...args);
    });
    t.mock.method(secrets, "delete", async (...args: Parameters<InMemorySecretStore["delete"]>) => {
        secretStoreMutations.push(`delete:${args[0]}`);
        await realSecretDelete(...args);
    });

    const readRawDatabaseRow = (key: "config" | "secrets"): string | undefined => {
        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get(key) as
                { value: string } | undefined;
            return row?.value;
        } finally {
            rawDatabase.close();
        }
    };
    const readRawConfig = (): Record<string, unknown> => {
        const value = readRawDatabaseRow("config");
        assert.ok(value !== undefined, "the durable config row exists");
        return JSON.parse(value) as Record<string, unknown>;
    };
    const certificateFiles = (): string[] => {
        const certsDir = path.join(dir, "certs");
        return fs.existsSync(certsDir) ? fs.readdirSync(certsDir).sort() : [];
    };

    try {
        await seedStoredConfig(dir, {
            tls_enabled: true,
            tls_port: aliasPort,
            tls_mode: desiredMode,
            tls_cert_path: aliasCertPath,
            tls_key_path: aliasKeyPath
        });
        const seedDatabase = new Database(path.join(dir, "config.db"));
        try {
            const row = seedDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row, "the seeded config row exists");
            const aliasOnly = JSON.parse(row.value) as Record<string, unknown>;
            delete aliasOnly.tlsEnabled;
            delete aliasOnly.tlsPort;
            delete aliasOnly.tlsMode;
            delete aliasOnly.tlsCertPath;
            delete aliasOnly.tlsKeyPath;
            assert.equal(aliasOnly.tls_enabled, true);
            assert.equal(aliasOnly.tls_port, aliasPort);
            assert.equal(aliasOnly.tls_mode, desiredMode);
            assert.equal(aliasOnly.tls_cert_path, aliasCertPath);
            assert.equal(aliasOnly.tls_key_path, aliasKeyPath);
            seedDatabase.prepare("UPDATE config SET value = ? WHERE key = ?").run(JSON.stringify(aliasOnly), "config");
        } finally {
            seedDatabase.close();
        }
        const aliasOnlyRaw = readRawConfig();
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "tlsEnabled"),
            false,
            "the production fixture is genuinely alias-only before boot"
        );
        assert.equal(aliasOnlyRaw.tls_enabled, true);
        assert.equal(Object.hasOwn(aliasOnlyRaw, "tlsPort"), false, "the port fixture is genuinely alias-only");
        assert.equal(aliasOnlyRaw.tls_port, aliasPort);
        assert.equal(Object.hasOwn(aliasOnlyRaw, "tlsMode"), false, "the mode fixture is genuinely alias-only");
        assert.equal(aliasOnlyRaw.tls_mode, desiredMode);
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "tlsCertPath"),
            false,
            "the certificate-path fixture is genuinely alias-only"
        );
        assert.equal(aliasOnlyRaw.tls_cert_path, aliasCertPath);
        assert.equal(Object.hasOwn(aliasOnlyRaw, "tlsKeyPath"), false, "the key-path fixture is genuinely alias-only");
        assert.equal(aliasOnlyRaw.tls_key_path, aliasKeyPath);
        assert.equal(fs.existsSync(aliasCertPath), false, "the alias certificate path is deliberately nonexistent");
        assert.equal(fs.existsSync(aliasKeyPath), false, "the alias key path is deliberately nonexistent");
        assert.equal(fs.existsSync(desiredCertPath), false, "the desired certificate path is deliberately nonexistent");
        assert.equal(fs.existsSync(desiredKeyPath), false, "the desired key path is deliberately nonexistent");

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            secretStore: secrets,
            logger: capture.logger
        });

        let base = `http://127.0.0.1:${running.port}`;
        const passwordHeaders = { authorization: `Bearer ${password}` };
        const localHeaders = {
            "content-type": "application/json",
            "x-bbd-local-auth": localAuthToken
        };
        const readConfig = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/config`, { headers: localHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const readTlsStatus = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/tls/status`, { headers: passwordHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };

        const aliasOnlyConfig = await readConfig();
        assert.equal(aliasOnlyConfig.tlsEnabled, false, "the alias cannot enable canonical TLS authority");
        assert.equal(aliasOnlyConfig.tls_enabled, true, "the healthy compatibility value remains visible");
        assert.equal(aliasOnlyConfig.tlsPort, 1235, "the alias cannot select the canonical listener port");
        assert.equal(aliasOnlyConfig.tls_port, aliasPort, "the healthy port alias remains visible");
        assert.equal(aliasOnlyConfig.tlsMode, "self-signed", "the alias cannot select the canonical certificate mode");
        assert.equal(aliasOnlyConfig.tls_mode, desiredMode, "the healthy mode alias remains visible");
        assert.equal(aliasOnlyConfig.tlsCertPath, "", "the alias cannot select the canonical certificate path");
        assert.equal(
            aliasOnlyConfig.tls_cert_path,
            aliasCertPath,
            "the healthy certificate-path alias remains visible"
        );
        assert.equal(aliasOnlyConfig.tlsKeyPath, "", "the alias cannot select the canonical key path");
        assert.equal(aliasOnlyConfig.tls_key_path, aliasKeyPath, "the healthy key-path alias remains visible");
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tls_enabled,
            true,
            "the dashboard projection preserves the alias"
        );
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tls_port,
            aliasPort,
            "the dashboard projection preserves the historical port"
        );
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tls_mode,
            desiredMode,
            "the dashboard projection preserves the historical mode"
        );
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tls_cert_path,
            aliasCertPath,
            "the dashboard projection preserves the historical certificate path"
        );
        assert.equal(
            toLegacyConfigResponse(aliasOnlyConfig).tls_key_path,
            aliasKeyPath,
            "the dashboard projection preserves the historical key path"
        );
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: 1235,
                configuredMode: "self-signed",
                configuredCertificateSource: "self-signed",
                serving: false,
                boundPort: null,
                restartRequired: false
            },
            "alias-only boot cannot create or request a TLS listener"
        );
        const aliasOnlyStatus = await readTlsStatus();
        assert.deepEqual(
            {
                configuredEnabled: aliasOnlyStatus.configuredEnabled,
                configuredPort: aliasOnlyStatus.configuredPort,
                configuredMode: aliasOnlyStatus.configuredMode,
                configuredCertificateSource: aliasOnlyStatus.configuredCertificateSource,
                serving: aliasOnlyStatus.serving,
                boundPort: aliasOnlyStatus.boundPort,
                restartRequired: aliasOnlyStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: 1235,
                configuredMode: "self-signed",
                configuredCertificateSource: "self-signed",
                serving: false,
                boundPort: null,
                restartRequired: false
            },
            "the typed runtime status follows canonical settings"
        );
        assert.deepEqual(certificateCalls, [], "alias-only boot performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "alias-only boot performs no custom certificate read");
        assert.deepEqual(acmeCalls, [], "alias-only boot performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "alias-only boot creates no certificate material");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My boot performs no key read");

        const modeResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_mode: desiredMode })
        });
        assert.equal(modeResponse.status, 200, "the generic snake-case mode save succeeds");
        const modeConfig = ((await modeResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(modeConfig.tlsMode, desiredMode, "the request boundary commits the canonical mode");
        assert.equal(Object.hasOwn(modeConfig, "tls_mode"), false, "the mode alias is retired in the same commit");
        assert.equal(modeConfig.tlsEnabled, false, "changing a mode cannot enable canonical TLS authority");
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: 1235,
                configuredMode: desiredMode,
                configuredCertificateSource: desiredMode,
                serving: false,
                boundPort: null,
                restartRequired: true
            },
            "the accepted mode stays restart-only without requesting certificate work"
        );
        assert.deepEqual(certificateCalls, [], "a live mode save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "a live mode save performs no custom file read");
        assert.deepEqual(acmeCalls, [], "a live mode save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the mode save creates no certificate material");
        const modeRaw = readRawConfig();
        assert.equal(modeRaw.tlsMode, desiredMode, "the raw row contains canonical mode authority");
        assert.equal(Object.hasOwn(modeRaw, "tls_mode"), false, "the raw row cannot resurrect the mode alias");

        const portResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_port: desiredPort })
        });
        assert.equal(portResponse.status, 200, "the generic snake-case port save succeeds");
        const portConfig = ((await portResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(portConfig.tlsPort, desiredPort, "the request boundary commits the canonical port");
        assert.equal(Object.hasOwn(portConfig, "tls_port"), false, "the port alias is retired in the same commit");
        assert.equal(portConfig.tlsEnabled, false, "changing a port cannot enable canonical TLS authority");
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: desiredPort,
                configuredMode: desiredMode,
                configuredCertificateSource: desiredMode,
                serving: false,
                boundPort: null,
                restartRequired: true
            },
            "the accepted port stays restart-only without binding a listener"
        );
        assert.deepEqual(certificateCalls, [], "a live port save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "a live port save performs no custom file read");
        assert.deepEqual(acmeCalls, [], "a live port save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the port save creates no certificate material");
        const portRaw = readRawConfig();
        assert.equal(portRaw.tlsPort, desiredPort, "the raw row contains canonical port authority");
        assert.equal(Object.hasOwn(portRaw, "tls_port"), false, "the raw row cannot resurrect the port alias");

        const certPathResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_cert_path: desiredCertPath })
        });
        assert.equal(certPathResponse.status, 200, "the generic snake-case certificate-path save succeeds");
        const certPathConfig = ((await certPathResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(certPathConfig.tlsCertPath, desiredCertPath, "the request boundary commits the canonical path");
        assert.equal(
            Object.hasOwn(certPathConfig, "tls_cert_path"),
            false,
            "the certificate-path alias is retired in the same commit"
        );
        assert.equal(certPathConfig.tlsKeyPath, "", "the independent canonical key path retains its boot default");
        assert.equal(
            certPathConfig.tls_key_path,
            aliasKeyPath,
            "saving one path leaves the independent key-path alias untouched"
        );
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: desiredPort,
                configuredMode: desiredMode,
                configuredCertificateSource: desiredMode,
                serving: false,
                boundPort: null,
                restartRequired: true
            },
            "one canonical custom path cannot select the custom certificate source"
        );
        assert.deepEqual(certificateCalls, [], "a live certificate-path save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "a live certificate-path save performs no custom file read");
        assert.deepEqual(acmeCalls, [], "a live certificate-path save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the certificate-path save creates no certificate material");
        const certPathRaw = readRawConfig();
        assert.equal(certPathRaw.tlsCertPath, desiredCertPath, "the raw row contains canonical path authority");
        assert.equal(
            Object.hasOwn(certPathRaw, "tls_cert_path"),
            false,
            "the raw row cannot resurrect the certificate-path alias"
        );
        assert.equal(certPathRaw.tlsKeyPath, "", "the independent canonical key keeps its validated default");
        assert.equal(
            certPathRaw.tls_key_path,
            aliasKeyPath,
            "the independent key-path alias stays byte-for-byte exact"
        );

        const keyPathResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_key_path: desiredKeyPath })
        });
        assert.equal(keyPathResponse.status, 200, "the generic snake-case key-path save succeeds");
        const keyPathConfig = ((await keyPathResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(keyPathConfig.tlsCertPath, desiredCertPath, "the canonical certificate path remains exact");
        assert.equal(keyPathConfig.tlsKeyPath, desiredKeyPath, "the request boundary commits the canonical key path");
        assert.equal(
            Object.hasOwn(keyPathConfig, "tls_cert_path"),
            false,
            "the retired certificate-path alias stays absent"
        );
        assert.equal(
            Object.hasOwn(keyPathConfig, "tls_key_path"),
            false,
            "the key-path alias is retired in the same commit"
        );
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: desiredPort,
                configuredMode: desiredMode,
                configuredCertificateSource: "custom",
                serving: false,
                boundPort: null,
                restartRequired: true
            },
            "only the complete canonical path pair selects the custom certificate source"
        );
        assert.deepEqual(certificateCalls, [], "a live key-path save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "a live key-path save performs no custom file read");
        assert.deepEqual(acmeCalls, [], "a live key-path save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the key-path save creates no certificate material");
        assert.equal(fs.existsSync(desiredCertPath), false, "the configured certificate path remains nonexistent");
        assert.equal(fs.existsSync(desiredKeyPath), false, "the configured key path remains nonexistent");
        const keyPathRaw = readRawConfig();
        assert.equal(keyPathRaw.tlsCertPath, desiredCertPath, "the raw row preserves the canonical certificate path");
        assert.equal(keyPathRaw.tlsKeyPath, desiredKeyPath, "the raw row contains canonical key-path authority");
        assert.equal(Object.hasOwn(keyPathRaw, "tls_cert_path"), false, "the certificate-path alias stays absent");
        assert.equal(Object.hasOwn(keyPathRaw, "tls_key_path"), false, "the raw row cannot resurrect the key alias");

        const savedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_enabled: true })
        });
        assert.equal(savedResponse.status, 200, "the generic snake-case save succeeds");
        const savedConfig = ((await savedResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(savedConfig.tlsEnabled, true, "the request boundary commits canonical enablement");
        assert.equal(Object.hasOwn(savedConfig, "tls_enabled"), false, "the alias is retired in the same commit");
        const enabledStatus = await readTlsStatus();
        assert.deepEqual(
            {
                configuredEnabled: enabledStatus.configuredEnabled,
                configuredPort: enabledStatus.configuredPort,
                configuredMode: enabledStatus.configuredMode,
                configuredCertificateSource: enabledStatus.configuredCertificateSource,
                serving: enabledStatus.serving,
                boundPort: enabledStatus.boundPort,
                restartRequired: enabledStatus.restartRequired
            },
            {
                configuredEnabled: true,
                configuredPort: desiredPort,
                configuredMode: desiredMode,
                configuredCertificateSource: "custom",
                serving: false,
                boundPort: null,
                restartRequired: true
            },
            "the accepted setting remains restart-only"
        );
        assert.deepEqual(certificateCalls, [], "a live generic save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "a live generic save performs no custom file read");
        assert.deepEqual(acmeCalls, [], "a live generic save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the save creates no certificate material");
        const savedRaw = readRawConfig();
        assert.equal(savedRaw.tlsEnabled, true, "the raw row contains canonical TLS authority");
        assert.equal(Object.hasOwn(savedRaw, "tls_enabled"), false, "the raw row cannot resurrect the alias");
        assert.equal(savedRaw.tlsPort, desiredPort);
        assert.equal(Object.hasOwn(savedRaw, "tls_port"), false, "the retired port alias stays absent");
        assert.equal(savedRaw.tlsMode, desiredMode);
        assert.equal(Object.hasOwn(savedRaw, "tls_mode"), false, "the retired mode alias stays absent");
        assert.equal(savedRaw.tlsCertPath, desiredCertPath);
        assert.equal(
            Object.hasOwn(savedRaw, "tls_cert_path"),
            false,
            "the retired certificate-path alias stays absent"
        );
        assert.equal(savedRaw.tlsKeyPath, desiredKeyPath);
        assert.equal(Object.hasOwn(savedRaw, "tls_key_path"), false, "the retired key-path alias stays absent");

        const configBeforeRejection = await readConfig();
        const statusBeforeRejection = await readTlsStatus();
        const configRowBeforeRejection = readRawDatabaseRow("config");
        const encryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const dataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const secretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const certificateCallsBeforeRejection = [...certificateCalls];
        const customCertificateLoadsBeforeRejection = structuredClone(customCertificateLoads);
        const acmeCallsBeforeRejection = [...acmeCalls];
        const certificateFilesBeforeRejection = certificateFiles();
        const logsBeforeRejection = structuredClone(capture.entries);
        const rejectedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                tls_port: { marker: portMalformedCanary },
                password: portPasswordCanary
            })
        });
        assert.equal(rejectedResponse.status, 400, "a malformed effective TLS port is rejected");
        const rejectedBody = await rejectedResponse.text();
        assert.equal(rejectedBody.includes(portMalformedCanary), false, "the malformed port is not reflected");
        assert.equal(rejectedBody.includes(portPasswordCanary), false, "the mixed password is not reflected");
        assert.deepEqual(capture.entries, logsBeforeRejection, "the rejected patch produces no log entry");
        assert.deepEqual(await readConfig(), configBeforeRejection, "the in-memory config remains exact");
        assert.deepEqual(await readTlsStatus(), statusBeforeRejection, "runtime status remains exact");
        assert.equal(
            readRawDatabaseRow("config"),
            configRowBeforeRejection,
            "the rejected mixed patch leaves the config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            encryptedSecretsBeforeRejection,
            "the rejected mixed patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            dataKeyBeforeRejection,
            "the rejected mixed patch leaves the Vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            secretStoreMutationsBeforeRejection,
            "the rejected mixed patch performs no SecretStore mutation"
        );
        assert.deepEqual(
            certificateCalls,
            certificateCallsBeforeRejection,
            "the rejected mixed patch performs no certificate work"
        );
        assert.deepEqual(
            customCertificateLoads,
            customCertificateLoadsBeforeRejection,
            "the rejected mixed patch performs no custom certificate read"
        );
        assert.deepEqual(acmeCalls, acmeCallsBeforeRejection, "the rejected mixed patch performs no ACME work");
        assert.deepEqual(
            certificateFiles(),
            certificateFilesBeforeRejection,
            "the rejected mixed patch leaves certificate material exact"
        );
        assert.equal(
            JSON.stringify(capture.entries).includes(portMalformedCanary) ||
                JSON.stringify(capture.entries).includes(portPasswordCanary),
            false,
            "the rejected values do not reach logs"
        );

        const modeConfigBeforeRejection = await readConfig();
        const modeStatusBeforeRejection = await readTlsStatus();
        const modeConfigRowBeforeRejection = readRawDatabaseRow("config");
        const modeEncryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const modeDataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const modeSecretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const modeCertificateCallsBeforeRejection = [...certificateCalls];
        const modeCustomCertificateLoadsBeforeRejection = structuredClone(customCertificateLoads);
        const modeAcmeCallsBeforeRejection = [...acmeCalls];
        const modeCertificateFilesBeforeRejection = certificateFiles();
        const modeLogsBeforeRejection = structuredClone(capture.entries);
        const rejectedModeResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                tls_mode: { marker: modeMalformedCanary },
                password: modePasswordCanary
            })
        });
        assert.equal(rejectedModeResponse.status, 400, "a malformed effective TLS mode is rejected");
        const rejectedModeBody = await rejectedModeResponse.text();
        assert.equal(rejectedModeBody.includes(modeMalformedCanary), false, "the malformed mode is not reflected");
        assert.equal(rejectedModeBody.includes(modePasswordCanary), false, "the mixed password is not reflected");
        assert.deepEqual(capture.entries, modeLogsBeforeRejection, "the rejected mode patch produces no log entry");
        assert.deepEqual(await readConfig(), modeConfigBeforeRejection, "the in-memory config remains exact");
        assert.deepEqual(await readTlsStatus(), modeStatusBeforeRejection, "runtime status remains exact");
        assert.equal(
            readRawDatabaseRow("config"),
            modeConfigRowBeforeRejection,
            "the rejected mode patch leaves the config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            modeEncryptedSecretsBeforeRejection,
            "the rejected mode patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            modeDataKeyBeforeRejection,
            "the rejected mode patch leaves the Vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            modeSecretStoreMutationsBeforeRejection,
            "the rejected mode patch performs no SecretStore mutation"
        );
        assert.deepEqual(
            certificateCalls,
            modeCertificateCallsBeforeRejection,
            "the rejected mode patch performs no certificate work"
        );
        assert.deepEqual(
            customCertificateLoads,
            modeCustomCertificateLoadsBeforeRejection,
            "the rejected mode patch performs no custom certificate read"
        );
        assert.deepEqual(acmeCalls, modeAcmeCallsBeforeRejection, "the rejected mode patch performs no ACME work");
        assert.deepEqual(
            certificateFiles(),
            modeCertificateFilesBeforeRejection,
            "the rejected mode patch leaves certificate material exact"
        );
        assert.equal(
            JSON.stringify(capture.entries).includes(modeMalformedCanary) ||
                JSON.stringify(capture.entries).includes(modePasswordCanary),
            false,
            "the rejected mode values do not reach logs"
        );

        const certPathConfigBeforeRejection = await readConfig();
        const certPathStatusBeforeRejection = await readTlsStatus();
        const certPathConfigRowBeforeRejection = readRawDatabaseRow("config");
        const certPathEncryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const certPathDataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const certPathSecretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const certPathCertificateCallsBeforeRejection = [...certificateCalls];
        const certPathCustomCertificateLoadsBeforeRejection = structuredClone(customCertificateLoads);
        const certPathAcmeCallsBeforeRejection = [...acmeCalls];
        const certPathCertificateFilesBeforeRejection = certificateFiles();
        const certPathLogsBeforeRejection = structuredClone(capture.entries);
        const rejectedCertPathResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                tls_cert_path: { marker: certPathMalformedCanary },
                password: certPathPasswordCanary
            })
        });
        assert.equal(rejectedCertPathResponse.status, 400, "a malformed effective TLS certificate path is rejected");
        const rejectedCertPathBody = await rejectedCertPathResponse.text();
        assert.equal(
            rejectedCertPathBody.includes(certPathMalformedCanary),
            false,
            "the malformed certificate path is not reflected"
        );
        assert.equal(
            rejectedCertPathBody.includes(certPathPasswordCanary),
            false,
            "the mixed password is not reflected"
        );
        assert.deepEqual(
            capture.entries,
            certPathLogsBeforeRejection,
            "the rejected certificate-path patch produces no log entry"
        );
        assert.deepEqual(
            await readConfig(),
            certPathConfigBeforeRejection,
            "the in-memory config remains exact after the rejected path patch"
        );
        assert.deepEqual(
            await readTlsStatus(),
            certPathStatusBeforeRejection,
            "runtime status remains exact after the rejected path patch"
        );
        assert.equal(
            readRawDatabaseRow("config"),
            certPathConfigRowBeforeRejection,
            "the rejected path patch leaves the config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            certPathEncryptedSecretsBeforeRejection,
            "the rejected path patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            certPathDataKeyBeforeRejection,
            "the rejected path patch leaves the Vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            certPathSecretStoreMutationsBeforeRejection,
            "the rejected path patch performs no SecretStore mutation"
        );
        assert.deepEqual(
            certificateCalls,
            certPathCertificateCallsBeforeRejection,
            "the rejected path patch performs no certificate work"
        );
        assert.deepEqual(
            customCertificateLoads,
            certPathCustomCertificateLoadsBeforeRejection,
            "the rejected path patch performs no custom certificate read"
        );
        assert.deepEqual(acmeCalls, certPathAcmeCallsBeforeRejection, "the rejected path patch performs no ACME work");
        assert.deepEqual(
            certificateFiles(),
            certPathCertificateFilesBeforeRejection,
            "the rejected path patch leaves certificate material exact"
        );
        assert.equal(
            JSON.stringify(capture.entries).includes(certPathMalformedCanary) ||
                JSON.stringify(capture.entries).includes(certPathPasswordCanary),
            false,
            "the rejected path values do not reach logs"
        );

        const disabledResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                tls_enabled: false,
                tls_port: 1235,
                tls_mode: "self-signed",
                tls_cert_path: "",
                tls_key_path: ""
            })
        });
        assert.equal(disabledResponse.status, 200, "canonical TLS settings can be returned to their boot values");
        const disabledConfig = ((await disabledResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(disabledConfig.tlsEnabled, false);
        assert.equal(disabledConfig.tlsPort, 1235);
        assert.equal(disabledConfig.tlsMode, "self-signed");
        assert.equal(disabledConfig.tlsCertPath, "", "the canonical certificate path is cleared before restart");
        assert.equal(disabledConfig.tlsKeyPath, "", "the canonical key path is cleared before restart");
        assert.equal(Object.hasOwn(disabledConfig, "tls_enabled"), false, "the alias remains retired");
        assert.equal(Object.hasOwn(disabledConfig, "tls_port"), false, "the port alias remains retired");
        assert.equal(Object.hasOwn(disabledConfig, "tls_mode"), false, "the mode alias remains retired");
        assert.equal(
            Object.hasOwn(disabledConfig, "tls_cert_path"),
            false,
            "the certificate-path alias remains retired"
        );
        assert.equal(Object.hasOwn(disabledConfig, "tls_key_path"), false, "the key-path alias remains retired");
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: 1235,
                configuredMode: "self-signed",
                configuredCertificateSource: "self-signed",
                serving: false,
                boundPort: null,
                restartRequired: false
            },
            "returning to the boot settings clears the restart-only difference"
        );
        assert.deepEqual(certificateCalls, [], "disabling before restart still performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "clearing the paths before restart performs no custom file read");
        assert.deepEqual(acmeCalls, [], "restoring the boot mode still performs no ACME work");
        const disabledRaw = readRawConfig();
        assert.equal(disabledRaw.tlsEnabled, false);
        assert.equal(disabledRaw.tlsPort, 1235);
        assert.equal(disabledRaw.tlsMode, "self-signed");
        assert.equal(disabledRaw.tlsCertPath, "");
        assert.equal(disabledRaw.tlsKeyPath, "");
        assert.equal(Object.hasOwn(disabledRaw, "tls_enabled"), false, "the durable alias remains absent");
        assert.equal(Object.hasOwn(disabledRaw, "tls_port"), false, "the durable port alias remains absent");
        assert.equal(Object.hasOwn(disabledRaw, "tls_mode"), false, "the durable mode alias remains absent");
        assert.equal(
            Object.hasOwn(disabledRaw, "tls_cert_path"),
            false,
            "the durable certificate-path alias remains absent"
        );
        assert.equal(Object.hasOwn(disabledRaw, "tls_key_path"), false, "the durable key-path alias remains absent");

        await running.stop();
        running = undefined;
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            secretStore: secrets,
            logger: capture.logger
        });
        base = `http://127.0.0.1:${running.port}`;
        const restartedConfig = await readConfig();
        assert.equal(restartedConfig.tlsEnabled, false, "restart reloads canonical disabled authority");
        assert.equal(restartedConfig.tlsPort, 1235, "restart reloads the canonical port");
        assert.equal(restartedConfig.tlsMode, "self-signed", "restart reloads the canonical mode");
        assert.equal(restartedConfig.tlsCertPath, "", "restart reloads the cleared canonical certificate path");
        assert.equal(restartedConfig.tlsKeyPath, "", "restart reloads the cleared canonical key path");
        assert.equal(Object.hasOwn(restartedConfig, "tls_enabled"), false, "restart cannot restore the alias");
        assert.equal(Object.hasOwn(restartedConfig, "tls_port"), false, "restart cannot restore the port alias");
        assert.equal(Object.hasOwn(restartedConfig, "tls_mode"), false, "restart cannot restore the mode alias");
        assert.equal(
            Object.hasOwn(restartedConfig, "tls_cert_path"),
            false,
            "restart cannot restore the certificate-path alias"
        );
        assert.equal(
            Object.hasOwn(restartedConfig, "tls_key_path"),
            false,
            "restart cannot restore the key-path alias"
        );
        assert.deepEqual(
            {
                configuredEnabled: running.tlsStatus.configuredEnabled,
                configuredPort: running.tlsStatus.configuredPort,
                configuredMode: running.tlsStatus.configuredMode,
                configuredCertificateSource: running.tlsStatus.configuredCertificateSource,
                serving: running.tlsStatus.serving,
                boundPort: running.tlsStatus.boundPort,
                restartRequired: running.tlsStatus.restartRequired
            },
            {
                configuredEnabled: false,
                configuredPort: 1235,
                configuredMode: "self-signed",
                configuredCertificateSource: "self-signed",
                serving: false,
                boundPort: null,
                restartRequired: false
            },
            "restart remains TLS-listener-free"
        );
        assert.deepEqual(certificateCalls, [], "restart performs no certificate work while canonical TLS is off");
        assert.deepEqual(customCertificateLoads, [], "restart performs no custom file read while canonical TLS is off");
        assert.deepEqual(acmeCalls, [], "restart performs no ACME work while canonical TLS is off");
        assert.deepEqual(certificateFiles(), [], "the whole test creates no certificate material");
        assert.equal(fs.existsSync(aliasCertPath), false, "restart never reads or creates the alias certificate path");
        assert.equal(fs.existsSync(aliasKeyPath), false, "restart never reads or creates the alias key path");
        assert.equal(
            fs.existsSync(desiredCertPath),
            false,
            "restart never reads or creates the canonical certificate path"
        );
        assert.equal(fs.existsSync(desiredKeyPath), false, "restart never reads or creates the canonical key path");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My remains idle across restart");
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(hostHome, { recursive: true, force: true });
    }
});

test("ARCH-04 runtime boundary keeps product-independent aliases projection-only until canonical saves", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-product-independent-alias-"));
    const hostHome = fs.mkdtempSync(path.join("/tmp", "bbd-product-independent-home-"));
    const password = "product-independent-runtime-pass";
    const localAuthToken = "product-independent-runtime-local-token";
    const aliasDomain = "  Alias.Mixed-Case.example.test  ";
    const savedDomain = "  Saved.Mixed-Case.example.test  ";
    const aliasPingMinutes = 37;
    const missingRcsBin = path.join(dir, "missing-gator-rcs");
    const missingRcsRepo = path.join(dir, "missing-rcs-repo");
    const previousRcsEnvironment = {
        bin: process.env.BBD_RCS_BIN,
        repo: process.env.BBD_RCS_REPO_DIR,
        port: process.env.BBD_RCS_PORT
    };
    const secrets = new InMemorySecretStore();
    const secretStoreMutations: string[] = [];
    const rejectedPasswordCanary = "RCS_PING_RANGE_REJECTED_PASSWORD_CANARY";
    const certificateCalls: string[] = [];
    const customCertificateLoads: Array<{ certPath: string; keyPath: string }> = [];
    const acmeCalls: string[] = [];
    const capture = makeBackendLogCapture();
    let findMyLocalStorageReads = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(hostHome, "Library", "Containers", bundleId, "Data"), { recursive: true });
    }
    t.mock.method(os, "homedir", () => hostHome);
    t.mock.method(FindMyKeyManager, "loadLocalStorageKey", () => {
        findMyLocalStorageReads += 1;
        return null;
    });
    const realSecretSet = secrets.set.bind(secrets);
    const realSecretDelete = secrets.delete.bind(secrets);
    t.mock.method(secrets, "set", async (...args: Parameters<InMemorySecretStore["set"]>) => {
        secretStoreMutations.push(`set:${args[0]}`);
        await realSecretSet(...args);
    });
    t.mock.method(secrets, "delete", async (...args: Parameters<InMemorySecretStore["delete"]>) => {
        secretStoreMutations.push(`delete:${args[0]}`);
        await realSecretDelete(...args);
    });
    t.mock.method(
        CertificateService.prototype,
        "ensureSelfSigned",
        async (..._args: Parameters<CertificateService["ensureSelfSigned"]>) => {
            certificateCalls.push("ensure-self-signed");
            throw new Error("isolated product-independent test blocks certificate acquisition");
        }
    );
    t.mock.method(CertificateService.prototype, "loadFrom", (...args: Parameters<CertificateService["loadFrom"]>) => {
        customCertificateLoads.push({ certPath: args[0], keyPath: args[1] });
        throw new Error("isolated product-independent test blocks custom certificate reads");
    });
    t.mock.method(AcmeService.prototype, "ensure", async () => {
        acmeCalls.push("ensure");
        throw new Error("isolated product-independent test blocks ACME certificate acquisition");
    });
    t.mock.method(AcmeService.prototype, "issue", async () => {
        acmeCalls.push("issue");
        throw new Error("isolated product-independent test blocks ACME certificate issuance");
    });
    t.mock.method(AcmeService.prototype, "startRenewal", () => {
        acmeCalls.push("start-renewal");
    });

    const restoreEnvironment = (key: "BBD_RCS_BIN" | "BBD_RCS_REPO_DIR" | "BBD_RCS_PORT", value?: string): void => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    };
    const readRawDatabaseRow = (key: "config" | "secrets"): string | undefined => {
        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get(key) as
                { value: string } | undefined;
            return row?.value;
        } finally {
            rawDatabase.close();
        }
    };
    const readRawConfigRow = (): string => {
        const value = readRawDatabaseRow("config");
        assert.ok(value, "the durable config row exists");
        return value;
    };
    const readRawConfig = (): Record<string, unknown> => JSON.parse(readRawConfigRow()) as Record<string, unknown>;
    const certificateFiles = (): string[] => {
        const certsDir = path.join(dir, "certs");
        return fs.existsSync(certsDir) ? fs.readdirSync(certsDir).sort() : [];
    };
    const rcsUnavailableLogCount = (): number =>
        capture.entries.filter(entry => entry.message.includes("rcs sidecar unavailable: no bundled binary")).length;
    const rcsRefreshLogCount = (): number =>
        capture.entries.filter(entry => entry.message.includes("rcs settings changed — restarting sidecar")).length;
    const rcsSpawnLogCount = (): number =>
        capture.entries.filter(entry => entry.message.includes("starting rcs sidecar on loopback port")).length;
    const rcsDevFallbackLogCount = (): number =>
        capture.entries.filter(entry => entry.message.includes("DEV FALLBACK")).length;

    try {
        process.env.BBD_RCS_BIN = missingRcsBin;
        process.env.BBD_RCS_REPO_DIR = missingRcsRepo;
        process.env.BBD_RCS_PORT = String(await availableLoopbackPort());
        assert.equal(fs.existsSync(missingRcsBin), false, "the isolated test has no RCS binary to execute");
        assert.equal(fs.existsSync(missingRcsRepo), false, "the isolated test has no Go fallback directory");

        await seedStoredConfig(dir, {
            tls_domain: aliasDomain,
            rcs_enabled: true,
            rcs_ping_minutes: aliasPingMinutes
        });
        const seedDatabase = new Database(path.join(dir, "config.db"));
        try {
            const row = seedDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row, "the seeded config row exists");
            const aliasOnly = JSON.parse(row.value) as Record<string, unknown>;
            delete aliasOnly.tlsDomain;
            delete aliasOnly.rcsEnabled;
            delete aliasOnly.rcsPingMinutes;
            assert.equal(aliasOnly.tls_domain, aliasDomain);
            assert.equal(aliasOnly.rcs_enabled, true);
            assert.equal(aliasOnly.rcs_ping_minutes, aliasPingMinutes);
            seedDatabase.prepare("UPDATE config SET value = ? WHERE key = ?").run(JSON.stringify(aliasOnly), "config");
        } finally {
            seedDatabase.close();
        }
        const aliasOnlyRaw = readRawConfig();
        assert.equal(Object.hasOwn(aliasOnlyRaw, "tlsDomain"), false, "the TLS fixture is genuinely alias-only");
        assert.equal(aliasOnlyRaw.tls_domain, aliasDomain, "the exact historical TLS string is durable");
        assert.equal(Object.hasOwn(aliasOnlyRaw, "rcsEnabled"), false, "the RCS gate fixture is genuinely alias-only");
        assert.equal(aliasOnlyRaw.rcs_enabled, true);
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "rcsPingMinutes"),
            false,
            "the RCS cadence fixture is genuinely alias-only"
        );
        assert.equal(aliasOnlyRaw.rcs_ping_minutes, aliasPingMinutes);

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            zrokBinPath: path.join(dir, "missing-zrok"),
            secretStore: secrets,
            logger: capture.logger
        });

        let base = `http://127.0.0.1:${running.port}`;
        const localHeaders = {
            "content-type": "application/json",
            "x-bbd-local-auth": localAuthToken
        };
        const readConfig = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/config`, { headers: localHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const readRcsStatus = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/rcs/status`, {
                headers: { "x-bbd-local-auth": localAuthToken }
            });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };

        const aliasOnlyConfig = await readConfig();
        assert.equal(aliasOnlyConfig.tlsDomain, "", "the TLS alias cannot select certificate identity");
        assert.equal(aliasOnlyConfig.tls_domain, aliasDomain, "the exact compatibility value remains visible");
        assert.equal(aliasOnlyConfig.rcsEnabled, false, "the RCS alias cannot enable the sidecar");
        assert.equal(aliasOnlyConfig.rcs_enabled, true, "the historical RCS gate remains visible");
        assert.equal(aliasOnlyConfig.rcsPingMinutes, 20, "the RCS alias cannot select the live ping cadence");
        assert.equal(aliasOnlyConfig.rcs_ping_minutes, aliasPingMinutes, "the historical RCS cadence remains visible");
        const legacyProjection = toLegacyConfigResponse(aliasOnlyConfig);
        assert.equal(legacyProjection.tls_domain, aliasDomain, "the dashboard sees the stored TLS alias");
        assert.equal(legacyProjection.rcs_enabled, true, "the dashboard sees the stored RCS gate alias");
        assert.equal(
            legacyProjection.rcs_ping_minutes,
            aliasPingMinutes,
            "the dashboard sees the stored RCS cadence alias"
        );
        assert.deepEqual(
            await readRcsStatus(),
            {
                available: false,
                enabled: false,
                running: false,
                paired: false,
                connected: false,
                state: "unavailable"
            },
            "the real RCS control plane follows canonical false, not the visible true alias"
        );
        assert.equal(running.tlsStatus.restartRequired, false, "the TLS alias does not alter boot listener settings");
        assert.equal(running.tlsStatus.serving, false, "the TLS alias starts no listener");
        assert.equal(running.tlsStatus.boundPort, null);
        assert.deepEqual(certificateCalls, [], "alias-only boot performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "alias-only boot performs no custom certificate read");
        assert.deepEqual(acmeCalls, [], "alias-only boot performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "alias-only boot creates no certificate material");
        assert.equal(rcsUnavailableLogCount(), 0, "canonical false prevents even unavailable-binary admission");
        assert.equal(rcsRefreshLogCount(), 0, "persisted aliases do not synthesize a live RCS refresh");
        assert.equal(rcsSpawnLogCount(), 0, "alias-only boot cannot spawn a sidecar");
        assert.equal(rcsDevFallbackLogCount(), 0, "alias-only boot cannot enter the Go fallback");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My boot performs no key read");

        const tlsSave = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ tls_domain: savedDomain })
        });
        assert.equal(tlsSave.status, 200, "the real local-admin route accepts the historical TLS spelling");
        const tlsSavedConfig = ((await tlsSave.json()) as { data: Record<string, unknown> }).data;
        assert.equal(tlsSavedConfig.tlsDomain, savedDomain, "the save preserves the exact TLS string canonically");
        assert.equal(Object.hasOwn(tlsSavedConfig, "tls_domain"), false, "the TLS alias retires in the same commit");
        assert.equal(tlsSavedConfig.rcs_enabled, true, "the TLS leaf save preserves the unrelated RCS alias");
        assert.equal(tlsSavedConfig.rcs_ping_minutes, aliasPingMinutes);
        assert.equal(running.tlsStatus.restartRequired, true, "only the canonical identity marks TLS restart-required");
        assert.equal(running.tlsStatus.serving, false, "the identity save cannot create a disabled TLS listener");
        assert.equal(running.tlsStatus.boundPort, null);
        assert.deepEqual(certificateCalls, [], "the TLS identity save performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "the TLS identity save performs no custom certificate read");
        assert.deepEqual(acmeCalls, [], "the TLS identity save performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the TLS identity save creates no certificate material");
        const tlsSavedRaw = readRawConfig();
        assert.equal(tlsSavedRaw.tlsDomain, savedDomain, "the canonical TLS identity is durable");
        assert.equal(Object.hasOwn(tlsSavedRaw, "tls_domain"), false, "the durable TLS alias is tombstoned");
        assert.equal(tlsSavedRaw.rcs_enabled, true, "unrelated alias durability is leaf-local");
        assert.equal(tlsSavedRaw.rcs_ping_minutes, aliasPingMinutes);
        assert.equal(rcsRefreshLogCount(), 0, "a TLS-only save performs no RCS refresh");

        const rcsEnabledSave = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ rcs_enabled: true })
        });
        assert.equal(rcsEnabledSave.status, 200, "the real local-admin route accepts the historical RCS gate");
        const rcsEnabledConfig = ((await rcsEnabledSave.json()) as { data: Record<string, unknown> }).data;
        assert.equal(rcsEnabledConfig.rcsEnabled, true, "the request boundary commits canonical RCS authority");
        assert.equal(Object.hasOwn(rcsEnabledConfig, "rcs_enabled"), false, "the RCS gate alias retires immediately");
        assert.equal(rcsEnabledConfig.rcsPingMinutes, 20, "the unsaved cadence remains canonically defaulted");
        assert.equal(rcsEnabledConfig.rcs_ping_minutes, aliasPingMinutes, "the cadence alias remains leaf-local");
        await waitFor(() => rcsUnavailableLogCount() === 1, "canonical RCS enable did not reach sidecar admission");
        assert.equal(rcsRefreshLogCount(), 1, "the canonical gate invokes exactly one live sidecar refresh");
        assert.deepEqual(
            await readRcsStatus(),
            {
                available: false,
                enabled: true,
                running: false,
                paired: false,
                connected: false,
                state: "unavailable"
            },
            "the real RCS control plane immediately follows canonical true"
        );
        assert.equal(rcsSpawnLogCount(), 0, "the nonexistent bundled path cannot spawn a process");
        assert.equal(rcsDevFallbackLogCount(), 0, "the nonexistent repo path cannot launch `go run`");
        const rcsEnabledRaw = readRawConfig();
        assert.equal(rcsEnabledRaw.rcsEnabled, true);
        assert.equal(Object.hasOwn(rcsEnabledRaw, "rcs_enabled"), false, "the durable gate alias is tombstoned");
        assert.equal(rcsEnabledRaw.rcsPingMinutes, 20);
        assert.equal(rcsEnabledRaw.rcs_ping_minutes, aliasPingMinutes);

        const configBeforeRangeRejection = await readConfig();
        const statusBeforeRangeRejection = await readRcsStatus();
        const configRowBeforeRangeRejection = readRawConfigRow();
        const secretsRowBeforeRangeRejection = readRawDatabaseRow("secrets");
        const dataKeyBeforeRangeRejection = await secrets.get("__bbd_secrets_data_key__");
        const secretMutationsBeforeRangeRejection = [...secretStoreMutations];
        const unavailableBeforeRangeRejection = rcsUnavailableLogCount();
        const refreshBeforeRangeRejection = rcsRefreshLogCount();
        const spawnBeforeRangeRejection = rcsSpawnLogCount();
        const rejectedRangeSave = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                rcs_ping_minutes: 240,
                password: rejectedPasswordCanary
            })
        });
        assert.equal(rejectedRangeSave.status, 400, "the local-admin route rejects the unsupported cadence");
        const rejectedRangeBody = await rejectedRangeSave.text();
        assert.match(rejectedRangeBody, /configuration patch validation failed/);
        assert.equal(rejectedRangeBody.includes(rejectedPasswordCanary), false, "the mixed password is not reflected");
        assert.deepEqual(await readConfig(), configBeforeRangeRejection, "the live config remains exact");
        assert.deepEqual(await readRcsStatus(), statusBeforeRangeRejection, "RCS status remains exact");
        assert.equal(readRawConfigRow(), configRowBeforeRangeRejection, "the config row remains byte-exact");
        assert.equal(
            readRawDatabaseRow("secrets"),
            secretsRowBeforeRangeRejection,
            "the encrypted password row remains byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            dataKeyBeforeRangeRejection,
            "the Vault data key remains exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            secretMutationsBeforeRangeRejection,
            "the rejected mixed write performs no SecretStore mutation"
        );
        assert.equal(rcsUnavailableLogCount(), unavailableBeforeRangeRejection, "rejection performs no admission");
        assert.equal(rcsRefreshLogCount(), refreshBeforeRangeRejection, "rejection emits no observable RCS refresh");
        assert.equal(rcsSpawnLogCount(), spawnBeforeRangeRejection, "rejection spawns no sidecar");
        assert.equal(
            readRawConfigRow().includes(rejectedPasswordCanary),
            false,
            "plaintext never reaches config storage"
        );
        assert.equal(
            (readRawDatabaseRow("secrets") ?? "").includes(rejectedPasswordCanary),
            false,
            "plaintext never reaches encrypted storage"
        );

        const rcsPingSave = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ rcs_ping_minutes: aliasPingMinutes })
        });
        assert.equal(rcsPingSave.status, 200, "the real local-admin route accepts the historical RCS cadence");
        const rcsPingConfig = ((await rcsPingSave.json()) as { data: Record<string, unknown> }).data;
        assert.equal(rcsPingConfig.rcsPingMinutes, aliasPingMinutes, "the cadence becomes canonical without coercion");
        assert.equal(Object.hasOwn(rcsPingConfig, "rcs_ping_minutes"), false, "the cadence alias retires immediately");
        await waitFor(() => rcsUnavailableLogCount() === 2, "canonical cadence did not reach sidecar refresh");
        assert.equal(rcsRefreshLogCount(), 2, "the canonical cadence invokes the existing restart hook exactly once");
        assert.equal(rcsSpawnLogCount(), 0, "the cadence refresh still cannot spawn a process");
        assert.equal(rcsDevFallbackLogCount(), 0, "the cadence refresh still cannot enter the Go fallback");
        const durableConfig = readRawConfig();
        assert.equal(durableConfig.tlsDomain, savedDomain);
        assert.equal(durableConfig.rcsEnabled, true);
        assert.equal(durableConfig.rcsPingMinutes, aliasPingMinutes);
        assert.equal(Object.hasOwn(durableConfig, "tls_domain"), false, "the durable TLS alias remains retired");
        assert.equal(Object.hasOwn(durableConfig, "rcs_enabled"), false, "the durable RCS gate alias remains retired");
        assert.equal(
            Object.hasOwn(durableConfig, "rcs_ping_minutes"),
            false,
            "the durable RCS cadence alias remains retired"
        );
        const durableRowBeforeRestart = readRawConfigRow();

        await running.stop();
        running = undefined;
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            zrokBinPath: path.join(dir, "missing-zrok"),
            secretStore: secrets,
            logger: capture.logger
        });
        base = `http://127.0.0.1:${running.port}`;

        const restartedConfig = await readConfig();
        assert.equal(restartedConfig.tlsDomain, savedDomain, "restart preserves the exact canonical TLS identity");
        assert.equal(restartedConfig.rcsEnabled, true, "restart reloads canonical RCS authority");
        assert.equal(restartedConfig.rcsPingMinutes, aliasPingMinutes, "restart reloads the canonical cadence");
        assert.equal(Object.hasOwn(restartedConfig, "tls_domain"), false, "restart cannot resurrect the TLS alias");
        assert.equal(
            Object.hasOwn(restartedConfig, "rcs_enabled"),
            false,
            "restart cannot resurrect the RCS gate alias"
        );
        assert.equal(
            Object.hasOwn(restartedConfig, "rcs_ping_minutes"),
            false,
            "restart cannot resurrect the RCS cadence alias"
        );
        assert.equal(
            readRawConfigRow(),
            durableRowBeforeRestart,
            "restart leaves the canonical durable row byte-exact"
        );
        assert.deepEqual(
            await readRcsStatus(),
            {
                available: false,
                enabled: true,
                running: false,
                paired: false,
                connected: false,
                state: "unavailable"
            },
            "restart keeps canonical RCS enabled behind the isolated unavailable boundary"
        );
        assert.equal(rcsUnavailableLogCount(), 3, "restart admits canonical RCS exactly once");
        assert.equal(rcsRefreshLogCount(), 2, "restart performs no synthetic config refresh");
        assert.equal(rcsSpawnLogCount(), 0, "restart cannot spawn the nonexistent RCS binary");
        assert.equal(rcsDevFallbackLogCount(), 0, "restart cannot enter the nonexistent Go fallback");
        assert.equal(running.tlsStatus.restartRequired, false, "restart adopts the canonical TLS identity at boot");
        assert.equal(running.tlsStatus.serving, false, "canonical TLS remains disabled after restart");
        assert.equal(running.tlsStatus.boundPort, null);
        assert.deepEqual(certificateCalls, [], "the whole scenario performs no certificate work");
        assert.deepEqual(customCertificateLoads, [], "the whole scenario performs no custom certificate read");
        assert.deepEqual(acmeCalls, [], "the whole scenario performs no ACME work");
        assert.deepEqual(certificateFiles(), [], "the whole scenario creates no certificate material");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My remains idle across restart");
        assert.equal(fs.existsSync(missingRcsBin), false, "no RCS executable was created");
        assert.equal(fs.existsSync(missingRcsRepo), false, "no development fallback directory was created");
    } finally {
        if (running) await running.stop();
        restoreEnvironment("BBD_RCS_BIN", previousRcsEnvironment.bin);
        restoreEnvironment("BBD_RCS_REPO_DIR", previousRcsEnvironment.repo);
        restoreEnvironment("BBD_RCS_PORT", previousRcsEnvironment.port);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(hostHome, { recursive: true, force: true });
    }
});

test("auto-start aliases stay subordinate to the live method through an isolated backend reconciler", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-auto-start-alias-"));
    const password = "auto-start-runtime-pass";
    const localAuthToken = "auto-start-runtime-local-token";
    const malformedCanary = "BACKEND_AUTO_START_MALFORMED_CANARY";
    const applied: Array<string | undefined> = [];
    let defaultServiceCalls = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    t.mock.method(AutoStartService.prototype, "apply", async () => {
        defaultServiceCalls += 1;
    });

    try {
        await seedStoredConfig(dir, { auto_start: true, auto_start_method: "launch-agent" });
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password,
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: silent,
            autoStartReconciler: {
                apply: async method => {
                    applied.push(method);
                },
                status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
            }
        });
        await waitFor(() => applied.length === 1, "the injected auto-start boot reconciliation did not run");
        assert.deepEqual(applied, ["unset"], "alias-only true cannot enable a host login item at boot");
        assert.equal(defaultServiceCalls, 0, "the real LaunchAgent service is not reached");

        const base = `http://127.0.0.1:${running.port}`;
        const localHeaders = {
            "content-type": "application/json",
            "x-bbd-local-auth": localAuthToken
        };
        const before = await fetch(`${base}/api/v1/config`, { headers: localHeaders });
        assert.equal(before.status, 200);
        const beforeConfig = ((await before.json()) as { data: Record<string, unknown> }).data;
        assert.equal(beforeConfig.autoStart, false, "alias-only boot retains the canonical default");
        assert.equal(beforeConfig.autoStartMethod, "unset", "the method remains the host authority");
        assert.equal(beforeConfig.auto_start, true, "the exact healthy historical alias remains visible");
        assert.equal(
            beforeConfig.auto_start_method,
            "launch-agent",
            "the retired crash-persistent value remains exact but projection-only"
        );

        const rejected = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ auto_start: malformedCanary })
        });
        assert.equal(rejected.status, 400, "a malformed effective alias is rejected");
        assert.equal((await rejected.text()).includes(malformedCanary), false, "the invalid value is not reflected");
        assert.deepEqual(applied, ["unset"], "a rejected write admits no host reconciliation");

        const savedToggle = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ auto_start: true })
        });
        assert.equal(savedToggle.status, 200, "the legacy snake-case save succeeds");
        const toggleConfig = ((await savedToggle.json()) as { data: Record<string, unknown> }).data;
        assert.equal(toggleConfig.autoStart, true, "the save commits the canonical legacy toggle");
        assert.equal(toggleConfig.autoStartMethod, "unset", "the save does not promote an existing method");
        assert.equal(Object.hasOwn(toggleConfig, "auto_start"), false, "the save retires the alias");
        assert.equal(toggleConfig.auto_start_method, "launch-agent", "the independent method alias remains exact");
        await waitFor(() => applied.length === 2, "the live legacy-toggle reconciliation did not settle");
        assert.deepEqual(applied, ["unset", "unset"], "the live callback still applies the current method");

        const savedMethod = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ auto_start_method: "launch-agent" })
        });
        assert.equal(savedMethod.status, 200, "the current method save succeeds");
        const methodConfig = ((await savedMethod.json()) as { data: Record<string, unknown> }).data;
        assert.equal(methodConfig.autoStart, true, "the legacy canonical toggle is preserved");
        assert.equal(methodConfig.autoStartMethod, "login-item", "the removed method folds into current authority");
        assert.equal(Object.hasOwn(methodConfig, "auto_start_method"), false, "the method alias is retired");
        await waitFor(() => applied.length === 3, "the live method reconciliation did not settle");
        assert.deepEqual(applied, ["unset", "unset", "login-item"]);
        assert.equal(defaultServiceCalls, 0, "every host decision stayed behind the injected reconciler");

        const failSafeMethod = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ auto_start_method: { marker: malformedCanary } })
        });
        assert.equal(failSafeMethod.status, 200, "generic unknown methods retain canonical fail-safe coercion");
        const failSafeConfig = ((await failSafeMethod.json()) as { data: Record<string, unknown> }).data;
        assert.equal(failSafeConfig.autoStartMethod, "unset", "an unknown effective method disables auto-start");
        assert.equal(Object.hasOwn(failSafeConfig, "auto_start_method"), false);
        assert.equal(
            JSON.stringify(failSafeConfig).includes(malformedCanary),
            false,
            "the unknown value is not reflected"
        );
        await waitFor(() => applied.length === 4, "the fail-safe method reconciliation did not settle");
        assert.deepEqual(applied, ["unset", "unset", "login-item", "unset"]);

        const legacyNone = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ auto_start_method: "none" })
        });
        assert.equal(legacyNone.status, 200, "the retired migration sentinel remains accepted");
        const legacyNoneConfig = ((await legacyNone.json()) as { data: Record<string, unknown> }).data;
        assert.equal(legacyNoneConfig.autoStartMethod, "unset", "none retains its canonical disabled coercion");
        assert.equal(Object.hasOwn(legacyNoneConfig, "auto_start_method"), false);
        assert.deepEqual(applied, ["unset", "unset", "login-item", "unset"], "a no-op save adds no host effect");
        assert.equal(defaultServiceCalls, 0, "every compatibility decision stays behind the injected reconciler");

        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row);
            const rawConfig = JSON.parse(row.value) as Record<string, unknown>;
            assert.equal(rawConfig.autoStart, true, "the raw row contains the canonical toggle");
            assert.equal(rawConfig.autoStartMethod, "unset", "the raw row contains the final fail-safe method");
            assert.equal(Object.hasOwn(rawConfig, "auto_start"), false, "the raw row retires the alias");
            assert.equal(Object.hasOwn(rawConfig, "auto_start_method"), false, "the raw row retires the method alias");
        } finally {
            rawDatabase.close();
        }
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }

    assert.equal(defaultServiceCalls, 0, "shutdown also avoids the real LaunchAgent service");
});

test("Messages and FaceTime Private API alias migrations preserve runtime authority without host effects", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-private-api-alias-"));
    // macOS caps Unix-domain socket paths at roughly 104 bytes. Keep this fake home short while
    // still isolating both Private API transports from the user's real app containers.
    const hostHome = fs.mkdtempSync(path.join("/tmp", "bbd-ft-home-"));
    const messagesContainer = path.join(hostHome, "Library", "Containers", "com.apple.MobileSMS", "Data");
    const faceTimeContainer = path.join(hostHome, "Library", "Containers", "com.apple.FaceTime", "Data");
    fs.mkdirSync(messagesContainer, { recursive: true });
    fs.mkdirSync(faceTimeContainer, { recursive: true });
    const privateApiArtifacts = [
        path.join(messagesContainer, "bb-pa.sock"),
        path.join(messagesContainer, "Library", "Application Support", "bluebubbles-helper", "handshake.json"),
        path.join(faceTimeContainer, "bb-pa-ft.sock"),
        path.join(faceTimeContainer, "Library", "Application Support", "bluebubbles-helper", "handshake-ft.json"),
        path.join(dir, "private-api-ownership", "messages.json"),
        path.join(dir, "private-api-ownership", "facetime.json")
    ];
    const assertNoPrivateApiArtifacts = (context: string): void => {
        for (const artifactPath of privateApiArtifacts) {
            assert.equal(fs.existsSync(artifactPath), false, `${context}: ${artifactPath}`);
        }
    };
    const password = "private-api-runtime-pass";
    const localAuthToken = "private-api-runtime-local-token";
    const messagesMalformedCanary = "BACKEND_PRIVATE_API_MALFORMED_CANARY";
    const malformedCanary = "BACKEND_FT_PRIVATE_API_MALFORMED_CANARY";
    const secrets = new InMemorySecretStore();
    const secretStoreMutations: string[] = [];
    let findMyLocalStorageReads = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    const realSecretSet = secrets.set.bind(secrets);
    const realSecretDelete = secrets.delete.bind(secrets);
    t.mock.method(secrets, "set", async (...args: Parameters<InMemorySecretStore["set"]>) => {
        secretStoreMutations.push(`set:${args[0]}`);
        await realSecretSet(...args);
    });
    t.mock.method(secrets, "delete", async (...args: Parameters<InMemorySecretStore["delete"]>) => {
        secretStoreMutations.push(`delete:${args[0]}`);
        await realSecretDelete(...args);
    });
    t.mock.method(FindMyKeyManager, "loadLocalStorageKey", () => {
        findMyLocalStorageReads += 1;
        return null;
    });

    const readRawDatabaseRow = (key: "config" | "secrets"): string | undefined => {
        const rawDatabase = new Database(path.join(dir, "config.db"), { readonly: true });
        try {
            const row = rawDatabase.prepare("SELECT value FROM config WHERE key = ?").get(key) as
                { value: string } | undefined;
            return row?.value;
        } finally {
            rawDatabase.close();
        }
    };
    const readRawConfig = (): Record<string, unknown> => {
        const value = readRawDatabaseRow("config");
        assert.ok(value !== undefined, "the durable config row exists");
        return JSON.parse(value) as Record<string, unknown>;
    };

    try {
        await seedStoredConfig(dir, { enable_private_api: true, enable_ft_private_api: true });
        const seedDatabase = new Database(path.join(dir, "config.db"));
        try {
            const row = seedDatabase.prepare("SELECT value FROM config WHERE key = ?").get("config") as
                { value: string } | undefined;
            assert.ok(row, "the seed config row exists");
            const aliasOnly = JSON.parse(row.value) as Record<string, unknown>;
            delete aliasOnly.enablePrivateApi;
            delete aliasOnly.enableFtPrivateApi;
            assert.equal(aliasOnly.enable_private_api, true);
            assert.equal(aliasOnly.enable_ft_private_api, true);
            seedDatabase.prepare("UPDATE config SET value = ? WHERE key = ?").run(JSON.stringify(aliasOnly), "config");
        } finally {
            seedDatabase.close();
        }
        const aliasOnlyRaw = readRawConfig();
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "enablePrivateApi"),
            false,
            "the persisted Messages fixture is genuinely alias-only before production boot"
        );
        assert.equal(
            Object.hasOwn(aliasOnlyRaw, "enableFtPrivateApi"),
            false,
            "the persisted FaceTime fixture is genuinely alias-only before production boot"
        );
        assert.equal(aliasOnlyRaw.enable_private_api, true);
        assert.equal(aliasOnlyRaw.enable_ft_private_api, true);
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            secretStore: secrets,
            logger: silent
        });

        const base = `http://127.0.0.1:${running.port}`;
        const passwordHeaders = { authorization: `Bearer ${password}` };
        const localHeaders = {
            "content-type": "application/json",
            "x-bbd-local-auth": localAuthToken
        };
        const readConfig = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/config`, { headers: localHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const readPrivateApiStatus = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/private-api/status`, { headers: passwordHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };
        const readServerInfo = async (): Promise<Record<string, unknown>> => {
            const response = await fetch(`${base}/api/v1/server/info`, { headers: passwordHeaders });
            assert.equal(response.status, 200);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };

        const beforeConfig = await readConfig();
        assert.equal(beforeConfig.enablePrivateApi, false, "alias-only boot keeps Messages runtime disabled");
        assert.equal(beforeConfig.enable_private_api, true, "the healthy Messages alias remains visible");
        assert.equal(
            toLegacyConfigResponse(beforeConfig).enable_private_api,
            true,
            "legacy projection retains the historical Messages value"
        );
        assert.equal(beforeConfig.enableFtPrivateApi, false, "alias-only boot keeps canonical runtime disabled");
        assert.equal(beforeConfig.enable_ft_private_api, true, "the healthy stored alias remains visible");
        assert.equal(
            toLegacyConfigResponse(beforeConfig).enable_ft_private_api,
            true,
            "legacy projection retains the historical enabled value"
        );
        const beforeStatus = await readPrivateApiStatus();
        assert.equal(beforeStatus.enabled, false, "Messages status follows canonical authority instead of its alias");
        assert.equal(
            beforeStatus.ft_enabled,
            false,
            "FaceTime status follows canonical authority instead of its alias"
        );
        assert.equal(beforeStatus.available, false, "the retired Messages helper remains unavailable");
        assert.equal(beforeStatus.ft_available, false, "the retired FaceTime helper remains unavailable");
        assert.equal((await readServerInfo()).private_api, false, "server info ignores the Messages alias-only value");
        assertNoPrivateApiArtifacts("alias-only boot keeps retired helper artifacts absent");
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My performs no background key read");

        const messagesRowBeforeEnable = readRawDatabaseRow("config");
        const messagesEnabledResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ enable_private_api: true })
        });
        assert.equal(messagesEnabledResponse.status, 400, "the retired Messages gate is disable-only");
        const messagesEnabledConfig = await readConfig();
        assert.equal(messagesEnabledConfig.enablePrivateApi, false, "the rejected save cannot enable Messages");
        assert.equal(
            messagesEnabledConfig.enable_private_api,
            true,
            "rejection preserves the legacy alias for explicit disable"
        );
        const messagesEnabledStatus = await readPrivateApiStatus();
        assert.equal(messagesEnabledStatus.enabled, false, "runtime status stays disabled after the rejected enable");
        assert.equal(messagesEnabledStatus.available, false, "the retired helper stays unavailable");
        assert.equal((await readServerInfo()).private_api, false, "server info stays disabled after rejection");
        await nextTurn();
        assertNoPrivateApiArtifacts("a rejected Messages enable cannot reactivate helper artifacts");
        assert.equal(
            readRawDatabaseRow("config"),
            messagesRowBeforeEnable,
            "the rejected Messages enable leaves the durable row byte-exact"
        );

        const messagesDisabledResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ enable_private_api: false })
        });
        assert.equal(messagesDisabledResponse.status, 200, "the generic Messages disable succeeds");
        const messagesDisabledConfig = ((await messagesDisabledResponse.json()) as { data: Record<string, unknown> })
            .data;
        assert.equal(messagesDisabledConfig.enablePrivateApi, false, "Messages disable commits canonical false");
        assert.equal(Object.hasOwn(messagesDisabledConfig, "enable_private_api"), false);
        const messagesDisabledStatus = await readPrivateApiStatus();
        assert.equal(messagesDisabledStatus.enabled, false, "Messages status observes canonical disablement");
        assert.equal(
            (await readServerInfo()).private_api,
            false,
            "server info observes canonical Messages disablement"
        );
        await nextTurn();
        assertNoPrivateApiArtifacts("canonical Messages disable keeps retired helper artifacts absent");

        const messagesConfigRowBeforeRejection = readRawDatabaseRow("config");
        const messagesEncryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const messagesDataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const messagesSecretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const messagesRejectedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                enable_private_api: messagesMalformedCanary,
                password: "rejected-private-api-password"
            })
        });
        assert.equal(messagesRejectedResponse.status, 400, "a malformed effective Messages value is rejected");
        assert.equal(
            (await messagesRejectedResponse.text()).includes(messagesMalformedCanary),
            false,
            "the invalid Messages value is not reflected"
        );
        assert.equal((await readPrivateApiStatus()).enabled, false, "Messages rejection leaves runtime state disabled");
        assert.equal((await readServerInfo()).private_api, false, "Messages rejection leaves server info disabled");
        assertNoPrivateApiArtifacts("rejected Messages config cannot publish retired helper artifacts");
        assert.equal(
            readRawDatabaseRow("config"),
            messagesConfigRowBeforeRejection,
            "the rejected Messages mixed patch leaves the durable config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            messagesEncryptedSecretsBeforeRejection,
            "the rejected Messages mixed patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            messagesDataKeyBeforeRejection,
            "the rejected Messages mixed patch leaves the vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            messagesSecretStoreMutationsBeforeRejection,
            "the rejected Messages mixed patch performs no SecretStore set or delete"
        );

        const faceTimeRowBeforeEnable = readRawDatabaseRow("config");
        const enabledResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ enable_ft_private_api: true })
        });
        assert.equal(enabledResponse.status, 400, "the retired FaceTime gate is disable-only");
        const enabledConfig = await readConfig();
        assert.equal(enabledConfig.enableFtPrivateApi, false, "the rejected save cannot enable FaceTime");
        assert.equal(
            enabledConfig.enable_ft_private_api,
            true,
            "rejection preserves the legacy alias for explicit disable"
        );
        const faceTimeEnabledStatus = await readPrivateApiStatus();
        assert.equal(
            faceTimeEnabledStatus.ft_enabled,
            false,
            "runtime status stays disabled after the rejected enable"
        );
        assert.equal(faceTimeEnabledStatus.ft_available, false, "the retired helper stays unavailable");
        assert.equal((await readServerInfo()).private_api, false, "FaceTime rejection does not advertise Messages");
        await nextTurn();
        assertNoPrivateApiArtifacts("a rejected FaceTime enable cannot reactivate helper artifacts");
        assert.equal(
            readRawDatabaseRow("config"),
            faceTimeRowBeforeEnable,
            "the rejected FaceTime enable leaves the durable row byte-exact"
        );

        const disabledResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ enable_ft_private_api: false })
        });
        assert.equal(disabledResponse.status, 200, "the generic disable succeeds");
        const disabledConfig = ((await disabledResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(disabledConfig.enableFtPrivateApi, false, "disable commits canonical false");
        assert.equal(Object.hasOwn(disabledConfig, "enable_ft_private_api"), false);
        await nextTurn();
        assertNoPrivateApiArtifacts("canonical FaceTime disable keeps retired helper artifacts absent");

        const configRowBeforeRejection = readRawDatabaseRow("config");
        const encryptedSecretsBeforeRejection = readRawDatabaseRow("secrets");
        const dataKeyBeforeRejection = await secrets.get("__bbd_secrets_data_key__");
        const secretStoreMutationsBeforeRejection = [...secretStoreMutations];
        const rejectedResponse = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                enable_ft_private_api: malformedCanary,
                password: "rejected-ft-private-api-password"
            })
        });
        assert.equal(rejectedResponse.status, 400, "a malformed effective value is rejected");
        assert.equal(
            (await rejectedResponse.text()).includes(malformedCanary),
            false,
            "the invalid value is not reflected"
        );
        assert.equal((await readPrivateApiStatus()).ft_enabled, false, "rejection leaves runtime state disabled");
        assertNoPrivateApiArtifacts("rejected FaceTime config cannot publish retired helper artifacts");
        assert.equal(
            readRawDatabaseRow("config"),
            configRowBeforeRejection,
            "the rejected mixed patch leaves the durable config row byte-exact"
        );
        assert.equal(
            readRawDatabaseRow("secrets"),
            encryptedSecretsBeforeRejection,
            "the rejected mixed patch leaves the encrypted password row byte-exact"
        );
        assert.equal(
            await secrets.get("__bbd_secrets_data_key__"),
            dataKeyBeforeRejection,
            "the rejected mixed patch leaves the vault data key exact"
        );
        assert.deepEqual(
            secretStoreMutations,
            secretStoreMutationsBeforeRejection,
            "the rejected mixed patch performs no SecretStore set or delete"
        );

        const finalRaw = readRawConfig();
        assert.equal(finalRaw.enablePrivateApi, false, "the raw row contains the final canonical Messages disable");
        assert.equal(Object.hasOwn(finalRaw, "enable_private_api"), false, "the Messages alias stays durably absent");
        assert.equal(finalRaw.enableFtPrivateApi, false, "the raw row contains the final canonical disable");
        assert.equal(Object.hasOwn(finalRaw, "enable_ft_private_api"), false, "the alias stays durably absent");

        await running.stop();
        running = undefined;
        assertNoPrivateApiArtifacts("shutdown has no retired helper artifacts to clean up");
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            privateApiHomeDir: hostHome,
            port: 0,
            password,
            localAuthToken,
            secretStore: secrets,
            logger: silent
        });
        const restartedBase = `http://127.0.0.1:${running.port}`;
        const restartedConfigResponse = await fetch(`${restartedBase}/api/v1/config`, { headers: localHeaders });
        assert.equal(restartedConfigResponse.status, 200);
        const restartedConfig = ((await restartedConfigResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(restartedConfig.enablePrivateApi, false, "restart reloads the canonical Messages disable");
        assert.equal(
            Object.hasOwn(restartedConfig, "enable_private_api"),
            false,
            "restart cannot resurrect the Messages alias"
        );
        assert.equal(restartedConfig.enableFtPrivateApi, false, "restart reloads the canonical disable");
        assert.equal(
            Object.hasOwn(restartedConfig, "enable_ft_private_api"),
            false,
            "restart cannot resurrect the alias"
        );
        const restartedStatusResponse = await fetch(`${restartedBase}/api/v1/private-api/status`, {
            headers: passwordHeaders
        });
        assert.equal(restartedStatusResponse.status, 200);
        const restartedStatus = ((await restartedStatusResponse.json()) as { data: Record<string, unknown> }).data;
        assert.equal(restartedStatus.enabled, false, "restart Messages status remains canonical");
        assert.equal(restartedStatus.ft_enabled, false, "restart FaceTime status remains canonical");
        const restartedInfoResponse = await fetch(`${restartedBase}/api/v1/server/info`, { headers: passwordHeaders });
        assert.equal(restartedInfoResponse.status, 200);
        assert.equal(
            ((await restartedInfoResponse.json()) as { data: Record<string, unknown> }).data.private_api,
            false,
            "restart server info remains canonical"
        );
        assert.equal(findMyLocalStorageReads, 0, "disabled Find My remains idle across restart");
        await nextTurn();
        assertNoPrivateApiArtifacts("restart with canonical false keeps retired helper artifacts absent");
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(hostHome, { recursive: true, force: true });
    }
});

test("typed Firebase setup shares its callback lifecycle and preserves an overlapping Web Push save", async t => {
    const port = await availableLoopbackPort();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-firebase-config-fifo-"));
    const localAuthToken = "firebase-fifo-local-token";
    const loopbackFetch = globalThis.fetch;
    const projectId = "gator-existing-fifo";
    const serviceAccount = {
        project_id: projectId,
        client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
        private_key: "FIREBASE_FIFO_PRIVATE_KEY"
    };
    let keyGenerated = false;
    const firebaseSetupFetch: NonNullable<BackendOptions["firebaseSetupFetch"]> = async url => {
        let body: unknown = {};
        if (url.includes("oauth2.googleapis.com/token")) {
            body = { access_token: "firebase-fifo-access-token" };
        } else if (url.includes("cloudresourcemanager.googleapis.com/v1/projects?filter")) {
            body = { projects: [{ projectId, name: "Gator", lifecycleState: "ACTIVE" }] };
        } else if (url.endsWith(":enable")) {
            body = { name: "operations/firebase-fifo-service" };
        } else if (url.includes("serviceusage.googleapis.com/v1/operations/")) {
            body = { done: true };
        } else if (url.endsWith(":addFirebase")) {
            body = { name: "operations/firebase-fifo-project" };
        } else if (url.includes("firebase.googleapis.com/v1beta1/operations/")) {
            body = { done: true };
        } else if (url.includes("/serviceAccounts") && !url.includes("/keys")) {
            body = { accounts: [{ displayName: "firebase-adminsdk-fifo", uniqueId: "FIFO_ACCOUNT" }] };
        } else if (url.includes("/keys")) {
            keyGenerated = true;
            body = { privateKeyData: Buffer.from(JSON.stringify(serviceAccount)).toString("base64") };
        }
        return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" }
        });
    };

    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    let releaseFirstWrite: (() => void) | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port,
            password: "firebase-fifo-password",
            localAuthToken,
            firebaseSetupFetch,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        const base = `http://127.0.0.1:${running.port}`;
        const headers = {
            "x-bbd-local-auth": localAuthToken,
            "content-type": "application/json"
        };
        const passwordHeaders = { authorization: "Bearer firebase-fifo-password" };
        const responseData = async (response: Response, label: string): Promise<Record<string, unknown>> => {
            assert.equal(response.status, 200, `${label} succeeds`);
            return ((await response.json()) as { data: Record<string, unknown> }).data;
        };

        const initialStatus = await responseData(
            await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/setup/status`, {
                headers: passwordHeaders
            }),
            "password-authenticated Firebase setup status"
        );
        assert.deepEqual(initialStatus, { status: "idle" });

        const passwordWrite = await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/oauth-client`, {
            method: "PUT",
            headers: { ...passwordHeaders, "content-type": "application/json" },
            body: JSON.stringify({ clientId: "password-cannot-write" })
        });
        assert.equal(passwordWrite.status, 403, "Firebase setup writes require local-admin trust");

        const boundaryClientId = "A".repeat(1_024);
        const savedOAuthClient = await responseData(
            await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/oauth-client`, {
                method: "PUT",
                headers,
                body: JSON.stringify({ clientId: boundaryClientId })
            }),
            "typed OAuth client save"
        );
        assert.deepEqual(savedOAuthClient, { success: true, configured: true });
        const started = await responseData(
            await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/setup`, {
                method: "POST",
                headers,
                body: "{}"
            }),
            "typed Firebase setup start"
        );
        assert.equal(started.success, true);
        assert.ok(
            new TextEncoder().encode(String(started.url)).byteLength <= 2_048,
            "the maximum accepted client ID produces a host-openable consent URL"
        );
        const consentUrl = new URL(String(started.url));
        assert.equal(
            consentUrl.searchParams.get("redirect_uri"),
            `${base}/oauth/callback`,
            "the consent URL returns to the live loopback listener"
        );
        const state = consentUrl.searchParams.get("state");
        assert.ok(state);

        const originalSetConfig = DrizzleConfigStore.prototype.setConfig;
        let writes = 0;
        let enterFirstWrite!: () => void;
        const firstWriteEntered = new Promise<void>(resolve => {
            enterFirstWrite = resolve;
        });
        const firstWriteGate = new Promise<void>(resolve => {
            releaseFirstWrite = resolve;
        });
        t.mock.method(
            DrizzleConfigStore.prototype,
            "setConfig",
            async function (this: DrizzleConfigStore, patch: Parameters<DrizzleConfigStore["setConfig"]>[0]) {
                writes += 1;
                if (writes === 1) {
                    enterFirstWrite();
                    await firstWriteGate;
                }
                return originalSetConfig.call(this, patch);
            }
        );

        const subjectSave = loopbackFetch(`${base}/api/v1/admin/notifications/webpush/subject`, {
            method: "PUT",
            headers,
            body: JSON.stringify({ subject: "mailto:firebase-fifo@example.test" })
        });
        await firstWriteEntered;

        const callback = await loopbackFetch(
            `${base}/oauth/callback?${new URLSearchParams({ code: "firebase-fifo-code", state })}`
        );
        assert.equal(callback.status, 200);

        const provisioningDeadline = Date.now() + 3_000;
        let setupStatus: Record<string, unknown> = {};
        while (Date.now() < provisioningDeadline) {
            setupStatus = await responseData(
                await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/setup/status`, {
                    headers: passwordHeaders
                }),
                "typed Firebase setup status"
            );
            if (keyGenerated && setupStatus.step === "Key generated.") break;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(keyGenerated, true, "automatic provisioning reached its credential save");
        assert.equal(setupStatus.step, "Key generated.", "the credential save is waiting behind the first write");

        releaseFirstWrite?.();
        releaseFirstWrite = undefined;
        const subjectResponse = await subjectSave;
        assert.equal(subjectResponse.status, 200);

        const completedDeadline = Date.now() + 3_000;
        while (Date.now() < completedDeadline) {
            setupStatus = await responseData(
                await loopbackFetch(`${base}/api/v1/admin/notifications/fcm/setup/status`, {
                    headers: passwordHeaders
                }),
                "typed Firebase setup status"
            );
            if (setupStatus.status === "completed") break;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.deepEqual(setupStatus, { status: "completed", projectId });
        assert.equal(writes, 1, "the Firebase secret commit uses the atomic config-and-secrets path");

        const fcmStatus = await responseData(
            await loopbackFetch(`${base}/api/v1/notifications/fcm/status`, { headers: passwordHeaders }),
            "FCM status"
        );
        assert.deepEqual(fcmStatus, {
            configured: true,
            projectId,
            clientEmail: serviceAccount.client_email,
            oauthClientConfigured: true
        });
        const webPushStatus = await responseData(
            await loopbackFetch(`${base}/api/v1/notifications/webpush/status`, { headers: passwordHeaders }),
            "Web Push status"
        );
        assert.equal(webPushStatus.subject, "mailto:firebase-fifo@example.test");
    } finally {
        releaseFirstWrite?.();
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("typed FCM credentials and per-device encryption activate live without a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-fcm-live-activation-"));
    const authPassword = "fcm-live-auth-pass";
    const storedPassword = "fcm-live-stored-password";
    const devicePushEncryptionKey = Buffer.alloc(32, 0x42).toString("base64url");
    const localAuthToken = "fcm-live-activation-local-token";
    const projectId = "fcm-live-activation-project";
    const clientEmail = "firebase-adminsdk@fcm-live-activation-project.iam.gserviceaccount.com";
    const privateKey = "FCM_LIVE_ACTIVATION_PRIVATE_KEY";
    const outboundUrls: string[] = [];
    const outboundBodies: Array<{ message: { data: Record<string, string> } }> = [];
    const secrets = new InMemorySecretStore();
    let signatures = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        await seedStoredConfig(dir, {
            password: storedPassword,
            // The historical toggle remains independently visible but cannot substitute for a
            // device-owned V2 key. The first configured push below therefore stays metadata-only.
            encrypt_coms: true,
            notifications: {
                defaultProvider: "fcm",
                fcm: { enabled: false },
                webpush: { enabled: false }
            }
        });
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: authPassword,
            localAuthToken,
            secretStore: secrets,
            logger: silent,
            fcmFetch: async (url, init) => {
                outboundUrls.push(url);
                if (url.includes("oauth2.googleapis.com/token")) {
                    assert.match(init.body, /grant_type=urn/);
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ access_token: "fcm-live-access-token", expires_in: 3600 })
                    };
                }
                assert.equal(url, `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`);
                assert.equal(init.headers.Authorization, "Bearer fcm-live-access-token");
                outboundBodies.push(JSON.parse(init.body) as { message: { data: Record<string, string> } });
                return { ok: true, status: 200, text: async () => "{}" };
            },
            fcmSign: (_signingInput, receivedPrivateKey) => {
                signatures++;
                assert.equal(receivedPrivateKey, privateKey);
                return "FCM_LIVE_ACTIVATION_SIGNATURE";
            }
        });
        const base = `http://127.0.0.1:${running.port}`;
        const passwordHeaders = {
            authorization: `Bearer ${authPassword}`,
            "content-type": "application/json"
        };
        const localHeaders = {
            "x-bbd-local-auth": localAuthToken,
            "content-type": "application/json"
        };

        const registration = await fetch(`${base}/api/v1/devices`, {
            method: "POST",
            headers: passwordHeaders,
            body: JSON.stringify({ name: "Late FCM target", provider: "fcm", token: "late-fcm-token" })
        });
        assert.equal(registration.status, 200);

        const disabledPush = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(disabledPush.status, 200);
        assert.deepEqual(((await disabledPush.json()) as { data: unknown }).data, {
            total: 0,
            sent: 0,
            failed: 0,
            configured: false
        });
        assert.equal(signatures, 0, "disabled-at-boot FCM performs no signing");
        assert.deepEqual(outboundUrls, [], "disabled-at-boot FCM performs no network work");

        const saved = await fetch(`${base}/api/v1/admin/notifications/fcm/service-account`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ projectId, clientEmail, privateKey })
        });
        assert.equal(saved.status, 200);
        const savedText = await saved.text();
        assert.equal(savedText.includes(privateKey), false, "the credential response never echoes the private key");
        assert.deepEqual((JSON.parse(savedText) as { data: unknown }).data, {
            success: true,
            projectId,
            clientEmail
        });

        const delivered = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(delivered.status, 200);
        assert.deepEqual(((await delivered.json()) as { data: unknown }).data, {
            total: 1,
            sent: 1,
            failed: 0,
            configured: true
        });
        assert.equal(signatures, 1, "the first live send signs one OAuth JWT");
        assert.deepEqual(outboundUrls, [
            "https://oauth2.googleapis.com/token",
            `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
        ]);
        assert.deepEqual(
            outboundBodies[0]?.message.data,
            {
                type: "test-notification",
                data: "{}"
            },
            "a legacy toggle cannot replace missing device enrollment or expose plaintext"
        );

        const enabledEncryption = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ encrypt_coms: true })
        });
        assert.equal(enabledEncryption.status, 200);
        const enabledConfig = ((await enabledEncryption.json()) as { data: Record<string, unknown> }).data;
        assert.equal(enabledConfig.encryptComs, true, "the normal legacy UI write becomes canonical immediately");
        assert.equal(Object.hasOwn(enabledConfig, "encrypt_coms"), false, "the successful write retires the alias");
        assert.equal(outboundBodies.length, 1, "saving the compatibility field does not itself send a notification");

        const encryptionEnrollment = await fetch(`${base}/api/v1/devices`, {
            method: "POST",
            headers: passwordHeaders,
            body: JSON.stringify({
                name: "Late FCM target",
                provider: "fcm",
                token: "late-fcm-token",
                pushEncryption: {
                    type: FCM_ENCRYPTION_TYPE,
                    key: devicePushEncryptionKey
                }
            })
        });
        assert.equal(encryptionEnrollment.status, 200);
        const enrollmentText = await encryptionEnrollment.text();
        assert.equal(
            enrollmentText.includes(devicePushEncryptionKey),
            false,
            "the response never echoes the device key"
        );
        assert.equal(
            (JSON.parse(enrollmentText) as { data: { pushEncryptionType?: string } }).data.pushEncryptionType,
            FCM_ENCRYPTION_TYPE
        );
        assert.equal(outboundBodies.length, 1, "device enrollment does not itself send a notification");

        const encryptedPush = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(encryptedPush.status, 200);
        assert.deepEqual(((await encryptedPush.json()) as { data: unknown }).data, {
            total: 1,
            sent: 1,
            failed: 0,
            configured: true
        });
        const encryptedData = outboundBodies[1]?.message.data;
        assert.equal(encryptedData?.type, "test-notification");
        assert.equal(encryptedData?.encrypted, "true");
        assert.equal(encryptedData?.encryptionType, FCM_ENCRYPTION_TYPE);
        assert.deepEqual(
            JSON.parse(decryptFcmPayload(encryptedData?.data ?? "", devicePushEncryptionKey, "test-notification")),
            {
                title: "Gator",
                body: "Test notification from your Gator server 🐊"
            },
            "the next push uses the live enrolled device key and authenticated event type"
        );
        assert.equal(
            JSON.stringify(outboundBodies[1]).includes("Test notification from your Gator server"),
            false,
            "the FCM request contains no plaintext notification body"
        );

        const disabledEncryption = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({ encryptComs: false })
        });
        assert.equal(disabledEncryption.status, 200);
        const disabledConfig = ((await disabledEncryption.json()) as { data: Record<string, unknown> }).data;
        assert.equal(disabledConfig.encryptComs, false);
        assert.equal(Object.hasOwn(disabledConfig, "encrypt_coms"), false);
        assert.equal(outboundBodies.length, 2, "disabling the compatibility field does not itself send a notification");

        const stillEncryptedPush = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(stillEncryptedPush.status, 200);
        assert.deepEqual(((await stillEncryptedPush.json()) as { data: unknown }).data, {
            total: 1,
            sent: 1,
            failed: 0,
            configured: true
        });
        const stillEncryptedData = outboundBodies[2]?.message.data;
        assert.equal(stillEncryptedData?.type, "test-notification");
        assert.equal(stillEncryptedData?.encrypted, "true");
        assert.equal(stillEncryptedData?.encryptionType, FCM_ENCRYPTION_TYPE);
        assert.deepEqual(
            JSON.parse(decryptFcmPayload(stillEncryptedData?.data ?? "", devicePushEncryptionKey, "test-notification")),
            {
                title: "Gator",
                body: "Test notification from your Gator server 🐊"
            },
            "the compatibility toggle cannot revoke an enrolled device's V2 encryption"
        );
        assert.equal(signatures, 1, "config toggles reuse the provider and its existing OAuth token");

        const cleared = await fetch(`${base}/api/v1/admin/notifications/fcm/service-account`, {
            method: "DELETE",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(cleared.status, 200);
        const clearedText = await cleared.text();
        assert.equal(
            clearedText.includes(privateKey),
            false,
            "the clear response never echoes the removed private key"
        );
        assert.deepEqual((JSON.parse(clearedText) as { data: unknown }).data, { success: true });

        const disabledAgain = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}"
        });
        assert.equal(disabledAgain.status, 200);
        assert.deepEqual(((await disabledAgain.json()) as { data: unknown }).data, {
            total: 0,
            sent: 0,
            failed: 0,
            configured: false
        });
        assert.equal(signatures, 1, "the typed clear performs no additional signing");
        assert.deepEqual(
            outboundUrls,
            [
                "https://oauth2.googleapis.com/token",
                `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
                `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
                `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
            ],
            "device enrollment and compatibility toggles add only the two requested sends; clear adds no work"
        );
    } finally {
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("test-push responses retain counts but never expose device or provider failure details", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-test-push-boundary-"));
    const password = "test-push-pass";
    const localAuthToken = "test-push-local-token";
    const privateCanaries = [
        "PRIVATE-test-push-device-name",
        "PRIVATE-test-push-registration-token",
        "/Users/private/Library/Application Support/push-service-account.json",
        "https://push-user:push-password@example.test/send?token=PRIVATE-test-push-url-token",
        "Bearer PRIVATE-test-push-bearer",
        "session=PRIVATE-test-push-cookie"
    ] as const;
    const dispatchedPayloads: unknown[] = [];
    const dispatchedDeviceIds: string[] = [];
    let failDelivery = true;

    mock.method(
        NotificationRegistry.prototype,
        "dispatch",
        async (devices: readonly Device[], payload: NotificationPayload): Promise<DeliveryResult[]> => {
            dispatchedPayloads.push(payload);
            dispatchedDeviceIds.push(...devices.map(device => device.id));
            return devices.map(device => ({
                device,
                result: failDelivery
                    ? err(
                          Object.assign(new Error(privateCanaries.slice(2).join(" | ")), {
                              code: "EPRIVATE",
                              path: privateCanaries[2],
                              endpoint: privateCanaries[3]
                          })
                      )
                    : ok(undefined)
            }));
        }
    );

    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        await seedStoredConfig(dir, {
            notifications: {
                defaultProvider: "webpush",
                fcm: { enabled: false },
                webpush: {
                    enabled: true,
                    vapidPublicKey: "test-public-vapid-key",
                    vapidPrivateKey: "test-private-vapid-key"
                }
            }
        });
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password,
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        const base = `http://127.0.0.1:${running.port}`;
        const headers = {
            authorization: `Bearer ${password}`,
            "content-type": "application/json"
        };
        const localHeaders = {
            "x-bbd-local-auth": localAuthToken,
            "content-type": "application/json"
        };

        const registration = await fetch(`${base}/api/v1/devices`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                name: privateCanaries[0],
                provider: "fcm",
                token: privateCanaries[1]
            })
        });
        assert.equal(registration.status, 200);
        const registered = (await registration.json()) as { data: { id: string } };

        const failedResponse = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({})
        });
        assert.equal(failedResponse.status, 200);
        const failedText = await failedResponse.text();
        assert.deepEqual((JSON.parse(failedText) as { data: unknown }).data, {
            total: 1,
            sent: 0,
            failed: 1,
            configured: true
        });
        for (const canary of [...privateCanaries, registered.data.id]) {
            assert.equal(failedText.includes(canary), false, `test-push response leaked ${canary}`);
        }

        failDelivery = false;
        const successfulResponse = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({})
        });
        assert.equal(successfulResponse.status, 200);
        assert.deepEqual(((await successfulResponse.json()) as { data: unknown }).data, {
            total: 1,
            sent: 1,
            failed: 0,
            configured: true
        });

        assert.deepEqual(dispatchedDeviceIds, [registered.data.id, registered.data.id]);
        const typedPayloads = dispatchedPayloads as NotificationPayload[];
        assert.deepEqual(typedPayloads.map(({ fcmV3Identity: _identity, ...payload }) => payload), [
            {
                type: "test-notification",
                data: { title: "Gator", body: "Test notification from your Gator server 🐊" },
                priority: "high"
            },
            {
                type: "test-notification",
                data: { title: "Gator", body: "Test notification from your Gator server 🐊" },
                priority: "high"
            }
        ]);
        const identities = typedPayloads.map(payload => payload.fcmV3Identity);
        for (const identity of identities) {
            assert.ok(identity, "each physical test push has a bounded V3 event identity");
            assert.ok(Number.isSafeInteger(identity.issuedAt));
            assert.equal(identity.expiresAt - identity.issuedAt, 5 * 60_000);
            assert.match(identity.occurrenceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        }
        assert.notEqual(identities[0]?.occurrenceId, identities[1]?.occurrenceId);
    } finally {
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("test-push reports unconfigured without reading devices or dispatching", async mockContext => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-test-push-unconfigured-"));
    const password = "test-push-unconfigured-pass";
    const localAuthToken = "test-push-unconfigured-local-token";
    let listCalls = 0;
    let dispatchCalls = 0;
    mockContext.mock.method(DrizzleConfigStore.prototype, "listDevices", async () => {
        listCalls += 1;
        return [];
    });
    mockContext.mock.method(NotificationRegistry.prototype, "dispatch", async () => {
        dispatchCalls += 1;
        return [];
    });

    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password,
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        const response = await fetch(`http://127.0.0.1:${running.port}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: {
                "x-bbd-local-auth": localAuthToken,
                "content-type": "application/json"
            },
            body: JSON.stringify({})
        });

        assert.equal(response.status, 200);
        assert.deepEqual(((await response.json()) as { data: unknown }).data, {
            total: 0,
            sent: 0,
            failed: 0,
            configured: false
        });
        assert.equal(listCalls, 0);
        assert.equal(dispatchCalls, 0);
    } finally {
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("test-push never sends through a live-disabled registered provider", async mockContext => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-test-push-disabled-provider-"));
    const password = "test-push-disabled-provider-pass";
    const localAuthToken = "test-push-disabled-provider-local-token";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const serviceAccount = {
        project_id: "disabled-provider-project",
        client_email: "disabled-provider@example.test",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    };
    await seedStoredConfig(dir, {
        notifications: {
            defaultProvider: "fcm",
            fcm: { enabled: true, serviceAccount },
            webpush: {
                enabled: true,
                vapidPublicKey: "test-public-vapid-key",
                vapidPrivateKey: "test-private-vapid-key"
            }
        }
    });

    // An earlier privacy test intentionally replaces dispatch for its synthetic results. Restore
    // the captured production method here so this case exercises the live credential accessor.
    mockContext.mock.method(NotificationRegistry.prototype, "dispatch", realNotificationDispatch);
    mockContext.mock.method(NotificationRegistry.prototype, "warmUp", async () => {});
    const outboundUrls: string[] = [];
    const fcmFetch: NonNullable<BackendOptions["fcmFetch"]> = async url => {
        outboundUrls.push(url);
        if (url.includes("oauth2.googleapis.com")) {
            return new Response(JSON.stringify({ access_token: "synthetic-token", expires_in: 3600 }), {
                status: 200,
                headers: { "content-type": "application/json" }
            });
        }
        return new Response("{}", { status: 200 });
    };

    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password,
            localAuthToken,
            fcmFetch,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        const base = `http://127.0.0.1:${running.port}`;
        const localHeaders = {
            "x-bbd-local-auth": localAuthToken,
            "content-type": "application/json"
        };
        const passwordHeaders = {
            authorization: `Bearer ${password}`,
            "content-type": "application/json"
        };

        const disabled = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({
                notifications: {
                    fcm: { enabled: false },
                    webpush: {
                        enabled: true,
                        vapidPublicKey: "test-public-vapid-key",
                        vapidPrivateKey: "test-private-vapid-key"
                    }
                }
            })
        });
        assert.equal(disabled.status, 200);
        const disabledConfig = (await disabled.json()) as {
            data: { notifications: { fcm: { enabled: boolean }; webpush: { enabled: boolean } } };
        };
        assert.equal(disabledConfig.data.notifications.fcm.enabled, false);
        assert.equal(disabledConfig.data.notifications.webpush.enabled, true);
        // Turning FCM off must keep its saved service account. Then the "never reaches OAuth"
        // check below proves the enabled switch works, not that the credential was deleted.
        const fcmStatus = await fetch(`${base}/api/v1/notifications/fcm/status`, { headers: localHeaders });
        assert.equal(fcmStatus.status, 200);
        const fcmStatusBody = (await fcmStatus.json()) as { data: { projectId: string | null } };
        assert.equal(fcmStatusBody.data.projectId, "disabled-provider-project");
        const registration = await fetch(`${base}/api/v1/devices`, {
            method: "POST",
            headers: passwordHeaders,
            body: JSON.stringify({ name: "Disabled FCM target", provider: "fcm", token: "disabled-token" })
        });
        assert.equal(registration.status, 200);

        outboundUrls.length = 0;
        const response = await fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: JSON.stringify({})
        });
        assert.equal(response.status, 200);
        assert.deepEqual(((await response.json()) as { data: unknown }).data, {
            total: 1,
            sent: 0,
            failed: 1,
            configured: true
        });
        assert.deepEqual(outboundUrls, [], "a disabled registered FCM provider must not reach OAuth or FCM");
    } finally {
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition shutdown closes live FCM admission before services and reuses the same stop barrier", async mockContext => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-fcm-stop-owned-"));
    const password = "fcm-stop-owned-pass";
    const localAuthToken = "fcm-stop-owned-local-token";
    const privateCanaries = ["PRIVATE_FCM_BACKEND_KEY_CANARY_83a1", "PRIVATE_FCM_BACKEND_TOKEN_CANARY_754f"] as const;
    await seedStoredConfig(dir, {
        notifications: {
            defaultProvider: "fcm",
            fcm: {
                enabled: true,
                serviceAccount: {
                    project_id: "shutdown-project",
                    client_email: "shutdown@example.test",
                    private_key: privateCanaries[0]
                }
            },
            webpush: { enabled: false }
        }
    });

    const postGate = deferred<Response>();
    let tokenMints = 0;
    let postCalls = 0;
    let postSignal: AbortSignal | undefined;
    let removeDeviceCalls = 0;
    let registryStopCalls = 0;
    const capture = makeBackendLogCapture();
    const realRegistryStop = NotificationRegistry.prototype.stop;
    // A prior privacy case intentionally leaves a file-level dispatch mock. Own the production
    // method in this test's context so the gated request always reaches the real FCM provider.
    mockContext.mock.method(NotificationRegistry.prototype, "dispatch", realNotificationDispatch);
    mockContext.mock.method(NotificationRegistry.prototype, "stop", function (this: NotificationRegistry) {
        registryStopCalls += 1;
        return realRegistryStop.call(this);
    });
    mockContext.mock.method(DrizzleConfigStore.prototype, "removeDevice", async () => {
        removeDeviceCalls += 1;
    });

    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password,
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: capture.logger,
            fcmSign: () => "SYNTHETIC_FCM_SIGNATURE",
            fcmFetch: async (url, init) => {
                if (url.includes("oauth2.googleapis.com")) {
                    tokenMints += 1;
                    return new Response(JSON.stringify({ access_token: "shutdown-access", expires_in: 3600 }), {
                        status: 200
                    });
                }
                postCalls += 1;
                postSignal = init.signal;
                return postGate.promise;
            }
        });
        await waitFor(() => tokenMints === 1, "FCM warm-up did not mint its token");
        await nextTurn();

        const base = `http://127.0.0.1:${running.port}`;
        const headers = {
            authorization: `Bearer ${password}`,
            "content-type": "application/json"
        };
        const localHeaders = {
            "x-bbd-local-auth": localAuthToken,
            "content-type": "application/json"
        };
        const registration = await fetch(`${base}/api/v1/devices`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                name: "Shutdown phone",
                provider: "fcm",
                token: privateCanaries[1]
            })
        });
        assert.equal(registration.status, 200);

        const requestController = new AbortController();
        const request = fetch(`${base}/api/v1/devices/test-notification`, {
            method: "POST",
            headers: localHeaders,
            body: "{}",
            signal: requestController.signal
        });
        // The daemon owns server-side admission/work, not the caller's HTTP socket. Keep the
        // client rejection observed without making its platform-specific close timing the barrier.
        void request.catch(() => undefined);
        await waitFor(() => postCalls === 1, "the gated FCM POST did not begin");

        const stopping = running.stop();
        await waitFor(
            () => postSignal?.aborted === true,
            "backend shutdown did not abort the admitted FCM request at the before-services boundary",
            1_000
        );
        assert.equal(registryStopCalls, 1, "shutdown begins the registry barrier exactly once");
        assert.equal(removeDeviceCalls, 0, "cancellation cannot prune a live registration");

        // This loopback client's socket is not part of daemon lifecycle ownership. Close it after
        // the server-side work is admitted so Fastify shutdown is not held by the test harness.
        requestController.abort();
        postGate.resolve(new Response("{}", { status: 200 }));
        await stopping;
        await nextTurn();
        assert.equal(postCalls, 1, "shutdown cancellation schedules no retry");
        assert.equal(registryStopCalls, 1, "the later notification service stop reuses the first barrier");
        assert.equal(removeDeviceCalls, 0, "a late transport settlement cannot mutate the device store");
        const retained = capture.entries.map(entry => entry.message).join("\n");
        for (const canary of privateCanaries) assert.equal(retained.includes(canary), false);
    } finally {
        postGate.resolve(new Response("{}", { status: 200 }));
        await running?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition root emits one authenticated scheduled update for CRUD and scheduler changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-scheduled-events-"));
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "scheduled-events-pass",
        localAuthToken: "scheduled-events-local-token",
        schedulerIntervalMs: 50,
        secretStore: new InMemorySecretStore(),
        logger: silent
    });
    const socket = io(`http://127.0.0.1:${running.port}`, {
        auth: { password: "scheduled-events-pass" },
        transports: ["websocket"],
        forceNew: true
    });
    const updates: unknown[] = [];
    socket.on("scheduled-message-update", data => updates.push(data));

    try {
        await waitFor(() => socket.connected, "authenticated Socket.IO client did not connect");
        const base = `http://127.0.0.1:${running.port}`;
        const bearerHeaders = {
            authorization: "Bearer scheduled-events-pass",
            "content-type": "application/json"
        };

        const firstClassCreate = await fetch(`${base}/api/v1/scheduled-message`, {
            method: "POST",
            headers: bearerHeaders,
            body: JSON.stringify({
                chatGuid: "iMessage;-;+15550000001",
                text: "first class",
                scheduledFor: Date.now() + 60_000
            })
        });
        assert.equal(firstClassCreate.status, 200);
        await waitFor(() => updates.length === 1, "first-class scheduled create did not notify the socket");
        assert.equal(updates[0], null, "the existing dashboard event payload stays compatible");

        const secondCreate = await fetch(`${base}/api/v1/scheduled-message`, {
            method: "POST",
            headers: bearerHeaders,
            body: JSON.stringify({
                chatGuid: "iMessage;-;+15550000002",
                text: "second first class",
                scheduledFor: Date.now() + 60_000
            })
        });
        assert.equal(secondCreate.status, 200);
        await waitFor(() => updates.length >= 2, "second scheduled create did not notify the socket");
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(updates.length, 2, "each first-class write emits exactly once");

        // Seed a valid AppleScript row, then model a legacy Private API record by changing the
        // durable row directly. The scheduler must retire it safely before any transport send, and
        // its markFailed callback must reach the same room.
        const scheduledDatabase = new ApplicationDatabase(path.join(dir, "config.db"));
        try {
            const scheduledStore = new DrizzleScheduledMessageStore(scheduledDatabase.connection);
            const schedulerUpdate = updates.length + 1;
            const legacy = await scheduledStore.create({
                chatGuid: "iMessage;-;+15550000003",
                text: "retired transport",
                scheduledFor: Date.now() + 60_000,
                method: "apple-script"
            });
            scheduledDatabase.sqlite
                .prepare("UPDATE scheduled_messages SET method = 'private-api', scheduled_for = ? WHERE id = ?")
                .run(Date.now() - 1, legacy.id);
            await waitFor(
                () => updates.length >= schedulerUpdate,
                "scheduler lifecycle change did not notify the authenticated socket"
            );
            assert.equal(
                (await scheduledStore.get(legacy.id))?.status,
                "failed",
                "event follows the persisted failure"
            );
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.equal(updates.length, schedulerUpdate, "one failed lifecycle write produces one event");
        } finally {
            scheduledDatabase.close();
        }
    } finally {
        socket.close();
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition root permanently rejects query auth while Bearer and Socket auth-object access remain", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-query-auth-removed-"));
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "query-policy-pass-123",
        secretStore: new InMemorySecretStore(),
        logger: silent
    });
    let rejectedSocket: ReturnType<typeof io> | undefined;
    let supportedSocket: ReturnType<typeof io> | undefined;
    try {
        const base = `http://127.0.0.1:${running.port}`;
        for (const alias of ["password", "guid", "token"] as const) {
            assert.equal(
                (await fetch(`${base}/api/v1/config?${alias}=query-policy-pass-123`)).status,
                401,
                `the real listener rejects the retired ${alias} query credential`
            );
        }
        const info = await fetch(`${base}/api/v1/server/info`, {
            headers: { authorization: "Bearer query-policy-pass-123" }
        });
        assert.equal(info.status, 200, "Bearer remains available after query auth removal");
        const envelope = (await info.json()) as {
            data: {
                supports_header_auth: boolean;
                supports_socket_auth: boolean;
                legacy_query_auth: boolean;
                legacy_query_auth_removal_date: string;
            };
        };
        assert.equal(envelope.data.supports_header_auth, true);
        assert.equal(envelope.data.supports_socket_auth, true);
        assert.equal(envelope.data.legacy_query_auth, false);
        assert.equal(envelope.data.legacy_query_auth_removal_date, "2026-09-13");

        let rejectedNotice: { message?: unknown } | undefined;
        rejectedSocket = io(base, {
            query: { password: "query-policy-pass-123" },
            transports: ["websocket"],
            forceNew: true,
            reconnection: false,
            autoConnect: false
        });
        rejectedSocket.on("connect_error", error => {
            rejectedNotice = (error as Error & { data: { message?: unknown } }).data;
        });
        rejectedSocket.connect();
        await waitFor(
            () => rejectedNotice !== undefined,
            "retired Socket.IO query credential was not rejected"
        );
        assert.deepEqual(rejectedNotice, { message: "authentication required", code: "AUTH_REQUIRED" });
        assert.equal(rejectedSocket.connected, false);

        supportedSocket = io(base, {
            auth: { password: "query-policy-pass-123" },
            transports: ["websocket"],
            forceNew: true,
            reconnection: false
        });
        await waitFor(() => supportedSocket?.connected === true, "Socket.IO auth-object client did not connect");
        const socketConfig = await new Promise<{ status: number }>(resolve => {
            supportedSocket!.emit("server-info", {}, resolve);
        });
        assert.equal(socketConfig.status, 200, "Socket.IO auth.password remains the supported credential transport");
    } finally {
        rejectedSocket?.close();
        supportedSocket?.close();
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// audit 2026-07-30. `auth.password` used to be a boot-time snapshot of config.password, so
// rotating a compromised password left the RUNNING daemon still accepting the old one until the
// next restart — silently, with no signal that the revocation hadn't taken. This was confirmed
// live on production: after the rotation the leaked password still returned 200. Rotation must
// be effective immediately, and the old credential must stop working.
test("rotating the password takes effect immediately on the running daemon (no restart)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rotate-"));
    await seedStoredConfig(dir, { password: "original-pass-123" });
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        // NOTE: no `password` option — the daemon must read it from the store, as in production.
        localAuthToken: "rotate-local-token",
        secretStore: new InMemorySecretStore(),
        logger: silent
    });
    let oldPasswordSocket: ReturnType<typeof io> | undefined;
    try {
        const base = `http://127.0.0.1:${running.port}`;
        const get = (pw: string) =>
            fetch(`${base}/api/v1/server/info`, { headers: { authorization: `Bearer ${pw}` } });

        assert.equal((await get("original-pass-123")).status, 200, "original password works");
        oldPasswordSocket = io(base, {
            auth: { password: "original-pass-123" },
            transports: ["websocket"],
            forceNew: true,
            reconnection: false
        });
        await waitFor(() => oldPasswordSocket?.connected === true, "old-password Socket.IO client did not connect");
        const socketConfig = await new Promise<{ status: number }>(resolve => {
            oldPasswordSocket!.emit("server-info", {}, resolve);
        });
        assert.equal(socketConfig.status, 200, "the pre-rotation socket has shared-password authority");

        // Rotate through the real first-class production path,
        // which is how the dashboard persists a new password.
        const rotate = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "rotate-local-token" },
            body: JSON.stringify({ password: "rotated-pass-456" })
        });
        assert.equal(rotate.status, 200, "admin config update accepted over the trusted local channel");
        await waitFor(
            () => oldPasswordSocket?.connected === false,
            "the committed password rotation did not revoke the old shared-password socket"
        );

        assert.equal((await get("rotated-pass-456")).status, 200, "new password works right away");
        assert.equal(
            (await get("original-pass-123")).status,
            401,
            "the OLD password must be revoked immediately — a stale snapshot would still accept it"
        );
    } finally {
        oldPasswordSocket?.close();
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "misconfigured Let's Encrypt (no email) falls back to self-signed instead of crashing the daemon",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tlsfallback-"));
        const tlsPort = 18445;
        try {
            // tlsMode=letsencrypt with no acmeEmail/domain — issuance must fail, but boot must not.
            await seedStoredConfig(dir, {
                tlsEnabled: true,
                tlsMode: "letsencrypt",
                tlsPort
            });
            const running = await startBbdBackend({
                userDataPath: dir,
                messagesDir: path.join(dir, "no-messages"),
                port: 0,
                password: "smoke-pass-123",
                secretStore: new InMemorySecretStore(),
                logger: silent
            });
            try {
                // Daemon booted (no throw) and the HTTPS listener is up on the self-signed fallback.
                assert.equal((await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/ping`)).status, 200);
                assert.equal(running.tlsStatus.configuredEnabled, true);
                assert.equal(running.tlsStatus.configuredMode, "letsencrypt");
                assert.equal(running.tlsStatus.configuredCertificateSource, "letsencrypt");
                assert.equal(running.tlsStatus.serving, true);
                assert.equal(running.tlsStatus.boundPort, tlsPort);
                assert.equal(running.tlsStatus.effectiveCertificateSource, "self-signed");
                assert.equal(running.tlsStatus.fallback, true);
                assert.equal(running.tlsStatus.degraded, true);
                assert.equal(running.tlsStatus.restartRequired, true);
                assert.ok(
                    running.tlsStatus.certificate?.certExpiry,
                    "status snapshots the served fallback certificate"
                );
                const typedStatus = await fetch(`http://127.0.0.1:${running.port}/api/v1/tls/status`, {
                    headers: { authorization: "Bearer smoke-pass-123" }
                });
                assert.equal(typedStatus.status, 200);
                assert.deepEqual(
                    ((await typedStatus.json()) as { data: unknown }).data,
                    running.tlsStatus,
                    "the typed route exposes configured-versus-effective fallback truth"
                );
            } finally {
                await running.stop();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "built-in TLS listener serves HTTPS when enabled (audit S4 / restored self-signed cert)",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-tls-"));
        const tlsPort = 18443;
        try {
            // Pre-seed config so the daemon brings up the TLS listener on boot.
            await seedStoredConfig(dir, {
                tlsEnabled: true,
                tlsPort,
                tlsDomain: "configured.example.test",
                serverAddress: "https://server-address.example.test"
            });

            const running = await startBbdBackend({
                userDataPath: dir,
                messagesDir: path.join(dir, "no-messages"),
                port: 0,
                password: "smoke-pass-123",
                localAuthToken: "tls-runtime-local-token",
                uiSessionToken: "tls-must-reject-ui-session",
                secretStore: new InMemorySecretStore(),
                logger: silent
            });
            try {
                // ping is open and now answered over HTTPS on the TLS port.
                const ping = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/ping`);
                assert.equal(ping.status, 200, "TLS listener answers ping over HTTPS");
                assert.equal(running.tlsStatus.configuredMode, "self-signed");
                assert.equal(running.tlsStatus.serving, true);
                assert.equal(running.tlsStatus.boundPort, tlsPort);
                assert.equal(running.tlsStatus.effectiveCertificateSource, "self-signed");
                assert.equal(running.tlsStatus.fallback, false);
                assert.equal(running.tlsStatus.degraded, false);
                assert.equal(running.tlsStatus.restartRequired, false);
                assert.ok(running.tlsStatus.certificate?.certExpiry, "runtime status describes the active certificate");
                assert.match(
                    running.tlsStatus.certificate?.subjectAltName ?? "",
                    /DNS:configured\.example\.test/,
                    "the explicit TLS domain reaches the served self-signed SAN"
                );
                assert.doesNotMatch(
                    running.tlsStatus.certificate?.subjectAltName ?? "",
                    /server-address\.example\.test/,
                    "serverAddress is only the blank-domain fallback"
                );
                const activeCertificate = running.tlsStatus.certificate;
                // auth still enforced on the TLS endpoint.
                const cfg = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/config`);
                assert.equal(cfg.status, 401, "auth enforced over TLS");
                const uiSessionCfg = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/config`, {
                    "x-bbd-ui-session": "tls-must-reject-ui-session"
                });
                assert.equal(uiSessionCfg.status, 401, "primary-only renderer session is rejected over TLS");
                // The OAuth callback is a LOCAL-UI-ONLY surface: the TLS/tunnel listeners mount
                // withUi:false, so /oauth/callback must be ABSENT (404) here — not the 200 the
                // loopback UI listener serves (audit F17). If this listener ever mounted it, the
                // unauthenticated callback (whose isLoopback guard is meaningless for same-host
                // tunnel traffic) would be reachable through the public endpoint.
                const callback = await httpsGet(`https://127.0.0.1:${tlsPort}/oauth/callback`);
                assert.equal(callback.status, 404, "OAuth callback is NOT mounted on the withUi:false TLS listener");
                const docs = await httpsGet(`https://127.0.0.1:${tlsPort}/api/v1/openapi.json`, {
                    authorization: "Bearer smoke-pass-123"
                });
                assert.equal(docs.status, 404, "local API documentation is NOT mounted on the public TLS listener");

                const desiredPort = tlsPort + 100;
                const change = await fetch(`http://127.0.0.1:${running.port}/api/v1/admin/config`, {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-bbd-local-auth": "tls-runtime-local-token" },
                    body: JSON.stringify({ tls_port: desiredPort })
                });
                assert.equal(change.status, 200, "TLS port configuration changes remain restart-only");
                assert.equal(running.tlsStatus.configuredPort, desiredPort);
                assert.equal(running.tlsStatus.boundPort, tlsPort, "live status keeps the actually bound port");
                assert.equal(running.tlsStatus.restartRequired, true);
                assert.deepEqual(
                    running.tlsStatus.certificate,
                    activeCertificate,
                    "a desired setting change does not replace the served-certificate snapshot"
                );

                const typed = await fetch(`http://127.0.0.1:${running.port}/api/v1/tls/status`, {
                    headers: { authorization: "Bearer smoke-pass-123" }
                });
                const typedBody = (await typed.json()) as { data?: unknown };
                assert.equal(typed.status, 200);
                assert.deepEqual(typedBody.data, running.tlsStatus);
            } finally {
                await running.stop();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "blank and invalid TLS identities preserve the primary daemon boundary",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const cases = [
            {
                name: "blank-domain-fallback",
                tlsPort: 18444,
                tlsDomain: "   ",
                serverAddress: "https://fallback.example.test",
                legacyServerAddress: "https://stale-alias.example.test",
                serving: true,
                expectedSan: /DNS:fallback\.example\.test/,
                excludedSan: /DNS:stale-alias\.example\.test/
            },
            {
                name: "invalid-explicit-domain",
                tlsPort: 18445,
                tlsDomain: "https://invalid.example.test/private",
                serverAddress: "https://must-not-replace.example.test",
                legacyServerAddress: "https://stale-invalid-alias.example.test",
                serving: false,
                expectedSan: null,
                excludedSan: null
            }
        ] as const;

        for (const fixture of cases) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bbd-tls-identity-${fixture.name}-`));
            try {
                await seedStoredConfig(dir, {
                    tlsEnabled: true,
                    tlsPort: fixture.tlsPort,
                    tlsDomain: fixture.tlsDomain,
                    serverAddress: fixture.serverAddress,
                    server_address: fixture.legacyServerAddress
                });
                const running = await startBbdBackend({
                    userDataPath: dir,
                    messagesDir: path.join(dir, "no-messages"),
                    port: 0,
                    password: "smoke-pass-123",
                    localAuthToken: `tls-identity-${fixture.name}`,
                    secretStore: new InMemorySecretStore(),
                    logger: silent
                });
                try {
                    const primary = await fetch(`http://127.0.0.1:${running.port}/api/v1/ping`);
                    assert.equal(primary.status, 200, `${fixture.name}: primary daemon remains available`);
                    assert.equal(running.tlsStatus.serving, fixture.serving, fixture.name);
                    if (fixture.expectedSan) {
                        assert.match(running.tlsStatus.certificate?.subjectAltName ?? "", fixture.expectedSan);
                        assert.ok(fixture.excludedSan);
                        assert.doesNotMatch(
                            running.tlsStatus.certificate?.subjectAltName ?? "",
                            fixture.excludedSan,
                            "the blank-domain TLS identity reads the canonical serverAddress, not its healthy alias"
                        );
                        assert.equal(running.tlsStatus.degraded, false);
                    } else {
                        assert.equal(running.tlsStatus.certificate, null);
                        assert.equal(running.tlsStatus.degraded, true);
                        assert.equal(running.tlsStatus.restartRequired, true);
                    }

                    if (fixture.name === "blank-domain-fallback") {
                        const configBeforeSave = await fetch(`http://127.0.0.1:${running.port}/api/v1/config`, {
                            headers: { "x-bbd-local-auth": `tls-identity-${fixture.name}` }
                        });
                        const beforeData = (await configBeforeSave.json()) as { data: Record<string, unknown> };
                        assert.equal(configBeforeSave.status, 200);
                        assert.equal(beforeData.data.serverAddress, fixture.serverAddress);
                        assert.equal(beforeData.data.server_address, fixture.legacyServerAddress);

                        const activeCertificate = running.tlsStatus.certificate;
                        const boundPort = running.tlsStatus.boundPort;
                        const savedAddress = "https://saved-after-start.example.test";
                        const saved = await fetch(`http://127.0.0.1:${running.port}/api/v1/admin/config`, {
                            method: "POST",
                            headers: {
                                "content-type": "application/json",
                                "x-bbd-local-auth": `tls-identity-${fixture.name}`
                            },
                            body: JSON.stringify({ server_address: savedAddress })
                        });
                        const savedData = (await saved.json()) as { data: Record<string, unknown> };
                        assert.equal(saved.status, 200, "a secure legacy-spelling server-address save succeeds");
                        assert.equal(
                            savedData.data.serverAddress,
                            savedAddress,
                            "the save commits the canonical field"
                        );
                        assert.equal(
                            Object.hasOwn(savedData.data, "server_address"),
                            false,
                            "the successful write retires the legacy alias"
                        );

                        await nextTurn();
                        assert.equal(running.tlsStatus.serving, true, "the active TLS listener remains serving");
                        assert.equal(
                            running.tlsStatus.boundPort,
                            boundPort,
                            "the save does not replace the bound listener"
                        );
                        assert.deepEqual(
                            running.tlsStatus.certificate,
                            activeCertificate,
                            "the save does not replace the certificate already being served"
                        );
                        assert.equal(running.tlsStatus.restartRequired, true, "the desired identity waits for restart");
                        assert.equal(
                            (await httpsGet(`https://127.0.0.1:${fixture.tlsPort}/api/v1/ping`)).status,
                            200,
                            "the original HTTPS listener remains healthy after the save"
                        );
                    }
                } finally {
                    await running.stop();
                }
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    }
);

test("toggling Hide Dock Icon at runtime pushes updated shell settings to the host (#105)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-dock-"));
    const pushed: Array<{ hideDockIcon: boolean; startMinimized: boolean }> = [];
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "smoke-pass-123",
        localAuthToken: "smoke-local-token",
        secretStore: new InMemorySecretStore(),
        logger: silent,
        onShellSettingsChanged: s => pushed.push({ ...s })
    });
    try {
        const base = `http://127.0.0.1:${running.port}`;
        assert.equal(running.shellSettings.hideDockIcon, false, "starts shown");
        assert.equal(running.shellSettings.startMinimized, false, "start-minimized is captured at boot");

        const malformedCanary = "BACKEND_HIDE_DOCK_MALFORMED_CANARY";
        const rejected = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ hide_dock_icon: malformedCanary, password: "rejected-password" })
        });
        assert.equal(rejected.status, 400, "a malformed live-shell write is rejected at the typed boundary");
        assert.equal((await rejected.text()).includes(malformedCanary), false, "the invalid value is not reflected");
        assert.deepEqual(pushed, [], "a rejected Hide Dock write sends no live shell callback");
        const stillAuthenticated = await fetch(`${base}/api/v1/server/info`, {
            headers: { authorization: "Bearer smoke-pass-123" }
        });
        assert.equal(stillAuthenticated.status, 200, "the mixed password change remains uncommitted");

        const setMinimized = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ start_minimized: true })
        });
        assert.equal(setMinimized.status, 200, "the boot-only preference is still writable at runtime");
        assert.equal(running.shellSettings.startMinimized, false, "the captured boot setting does not change live");
        assert.deepEqual(pushed, [], "a boot-only change does not ask the host to minimize an existing window");

        // Flip the toggle through the REAL admin set-config path (local-trusted, exactly like the UI).
        const setHidden = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ hide_dock_icon: true })
        });
        assert.equal(setHidden.status, 200, "set-config accepted on the local-trusted channel");
        // The daemon pushed the new shell settings so the shell hides the Dock live — no relaunch.
        assert.deepEqual(pushed, [{ hideDockIcon: true, startMinimized: true }]);

        // Flipping it back pushes hideDockIcon:false so the shell un-hides the Dock.
        await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ hide_dock_icon: false })
        });
        assert.deepEqual(pushed, [
            { hideDockIcon: true, startMinimized: true },
            { hideDockIcon: false, startMinimized: true }
        ]);

        const setAutoLock = await fetch(`${base}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": "smoke-local-token" },
            body: JSON.stringify({ auto_lock_mac: true })
        });
        assert.equal(setAutoLock.status, 400, "the retired Auto Lock setting can no longer be written");
        assert.deepEqual(
            pushed,
            [
                { hideDockIcon: true, startMinimized: true },
                { hideDockIcon: false, startMinimized: true }
            ],
            "a refused Auto Lock write sends nothing to the host"
        );
        const afterAutoLock = await fetch(`${base}/api/v1/config`, {
            headers: { "x-bbd-local-auth": "smoke-local-token" }
        });
        assert.equal(afterAutoLock.status, 200);
        const afterAutoLockConfig = ((await afterAutoLock.json()) as { data: Record<string, unknown> }).data;
        for (const key of ["autoLockMac", "auto_lock_mac"]) {
            assert.equal(Object.hasOwn(afterAutoLockConfig, key), false, `${key} is not public configuration`);
        }
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition-root startup logs retain no chat path, bind address, or port", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-log-boundary-"));
    const capture = makeBackendLogCapture();
    const privateMessagesDir = path.join(dir, BACKEND_PRIVATE_CANARIES[4]);
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: privateMessagesDir,
        port: 0,
        password: "backend-log-pass",
        secretStore: new InMemorySecretStore(),
        logger: capture.logger
    });
    try {
        assert.equal((await fetch(`http://127.0.0.1:${running.port}/api/v1/ping`)).status, 200);
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const lines = assertBackendLogBoundary(capture);
    assert.ok(lines.includes("warn:backend: read path degraded; source=chat-database; outcome=unavailable"));
    assert.ok(lines.includes("info:backend: listener started; listener=primary"));
    assert.ok(lines.includes("info:backend: listener started; listener=tunnel"));
});

test("a bundled payload the shell refused before the fork is a stored dashboard alert on the real daemon", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-native-integrity-"));
    const previousHandoff = process.env.BBD_NATIVE_INTEGRITY_REJECTED;
    process.env.BBD_NATIVE_INTEGRITY_REJECTED = "macos/daemons/zrok/arm64/zrok (PAYLOAD_HASH_MISMATCH)";
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "native-integrity-pass",
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        const response = await fetch(`http://127.0.0.1:${running.port}/api/v1/alerts`, {
            headers: { authorization: "Bearer native-integrity-pass" }
        });
        assert.equal(response.status, 200);
        const { data } = (await response.json()) as {
            data: { alerts: { type: string; value: string; isRead: boolean }[] };
        };
        assert.deepEqual(
            data.alerts.map(alert => [alert.type, alert.value, alert.isRead]),
            [
                [
                    "error",
                    "A bundled native component failed its integrity check and was not loaded: " +
                        "macos/daemons/zrok/arm64/zrok (PAYLOAD_HASH_MISMATCH). Reinstall Gator.",
                    false
                ]
            ],
            "the daemon read the shell's handoff and stored the alert for the dashboard to list"
        );
    } finally {
        if (previousHandoff === undefined) delete process.env.BBD_NATIVE_INTEGRITY_REJECTED;
        else process.env.BBD_NATIVE_INTEGRITY_REJECTED = previousHandoff;
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("Find My startup launch is nonblocking and concurrent stops share its abort-and-drain barrier", async () => {
    const openStarted = deferred<void>();
    const releaseAfterAbort = deferred<void>();
    const commands: string[] = [];
    let startupSignal: AbortSignal | undefined;
    let observedAbort = false;
    const capture = makeBackendLogCapture();
    const launcher = new FindMyLauncher(capture.logger, {
        startupStopTimeoutMs: 500,
        run: async (command, _args, options) => {
            commands.push(command);
            if (command !== "/usr/bin/open") return;
            startupSignal = options?.signal;
            openStarted.resolve(undefined);
            await new Promise<void>((_resolve, reject) => {
                startupSignal?.addEventListener(
                    "abort",
                    () => {
                        observedAbort = true;
                        void releaseAfterAbort.promise.then(() => {
                            reject(Object.assign(new Error("cancelled startup launch"), { name: "AbortError" }));
                        });
                    },
                    { once: true }
                );
            });
        }
    });

    assert.equal(launcher.startStartupLaunch(), undefined, "startup admission never returns its physical work");
    await openStarted.promise;
    assert.equal(startupSignal?.aborted, false);

    const firstStop = launcher.stopStartupLaunch();
    const repeatedStop = launcher.stopStartupLaunch();
    assert.strictEqual(repeatedStop, firstStop, "concurrent stops share the exact drain promise");
    assert.equal(startupSignal?.aborted, true, "stop aborts the admitted child operation immediately");
    assert.equal(observedAbort, true);
    let stopped = false;
    void firstStop.then(() => {
        stopped = true;
    });
    await nextTurn();
    assert.equal(stopped, false, "stop still waits for the admitted runner to settle");

    releaseAfterAbort.resolve(undefined);
    await firstStop;
    assert.deepEqual(commands, ["/usr/bin/open"], "an aborted startup launch never begins the hide command");
    assert.deepEqual(capture.entries, [], "intentional shutdown cancellation is not logged as a launch failure");
});

test("Find My startup timeout fences late settlement and cannot corrupt a later generation", async () => {
    const firstOpen = deferred<void>();
    const secondOpen = deferred<void>();
    const thirdOpen = deferred<void>();
    const pendingOpens = [firstOpen, secondOpen, thirdOpen];
    const commands: string[] = [];
    const privateCanary = "PRIVATE_FINDMY_STALE_STARTUP_REJECTION";
    const capture = makeBackendLogCapture();
    let openCount = 0;
    let hideCount = 0;
    const launcher = new FindMyLauncher(capture.logger, {
        startupStopTimeoutMs: 15,
        run: async command => {
            commands.push(command);
            if (command === "/usr/bin/open") {
                const pending = pendingOpens[openCount++];
                assert.ok(pending, "unexpected startup launch");
                await pending.promise;
                return;
            }
            hideCount += 1;
        }
    });

    launcher.startStartupLaunch();
    await waitFor(() => openCount === 1, "first startup launch was not admitted");
    await assert.rejects(
        launcher.stopStartupLaunch(),
        /Find My startup shutdown did not complete/,
        "an admitted startup task that ignores abort makes strict shutdown reject"
    );
    assert.deepEqual(capture.entries, [
        {
            level: "warn",
            message: "Find My startup task; phase=stop; outcome=timed-out-detached",
            args: []
        }
    ]);

    launcher.startStartupLaunch();
    await waitFor(() => openCount === 2, "replacement startup launch was not admitted");
    firstOpen.resolve(undefined);
    await nextTurn();
    assert.equal(hideCount, 0, "the timed-out generation cannot hide Find My after replacement");

    secondOpen.resolve(undefined);
    await waitFor(() => hideCount === 1, "the current startup generation did not finish its hide step");
    await nextTurn();

    launcher.startStartupLaunch();
    await waitFor(() => openCount === 3, "third startup launch was not admitted");
    await assert.rejects(
        launcher.stopStartupLaunch(),
        /Find My startup shutdown did not complete/,
        "each later admitted task retains the same strict shutdown contract"
    );
    thirdOpen.reject(new Error(privateCanary));
    await nextTurn();

    assert.equal(hideCount, 1, "neither stale startup continuation may add another hide command");
    assert.equal(
        capture.entries.filter(entry => entry.message.includes("outcome=timed-out-detached")).length,
        2,
        "each bounded detach has one fixed local warning"
    );
    assert.equal(JSON.stringify(capture.entries).includes(privateCanary), false, "late rejection prose stays private");
    assert.equal(
        capture.entries.some(entry => entry.message.includes("launch failed")),
        false,
        "a rejection after ownership invalidation is not reported as a current launch failure"
    );
    assert.deepEqual(
        commands,
        ["/usr/bin/open", "/usr/bin/open", "/usr/bin/osascript", "/usr/bin/open"],
        "only the current generation reaches the hide command"
    );
});

test("composition root skips disabled Find My startup admission", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-startup-disabled-"));
    let startupCalls = 0;
    let stopCalls = 0;
    t.mock.method(FindMyLauncher.prototype, "startStartupLaunch", () => {
        startupCalls += 1;
    });
    t.mock.method(FindMyLauncher.prototype, "stopStartupLaunch", async () => {
        stopCalls += 1;
    });

    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "findmy-disabled-pass",
        secretStore: new InMemorySecretStore(),
        logger: silent
    });
    try {
        assert.equal(startupCalls, 0, "the disabled setting admits no startup GUI work");
    } finally {
        await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(stopCalls, 1, "the idempotent launcher barrier is still part of service teardown");
});

test("Find My alias-only startup stays suppressed until a canonicalized save is restarted", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-startup-alias-"));
    const localAuthToken = "findmy-alias-local-token";
    const mockedOpenAdmissions: string[] = [];
    let stopCalls = 0;
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;

    t.mock.method(FindMyLauncher.prototype, "startStartupLaunch", () => {
        // This seam is immediately above FindMyLauncher's private `/usr/bin/open` runner. Recording
        // the admission here guarantees neither that command nor the later osascript can execute.
        mockedOpenAdmissions.push("/usr/bin/open -a FindMy");
    });
    t.mock.method(FindMyLauncher.prototype, "stopStartupLaunch", async () => {
        stopCalls += 1;
    });

    try {
        await seedStoredConfig(dir, { open_findmy_on_startup: true });
        const seededDatabase = new ApplicationDatabase(path.join(dir, "config.db"));
        try {
            const seeded = new DrizzleConfigStore(seededDatabase.connection).getConfig() as Record<string, unknown>;
            assert.equal(seeded.openFindmyOnStartup, false, "the canonical default remains false");
            assert.equal(seeded.open_findmy_on_startup, true, "the healthy alias remains independently true");
        } finally {
            seededDatabase.close();
        }

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "findmy-alias-pass",
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        assert.deepEqual(mockedOpenAdmissions, [], "alias-only true admits no mocked /usr/bin/open work");

        const saved = await fetch(`http://127.0.0.1:${running.port}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": localAuthToken },
            body: JSON.stringify({ open_findmy_on_startup: true })
        });
        assert.equal(saved.status, 200, "the generic snake-case save succeeds");
        const savedEnvelope = (await saved.json()) as { data: Record<string, unknown> };
        assert.equal(savedEnvelope.data.openFindmyOnStartup, true, "the write commits canonical true");
        assert.equal(
            Object.hasOwn(savedEnvelope.data, "open_findmy_on_startup"),
            false,
            "the successful write retires the alias"
        );
        await nextTurn();
        assert.deepEqual(mockedOpenAdmissions, [], "the live save admits no mocked /usr/bin/open work");

        await running.stop();
        running = undefined;
        assert.equal(stopCalls, 1, "the first composition owns one launcher stop barrier");

        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            port: 0,
            password: "findmy-alias-pass",
            localAuthToken,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        assert.deepEqual(
            mockedOpenAdmissions,
            ["/usr/bin/open -a FindMy"],
            "the next restart admits exactly one mocked launch from canonical true"
        );
    } finally {
        if (running) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(stopCalls, 2, "each composition closes its launcher stop barrier exactly once");
});

test("socket-port save keeps the live loopback listener and applies only after restart", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-socket-port-restart-"));
    const localAuthToken = "socket-port-local-token";
    const secretStore = new InMemorySecretStore();
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    let reservation: ReservedLoopbackPort | undefined;
    let findMyStops = 0;

    t.mock.method(FindMyLauncher.prototype, "startStartupLaunch", () => {
        assert.fail("a socket-port test must never admit /usr/bin/open");
    });
    t.mock.method(FindMyLauncher.prototype, "stopStartupLaunch", async () => {
        findMyStops += 1;
    });

    const start = (portOverride?: number) =>
        startBbdBackend({
            userDataPath: dir,
            messagesDir: path.join(dir, "no-messages"),
            ...(portOverride === undefined ? {} : { port: portOverride }),
            password: "socket-port-pass",
            localAuthToken,
            secretStore,
            contactsSource: {
                getAllContacts: async () => [],
                getAvatar: async () => null
            },
            permissions: {
                list: () => [],
                contactStatus: () => "not determined",
                requestContacts: async () => "not determined"
            } as never,
            fcmFetch: async () => {
                throw new Error("unexpected FCM request in socket-port canary");
            },
            cloudflareDdnsFetch: async () => {
                throw new Error("unexpected Cloudflare request in socket-port canary");
            },
            getLanIpv4: () => null,
            findMyKeyStatusReader: { getStatus: async () => FIND_MY_KEYS_STATUS_FIXTURE },
            findMyKeyImporter: { importFromDir: async () => FIND_MY_KEYS_IMPORT_FIXTURE },
            zrokBinPath: path.join(dir, "missing-zrok"),
            backupExcluder: async () => {},
            logger: silent
        });

    try {
        running = await start(0);
        const originalPort = running.port;
        const tlsBefore = structuredClone(running.tlsStatus);
        const initialHealth = await fetch(`http://127.0.0.1:${originalPort}/api/v1/health`);
        assert.equal(initialHealth.status, 200, "the original loopback listener is healthy");

        reservation = await reserveLoopbackPort();
        const targetPort = reservation.port;
        assert.notEqual(targetPort, originalPort, "the target is distinct from the live listener");
        assert.equal(reservation.server.listening, true, "the target remains reserved during the save");
        const targetAddress = reservation.server.address();
        assert.ok(targetAddress && typeof targetAddress !== "string", "the reservation is a TCP listener");
        const reservedAddress = { ...targetAddress };

        const saved = await fetch(`http://127.0.0.1:${originalPort}/api/v1/admin/config`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bbd-local-auth": localAuthToken },
            body: JSON.stringify({ socket_port: targetPort })
        });
        assert.equal(saved.status, 200, "the trusted generic snake-case save succeeds");
        const savedEnvelope = (await saved.json()) as { data: Record<string, unknown> };
        assert.equal(savedEnvelope.data.socketPort, targetPort, "the save commits the canonical port");
        assert.equal(Object.hasOwn(savedEnvelope.data, "socket_port"), false, "the successful write retires the alias");

        await nextTurn();
        assert.equal(running.port, originalPort, "the running backend keeps its captured listener port");
        assert.equal(reservation.server.listening, true, "the save does not take over the reserved target");
        assert.deepEqual(reservation.server.address(), reservedAddress, "the reservation listener is unchanged");
        assert.deepEqual(running.tlsStatus, tlsBefore, "the unrelated TLS listener state is unchanged");
        const liveHealth = await fetch(`http://127.0.0.1:${originalPort}/api/v1/health`);
        assert.equal(liveHealth.status, 200, "the original listener stays healthy after the save");

        await running.stop();
        running = undefined;
        await reservation.close();
        assert.equal(reservation.server.listening, false, "the target handoff awaits reservation close");
        reservation = undefined;

        running = await start();
        assert.equal(running.port, targetPort, "the next boot reads the saved canonical port");
        const restartedHealth = await fetch(`http://127.0.0.1:${targetPort}/api/v1/health`);
        assert.equal(restartedHealth.status, 200, "the restarted listener is healthy on the saved port");
    } finally {
        if (running) await running.stop();
        if (reservation) await reservation.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(findMyStops, 2, "each composition closes only its mocked Find My barrier");
});

test("composition root starts Find My work without awaiting it and awaits its exact stop barrier", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-startup-owned-"));
    const stopGate = deferred<void>();
    let startupCalls = 0;
    let stopCalls = 0;
    await seedStoredConfig(dir, { openFindmyOnStartup: true });
    t.mock.method(FindMyLauncher.prototype, "startStartupLaunch", () => {
        startupCalls += 1;
    });
    t.mock.method(FindMyLauncher.prototype, "stopStartupLaunch", () => {
        stopCalls += 1;
        return stopGate.promise;
    });

    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "findmy-owned-pass",
        secretStore: new InMemorySecretStore(),
        logger: silent
    });
    assert.equal(startupCalls, 1, "enabled startup work is admitted exactly once");

    let stopped = false;
    const stopping = running.stop().then(() => {
        stopped = true;
    });
    await waitFor(() => stopCalls === 1, "composition root did not begin the Find My startup drain");
    await nextTurn();
    assert.equal(stopped, false, "backend shutdown awaits the launcher's exact admitted-work barrier");
    stopGate.resolve(undefined);
    await stopping;
    assert.equal(stopCalls, 1);
    fs.rmSync(dir, { recursive: true, force: true });
});

test(
    "composition-root failure callbacks retain only fixed context and safe error metadata",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-callback-log-boundary-"));
        const messagesDir = path.join(dir, BACKEND_PRIVATE_CANARIES[0]);
        const chatDbPath = path.join(messagesDir, "chat.db");
        const capture = makeBackendLogCapture();
        let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
        const tlsPort = await availableLoopbackPort();

        fs.mkdirSync(messagesDir, { recursive: true });
        const chatDb = new Database(chatDbPath);
        chatDb.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER)");
        chatDb.close();
        await seedStoredConfig(dir, {
            openFindmyOnStartup: true,
            tlsEnabled: true,
            tlsMode: "custom",
            tlsPort,
            tlsCertPath: path.join(dir, BACKEND_PRIVATE_CANARIES[4], "certificate.pem"),
            tlsKeyPath: path.join(dir, BACKEND_PRIVATE_CANARIES[4], "private-key.pem")
        });
        smokeFindMyCommands.length = 0;

        mock.method(NotificationRegistry.prototype, "warmUp", async () => {
            throw backendPrivateError("ECONNREFUSED");
        });
        mock.method(WebhookSubscriber.prototype, "onEvent", async (_type: string, _data: unknown) => {
            throw backendPrivateError("EACCES");
        });
        mock.method(IMessageListener.prototype, "poll", async () => {
            throw backendPrivateError("ENOSPC");
        });

        try {
            running = await startBbdBackend({
                userDataPath: dir,
                messagesDir,
                chatDbPath,
                port: 0,
                password: "backend-callback-pass",
                localAuthToken: "backend-callback-local-token",
                secretStore: new InMemorySecretStore(),
                logger: capture.logger,
                onShellSettingsChanged: async () => {
                    throw backendPrivateError("EIO");
                }
            });
            const base = `http://127.0.0.1:${running.port}`;

            const backup = await fetch(`${base}/api/v1/backup/theme`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-bbd-local-auth": "backend-callback-local-token"
                },
                body: JSON.stringify({ name: BACKEND_PRIVATE_CANARIES[0], data: BACKEND_PRIVATE_CANARIES[1] })
            });
            assert.equal(backup.status, 200, "the contained webhook rejection does not fail the backup write");

            const config = await fetch(`${base}/api/v1/admin/config`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-bbd-local-auth": "backend-callback-local-token"
                },
                body: JSON.stringify({ hide_dock_icon: true })
            });
            assert.equal(config.status, 200, "the contained config-listener rejection does not fail the write");

            fs.writeFileSync(path.join(messagesDir, "chat.db-wal"), BACKEND_PRIVATE_CANARIES[1]);
            const expected = [
                "warn:backend: notification warm-up failed; code=ECONNREFUSED errno=5",
                "error:backend: webhook delivery failed; source=backup-domain; code=EACCES errno=5",
                "error:backend: event listener failed; bus=config; code=EIO errno=5",
                "error:backend: chat database poll failed; outcome=retry; code=ENOSPC errno=5"
            ];
            await waitFor(
                () => {
                    const lines = capture.entries.map(entry => `${entry.level}:${entry.message}`);
                    return expected.every(line => lines.includes(line));
                },
                "not every hostile backend callback reached its contained log boundary",
                5_000
            );

            const lines = assertBackendLogBoundary(capture);
            for (const line of expected) assert.ok(lines.includes(line), `missing reviewed log: ${line}`);
            assert.ok(
                lines.some(
                    line =>
                        line.startsWith("warn:backend: tls setup failed; outcome=self-signed-fallback;") &&
                        line.includes("details=omitted")
                ),
                "the custom-certificate path failure retains no raw file-error metadata"
            );
            assert.ok(lines.includes("info:backend: listener started; listener=tls"));

            // These saved settings open Find My at startup, so the launch must reach the recording runner
            // rather than the real app.
            await waitFor(
                () => smokeFindMyCommands.length === 2,
                "the startup Find My launch never reached the recording runner",
                5_000
            );
            assert.deepEqual(smokeFindMyCommands, ["/usr/bin/open", "/usr/bin/osascript"]);
        } finally {
            if (running) await running.stop();
            mock.restoreAll();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("composition-root shutdown bounds and safely summarizes pending config work", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-stop-log-boundary-"));
    const capture = makeBackendLogCapture();
    const pending = new Promise<void>(() => undefined);
    let callbackStarted = false;
    let stopped = false;
    const running = await startBbdBackend({
        userDataPath: dir,
        messagesDir: path.join(dir, "no-messages"),
        port: 0,
        password: "backend-stop-pass",
        localAuthToken: "backend-stop-local-token",
        secretStore: new InMemorySecretStore(),
        logger: capture.logger,
        onShellSettingsChanged: () => {
            callbackStarted = true;
            return pending;
        }
    });

    try {
        const response = await fetch(`http://127.0.0.1:${running.port}/api/v1/admin/config`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bbd-local-auth": "backend-stop-local-token"
            },
            body: JSON.stringify({ hide_dock_icon: true })
        });
        assert.equal(response.status, 200);
        await waitFor(() => callbackStarted, "pending config callback was not accepted");

        await running.stop();
        stopped = true;
        const lines = assertBackendLogBoundary(capture);
        assert.ok(
            lines.includes(
                "warn:backend: event drain incomplete; bus=config; status=timed-out; " +
                    "pendingCount=1; timeoutMs=5000"
            )
        );
    } finally {
        if (!stopped) await running.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition root closes every process-lifetime database owner once", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-database-owners-"));
    const messagesDir = path.join(dir, "messages");
    const chatDbPath = path.join(messagesDir, "chat.db");
    fs.mkdirSync(messagesDir, { recursive: true });
    const seed = new Database(chatDbPath);
    seed.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER)");
    seed.close();

    const originalApplicationClose = ApplicationDatabase.prototype.close;
    let applicationCloseCalls = 0;
    ApplicationDatabase.prototype.close = function (this: ApplicationDatabase) {
        applicationCloseCalls += 1;
        originalApplicationClose.call(this);
    };
    const originalClose = Database.prototype.close;
    const closedNames: string[] = [];
    Database.prototype.close = function (this: InstanceType<typeof Database>) {
        const name = this.name;
        const result = originalClose.call(this);
        closedNames.push(name);
        return result;
    };
    let running: Awaited<ReturnType<typeof startBbdBackend>> | undefined;
    try {
        running = await startBbdBackend({
            userDataPath: dir,
            messagesDir,
            chatDbPath,
            port: 0,
            password: "database-owner-pass",
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        await running.stop();
        await running.stop();

        assert.equal(applicationCloseCalls, 1, "config.db has exactly one idempotent close owner");
        for (const expected of [
            chatDbPath,
            path.join(dir, "send-idempotency.db"),
            path.join(dir, "scheduled-send-idempotency.db"),
            path.join(dir, "rcs.db")
        ]) {
            assert.equal(
                closedNames.filter(name => sameCanonicalPath(name, expected)).length,
                1,
                `${path.basename(expected)} has exactly one idempotent close owner`
            );
        }
    } finally {
        if (running) await running.stop();
        ApplicationDatabase.prototype.close = originalApplicationClose;
        Database.prototype.close = originalClose;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("composition failure closes every database opened before the failing resource", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-database-rollback-"));
    const external = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-database-rollback-target-"));
    const messagesDir = path.join(dir, "messages");
    const chatDbPath = path.join(messagesDir, "chat.db");
    fs.mkdirSync(messagesDir, { recursive: true });
    const seed = new Database(chatDbPath);
    seed.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER)");
    seed.close();
    // RcsMediaCache is composed after all three database handles. Keep the shared cache parent real
    // so foundation preflight succeeds, then reject the later media-cache symlink to exercise the
    // pre-Supervisor cleanup path.
    fs.mkdirSync(path.join(dir, "cache"), { mode: 0o700 });
    fs.symlinkSync(external, path.join(dir, "cache", "rcs-media"));

    const originalApplicationClose = ApplicationDatabase.prototype.close;
    let applicationCloseCalls = 0;
    ApplicationDatabase.prototype.close = function (this: ApplicationDatabase) {
        applicationCloseCalls += 1;
        originalApplicationClose.call(this);
    };
    const originalClose = Database.prototype.close;
    const closedNames: string[] = [];
    Database.prototype.close = function (this: InstanceType<typeof Database>) {
        const name = this.name;
        const result = originalClose.call(this);
        closedNames.push(name);
        return result;
    };
    try {
        await assert.rejects(
            startBbdBackend({
                userDataPath: dir,
                messagesDir,
                chatDbPath,
                port: 0,
                password: "database-rollback-pass",
                secretStore: new InMemorySecretStore(),
                logger: silent
            })
        );

        assert.equal(applicationCloseCalls, 1, "config.db closes once during composition rollback");
        for (const expected of [
            chatDbPath,
            path.join(dir, "send-idempotency.db"),
            path.join(dir, "scheduled-send-idempotency.db"),
            path.join(dir, "rcs.db")
        ]) {
            assert.equal(
                closedNames.filter(name => sameCanonicalPath(name, expected)).length,
                1,
                `${path.basename(expected)} closes once during composition rollback`
            );
        }
    } finally {
        ApplicationDatabase.prototype.close = originalApplicationClose;
        Database.prototype.close = originalClose;
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(external, { recursive: true, force: true });
    }
});

test("backend Logger calls have a one-reviewed-string AST contract", () => {
    const sourcePaths = [
        new URL("../src/backend.ts", import.meta.url),
        new URL("../src/bootstrap/composeBackendAccess.ts", import.meta.url),
        new URL("../src/bootstrap/composeBackendCompositionGuard.ts", import.meta.url),
        new URL("../src/bootstrap/composeBackendDaemon.ts", import.meta.url),
        new URL("../src/bootstrap/composeBackendDomainWorkflows.ts", import.meta.url),
        new URL("../src/config/composeApplicationConfig.ts", import.meta.url)
    ];
    const sourceUnits = sourcePaths.map(sourcePath => {
        const source = fs.readFileSync(sourcePath, "utf8");
        return {
            source,
            sourceFile: ts.createSourceFile(sourcePath.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
        };
    });
    const backendSource = sourceUnits[0]!.source;
    assert.match(
        backendSource,
        /if \(options\.backupExcluder\) \{\s*await foundationPreparation\.runBackupExclusion\(\)/,
        "backup settings stay behind an awaited, explicitly injected composition seam"
    );
    assert.doesNotMatch(backendSource, /\bexcludeFromBackups\b/, "the backend has no real backup-exclusion default");
    assert.doesNotMatch(backendSource, /\/usr\/bin\/tmutil/, "the backend cannot directly invoke real tmutil");
    const calls: Array<{ call: ts.CallExpression; sourceFile: ts.SourceFile }> = [];
    const methods = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
    for (const { sourceFile } of sourceUnits) {
        const visit = (node: ts.Node): void => {
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
                const receiver = node.expression.expression.getText(sourceFile);
                if (["logger", "options.logger"].includes(receiver) && methods.has(node.expression.name.text)) {
                    calls.push({ call: node, sourceFile });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(sourceFile);
    }

    assert.equal(calls.length, 7, "audit every direct modular composition Logger call");
    const recoveryWarnings = calls.filter(({ call, sourceFile }) =>
        call.arguments[0]?.getText(sourceFile).includes("unsupported config fields moved to recovery storage")
    );
    assert.equal(recoveryWarnings.length, 1, "the recovery move has one operator-visible warning");
    const recoveryWarning = recoveryWarnings[0]!;
    assert.equal(
        recoveryWarning.call.arguments[0]!.getText(recoveryWarning.sourceFile),
        "`unsupported config fields moved to recovery storage; field_count=${fieldCount}`",
        "the recovery warning exposes only its fixed label and field count"
    );
    const forbiddenIdentifiers = new Set(["chatDbPath", "bindHost", "boundPort", "tunnelPort", "event"]);
    for (const { call, sourceFile } of calls) {
        assert.equal(call.arguments.length, 1, `${call.getText(sourceFile)} must receive exactly one argument`);
        const argument = call.arguments[0]!;
        assert.ok(
            ts.isStringLiteral(argument) ||
                ts.isNoSubstitutionTemplateLiteral(argument) ||
                ts.isTemplateExpression(argument) ||
                ts.isBinaryExpression(argument),
            `${call.getText(sourceFile)} must build one reviewed string`
        );
        const unsafeReads: string[] = [];
        const inspect = (node: ts.Node): void => {
            if (ts.isIdentifier(node) && forbiddenIdentifiers.has(node.text)) unsafeReads.push(node.text);
            if (ts.isPropertyAccessExpression(node) && ["message", "stack"].includes(node.name.text)) {
                unsafeReads.push(node.name.text);
            }
            ts.forEachChild(node, inspect);
        };
        inspect(argument);
        assert.deepEqual(unsafeReads, [], `${call.getText(sourceFile)} reads private runtime data or raw prose`);

        const argumentText = argument.getText(sourceFile);
        if (argumentText.includes("results.length")) {
            assert.match(argumentText, /retainedBackendLogCount\(results\.length\)/);
        }
        if (argumentText.includes("result.pending")) {
            assert.match(argumentText, /retainedBackendLogCount\(result\.pending\)/);
        }
        if (/\btype\b/.test(argumentText)) {
            assert.match(argumentText, /PUSH_MESSAGE_EVENT_LOG_LABELS\[type\]/);
        }
    }
});

test("backend.ts passes the helper runtime its staging folder, stager and verified helper, with FaceTime off", () => {
    // Most of these options are optional, so dropping one would still compile; the runtime tests build their own.
    const sourcePath = new URL("../src/backend.ts", import.meta.url);
    const source = fs.readFileSync(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(sourcePath.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "composePrivateApiRuntime"
        ) {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    assert.equal(calls.length, 1, "backend.ts composes the helper runtime once");
    const options = calls[0]!.arguments[0];
    if (!options || !ts.isObjectLiteralExpression(options)) assert.fail("the helper runtime gets one options object");
    const passed = new Map<string, string>();
    for (const property of options.properties) {
        if (ts.isPropertyAssignment(property)) {
            passed.set(property.name.getText(sourceFile), property.initializer.getText(sourceFile));
        }
    }
    const expected = {
        attachmentStagingDirectory: "attachmentStagingDir",
        attachmentStager: "attachmentWrites.stager",
        verifiedMessagesHelper: "options.verifiedMessagesHelper",
        enableFaceTimeLinkCreation: "false",
        enableFaceTimeCallStart: "false",
        enableFaceTimeCallAnswer: "false",
        enableFaceTimeCallLeave: "false"
    };
    for (const [name, value] of Object.entries(expected)) {
        assert.equal(passed.get(name), value, `backend.ts passes ${name}: ${value}`);
    }
});
