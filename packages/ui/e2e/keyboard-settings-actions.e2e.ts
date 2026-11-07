import type { Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
    E2E_DAEMON_ORIGIN,
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    recordedShellChannels,
    test,
    type APIRequestContext,
    type APIResponse,
    type Locator,
    type Page,
    type Request,
    type Response
} from "./renderer-bridge-fixture.mts";

const BASELINE_PASSWORD = "e2e-settings-baseline-password";
const SAVED_PASSWORD = "e2e-settings-temporary-password";
const DYNAMIC_ADDRESS = "https://keyboard-settings.example.test:1234";

async function updateConfig(request: APIRequestContext, data: Record<string, unknown>): Promise<APIResponse> {
    return request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data
    });
}

async function resetSettingsConfig(request: APIRequestContext, setupComplete: boolean): Promise<void> {
    const response = await updateConfig(request, {
        setupState: setupComplete ? "complete" : "required",
        password: BASELINE_PASSWORD,
        socketPort: 1234,
        proxyService: "lan-url",
        tunnelProvider: "none",
        serverAddress: "http://192.168.50.12:1234",
        cloudflareDdnsEnabled: false,
        cloudflareDdnsApiToken: "",
        cloudflareDdnsRecord: "",
        cloudflareDdnsZone: "",
        cloudflareDdnsProxied: false,
        cloudflareDdnsIntervalSeconds: 300,
        tlsEnabled: false,
        tlsMode: "self-signed",
        tlsPort: 1235,
        tlsDomain: "",
        acmeEmail: "",
        acmeStaging: false,
        tlsCertPath: "",
        tlsKeyPath: "",
        enablePrivateApi: false,
        enableFtPrivateApi: false,
        autoCaffeinate: false,
        autoStartMethod: "unset",
        openFindmyOnStartup: false,
        startMinimized: false,
        hideDockIcon: false,
        messageBackupEnabled: false,
        messageBackupDestinationType: "folder",
        messageBackupFolderPath: ""
    });
    expect(response.ok()).toBe(true);
}

function requestPath(value: Request | Response | APIResponse): string {
    return new URL(value.url()).pathname;
}

function isConfigWrite(response: Response, key: string, value: unknown): boolean {
    const request = response.request();
    if (request.method() !== "POST" || requestPath(request) !== "/api/v1/admin/config") return false;
    const body = request.postDataJSON() as Record<string, unknown>;
    return body[key] === value;
}

