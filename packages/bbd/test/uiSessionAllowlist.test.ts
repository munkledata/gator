import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { io, type Socket } from "socket.io-client";
import {
    ADMIN_BRIDGE_ROUTE_PATTERNS,
    AdminDashboardEvents,
    AdminDashboardOperations
} from "@bluebubbles/admin-contract";
import type { Operation } from "../src/api/Operation";
import { DASHBOARD_SESSION_ALLOWLIST } from "../src/api/uiSessionAllowlist";
import { TestBackendHost } from "./support/TestBackendHost";

// The dashboard's renderer session (principal `ui-session`) needs no native prompt, so any script
// in the dashboard's page could use it. The daemon lets it call only the dashboard's own routes
// (src/api/uiSessionAllowlist.ts). These tests pin that list against the dashboard's contract map
// and prove that a real composed daemon refuses everything else: over HTTP, before reading the
// request body, and over the socket. The E2E page fixture (packages/ui/e2e/renderer-bridge-fixture.mts)
// also fails any E2E test whose dashboard got this refusal, so a missing entry shows up there too.

/** The pinned list. Change it only together with a dashboard change that needs it. */
const EXPECTED_OPERATIONS = [
    "admin-get-auto-start-status",
    "admin-get-capability-matrix",
    "admin-get-environment",
    "admin-get-fcm-status",
    "admin-get-findmy-key-status",
    "admin-get-firebase-setup-status",
    "admin-get-keep-awake-status",
    "admin-get-permissions",
    "admin-get-private-api-requirements",
    "admin-get-private-api-status",
    "admin-get-public-ip",
    "admin-get-runtime-identity",
    "admin-get-tls-status",
    "admin-get-vapid-status",
    "clear-alerts",
    "contact-permission-status",
    "delete-scheduled-message",
    "delete-scheduled-messages",
    "get-alerts",
    "get-chats",
    "get-config-snapshot",
    "get-contacts",
    "get-statistics-snapshot",
    "list-devices",
    "list-scheduled-messages",
    "mark-alerts-as-read"
];

/** Dashboard contract routes that are not adminOnly but that the dashboard never calls, with why. */
const UNUSED_DASHBOARD_ROUTES = new Map([
    ["get-config", "the dashboard reads the config snapshot (get-config-snapshot) instead"],
    ["query-contacts", "the Contacts page lists every contact with get-contacts"]
]);

/**
 * Dashboard contract routes that are not adminOnly (phones call them too, with their own
 * credentials) but that the dashboard sends through Electron's confirmed bridge, which asks on the
 * Mac first. They are on the shared privileged-route list (admin-contract/src/shell.ts), with why.
 */
const BRIDGED_DASHBOARD_ROUTES = new Map([
    ["create-scheduled-message", "the daemon sends a scheduled message later without asking again"],
    ["update-scheduled-message", "a change can name another chat or time, also sent without asking again"]
]);

const UI_SESSION_FORBIDDEN_ENVELOPE = {
    status: 403,
    message: "Forbidden",
    error: { type: "ui_session_forbidden", message: "the dashboard session does not permit this request" }
};

const CONTACT_ID = "dashboard-photo-contact";
const AVATAR_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

let host: TestBackendHost | undefined;

before(async () => {
    host = await TestBackendHost.create({
        uiSessionToken: `test-ui-session-${randomBytes(16).toString("hex")}`,
        contacts: [
            {
                id: CONTACT_ID,
                displayName: "Photo Contact",
                firstName: "Photo",
                lastName: "Contact",
                phoneNumbers: [],
                emails: ["photo-contact@example.test"],
                hasAvatar: true,
                avatarEtag: "synthetic-avatar-etag"
            }
        ],
        avatars: { [CONTACT_ID]: AVATAR_BYTES }
    });
});

after(async () => {
    await host?.close();
});

function liveHost(): TestBackendHost {
    assert.ok(host, "the test daemon did not start");
    return host;
}

function liveOperation(name: string): Operation {
    const operation = liveHost().operationRegistry.get(name);
    assert.ok(operation, `the daemon has no operation named ${name}`);
    return operation;
}

/** One HTTP request; any path parameter gets a placeholder value and POST/PUT get a JSON body. */
async function send(
    method: string,
    path: string,
    auth: "ui-session" | "password",
    body: string = "{}"
): Promise<{ status: number; body: unknown }> {
    const hasBody = method === "POST" || method === "PUT";
    const response = await liveHost().fetch(
        path.replace(/:[A-Za-z]+/g, "placeholder-id"),
        { method, ...(hasBody ? { headers: { "content-type": "application/json" }, body } : {}) },
        auth
    );
    const text = await response.text();
    let parsed: unknown = text;
    try {
        parsed = JSON.parse(text);
    } catch {
        // A binary or empty answer stays as text; only the refusal envelope matters here.
    }
    return { status: response.status, body: parsed };
}

