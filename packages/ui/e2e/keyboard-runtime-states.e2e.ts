import type { Route } from "@playwright/test";
import {
    ADMIN_ALERT_FIXTURE,
    CLEAR_ALERTS_SUCCESS_FIXTURE,
    MARK_ALERTS_READ_SUCCESS_FIXTURE,
    RCS_PAIRING_FAILURE_MESSAGE,
    RCS_REAUTH_COOKIES_APPLIED_FIXTURE,
    RCS_STATUS_DISABLED_FIXTURE,
    RCS_STATUS_RUNNING_FIXTURE,
    RCS_UNPAIR_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import {
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    test,
    type APIRequestContext,
    type Page,
    type Request
} from "./renderer-bridge-fixture.mts";

type JsonRecord = Record<string, unknown>;
type RecordedRequest = {
    method: string;
    path: string;
    body: unknown;
};

const RCS_STATUS_PATH = "/api/v1/rcs/status";
const RCS_PAIR_STATUS_PATH = "/api/v1/rcs/pair/status";
const RCS_PAIR_START_PATH = "/api/v1/rcs/pair/start";
const RCS_REAUTH_PATH = "/api/v1/rcs/reauth-cookies";
const RCS_UNPAIR_PATH = "/api/v1/rcs/unpair";
const CONFIG_PATH = "/api/v1/admin/config";
const CONFIG_SNAPSHOT_PATH = "/api/v1/config/snapshot";
const ALERTS_PATH = "/api/v1/alerts";
const ALERTS_READ_PATH = "/api/v1/alerts/read";
const TEST_NOTIFICATION_PATH = "/api/v1/devices/test-notification";

const RCS_UNPAIRED_STATUS = {
    ...RCS_STATUS_RUNNING_FIXTURE,
    paired: false,
    connected: false,
    state: "idle",
    phoneID: "",
    lastPhoneResponse: "",
    phoneResponding: false,
    browserActive: false
} as const;

const RCS_DISCONNECTED_STATUS = {
    ...RCS_STATUS_RUNNING_FIXTURE,
    connected: false
} as const;

function requestBody(request: Request): unknown {
    const raw = request.postData();
    return raw === null ? null : (JSON.parse(raw) as unknown);
}

function recordRequest(request: Request): RecordedRequest {
    const url = new URL(request.url());
    return {
        method: request.method(),
        path: `${url.pathname}${url.search}`,
        body: requestBody(request)
    };
}

async function fulfillSuccess(route: Route, data: unknown): Promise<void> {
    await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: 200, message: "Success", data })
    });
}

async function fulfillFailure(route: Route): Promise<void> {
    await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ status: 500, message: "Server Error", data: null })
    });
}

async function updateConfig(request: APIRequestContext, setupComplete: boolean): Promise<void> {
    const response = await request.post(CONFIG_PATH, {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            setupState: setupComplete ? "complete" : "required",
            rcsEnabled: false
        }
    });
    expect(response.ok()).toBe(true);
}

type ConfigSnapshot = { authority: { generation: string; revision: number }; config: JsonRecord };

async function readConfigSnapshot(request: APIRequestContext): Promise<ConfigSnapshot> {
    const response = await request.get(CONFIG_SNAPSHOT_PATH, { headers: E2E_LOCAL_AUTH_HEADERS });
    expect(response.ok()).toBe(true);
    const envelope = (await response.json()) as { data?: ConfigSnapshot };
    if (!envelope.data?.authority || !envelope.data.config) {
        throw new Error("config snapshot response omitted its authority or config");
    }
    return envelope.data;
}

/**
 * Answer the RCS preference saves here, so the real daemon never starts the sidecar. The dashboard
 * reads the config back after each save, so those reads are answered too: the daemon's own snapshot,
 * with the saved preference under the next revision.
 */