async function activate(page: Page, target: Locator, key: "Enter" | "Space" = "Enter"): Promise<void> {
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

async function chooseNativeOption(page: Page, select: Locator, uniqueInitial: string): Promise<void> {
    // Native selects use platform UI. On macOS, a bare arrow key can open the picker without
    // changing its value. Unique-initial typeahead makes the browser choose the exact option and
    // dispatch its real input/change events without a pointer or a synthetic DOM event.
    await select.focus();
    await expect(select).toBeFocused();
    await page.keyboard.press(uniqueInitial);
}

interface KeyboardFocusVisualState {
    focusVisible: boolean;
    hasVisibleIndicator: boolean;
    visualSignature: string;
}

async function conditionalControlVisualState(target: Locator): Promise<KeyboardFocusVisualState> {
    return target.evaluate(element => {
        const parent = element.parentElement;
        const candidates = [
            element,
            parent,
            element.nextElementSibling,
            parent?.nextElementSibling,
            ...(parent ? Array.from(parent.children) : [])
        ].filter((candidate): candidate is HTMLElement => candidate instanceof HTMLElement);
        const styles = [...new Set(candidates)].map(candidate => getComputedStyle(candidate));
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

async function resetConditionalKeyboardTraversal(page: Page): Promise<void> {
    await page.evaluate(() => {
        document.body.tabIndex = -1;
        document.body.focus({ preventScroll: true });
    });
}

async function tabToConditionalControl(
    page: Page,
    target: Locator,
    label: string,
    direction: "Tab" | "Shift+Tab" = "Tab"
): Promise<void> {
    await expect(target).toBeAttached();
    await expect(target).toBeEnabled();
    const unfocused = await conditionalControlVisualState(target);
    let reached = false;
    for (let step = 0; step < 80; step += 1) {
        await page.keyboard.press(direction);
        reached = await target.evaluate(element => element === document.activeElement);
        if (reached) break;
    }
    expect(reached, `${label} must be reachable with ${direction}`).toBe(true);
    await expect(target).toBeFocused();
    const focused = await conditionalControlVisualState(target);
    expect(focused.focusVisible, `${label} must match :focus-visible`).toBe(true);
    expect(
        focused.hasVisibleIndicator || focused.visualSignature !== unfocused.visualSignature,
        `${label} must draw an outline/shadow or change a computed visual style`
    ).toBe(true);
}

async function gotoSettings(page: Page): Promise<void> {
    await page.goto("/#/settings");
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

async function fulfillData(route: Route, data: unknown): Promise<void> {
    await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: 200, message: "OK", data })
    });
}

test.beforeEach(async ({ request }) => {
    await resetSettingsConfig(request, true);
});

test.afterEach(async ({ request }) => {
    await resetSettingsConfig(request, false);
});

test("connection help and server-password actions have real keyboard outcomes", async ({ page }) => {
    await gotoSettings(page);

    const connectionHelp = page.getByRole("button", { name: "About connection settings" });
    await activate(page, connectionHelp, "Enter");
    const helpDialog = page.getByRole("dialog", { name: "About connection settings" });
    await expect(helpDialog).toContainText("These settings will determine how your clients will connect to the server");
    await pressEscapeInPopover(page, helpDialog);
    await expect(helpDialog).toBeHidden();
    await expect(connectionHelp).toBeFocused();

    // Password inputs intentionally have no implicit ARIA role; their visible label is authoritative.
    const password = page.getByLabel("Server Password", { exact: true });
    await expect(password).toHaveAttribute("type", "password");
    await activate(page, page.getByRole("button", { name: "Show password" }), "Space");
    await expect(password).toHaveAttribute("type", "text");
    await activate(page, page.getByRole("button", { name: "Hide password" }), "Enter");
    await expect(password).toHaveAttribute("type", "password");

    await password.fill("short");
    await password.press("Enter");
    await expect(
        page.getByText("The server password must contain at least 15 characters.", { exact: true })
    ).toBeVisible();
    await expect(password).toBeFocused();

    await password.fill(SAVED_PASSWORD);
    const saved = page.waitForResponse(response => isConfigWrite(response, "password", SAVED_PASSWORD));
    await activate(page, page.getByRole("button", { name: "Save password" }), "Space");
    expect((await saved).ok()).toBe(true);
    await expect(page.getByText("Successfully saved new password!", { exact: true })).toBeVisible();
});

test("default feature switches save and persist their keyboard choices", async ({ page }) => {
    await gotoSettings(page);

    const switches = [
        ["Open Find My on Startup", "openFindmyOnStartup"],
        ["Start Minimized", "startMinimized"],
        ["Hide Dock Icon", "hideDockIcon"]
    ] as const;

    for (const [name, key] of switches) {
        const checkbox = page.getByRole("checkbox", { name });
        await expect(checkbox).not.toBeChecked();
        const saved = page.waitForResponse(response => isConfigWrite(response, key, true));
        await activate(page, checkbox, "Space");
        expect((await saved).ok()).toBe(true);
        await expect(checkbox).toBeChecked();
    }

    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    for (const [name] of switches) {
        await expect(page.getByRole("checkbox", { name })).toBeChecked();
    }
});

test("a slow settings write keeps its setting unavailable while other settings save", async ({ page }, testInfo) => {
    await gotoSettings(page);
    let releaseWrite!: () => void;
    const heldWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
    let confirmArrival!: () => void;
    const arrived = new Promise<void>(resolve => { confirmArrival = resolve; });
    const writes: Record<string, unknown>[] = [];
    await page.route("**/api/v1/admin/config", async route => {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        writes.push(body);
        if (writes.length === 1) {
            confirmArrival();
            await heldWrite;
        }
        await route.fallback();
    });
    try {
        const firstSaved = page.waitForResponse(response => isConfigWrite(response, "startMinimized", true));
        const secondSaved = page.waitForResponse(response => isConfigWrite(response, "hideDockIcon", true));
        const startMinimized = page.getByRole("checkbox", { name: "Start Minimized" });
        await activate(page, startMinimized, "Space");
        await arrived;
        // The setting that is saving is greyed out, so a second change to it cannot start.
        await expect(startMinimized).toBeDisabled();
        await expect(startMinimized).toBeChecked();

        // Other settings stay usable, and save at once instead of waiting behind the slow one.
        await activate(page, page.getByRole("checkbox", { name: "Hide Dock Icon" }), "Space");
        expect((await secondSaved).ok()).toBe(true);
        expect(writes).toEqual([{ startMinimized: true }, { hideDockIcon: true }]);

        const waiting = page.getByRole("alert", { name: "Waiting for a settings change" });
        await expect(waiting).toBeVisible({ timeout: 20_000 });
        await expect(waiting).toContainText("Its outcome is not yet confirmed");
        await expect(waiting).toContainText("That setting stays unavailable until the server Mac answers");
        await expect(startMinimized).toBeDisabled();
        await expect(waiting.getByRole("button")).toHaveCount(0);
        const accessibility = await new AxeBuilder({ page }).include('[role="alert"]').analyze();
        expect(accessibility.violations).toEqual([]);
        await page.screenshot({ path: testInfo.outputPath("settings-write-waiting.png") });

        releaseWrite();
        expect((await firstSaved).ok()).toBe(true);
        await expect(waiting).toBeHidden();
        await expect(startMinimized).toBeEnabled();
        await expect(startMinimized).toBeChecked();
        expect(writes).toEqual([{ startMinimized: true }, { hideDockIcon: true }]);
        await page.reload();
        await expect(page.getByRole("checkbox", { name: "Start Minimized" })).toBeChecked();
        await expect(page.getByRole("checkbox", { name: "Hide Dock Icon" })).toBeChecked();
    } finally {
        releaseWrite();
    }
});

test("both Find My failure states expose keyboard retries and recover", async ({ page }) => {
    let environmentReads = 0;
    let statusReads = 0;
    await page.route("**/api/v1/server/environment", async route => {
        environmentReads += 1;
        if (environmentReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ status: 503, message: "Unavailable", data: null })
            });
            return;
        }
        await fulfillData(route, {
            version: "2.0.15",
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: true,
            isMinMonterey: true
        });
    });
    await page.route("**/api/v1/admin/findmy/keys/status", async route => {
        statusReads += 1;
        if (statusReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ status: 503, message: "Unavailable", data: null })
            });
            return;
        }
        await fulfillData(route, {
            LocalStorage: { present: true, valid: true },
            FMIP: { present: true, valid: false },
            FMF: { present: false, valid: false }
        });
    });

    await page.goto("/#/settings");
    await expect(page.getByRole("alert", { name: "Find My requirements unavailable" })).toBeVisible();
    await resetConditionalKeyboardTraversal(page);
    const requirementRetry = page.getByRole("button", { name: "Retry requirement check" });
    await tabToConditionalControl(page, requirementRetry, "Find My requirement retry");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert", { name: "Find My key status unavailable" })).toBeVisible();
    expect(environmentReads).toBe(2);
    expect(statusReads).toBe(1);

    const keepAwake = page.getByRole("checkbox", { name: "Keep macOS Awake" });
    await expect(keepAwake).toBeFocused();
    await expect(page.getByRole("button", { name: "Import Keys from Folder" })).toHaveCount(0);
    await expect(page.getByText(/Key import is unavailable on this installation/)).toBeVisible();
    const statusRetry = page.getByRole("button", { name: "Retry key status check" });
    await tabToConditionalControl(page, statusRetry, "Find My key-status retry", "Shift+Tab");
    await page.keyboard.press("Space");
    await expect(page.getByText("Imported", { exact: true })).toBeVisible();
    await expect(page.getByText("Invalid", { exact: true })).toBeVisible();
    await expect(page.getByText("Missing", { exact: true })).toBeVisible();
    await expect(page.getByRole("alert", { name: "Find My key status unavailable" })).toHaveCount(0);
    await expect(keepAwake).toBeFocused();
    expect(statusReads).toBe(2);
});

