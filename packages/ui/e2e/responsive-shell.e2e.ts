import {
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    test,
    type APIRequestContext,
    type Page
} from "./renderer-bridge-fixture.mts";
import { RCS_STATUS_DISABLED_FIXTURE } from "@bluebubbles/admin-contract";
import { UI_ROUTES } from "../src/app/linkManifest.mjs";

const SHELL_WIDTHS = [320, 390, 768, 900, 1440] as const;
const MOBILE_NAVIGATION_BREAKPOINT = 768;
type UiRouteId = (typeof UI_ROUTES)[number]["id"];
const ROUTE_HEADINGS = {
    home: "Server Information",
    contacts: "Contacts",
    devices: "Devices",
    rcs: "Google Messages (RCS)",
    notifications: "Notifications",
    alerts: /^Notifications \/ Alerts(?: \(\d+\))?$/,
    scheduledMessages: "Scheduled Messages",
    webhooks: "API",
    logs: "Logs & Debugging",
    guides: "Help Guides & FAQ",
    settings: "Settings"
} satisfies Record<UiRouteId, string | RegExp>;
const ROUTE_REPRESENTATIVE_CONTROLS = {
    home: { role: "button", name: "About server information" },
    contacts: { role: "button", name: "Manage" },
    devices: { role: "button", name: "Manage" },
    rcs: { role: "button", name: "Enable RCS bridge" },
    notifications: { role: "textbox", name: /^Contact subject/ },
    alerts: { role: "button", name: "Manage" },
    scheduledMessages: { role: "button", name: "Manage" },
    webhooks: { role: "button", name: "Download OpenAPI JSON" },
    logs: { role: "button", name: "Manage" },
    guides: { role: "link", name: "Installation Guide" },
    settings: { role: "combobox", name: "Connection Mode" }
} as const satisfies Record<UiRouteId, {
    role: "button" | "combobox" | "link" | "textbox";
    name: string | RegExp;
}>;

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

async function expectNoDocumentOverflow(page: Page, width: number): Promise<void> {
    const dimensions = await page.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: Math.max(
            document.documentElement.scrollWidth,
            document.body.scrollWidth
        )
    }));

    expect(
        dimensions.scrollWidth,
        `${width}px shell scrollWidth ${dimensions.scrollWidth}px exceeded clientWidth ${dimensions.clientWidth}px`
    ).toBeLessThanOrEqual(dimensions.clientWidth);
}

async function installDisabledRcsStatus(page: Page): Promise<void> {
    await page.route("**/api/v1/rcs/status", async route => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                status: 200,
                message: "Success",
                data: RCS_STATUS_DISABLED_FIXTURE
            })
        });
    });
}

test.beforeEach(async ({ request }) => {
    await setSetupComplete(request, true);
});

test.afterEach(async ({ request }) => {
    await setSetupComplete(request, false);
});

for (const width of SHELL_WIDTHS) {
    test(`${width}px routes avoid document overflow and expose representative focusable controls`, async ({
        page
    }) => {
        await page.setViewportSize({ width, height: 900 });
        await installDisabledRcsStatus(page);
        await page.goto("/#/does-not-exist");
        await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();

        await expectNoDocumentOverflow(page, width);

        const burger = page.getByRole("button", { name: "Open primary navigation" });
        const desktopNavigation = page.getByRole("navigation", { name: "Primary navigation" });
        // The connection badge beside "Gator": in the phone-width header, or in the sidebar.
        const connectionBadge = (width < MOBILE_NAVIGATION_BREAKPOINT ? page.getByRole("banner") : desktopNavigation)
            .getByRole("status");
        if (width < MOBILE_NAVIGATION_BREAKPOINT) {
            await expect(burger).toBeVisible();
            await expect(desktopNavigation).toBeHidden();
        } else {
            await expect(burger).toBeHidden();
            await expect(desktopNavigation).toBeVisible();
        }
        await expect(connectionBadge).toHaveText("Connected");
        await expect(connectionBadge).toBeInViewport({ ratio: 1 });
        await expectNoDocumentOverflow(page, width);

        const returnHome = page.getByRole("link", { name: "Return to Home" });
        await expect(returnHome).toBeVisible();
        await returnHome.focus();
        await expect(returnHome).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { level: 1, name: "Server Information" })).toBeVisible();

        for (const route of UI_ROUTES) {
            await page.goto(`/#${route.path}`);
            await expect(page.getByRole("heading", {
                level: 1,
                name: ROUTE_HEADINGS[route.id]
            })).toBeVisible();
            if (width < MOBILE_NAVIGATION_BREAKPOINT) {
                await expect(burger).toBeVisible();
                await expect(desktopNavigation).toBeHidden();
            } else {
                await expect(burger).toBeHidden();
                await expect(desktopNavigation).toBeVisible();
            }
            await expectNoDocumentOverflow(page, width);

            const representative = ROUTE_REPRESENTATIVE_CONTROLS[route.id];
            const control = page.getByRole(representative.role, { name: representative.name });
            await expect(control).toBeVisible();
            await control.focus();
            await expect(control).toBeFocused();
            await expectNoDocumentOverflow(page, width);
        }
    });
}

test("320px mobile drawer traps focus and Escape restores its persistent burger without navigating", async ({
    page
}) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto("/#/does-not-exist");
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();

    const burger = page.locator('button[aria-controls="mobile-primary-navigation"]');
    await expect(burger).toHaveAccessibleName("Open primary navigation");
    await burger.focus();
    await page.keyboard.press("Enter");
    await expect(burger).toHaveAttribute("aria-expanded", "true");
    await expect(burger).toHaveAccessibleName("Close primary navigation");

    const dialog = page.getByRole("dialog", { name: "Primary navigation" });
    await expect(dialog).toBeVisible();
    const closeButton = dialog.getByRole("button", { name: "Close primary navigation" });
    const navigation = dialog.getByRole("navigation", { name: "Primary navigation" });
    const settingsLink = navigation.getByRole("link", { name: "Settings" });
    await expect(closeButton).toBeFocused();

    await settingsLink.focus();
    await page.keyboard.press("Tab");
    await expect(closeButton).toBeFocused();

    await closeButton.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(settingsLink).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(burger).toBeFocused();
    await expect(burger).toHaveAttribute("aria-expanded", "false");
    await expect(burger).toHaveAccessibleName("Open primary navigation");
    await expect(page).toHaveURL(/\/#\/does-not-exist$/);
});

test("an open mobile drawer closes when the viewport crosses the desktop breakpoint", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto("/#/does-not-exist");
    await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();

    await page.getByRole("button", { name: "Open primary navigation" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Primary navigation" });
    await expect(dialog).toBeVisible();

    await page.setViewportSize({ width: MOBILE_NAVIGATION_BREAKPOINT, height: 900 });

    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open primary navigation" })).toBeHidden();
});

test("320px wide tables scroll inside their named keyboard region instead of the document", async ({ page }) => {
    const width = 320;
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/#/contacts");
    await expect(page.getByRole("heading", { level: 1, name: "Contacts" })).toBeVisible();

    const region = page.getByRole("region", { name: "Contacts table" });
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute("tabindex", "0");
    await expectNoDocumentOverflow(page, width);

    const dimensions = await region.evaluate(element => ({
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        scrollLeft: element.scrollLeft
    }));
    expect(dimensions.scrollWidth).toBeGreaterThan(dimensions.clientWidth);

    await region.focus();
    await expect(region).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => region.evaluate(element => element.scrollLeft))
        .toBeGreaterThan(dimensions.scrollLeft);
    await expectNoDocumentOverflow(page, width);
});
