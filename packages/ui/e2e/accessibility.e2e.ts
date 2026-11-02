import AxeBuilder from "@axe-core/playwright";
import {
    expect,
    test,
    type APIRequestContext,
    type Locator,
    type Page,
    E2E_LOCAL_AUTH_HEADERS,
    recordedShellChannels
} from "./renderer-bridge-fixture.mts";
import type { Result } from "axe-core";
import { UI_ROUTES } from "../src/app/linkManifest.mjs";

const WCAG_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"];
const ANIMATION_SETTLE_TIMEOUT_MS = 2_000;
const AUTHENTICATED_ROUTE_HEADINGS = {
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
} satisfies Record<(typeof UI_ROUTES)[number]["id"], string | RegExp>;

const ACTION_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    'input:not([disabled]):not([type="hidden"])',
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])'
].join(",");
const KEYBOARD_TARGET_MARKER = "data-gator-e2e-keyboard-target";
const COMMON_DASHBOARD_TARGETS = [
    "a:Skip to main content",
    "a:Home",
    "a:Contacts",
    "a:Android Devices",
    "a:Google Messages (RCS)",
    "a:Notifications",
    "a:Alerts",
    "a:Scheduled Messages",
    "a:API & Webhooks",
    "a:Debug & Logs",
    "a:Guides & Links",
    "a:Settings"
] as const;
const ROUTE_KEYBOARD_TARGETS = {
    home: [
        "button:About server information",
        "button:Refresh Messages helper status",
        "button:Refresh status",
        "region:Service status table",
        "button:Refresh matrix",
        "region:Capability matrix table",
        "button:About iMessage highlights",
        "select:Statistics timeframe"
    ],
    contacts: [
        "button:Manage",
        "button:Permissions",
        "button:About contacts",
        "input:Search contacts",
        "region:Contacts table"
    ],
    devices: [
        "button:Manage",
        "input:Device name",
        "button:Create Credential",
        "button:Refresh",
        "button:About Android devices"
    ],
    rcs: [],
    notifications: [
        "a:Google Cloud Console",
        "input:OAuth Client ID",
        'input:Client Secret (only for "Web application" clients)',
        "input:Firebase service account JSON",
        "input:Contact subject (mailto: or https:)",
        "button:Generate VAPID keys",
        "a:Learn more in the documentation →"
    ],
    alerts: ["button:Manage", "region:Notifications table"],
    scheduledMessages: ["button:Manage", "button:About scheduled messages"],
    webhooks: ["button:API information", "button:Download OpenAPI JSON", "button:Webhook information", "button:Manage"],
    logs: [
        "button:About log controls",
        "button:Manage",
        "button:Debug Actions",
        "input:Show Debug Logs",
        "button:About debug logs",
        "input:Show Messages App Logs",
        "button:About Messages app logs",
        "region:Logs table"
    ],
    guides: ["a:Installation Guide", "a:Documentation & User Guide", "a:FAQ"],
    settings: [
        "button:About connection settings",
        "select:Connection Mode",
        "button:Copy address",
        "input:Server Password",
        "button:Show password",
        "button:Save password",
        "button:Generate secure password",
        "input:Local Port",
        "button:Save port",
        "button:TLS / HTTPS +",
        "button:Refresh Messages helper status",
        "button:Refresh legacy Private API requirements",
        "button:How to fix Legacy all-purpose Messages mode available",
        "button:How to fix Legacy all-purpose Private API mode enabled",
        "button:How to fix Legacy all-purpose Messages transport connected",
        "button:Refresh legacy Private API status",
        "input:Open Find My on Startup",
        "a:findmy-key-extractor",
        "input:Keep macOS Awake",
        "button:Refresh live keep-awake status",
        "select:Auto Start Method",
        "button:Refresh Auto Start status",
        "button:Apply saved preference",
        "input:Start Minimized",
        "input:Hide Dock Icon",
        "switch:Automatically back up messages and attachments",
        "input:Restored iMessage features",
        "input:Apple spam screening",
        "button:Refresh macOS permissions",
        "button:Open Full Disk Access settings",
        "button:Open Accessibility settings",
        "button:Open Contacts settings",
        "button:Open Automation settings",
        "button:Open Notifications settings",
        "button:How to fix Full Disk Access",
        "button:How to fix Accessibility",
        "button:How to fix Contacts",
        "button:Refresh attachment cache information",
        "button:Clear attachment cache",
        "button:Reset Tutorial",
        "button:Reset App",
        "button:Erase All Local Gator Data"
    ]
} as const satisfies Record<(typeof UI_ROUTES)[number]["id"], readonly string[]>;

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