test("a no-keys Find My requirement retry returns focus to the real next setting", async ({ page }) => {
    let environmentReads = 0;
    let statusReads = 0;
    await page.route("**/api/v1/server/environment", async route => {
        environmentReads += 1;
        if (environmentReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({ status: 503, message: "Unavailable", data: null })
            });
            return;
        }
        await fulfillData(route, {
            version: "2.0.15",
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: false,
            isMinMonterey: true
        });
    });
    await page.route("**/api/v1/admin/findmy/keys/status", async route => {
        statusReads += 1;
        await fulfillData(route, {
            LocalStorage: { present: true, valid: true },
            FMIP: { present: true, valid: true },
            FMF: { present: true, valid: true }
        });
    });

    await page.goto("/#/settings");
    const retry = page.getByRole("button", { name: "Retry requirement check" });
    await expect(retry).toBeVisible();
    await resetConditionalKeyboardTraversal(page);
    await tabToConditionalControl(page, retry, "Find My no-keys requirement retry");
    await page.keyboard.press("Enter");

    const keepAwake = page.getByRole("checkbox", { name: "Keep macOS Awake" });
    await expect(keepAwake).toBeFocused();
    await expect(page.getByRole("button", { name: "Retry requirement check" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Import Keys from Folder" })).toHaveCount(0);
    expect(environmentReads).toBe(2);
    expect(statusReads).toBe(0);
});

test("Dynamic DNS selection, address editing, copy, and Cloudflare conditionals work by keyboard", async ({
    context,
    page,
    request
}) => {
    let lanCalls = 0;
    await page.route("**/api/v1/admin/network/lan/activate", async route => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({});
        lanCalls += 1;
        const savedLan = await updateConfig(request, {
            proxyService: "lan-url",
            tunnelProvider: "none",
            serverAddress: "http://192.168.50.12:1234"
        });
        expect(savedLan.ok()).toBe(true);
        await fulfillData(route, {
            success: true,
            serverAddress: "http://192.168.50.12:1234",
            proxyService: "lan-url",
            tunnelProvider: "none",
            restartRequired: true
        });
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: E2E_DAEMON_ORIGIN
    });
    await gotoSettings(page);

    const connectionMode = page.getByRole("combobox", { name: "Connection Mode" });
    await expect(connectionMode).toHaveValue("lan-url");
    await chooseNativeOption(page, connectionMode, "d");

    const dialog = page.getByRole("dialog", { name: "Set Dynamic DNS / Custom URL" });
    await expect(dialog).toBeVisible();
    const address = dialog.getByRole("textbox", { name: "Dynamic DNS / Custom URL" });
    await activate(page, dialog.getByRole("button", { name: "Save" }), "Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Please enter a Dynamic DNS address!");
    await expect(address).toBeFocused();

    await address.fill("http://keyboard-settings.example.test:1234");
    await activate(page, dialog.getByRole("button", { name: "Save" }), "Space");
    await expect(dialog.getByRole("alert")).toHaveText("Insecure http:// URLs are not allowed — please use https://");
    await expect(address).toBeFocused();

    await address.fill(DYNAMIC_ADDRESS);
    const dynamicSaved = page.waitForResponse(response => isConfigWrite(response, "proxyService", "Dynamic DNS"));
    await activate(page, dialog.getByRole("button", { name: "Save" }), "Enter");
    expect((await dynamicSaved).ok()).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(connectionMode).toHaveValue("dynamic-dns");
    await expect(page.getByText(`Address: ${DYNAMIC_ADDRESS}`, { exact: true })).toBeVisible();

    const setAddress = page.getByRole("button", { name: "Set address" });
    await activate(page, setAddress, "Enter");
    await expect(dialog).toBeVisible();
    await activate(page, dialog.getByRole("button", { name: "Cancel" }), "Space");
    await expect(dialog).toBeHidden();
    await expect(setAddress).toBeFocused();

    await activate(page, page.getByRole("button", { name: "Copy address" }), "Space");
    await expect(page.getByText("Copied to clipboard!", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(DYNAMIC_ADDRESS);

    const cloudflare = page.getByRole("region", { name: "Cloudflare DDNS status and settings" });
    const enabled = cloudflare.getByRole("switch", {
        name: "Keep a Cloudflare DNS record pointed at this server"
    });
    const enabledSaved = page.waitForResponse(response => isConfigWrite(response, "cloudflareDdnsEnabled", true));
    await activate(page, enabled, "Space");
    expect((await enabledSaved).ok()).toBe(true);
    await expect(enabled).toBeChecked();

    // Like the server password, this secret input is reached through its visible label.
    const token = cloudflare.getByLabel("Cloudflare API token", { exact: true });
    const record = cloudflare.getByRole("textbox", { name: "Cloudflare subdomain" });
    const interval = cloudflare.getByRole("spinbutton", { name: "Check every (seconds)" });
    const proxied = cloudflare.getByRole("switch", { name: "Proxy through Cloudflare" });
    await expect(token).toBeVisible();
    await expect(record).toBeVisible();
    await expect(interval).toBeVisible();
    await expect(proxied).toBeEnabled();

    await token.fill("E2E_SETTINGS_CLOUDFLARE_TOKEN");
    const tokenSaved = page.waitForResponse(response =>
        isConfigWrite(response, "cloudflareDdnsApiToken", "E2E_SETTINGS_CLOUDFLARE_TOKEN")
    );
    await page.keyboard.press("Tab");
    expect((await tokenSaved).ok()).toBe(true);

    await record.fill("settings.example.test");
    const recordSaved = page.waitForResponse(response =>
        isConfigWrite(response, "cloudflareDdnsRecord", "settings.example.test")
    );
    await page.keyboard.press("Tab");
    expect((await recordSaved).ok()).toBe(true);

    const intervalSaved = page.waitForResponse(response =>
        isConfigWrite(response, "cloudflareDdnsIntervalSeconds", 600)
    );
    await interval.fill("600");
    // The interval is saved once, when the box is left.
    await page.keyboard.press("Tab");
    expect((await intervalSaved).ok()).toBe(true);

    const proxiedSaved = page.waitForResponse(response => isConfigWrite(response, "cloudflareDdnsProxied", true));
    await activate(page, proxied, "Space");
    expect((await proxiedSaved).ok()).toBe(true);
    await expect(proxied).toBeChecked();
    await expect(cloudflare.getByRole("button", { name: "Update DNS now" })).toBeEnabled();

    const lanActivated = page.waitForResponse(
        response =>
            response.request().method() === "POST" && requestPath(response) === "/api/v1/admin/network/lan/activate"
    );
    await chooseNativeOption(page, connectionMode, "l");
    expect((await lanActivated).ok()).toBe(true);
    await expect(connectionMode).toHaveValue("lan-url");
    await expect(
        page.getByText("Restart Gator before other devices connect using this LAN URL.", {
            exact: true
        })
    ).toBeVisible();
    expect(lanCalls).toBe(1);
});

test("unavailable Zrok stays visibly disabled and cannot cross the process boundary", async ({ page, request }) => {
    const dynamicBaseline = await updateConfig(request, {
        proxyService: "Dynamic DNS",
        tunnelProvider: "none",
        serverAddress: DYNAMIC_ADDRESS
    });
    expect(dynamicBaseline.ok()).toBe(true);

    let startCalls = 0;
    page.on("request", request => {
        if (request.method() === "POST" && requestPath(request) === "/api/v1/admin/network/zrok/start") {
            startCalls += 1;
        }
    });

    await gotoSettings(page);
    const connectionMode = page.getByRole("combobox", { name: "Connection Mode" });
    await expect(connectionMode).toHaveValue("dynamic-dns");
    await expect(connectionMode.getByRole("option", { name: "Zrok (manual enrollment required)" })).toBeDisabled();
    await expect(
        page.getByText("Zrok activation is unavailable on this installation (runtime_dependency).", {
            exact: true
        })
    ).toBeVisible();

    await resetConditionalKeyboardTraversal(page);
    await tabToConditionalControl(page, connectionMode, "Connection Mode before Zrok selection");
    await page.keyboard.press("z");
    await expect(connectionMode).toHaveValue("dynamic-dns");
    await expect(page.getByRole("dialog", { name: "Use an existing zrok enrollment" })).toHaveCount(0);
    expect(startCalls).toBe(0);
});

test("TLS disclosure and every certificate-mode branch work without issuing a certificate", async ({ page }) => {
    let issuanceCalls = 0;
    page.on("request", request => {
        if (request.method() === "POST" && requestPath(request) === "/api/v1/admin/tls/letsencrypt/issue") {
            issuanceCalls += 1;
        }
    });

    await gotoSettings(page);
    const disclosure = page.getByRole("button", { name: "TLS / HTTPS" });
    await resetConditionalKeyboardTraversal(page);
    await tabToConditionalControl(page, disclosure, "TLS disclosure");
    await page.keyboard.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");

    const tlsToggle = page.getByRole("switch", { name: "Serve HTTPS (TLS) for remote clients" });
    const enabledSaved = page.waitForResponse(response => isConfigWrite(response, "tlsEnabled", true));
    await tabToConditionalControl(page, tlsToggle, "TLS enable switch");
    await page.keyboard.press("Space");
    expect((await enabledSaved).ok()).toBe(true);
    await expect(tlsToggle).toBeChecked();

    const certificateType = page.getByRole("combobox", { name: "Certificate type" });
    await expect(certificateType).toHaveValue("self-signed");
    await expect(page.getByRole("textbox", { name: "Domain" })).toBeVisible();

    const letsEncryptSaved = page.waitForResponse(response => isConfigWrite(response, "tlsMode", "letsencrypt"));
    await tabToConditionalControl(page, certificateType, "TLS certificate type");
    await page.keyboard.press("l");
    expect((await letsEncryptSaved).ok()).toBe(true);
    await expect(certificateType).toHaveValue("letsencrypt");
    await expect(page.getByRole("group", { name: "Let's Encrypt certificate settings" })).toBeVisible();

    const staging = page.getByRole("switch", { name: /Use Let's Encrypt staging/ });
    const stagingSaved = page.waitForResponse(response => isConfigWrite(response, "acmeStaging", true));
    await tabToConditionalControl(page, staging, "Let's Encrypt staging switch");
    await page.keyboard.press("Space");
    expect((await stagingSaved).ok()).toBe(true);
    await expect(staging).toBeChecked();

    const issueCertificate = page.getByRole("button", { name: "Issue certificate" });
    await tabToConditionalControl(page, issueCertificate, "Issue certificate");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Enter a domain.", { exact: true })).toBeVisible();
    await expect(page.getByText("Enter an account email.", { exact: true })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Domain" })).toBeFocused();
    expect(issuanceCalls).toBe(0);

    const customSaved = page.waitForResponse(response => isConfigWrite(response, "tlsMode", "custom"));
    await chooseNativeOption(page, certificateType, "c");
    expect((await customSaved).ok()).toBe(true);
    await expect(certificateType).toHaveValue("custom");

    const certificatePath = page.getByRole("textbox", { name: "Certificate file (PEM)" });
    const keyPath = page.getByRole("textbox", { name: "Private key file (PEM)" });
    await expect(certificatePath).toBeVisible();
    await expect(keyPath).toBeVisible();

    await certificatePath.fill("/tmp/gator-e2e-settings-cert.pem");
    const certificateSaved = page.waitForResponse(response =>
        isConfigWrite(response, "tlsCertPath", "/tmp/gator-e2e-settings-cert.pem")
    );
    await page.keyboard.press("Tab");
    expect((await certificateSaved).ok()).toBe(true);

    await keyPath.fill("/tmp/gator-e2e-settings-key.pem");
    const keySaved = page.waitForResponse(response =>
        isConfigWrite(response, "tlsKeyPath", "/tmp/gator-e2e-settings-key.pem")
    );
    await page.keyboard.press("Tab");
    expect((await keySaved).ok()).toBe(true);
    expect(issuanceCalls).toBe(0);

    await activate(page, disclosure, "Space");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
});

test("a successful mocked certificate issue settles loading and restores focus to Issue", async ({ page, request }) => {
    const configured = await updateConfig(request, {
        tlsEnabled: true,
        tlsMode: "letsencrypt",
        tlsDomain: "issue.example.test",
        acmeEmail: "issue@example.test",
        acmeStaging: false
    });
    expect(configured.ok()).toBe(true);

    const initialStatus = {
        configuredEnabled: true,
        configuredPort: 1235,
        configuredMode: "letsencrypt",
        configuredCertificateSource: "letsencrypt",
        serving: false,
        boundPort: null,
        effectiveCertificateSource: null,
        certificate: null,
        fallback: false,
        degraded: false,
        restartRequired: true
    } as const;
    const issuedStatus = {
        configuredEnabled: true,
        configuredPort: 1235,
        configuredMode: "letsencrypt",
        configuredCertificateSource: "letsencrypt",
        serving: true,
        boundPort: 1235,
        effectiveCertificateSource: "self-signed",
        certificate: {
            domain: "issue.example.test",
            certExpiry: "2035-01-02T03:04:05.000Z",
            issuer: "Gator self-signed certificate",
            subjectAltName: "DNS:issue.example.test"
        },
        fallback: true,
        degraded: true,
        restartRequired: true
    } as const;
    const issuedResult = {
        success: true,
        certExpiry: "2036-08-02T11:57:59.000Z",
        status: issuedStatus
    } as const;
    let statusReads = 0;
    let issuanceCalls = 0;
    let releaseIssuance!: () => void;
    const issuanceMayFinish = new Promise<void>(resolve => {
        releaseIssuance = resolve;
    });
    const unexpectedAcmeRequests: string[] = [];
    page.on("request", outgoing => {
        const url = new URL(outgoing.url());
        if (url.origin !== E2E_DAEMON_ORIGIN && /acme|letsencrypt/i.test(`${url.hostname}${url.pathname}`)) {
            unexpectedAcmeRequests.push(outgoing.url());
        }
    });
    await page.route("**/api/v1/tls/status", async route => {
        expect(route.request().method()).toBe("GET");
        statusReads += 1;
        await fulfillData(route, initialStatus);
    });
    await page.route("**/api/v1/admin/tls/letsencrypt/issue", async route => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
            domain: "issue.example.test",
            email: "issue@example.test",
            staging: false
        });
        issuanceCalls += 1;
        await issuanceMayFinish;
        await fulfillData(route, issuedResult);
    });

    await gotoSettings(page);
    expect(statusReads).toBe(1);
    await resetConditionalKeyboardTraversal(page);
    const disclosure = page.getByRole("button", { name: "TLS / HTTPS" });
    await tabToConditionalControl(page, disclosure, "TLS disclosure before certificate issue");
    await page.keyboard.press("Enter");

    const issue = page.getByRole("button", { name: "Issue certificate" });
    await tabToConditionalControl(page, issue, "Issue certificate with configured inputs");
    const issued = page.waitForResponse(
        response =>
            response.request().method() === "POST" && requestPath(response) === "/api/v1/admin/tls/letsencrypt/issue"
    );
    await page.keyboard.press("Enter");
    await expect.poll(() => issuanceCalls).toBe(1);
    const settings = page.getByRole("group", { name: "Let's Encrypt certificate settings" });
    await expect(settings).toHaveAttribute("aria-busy", "true");
    await expect(issue).toBeDisabled();

    releaseIssuance();
    const issuedResponse = await issued;
    expect(issuedResponse.ok()).toBe(true);
    expect((await issuedResponse.json()).data).toEqual(issuedResult);
    await expect(settings).toHaveAttribute("aria-busy", "false");
    await expect(issue).toBeEnabled();
    await expect(issue).toBeFocused();
    await expect(page.getByText("Certificate issued. Check HTTPS status.", { exact: true })).toBeVisible();
    await expect(page.getByText("Fallback: Self-signed; configured: Let's Encrypt.", { exact: true })).toBeVisible();
    expect(statusReads).toBe(1);
    expect(issuanceCalls).toBe(1);
    expect(unexpectedAcmeRequests).toEqual([]);
});

test("a visible Let's Encrypt renewal stays inside the mocked route and returns focus", async ({ page, request }) => {
    const configured = await updateConfig(request, {
        tlsEnabled: true,
        tlsMode: "letsencrypt",
        tlsDomain: "renew.example.test",
        acmeEmail: "renew@example.test",
        acmeStaging: false
    });
    expect(configured.ok()).toBe(true);

    const initialStatus = {
        configuredEnabled: true,
        configuredPort: 1235,
        configuredMode: "letsencrypt",
        configuredCertificateSource: "letsencrypt",
        serving: true,
        boundPort: 1235,
        effectiveCertificateSource: "letsencrypt",
        certificate: {
            domain: "renew.example.test",
            certExpiry: "2035-01-02T03:04:05.000Z",
            issuer: "Let's Encrypt",
            subjectAltName: "DNS:renew.example.test"
        },
        fallback: false,
        degraded: false,
        restartRequired: false
    } as const;
    const renewedStatus = {
        ...initialStatus,
        certificate: {
            ...initialStatus.certificate,
            domain: "renewed.example.test",
            certExpiry: "2036-08-02T11:57:59.000Z",
            subjectAltName: "DNS:renewed.example.test"
        }
    } as const;
    let statusReads = 0;
    let issuanceCalls = 0;
    const unexpectedAcmeRequests: string[] = [];
    page.on("request", outgoing => {
        const url = new URL(outgoing.url());
        if (url.origin !== E2E_DAEMON_ORIGIN && /acme|letsencrypt/i.test(`${url.hostname}${url.pathname}`)) {
            unexpectedAcmeRequests.push(outgoing.url());
        }
    });
    await page.route("**/api/v1/tls/status", async route => {
        expect(route.request().method()).toBe("GET");
        statusReads += 1;
        await fulfillData(route, initialStatus);
    });
    await page.route("**/api/v1/admin/tls/letsencrypt/issue", async route => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
            domain: "renew.example.test",
            email: "renew@example.test",
            staging: true
        });
        issuanceCalls += 1;
        await fulfillData(route, {
            success: true,
            certExpiry: "2036-08-02T11:57:59.000Z",
            status: renewedStatus
        });
    });

    await gotoSettings(page);
    expect(statusReads).toBe(1);
    await resetConditionalKeyboardTraversal(page);
    const disclosure = page.getByRole("button", { name: "TLS / HTTPS" });
    await tabToConditionalControl(page, disclosure, "TLS disclosure before renewal");
    await page.keyboard.press("Enter");

    const staging = page.getByRole("switch", { name: /Use Let's Encrypt staging/ });
    await tabToConditionalControl(page, staging, "Let's Encrypt staging before renewal");
    const stagingSaved = page.waitForResponse(response => isConfigWrite(response, "acmeStaging", true));
    await page.keyboard.press("Space");
    expect((await stagingSaved).ok()).toBe(true);
    await expect(staging).toBeChecked();

    const renew = page.getByRole("button", { name: "Renew certificate now" });
    await tabToConditionalControl(page, renew, "Renew certificate now");
    const issued = page.waitForResponse(
        response =>
            response.request().method() === "POST" && requestPath(response) === "/api/v1/admin/tls/letsencrypt/issue"
    );
    await page.keyboard.press("Enter");
    const issuedResponse = await issued;
    expect(issuedResponse.ok()).toBe(true);
    expect((await issuedResponse.json()).data).toEqual({
        success: true,
        certExpiry: "2036-08-02T11:57:59.000Z",
        status: renewedStatus
    });
    await expect(page.getByText("Certificate issued. Check HTTPS status.", { exact: true })).toBeVisible();
    await expect(page.getByText("renewed.example.test", { exact: true })).toBeVisible();
    await expect(renew).toBeFocused();
    expect(statusReads).toBe(1);
    expect(issuanceCalls).toBe(1);
    expect(unexpectedAcmeRequests).toEqual([]);
});

test("all Settings help popovers and retired Private API state work by keyboard", async ({ page }) => {
    await gotoSettings(page);

    const privateHelp = [
        {
            name: "How to fix Legacy all-purpose Messages mode available",
            solution: /legacy all-purpose mode stays retired.*reviewed Messages helper exposes only separately approved features/i
        },
        {
            name: "How to fix Legacy all-purpose Private API mode enabled",
            solution: /legacy mode cannot be enabled.*does not control the reviewed Messages helper/i
        },
        {
            name: "How to fix Legacy all-purpose Messages transport connected",
            solution: /status covers only the retired all-purpose transport.*does not report the reviewed Messages helper/i
        }
    ] as const;
    for (const [index, item] of privateHelp.entries()) {
        const opener = page.getByRole("button", { name: item.name });
        await activate(page, opener, index % 2 === 0 ? "Enter" : "Space");
        const solution = page.getByText(item.solution);
        await expect(solution).toBeVisible();
        await pressEscapeInPopover(page, page.getByRole("dialog", { name: item.name }));
        await expect(solution).toBeHidden();
        await expect(opener).toBeFocused();
    }

    const permissionNames = ["Full Disk Access", "Accessibility", "Contacts"] as const;
    for (const [index, name] of permissionNames.entries()) {
        const opener = page.getByRole("button", { name: `How to fix ${name}` });
        await activate(page, opener, index % 2 === 0 ? "Space" : "Enter");
        const solution = page.getByText("Review this permission in System Settings.");
        await expect(solution).toBeVisible();
        await pressEscapeInPopover(page, page.getByRole("dialog", { name: `How to fix ${name}` }));
        await expect(solution).toBeHidden();
        await expect(opener).toBeFocused();
    }

    const messages = page.getByRole("checkbox", { name: "Legacy all-purpose Messages API" });
    const faceTime = page.getByRole("checkbox", { name: "Legacy all-purpose FaceTime API" });
    await expect(messages).toBeDisabled();
    await expect(faceTime).toBeDisabled();
    await expect(
        page.getByText(
            "The legacy all-purpose Private API mode is retired. This build includes a reviewed Messages helper for separately approved features.",
            { exact: true }
        )
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Re-inject Helper" })).toHaveCount(0);
});

test("Keep Awake actions and unavailable Auto Start controls expose truthful host state", async ({ page }) => {
    let keepAwakeStatusReads = 0;
    await page.route("**/api/v1/system/keep-awake/status", async route => {
        expect(route.request().method()).toBe("GET");
        keepAwakeStatusReads += 1;
        await fulfillData(route, { configuredEnabled: true, state: "failed" });
    });
    let keepAwakeReconciles = 0;
    await page.route("**/api/v1/admin/system/keep-awake/reconcile", async route => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({});
        keepAwakeReconciles += 1;
        await fulfillData(route, { configuredEnabled: true, state: "running" });
    });

    let autoStartStatusReads = 0;
    await page.route("**/api/v1/system/auto-start/status", async route => {
        expect(route.request().method()).toBe("GET");
        autoStartStatusReads += 1;
        await fulfillData(route, { configuredMethod: "unset", state: "disabled_next_login" });
    });
    let autoStartReconciles = 0;
    await page.route("**/api/v1/admin/system/auto-start/reconcile", async route => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({});
        autoStartReconciles += 1;
        await fulfillData(route, { configuredMethod: "unset", state: "disabled_next_login" });
    });

    await gotoSettings(page);

    const keepAwake = page.getByRole("checkbox", { name: "Keep macOS Awake" });
    const keepAwakeSaved = page.waitForResponse(response => isConfigWrite(response, "autoCaffeinate", true));
    await activate(page, keepAwake, "Space");
    expect((await keepAwakeSaved).ok()).toBe(true);
    await expect(keepAwake).toBeChecked();

    const keepAwakeRegion = page.getByRole("region", { name: "Keep-awake runtime status" });
    await expect(keepAwakeRegion.getByText("Observed state: Process not running")).toBeVisible();
    // The buttons stay disabled while a save or status read runs, and focusing a disabled button
    // does nothing, so wait until each one is enabled before pressing it.
    const refreshKeepAwake = keepAwakeRegion.getByRole("button", { name: "Refresh live keep-awake status" });
    await expect(refreshKeepAwake).toBeEnabled();
    const readsBeforeKeepAwakeRefresh = keepAwakeStatusReads;
    await activate(page, refreshKeepAwake, "Enter");
    await expect.poll(() => keepAwakeStatusReads).toBeGreaterThan(readsBeforeKeepAwakeRefresh);

    const applyKeepAwake = keepAwakeRegion.getByRole("button", { name: "Apply saved preference" });
    await expect(keepAwakeRegion).toHaveAttribute("aria-busy", "false");
    await expect(applyKeepAwake).toBeEnabled();
    await activate(page, applyKeepAwake, "Space");
    await expect(keepAwakeRegion.getByText("Apply request completed. Review the observed state.")).toBeVisible();
    await expect(keepAwakeRegion.getByText("Observed state: Process running")).toBeVisible();
    expect(keepAwakeReconciles).toBe(1);

    const autoStart = page.getByRole("combobox", { name: "Auto Start Method" });
    await expect(autoStart).toHaveValue("unset");
    await expect(autoStart.getByRole("option", { name: "Start on Login" })).toBeDisabled();
    await expect(
        page.getByText("Start on Login is unavailable on this installation (deployment_mode).", {
            exact: true
        })
    ).toBeVisible();

    const autoStartRegion = page.getByRole("region", { name: "Auto Start status" });
    await expect(autoStartRegion.getByText("Latest attempt: Startup file absent for the next login")).toBeVisible();
    const refreshAutoStart = autoStartRegion.getByRole("button", { name: "Refresh Auto Start status" });
    await expect(refreshAutoStart).toBeEnabled();
    const readsBeforeAutoStartRefresh = autoStartStatusReads;
    await activate(page, refreshAutoStart, "Space");
    await expect.poll(() => autoStartStatusReads).toBeGreaterThan(readsBeforeAutoStartRefresh);

    const applyAutoStart = autoStartRegion.getByRole("button", { name: "Apply saved preference" });
    await expect(autoStartRegion).toHaveAttribute("aria-busy", "false");
    await expect(applyAutoStart).toBeEnabled();
    await activate(page, applyAutoStart, "Enter");
    await expect(autoStartRegion.getByText("Apply request completed. Review the latest attempt above.")).toBeVisible();
    expect(autoStartReconciles).toBe(1);
});

