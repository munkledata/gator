import {
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    test,
    type APIRequestContext,
    type BrowserContext,
    type Locator,
    type Page
} from "./renderer-bridge-fixture.mts";
import { EXTERNAL_UI_LINKS } from "../src/app/linkManifest.mjs";

const externalLinks = [
    {
        route: "/#/guides",
        name: "Installation Guide",
        href: EXTERNAL_UI_LINKS.blueBubblesInstall
    },
    {
        route: "/#/guides",
        name: "Documentation & User Guide",
        href: EXTERNAL_UI_LINKS.blueBubblesDocs
    },
    {
        route: "/#/guides",
        name: "FAQ",
        href: EXTERNAL_UI_LINKS.blueBubblesFaq
    },
    {
        route: "/#/guides",
        name: "BlueBubbles Web",
        href: EXTERNAL_UI_LINKS.blueBubblesWeb
    },
    {
        route: "/#/notifications",
        name: "Google Cloud Console",
        href: EXTERNAL_UI_LINKS.googleCloudCredentials
    },
    {
        route: "/#/notifications",
        name: "Learn more in the documentation →",
        href: EXTERNAL_UI_LINKS.blueBubblesDocs
    },
    {
        route: "/#/settings",
        name: "findmy-key-extractor",
        href: EXTERNAL_UI_LINKS.findMyKeyExtractor
    }
] as const;

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

async function focusAppearance(target: Locator): Promise<{
    focusVisible: boolean;
    hasVisibleIndicator: boolean;
    signature: string;
}> {
    return target.evaluate(element => {
        const styledElements = [element, element.parentElement, element.nextElementSibling].filter(
            (candidate): candidate is HTMLElement => candidate instanceof HTMLElement
        );
        const styles = styledElements.map(candidate => getComputedStyle(candidate));
        return {
            focusVisible: element.matches(":focus-visible"),
            hasVisibleIndicator: styles.some(
                style =>
                    (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) ||
                    style.boxShadow !== "none"
            ),
            signature: styles
                .map(style =>
                    [
                        style.outline,
                        style.boxShadow,
                        style.borderTopColor,
                        style.borderRightColor,
                        style.borderBottomColor,
                        style.borderLeftColor,
                        style.backgroundColor,
                        style.color,
                        style.getPropertyValue("--input-bd")
                    ].join("|")
                )
                .join("||")
        };
    });
}

async function tabToVisibleFocus(page: Page, target: Locator, maxTabs = 80): Promise<void> {
    await expect(target).toBeVisible();
    if (await target.evaluate(element => element === document.activeElement)) {
        await page.keyboard.press("Tab");
    }
    const unfocused = await focusAppearance(target);

    for (let attempt = 0; attempt < maxTabs; attempt += 1) {
        await page.keyboard.press("Tab");
        if (!(await target.evaluate(element => element === document.activeElement))) continue;

        const focused = await focusAppearance(target);
        expect(focused.focusVisible, "keyboard target must match :focus-visible").toBe(true);
        expect(
            focused.hasVisibleIndicator || focused.signature !== unfocused.signature,
            "keyboard target must draw an outline/shadow or change a computed visual style"
        ).toBe(true);
        return;
    }

    throw new Error(`Tab did not reach ${(await target.getAttribute("aria-label")) ?? (await target.textContent())}`);
}

async function installExternalNavigationInterceptor(context: BrowserContext): Promise<void> {
    await context.route(/^https:\/\//, async route => {
        await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "<!doctype html><title>Intercepted</title><h1>External navigation intercepted</h1>"
        });
    });
}

async function expectKeyboardPopup(page: Page, link: Locator, href: string): Promise<void> {
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("target", "_blank");
    await link.focus();
    await expect(link).toBeFocused();

    const popupPromise = page.waitForEvent("popup");
    await link.press("Enter");
    const popup = await popupPromise;
    await expect(popup).toHaveURL(href);
    await expect(popup.getByRole("heading", { name: "External navigation intercepted" })).toBeVisible();
    await popup.close();
}

test.beforeEach(async ({ request }) => {
    await setSetupComplete(request, true);
});

test.afterEach(async ({ request }) => {
    await setSetupComplete(request, false);
});

test("skip link moves keyboard focus to the main dashboard content", async ({ page }) => {
    await page.goto("/#/");
    await expect(page.getByRole("heading", { level: 1, name: "Server Information" })).toBeVisible();

    const skipLink = page.getByRole("link", { name: "Skip to main content" });
    await tabToVisibleFocus(page, skipLink);
    await skipLink.press("Enter");

    await expect(page.getByRole("main", { name: "Main content" })).toBeFocused();
});

