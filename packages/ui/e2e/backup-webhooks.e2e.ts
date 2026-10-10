import {
    expect,
    test,
    type APIRequestContext,
    type APIResponse,
    type Locator,
    type Page,
    type Request,
    type Response,
    E2E_LOCAL_AUTH_HEADERS
} from "./renderer-bridge-fixture.mts";

async function updateConfig(
    request: APIRequestContext,
    config: Record<string, string | number | boolean>
): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: config
    });
    expect(response.ok()).toBe(true);
}

async function resetConfig(request: APIRequestContext, setupComplete: boolean): Promise<void> {
    await updateConfig(request, {
        setupState: setupComplete ? "complete" : "required",
        messageBackupEnabled: false,
        messageBackupDestinationType: "folder",
        messageBackupFolderPath: "",
        messageBackupSmbUrl: "",
        messageBackupSmbUsername: "",
        messageBackupSmbPassword: "",
        messageBackupInterval: "daily",
        messageBackupRetainSnapshots: 7
    });
}

async function clearWebhooks(request: APIRequestContext): Promise<void> {
    const response = await request.get("/api/v1/webhook", { headers: E2E_LOCAL_AUTH_HEADERS });
    expect(response.ok()).toBe(true);
    const envelope = (await response.json()) as { data?: { webhooks?: unknown } };
    const webhooks = envelope.data?.webhooks;
    if (!Array.isArray(webhooks)) throw new Error("webhook list response omitted its collection");

    for (const value of webhooks) {
        const id = (value as { id?: unknown }).id;
        if (typeof id !== "string") throw new Error("webhook list response contained an invalid id");
        const removed = await request.delete(`/api/v1/webhook/${encodeURIComponent(id)}`, {
            headers: E2E_LOCAL_AUTH_HEADERS
        });
        expect(removed.ok()).toBe(true);
    }
}

function responsePath(response: Response | APIResponse | Request): string {
    return new URL(response.url()).pathname;
}

function isConfigWrite(response: Response, key: string, value: unknown): boolean {
    if (response.request().method() !== "POST" || responsePath(response) !== "/api/v1/admin/config") {
        return false;
    }
    const body = response.request().postDataJSON() as Record<string, unknown>;
    return body[key] === value;
}

