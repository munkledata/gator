import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

import type { Contact } from "@bluebubbles/admin-contract";

import type { OperationRegistry } from "../../src/api/registry";
import { startBbdBackend, type BackendOptions, type RunningBackend } from "../../src/backend";
import type { AvatarSize, ContactsSource } from "../../src/contacts/ContactsService";
import { createConsoleLogger } from "../../src/core/logger";
import { InMemorySecretStore } from "../../src/data/config-db/SecretStore";
import { MacPermissions, type MacPermissionStatus } from "../../src/host-platform/MacPermissions";
import type { AppleScriptRunner } from "../../src/messaging/appleScriptFallback";
import type { UrlPreviewProxy } from "../../src/networking/urlPreviewProxy";
import type { FindMyRunner } from "../../src/findmy/FindMyLauncher";

const TEST_HOST_PARENT = "/tmp";
const TEST_HOST_PREFIX = "bbd-th-";
const TEST_HOST_PROCESS_PREFIX = `${TEST_HOST_PREFIX}${process.pid}-`;
const PRIVATE_API_BUNDLE_IDS = ["com.apple.MobileSMS", "com.apple.FaceTime"] as const;
export const DARWIN_SOCKADDR_UN_PATH_BYTES = 104;
const silentLogger = createConsoleLogger("test-host", { level: "fatal" });
const NOOP_AUTO_START_RECONCILER: NonNullable<BackendOptions["autoStartReconciler"]> = {
    apply: async () => undefined,
    status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
};
const FAIL_CLOSED_FCM_FETCH: NonNullable<BackendOptions["fcmFetch"]> = async () => {
    throw new Error("TestBackendHost FCM transport was not injected");
};
const FAIL_CLOSED_FIREBASE_SETUP_FETCH: NonNullable<BackendOptions["firebaseSetupFetch"]> = async () => {
    throw new Error("TestBackendHost Firebase setup transport was not injected");
};
const FAIL_CLOSED_WEB_PUSH_TEST_ADAPTER: NonNullable<BackendOptions["webPushTestAdapter"]> = {
    fetch: async () => {
        throw new Error("TestBackendHost Web Push transport was not injected");
    },
    resolver: async () => {
        throw new Error("TestBackendHost Web Push resolver was not injected");
    }
};
const FAIL_CLOSED_DDNS_FETCH: NonNullable<BackendOptions["cloudflareDdnsFetch"]> = async () => {
    throw new Error("TestBackendHost DDNS transport was not injected");
};
const FAIL_CLOSED_URL_PREVIEW_PROXY: UrlPreviewProxy = {
    service: {
        name: "test-host-url-preview-disabled",
        start: () => undefined,
        stop: () => undefined
    },
    preview: async () => {
        throw new Error("TestBackendHost URL preview transport was not injected");
    }
};
const FAIL_CLOSED_APPLE_SCRIPT_RUNNER: AppleScriptRunner = {
    run: async () => {
        throw new Error("TestBackendHost AppleScript execution is disabled");
    }
};
const FAIL_CLOSED_FIND_MY_RUNNER: FindMyRunner = async () => {
    throw new Error("TestBackendHost Find My execution is disabled");
};