test("mobile drawer close button works from the keyboard and returns focus to its opener", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto("/#/");
    await expect(page.getByRole("heading", { level: 1, name: "Server Information" })).toBeVisible();

    const opener = page.getByRole("button", { name: "Open primary navigation" });
    await tabToVisibleFocus(page, opener);
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Primary navigation" });
    await expect(dialog).toBeVisible();

    const close = dialog.getByRole("button", { name: "Close primary navigation" });
    await tabToVisibleFocus(page, close);
    await close.press("Space");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await expect(opener).toHaveAttribute("aria-expanded", "false");
});

test("blocking startup failure can be retried from the keyboard", async ({ page }) => {
    let configReads = 0;
    await page.route(/\/api\/v1\/config\/snapshot(?:\?.*)?$/, async route => {
        configReads += 1;
        if (configReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({
                    status: 503,
                    message: "Unavailable",
                    error: { message: "fixture configuration read failed" }
                })
            });
            return;
        }
        await route.fallback();
    });

    await page.goto("/#/");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Gator could not finish starting");
    await expect(alert).toContainText("Could not load the saved configuration");

    const retry = page.getByRole("button", { name: "Retry startup checks" });
    await tabToVisibleFocus(page, retry);
    await retry.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Server Information" })).toBeVisible();
    await expect(alert).toHaveCount(0);
    expect(configReads).toBe(2);
});

test("route chunk failure can reload the page from the keyboard", async ({ page }) => {
    let chunkRequests = 0;
    await page.route(/\/assets\/GuidesLayout-[^/?]+\.js(?:\?.*)?$/, async route => {
        chunkRequests += 1;
        if (chunkRequests === 1) {
            await route.abort("connectionfailed");
            return;
        }
        await route.fallback();
    });

    await page.goto("/#/guides");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Page failed to load");

    const reload = page.getByRole("button", { name: "Reload page" });
    await tabToVisibleFocus(page, reload);
    await reload.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Help Guides & FAQ" })).toBeVisible();
    expect(chunkRequests).toBe(2);
});

test("every reviewed external dashboard link opens from Enter without real network access", async ({
    context,
    page
}) => {
    expect([...new Set(externalLinks.map(link => link.href))].sort()).toEqual(Object.values(EXTERNAL_UI_LINKS).sort());
    await installExternalNavigationInterceptor(context);

    let currentRoute = "";
    for (const externalLink of externalLinks) {
        if (externalLink.route !== currentRoute) {
            currentRoute = externalLink.route;
            await page.goto(currentRoute);
            await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        }
        const link = page.getByRole("link", { name: externalLink.name, exact: true });
        await expectKeyboardPopup(page, link, externalLink.href);
    }
});

test("walkthrough retired Private API guidance is naturally keyboard reachable", async ({ page, request }) => {
    const configured = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            setupState: "required",
            password: "keyboard-walkthrough-password",
            proxyService: "lan-url",
            serverAddress: "http://192.168.50.12:1234"
        }
    });
    expect(configured.ok()).toBe(true);
    await page.goto("/");

    const setupSkip = page.getByRole("link", { name: "Skip to setup content" });
    await tabToVisibleFocus(page, setupSkip);
    await setupSkip.press("Enter");
    await expect(page.getByRole("main", { name: "Setup content" })).toBeFocused();

    for (const heading of ["Permissions", "Notifications", "Connection Setup"]) {
        const next = page.getByRole("button", { name: "Next >" });
        await expect(next).toBeEnabled();
        await tabToVisibleFocus(page, next);
        await next.press("Enter");
        await expect(page.getByRole("heading", { level: 1, name: heading })).toBeFocused();
    }

    const password = page.getByLabel("Server Password", { exact: true });
    await password.fill("keyboard-walkthrough-password-confirmed");
    const saved = page.waitForResponse(response => {
        if (response.request().method() !== "POST" || new URL(response.url()).pathname !== "/api/v1/admin/config") {
            return false;
        }
        const body = response.request().postDataJSON() as Record<string, unknown>;
        return body.password === "keyboard-walkthrough-password-confirmed";
    });
    await password.press("Enter");
    expect((await saved).ok()).toBe(true);

    const connectionNext = page.getByRole("button", { name: "Next >" });
    await expect(connectionNext).toBeEnabled();
    await tabToVisibleFocus(page, connectionNext);
    await connectionNext.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Legacy Private API Mode" })).toBeFocused();
    await expect(
        page.getByText(/does include one reviewed Messages helper, limited to separately approved features/)
    ).toBeVisible();
    await expect(page.getByRole("link", { name: /Private API Documentation/i })).toHaveCount(0);

    const privateApiNext = page.getByRole("button", { name: "Next >" });
    await tabToVisibleFocus(page, privateApiNext);
    await privateApiNext.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Setup Complete!" })).toBeFocused();
});