async function installRcsConfigFixture(
    page: Page,
    snapshot: ConfigSnapshot,
    calls: RecordedRequest[]
): Promise<void> {
    let revision = snapshot.authority.revision;
    let rcsEnabled = snapshot.config.rcsEnabled;
    await page.route(`**${CONFIG_PATH}`, async route => {
        const request = route.request();
        calls.push(recordRequest(request));
        const body = requestBody(request) as JsonRecord;
        const enabled = body?.rcsEnabled;
        if (request.method() !== "POST" || typeof enabled !== "boolean") {
            await fulfillFailure(route);
            return;
        }

        rcsEnabled = enabled;
        revision += 1;
        await fulfillSuccess(route, { ...snapshot.config, rcsEnabled });
    });
    await page.route(`**${CONFIG_SNAPSHOT_PATH}`, async route => {
        await fulfillSuccess(route, {
            authority: { generation: snapshot.authority.generation, revision },
            config: { ...snapshot.config, rcsEnabled }
        });
    });
}

async function ensurePushIsUnconfigured(request: APIRequestContext): Promise<void> {
    const clearedFcm = await request.delete("/api/v1/admin/notifications/fcm/service-account", {
        headers: E2E_LOCAL_AUTH_HEADERS
    });
    expect(clearedFcm.ok()).toBe(true);

    const disabledWebPush = await request.post("/api/v1/admin/notifications/webpush/disable", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {}
    });
    expect(disabledWebPush.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
    await updateConfig(request, true);
});

test.afterEach(async ({ request }) => {
    await updateConfig(request, false);
});

test("RCS status retry and enable/disable preferences work entirely through the keyboard", async ({
    page,
    request
}) => {
    const statusCalls: RecordedRequest[] = [];
    const configCalls: RecordedRequest[] = [];
    let statusAttempt = 0;
    const snapshot = await readConfigSnapshot(request);

    await page.route(`**${RCS_STATUS_PATH}`, async route => {
        statusCalls.push(recordRequest(route.request()));
        statusAttempt += 1;
        if (statusAttempt === 1) {
            await fulfillFailure(route);
            return;
        }
        await fulfillSuccess(route, RCS_STATUS_DISABLED_FIXTURE);
    });
    await installRcsConfigFixture(page, snapshot, configCalls);

    await page.goto("/#/rcs");
    await expect(page.getByRole("alert", { name: "RCS status unavailable" })).toBeVisible();
    await page.getByRole("button", { name: "Retry status check" }).press("Enter");
    await expect(page.getByRole("button", { name: "Enable RCS bridge" })).toBeVisible();
    expect(statusCalls).toEqual([
        { method: "GET", path: RCS_STATUS_PATH, body: null },
        { method: "GET", path: RCS_STATUS_PATH, body: null }
    ]);

    await page.getByRole("button", { name: "Enable RCS bridge" }).press("Space");
    await expect(page.getByRole("status", { name: "Starting RCS sidecar" })).toBeVisible();
    await expect(
        page.getByText("RCS preference saved. Runtime status will update when the bridge reports its state.", {
            exact: true
        })
    ).toBeVisible();
    expect(configCalls).toEqual([{ method: "POST", path: CONFIG_PATH, body: { rcsEnabled: true } }]);

    await page.getByRole("button", { name: "Disable RCS bridge" }).press("Enter");
    await expect(page.getByRole("button", { name: "Enable RCS bridge" })).toBeVisible();
    await expect(page.getByText(/The RCS bridge is off/)).toBeVisible();
    expect(configCalls).toEqual([
        { method: "POST", path: CONFIG_PATH, body: { rcsEnabled: true } },
        { method: "POST", path: CONFIG_PATH, body: { rcsEnabled: false } }
    ]);
});