test("Message Backup Browse and an unconfigured run have safe keyboard outcomes", async ({ page }) => {
    // The field also polls the status, so its text alone cannot prove the live event arrived. The
    // daemon sends that event only to the dashboard's own socket, so watch that socket's frames.
    const backupStatusEvents: string[] = [];
    page.on("websocket", socket => {
        socket.on("framereceived", frame => {
            if (typeof frame.payload === "string" && frame.payload.startsWith('42["message-backup-status"')) {
                backupStatusEvents.push(frame.payload);
            }
        });
    });
    const initialStatus = page.waitForResponse(
        response => response.request().method() === "GET" && requestPath(response) === "/api/v1/message-backup/status"
    );
    await page.goto("/#/settings");
    expect((await initialStatus).ok()).toBe(true);
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();

    const backup = page.getByRole("switch", {
        name: "Automatically back up messages and attachments"
    });
    const enabledSaved = page.waitForResponse(response => isConfigWrite(response, "messageBackupEnabled", true));
    await activate(page, backup, "Space");
    expect((await enabledSaved).ok()).toBe(true);
    await expect(backup).toBeChecked();

    await activate(page, page.getByRole("button", { name: "Browse…" }), "Enter");
    expect(await recordedShellChannels(page)).toEqual(["pick-folder"]);

    const run = page.waitForResponse(
        response => response.request().method() === "POST" && requestPath(response) === "/api/v1/message-backup/run"
    );
    await activate(page, page.getByRole("button", { name: "Back up now" }), "Enter");
    const runResponse = await run;
    expect(runResponse.status()).toBe(200);
    expect(await runResponse.json()).toMatchObject({
        status: 200,
        data: {
            started: true,
            alreadyRunning: false,
            runId: expect.any(String)
        }
    });
    await expect(page.getByText("Backup started", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Message backup status" })).toContainText(
        "Last backup failed. Check the destination settings and that Gator has Full Disk Access, then try again.",
        { timeout: 15_000 }
    );
    await expect
        .poll(() => backupStatusEvents.some(payload => payload.includes('"state":"failed"')), {
            message: "the run's live failed status reached the dashboard's socket"
        })
        .toBe(true);
});

test("Reset Tutorial affirmative uses only the temporary setup state", async ({ page }) => {
    await gotoSettings(page);
    await activate(page, page.getByRole("button", { name: "Reset Tutorial" }), "Enter");
    const dialog = page.getByRole("dialog", { name: "Are you sure?" });
    await expect(dialog).toContainText("You will be locked out of your settings");

    const reset = page.waitForResponse(response => isConfigWrite(response, "setupState", "required"));
    await activate(page, dialog.getByRole("button", { name: "Yes" }), "Space");
    expect((await reset).ok()).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Welcome to Gator!", { exact: true })).toBeVisible();
});

test("Reset App affirmative reaches only the inert recorded shell bridge", async ({ page }) => {
    await gotoSettings(page);
    await activate(page, page.getByRole("button", { name: "Reset App" }), "Space");
    const dialog = page.getByRole("dialog", { name: "Are you sure?" });
    await expect(dialog).toContainText("The following system confirmation lists exactly what is deleted");
    await activate(page, dialog.getByRole("button", { name: "Yes" }), "Enter");
    await expect(dialog).toBeHidden();
    expect(await recordedShellChannels(page)).toEqual(["reset-app"]);
});