function isRefusal(response: { status: number; body: unknown }): boolean {
    return (
        response.status === 403 &&
        (response.body as { error?: { type?: unknown } } | null)?.error?.type === "ui_session_forbidden"
    );
}

test("the dashboard session's list is pinned: 26 operations, one input rule and the contact-photo route", () => {
    assert.deepEqual([...DASHBOARD_SESSION_ALLOWLIST.operations].sort(), EXPECTED_OPERATIONS);
    // get-chats only with participants; a test below shows it on a real daemon.
    assert.deepEqual([...(DASHBOARD_SESSION_ALLOWLIST.inputChecks?.keys() ?? [])], ["get-chats"]);
    assert.deepEqual([...DASHBOARD_SESSION_ALLOWLIST.manualRoutes], ["GET /api/v1/contact/:id/avatar"]);
});

test("the list is every non-admin dashboard route the dashboard calls over fetch, and no adminOnly one", () => {
    const nonAdmin: string[] = Object.values(AdminDashboardOperations)
        .map(contract => contract.name)
        .filter(name => liveOperation(name).adminOnly !== true);
    for (const name of UNUSED_DASHBOARD_ROUTES.keys()) {
        assert.ok(nonAdmin.includes(name), `${name} is no longer a non-admin dashboard route; update this test`);
    }
    const bridged = new Set<string>(ADMIN_BRIDGE_ROUTE_PATTERNS);
    assert.deepEqual(
        nonAdmin
            .filter(name => {
                const operation = liveOperation(name);
                return bridged.has(`${operation.method} ${operation.path}`);
            })
            .sort(),
        [...BRIDGED_DASHBOARD_ROUTES.keys()].sort(),
        "the non-admin dashboard routes on the privileged-route list are exactly the named ones"
    );
    assert.deepEqual(
        [...DASHBOARD_SESSION_ALLOWLIST.operations].sort(),
        nonAdmin.filter(name => !UNUSED_DASHBOARD_ROUTES.has(name) && !BRIDGED_DASHBOARD_ROUTES.has(name)).sort(),
        "a new non-admin dashboard route must be added to the list (or named here as unused or bridged)"
    );
    for (const name of DASHBOARD_SESSION_ALLOWLIST.operations) {
        assert.notEqual(liveOperation(name).adminOnly, true, `${name} is adminOnly and must use the bridge`);
    }
});

test("over HTTP the daemon admits the session to every listed dashboard route and refuses the others", async () => {
    for (const [key, contract] of Object.entries(AdminDashboardOperations)) {
        const listed = DASHBOARD_SESSION_ALLOWLIST.operations.has(contract.name);
        const response = await send(contract.method, contract.path, "ui-session");
        assert.equal(isRefusal(response), !listed, `${key} (${contract.method} ${contract.path})`);
        if (!listed) assert.deepEqual(response.body, UI_SESSION_FORBIDDEN_ENVELOPE, key);
    }
});

test("over HTTP the session cannot send, schedule, change or delete messages, read history or move files", async () => {
    const operations = [
        "send-message",
        "create-scheduled-message",
        "update-scheduled-message",
        "edit-message",
        "unsend-message",
        "remote-delete-message",
        "leave-chat",
        "query-messages",
        "get-chat-messages",
        "create-download-grant"
    ].map(liveOperation);
    const routes: Array<readonly [method: string, path: string]> = [
        ...operations.map(operation => [operation.method, operation.path] as const),
        ["POST", "/api/v1/message/attachment/upload"],
        ["GET", "/api/v1/attachment/:guid/download"],
        ["POST", "/api/v1/chat/:guid/icon"]
    ];
    for (const [method, path] of routes) {
        const refused = await send(method, path, "ui-session");
        assert.deepEqual(refused, { status: 403, body: UI_SESSION_FORBIDDEN_ENVELOPE }, `${method} ${path}`);
        // The same request with the shared password is not refused this way, so the refusal above
        // comes from the session's list and not from a missing route.
        assert.equal(isRefusal(await send(method, path, "password")), false, `${method} ${path} with the password`);
    }

    // A body the JSON parser would refuse with 400 is never read: the refusal comes first.
    const sendMessage = liveOperation("send-message");
    const malformed = await send(sendMessage.method, sendMessage.path, "ui-session", "{not json");
    assert.deepEqual(malformed, { status: 403, body: UI_SESSION_FORBIDDEN_ENVELOPE });
    assert.equal((await send(sendMessage.method, sendMessage.path, "password", "{not json")).status, 400);
});