export interface TestBackendHostOptions {
    contacts?: readonly Contact[];
    avatars?: Readonly<Record<string, Buffer>>;
    contactPermission?: MacPermissionStatus;
    password?: string;
    localAuthToken?: string;
    /** The dashboard's per-boot renderer session; omission keeps that principal disabled. */
    uiSessionToken?: string;
    /** Seed one synthetic conversation and attachment for real-composition Message Backup tests. */
    messageBackupFixture?: boolean;
    /** Bind this exact loopback port; omit for an independent OS-assigned port. */
    port?: number;
    /** Scheduled-message clock shared by API validation, persisted audit timestamps, and dispatch. */
    scheduledMessageNow?: () => number;
    /** Scheduled-message polling cadence; defaults to 60 seconds to keep unrelated tests quiet. */
    schedulerIntervalMs?: number;
    /** Test-owned FCM HTTP adapter; omission fails closed instead of using global fetch. */
    fcmFetch?: BackendOptions["fcmFetch"];
    /** Test-owned FCM JWT signer paired with an injected FCM transport. */
    fcmSign?: BackendOptions["fcmSign"];
    /** Test-owned automatic Firebase provisioning adapter; omission fails closed. */
    firebaseSetupFetch?: BackendOptions["firebaseSetupFetch"];
    /** Paired test-owned Web Push request and DNS adapters; omission fails closed. */
    webPushTestAdapter?: BackendOptions["webPushTestAdapter"];
    /** Test-owned preview proxy; omission fails closed. */
    urlPreviewProxy?: UrlPreviewProxy;
    /** The video-preview program the shell would pass; omission means no video previews. */
    videoPosterBinPath?: string;
    /** Test-owned DDNS/public-IP transport; omission fails closed. */
    cloudflareDdnsFetch?: BackendOptions["cloudflareDdnsFetch"];
    /** Test-owned logger; omission keeps the real host quiet below fatal severity. */
    logger?: BackendOptions["logger"];
}

export type TestBackendAuth = "password" | "local-admin" | "ui-session" | "none";

/** Mutable, in-memory Contacts seam shared with the running real composition root. */
export class TestContactsSource implements ContactsSource {
    #contacts: Contact[];
    readonly #avatars = new Map<string, Buffer>();

    constructor(contacts: readonly Contact[] = [], avatars: Readonly<Record<string, Buffer>> = {}) {
        this.#contacts = structuredClone(contacts) as Contact[];
        for (const [id, bytes] of Object.entries(avatars)) this.#avatars.set(id, Buffer.from(bytes));
    }

    replace(contacts: readonly Contact[]): void {
        this.#contacts = structuredClone(contacts) as Contact[];
    }

    async getAllContacts(): Promise<Contact[]> {
        return structuredClone(this.#contacts) as Contact[];
    }

    async getAvatar(id: string, _size: AvatarSize): Promise<Buffer | null> {
        const bytes = this.#avatars.get(id);
        return bytes ? Buffer.from(bytes) : null;
    }
}

/** Deterministic macOS permission seam; no native prompt is opened during tests. */
export class TestPermissions extends MacPermissions {
    #contactPermission: MacPermissionStatus;
    #contactRequests = 0;

    constructor(contactPermission: MacPermissionStatus = "not determined") {
        super();
        this.#contactPermission = contactPermission;
    }

    get contactRequests(): number {
        return this.#contactRequests;
    }

    setContactPermission(status: MacPermissionStatus): void {
        this.#contactPermission = status;
    }

    override contactStatus(): MacPermissionStatus {
        return this.#contactPermission;
    }

    override status(type: string): MacPermissionStatus {
        return type === "contacts" ? this.#contactPermission : "denied";
    }

    override async requestContacts(): Promise<MacPermissionStatus> {
        this.#contactRequests += 1;
        return this.#contactPermission;
    }
}

/**
 * A real `startBbdBackend` instance with isolated on-disk state and injectable platform seams.
 *
 * `reset()` performs a full supervised stop, removes only the helper-owned temporary root, and
 * boots a fresh daemon. This makes state leakage visible without sharing a fixed port or database.
 */
export class TestBackendHost {
    readonly password: string;
    readonly localAuthToken: string;
    readonly uiSessionToken: string | undefined;
    readonly contacts: TestContactsSource;
    readonly permissions: TestPermissions;

    #rootPath: string;
    readonly #messageBackupFixture: boolean;
    readonly #port: number;
    readonly #scheduledMessageNow: (() => number) | undefined;
    readonly #schedulerIntervalMs: number;
    readonly #fcmFetch: NonNullable<BackendOptions["fcmFetch"]>;
    readonly #fcmSign: BackendOptions["fcmSign"];
    readonly #firebaseSetupFetch: NonNullable<BackendOptions["firebaseSetupFetch"]>;
    readonly #webPushTestAdapter: NonNullable<BackendOptions["webPushTestAdapter"]>;
    readonly #urlPreviewProxy: UrlPreviewProxy;
    readonly #videoPosterBinPath: string | undefined;
    readonly #cloudflareDdnsFetch: NonNullable<BackendOptions["cloudflareDdnsFetch"]>;
    readonly #logger: NonNullable<BackendOptions["logger"]>;
    #running: RunningBackend | null = null;
    #scheduledMessageTick: (() => Promise<number>) | null = null;
    #operationRegistry: OperationRegistry | null = null;
    #closed = false;