async function focusVisual(locator: Locator): Promise<{
    hasVisibleIndicator: boolean;
    signature: string;
}> {
    return locator.evaluate(element => {
        const labelled = element instanceof HTMLInputElement ? [...(element.labels ?? [])] : [];
        const styledElements = [element, element.parentElement, element.nextElementSibling, ...labelled].filter(
            (candidate): candidate is HTMLElement => candidate instanceof HTMLElement
        );
        const styles = styledElements.map(candidate => getComputedStyle(candidate));
        return {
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

async function expectVisibleKeyboardFocus(target: Locator, unfocusedSignature: string): Promise<void> {
    await expect(target).toBeFocused();
    expect(await target.evaluate(element => element.matches(":focus-visible"))).toBe(true);
    const focused = await focusVisual(target);
    expect(
        focused.hasVisibleIndicator || focused.signature !== unfocusedSignature,
        "keyboard focus must draw an outline/shadow or change a computed visual style"
    ).toBe(true);
}

async function tabToVisibleKeyboardFocus(page: Page, target: Locator, limit = 30): Promise<void> {
    const unfocused = await focusVisual(target);
    for (let attempt = 0; attempt < limit; attempt += 1) {
        await page.keyboard.press("Tab");
        if (await target.evaluate(element => element === document.activeElement)) break;
    }
    await expectVisibleKeyboardFocus(target, unfocused.signature);
}

test.beforeEach(async ({ request }) => {
    await clearWebhooks(request);
    await resetConfig(request, true);
});

test.afterEach(async ({ request }) => {
    await clearWebhooks(request);
    await resetConfig(request, false);
});

test("Message Backup renders idle status and safely rejects an unconfigured destination", async ({ page }) => {
    const initialStatus = page.waitForResponse(
        response => response.request().method() === "GET" && responsePath(response) === "/api/v1/message-backup/status"
    );
    await page.goto("/#/settings");
    const initialStatusResponse = await initialStatus;
    expect(initialStatusResponse.ok()).toBe(true);
    const initialEnvelope = (await initialStatusResponse.json()) as { data?: unknown };
    expect(initialEnvelope.data).toEqual({
        running: false,
        testing: false,
        runId: null,
        nextDueAt: null,
        runs: []
    });

    const enabled = page.waitForResponse(response => isConfigWrite(response, "message_backup_enabled", true));
    const backupToggle = page.getByRole("switch", {
        name: "Automatically back up messages and attachments"
    });
    await expect(backupToggle).not.toBeChecked();
    await backupToggle.press("Space");
    expect((await enabled).ok()).toBe(true);
    await expect(backupToggle).toBeChecked();

    const statusRegion = page.getByRole("region", { name: "Message backup status" });
    await expect(statusRegion).toContainText("No backups yet.");

    const probe = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            responsePath(response) === "/api/v1/message-backup/test-connection"
    );
    const statusRefresh = page.waitForResponse(
        response => response.request().method() === "GET" && responsePath(response) === "/api/v1/message-backup/status"
    );
    await page.getByRole("button", { name: "Test connection" }).press("Enter");
    const probeResponse = await probe;
    expect(probeResponse.status()).toBe(400);
    const probeEnvelope = (await probeResponse.json()) as {
        error?: { message?: unknown; type?: unknown; retryable?: unknown };
    };
    expect(probeEnvelope.error).toEqual({
        type: "message_backup_destination_not_configured",
        retryable: false,
        message: "No backup folder is configured."
    });
    expect(probeEnvelope.error?.message).toBe("No backup folder is configured.");
    expect((await statusRefresh).ok()).toBe(true);

    // The dashboard shows its own sentence for this reviewed error type, never the server's text.
    await expect(page.getByText("No backup folder is configured.", { exact: true })).toBeVisible();
    await expect(statusRegion).toContainText("No backups yet.");

    const disabled = page.waitForResponse(response => isConfigWrite(response, "message_backup_enabled", false));
    await backupToggle.press("Space");
    expect((await disabled).ok()).toBe(true);
    await expect(backupToggle).not.toBeChecked();
});

test("Message Backup configures the full Windows share branch from the keyboard without contacting SMB", async ({
    page
}) => {
    await page.goto("/#/settings");

    const backupToggle = page.getByRole("switch", {
        name: "Automatically back up messages and attachments"
    });
    const enabled = page.waitForResponse(response => isConfigWrite(response, "message_backup_enabled", true));
    await tabToVisibleKeyboardFocus(page, backupToggle, 120);
    await page.keyboard.press("Space");
    expect((await enabled).ok()).toBe(true);

    const localFolder = page.getByRole("radio", { name: "Local folder" });
    const windowsShare = page.getByRole("radio", { name: "Windows share (SMB)" });
    await tabToVisibleKeyboardFocus(page, localFolder);
    const windowsShareUnfocused = await focusVisual(windowsShare);
    const destinationWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_destination_type", "smb")
    );
    await page.keyboard.press("ArrowRight");
    expect((await destinationWrite).ok()).toBe(true);
    await expectVisibleKeyboardFocus(windowsShare, windowsShareUnfocused.signature);
    await expect(windowsShare).toBeChecked();

    const shareAddress = page.getByRole("textbox", { name: "Share address" });
    await tabToVisibleKeyboardFocus(page, shareAddress);
    await page.keyboard.type("smb://keyboard-nas/backups");
    const addressWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_smb_url", "smb://keyboard-nas/backups")
    );
    const username = page.getByRole("textbox", { name: "Username" });
    await tabToVisibleKeyboardFocus(page, username);
    expect((await addressWrite).ok()).toBe(true);
    await page.keyboard.type("keyboard-backup-user");
    const usernameWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_smb_username", "keyboard-backup-user")
    );
    const password = page.getByLabel("Password", { exact: true });
    await tabToVisibleKeyboardFocus(page, password);
    expect((await usernameWrite).ok()).toBe(true);
    const temporaryPassword = "e2e-smb-password-never-returned";
    await page.keyboard.type(temporaryPassword);
    const passwordWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_smb_password", temporaryPassword)
    );
    const interval = page.getByRole("combobox", { name: "Back up every" });
    await tabToVisibleKeyboardFocus(page, interval);
    const passwordWriteResponse = await passwordWrite;
    expect(passwordWriteResponse.ok()).toBe(true);
    expect(await passwordWriteResponse.text()).not.toContain(temporaryPassword);

    const intervalWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_interval", "weekly")
    );
    await page.keyboard.press("w");
    expect((await intervalWrite).ok()).toBe(true);
    await expect(interval).toHaveValue("weekly");

    const retention = page.getByRole("spinbutton", { name: "Keep last (snapshots)" });
    await tabToVisibleKeyboardFocus(page, retention);
    await page.keyboard.press("Meta+A");
    const retentionWrite = page.waitForResponse(response =>
        isConfigWrite(response, "message_backup_retain_snapshots", 12)
    );
    await page.keyboard.type("12");
    // Leaving the box saves the number. Go back, not forward: Test connection stays disabled
    // until that save settles, so a forward Tab could skip past it.
    await page.keyboard.press("Shift+Tab");
    expect((await retentionWrite).ok()).toBe(true);
    await expect(retention).toHaveValue("12");

    await tabToVisibleKeyboardFocus(page, page.getByRole("button", { name: "Test connection" }));
    await tabToVisibleKeyboardFocus(page, page.getByRole("button", { name: "Back up now" }));

    await page.reload();
    await expect(windowsShare).toBeChecked();
    await expect(shareAddress).toHaveValue("smb://keyboard-nas/backups");
    await expect(username).toHaveValue("keyboard-backup-user");
    await expect(password).toHaveValue("");
    await expect(interval).toHaveValue("weekly");
    await expect(retention).toHaveValue("12");
});

