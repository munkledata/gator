import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
    expect,
    expectUiSessionRefusal,
    test,
    type APIRequestContext,
    E2E_LOCAL_AUTH_HEADERS
} from "./renderer-bridge-fixture.mts";

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
    await setSetupComplete(request, true);
});

test.afterEach(async ({ request }) => {
    await setSetupComplete(request, false);
});

test("the ordinary renderer session cannot call a local-admin route directly", async ({ page }) => {
    await page.goto("/#/webhooks");
    // The page's own fetch carries only the dashboard's session, which may not read this route.
    expectUiSessionRefusal(page, "GET /api/v1/openapi.json");

    const result = await page.evaluate(async () => {
        const response = await fetch("/api/v1/openapi.json", { redirect: "error" });
        return { status: response.status, body: await response.json() as unknown };
    });

    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({
        status: 403,
        error: { type: "ui_session_forbidden" }
    });
});

test("typed OpenAPI bridge refuses a cross-origin redirect without a renderer-visible admin token", async ({
    page
}) => {
    const targetRequests: Array<{ method: string; localAuth?: string }> = [];
    const target = createServer((request, response) => {
        targetRequests.push({
            method: request.method ?? "UNKNOWN",
            ...(typeof request.headers["x-bbd-local-auth"] === "string"
                ? { localAuth: request.headers["x-bbd-local-auth"] }
                : {})
        });
        response.writeHead(200, {
            "Access-Control-Allow-Origin": "http://127.0.0.1:43110",
            "Access-Control-Allow-Headers": "x-bbd-local-auth",
            "Content-Type": "application/json"
        });
        response.end(JSON.stringify({ captured: true }));
    });
    target.listen(0, "127.0.0.1");
    await once(target, "listening");
    const targetAddress = target.address() as AddressInfo;
    const targetUrl = `http://127.0.0.1:${targetAddress.port}/capture`;
    let sourceRequestLocalAuth: string | undefined;

    try {
        await page.route("**/api/v1/openapi.json", async route => {
            sourceRequestLocalAuth = route.request().headers()["x-bbd-local-auth"];
            await route.fulfill({ status: 302, headers: { Location: targetUrl } });
        });

        await page.goto("/#/webhooks");
        const docs = page.getByRole("region", { name: "Local API documentation" });
        await expect(docs.getByRole("button", { name: "Download OpenAPI JSON" })).toBeVisible();
        await docs.getByRole("button", { name: "Download OpenAPI JSON" }).press("Enter");

        await expect(docs.getByRole("alert")).toHaveText(
            "The local API document could not be downloaded. Please try again."
        );
        // The browser-side bridge call itself contains no master credential. Playwright's
        // Node-side boundary normally injects one only after its exact allowlist check; this
        // deliberate redirect fixture intercepts the request before that injection point.
        expect(sourceRequestLocalAuth).toBeUndefined();
        await expect.poll(() => page.evaluate(() => {
            const currentWindow = window as typeof window & { bbShell?: Record<string, unknown> };
            return Object.hasOwn(currentWindow.bbShell ?? {}, "localAuth");
        })).toBe(false);
        expect(targetRequests).toEqual([]);
    } finally {
        await new Promise<void>((resolve, reject) => {
            target.close(error => error ? reject(error) : resolve());
        });
    }
});