test("RCS start pairing and failed-pair retry submit only the reviewed cookie bodies", async ({ page }) => {
    const statusCalls: RecordedRequest[] = [];
    const pairStatusCalls: RecordedRequest[] = [];
    const pairStartCalls: RecordedRequest[] = [];
    let pairState: "awaiting_cookies" | "failed" | "awaiting_emoji" = "awaiting_cookies";

    await page.route(`**${RCS_STATUS_PATH}`, async route => {
        statusCalls.push(recordRequest(route.request()));
        await fulfillSuccess(route, RCS_UNPAIRED_STATUS);
    });
    await page.route(`**${RCS_PAIR_STATUS_PATH}`, async route => {
        pairStatusCalls.push(recordRequest(route.request()));
        if (pairState === "failed") {
            await fulfillSuccess(route, { state: "failed", error: RCS_PAIRING_FAILURE_MESSAGE });
            return;
        }
        if (pairState === "awaiting_emoji") {
            await fulfillSuccess(route, { state: "awaiting_emoji", emoji: "🍕" });
            return;
        }
        await fulfillSuccess(route, { state: "awaiting_cookies" });
    });
    await page.route(`**${RCS_PAIR_START_PATH}`, async route => {
        const call = recordRequest(route.request());
        pairStartCalls.push(call);
        if (pairStartCalls.length === 1) {
            pairState = "failed";
            await fulfillSuccess(route, {
                started: true,
                state: "failed",
                error: RCS_PAIRING_FAILURE_MESSAGE
            });
            return;
        }
        pairState = "awaiting_emoji";
        await fulfillSuccess(route, { started: true, state: "awaiting_emoji", emoji: "🍕" });
    });

    await page.goto("/#/rcs");
    const cookies = page.getByRole("textbox", {
        name: "Paste the copied cURL command or raw cookie header"
    });
    await expect(cookies).toBeVisible();
    await expect.poll(() => pairStatusCalls.length).toBeGreaterThan(0);
    expect(statusCalls[0]).toEqual({ method: "GET", path: RCS_STATUS_PATH, body: null });
    expect(pairStatusCalls[0]).toEqual({ method: "GET", path: RCS_PAIR_STATUS_PATH, body: null });

    await cookies.fill("  SID=E2E_FIRST_COOKIE; HSID=fixture  ");
    await page.getByRole("button", { name: "Start pairing" }).press("Enter");
    await expect(page.getByText("Pairing failed", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry pairing" })).toBeVisible();
    expect(pairStartCalls).toEqual([
        {
            method: "POST",
            path: RCS_PAIR_START_PATH,
            body: { cookies: "SID=E2E_FIRST_COOKIE; HSID=fixture" }
        }
    ]);

    await cookies.fill("  SID=E2E_RETRY_COOKIE; HSID=fixture  ");
    await page.getByRole("button", { name: "Retry pairing" }).press("Space");
    await expect(page.getByRole("status", { name: "Waiting for RCS pairing confirmation" })).toBeVisible();
    await expect(page.getByText("🍕", { exact: true })).toBeVisible();
    await expect(
        page.getByText("Pairing started — watch for the confirmation emoji.", { exact: true }).last()
    ).toBeVisible();
    expect(pairStartCalls).toEqual([
        {
            method: "POST",
            path: RCS_PAIR_START_PATH,
            body: { cookies: "SID=E2E_FIRST_COOKIE; HSID=fixture" }
        },
        {
            method: "POST",
            path: RCS_PAIR_START_PATH,
            body: { cookies: "SID=E2E_RETRY_COOKIE; HSID=fixture" }
        }
    ]);
    expect(
        statusCalls.every(call => call.method === "GET" && call.path === RCS_STATUS_PATH && call.body === null)
    ).toBe(true);
    expect(
        pairStatusCalls.every(call => call.method === "GET" && call.path === RCS_PAIR_STATUS_PATH && call.body === null)
    ).toBe(true);
});

test("RCS re-authentication and confirmed Unpair use safe local results", async ({ page }) => {
    const statusCalls: RecordedRequest[] = [];
    const pairStatusCalls: RecordedRequest[] = [];
    const reauthCalls: RecordedRequest[] = [];
    const unpairCalls: RecordedRequest[] = [];
    let currentStatus: typeof RCS_DISCONNECTED_STATUS | typeof RCS_STATUS_RUNNING_FIXTURE | typeof RCS_UNPAIRED_STATUS =
        RCS_DISCONNECTED_STATUS;

    await page.route(`**${RCS_STATUS_PATH}`, async route => {
        statusCalls.push(recordRequest(route.request()));
        await fulfillSuccess(route, currentStatus);
    });
    await page.route(`**${RCS_PAIR_STATUS_PATH}`, async route => {
        pairStatusCalls.push(recordRequest(route.request()));
        await fulfillSuccess(route, { state: currentStatus.paired ? "paired" : "awaiting_cookies" });
    });
    await page.route(`**${RCS_REAUTH_PATH}`, async route => {
        reauthCalls.push(recordRequest(route.request()));
        currentStatus = RCS_STATUS_RUNNING_FIXTURE;
        await fulfillSuccess(route, RCS_REAUTH_COOKIES_APPLIED_FIXTURE);
    });
    await page.route(`**${RCS_UNPAIR_PATH}`, async route => {
        unpairCalls.push(recordRequest(route.request()));
        currentStatus = RCS_UNPAIRED_STATUS;
        await fulfillSuccess(route, RCS_UNPAIR_SUCCESS_FIXTURE);
    });

    await page.goto("/#/rcs");
    await expect(page.getByRole("status", { name: "RCS bridge is paired and disconnected" })).toBeVisible();
    const cookies = page.getByRole("textbox", {
        name: "Paste the copied cURL command or raw cookie header"
    });
    await cookies.fill("  SID=E2E_REAUTH_COOKIE; HSID=fixture  ");
    await page.getByRole("button", { name: "Re-authenticate" }).press("Enter");

    await expect(page.getByText("Fresh cookies applied — reconnecting…", { exact: true })).toBeVisible();
    await expect(page.getByRole("status", { name: "RCS bridge is paired and connected" })).toBeVisible();
    expect(reauthCalls).toEqual([
        {
            method: "POST",
            path: RCS_REAUTH_PATH,
            body: { cookies: "SID=E2E_REAUTH_COOKIE; HSID=fixture" }
        }
    ]);
    expect(statusCalls.length).toBeGreaterThanOrEqual(2);
    expect(
        statusCalls.every(call => call.method === "GET" && call.path === RCS_STATUS_PATH && call.body === null)
    ).toBe(true);
    await expect.poll(() => pairStatusCalls.length).toBeGreaterThan(0);
    expect(pairStatusCalls[0]).toEqual({ method: "GET", path: RCS_PAIR_STATUS_PATH, body: null });
    expect(
        pairStatusCalls.every(call => call.method === "GET" && call.path === RCS_PAIR_STATUS_PATH && call.body === null)
    ).toBe(true);

    const unpair = page.getByRole("button", { name: "Unpair" });
    await unpair.press("Space");
    const dialog = page.getByRole("dialog", { name: "Are you sure?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
        "This deletes the saved Google Messages session and clears locally cached RCS conversations"
    );
    expect(unpairCalls).toEqual([]);

    await dialog.getByRole("button", { name: "Yes" }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(
        page.getByText("Unpaired from Google Messages and cleared the local RCS cache.", { exact: true })
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Start pairing" })).toBeVisible();
    expect(unpairCalls).toEqual([
        {
            method: "POST",
            path: RCS_UNPAIR_PATH,
            body: {}
        }
    ]);
});

test("a populated Alerts page marks and clears the known row through keyboard menu actions", async ({ page }) => {
    const alertCalls: RecordedRequest[] = [];

    await page.route(`**${ALERTS_PATH}`, async route => {
        const call = recordRequest(route.request());
        alertCalls.push(call);
        if (call.method === "GET") {
            await fulfillSuccess(route, { alerts: [ADMIN_ALERT_FIXTURE] });
            return;
        }
        if (call.method === "DELETE") {
            await fulfillSuccess(route, CLEAR_ALERTS_SUCCESS_FIXTURE);
            return;
        }
        await fulfillFailure(route);
    });
    await page.route(`**${ALERTS_READ_PATH}`, async route => {
        alertCalls.push(recordRequest(route.request()));
        await fulfillSuccess(route, MARK_ALERTS_READ_SUCCESS_FIXTURE);
    });

    await page.goto("/#/alerts");
    const row = page.getByRole("row").filter({ hasText: ADMIN_ALERT_FIXTURE.value });
    await expect(row).toContainText("Unread");
    await expect(page.getByRole("heading", { name: "Notifications / Alerts (1)" })).toBeVisible();

    const manage = page.getByRole("button", { name: "Manage" });
    await manage.press("Enter");
    const clearItem = page.getByRole("menuitem", { name: "Clear Alerts" });
    const markReadItem = page.getByRole("menuitem", { name: "Mark All as Read" });
    await clearItem.focus();
    await expect(clearItem).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(markReadItem).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(row).toContainText("Read");
    await expect(row).not.toContainText("Unread");
    await expect(page.getByRole("heading", { name: "Notifications / Alerts", exact: true })).toBeVisible();
    expect(alertCalls).toEqual([
        { method: "GET", path: ALERTS_PATH, body: null },
        {
            method: "POST",
            path: ALERTS_READ_PATH,
            body: { ids: [ADMIN_ALERT_FIXTURE.id] }
        }
    ]);

    await manage.press("Space");
    await clearItem.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Are you sure?" });
    await expect(dialog).toContainText("Clear every alert from this server? This cannot be undone.");
    expect(alertCalls).toHaveLength(2);
    await dialog.getByRole("button", { name: "Clear Alerts" }).press("Space");

    await expect(dialog).toBeHidden();
    await expect(row).toHaveCount(0);
    // In main: the connection badge beside "Gator" is a status too.
    await expect(page.getByRole("main").getByRole("status")).toContainText("No alerts.");
    await expect(page.getByText("Successfully cleared Alerts!", { exact: true })).toBeVisible();
    expect(alertCalls).toEqual([
        { method: "GET", path: ALERTS_PATH, body: null },
        {
            method: "POST",
            path: ALERTS_READ_PATH,
            body: { ids: [ADMIN_ALERT_FIXTURE.id] }
        },
        { method: "DELETE", path: ALERTS_PATH, body: null }
    ]);
});

test("Devices reports the temporary daemon's real unconfigured test-notification result", async ({ page, request }) => {
    await ensurePushIsUnconfigured(request);
    await page.goto("/#/devices");
    await expect(page.getByRole("heading", { level: 1, name: "Devices", exact: true })).toBeVisible();

    const responsePromise = page.waitForResponse(response => {
        const url = new URL(response.url());
        return response.request().method() === "POST" && `${url.pathname}${url.search}` === TEST_NOTIFICATION_PATH;
    });
    const manage = page.getByRole("button", { name: "Manage" });
    await manage.press("Enter");
    const refreshItem = page.getByRole("menuitem", { name: "Refresh Devices" });
    const sendItem = page.getByRole("menuitem", { name: "Send Test Notification" });
    await refreshItem.focus();
    await expect(refreshItem).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(sendItem).toBeFocused();
    await page.keyboard.press("Enter");

    const response = await responsePromise;
    expect(response.status()).toBe(200);
    expect(recordRequest(response.request())).toEqual({
        method: "POST",
        path: TEST_NOTIFICATION_PATH,
        body: {}
    });
    const envelope = (await response.json()) as { data?: unknown };
    expect(envelope.data).toEqual({
        total: 0,
        sent: 0,
        failed: 0,
        configured: false
    });
    await expect(
        page.getByText("No push provider is configured yet — set up FCM or Web Push first.", { exact: true })
    ).toBeVisible();
});