test("Webhooks rejects a private target, then creates, reloads, and deletes safe metadata", async ({ page }) => {
    const initialList = page.waitForResponse(
        response => response.request().method() === "GET" && responsePath(response) === "/api/v1/webhook"
    );
    await page.goto("/#/webhooks");
    expect((await initialList).ok()).toBe(true);
    await expect(page.getByText("Webhooks (0)")).toBeVisible();
    await expect(page.getByText("No webhooks are registered.")).toBeVisible();

    await page.getByRole("button", { name: "Manage" }).press("Enter");
    await page.getByRole("menuitem", { name: "Add Webhook" }).press("Enter");
    const createDialog = page.getByRole("dialog", { name: "Add a new Webhook" });
    await expect(createDialog).toBeVisible();

    const urlInput = createDialog.getByRole("textbox", { name: "URL" });
    await expect(urlInput).toBeFocused();
    await urlInput.fill("https://127.0.0.1/private-target");
    const createRequests: Request[] = [];
    page.on("request", request => {
        if (request.method() === "POST" && responsePath(request) === "/api/v1/webhook") {
            createRequests.push(request);
        }
    });
    await urlInput.press("Enter");
    await expect(createDialog.getByRole("alert")).toHaveText("Enter a public HTTPS webhook URL.");
    await expect(urlInput).toHaveAccessibleDescription("Enter a public HTTPS webhook URL.");
    await expect(urlInput).toBeFocused();
    expect(createRequests).toHaveLength(0);
    await expect(page.getByText("Webhooks (0)")).toBeVisible();
    await expect(page.getByText("https://127.0.0.1/private-target", { exact: true })).toHaveCount(0);

    const webhookUrl = "https://hooks.example.test/gator-browser-fixture";
    const signingSecret = "e2e-signing-secret-never-returned";
    await urlInput.fill(webhookUrl);
    const eventSubscriptions = createDialog.getByRole("textbox", { name: "Event Subscriptions" });
    await tabToVisibleKeyboardFocus(page, eventSubscriptions);
    await eventSubscriptions.press("Backspace");
    await expect(createDialog.getByRole("checkbox", { name: "All Events" })).not.toBeChecked();
    await expect(createDialog.getByText("0 selected", { exact: true })).toBeVisible();
    await eventSubscriptions.press("Enter");
    const eventsAlert = createDialog.getByRole("alert");
    await expect(eventsAlert).toHaveText("Please select at least 1 event to subscribe to!");
    await expect(eventSubscriptions).toHaveAccessibleDescription("Please select at least 1 event to subscribe to!");
    await expect(eventSubscriptions).toBeFocused();
    expect(await eventSubscriptions.evaluate(element => element.matches(":focus-visible"))).toBe(true);
    expect(createRequests).toHaveLength(0);
    const newMessages = createDialog.getByRole("checkbox", { name: "New Messages" });
    await tabToVisibleKeyboardFocus(page, newMessages);
    await page.keyboard.press("Space");
    await expect(newMessages).toBeChecked();
    await expect(eventsAlert).toHaveCount(0);
    const messageDeletions = createDialog.getByRole("checkbox", { name: "Message Deletions" });
    await tabToVisibleKeyboardFocus(page, messageDeletions);
    await page.keyboard.press("Space");
    await expect(messageDeletions).toBeChecked();
    await expect(createDialog.getByText("2 selected", { exact: true })).toBeVisible();
    await createDialog.getByRole("textbox", { name: "Signing Secret (optional)" }).fill(signingSecret);
    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => {
        releaseCreate = resolve;
    });
    await page.route(/\/api\/v1\/webhook(?:\?.*)?$/, async route => {
        if (route.request().method() === "POST") await createGate;
        await route.fallback();
    });
    const createRequest = page.waitForRequest(
        request => request.method() === "POST" && responsePath(request) === "/api/v1/webhook"
    );
    const created = page.waitForResponse(
        response => response.request().method() === "POST" && responsePath(response) === "/api/v1/webhook"
    );
    await createDialog.getByRole("textbox", { name: "Signing Secret (optional)" }).press("Enter");
    const pendingCreate = await createRequest;
    const pendingCreateBody = pendingCreate.postDataJSON() as Record<string, unknown>;
    expect(pendingCreateBody).toMatchObject({
        url: webhookUrl,
        secret: signingSecret
    });
    expect(pendingCreateBody.events).toEqual(["new-message", "message-deleted"]);
    try {
        await expect(createDialog.getByRole("form", { name: "Create webhook" })).toHaveAttribute("aria-busy", "true");
        await expect(createDialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(createDialog).toBeVisible();
        await page.mouse.click(5, 5);
        await expect(createDialog).toBeVisible();
        expect(createRequests).toHaveLength(1);
    } finally {
        releaseCreate();
    }
    const createdResponse = await created;
    expect(createdResponse.ok()).toBe(true);
    expect(createRequests).toHaveLength(1);
    expect(await createdResponse.text()).not.toContain(signingSecret);

    await expect(page.getByText("Webhooks (1)")).toBeVisible();
    await expect(page.getByRole("button", { name: "Manage" })).toBeFocused();
    await expect(page.getByText(webhookUrl, { exact: true })).toBeVisible();
    await expect(page.getByText("Configured", { exact: true })).toBeVisible();
    await expect(page.getByText(signingSecret, { exact: true })).toHaveCount(0);

    const reloadedList = page.waitForResponse(
        response => response.request().method() === "GET" && responsePath(response) === "/api/v1/webhook"
    );
    await page.reload();
    const reloadedResponse = await reloadedList;
    expect(reloadedResponse.ok()).toBe(true);
    expect(await reloadedResponse.text()).not.toContain(signingSecret);
    await expect(page.getByText(webhookUrl, { exact: true })).toBeVisible();

    const updateRequests: Request[] = [];
    page.on("request", request => {
        if (request.method() === "PUT" && responsePath(request).startsWith("/api/v1/webhook/")) {
            updateRequests.push(request);
        }
    });

    const editWebhook = page.getByRole("button", { name: `Edit webhook ${webhookUrl}` });
    await editWebhook.press("Space");
    let editDialog = page.getByRole("dialog", { name: "Edit Webhook" });
    await expect(editDialog).toBeVisible();
    await expect(editDialog).toContainText(
        "A signing secret is configured. Its value is hidden and cannot be prefilled."
    );
    await expect(editDialog.getByRole("radio", { name: "Keep existing secret" })).toBeChecked();
    await expect(editDialog.getByRole("textbox", { name: "New signing secret" })).toHaveCount(0);

    const keptSecret = page.waitForResponse(
        response => response.request().method() === "PUT" && responsePath(response).startsWith("/api/v1/webhook/")
    );
    await editDialog.getByRole("button", { name: "Save" }).press("Enter");
    const keptSecretResponse = await keptSecret;
    expect(keptSecretResponse.ok()).toBe(true);
    expect(updateRequests.at(-1)?.postDataJSON()).not.toHaveProperty("secret");
    expect(await keptSecretResponse.text()).not.toContain(signingSecret);
    await expect(editWebhook).toBeFocused();

    await editWebhook.press("Enter");
    editDialog = page.getByRole("dialog", { name: "Edit Webhook" });
    await editDialog.getByRole("radio", { name: "Replace secret" }).press("Space");
    const replacementInput = editDialog.getByRole("textbox", { name: "New signing secret" });
    await expect(replacementInput).toBeVisible();
    await editDialog.getByRole("button", { name: "Save" }).press("Enter");
    await expect(editDialog.getByRole("alert")).toHaveText("Please enter a replacement signing secret!");
    await expect(replacementInput).toBeFocused();

    const replacementSecret = "e2e-replacement-secret-never-returned";
    await replacementInput.fill(replacementSecret);
    const replacedSecret = page.waitForResponse(
        response => response.request().method() === "PUT" && responsePath(response).startsWith("/api/v1/webhook/")
    );
    await editDialog.getByRole("button", { name: "Save" }).press("Space");
    const replacedSecretResponse = await replacedSecret;
    expect(replacedSecretResponse.ok()).toBe(true);
    expect(updateRequests.at(-1)?.postDataJSON()).toMatchObject({ secret: replacementSecret });
    expect(await replacedSecretResponse.text()).not.toContain(replacementSecret);
    await expect(editWebhook).toBeFocused();

    await editWebhook.press("Space");
    editDialog = page.getByRole("dialog", { name: "Edit Webhook" });
    await editDialog.getByRole("radio", { name: "Remove secret" }).press("Space");
    const updatesBeforeCancel = updateRequests.length;
    await editDialog.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(editDialog).toBeHidden();
    await expect(editWebhook).toBeFocused();
    expect(updateRequests).toHaveLength(updatesBeforeCancel);

    await editWebhook.press("Enter");
    editDialog = page.getByRole("dialog", { name: "Edit Webhook" });
    await editDialog.getByRole("radio", { name: "Remove secret" }).press("Space");
    const removedSecret = page.waitForResponse(
        response => response.request().method() === "PUT" && responsePath(response).startsWith("/api/v1/webhook/")
    );
    await editDialog.getByRole("button", { name: "Save" }).press("Enter");
    const removedSecretResponse = await removedSecret;
    expect(removedSecretResponse.ok()).toBe(true);
    expect(updateRequests.at(-1)?.postDataJSON()).toMatchObject({ secret: null });
    expect(await removedSecretResponse.text()).not.toContain(replacementSecret);
    await expect(page.getByText("Not configured", { exact: true })).toBeVisible();
    await expect(editWebhook).toBeFocused();

    await page.getByRole("button", { name: `Delete webhook ${webhookUrl}` }).press("Enter");
    const deleteDialog = page.getByRole("dialog", { name: "Delete webhook?" });
    await expect(deleteDialog).toContainText(webhookUrl);
    const removed = page.waitForResponse(
        response => response.request().method() === "DELETE" && responsePath(response).startsWith("/api/v1/webhook/")
    );
    await deleteDialog.getByRole("button", { name: "Delete" }).press("Enter");
    expect((await removed).ok()).toBe(true);

    await expect(page.getByText("Webhooks (0)")).toBeVisible();
    await expect(page.getByText("No webhooks are registered.")).toBeVisible();
    await expect(page.getByText(webhookUrl, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Manage" })).toBeFocused();
});

test("Webhooks load failure exposes a keyboard retry and restores the real list", async ({ page }) => {
    await page.goto("/#/");
    await expect(page.getByRole("heading", { level: 1, name: "Server Information" })).toBeVisible();

    let listReads = 0;
    await page.route(/\/api\/v1\/webhook(?:\?.*)?$/, async route => {
        if (route.request().method() !== "GET") {
            await route.fallback();
            return;
        }
        listReads += 1;
        if (listReads === 1) {
            await route.fulfill({
                status: 503,
                contentType: "application/json",
                body: JSON.stringify({
                    status: 503,
                    message: "Unavailable",
                    error: { message: "fixture webhook read failed" }
                })
            });
            return;
        }
        // Let the renderer-boundary fixture add the privileged local header on retries.
        await route.fallback();
    });

    const webhooksLink = page.getByRole("link", { name: "API & Webhooks" });
    await webhooksLink.focus();
    await webhooksLink.press("Enter");
    await expect(page.getByText("Webhooks could not be loaded. Please try again.", { exact: true })).toBeVisible();
    const retry = page.getByRole("button", { name: "Retry loading webhooks" });
    await retry.focus();
    await retry.press("Enter");
    await expect(page.getByText("Webhooks (0)")).toBeVisible();
    await expect(page.getByText("No webhooks are registered.")).toBeVisible();
    expect(listReads).toBe(2);
});
