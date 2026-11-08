import {
    expect,
    recordedAdminRoutes,
    test,
    type APIRequestContext,
    type Locator,
    type Page,
    E2E_LOCAL_AUTH_HEADERS
} from "./renderer-bridge-fixture.mts";

/**
 * The scheduled-message calls this page load sent through the desktop shell's bridge. In the app,
 * Electron main asks on the Mac before it creates or changes a scheduled message, and the daemon
 * refuses both to the dashboard's own session; listing and deleting stay ordinary requests.
 */
async function bridgedScheduledMessageRoutes(page: Page): Promise<string[]> {
    return (await recordedAdminRoutes(page)).filter(route => route.includes("/api/v1/scheduled-message"));
}

async function setScheduledMessageTestConfig(request: APIRequestContext, enabled: boolean): Promise<void> {
    const response = await request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            setupState: enabled ? "complete" : "required"
        }
    });
    expect(response.ok()).toBe(true);
}

async function clearSchedules(request: APIRequestContext): Promise<void> {
    const response = await request.delete("/api/v1/scheduled-message", {
        headers: E2E_LOCAL_AUTH_HEADERS
    });
    expect(response.ok()).toBe(true);
}

function tomorrowLocalInput(): string {
    const date = new Date(Date.now() + 24 * 60 * 60 * 1_000);
    const pad = (value: number): string => String(value).padStart(2, "0");
    return (
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        `T${pad(date.getHours())}:${pad(date.getMinutes())}`
    );
}

async function tabUntilFocused(page: Page, target: Locator, limit = 40): Promise<void> {
    await expect(target).toBeVisible();
    for (let attempt = 0; attempt < limit; attempt += 1) {
        if (await target.evaluate(element => element === document.activeElement)) return;
        await page.keyboard.press("Tab");
    }
    await expect(target).toBeFocused();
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
    await clearSchedules(request);
    await setScheduledMessageTestConfig(request, true);
});

test.afterEach(async ({ request }) => {
    await clearSchedules(request);
    await setScheduledMessageTestConfig(request, false);
});

