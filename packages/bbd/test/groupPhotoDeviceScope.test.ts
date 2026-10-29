import { test } from "node:test";
import assert from "node:assert/strict";
import { AdminDashboardOperations } from "@bluebubbles/admin-contract";
import { TestBackendHost } from "./support/TestBackendHost";

/** Issue a device credential with exactly these scopes through the local-admin route. */
async function issueDeviceToken(host: TestBackendHost, scopes: string[]): Promise<string> {
    const response = await host.fetch(
        AdminDashboardOperations.issueDeviceCredential.path,
        {
            method: AdminDashboardOperations.issueDeviceCredential.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Group photo scope phone", scopes })
        },
        "local-admin"
    );
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: { token: string } }).data.token;
}

test("GET/HEAD /chat/:guid/icon refuse a device credential without messages:read", async () => {
    const host = await TestBackendHost.create();
    try {
        const url = `/api/v1/chat/${encodeURIComponent("any;+;chat-scope-test")}/icon`;
        const pushOnly = await issueDeviceToken(host, ["push:self"]);
        const reader = await issueDeviceToken(host, ["messages:read"]);
        for (const method of ["GET", "HEAD"]) {
            // Refused: concealed as 404, and the refusal also closes the connection.
            const denied = await host.fetch(url, { method, headers: { authorization: `Bearer ${pushOnly}` } }, "none");
            assert.equal(denied.status, 404, `${method} without messages:read`);
            assert.equal(denied.headers.get("connection"), "close", `${method} refusal closes the connection`);
            await denied.arrayBuffer();
            // Admitted: reaches the route, which finds no such group (an ordinary 404, kept alive).
            const admitted = await host.fetch(url, { method, headers: { authorization: `Bearer ${reader}` } }, "none");
            assert.equal(admitted.status, 404, `${method} with messages:read`);
            // A HEAD 404 closes its connection anyway, so only GET can show the difference.
            if (method === "GET") {
                assert.notEqual(admitted.headers.get("connection"), "close", "GET admitted request is not a refusal");
            }
            await admitted.arrayBuffer();
        }
    } finally {
        await host.close();
    }
});