test("the session's chat list carries participants only; a phone still gets every hydration", async () => {
    // One synthetic chat whose newest message reads "synthetic message".
    const chatHost = await TestBackendHost.create({
        uiSessionToken: `test-ui-session-${randomBytes(16).toString("hex")}`,
        messageBackupFixture: true
    });
    const queryChats = async (auth: "ui-session" | "password", input: unknown) => {
        const response = await chatHost.fetch(
            AdminDashboardOperations.queryChats.path,
            {
                method: AdminDashboardOperations.queryChats.method,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input)
            },
            auth
        );
        return { status: response.status, body: (await response.json()) as { data?: { chats: object[] } } };
    };
    try {
        // What the dashboard's scheduled-message picker sends (admin-contract client.ts), or no hydration.
        for (const input of [{ with: ["participants"] }, {}, { with: [] }, { with: ["participants"], limit: 5 }]) {
            const answered = await queryChats("ui-session", input);
            assert.equal(answered.status, 200, JSON.stringify(input));
            assert.equal(answered.body.data?.chats.length, 1, JSON.stringify(input));
            assert.equal(Object.hasOwn(answered.body.data!.chats[0]!, "lastMessage"), false, JSON.stringify(input));
        }
        for (const input of [
            { with: ["lastMessage"] },
            { with: ["participants", "lastMessage"] },
            { with: ["lastmessage"] },
            { with: ["messages"] }
        ]) {
            assert.deepEqual(
                await queryChats("ui-session", input),
                { status: 403, body: UI_SESSION_FORBIDDEN_ENVELOPE },
                JSON.stringify(input)
            );
        }
        // The shared password (a phone) still gets each chat's newest message.
        const phone = await queryChats("password", { with: ["participants", "lastMessage"] });
        assert.equal(phone.status, 200);
        assert.equal(
            (phone.body.data?.chats[0] as { lastMessage?: { text?: string } } | undefined)?.lastMessage?.text,
            "synthetic message"
        );
    } finally {
        await chatHost.close();
    }
});

test("the session may load contact photos, its one listed route that is not an operation", async () => {
    const response = await liveHost().fetch(
        `/api/v1/contact/${CONTACT_ID}/avatar?size=thumb&etag=synthetic-avatar-etag`,
        {},
        "ui-session"
    );
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), AVATAR_BYTES);
});

async function connect(auth: { password?: string }, extraHeaders: Record<string, string> = {}): Promise<Socket> {
    const socket = io(liveHost().baseUrl, {
        auth,
        extraHeaders,
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"]
    });
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("test socket connection timed out")), 5_000);
        socket.once("connect", () => {
            clearTimeout(timeout);
            resolve();
        });
        socket.once("connect_error", error => {
            clearTimeout(timeout);
            reject(error);
        });
        socket.connect();
    });
    return socket;
}

test("over the socket the session has no operation to call, not even one on its list", async () => {
    const live = liveHost();
    assert.ok(live.uiSessionToken);
    const dashboard = await connect({}, { "x-bbd-ui-session": live.uiSessionToken });
    const password = await connect({ password: live.password });
    try {
        for (const event of ["send-message", "get-alerts"]) {
            // A password socket gets an answer for the same event, so the event name is real.
            const answered = (await password.timeout(5_000).emitWithAck(event, {})) as { status: number };
            assert.notEqual(answered.status, 403, `${event} over the shared-password socket`);
            await assert.rejects(
                dashboard.timeout(300).emitWithAck(event, {}),
                /operation has timed out/,
                `${event} must have no handler on the dashboard's socket`
            );
        }
    } finally {
        dashboard.disconnect();
        password.disconnect();
    }
});

/** The next `event` on `socket`, or a failure after 5 s. */
function nextEvent(socket: Socket, event: string): Promise<unknown> {
    const received = new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
            socket.off(event, onEvent);
            reject(new Error(`${event} did not arrive`));
        }, 5_000);
        const onEvent = (data: unknown): void => {
            clearTimeout(timeout);
            resolve(data);
        };
        socket.once(event, onEvent);
    });
    // Awaited later; keep a failure from being reported as unhandled meanwhile.
    void received.catch(() => undefined);
    return received;
}

/** One JSON call to the shared test daemon as `auth`; fails the test unless it answers 200. */
async function ok(auth: "local-admin" | "password", method: string, path: string, body?: unknown): Promise<void> {
    const response = await liveHost().fetch(
        path,
        body === undefined
            ? { method }
            : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        auth
    );
    assert.equal(response.status, 200, `${method} ${path}`);
    await response.body?.cancel();
}