    private constructor(options: TestBackendHostOptions) {
        this.password = options.password ?? `test-password-${randomUUID()}`;
        this.localAuthToken = options.localAuthToken ?? `test-local-admin-${randomUUID()}`;
        this.uiSessionToken = options.uiSessionToken;
        this.contacts = new TestContactsSource(options.contacts, options.avatars);
        this.permissions = new TestPermissions(options.contactPermission);
        this.#messageBackupFixture = options.messageBackupFixture ?? false;
        this.#port = options.port ?? 0;
        this.#scheduledMessageNow = options.scheduledMessageNow;
        this.#schedulerIntervalMs = options.schedulerIntervalMs ?? 60_000;
        this.#fcmFetch = options.fcmFetch ?? FAIL_CLOSED_FCM_FETCH;
        this.#fcmSign = options.fcmSign;
        this.#firebaseSetupFetch = options.firebaseSetupFetch ?? FAIL_CLOSED_FIREBASE_SETUP_FETCH;
        const webPushTestAdapter = options.webPushTestAdapter ?? FAIL_CLOSED_WEB_PUSH_TEST_ADAPTER;
        this.#webPushTestAdapter = {
            fetch: webPushTestAdapter.fetch,
            resolver: webPushTestAdapter.resolver
        };
        this.#urlPreviewProxy = options.urlPreviewProxy ?? FAIL_CLOSED_URL_PREVIEW_PROXY;
        this.#videoPosterBinPath = options.videoPosterBinPath;
        this.#cloudflareDdnsFetch = options.cloudflareDdnsFetch ?? FAIL_CLOSED_DDNS_FETCH;
        this.#logger = options.logger ?? silentLogger;
        this.#rootPath = TestBackendHost.#makeRoot();
    }

    static async create(options: TestBackendHostOptions = {}): Promise<TestBackendHost> {
        const host = new TestBackendHost(options);
        try {
            await host.#boot();
            return host;
        } catch (error) {
            host.#removeRoot();
            throw error;
        }
    }