function violationSummary(violations: Result[]): string {
    return violations
        .map(violation => {
            const targets = violation.nodes.flatMap(node => node.target.map(target => String(target))).join(", ");
            return `${violation.id} (${violation.impact ?? "unknown"}): ${violation.help}; targets: ${targets}`;
        })
        .join("\n");
}

async function expectNoWcagAAViolations(page: Page): Promise<void> {
    // Axe includes transition opacity when it computes effective colors. Snapshot and settle only
    // finite entrance/exit effects so popovers are measured in their stable state; continuous
    // loading indicators remain excluded and cannot hang the accessibility run.
    await page.evaluate(async timeoutMs => {
        const finiteAnimations = document.getAnimations().filter(animation => {
            const endTime = animation.effect?.getComputedTiming().endTime;
            return (
                (animation.playState === "running" || animation.pending) &&
                typeof endTime === "number" &&
                Number.isFinite(endTime)
            );
        });

        if (finiteAnimations.length > 0) {
            let timeoutId: number | undefined;
            const timeout = new Promise<never>((_resolve, reject) => {
                timeoutId = window.setTimeout(() => {
                    reject(new Error(`Finite animations did not settle within ${timeoutMs} ms`));
                }, timeoutMs);
            });
            try {
                await Promise.race([
                    Promise.allSettled(finiteAnimations.map(animation => animation.finished)),
                    timeout
                ]);
            } finally {
                if (timeoutId !== undefined) {
                    window.clearTimeout(timeoutId);
                }
            }
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }, ANIMATION_SETTLE_TIMEOUT_MS);
    const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
    expect(results.violations, violationSummary(results.violations)).toEqual([]);
}

async function expectRouteReady(page: Page): Promise<void> {
    // Hash navigation mounts the next screen without a document load. Wait for its initial
    // requests and every named busy region to settle before axe inspects the rendered state.
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

async function expectDisclosureReady(disclosure: Locator): Promise<void> {
    await expect(disclosure).toBeVisible();
    await expect(disclosure).toHaveCSS("opacity", "1");
}

async function activateWithKeyboard(page: Page, target: Locator, key: "Enter" | "Space" = "Enter"): Promise<void> {
    await target.focus();
    await expect(target).toBeFocused();
    await page.keyboard.press(key);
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

async function markVisibleKeyboardTargets(page: Page): Promise<string[]> {
    return page.locator(ACTION_SELECTOR).evaluateAll((elements, marker) => {
        const hasVisibleRect = (candidate: Element): boolean => {
            const style = getComputedStyle(candidate);
            const rect = candidate.getBoundingClientRect();
            if (style.display === "none" || style.visibility === "hidden" || rect.width <= 0 || rect.height <= 0) {
                return false;
            }
            let visibleRect = rect;
            for (
                let ancestor = candidate.parentElement;
                ancestor && ancestor !== document.body;
                ancestor = ancestor.parentElement
            ) {
                const ancestorStyle = getComputedStyle(ancestor);
                if (
                    ancestor.hidden ||
                    ancestor.inert ||
                    ancestor.getAttribute("aria-hidden") === "true" ||
                    ancestorStyle.display === "none" ||
                    ancestorStyle.visibility === "hidden"
                ) {
                    return false;
                }
                const clipsX = ancestorStyle.overflowX === "hidden" || ancestorStyle.overflowX === "clip";
                const clipsY = ancestorStyle.overflowY === "hidden" || ancestorStyle.overflowY === "clip";
                if (!clipsX && !clipsY) continue;
                const ancestorRect = ancestor.getBoundingClientRect();
                const left = clipsX ? Math.max(visibleRect.left, ancestorRect.left) : visibleRect.left;
                const right = clipsX ? Math.min(visibleRect.right, ancestorRect.right) : visibleRect.right;
                const top = clipsY ? Math.max(visibleRect.top, ancestorRect.top) : visibleRect.top;
                const bottom = clipsY ? Math.min(visibleRect.bottom, ancestorRect.bottom) : visibleRect.bottom;
                if (right <= left || bottom <= top) return false;
                visibleRect = new DOMRect(left, top, right - left, bottom - top);
            }
            return true;
        };
        const visible = elements.filter(element => {
            const style = getComputedStyle(element);
            if (
                (element instanceof HTMLElement && element.hidden) ||
                element.closest('[inert], [aria-hidden="true"]') ||
                style.display === "none" ||
                style.visibility === "hidden"
            ) {
                return false;
            }
            if (hasVisibleRect(element)) return true;
            return (
                element instanceof HTMLInputElement && [...(element.labels ?? [])].some(label => hasVisibleRect(label))
            );
        });
        return visible.map((element, index) => {
            element.setAttribute(marker, String(index));
            const html = element as HTMLElement;
            const input = element as HTMLInputElement;
            const role = element.getAttribute("role") ?? element.tagName.toLowerCase();
            const labelledBy = element
                .getAttribute("aria-labelledby")
                ?.split(/\s+/)
                .map(id => document.getElementById(id)?.textContent ?? "")
                .join(" ");
            const name =
                element.getAttribute("aria-label") ??
                labelledBy ??
                element.getAttribute("title") ??
                input.labels?.[0]?.textContent ??
                html.innerText ??
                input.value ??
                "";
            return `${role}:${name.replace(/\s+/g, " ").trim()}`;
        });
    }, KEYBOARD_TARGET_MARKER);
}

async function focusedKeyboardTarget(page: Page): Promise<{
    key: string;
    focusVisible: boolean;
    hasVisibleIndicator: boolean;
    visualSignature: string;
}> {
    return page.evaluate(() => {
        const element = document.activeElement;
        if (!(element instanceof HTMLElement)) {
            return { key: "", focusVisible: false, hasVisibleIndicator: false, visualSignature: "" };
        }
        const input = element as HTMLInputElement;
        const role = element.getAttribute("role") ?? element.tagName.toLowerCase();
        const labelledBy = element
            .getAttribute("aria-labelledby")
            ?.split(/\s+/)
            .map(id => document.getElementById(id)?.textContent ?? "")
            .join(" ");
        const name =
            element.getAttribute("aria-label") ??
            labelledBy ??
            element.getAttribute("title") ??
            input.labels?.[0]?.textContent ??
            element.innerText ??
            input.value ??
            "";
        const styledElements = [element, element.parentElement, element.nextElementSibling].filter(
            (candidate): candidate is HTMLElement => candidate instanceof HTMLElement
        );
        const styles = styledElements.map(candidate => getComputedStyle(candidate));
        const visualSignature = styles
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
            .join("||");
        return {
            key: `${role}:${name.replace(/\s+/g, " ").trim()}`,
            focusVisible: element.matches(":focus-visible"),
            hasVisibleIndicator: styles.some(
                style =>
                    (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) ||
                    style.boxShadow !== "none"
            ),
            visualSignature
        };
    });
}

async function keyboardTargetVisualSignature(page: Page, index: number): Promise<string> {
    return page.locator(`[${KEYBOARD_TARGET_MARKER}="${index}"]`).evaluate(element => {
        const styledElements = [element, element.parentElement, element.nextElementSibling].filter(
            (candidate): candidate is HTMLElement => candidate instanceof HTMLElement
        );
        const styles = styledElements.map(candidate => getComputedStyle(candidate));
        return styles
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
            .join("||");
    });
}

async function expectNaturalKeyboardOrder(page: Page, expected: readonly string[]): Promise<void> {
    expect(await markVisibleKeyboardTargets(page)).toEqual(expected);
    await page.evaluate(() => {
        document.body.tabIndex = -1;
        document.body.focus({ preventScroll: true });
    });

    for (const [index, key] of expected.entries()) {
        const unfocusedSignature = await keyboardTargetVisualSignature(page, index);
        await page.keyboard.press("Tab");
        const focused = await focusedKeyboardTarget(page);
        expect(focused.key).toBe(key);
        expect(focused.focusVisible, `${key} must match :focus-visible`).toBe(true);
        expect(
            focused.hasVisibleIndicator || focused.visualSignature !== unfocusedSignature,
            `${key} must draw an outline/shadow or change a computed visual style`
        ).toBe(true);
    }
    for (let index = expected.length - 2; index >= 0; index -= 1) {
        await page.keyboard.press("Shift+Tab");
        expect((await focusedKeyboardTarget(page)).key).toBe(expected[index]);
    }
}

test.afterEach(async ({ request }) => {
    await setSetupComplete(request, false);
});

for (const route of UI_ROUTES) {
    test(`all ${route.label} actions have a frozen natural keyboard path and visible focus`, async ({
        page,
        request
    }) => {
        await setSetupComplete(request, true);
        await page.goto(`/#${route.path}`);
        await expect(
            page.getByRole("heading", {
                level: 1,
                name: AUTHENTICATED_ROUTE_HEADINGS[route.id]
            })
        ).toBeVisible();
        await expectRouteReady(page);

        if (route.id === "rcs") {
            await expect(page.getByRole("alert", { name: "RCS is unavailable on this build" })).toBeVisible();
        }
        if (route.id === "notifications") {
            await expect(page.getByRole("button", { name: "Save client" })).toBeDisabled();
        }
        if (route.id === "alerts") {
            await page.getByRole("button", { name: "Manage" }).press("Enter");
            await expect(page.getByRole("menuitem", { name: "Clear Alerts" })).toBeDisabled();
            await expect(page.getByRole("menuitem", { name: "Mark All as Read" })).toBeDisabled();
            await pressEscapeInPopover(page, page.getByRole("menu", { name: "Manage" }));
        }
        if (route.id === "settings") {
            await expect(page.getByRole("checkbox", { name: "Legacy all-purpose Messages API" })).toBeDisabled();
            await expect(page.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" })).toBeDisabled();
        }

        const expected = [...COMMON_DASHBOARD_TARGETS, ...ROUTE_KEYBOARD_TARGETS[route.id]];
        await expectNaturalKeyboardOrder(page, expected);
    });
}

test("Settings runtime, host, and destructive actions produce observable keyboard results", async ({
    page,
    request
}) => {
    await setSetupComplete(request, true);
    await page.goto("/#/settings");
    await expectRouteReady(page);

    const permissionRegion = page.getByRole("region", { name: "macOS Permissions" });
    const permissionRefresh = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/system/permissions"
    );
    await activateWithKeyboard(
        page,
        permissionRegion.getByRole("button", { name: "Refresh macOS permissions" }),
        "Enter"
    );
    expect((await permissionRefresh).ok()).toBe(true);
    await expect(permissionRegion).toHaveAttribute("aria-busy", "false");

    const permissionHelp = permissionRegion.getByRole("button", { name: "How to fix Full Disk Access" });
    await activateWithKeyboard(page, permissionHelp, "Space");
    const permissionHelpText = page.getByText("Review this permission in System Settings.");
    await expect(permissionHelpText).toBeVisible();
    await pressEscapeInPopover(page, page.getByRole("dialog", { name: "How to fix Full Disk Access" }));
    await expect(permissionHelpText).toBeHidden();
    await expect(permissionHelp).toBeFocused();

    const privateRequirementsRegion = page.getByRole("region", { name: "Legacy Private API Requirements" });
    const requirementsRefresh = page.waitForResponse(
        response =>
            response.request().method() === "GET" &&
            new URL(response.url()).pathname === "/api/v1/private-api/requirements"
    );
    await activateWithKeyboard(
        page,
        privateRequirementsRegion.getByRole("button", { name: "Refresh legacy Private API requirements" }),
        "Space"
    );
    expect((await requirementsRefresh).ok()).toBe(true);
    await expect(privateRequirementsRegion).toHaveAttribute("aria-busy", "false");

    const privateHelp = privateRequirementsRegion.getByRole("button", {
        name: "How to fix Legacy all-purpose Messages mode available"
    });
    await activateWithKeyboard(page, privateHelp, "Enter");
    const privateHelpText = page.getByText(
        /legacy all-purpose mode stays retired.*reviewed Messages helper exposes only separately approved features/i
    );
    await expect(privateHelpText).toBeVisible();
    await pressEscapeInPopover(
        page,
        page.getByRole("dialog", { name: "How to fix Legacy all-purpose Messages mode available" })
    );
    await expect(privateHelpText).toBeHidden();
    await expect(privateHelp).toBeFocused();

    const privateStatusRefresh = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/private-api/status"
    );
    await activateWithKeyboard(page, page.getByRole("button", { name: "Refresh legacy Private API status" }));
    expect((await privateStatusRefresh).ok()).toBe(true);
    await expect(page.getByRole("region", { name: "Legacy Private API Status", exact: true }))
        .toHaveAttribute("aria-busy", "false");

    const cacheRegion = page.getByRole("region", { name: "RCS Attachment Cache" });
    const cacheRefresh = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/cache/attachments"
    );
    await activateWithKeyboard(
        page,
        cacheRegion.getByRole("button", { name: "Refresh attachment cache information" }),
        "Enter"
    );
    expect((await cacheRefresh).ok()).toBe(true);
    await expect(cacheRegion).toHaveAttribute("aria-busy", "false");

    const cacheClear = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/v1/cache/attachments/clear"
    );
    await activateWithKeyboard(page, cacheRegion.getByRole("button", { name: "Clear attachment cache" }), "Space");
    expect((await cacheClear).ok()).toBe(true);
    await expect(page.getByText(/Cleared \d+ cached RCS attachment\(s\)\./)).toBeVisible();

    const tlsDisclosure = page.getByRole("button", { name: "TLS / HTTPS" });
    await activateWithKeyboard(page, tlsDisclosure, "Enter");
    await expect(tlsDisclosure).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("switch", { name: "Serve HTTPS (TLS) for remote clients" })).toBeFocused();
    await page.keyboard.press("Tab");
    const tlsRefresh = page.getByRole("button", { name: "Refresh", exact: true });
    await expect(tlsRefresh).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByRole("region", { name: "HTTPS runtime status" })).toHaveAttribute("aria-busy", "false");
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("switch", { name: "Serve HTTPS (TLS) for remote clients" })).toBeFocused();

    const hostActions = [
        ["Open Full Disk Access settings", "Enter"],
        ["Open Accessibility settings", "Space"],
        ["Open Contacts settings", "Enter"],
        ["Open Automation settings", "Space"],
        ["Open Notifications settings", "Enter"]
    ] as const;
    for (const [name, key] of hostActions) {
        const action = page.getByRole("button", { name });
        await activateWithKeyboard(page, action, key);
        await expect(action).toBeEnabled();
    }
    expect(await recordedShellChannels(page)).toEqual([
        "open-fulldisk-preferences",
        "open-accessibility-preferences",
        "open-contacts-preferences",
        "open-automation-preferences",
        "open-notification-preferences"
    ]);

    for (const [name, key] of [
        ["Reset Tutorial", "Enter"],
        ["Reset App", "Space"],
        ["Erase All Local Gator Data", "Enter"]
    ] as const) {
        const opener = page.getByRole("button", { name });
        await activateWithKeyboard(page, opener, key);
        const dialog = page.getByRole("dialog", { name: "Are you sure?" });
        await expectDisclosureReady(dialog);
        const cancel = dialog.getByRole("button", { name: "No" });
        await expect(cancel).toBeVisible();
        await activateWithKeyboard(page, cancel, "Space");
        await expect(dialog).toBeHidden();
        await expect(opener).toBeFocused();
    }
});

