import { expect, test, type APIRequestContext, E2E_LOCAL_AUTH_HEADERS } from "./renderer-bridge-fixture.mts";

async function setSetupComplete(request: APIRequestContext, complete: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: complete ? "complete" : "required" }
    });
    expect(response.ok()).toBe(true);
}

async function purgeDevices(request: APIRequestContext): Promise<void> {
    const response = await request.post("/api/v1/admin/devices/purge", {
        headers: E2E_LOCAL_AUTH_HEADERS
    });
    expect(response.ok()).toBe(true);
}

async function clearFcm(request: APIRequestContext): Promise<void> {
    const response = await request.delete("/api/v1/admin/notifications/fcm/service-account", {
        headers: E2E_LOCAL_AUTH_HEADERS
    });
    expect(response.ok()).toBe(true);
}

test.beforeEach(async ({ request }) => {
    await purgeDevices(request);
    await setSetupComplete(request, true);
});

test.afterEach(async ({ request }) => {
    await purgeDevices(request);
    await clearFcm(request);
    await setSetupComplete(request, false);
});

test("Devices renders registered safe metadata, refreshes, and clears back to empty", async ({ page, request }) => {
    const initialLoad = page.waitForResponse(
        response => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/devices"
    );
    await page.goto("/#/devices");
    expect((await initialLoad).ok()).toBe(true);
    await expect(page.getByText("You have no devices registered with the server!")).toBeVisible();
    const manage = page.getByRole("button", { name: "Manage" });

    const registrationToken = "e2e-registration-token-never-rendered";
    const registration = await request.post("/api/v1/devices", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            name: "Pixel Browser Fixture",
            provider: "fcm",
            token: registrationToken
        }
    });
    expect(registration.ok()).toBe(true);
    const registrationEnvelope = (await registration.json()) as { data?: { id?: unknown } };
    const id = registrationEnvelope.data?.id;
    expect(id).toEqual(expect.any(String));
    if (typeof id !== "string") throw new Error("device registration response omitted its id");

    await manage.press("Enter");
    const refreshed = page.waitForResponse(
        response => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/devices"
    );
    await page.getByRole("menuitem", { name: "Refresh Devices" }).press("Enter");
    const refreshedResponse = await refreshed;
    expect(refreshedResponse.ok()).toBe(true);
    expect(await refreshedResponse.text()).not.toContain(registrationToken);

    const deviceRow = page.getByRole("row").filter({ hasText: "Pixel Browser Fixture" });
    await expect(deviceRow).toContainText(id);
    await expect(deviceRow).toContainText("FCM");
    await expect(page.getByText(registrationToken)).toHaveCount(0);

    await manage.press("Enter");
    await page.getByRole("menuitem", { name: "Clear notification registrations" }).press("Enter");
    const purged = page.waitForResponse(
        response =>
            response.request().method() === "POST" && new URL(response.url()).pathname === "/api/v1/admin/devices/purge"
    );
    const purgeDialog = page.getByRole("dialog", { name: "Are you sure?" });
    const declinePurge = purgeDialog.getByRole("button", { name: "No" });
    const acceptPurge = purgeDialog.getByRole("button", { name: "Yes" });
    await expect(declinePurge).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(acceptPurge).toBeFocused();
    await page.keyboard.press("Enter");
    expect((await purged).ok()).toBe(true);

    await expect(deviceRow).toHaveCount(0);
    await expect(page.getByText("You have no devices registered with the server!")).toBeVisible();
    await expect(manage).toBeFocused();
});

test("Contacts renders the isolated address-book fixture and refreshes through REST", async ({ page }) => {
    const contactsLoaded = page.waitForResponse(
        response => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/contact"
    );
    const permissionLoaded = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/contact/permission"
    );
    await page.goto("/#/contacts");
    expect((await contactsLoaded).ok()).toBe(true);
    expect((await permissionLoaded).ok()).toBe(true);

    await expect(page.getByText("Contacts (2)")).toBeVisible();
    await expect(page.getByText("Not Determined", { exact: true })).toBeVisible();
    await expect(page.getByText("Alice Browser Fixture")).toBeVisible();
    await expect(page.getByText("Bob Browser Fixture")).toBeVisible();

    await page.getByRole("textbox", { name: "Search contacts" }).fill("bob@example.test");
    await expect(page.getByText("Contacts (1)")).toBeVisible();
    await expect(page.getByText("Alice Browser Fixture")).toHaveCount(0);
    await expect(page.getByText("Bob Browser Fixture")).toBeVisible();

    await page.getByRole("textbox", { name: "Search contacts" }).clear();
    await page.getByRole("button", { name: "Manage" }).press("Enter");
    const refreshed = page.waitForResponse(
        response => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/contact"
    );
    await page.getByRole("menuitem", { name: "Refresh Contacts" }).press("Enter");
    expect((await refreshed).ok()).toBe(true);

    await expect(page.getByText("Contacts (2)")).toBeVisible();
    await expect(page.getByText("Successfully refreshed Contacts!")).toBeVisible();

    await page.getByRole("button", { name: "Permissions" }).press("Space");
    const permissionRefreshed = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/contact/permission"
    );
    await page.getByRole("menuitem", { name: "Refresh Permission Status" }).press("Enter");
    expect((await permissionRefreshed).ok()).toBe(true);
    await expect(page.getByText("Not Determined", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Permissions" }).press("Enter");
    const permissionRequested = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/v1/contact/permission/request"
    );
    await page.getByRole("menuitem", { name: "Request Permission" }).press("Space");
    expect((await permissionRequested).ok()).toBe(true);
    await expect(page.getByText("Authorized", { exact: true })).toBeVisible();
});

