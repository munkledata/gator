import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { ADMIN_BRIDGE_ROUTE_PATTERNS } from "@bluebubbles/admin-contract";
import { OPEN_API_DOCUMENT_PATH } from "../src/api/openApiDocs";
import { TestBackendHost, type TestBackendAuth } from "./support/TestBackendHost";

// Electron main sends these routes, and only these, through its confirmed local-admin bridge
// (packages/server/src/rendererBridgePolicy.ts), and the dashboard sends them there instead of over
// ordinary fetch (packages/ui/src/lib/apiClient.ts). Checked here against a real composed daemon: a
// listed route that anyone may call would be confirmed for no reason, and an adminOnly operation
// missing from the list could not be used from the dashboard at all.

/** The one listed route that is not an operation. The last test calls it to prove it is local-admin-only. */
const OPEN_API_DOCUMENT_ROUTE = `GET ${OPEN_API_DOCUMENT_PATH}`;

/**
 * The listed operations that are not adminOnly, by name, with their route. Phones create and change
 * scheduled messages with their own credentials, so these cannot be local-admin-only. The dashboard
 * sends them through the bridge anyway, so that the Mac asks first: the daemon sends a scheduled
 * message later without asking again (owner's decision, Nov 7). Its own session may not call them.
 */
const PHONE_OPERATIONS_ON_THE_LIST = new Map([
    ["create-scheduled-message", "POST /api/v1/scheduled-message"],
    ["update-scheduled-message", "PUT /api/v1/scheduled-message/:id"]
]);

/** adminOnly operations that are deliberately not on the list, by name, with their route. */
const ADMIN_ONLY_OPERATIONS_OFF_THE_LIST = new Map([
    // An operator call with no dashboard screen (docs/SYNCHRONIZATION.md, "Retention and operating
    // limits"). Electron main refuses every route that is not on the list, so a packaged Gator never
    // calls it; only tests do.
    ["prune-message-state", "POST /api/v1/admin/sync/message-state/prune"]
]);

let host: TestBackendHost | undefined;

before(async () => {
    host = await TestBackendHost.create({ uiSessionToken: `test-ui-session-${randomBytes(16).toString("hex")}` });
});

after(async () => {
    await host?.close();
});

/** Every adminOnly operation the daemon registers, as `METHOD /path` → operation name. */
function adminOnlyRoutes(): Map<string, string> {
    assert.ok(host, "the test daemon did not start");
    return new Map(
        host.operationRegistry
            .all()
            .filter(operation => operation.adminOnly === true)
            .map(operation => [`${operation.method} ${operation.path}`, operation.name])
    );
}

test("every privileged-route entry is adminOnly, apart from the OpenAPI document and the phone writes", () => {
    const adminOnly = adminOnlyRoutes();
    const phoneRoutes = new Set(PHONE_OPERATIONS_ON_THE_LIST.values());
    for (const route of ADMIN_BRIDGE_ROUTE_PATTERNS) {
        if (route === OPEN_API_DOCUMENT_ROUTE || phoneRoutes.has(route)) continue;
        assert.ok(adminOnly.has(route), `${route} is on the privileged-route list but is not adminOnly`);
    }
});

test("the phone writes on the list are listed operations that are not adminOnly", () => {
    assert.ok(host, "the test daemon did not start");
    const listed = new Set<string>(ADMIN_BRIDGE_ROUTE_PATTERNS);
    for (const [name, route] of PHONE_OPERATIONS_ON_THE_LIST) {
        const operation = host.operationRegistry.get(name);
        assert.ok(operation, `the daemon has no operation named ${name}`);
        assert.equal(`${operation.method} ${operation.path}`, route, name);
        assert.ok(listed.has(route), `${route} is not on the privileged-route list`);
        // An adminOnly operation needs no exception: remove it from PHONE_OPERATIONS_ON_THE_LIST.
        assert.notEqual(operation.adminOnly, true, `${name} is adminOnly`);
    }
});