test("setup welcome page has no automatically detectable WCAG A/AA violations", async ({ page, request }) => {
    await setSetupComplete(request, false);
    await page.goto("/");
    await expect(page.getByText("Welcome to Gator!")).toBeVisible();

    await expectNoWcagAAViolations(page);
});

test("animation settling reports a focused timeout instead of consuming the whole run", async ({ page }) => {
    await page.setContent("<main>Animation timeout fixture</main>");
    await page.evaluate(() => {
        document.body.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 60_000 });
    });

    await expect(expectNoWcagAAViolations(page)).rejects.toThrow(
        `Finite animations did not settle within ${ANIMATION_SETTLE_TIMEOUT_MS} ms`
    );
});

test("authenticated dashboard shell has no automatically detectable WCAG A/AA violations", async ({
    page,
    request
}) => {
    await setSetupComplete(request, true);
    await page.goto("/");
    await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
    await expect(page.getByText("Server Information")).toBeVisible();

    await expectNoWcagAAViolations(page);
});

test("authenticated dashboard navigation reaches and scans every major screen in keyboard order", async ({
    page,
    request
}) => {
    await setSetupComplete(request, true);
    await page.goto("/");

    const navigation = page.getByRole("navigation", { name: "Primary navigation" });
    await expect(navigation).toBeVisible();
    const firstRoute = UI_ROUTES[0];
    if (!firstRoute) throw new Error("The reviewed navigation inventory must not be empty");
    const firstLink = navigation.getByRole("link", { name: firstRoute.label, exact: true });
    await firstLink.focus();

    for (const [index, route] of UI_ROUTES.entries()) {
        const link = navigation.getByRole("link", { name: route.label, exact: true });
        await expect(link).toBeFocused();
        await page.keyboard.press("Enter");

        await expect(link).toHaveAttribute("aria-current", "page");
        await expect(
            page.getByRole("heading", {
                level: 1,
                name: AUTHENTICATED_ROUTE_HEADINGS[route.id]
            })
        ).toBeVisible();
        await expectRouteReady(page);
        await expectNoWcagAAViolations(page);

        const nextRoute = UI_ROUTES[index + 1];
        if (nextRoute) {
            await page.keyboard.press("Tab");
            await expect(
                navigation.getByRole("link", {
                    name: nextRoute.label,
                    exact: true
                })
            ).toBeFocused();
        }
    }
});

