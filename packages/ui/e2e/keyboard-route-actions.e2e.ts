import {
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    recordedShellChannels,
    test,
    type APIRequestContext,
    type Locator,
    type Page
} from "./renderer-bridge-fixture.mts";

const PRIVATE_SERVER_ADDRESS = "http://127.0.0.1:43110";

async function updateConfig(request: APIRequestContext, data: Record<string, unknown>): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data
    });
    expect(response.ok()).toBe(true);
}

async function activate(target: Locator, key: "Enter" | "Space" = "Enter"): Promise<void> {
    await target.focus();
    await expect(target).toBeFocused();
    await target.press(key);
}

async function pressEscapeInPopover(page: Page, popover: Locator): Promise<void> {
    // Mantine popovers trap focus: the theme turns this on (src/theme.ts), and menus do it by
    // default. The trap moves focus into an opened popover on a zero-delay timer, and only the
    // popover listens for Escape. Its text can already count as visible before that timer runs; an
    // Escape sent then reaches the opener, and the popover stays open. A person's next key comes
    // long after the timer, so wait until focus is on or inside the popover.
    await expect.poll(() => popover.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
}

async function expectKeyboardPopover(page: Page, name: string, key: "Enter" | "Space" = "Enter"): Promise<void> {
    const trigger = page.getByRole("button", { name, exact: true });
    await activate(trigger, key);
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = page.locator('[role="dialog"]:visible');
    await expect(dialog).toHaveCount(1);
    await pressEscapeInPopover(page, dialog);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
}

async function chooseMenuItem(
    page: Page,
    triggerName: string,
    itemName: string,
    triggerKey: "Enter" | "Space" = "Enter"
): Promise<void> {
    const trigger = page.getByRole("button", { name: triggerName, exact: true });
    await activate(trigger, triggerKey);
    const item = page.getByRole("menuitem", { name: itemName, exact: true });
    await expect(item).toBeVisible();
    await item.press("Enter");
}

test.beforeEach(async ({ request }) => {
    await updateConfig(request, {
        setupState: "complete",
        serverAddress: PRIVATE_SERVER_ADDRESS
    });
});

test.afterEach(async ({ request }) => {
    await updateConfig(request, {
        setupState: "required",
        serverAddress: PRIVATE_SERVER_ADDRESS
    });
});

test("every remaining route information popover opens and returns focus from the keyboard", async ({ page }) => {
    const routes = [
        ["/#/", ["About iMessage highlights"]],
        ["/#/devices", ["About Android devices"]],
        ["/#/scheduled-messages", ["About scheduled messages"]],
        ["/#/webhooks", ["API information", "Webhook information"]],
        ["/#/logs", ["About log controls", "About debug logs", "About Messages app logs"]]
    ] as const;

    let useSpace = false;
    for (const [route, names] of routes) {
        await page.goto(route);
        await page.waitForLoadState("networkidle");
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        for (const name of names) {
            await expectKeyboardPopover(page, name, useSpace ? "Space" : "Enter");
            useSpace = !useSpace;
        }
    }
});

test("Home warning, QR form controls, validation, generation, cleanup, and focus are keyboard-operable", async ({
    context,
    page
}) => {
    const legacyPublicAddress = "http://keyboard-public.example.test";
    await page.route(/\/api\/v1\/config\/snapshot(?:\?.*)?$/, async route => {
        const response = await route.fetch();
        const envelope = (await response.json()) as {
            data?: {
                config?: Record<string, unknown>;
                [key: string]: unknown;
            };
            [key: string]: unknown;
        };
        await route.fulfill({
            response,
            json: {
                ...envelope,
                data: {
                    ...envelope.data,
                    config: {
                        ...envelope.data?.config,
                        serverAddress: legacyPublicAddress
                    }
                }
            }
        });
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: "http://127.0.0.1:43110"
    });
    await page.goto("/#/");
    await expect(page.getByText(legacyPublicAddress, { exact: true })).toBeVisible();

    await expectKeyboardPopover(page, "Show insecure connection warning", "Space");

    const opener = page.getByRole("button", { name: "Show QR Code" });
    await activate(opener, "Enter");
    const dialog = page.getByRole("dialog", { name: "QR Code" });
    await expect(dialog).toBeVisible();

    const password = dialog.getByLabel("Current server password", { exact: true });
    await expect(password).toBeVisible();
    const showPassword = dialog.getByRole("button", { name: "Show password" });
    await activate(showPassword, "Space");
    await expect(password).toHaveAttribute("type", "text");
    const hidePassword = dialog.getByRole("button", { name: "Hide password" });
    await activate(hidePassword, "Enter");
    await expect(password).toHaveAttribute("type", "password");

    const generate = dialog.getByRole("button", { name: "Generate QR code" });
    await activate(generate, "Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Enter your current server password to generate the QR code.");
    await expect(password).toBeFocused();

    await password.fill("e2e-only-password-never-sent");
    await activate(generate, "Space");
    await expect(dialog.getByRole("img", { name: "Server connection QR code" })).toBeVisible();
    await expect(dialog).toContainText("This QR code contains your server address and reusable password.");

    const closeQr = dialog.getByRole("button", { name: "Close QR code" });
    await expect(closeQr).toBeFocused();
    await activate(closeQr, "Space");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    await activate(opener, "Space");
    const reopened = page.getByRole("dialog", { name: "QR Code" });
    await expect(reopened.getByLabel("Current server password", { exact: true })).toHaveValue("");
    await expect(reopened.getByRole("img", { name: "Server connection QR code" })).toHaveCount(0);
    await pressEscapeInPopover(page, reopened);
    await expect(reopened).toBeHidden();
    await expect(opener).toBeFocused();
});

test("Home identity failure exposes a keyboard retry that replaces the failed state", async ({ page }) => {
    let identityReads = 0;
    await page.route("**/api/v1/system/identity", async route => {
        identityReads += 1;
        if (identityReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({
                    status: 503,
                    message: "Unavailable",
                    error: { message: "fixture identity read failed" }
                })
            });
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                status: 200,
                message: "Success",
                data: {
                    computerId: "keyboard-fixture-mac.local",
                    imessageAccount: { status: "not_detected" }
                }
            })
        });
    });

    await page.goto("/#/");
    await expect(page.getByRole("alert")).toHaveText("Could not load current server identity. Try again.");
    const retry = page.getByRole("button", { name: "Retry identity check" });
    await activate(retry, "Enter");
    await expect(page.getByText("keyboard-fixture-mac.local", { exact: true })).toBeVisible();
    await expect(page.getByText("Not detected", { exact: true })).toBeVisible();
    expect(identityReads).toBe(2);
});

