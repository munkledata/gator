import {
    E2E_LOCAL_AUTH_HEADERS,
    expect,
    test,
    type APIRequestContext,
    type APIResponse,
    type Locator,
    type Page,
    type Request,
    type Response
} from "./renderer-bridge-fixture.mts";
import type { StatsRangeV1, StatsSnapshotV1 } from "@bluebubbles/protocol";
import { E2E_STATS_EXPECTATIONS } from "./stats-chat-db-fixture.mts";
const DEFAULT_PORT = 1234;
const SAVED_PORT = 54321;

async function updateConfig(request: APIRequestContext, data: Record<string, unknown>): Promise<APIResponse> {
    return request.post("/api/v1/admin/config", {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data
    });
}

async function resetConfig(request: APIRequestContext, setupComplete: boolean): Promise<void> {
    const response = await updateConfig(request, {
        setupState: setupComplete ? "complete" : "required",
        socketPort: DEFAULT_PORT,
        autoStartMethod: "unset",
        proxyService: "",
        cloudflareDdnsEnabled: false,
        cloudflareDdnsApiToken: "",
        cloudflareDdnsRecord: "",
        cloudflareDdnsZone: "",
        cloudflareDdnsProxied: false
    });
    expect(response.ok()).toBe(true);
}

function responsePath(response: Response | APIResponse): string {
    return new URL(response.url()).pathname;
}

function requestIsConfigWrite(request: Request, key: string, value: unknown): boolean {
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/v1/admin/config") {
        return false;
    }
    const body = request.postDataJSON() as Record<string, unknown>;
    return body[key] === value;
}

function responseIsStatsRange(response: Response, range: StatsRangeV1): boolean {
    if (response.request().method() !== "POST" || responsePath(response) !== "/api/v1/statistics/snapshot") {
        return false;
    }
    const body = response.request().postDataJSON() as { range?: unknown };
    return body.range === range;
}

function responseIsPortSave(response: Response, port: number): boolean {
    return requestIsConfigWrite(response.request(), "socketPort", port);
}

function statValue(page: Page, title: string): Locator {
    // Each StatBox renders its value as the first paragraph after its exact badge label.
    // This follows the component's semantic content instead of Mantine's generated class names.
    return page.getByText(title, { exact: true }).locator("xpath=following::p[1]");
}

async function assertStatsSnapshot(response: Response, range: StatsRangeV1, page: Page): Promise<void> {
    expect(response.ok()).toBe(true);
    const envelope = (await response.json()) as { data?: StatsSnapshotV1 };
    const snapshot = envelope.data;
    expect(snapshot).toBeDefined();
    if (!snapshot) throw new Error("statistics response omitted its snapshot");

    expect(snapshot).toMatchObject({ range, ...E2E_STATS_EXPECTATIONS[range] });
    if (range === "all-time") expect(snapshot.after).toBeNull();
    else expect(typeof snapshot.after).toBe("number");

    const expected = E2E_STATS_EXPECTATIONS[range];
    await expect(statValue(page, "Total Messages")).toHaveText(String(expected.messageCount));
    await expect(statValue(page, "Total Pictures")).toHaveText(String(expected.imageCount));
    await expect(statValue(page, "Total Videos")).toHaveText(String(expected.videoCount));
    await expect(statValue(page, "Top Group")).toHaveText(expected.topGroup);
    await expect(statValue(page, "Best Friend")).toHaveText(expected.bestFriend);
}

test.beforeEach(async ({ request }) => {
    await resetConfig(request, true);
});

test.afterEach(async ({ request }) => {
    await resetConfig(request, false);
});

