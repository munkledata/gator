import type { Route } from "@playwright/test";
import {
    FIREBASE_SETUP_IDLE_FIXTURE,
    GENERATE_VAPID_KEYS_SUCCESS_FIXTURE,
    SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE,
    START_FIREBASE_SETUP_SUCCESS_FIXTURE,
    WEBPUSH_MUTATION_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import {
    E2E_DAEMON_ORIGIN,
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    recordedShellChannels,
    test,
    type APIRequestContext,
    type Locator,
    type Page,
    type Request
} from "./renderer-bridge-fixture.mts";

type RecordedRequest = {
    method: string;
    path: string;
    body: unknown;
};

const CONFIG_PATH = "/api/v1/admin/config";
const FCM_STATUS_PATH = "/api/v1/notifications/fcm/status";
const FCM_OAUTH_CLIENT_PATH = "/api/v1/admin/notifications/fcm/oauth-client";
const FCM_SETUP_PATH = "/api/v1/admin/notifications/fcm/setup";
const FCM_SETUP_STATUS_PATH = "/api/v1/admin/notifications/fcm/setup/status";
const WEBPUSH_STATUS_PATH = "/api/v1/notifications/webpush/status";
const WEBPUSH_KEYS_PATH = "/api/v1/admin/notifications/webpush/keys";
const WEBPUSH_SUBJECT_PATH = "/api/v1/admin/notifications/webpush/subject";
const WEBPUSH_DISABLE_PATH = "/api/v1/admin/notifications/webpush/disable";

const FCM_UNCONFIGURED_STATUS = {
    configured: false,
    projectId: null,
    clientEmail: null,
    oauthClientConfigured: false
} as const;

const WEBPUSH_UNCONFIGURED_STATUS = {
    publicKey: null,
    enabled: false,
    configured: false,
    subject: ""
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
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ status: 503, message: "Service Unavailable", data: null })
    });
}

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post(CONFIG_PATH, {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

async function activate(target: Locator, key: "Enter" | "Space" = "Enter"): Promise<void> {
    // A disabled button ignores focus(); Retry stays disabled until both Firebase status reads finish.
    await expect(target).toBeEnabled();
    await target.focus();
    await expect(target).toBeFocused();
    await target.press(key);
}

async function gotoNotifications(page: Page): Promise<void> {
    await page.goto("/#/notifications");
    await expect(page.getByRole("heading", { level: 1, name: "Notifications" })).toBeVisible();
}

test.beforeEach(async ({ request }) => {
    await setSetupComplete(request, true);
});

test.afterEach(async ({ request }) => {
    await setSetupComplete(request, false);
});

test("Firebase status recovery and every conditional OAuth action work from the keyboard", async ({ page }) => {
    const oauthWrites: RecordedRequest[] = [];
    const setupStarts: RecordedRequest[] = [];
    let statusReads = 0;
    let oauthClientConfigured = false;
    let googleRequests = 0;

    await page.route(`**${FCM_STATUS_PATH}`, async route => {
        statusReads += 1;
        if (statusReads === 1) {
            await fulfillFailure(route);
            return;
        }
        await fulfillSuccess(route, {
            ...FCM_UNCONFIGURED_STATUS,
            oauthClientConfigured
        });
    });
    await page.route(`**${FCM_SETUP_STATUS_PATH}`, route => fulfillSuccess(route, FIREBASE_SETUP_IDLE_FIXTURE));
    await page.route(`**${FCM_OAUTH_CLIENT_PATH}`, async route => {
        oauthWrites.push(recordRequest(route.request()));
        oauthClientConfigured = true;
        await fulfillSuccess(route, SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE);
    });
    await page.route(`**${FCM_SETUP_PATH}`, async route => {
        setupStarts.push(recordRequest(route.request()));
        await fulfillSuccess(route, START_FIREBASE_SETUP_SUCCESS_FIXTURE);
    });
    await page.route(`**${WEBPUSH_STATUS_PATH}`, route => fulfillSuccess(route, WEBPUSH_UNCONFIGURED_STATUS));
    await page.route("https://accounts.google.com/**", async route => {
        googleRequests += 1;
        await route.abort("blockedbyclient");
    });

    await gotoNotifications(page);
    const region = page.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
    await expect(region.getByRole("alert")).toContainText("Firebase status unavailable");

    await activate(region.getByRole("button", { name: "Retry Firebase status checks" }), "Space");
    const clientId = region.getByRole("textbox", { name: "OAuth Client ID" });
    const clientSecret = region.getByRole("textbox", { name: /Client Secret/ });
    await expect(clientId).toBeEnabled();
    await clientId.fill("  keyboard-client.apps.googleusercontent.com  ");
    await clientSecret.fill("  keyboard-client-secret  ");
    await activate(region.getByRole("button", { name: "Save client" }), "Enter");

    const automaticSetup = region.getByRole("button", { name: "Set up automatically with Google" });
    await expect(automaticSetup).toBeVisible();
    expect(oauthWrites).toEqual([
        {
            method: "PUT",
            path: FCM_OAUTH_CLIENT_PATH,
            body: {
                clientId: "keyboard-client.apps.googleusercontent.com",
                clientSecret: "keyboard-client-secret"
            }
        }
    ]);

    await activate(region.getByRole("button", { name: "Change OAuth client" }), "Space");
    await expect(clientId).toHaveValue("");
    await expect(region.getByRole("button", { name: "Cancel" })).toBeVisible();
    await activate(region.getByRole("button", { name: "Cancel" }), "Enter");
    await expect(automaticSetup).toBeVisible();

    await activate(automaticSetup, "Space");
    await expect(region.getByText("Opening Google sign-in in your browser…", { exact: true })).toBeVisible();
    await expect.poll(() => recordedShellChannels(page)).toContain("open-external");
    expect(setupStarts).toEqual([
        {
            method: "POST",
            path: FCM_SETUP_PATH,
            body: {}
        }
    ]);
    expect(statusReads).toBe(3);
    expect(googleRequests).toBe(0);
});

test("Web Push recovery, copy, save, rotate, disable, and re-enable work from the keyboard", async ({
    context,
    page
}) => {
    const subjectWrites: RecordedRequest[] = [];
    const keyWrites: RecordedRequest[] = [];
    const disableWrites: RecordedRequest[] = [];
    let statusReads = 0;
    let keyVersion = 1;
    let webPushStatus = {
        publicKey: `keyboard-public-key-${keyVersion}`,
        enabled: true,
        configured: true,
        subject: "mailto:initial@example.test"
    };

    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: E2E_DAEMON_ORIGIN
    });
    await page.route(`**${FCM_STATUS_PATH}`, route => fulfillSuccess(route, FCM_UNCONFIGURED_STATUS));
    await page.route(`**${FCM_SETUP_STATUS_PATH}`, route => fulfillSuccess(route, FIREBASE_SETUP_IDLE_FIXTURE));
    await page.route(`**${WEBPUSH_STATUS_PATH}`, async route => {
        statusReads += 1;
        if (statusReads === 1) {
            await fulfillFailure(route);
            return;
        }
        await fulfillSuccess(route, webPushStatus);
    });
    await page.route(`**${WEBPUSH_SUBJECT_PATH}`, async route => {
        subjectWrites.push(recordRequest(route.request()));
        const body = requestBody(route.request()) as { subject?: unknown };
        if (typeof body.subject === "string") webPushStatus = { ...webPushStatus, subject: body.subject };
        await fulfillSuccess(route, WEBPUSH_MUTATION_SUCCESS_FIXTURE);
    });
    await page.route(`**${WEBPUSH_KEYS_PATH}`, async route => {
        keyWrites.push(recordRequest(route.request()));
        const body = requestBody(route.request()) as { subject?: unknown };
        keyVersion += 1;
        webPushStatus = {
            ...webPushStatus,
            publicKey: `keyboard-public-key-${keyVersion}`,
            enabled: true,
            configured: true,
            ...(typeof body.subject === "string" ? { subject: body.subject } : {})
        };
        await fulfillSuccess(route, {
            ...GENERATE_VAPID_KEYS_SUCCESS_FIXTURE,
            publicKey: webPushStatus.publicKey
        });
    });
    await page.route(`**${WEBPUSH_DISABLE_PATH}`, async route => {
        disableWrites.push(recordRequest(route.request()));
        webPushStatus = { ...webPushStatus, enabled: false };
        await fulfillSuccess(route, WEBPUSH_MUTATION_SUCCESS_FIXTURE);
    });

    await gotoNotifications(page);
    const region = page.getByRole("region", { name: "Web Push configuration" });
    await expect(region.getByRole("alert")).toContainText("Web Push error");
    await activate(region.getByRole("button", { name: "Retry status check" }), "Enter");
    await expect(region.getByText("Enabled", { exact: true })).toBeVisible();

    await activate(region.getByRole("button", { name: "Copy" }), "Space");
    await expect(region.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("keyboard-public-key-1");

    const subject = region.getByRole("textbox", { name: /Contact subject/ });
    const updatedSubject = "mailto:keyboard@example.test";
    await subject.fill(updatedSubject);
    await activate(region.getByRole("button", { name: "Save subject" }), "Enter");
    // A disabled Save button is observable both during the write and after a successful save.
    // Wait for the authoritative status reread to finish before focusing the next action.
    await expect(region).toHaveAttribute("aria-busy", "false");
    await expect(subject).toHaveValue(updatedSubject);
    await expect(region.getByRole("button", { name: "Save subject" })).toBeDisabled();
    expect(subjectWrites).toEqual([
        {
            method: "PUT",
            path: WEBPUSH_SUBJECT_PATH,
            body: { subject: updatedSubject }
        }
    ]);

    const regenerate = region.getByRole("button", { name: "Regenerate keys" });
    await expect(regenerate).toBeEnabled();
    await activate(regenerate, "Space");
    await expect(region.getByText("keyboard-public-key-2", { exact: true })).toBeVisible();
    await expect(region).toHaveAttribute("aria-busy", "false");

    await activate(region.getByRole("button", { name: "Disable" }), "Enter");
    await expect(region.getByText("Disabled — keys retained", { exact: true })).toBeVisible();
    await expect(region).toHaveAttribute("aria-busy", "false");
    const reenable = region.getByRole("button", { name: "Regenerate keys and enable" });
    await expect(reenable).toBeVisible();

    await activate(reenable, "Space");
    await expect(region.getByText("keyboard-public-key-3", { exact: true })).toBeVisible();
    await expect(region).toHaveAttribute("aria-busy", "false");
    await expect(region.getByText("Enabled", { exact: true })).toBeVisible();
    await expect(region.getByRole("button", { name: "Disable" })).toBeVisible();

    expect(keyWrites).toEqual([
        { method: "POST", path: WEBPUSH_KEYS_PATH, body: { subject: updatedSubject } },
        { method: "POST", path: WEBPUSH_KEYS_PATH, body: { subject: updatedSubject } }
    ]);
    expect(disableWrites).toEqual([
        {
            method: "POST",
            path: WEBPUSH_DISABLE_PATH,
            body: {}
        }
    ]);
    expect(statusReads).toBe(6);
});
