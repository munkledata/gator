import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ADMIN_BRIDGE_ROUTE_PATTERNS } from "@bluebubbles/admin-contract";
import { OPEN_API_DOCUMENT_PATH } from "../src/api/openApiDocs";
import { TestBackendHost } from "./support/TestBackendHost";

// Electron main sends these routes, and only these, through its confirmed local-admin bridge
// (packages/server/src/rendererBridgePolicy.ts), and the dashboard sends them there instead of over
// ordinary fetch (packages/ui/src/lib/apiClient.ts). Checked here against a real composed daemon: a
// listed route that anyone may call would be confirmed for no reason, and an adminOnly operation
// missing from the list could not be used from the dashboard at all.

/** The one listed route that is not an operation. The last test calls it to prove it is local-admin-only. */
const OPEN_API_DOCUMENT_ROUTE = `GET ${OPEN_API_DOCUMENT_PATH}`;

/** adminOnly operations that are deliberately not on the list, by name, with their route. */
const ADMIN_ONLY_OPERATIONS_OFF_THE_LIST = new Map([
    // An operator call with no dashboard screen (docs/SYNCHRONIZATION.md, "Retention and operating
    // limits"). Electron main refuses every route that is not on the list, so a packaged Gator never
    // calls it; only tests do.
    ["prune-message-state", "POST /api/v1/admin/sync/message-state/prune"]
]);

let host: TestBackendHost | undefined;

before(async () => {
    host = await TestBackendHost.create();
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

test("every privileged-route entry is an adminOnly operation, apart from the OpenAPI document", () => {
    const adminOnly = adminOnlyRoutes();
    for (const route of ADMIN_BRIDGE_ROUTE_PATTERNS) {
        if (route === OPEN_API_DOCUMENT_ROUTE) continue;
        assert.ok(adminOnly.has(route), `${route} is on the privileged-route list but is not adminOnly`);
    }
});

test("every adminOnly operation is on the privileged-route list except the named operator call", () => {
    const listed = new Set<string>(ADMIN_BRIDGE_ROUTE_PATTERNS);
    const offTheList = new Map(
        [...adminOnlyRoutes()].filter(([route]) => !listed.has(route)).map(([route, name]) => [name, route])
    );
    assert.deepEqual(offTheList, ADMIN_ONLY_OPERATIONS_OFF_THE_LIST);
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