test("scheduled message can be created, refreshed, reloaded, edited, and deleted by its complete UUID", async ({
    page,
    request
}) => {
    const message = "Playwright scheduled hello";
    const editedMessage = "Playwright edited hello";
    let deletePath: string | undefined;
    let updatePath: string | undefined;
    page.on("request", request => {
        const url = new URL(request.url());
        if (request.method() === "PUT" && url.pathname.startsWith("/api/v1/scheduled-message/")) {
            updatePath = url.pathname;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/v1/scheduled-message/")) {
            deletePath = url.pathname;
        }
    });

    await page.goto("/#/scheduled-messages");
    await expect(page.getByText("Scheduled Messages (0)")).toBeVisible();

    const manage = page.getByRole("button", { name: "Manage" });
    await tabUntilFocused(page, manage);
    await page.keyboard.press("Enter");
    const createNew = page.getByRole("menuitem", { name: "Create New" });
    await expect(createNew).toBeFocused();
    await page.keyboard.press("Enter");

    const attachment = page.getByLabel("Attachment (optional)");
    await expect(attachment).toBeDisabled();
    await expect(attachment).toHaveAccessibleDescription(
        "Attachments are not available in this scheduling screen."
    );

    await page.getByLabel("Phone Number / Chat GUID").fill("+15555550123");
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(message);
    await page.locator("#scheduledFor").fill(tomorrowLocalInput());
    const create = page.getByRole("button", { name: "Create" });
    await tabUntilFocused(page, create);
    await page.keyboard.press("Enter");

    await expect(page.getByText("Scheduled Messages (1)")).toBeVisible();
    await expect(page.getByText(message)).toBeVisible();
    await expect(manage).toBeFocused();
    expect(await bridgedScheduledMessageRoutes(page)).toEqual(["POST /api/v1/scheduled-message"]);

    await manage.press("Enter");
    const refreshed = page.waitForResponse(
        response =>
            response.request().method() === "GET" && new URL(response.url()).pathname === "/api/v1/scheduled-message"
    );
    await page.getByRole("menuitem", { name: "Refresh List" }).press("Space");
    expect((await refreshed).ok()).toBe(true);
    await expect(page.getByText("Successfully refreshed Scheduled Messages!", { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.getByText("Scheduled Messages (1)")).toBeVisible();
    await expect(page.getByText(message)).toBeVisible();

    const edit = page.getByRole("button", { name: `Edit scheduled message ${message}` });
    await tabUntilFocused(page, edit);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Edit Scheduled Message" })).toBeVisible();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(editedMessage);
    const save = page.getByRole("button", { name: "Save" });
    await tabUntilFocused(page, save);
    await page.keyboard.press("Enter");

    await expect(page.getByText(editedMessage)).toBeVisible();
    await expect(page.getByText(message, { exact: true })).not.toBeVisible();
    await expect(
        page.getByRole("button", {
            name: `Edit scheduled message ${editedMessage}`
        })
    ).toBeFocused();
    expect(updatePath).toMatch(
        /^\/api\/v1\/scheduled-message\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(await bridgedScheduledMessageRoutes(page)).toEqual([`PUT ${updatePath}`]);

    await page.reload();
    await expect(page.getByText("Scheduled Messages (1)")).toBeVisible();
    await expect(page.getByText(editedMessage)).toBeVisible();

    const deleteMessage = page.getByRole("button", { name: `Delete scheduled message ${editedMessage}` });
    await tabUntilFocused(page, deleteMessage);
    await page.keyboard.press("Space");
    // A single delete asks first; confirm it from the dialog.
    const deleteDialog = page.getByRole("dialog", { name: "Delete scheduled message?" });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Scheduled Messages (0)")).toBeVisible();
    await expect(page.getByText("You have not scheduled any messages")).toBeVisible();
    await expect(manage).toBeFocused();

    expect(deletePath).toMatch(
        /^\/api\/v1\/scheduled-message\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(deletePath).toBe(updatePath);
    // The delete went over the dashboard's ordinary session, not through the bridge.
    expect(await bridgedScheduledMessageRoutes(page)).toEqual([]);

    for (const suffix of ["one", "two"] as const) {
        const seeded = await request.post("/api/v1/scheduled-message", {
            headers: E2E_LOCAL_AUTH_HEADERS,
            data: {
                chatGuid: "+15555550123",
                text: `Delete-all keyboard fixture ${suffix}`,
                method: "apple-script",
                scheduledFor: Date.now() + 24 * 60 * 60 * 1_000
            }
        });
        expect(seeded.ok()).toBe(true);
    }
    await page.reload();
    await expect(page.getByText("Scheduled Messages (2)")).toBeVisible();

    await manage.press("Space");
    await page.getByRole("menuitem", { name: "Delete All" }).press("Enter");
    const deleteAllDialog = page.getByRole("dialog", { name: "Are you sure?" });
    await expect(deleteAllDialog).toBeVisible();
    const declineDeleteAll = deleteAllDialog.getByRole("button", { name: "No" });
    await expect(declineDeleteAll).toBeFocused();
    await page.keyboard.press("Space");
    await expect(deleteAllDialog).toBeHidden();
    await expect(manage).toBeFocused();
    await expect(page.getByText("Scheduled Messages (2)")).toBeVisible();

    await manage.press("Enter");
    await page.getByRole("menuitem", { name: "Delete All" }).press("Space");
    const deletedAll = page.waitForResponse(
        response =>
            response.request().method() === "DELETE" && new URL(response.url()).pathname === "/api/v1/scheduled-message"
    );
    await expect(declineDeleteAll).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(deleteAllDialog.getByRole("button", { name: "Yes" })).toBeFocused();
    await page.keyboard.press("Enter");
    expect((await deletedAll).ok()).toBe(true);
    await expect(page.getByText("Scheduled Messages (0)")).toBeVisible();
    await expect(page.getByText("Successfully deleted all Scheduled messages!", { exact: true })).toBeVisible();
    await expect(manage).toBeFocused();
    expect(await bridgedScheduledMessageRoutes(page)).toEqual([]);
});

test("scheduled dialog creates a recurring group message through its conditional keyboard controls", async ({
    page
}) => {
    const groupGuid = "iMessage;+;keyboard-group-guid";
    const message = "Recurring group keyboard fixture";
    await page.route(/\/api\/v1\/chat\/query(?:\?.*)?$/, async route => {
        if (route.request().method() !== "POST") {
            await route.fallback();
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                status: 200,
                message: "Success",
                data: {
                    chats: [
                        {
                            guid: groupGuid,
                            chatIdentifier: "keyboard-group",
                            displayName: "Keyboard Group",
                            style: 43,
                            isArchived: false,
                            groupId: "keyboard-group",
                            participants: []
                        }
                    ]
                }
            })
        });
    });

    await page.goto("/#/scheduled-messages");
    const manage = page.getByRole("button", { name: "Manage" });
    await tabUntilFocused(page, manage);
    await manage.press("Enter");
    await page.getByRole("menuitem", { name: "Create New" }).press("Enter");

    const dialog = page.getByRole("dialog", { name: "Schedule a Message" });
    await expect(dialog).toBeVisible();
    const directMessage = dialog.getByRole("radio", { name: "Direct Message" });
    const groupChat = dialog.getByRole("radio", { name: "Group Chat" });
    await tabToVisibleKeyboardFocus(page, directMessage);
    const groupUnfocused = await focusVisual(groupChat);
    await directMessage.press("ArrowRight");
    await expectVisibleKeyboardFocus(groupChat, groupUnfocused.signature);
    await expect(groupChat).toBeChecked();
    const groupSelect = dialog.getByRole("combobox", { name: "Select Group Chat" });
    await expect(groupSelect).toBeEnabled();
    await tabToVisibleKeyboardFocus(page, groupSelect);
    await groupSelect.press("k");
    await expect(groupSelect).toHaveValue(groupGuid);

    const messageInput = dialog.getByRole("textbox", { name: "Message", exact: true });
    await tabToVisibleKeyboardFocus(page, messageInput);
    await page.keyboard.type(message);

    const scheduleType = dialog.getByRole("combobox", { name: "Schedule Type" });
    await tabToVisibleKeyboardFocus(page, scheduleType);
    await scheduleType.press("r");
    await expect(scheduleType).toHaveValue("recurring");

    const scheduledFor = dialog.locator("#scheduledFor");
    await tabToVisibleKeyboardFocus(page, scheduledFor);
    await scheduledFor.fill(tomorrowLocalInput());

    const every = dialog.getByRole("spinbutton", { name: "Every" });
    await tabToVisibleKeyboardFocus(page, every);
    await every.press("Meta+A");
    await every.pressSequentially("3");
    await expect(every).toHaveValue("3");

    const intervalUnit = dialog.getByRole("combobox", { name: "Interval unit" });
    await tabToVisibleKeyboardFocus(page, intervalUnit);
    await intervalUnit.press("w");
    await expect(intervalUnit).toHaveValue("weekly");

    const created = page.waitForRequest(
        request => request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/scheduled-message"
    );
    await dialog.getByRole("button", { name: "Create" }).press("Enter");
    const createRequest = await created;
    const body = createRequest.postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({
        chatGuid: groupGuid,
        text: message,
        method: "apple-script"
    });
    expect(body.schedule).toEqual({
        type: "recurring",
        interval: 3,
        intervalType: "weekly"
    });
    expect(body.scheduledFor).toEqual(expect.any(Number));
    await expect(dialog).toBeHidden();
    await expect(manage).toBeFocused();
    expect(await bridgedScheduledMessageRoutes(page)).toEqual(["POST /api/v1/scheduled-message"]);
    await expect(page.getByText("Scheduled Messages (1)")).toBeVisible();
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(page.getByText(`To: ${groupGuid}`, { exact: true })).toBeVisible();
    await expect(page.getByText("recurring", { exact: true })).toBeVisible();
    await expect(page.getByText("Every 3 Week(s)", { exact: true })).toBeVisible();
});

test("retired scheduled attachments are rejected and pagination controls work from the keyboard", async ({
    page,
    request
}) => {
    const scheduledFor = Date.now() + 24 * 60 * 60 * 1_000;
    const attachmentName = "existing-keyboard-attachment.txt";
    const retiredAttachment = await request.post("/api/v1/scheduled-message", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            chatGuid: "+15555550123",
            text: "Attachment keyboard fixture",
            method: "private-api",
            scheduledFor,
            attachmentName,
            attachmentData: Buffer.from("temporary keyboard fixture").toString("base64")
        }
    });
    expect(retiredAttachment.status()).toBe(400);

    const firstMessage = "AppleScript attachment guard fixture";
    const first = await request.post("/api/v1/scheduled-message", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: {
            chatGuid: "+15555550123",
            text: firstMessage,
            method: "apple-script",
            scheduledFor
        }
    });
    expect(first.ok()).toBe(true);

    for (let index = 0; index < 25; index += 1) {
        const seeded = await request.post("/api/v1/scheduled-message", {
            headers: E2E_LOCAL_AUTH_HEADERS,
            data: {
                chatGuid: "+15555550123",
                text: `Pagination keyboard fixture ${String(index).padStart(2, "0")}`,
                method: "apple-script",
                scheduledFor: scheduledFor + index + 1
            }
        });
        expect(seeded.ok()).toBe(true);
    }

    await page.goto("/#/scheduled-messages");
    await expect(page.getByText("Scheduled Messages (26)")).toBeVisible();

    const pageTwo = page.getByRole("button", { name: "2", exact: true });
    await pageTwo.focus();
    await pageTwo.press("Enter");
    await expect(page.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    const previous = page.getByRole("button", { name: "Previous page" });
    await previous.focus();
    await previous.press("Space");
    await expect(page.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");
    const next = page.getByRole("button", { name: "Next page" });
    await next.focus();
    await next.press("Enter");
    await expect(page.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
    const pageOne = page.getByRole("button", { name: "1", exact: true });
    await pageOne.focus();
    await pageOne.press("Space");
    await expect(page.getByRole("button", { name: "1", exact: true })).toHaveAttribute("aria-current", "page");

    const edit = page.getByRole("button", { name: `Edit scheduled message ${firstMessage}` });
    await edit.focus();
    await edit.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Edit Scheduled Message" });
    const editAttachment = dialog.getByLabel("Attachment (optional)");
    await expect(editAttachment).toBeDisabled();
    await expect(editAttachment).toHaveAccessibleDescription(
        "Attachments cannot be replaced for an AppleScript scheduled message."
    );
    await expect(dialog.getByRole("button", { name: `Remove existing attachment ${attachmentName}` })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).press("Space");
    await expect(dialog).toBeHidden();
    await expect(edit).toBeFocused();
});
