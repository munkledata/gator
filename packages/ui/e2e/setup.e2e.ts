import { test, expect } from "@playwright/test";

/**
 * First-run smoke: the real daemon serves the real bundle; a fresh config means the app
 * opens on the setup walkthrough. Walk it to the end and land on the dashboard.
 *
 * This is the only test that exercises the layers TOGETHER: static serving, the
 * local-trust auth header, the admin-command dispatcher, config persistence in
 * config.db, and the config-update Socket.IO push (Finish flips the screen via the
 * socket event, not a page reload).
 */

test.beforeEach(async ({ page }) => {
    // Mimic the Electron preload's contextBridge: the renderer presents the per-boot
    // local token; shell-owned channels (open Finder, ...) resolve as harmless no-ops.
    await page.addInitScript(() => {
        (window as unknown as { bbShell: unknown }).bbShell = {
            localAuth: "e2e-local-token",
            invoke: async () => ({})
        };
    });
});

test("first-run setup walkthrough completes and lands on the dashboard", async ({ page }) => {
    await page.goto("/");

    // Step 0 — intro.
    await expect(page.getByText("Welcome to Gator!")).toBeVisible();
    const next = page.getByRole("button", { name: "Next >" });
    await next.click();

    // Steps 1-2 — permissions, notifications (informational; Next is ungated).
    await next.click();
    await next.click();

    // Step 3 — connection: Next is gated on a saved password AND a chosen proxy service.
    await expect(page.getByText("Connection Setup")).toBeVisible();
    await expect(next).toBeDisabled();

    await page.locator("#password").fill("e2e-strong-password");
    await page.getByRole("button", { name: "Save password" }).click();
    await page.locator("#proxy_service").selectOption("lan-url");
    await expect(next).toBeEnabled();
    await next.click();

    // Step 4 — private API.
    await next.click();

    // Step 5 — finish. The screen flips when the daemon's config-update event arrives
    // over the socket (tutorial_is_done -> true), not via any client-side navigation.
    await page.getByRole("button", { name: "Finish >" }).click();
    await expect(page.getByText("Server Information")).toBeVisible({ timeout: 15_000 });

    // Persistence: tutorial_is_done lives in config.db now, so a fresh page load must
    // land straight on the dashboard, not the walkthrough.
    await page.reload();
    await expect(page.getByText("Server Information")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Welcome to Gator!")).not.toBeVisible();
});