test("Dashboard timeframe changes query the isolated chat.db through the real statistics route", async ({ page }) => {
    const defaultSnapshot = page.waitForResponse(response => responseIsStatsRange(response, "30-days"));
    await page.goto("/#/");
    await expect(page.getByText("iMessage Highlights")).toBeVisible();
    await assertStatsSnapshot(await defaultSnapshot, "30-days", page);

    const timeframe = page.getByRole("combobox", { name: "Statistics timeframe" });
    const ranges = [
        ["7-days", "Last 7 Calendar Days"],
        ["today", "Today"],
        ["365-days", "Last 365 Calendar Days"],
        ["all-time", "All Time"]
    ] as const satisfies readonly (readonly [StatsRangeV1, string])[];
    for (const [range, label] of ranges) {
        const snapshot = page.waitForResponse(response => responseIsStatsRange(response, range));
        await timeframe.focus();
        await expect(timeframe).toBeFocused();
        await page.keyboard.type(label);
        await expect(timeframe).toHaveValue(range);
        await assertStatsSnapshot(await snapshot, range, page);
        // Leaving the native select resets its typeahead buffer before the next label.
        await page.keyboard.press("Tab");
    }
});

test("Local Port shows a validation error, retries a real save, and persists after reload", async ({ page }) => {
    let portWrites = 0;
    page.on("request", request => {
        if (requestIsConfigWrite(request, "socketPort", SAVED_PORT)) portWrites += 1;
    });

    await page.goto("/#/settings");
    const input = page.getByRole("spinbutton", { name: "Local Port" });
    await expect(input).toHaveValue(String(DEFAULT_PORT));

    await input.fill("70000");
    await page.getByRole("button", { name: "Save port" }).press("Enter");
    await expect(page.getByRole("alert")).toHaveText("Port must be between 1,024 and 65,535");
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    expect(portWrites).toBe(0);

    await input.fill(String(SAVED_PORT));
    await expect(page.getByRole("alert")).toHaveCount(0);
    const saved = page.waitForResponse(response => responseIsPortSave(response, SAVED_PORT));
    await page.getByRole("button", { name: "Save port" }).press("Enter");
    const savedResponse = await saved;
    expect(savedResponse.ok()).toBe(true);
    const savedEnvelope = (await savedResponse.json()) as { data?: { socketPort?: unknown } };
    expect(savedEnvelope.data?.socketPort).toBe(SAVED_PORT);
    expect(portWrites).toBe(1);
    await expect(page.getByText("Saved the new port. Restart Gator to use it.")).toBeVisible();

    const reloadedConfig = page.waitForResponse(
        response => response.request().method() === "GET" && responsePath(response) === "/api/v1/config/snapshot"
    );
    await page.reload();
    expect((await reloadedConfig).ok()).toBe(true);
    await expect(page.getByRole("spinbutton", { name: "Local Port" })).toHaveValue(String(SAVED_PORT));
});

test("a settings change saved outside the dashboard reaches the open Settings page live", async ({ page, request }) => {
    // The page subscribes to config snapshots as it loads. Wait for Socket.IO's connect packet: the
    // daemon sends it as it admits the socket and puts it in the dashboard room, so the save below
    // cannot race the subscription.
    const socketAdmitted = new Promise<void>(resolve => {
        page.on("websocket", socket => {
            socket.on("framereceived", frame => {
                if (typeof frame.payload === "string" && frame.payload.startsWith("40")) resolve();
            });
        });
    });
    await page.goto("/#/settings");
    const input = page.getByRole("spinbutton", { name: "Local Port" });
    await expect(input).toHaveValue(String(DEFAULT_PORT));
    await socketAdmitted;
    let configReads = 0;
    page.on("request", pageRequest => {
        if (new URL(pageRequest.url()).pathname === "/api/v1/config/snapshot") configReads += 1;
    });

    const saved = await updateConfig(request, { socketPort: SAVED_PORT });
    expect(saved.ok()).toBe(true);

    await expect(input).toHaveValue(String(SAVED_PORT));
    expect(configReads, "the change arrived as a live config-snapshot event, not by rereading").toBe(0);
});