test("Logs information, host actions, and every restart confirmation use keyboard input and the inert bridge", async ({
    context,
    page
}) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: "http://127.0.0.1:43110"
    });
    await page.goto("/#/logs");
    await expect(page.getByRole("heading", { name: "Logs & Debugging" })).toBeVisible();

    const showDebug = page.getByRole("checkbox", { name: "Show Debug Logs" });
    const showMessages = page.getByRole("checkbox", { name: "Show Messages App Logs" });
    await expect(showDebug).not.toBeChecked();
    await activate(showDebug, "Space");
    await expect(showDebug).toBeChecked();
    await expect(showMessages).not.toBeChecked();
    await activate(showMessages, "Space");
    await expect(showMessages).toBeChecked();

    await chooseMenuItem(page, "Manage", "Open Log Location", "Enter");
    await chooseMenuItem(page, "Manage", "Open App Location", "Space");
    await chooseMenuItem(page, "Manage", "Copy Binary Path", "Enter");
    await expect(page.getByText("Copied to clipboard!", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "/Applications/Gator.app/Contents/MacOS/Gator"
    );

    const restartActions = [
        ["Manage", "Restart Services", "full-restart"],
        ["Manage", "Full Restart", "full-restart"],
        ["Debug Actions", "Restart via Terminal", "restart-via-terminal"]
    ] as const;
    for (const [menu, item, channel] of restartActions) {
        await chooseMenuItem(page, menu, item, menu === "Manage" ? "Enter" : "Space");
        const dialog = page.getByRole("dialog", { name: "Are you sure?" });
        await expect(dialog).toBeVisible();
        const decline = dialog.getByRole("button", { name: "No" });
        const accept = dialog.getByRole("button", { name: "Yes" });
        await expect(decline).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(accept).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();
        await expect(page.getByRole("button", { name: menu, exact: true })).toBeFocused();
        expect((await recordedShellChannels(page)).at(-1)).toBe(channel);
    }

    expect(await recordedShellChannels(page)).toEqual([
        "open-log-location",
        "open-app-location",
        "get-binary-path",
        "full-restart",
        "full-restart",
        "restart-via-terminal"
    ]);
});