test("representative dashboard actions, disclosures, and menus work without pointer input", async ({
    context,
    page,
    request
}) => {
    await setSetupComplete(request, true);
    const savedAddress = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { serverAddress: "https://keyboard.example.test" }
    });
    expect(savedAddress.ok()).toBe(true);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: "http://127.0.0.1:43110"
    });
    await page.goto("/");

    const copyAddress = page.getByRole("button", { name: "Copy Address" });
    await activateWithKeyboard(page, copyAddress, "Space");
    await expect(page.getByText("Copied to clipboard!", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("https://keyboard.example.test");

    const serverInformation = page.getByRole("button", { name: "About server information" });
    await activateWithKeyboard(page, serverInformation);
    const serverInformationDialog = page.getByRole("dialog", { name: "About server information" });
    await expectDisclosureReady(serverInformationDialog);
    await expect(serverInformation).toHaveAttribute("aria-expanded", "true");
    await expectNoWcagAAViolations(page);
    await page.keyboard.press("Escape");
    await expect(serverInformationDialog).toBeHidden();
    await expect(serverInformation).toHaveAttribute("aria-expanded", "false");

    const qrCode = page.getByRole("button", { name: "Show QR Code" });
    await activateWithKeyboard(page, qrCode, "Space");
    const qrCodeDialog = page.getByRole("dialog", { name: "QR Code" });
    await expectDisclosureReady(qrCodeDialog);
    await expectNoWcagAAViolations(page);
    await page.keyboard.press("Escape");
    await expect(qrCodeDialog).toBeHidden();
    await expect(qrCode).toBeFocused();

    const navigation = page.getByRole("navigation", { name: "Primary navigation" });
    await activateWithKeyboard(page, navigation.getByRole("link", { name: "Contacts", exact: true }));
    await expect(page.getByRole("heading", { level: 1, name: "Contacts" })).toBeVisible();
    const contactsInformation = page.getByRole("button", { name: "About contacts" });
    await activateWithKeyboard(page, contactsInformation, "Space");
    const contactsInformationDialog = page.getByRole("dialog", { name: "About contacts" });
    await expectDisclosureReady(contactsInformationDialog);
    await expectNoWcagAAViolations(page);
    await page.keyboard.press("Escape");
    await expect(contactsInformationDialog).toBeHidden();
    await expect(contactsInformation).toHaveAttribute("aria-expanded", "false");

    await activateWithKeyboard(page, navigation.getByRole("link", { name: "Android Devices", exact: true }));
    await expect(page.getByRole("heading", { level: 1, name: "Devices" })).toBeVisible();
    const manageDevices = page.getByRole("button", { name: "Manage" });
    await activateWithKeyboard(page, manageDevices, "Space");
    const manageMenu = page.getByRole("menu", { name: "Manage" });
    await expect(page.getByRole("menuitem", { name: "Refresh Devices" })).toBeFocused();
    await expectDisclosureReady(manageMenu);
    await expectNoWcagAAViolations(page);
    await page.keyboard.press("Escape");
    await expect(manageDevices).toHaveAttribute("aria-expanded", "false");
    await expect(manageMenu).toBeHidden();
    await expect(manageDevices).toBeFocused();

    await activateWithKeyboard(page, navigation.getByRole("link", { name: "Settings", exact: true }));
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    const connectionInformation = page.getByRole("button", { name: "About connection settings" });
    await activateWithKeyboard(page, connectionInformation);
    const connectionInformationDialog = page.getByRole("dialog", { name: "About connection settings" });
    await expectDisclosureReady(connectionInformationDialog);
    await expectNoWcagAAViolations(page);
    await page.keyboard.press("Escape");
    await expect(connectionInformationDialog).toBeHidden();
    await expect(connectionInformation).toHaveAttribute("aria-expanded", "false");
    await expect(connectionInformation).toBeFocused();
});