test("every adminOnly operation is on the privileged-route list except the named operator call", () => {
    const listed = new Set<string>(ADMIN_BRIDGE_ROUTE_PATTERNS);
    const offTheList = new Map(
        [...adminOnlyRoutes()].filter(([route]) => !listed.has(route)).map(([route, name]) => [name, route])
    );
    assert.deepEqual(offTheList, ADMIN_ONLY_OPERATIONS_OFF_THE_LIST);
});

/** One call to the live test daemon (a JSON body when one is given); returns the status and the envelope. */
async function call(
    method: string,
    path: string,
    auth: TestBackendAuth,
    body?: unknown,
    headers: Record<string, string> = {}
): Promise<{ status: number; envelope: { data?: { id?: string }; error?: { type?: string } } }> {
    assert.ok(host, "the test daemon did not start");
    const response = await host.fetch(
        path,
        body === undefined
            ? { method, headers }
            : { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) },
        auth
    );
    return { status: response.status, envelope: (await response.json()) as never };
}

test("phones still schedule and change messages directly; the dashboard's session may not", async () => {
    assert.ok(host, "the test daemon did not start");
    const issued = await call(
        "POST",
        "/api/v1/admin/device-credentials/issue",
        "local-admin",
        { name: "Scheduling phone", scopes: ["messages:write"] }
    );
    assert.equal(issued.status, 200);
    const token = (issued.envelope.data as { token?: string } | undefined)?.token;
    assert.ok(token, "the daemon issued a device credential");
    const callers: Array<[label: string, auth: TestBackendAuth, headers: Record<string, string>]> = [
        ["shared password", "password", {}],
        ["device credential", "none", { authorization: `Bearer ${token}` }],
        ["local admin (the dashboard through the bridge)", "local-admin", {}]
    ];
    const scheduledFor = Date.now() + 24 * 60 * 60 * 1_000;
    try {
        for (const [label, auth, headers] of callers) {
            const created = await call(
                "POST",
                "/api/v1/scheduled-message",
                auth,
                { chatGuid: "iMessage;-;+15555550123", text: `from ${label}`, scheduledFor, method: "apple-script" },
                headers
            );
            assert.equal(created.status, 200, `${label} create`);
            const id = created.envelope.data?.id;
            assert.ok(id, `${label} got the new scheduled message`);
            const changed = await call(
                "PUT",
                `/api/v1/scheduled-message/${id}`,
                auth,
                { text: `changed by ${label}`, scheduledFor: scheduledFor + 60_000 },
                headers
            );
            assert.equal(changed.status, 200, `${label} change`);

            // The dashboard's own session may do neither, with the same request.
            for (const [method, path] of [
                ["POST", "/api/v1/scheduled-message"],
                ["PUT", `/api/v1/scheduled-message/${id}`]
            ] as const) {
                const refused = await call(method, path, "ui-session", { text: "from a page script", scheduledFor });
                assert.equal(refused.status, 403, `${method} with the dashboard's session`);
                assert.equal(refused.envelope.error?.type, "ui_session_forbidden");
            }
        }
    } finally {
        const cleared = await call("DELETE", "/api/v1/scheduled-message", "local-admin");
        assert.equal(cleared.status, 200);
    }
});

test("the OpenAPI document on the list is served only to the local-admin bridge", async () => {
    assert.ok(host, "the test daemon did not start");
    const sharedPassword = await host.fetch(OPEN_API_DOCUMENT_PATH);
    assert.equal(sharedPassword.status, 403);
    assert.equal(
        ((await sharedPassword.json()) as { error?: { type?: string } }).error?.type,
        "local_admin_required"
    );
    const localAdmin = await host.fetch(OPEN_API_DOCUMENT_PATH, {}, "local-admin");
    assert.equal(localAdmin.status, 200);
    await localAdmin.body?.cancel();
});