test("the dashboard's socket gets every event the dashboard listens to and no phone event", async () => {
    const live = liveHost();
    assert.ok(live.uiSessionToken);
    const dashboard = await connect({}, { "x-bbd-ui-session": live.uiSessionToken });
    const phone = await connect({ password: live.password });
    const dashboardSaw: string[] = [];
    const phoneSaw: string[] = [];
    dashboard.onAny(event => dashboardSaw.push(event));
    phone.onAny(event => phoneSaw.push(event));
    const themeBackups = "/api/v1/backup/theme";
    try {
        // A phone event: a client saves a theme backup. The phone gets it.
        const themeSaved = nextEvent(phone, "theme-backup-created");
        await ok("password", "POST", themeBackups, { name: "Socket rooms", data: { appearance: "dark" } });
        assert.deepEqual(await themeSaved, { name: "Socket rooms" });

        // Each event the dashboard listens to (packages/ui/src), started the way the dashboard
        // (through Electron's bridge, as local admin) or the daemon starts it.
        const triggers = new Map<string, () => Promise<void>>([
            [
                AdminDashboardEvents.configSnapshot.name,
                () => ok("local-admin", "POST", "/api/v1/admin/config", { startMinimized: true })
            ],
            [
                AdminDashboardEvents.scheduledMessageUpdate.name,
                () =>
                    ok("local-admin", "POST", "/api/v1/scheduled-message", {
                        chatGuid: "iMessage;-;+15555550123",
                        text: "socket rooms",
                        scheduledFor: Date.now() + 24 * 60 * 60 * 1_000,
                        method: "apple-script"
                    })
            ],
            [
                AdminDashboardEvents.firebaseSetupStatus.name,
                async () => {
                    // With a saved OAuth client, starting setup reports "awaiting-consent" without any network call.
                    await ok("local-admin", "PUT", "/api/v1/admin/notifications/fcm/oauth-client", {
                        clientId: "socket-rooms.apps.googleusercontent.com"
                    });
                    await ok("local-admin", "POST", "/api/v1/admin/notifications/fcm/setup", {});
                }
            ],
            [
                AdminDashboardEvents.messageBackupStatus.name,
                async () => {
                    // With no folder chosen the run reports "running" and then "failed".
                    await ok("local-admin", "POST", "/api/v1/admin/config", { messageBackupEnabled: true });
                    await ok("local-admin", "POST", "/api/v1/message-backup/run");
                }
            ]
        ]);
        // new-log reaches the dashboard through Electron's preload, not its socket. new-alert has no
        // trigger on a test daemon; alerts.test.ts shows it goes to the same dashboard-only broadcast.
        assert.deepEqual(
            Object.values(AdminDashboardEvents)
                .map(event => event.name)
                .filter(name => !triggers.has(name))
                .sort(),
            [AdminDashboardEvents.newAlert.name, AdminDashboardEvents.newLog.name].sort(),
            "a new dashboard event needs a trigger here"
        );
        const phoneScheduledUpdate = nextEvent(phone, AdminDashboardEvents.scheduledMessageUpdate.name);
        for (const [event, trigger] of triggers) {
            const received = nextEvent(dashboard, event);
            await trigger();
            await received;
        }
        // Phones still get the scheduled-message change, as before.
        assert.equal(await phoneScheduledUpdate, null);

        // Another phone event, then one more dashboard event. Each connection keeps its order, so a
        // phone event sent to the dashboard's socket (or a dashboard event sent to the phone) would
        // have arrived before these.
        const themeDeleted = nextEvent(phone, "theme-backup-deleted");
        await ok("password", "DELETE", `${themeBackups}/${encodeURIComponent("Socket rooms")}`);
        await themeDeleted;
        const lastSnapshot = nextEvent(dashboard, AdminDashboardEvents.configSnapshot.name);
        await ok("local-admin", "POST", "/api/v1/admin/config", { startMinimized: false, messageBackupEnabled: false });
        await lastSnapshot;

        const dashboardEvents = new Set<string>(triggers.keys());
        assert.deepEqual(
            dashboardSaw.filter(event => !dashboardEvents.has(event)),
            [],
            "the dashboard's socket got no phone event"
        );
        const dashboardOnlyEvents = new Set(dashboardEvents);
        dashboardOnlyEvents.delete(AdminDashboardEvents.scheduledMessageUpdate.name);
        assert.deepEqual(
            phoneSaw.filter(event => dashboardOnlyEvents.has(event)),
            [],
            "the phone got no dashboard-only event"
        );
        assert.deepEqual(phoneSaw.filter(event => event.startsWith("theme-backup-")), [
            "theme-backup-created",
            "theme-backup-deleted"
        ]);
    } finally {
        dashboard.disconnect();
        phone.disconnect();
        await ok("local-admin", "DELETE", "/api/v1/scheduled-message");
    }
});