test("Auto Start shows daemon status and reconciles through the emulated renderer bridge", async ({ page }) => {
    const initialStatus = page.waitForResponse(
        response =>
            response.request().method() === "GET" && responsePath(response) === "/api/v1/system/auto-start/status"
    );
    await page.goto("/#/settings");

    const initial = await initialStatus;
    expect(initial.ok()).toBe(true);
    expect(await initial.json()).toMatchObject({
        data: { configuredMethod: "unset", state: "disabled_next_login" }
    });
    const status = page.getByRole("region", { name: "Auto Start status" });
    await expect(status.getByText("Latest attempt preference: Do Not Auto Start")).toBeVisible();
    await expect(status.getByText("Latest attempt: Startup file absent for the next login")).toBeVisible();
    await expect(status.getByText(/does not start or stop Gator now/)).toBeVisible();

    const reconcileResponse = page.waitForResponse(
        response =>
            response.request().method() === "POST" &&
            responsePath(response) === "/api/v1/admin/system/auto-start/reconcile"
    );
    const apply = status.getByRole("button", { name: "Apply saved preference" });
    await apply.press("Enter");

    const reconciled = await reconcileResponse;
    expect(reconciled.ok()).toBe(true);
    expect(await reconciled.json()).toMatchObject({
        data: { configuredMethod: "unset", state: "disabled_next_login" }
    });
    await expect(status.getByText("Apply request completed. Review the latest attempt above.")).toBeVisible();
    await expect(apply).toBeEnabled();
});

test("Cloudflare settings use the typed public-IP read and privileged manual-sync route", async ({ page, request }) => {
    const configured = await updateConfig(request, {
        proxyService: "Dynamic DNS",
        cloudflareDdnsEnabled: true,
        cloudflareDdnsApiToken: "E2E_CLOUDFLARE_TOKEN",
        cloudflareDdnsRecord: "bb.example.com",
        cloudflareDdnsZone: "example.com",
        cloudflareDdnsProxied: false
    });
    expect(configured.ok()).toBe(true);

    const publicIpResponse = page.waitForResponse(
        response =>
            response.request().method() === "GET" && responsePath(response) === "/api/v1/admin/network/public-ip"
    );
    await page.goto("/#/settings");
    const publicIp = await publicIpResponse;
    expect(publicIp.ok()).toBe(true);
    expect(await publicIp.json()).toMatchObject({ data: { ip: "8.8.4.4" } });
    await expect(page.getByText("Current public IP: 8.8.4.4")).toBeVisible();

    const isSyncResponse = (response: Response): boolean =>
        response.request().method() === "POST" &&
        responsePath(response) === "/api/v1/admin/network/cloudflare-ddns/sync";
    const updateNow = page.getByRole("button", { name: "Update DNS now" });
    const region = page.getByRole("region", { name: "Cloudflare DDNS status and settings" });

    // The first sync only records the new address; the record changes once a second sync repeats it.
    const pendingResponse = page.waitForResponse(isSyncResponse);
    await updateNow.press("Enter");
    const pending = await pendingResponse;
    expect(pending.ok()).toBe(true);
    expect(await pending.json()).toMatchObject({
        data: {
            ok: true,
            changed: false,
            ip: "8.8.4.4",
            record: "bb.example.com"
        }
    });
    await expect(
        region.getByText("bb.example.com will point at 8.8.4.4 once the next sync confirms the address", { exact: true })
    ).toBeVisible();

    const syncResponse = page.waitForResponse(isSyncResponse);
    await updateNow.press("Enter");
    const sync = await syncResponse;
    expect(sync.ok()).toBe(true);
    expect(await sync.json()).toMatchObject({
        data: {
            ok: true,
            changed: true,
            ip: "8.8.4.4",
            record: "bb.example.com"
        }
    });
    await expect(region.getByText("bb.example.com -> 8.8.4.4", { exact: true })).toBeVisible();
});
