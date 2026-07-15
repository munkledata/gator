import { describe, it, expect, vi, beforeEach } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("lib/apiClient", () => ({ invoke: invokeMock, onEvent: vi.fn(), offEvent: vi.fn(), apiClient: {} }));

import * as Ipc from "./IpcUtils";

beforeEach(() => {
    vi.clearAllMocks();
});

// The vast majority of IpcUtils are one-line wrappers over invoke(channel, payload?)
// that return whatever invoke resolves. Table-drive them: call each, assert the exact
// invoke args, and assert the return value is passed through.
type Case = { name: keyof typeof Ipc; call: unknown[]; invokeArgs: unknown[] };

const cases: Case[] = [
    { name: "getConfig", call: [], invokeArgs: ["get-config"] },
    { name: "getEnv", call: [], invokeArgs: ["get-env"] },
    { name: "getFindMyKeysStatus", call: [], invokeArgs: ["get-findmy-keys-status"] },
    { name: "getDevices", call: [], invokeArgs: ["get-devices"] },
    { name: "getFcmStatus", call: [], invokeArgs: ["get-fcm-status"] },
    {
        name: "setFcmOAuthClient",
        call: ["cid", "secret"],
        invokeArgs: ["set-fcm-oauth-client", { clientId: "cid", clientSecret: "secret" }]
    },
    { name: "startFirebaseSetup", call: [], invokeArgs: ["start-firebase-setup"] },
    { name: "getFirebaseSetupStatus", call: [], invokeArgs: ["get-firebase-setup-status"] },
    { name: "openExternalUrl", call: ["http://x"], invokeArgs: ["open-external", "http://x"] },
    { name: "getVapidPublicKey", call: [], invokeArgs: ["get-vapid-public-key"] },
    { name: "setWebPushSubject", call: ["mailto:a@b"], invokeArgs: ["set-webpush-subject", { subject: "mailto:a@b" }] },
    { name: "disableWebPush", call: [], invokeArgs: ["disable-webpush"] },
    { name: "getAlerts", call: [], invokeArgs: ["get-alerts"] },
    { name: "openLogLocation", call: [], invokeArgs: ["open-log-location"] },
    { name: "openAppLocation", call: [], invokeArgs: ["open-app-location"] },
    { name: "restartViaTerminal", call: [], invokeArgs: ["restart-via-terminal"] },
    { name: "restartServices", call: [], invokeArgs: ["hot-restart"] },
    { name: "fullRestart", call: [], invokeArgs: ["full-restart"] },
    { name: "clearDevices", call: [], invokeArgs: ["purge-devices"] },
    { name: "clearEventCache", call: [], invokeArgs: ["purge-event-cache"] },
    { name: "getPrivateApiRequirements", call: [], invokeArgs: ["get-private-api-requirements"] },
    { name: "checkPermissions", call: [], invokeArgs: ["check-permissions"] },
    { name: "getWebhooks", call: [], invokeArgs: ["get-webhooks"] },
    {
        name: "createWebhook",
        call: [{ url: "u", events: [] }],
        invokeArgs: ["create-webhook", { url: "u", events: [] }]
    },
    {
        name: "deleteWebhook",
        call: [{ url: "u", id: 3 }],
        invokeArgs: ["delete-webhook", { url: "u", id: 3 }]
    },
    {
        name: "updateWebhook",
        call: [{ id: 1, url: "u", events: [] }],
        invokeArgs: ["update-webhook", { id: 1, url: "u", events: [] }]
    },
    { name: "openFullDiskPrefs", call: [], invokeArgs: ["open-fulldisk-preferences"] },
    { name: "openAccessibilityPrefs", call: [], invokeArgs: ["open-accessibility-preferences"] },
    { name: "getPrivateApiStatus", call: [], invokeArgs: ["get-private-api-status"] },
    { name: "reinjectHelper", call: [], invokeArgs: ["reinject-helper"] },
    { name: "getAttachmentCacheInfo", call: [], invokeArgs: ["get-attachment-cache-info"] },
    { name: "clearAttachmentCache", call: [], invokeArgs: ["clear-attachment-caches"] },
    { name: "deleteScheduledMessage", call: [7], invokeArgs: ["delete-scheduled-message", 7] },
    { name: "deleteScheduledMessages", call: [], invokeArgs: ["delete-scheduled-messages"] },
    {
        name: "createScheduledMessage",
        call: [{ id: 1 } as never],
        invokeArgs: ["create-scheduled-message", { id: 1 }]
    },
    { name: "getBinaryPath", call: [], invokeArgs: ["get-binary-path"] },
    { name: "getContactsOauthUrl", call: [], invokeArgs: ["get-contacts-oauth-url"] },
    { name: "restartOauthService", call: [], invokeArgs: ["restart-oauth-service"] },
    { name: "saveLanUrl", call: [], invokeArgs: ["save-lan-url"] },
    { name: "registerZrokEmail", call: ["a@b.c"], invokeArgs: ["register-zrok-email", "a@b.c"] },
    { name: "setZrokToken", call: ["tok"], invokeArgs: ["set-zrok-token", "tok"] },
    { name: "disableZrok", call: [], invokeArgs: ["disable-zrok"] }
];

describe("IpcUtils one-line invoke wrappers", () => {
    for (const { name, call, invokeArgs } of cases) {
        it(`${String(name)} invokes ${String(invokeArgs[0])} and returns the result`, async () => {
            invokeMock.mockResolvedValue("RESULT");
            const fn = Ipc[name] as (...a: unknown[]) => Promise<unknown>;
            const result = await fn(...call);
            expect(invokeMock).toHaveBeenCalledWith(...invokeArgs);
            expect(result).toBe("RESULT");
        });
    }
});

describe("generateVapidKeys", () => {
    it("passes {subject} when a subject is provided", async () => {
        invokeMock.mockResolvedValue({ success: true });
        await Ipc.generateVapidKeys("mailto:a@b");
        expect(invokeMock).toHaveBeenCalledWith("generate-vapid-keys", { subject: "mailto:a@b" });
    });

    it("passes an empty object when no subject is provided", async () => {
        invokeMock.mockResolvedValue({ success: true });
        await Ipc.generateVapidKeys();
        expect(invokeMock).toHaveBeenCalledWith("generate-vapid-keys", {});
    });
});

describe("importFindMyKeys", () => {
    it("returns canceled when the folder pick returns no path", async () => {
        invokeMock.mockResolvedValueOnce({ path: null });
        const result = await Ipc.importFindMyKeys();
        expect(invokeMock).toHaveBeenCalledTimes(1);
        expect(invokeMock).toHaveBeenCalledWith("pick-folder");
        expect(result).toEqual({ canceled: true, result: null });
    });

    it("imports the keys from the picked folder when a path is chosen", async () => {
        invokeMock
            .mockResolvedValueOnce({ path: "/keys/dir" })
            .mockResolvedValueOnce({ LocalStorage: "imported", FMIP: "imported", FMF: "missing" });
        const result = await Ipc.importFindMyKeys();
        expect(invokeMock).toHaveBeenNthCalledWith(1, "pick-folder");
        expect(invokeMock).toHaveBeenNthCalledWith(2, "import-findmy-keys", { sourceDir: "/keys/dir" });
        expect(result).toEqual({
            canceled: false,
            result: { LocalStorage: "imported", FMIP: "imported", FMF: "missing" }
        });
    });
});