test("Contacts pagination and page reset are keyboard-operable with more than one page", async ({ page }) => {
    const contacts = Array.from({ length: 26 }, (_, index) => {
        const number = index + 1;
        return {
            id: `keyboard-contact-${number}`,
            displayName: `Keyboard Contact ${String(number).padStart(2, "0")}`,
            firstName: "Keyboard",
            lastName: `Contact ${number}`,
            phoneNumbers: [`+1555000${String(number).padStart(4, "0")}`],
            emails: [`contact-${number}@example.test`],
            hasAvatar: false,
            avatarEtag: null
        };
    });
    await page.route(/\/api\/v1\/contact(?:\?.*)?$/, async route => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                status: 200,
                message: "Success",
                data: { contacts }
            })
        });
    });

    await page.goto("/#/contacts");
    await expect(page.getByText("Contacts (26)")).toBeVisible();
    await expect(page.getByText("Keyboard Contact 01", { exact: true })).toBeVisible();
    await expect(page.getByText("Keyboard Contact 26", { exact: true })).toHaveCount(0);

    const pageTwo = page.getByRole("button", { name: "2", exact: true });
    await pageTwo.focus();
    await pageTwo.press("Enter");
    await expect(page.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Keyboard Contact 26", { exact: true })).toBeVisible();

    const previous = page.getByRole("button", { name: "Previous page" });
    await previous.focus();
    await previous.press("Space");
    await expect(page.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");

    const next = page.getByRole("button", { name: "Next page" });
    await next.focus();
    await next.press("Enter");
    await expect(page.getByText("Keyboard Contact 26", { exact: true })).toBeVisible();

    const pageOne = page.getByRole("button", { name: "1", exact: true });
    await pageOne.focus();
    await pageOne.press("Space");
    await expect(page.getByText("Keyboard Contact 01", { exact: true })).toBeVisible();

    await next.focus();
    await next.press("Enter");
    await expect(page.getByText("Keyboard Contact 26", { exact: true })).toBeVisible();

    const search = page.getByRole("textbox", { name: "Search contacts" });
    await search.fill("Keyboard Contact 01");
    await expect(page.getByText("Contacts (1)")).toBeVisible();
    await expect(page.getByText("Keyboard Contact 01", { exact: true })).toBeVisible();
    await expect(page.getByText("Keyboard Contact 26", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next page" })).toHaveCount(0);
});

test("Logs clears retained data through the privileged bridge and reports the exact result", async ({ page }) => {
    await page.goto("/#/logs");
    await expect(page.getByRole("heading", { name: "Logs & Debugging" })).toBeVisible();

    await page.getByRole("button", { name: "Manage" }).press("Enter");
    const cleared = page.waitForResponse(
        response =>
            response.request().method() === "DELETE" && new URL(response.url()).pathname === "/api/v1/diagnostics/logs"
    );
    await page.getByRole("menuitem", { name: "Clear Logs" }).press("Enter");

    const response = await cleared;
    expect(response.status()).toBe(200);
    const envelope = (await response.json()) as {
        status?: unknown;
        message?: unknown;
        data?: {
            memoryEntriesRemoved?: unknown;
            diskFilesRemoved?: unknown;
            diskBytesRemoved?: unknown;
            memoryCleared?: unknown;
            diskCleared?: unknown;
            complete?: unknown;
        };
    };
    expect(envelope.status).toBe(200);
    expect(envelope.message).toBe("Success");
    expect(envelope.data).toBeDefined();
    if (!envelope.data) throw new Error("clear-logs response omitted its data");

    const result = envelope.data;
    for (const field of ["memoryEntriesRemoved", "diskFilesRemoved", "diskBytesRemoved"] as const) {
        expect(result[field]).toEqual(expect.any(Number));
        expect(Number.isInteger(result[field])).toBe(true);
        expect(result[field]).toBeGreaterThanOrEqual(0);
    }
    expect(result.memoryCleared).toBe(true);
    expect(result.diskCleared).toBe(true);
    expect(result.complete).toBe(true);

    const successMessage =
        `Cleared ${result.memoryEntriesRemoved} in-memory log entr${result.memoryEntriesRemoved === 1 ? "y" : "ies"} ` +
        `and ${result.diskFilesRemoved} retained disk file${result.diskFilesRemoved === 1 ? "" : "s"} ` +
        `(${result.diskBytesRemoved} bytes).`;
    await expect(page.getByText(successMessage, { exact: true })).toBeVisible();
    await expect(page.getByText("Unable to complete the requested log action. Please try again.")).toHaveCount(0);
});

test("Notifications manages Web Push and FCM only through privileged typed routes", async ({ page }) => {
    await page.goto("/#/notifications");
    const fcmRegion = page.getByRole("region", { name: "Firebase Cloud Messaging configuration" });
    await expect(fcmRegion).toBeVisible();
    await expect(fcmRegion).toHaveAttribute("aria-busy", "false");

    const privateKey = "E2E_FCM_PRIVATE_KEY_NEVER_ECHOED";
    const savedFcm = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/v1/admin/notifications/fcm/service-account"
    );
    const serviceAccountChooser = page.waitForEvent("filechooser");
    await fcmRegion.getByLabel("Firebase service account JSON").press("Enter");
    await (
        await serviceAccountChooser
    ).setFiles({
        name: "e2e-firebase-service-account.json",
        mimeType: "application/json",
        buffer: Buffer.from(
            JSON.stringify({
                project_id: "e2e-fcm-project",
                client_email: "firebase-adminsdk@e2e-fcm-project.iam.gserviceaccount.com",
                private_key: privateKey,
                client_x509_cert_url: "https://private.example.test/certificate"
            })
        )
    });
    const savedFcmResponse = await savedFcm;
    expect(savedFcmResponse.status()).toBe(200);
    const savedFcmBody = await savedFcmResponse.text();
    expect(savedFcmBody).toContain('"success":true');
    expect(savedFcmBody).toContain('"projectId":"e2e-fcm-project"');
    expect(savedFcmBody).not.toContain(privateKey);
    expect(savedFcmBody).not.toMatch(/privateKey|private_key/i);
    await expect(fcmRegion.getByText("Configured", { exact: true })).toBeVisible();
    await expect(fcmRegion.getByText("Project: e2e-fcm-project", { exact: true })).toBeVisible();

    const clearedFcm = page.waitForResponse(
        response =>
            response.request().method() === "DELETE" &&
            new URL(response.url()).pathname === "/api/v1/admin/notifications/fcm/service-account"
    );
    await fcmRegion.getByRole("button", { name: "Clear", exact: true }).press("Enter");
    const clearedFcmResponse = await clearedFcm;
    expect(clearedFcmResponse.status()).toBe(200);
    const clearedFcmBody = await clearedFcmResponse.text();
    expect(clearedFcmBody).toContain('"success":true');
    expect(clearedFcmBody).not.toContain(privateKey);
    expect(clearedFcmBody).not.toMatch(/privateKey|private_key/i);

    const region = page.getByRole("region", { name: "Web Push configuration" });
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute("aria-busy", "false");

    const subject = page.getByRole("textbox", { name: /Contact subject/ });
    const requestedSubject = "mailto:e2e-push@example.test";
    await subject.fill(requestedSubject);
    const generatedKeys = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/v1/admin/notifications/webpush/keys"
    );
    await page.getByRole("button", { name: "Generate VAPID keys" }).press("Enter");

    const generatedResponse = await generatedKeys;
    expect(generatedResponse.status()).toBe(200);
    expect(generatedResponse.request().postDataJSON()).toEqual({ subject: requestedSubject });
    const generatedBody = await generatedResponse.text();
    expect(generatedBody).toContain('"success":true');
    expect(generatedBody).toContain('"publicKey"');
    expect(generatedBody).not.toMatch(/privateKey|vapidPrivateKey/i);
    await expect(page.getByText("Enabled", { exact: true })).toBeVisible();
    await expect(page.getByText("Web Push keys generated.", { exact: true })).toBeVisible();

    const disabled = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/api/v1/admin/notifications/webpush/disable"
    );
    await page.getByRole("button", { name: "Disable" }).press("Enter");
    expect((await disabled).status()).toBe(200);
    await expect(page.getByText("Disabled — keys retained", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Regenerate keys and enable" })).toBeVisible();
});

test("Guides loads its lazy route with the reviewed external destinations", async ({ page }) => {
    await page.goto("/#/guides");
    await expect(page.getByRole("heading", { name: "Help Guides & FAQ" })).toBeVisible();

    const guides = [
        ["Installation Guide", "https://bluebubbles.app/install"],
        ["Documentation & User Guide", "https://docs.bluebubbles.app"],
        ["FAQ", "https://bluebubbles.app/faq"]
    ] as const;

    for (const [name, href] of guides) {
        const link = page.getByRole("link", { name, exact: true });
        await expect(link).toHaveAttribute("href", href);
        await expect(link).toHaveAttribute("target", "_blank");
    }
    await expect(page.getByRole("link", { name: "BlueBubbles Web" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Source Code" })).toHaveCount(0);
    await expect(page.getByText("Gator is open source", { exact: false })).toHaveCount(0);
    await expect(page.getByText(/donat|sponsor/i)).toHaveCount(0);
});