    get port(): number {
        if (!this.#running) throw new Error("test backend host is not running");
        return this.#running.port;
    }

    get baseUrl(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    get userDataPath(): string {
        return this.#rootPath;
    }

    get messagesDir(): string {
        return path.join(this.#rootPath, "messages");
    }

    get privateApiHomeDir(): string {
        return path.join(this.#rootPath, "private-api-home");
    }

    /** The running daemon's live operation registry, for tests that check what it serves. */
    get operationRegistry(): OperationRegistry {
        const registry = this.#operationRegistry;
        if (!this.#running || !registry) throw new Error("test backend host is not running");
        return registry;
    }

    /** Host-owned folder destination paired with the opt-in synthetic Message Backup fixture. */
    get messageBackupDestination(): string {
        if (!this.#messageBackupFixture) {
            throw new Error("this test backend host has no Message Backup fixture");
        }
        return path.join(this.#rootPath, "message-backup-destination");
    }

    async fetch(pathname: string, init: RequestInit = {}, auth: TestBackendAuth = "password"): Promise<Response> {
        if (this.#closed) throw new Error("test backend host is closed");
        const headers = new Headers(init.headers);
        if (auth === "password" && !headers.has("authorization")) {
            headers.set("authorization", `Bearer ${this.password}`);
        } else if (auth === "local-admin" && !headers.has("x-bbd-local-auth")) {
            headers.set("x-bbd-local-auth", this.localAuthToken);
        } else if (auth === "ui-session") {
            // The header Electron injects for the dashboard's page; the host must be created with one.
            if (!this.uiSessionToken) throw new Error("this test backend host has no dashboard session");
            headers.set("x-bbd-ui-session", this.uiSessionToken);
        }
        return fetch(new URL(pathname, this.baseUrl), { ...init, headers });
    }

    /** Run one tick on this host's exact composed Scheduler without waiting for its real timer. */
    triggerScheduledMessageTick(): Promise<number> {
        if (this.#closed) throw new Error("test backend host is closed");
        const tick = this.#scheduledMessageTick;
        if (!this.#running || !tick) {
            throw new Error("test backend host scheduler is not running");
        }
        return tick();
    }

    /** Stop, erase this helper's isolated state, and start again with the same injected adapters. */
    async reset(): Promise<void> {
        if (this.#closed) throw new Error("test backend host is closed");
        await this.#stopRunning();
        this.#removeRoot();
        this.#rootPath = TestBackendHost.#makeRoot();
        try {
            await this.#boot();
        } catch (error) {
            this.#removeRoot();
            throw error;
        }
    }

    /** Idempotent supervised shutdown followed by removal of only this helper-owned temp root. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        try {
            await this.#stopRunning();
        } finally {
            this.#removeRoot();
        }
    }

    async #boot(): Promise<void> {
        fs.mkdirSync(this.messagesDir, { recursive: true, mode: 0o700 });
        const privateApiSocketPaths: string[] = [];
        for (const bundleId of PRIVATE_API_BUNDLE_IDS) {
            const container = path.join(this.privateApiHomeDir, "Library", "Containers", bundleId, "Data");
            fs.mkdirSync(container, { recursive: true, mode: 0o700 });
            privateApiSocketPaths.push(
                path.join(container, bundleId === "com.apple.MobileSMS" ? "bb-pa.sock" : "bb-pa-ft.sock")
            );
        }
        for (const socketPath of privateApiSocketPaths) {
            if (Buffer.byteLength(socketPath) >= DARWIN_SOCKADDR_UN_PATH_BYTES) {
                throw new Error("TestBackendHost private-API socket path exceeds the macOS limit");
            }
        }
        if (this.#messageBackupFixture) this.#seedMessageBackupFixture();
        let scheduledMessageTick: (() => Promise<number>) | null = null;
        let operationRegistry: OperationRegistry | null = null;
        const running = await startBbdBackend({
            userDataPath: this.#rootPath,
            messagesDir: this.messagesDir,
            privateApiHomeDir: this.privateApiHomeDir,
            logsDir: path.join(this.#rootPath, "logs"),
            port: this.#port,
            password: this.password,
            localAuthToken: this.localAuthToken,
            uiSessionToken: this.uiSessionToken,
            schedulerIntervalMs: this.#schedulerIntervalMs,
            scheduledMessageNow: this.#scheduledMessageNow,
            captureScheduledMessageTick: tick => {
                scheduledMessageTick = tick;
            },
            captureOperationRegistry: registry => {
                operationRegistry = registry;
            },
            fcmFetch: this.#fcmFetch,
            fcmSign: this.#fcmSign,
            firebaseSetupFetch: this.#firebaseSetupFetch,
            webPushTestAdapter: this.#webPushTestAdapter,
            urlPreviewProxy: this.#urlPreviewProxy,
            videoPosterBinPath: this.#videoPosterBinPath,
            cloudflareDdnsFetch: this.#cloudflareDdnsFetch,
            appleScriptRunner: FAIL_CLOSED_APPLE_SCRIPT_RUNNER,
            findMyRunner: FAIL_CLOSED_FIND_MY_RUNNER,
            findMyCachePaths: {
                devices: path.join(this.#rootPath, "findmy-cache", "Devices.data"),
                items: path.join(this.#rootPath, "findmy-cache", "Items.data"),
                itemGroups: path.join(this.#rootPath, "findmy-cache", "ItemGroups.data"),
                localStorage: path.join(this.#rootPath, "findmy-cache", "LocalStorage.db"),
                fmfFriends: path.join(this.#rootPath, "findmy-cache", "FriendCacheData.data")
            },
            contactsSource: this.contacts,
            permissions: this.permissions,
            secretStore: new InMemorySecretStore(),
            autoStartReconciler: NOOP_AUTO_START_RECONCILER,
            logger: this.#logger
        });
        if (!scheduledMessageTick) {
            await running.stop();
            throw new Error("test backend host scheduler trigger was not captured");
        }
        if (!operationRegistry) {
            await running.stop();
            throw new Error("test backend host operation registry was not captured");
        }
        this.#scheduledMessageTick = scheduledMessageTick;
        this.#operationRegistry = operationRegistry;
        this.#running = running;
    }

    #seedMessageBackupFixture(): void {
        const attachmentRoot = path.join(this.messagesDir, "Attachments");
        const attachmentPath = path.join(attachmentRoot, "ab", "pic.png");
        fs.mkdirSync(path.dirname(attachmentPath), { recursive: true, mode: 0o700 });
        fs.mkdirSync(this.messageBackupDestination, { recursive: true, mode: 0o700 });
        fs.writeFileSync(attachmentPath, "png-bytes");

        const chatDb = new Database(path.join(this.messagesDir, "chat.db"));
        try {
            chatDb.exec(`
                CREATE TABLE chat(
                    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
                    guid TEXT,
                    chat_identifier TEXT,
                    display_name TEXT,
                    style INTEGER,
                    is_archived INTEGER DEFAULT 0,
                    group_id TEXT
                );
                CREATE TABLE message(
                    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
                    guid TEXT,
                    text TEXT,
                    date INTEGER,
                    handle_id INTEGER DEFAULT 0,
                    is_from_me INTEGER DEFAULT 0,
                    associated_message_type INTEGER DEFAULT 0,
                    date_retracted INTEGER,
                    message_summary_info BLOB
                );
                CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
                CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
                CREATE TABLE handle(
                    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT,
                    country TEXT,
                    service TEXT,
                    uncanonicalized_id TEXT
                );
                CREATE TABLE attachment(
                    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
                    guid TEXT,
                    filename TEXT,
                    mime_type TEXT,
                    transfer_name TEXT,
                    total_bytes INTEGER,
                    is_sticker INTEGER DEFAULT 0,
                    hide_attachment INTEGER DEFAULT 0
                );
                CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
            `);
            chatDb
                .prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?, ?, ?, ?)")
                .run("iMessage;-;synthetic-backup", "synthetic-backup", "Synthetic Backup", 45);
            chatDb
                .prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)")
                .run("synthetic-message", "synthetic message", 1_000);
            chatDb.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, 1)").run();
            chatDb
                .prepare(
                    "INSERT INTO attachment(guid, filename, mime_type, transfer_name, total_bytes) " +
                        "VALUES (?, ?, ?, ?, ?)"
                )
                .run("synthetic-attachment", attachmentPath, "image/png", "pic.png", 9);
            chatDb.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1, 1)").run();
        } finally {
            chatDb.close();
        }
    }

    async #stopRunning(): Promise<void> {
        const running = this.#running;
        this.#running = null;
        this.#scheduledMessageTick = null;
        this.#operationRegistry = null;
        await running?.stop();
    }

    #removeRoot(): void {
        const parent = fs.realpathSync.native(TEST_HOST_PARENT);
        const resolved = fs.realpathSync.native(path.dirname(this.#rootPath));
        if (resolved !== parent || !path.basename(this.#rootPath).startsWith(TEST_HOST_PROCESS_PREFIX)) {
            throw new Error("refusing to remove a path not owned by TestBackendHost");
        }
        fs.rmSync(this.#rootPath, { recursive: true, force: true });
    }

    static #makeRoot(): string {
        return fs.mkdtempSync(path.join(TEST_HOST_PARENT, TEST_HOST_PROCESS_PREFIX));
    }
}

/** Snapshot only this process's helper-owned roots; concurrent test processes own separate namespaces. */
export function testBackendHostRoots(): string[] {
    return fs
        .readdirSync(TEST_HOST_PARENT)
        .filter(name => name.startsWith(TEST_HOST_PROCESS_PREFIX))
        .map(name => path.join(TEST_HOST_PARENT, name))
        .sort();
}
