import { test, expect, E2E_LOCAL_AUTH_HEADERS } from "./renderer-bridge-fixture.mts";

/**
 * First-run smoke: the real daemon serves the real bundle; a fresh config means the app
 * opens on the setup walkthrough. Walk it to the end and land on the dashboard.
 *
 * This is the only test that exercises the layers TOGETHER: static serving, the
 * renderer session boundary, typed admin bridge, config persistence in
 * config.db, and the config-snapshot Socket.IO push (Finish flips the screen via that
 * socket event, or one reread if the event is late, not a page reload).
 */

test("first-run setup walkthrough completes and lands on the dashboard", async ({ page, request }) => {
    await page.goto("/");

    // Step 0 — intro.
    await expect(page.getByText("Welcome to Gator!")).toBeVisible();
    const next = page.getByRole("button", { name: "Next >" });
    await next.press("Enter");

    // Steps 1-2 — permissions, notifications (informational; Next is ungated).
    await next.press("Enter");
    await next.press("Enter");

    // Step 3 — connection: Next is gated on a saved password AND a chosen proxy service.
    await expect(page.getByText("Connection Setup")).toBeVisible();
    await expect(next).toBeDisabled();

    await page.getByLabel("Server Password", { exact: true }).fill("e2e-strong-password");
    await page.getByRole("button", { name: "Save password" }).press("Enter");
    const lanActivation = page.waitForResponse(
        response =>
            response.url().endsWith("/api/v1/admin/network/lan/activate") && response.request().method() === "POST"
    );
    await page.locator("#proxy_service").selectOption("lan-url");
    const lanResponse = await lanActivation;
    expect(lanResponse.status()).toBe(200);
    const lanEnvelope = (await lanResponse.json()) as {
        data: {
            success: boolean;
            serverAddress: string;
            proxyService: string;
            tunnelProvider: string;
            restartRequired: boolean;
        };
    };
    expect(lanEnvelope.data).toEqual({
        success: true,
        serverAddress: "http://192.168.50.12:1234",
        proxyService: "lan-url",
        tunnelProvider: "none",
        restartRequired: true
    });
    await expect(
        page.getByText("Restart Gator before other devices connect using this LAN URL.", { exact: true })
    ).toBeVisible();
    await expect(next).toBeEnabled();
    await next.press("Enter");

    // Step 4 — private API.
    await next.press("Enter");

    // Step 5 — finish. The screen flips when the daemon's config-snapshot event arrives
    // over the socket (setupState -> complete), or after one reread if that event is late,
    // not via any client-side navigation.
    await page.getByRole("button", { name: "Finish >" }).press("Enter");
    await expect(page.getByText("Server Information")).toBeVisible({ timeout: 15_000 });

    // Persistence: the authoritative setupState lives in config.db, so a fresh page load must
    // land straight on the dashboard, not the walkthrough.
    await page.reload();
    await expect(page.getByText("Server Information")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Welcome to Gator!")).not.toBeVisible();

    // Read the saved config as local admin from the test, not from the page: the dashboard's own
    // session may read only its config snapshot.
    const durableConfigResponse = await request.get("/api/v1/config", { headers: E2E_LOCAL_AUTH_HEADERS });
    expect(durableConfigResponse.ok()).toBe(true);
    const durableConfig = (await durableConfigResponse.json()) as { data: Record<string, unknown> };
    expect(durableConfig.data).toMatchObject({
        serverAddress: "http://192.168.50.12:1234",
        proxyService: "lan-url",
        tunnelProvider: "none"
    });
});