test("forced colors preserves a visible hovered menu item", async ({ page, request }) => {
    await setSetupComplete(request, true);
    await page.emulateMedia({ forcedColors: "active" });
    await page.goto("/#/devices");
    await expect(page.getByRole("heading", { level: 1, name: "Devices" })).toBeVisible();

    await page.getByRole("button", { name: "Manage" }).click();
    const hoveredItem = page.getByRole("menuitem", { name: "Refresh Devices" });
    const unhoveredItem = page.getByRole("menuitem", { name: "Send Test Notification" });
    await hoveredItem.hover();

    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
    await expect.poll(async () => Promise.all([hoveredItem, unhoveredItem].map(locator => (
        locator.evaluate(element => {
            const style = getComputedStyle(element);
            return {
                backgroundColor: style.backgroundColor,
                outlineColor: style.outlineColor,
                outlineStyle: style.outlineStyle,
                outlineWidth: style.outlineWidth
            };
        })
    )))).toEqual([
        expect.objectContaining({ outlineStyle: "solid", outlineWidth: "2px" }),
        expect.objectContaining({ outlineStyle: "none" })
    ]);
    const hoveredColors = await hoveredItem.evaluate(element => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, outline: style.outlineColor };
    });
    expect(hoveredColors.outline).not.toBe(hoveredColors.background);
});

test("walkthrough controls support an exact keyboard navigation sequence", async ({ page, request }) => {
    await setSetupComplete(request, false);
    await page.goto("/");
    await expect(page.getByText("Welcome to Gator!")).toBeVisible();

    const next = page.getByRole("button", { name: "Next >" });
    await next.focus();
    await page.keyboard.press("Enter");
    const permissionsHeading = page.getByRole("heading", { level: 1, name: "Permissions" });
    await expect(permissionsHeading).toBeFocused();

    // The new step heading deliberately receives focus. Walk forward through the step's real
    // controls to prove that the fixed footer remains reachable without pointer input.
    const back = page.getByRole("button", { name: "< Back" });
    for (
        let attempt = 0;
        attempt < 20 && !(await back.evaluate(element => element === document.activeElement));
        attempt += 1
    ) {
        await page.keyboard.press("Tab");
    }
    await expect(back).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.getByText("Welcome to Gator!")).toBeVisible();

    // Start a deterministic natural tab walk from the first resource. The progress indicator is
    // intentionally not focusable; subsequent Tabs visit each useful resource, then Next.
    const resources = ["Installation Guide", "Documentation & User Guide", "FAQ"];
    await page.getByRole("link", { name: resources[0] }).focus();
    await expect(page.getByRole("link", { name: resources[0] })).toBeFocused();
    for (const resource of resources.slice(1)) {
        await page.keyboard.press("Tab");
        await expect(page.getByRole("link", { name: resource })).toBeFocused();
    }
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Permissions", { exact: true })).toBeVisible();
});
