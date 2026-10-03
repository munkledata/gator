import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    ACTIVATE_LAN_SUCCESS_FIXTURE,
    ATTACHMENT_CACHE_CLEAR_FIXTURE,
    ATTACHMENT_CACHE_INFO_FIXTURE,
    LIST_ALERTS_SUCCESS_FIXTURE,
    CONTACTS_SUCCESS_FIXTURE,
    CONTACT_PERMISSION_SUCCESS_FIXTURE,
    ENVIRONMENT_INFO_FIXTURE,
    FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE,
    FIREBASE_SETUP_IDLE_FIXTURE,
    FCM_STATUS_CONFIGURED_FIXTURE,
    FIND_MY_KEYS_STATUS_FIXTURE,
    GENERATE_VAPID_KEYS_SUCCESS_FIXTURE,
    LIST_DEVICES_SUCCESS_FIXTURE,
    PERMISSIONS_SUCCESS_FIXTURE,
    PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    REINJECT_HELPER_SUCCESS_FIXTURE,
    PURGE_DEVICES_SUCCESS_FIXTURE,
    SANITIZED_CONFIG_FIXTURE,
    SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
    SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE,
    START_FIREBASE_SETUP_SUCCESS_FIXTURE,
    START_ZROK_READY_FIXTURE,
    WEBPUSH_MUTATION_SUCCESS_FIXTURE,
    WEBPUSH_STATUS_CONFIGURED_FIXTURE
} from "@bluebubbles/admin-contract";

const {
    invokeMock,
    requestMock,
    getEnvironmentMock,
    getFcmStatusMock,
    getWebPushStatusMock,
    getAttachmentCacheInfoMock,
    clearAttachmentCacheMock,
    getConfigMock,
    updateConfigMock
} = vi.hoisted(() => ({
    invokeMock: vi.fn(),
    requestMock: vi.fn(),
    getEnvironmentMock: vi.fn(),
    getFcmStatusMock: vi.fn(),
    getWebPushStatusMock: vi.fn(),
    getAttachmentCacheInfoMock: vi.fn(),
    clearAttachmentCacheMock: vi.fn(),
    getConfigMock: vi.fn(),
    updateConfigMock: vi.fn()
}));
vi.mock("lib/apiClient", () => ({
    ApiError: class ApiError extends Error {
        constructor(message: string, readonly status: number, readonly type?: string) {
            super(message);
            this.name = "ApiError";
        }
    },
    invoke: invokeMock,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    apiClient: { request: requestMock }
}));
vi.mock("lib/adminContractClient", async importOriginal => {
    const actual = await importOriginal<typeof import("lib/adminContractClient")>();
    getEnvironmentMock.mockImplementation(() => actual.adminContractClient.getEnvironment());
    getFcmStatusMock.mockImplementation(() => actual.adminContractClient.getFcmStatus());
    getWebPushStatusMock.mockImplementation(() => actual.adminContractClient.getWebPushStatus());
    getAttachmentCacheInfoMock.mockImplementation(() => actual.adminContractClient.getAttachmentCacheInfo());
    clearAttachmentCacheMock.mockImplementation(() => actual.adminContractClient.clearAttachmentCache());
    getConfigMock.mockImplementation(() => actual.adminContractClient.getConfig());
    updateConfigMock.mockImplementation(input => actual.adminContractClient.updateConfig(input));
    return {
        ...actual,
        adminContractClient: {
            ...actual.adminContractClient,
            getEnvironment: getEnvironmentMock,
            getFcmStatus: getFcmStatusMock,
            getWebPushStatus: getWebPushStatusMock,
            getAttachmentCacheInfo: getAttachmentCacheInfoMock,
            clearAttachmentCache: clearAttachmentCacheMock,
            getConfig: getConfigMock,
            updateConfig: updateConfigMock
        }
    };
});

import * as Ipc from "./IpcUtils";
import { ApiError } from "lib/apiClient";

beforeEach(() => {
    invokeMock.mockReset();
    requestMock.mockReset();
    getEnvironmentMock.mockClear();
    getFcmStatusMock.mockClear();
    getWebPushStatusMock.mockClear();
    getAttachmentCacheInfoMock.mockClear();
    clearAttachmentCacheMock.mockClear();
    getConfigMock.mockClear();
    updateConfigMock.mockClear();
});

// These wrappers intentionally return whatever invoke resolves.
type Case = { name: keyof typeof Ipc; call: unknown[]; invokeArgs: unknown[] };

const cases: Case[] = [
    { name: "openExternalUrl", call: ["http://x"], invokeArgs: ["open-external", "http://x"] }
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

describe("IpcUtils typed shell wrappers", () => {
    it.each([
        ["openAppLocation", "open-app-location"],
        ["restartViaTerminal", "restart-via-terminal"],
        ["restartServices", "hot-restart"],
        ["fullRestart", "full-restart"],
        ["openFullDiskPrefs", "open-fulldisk-preferences"],
        ["openAccessibilityPrefs", "open-accessibility-preferences"],
        ["openContactsPrefs", "open-contacts-preferences"],
        ["openAutomationPrefs", "open-automation-preferences"],
        ["openNotificationPrefs", "open-notification-preferences"]
    ] as const)("%s uses the shell action's void result contract", async (name, channel) => {
        invokeMock.mockResolvedValue("IGNORED");

        await expect(Ipc[name]()).resolves.toBeUndefined();
        expect(invokeMock).toHaveBeenCalledWith(channel);
    });

    it("accepts one NUL-free absolute executable path", async () => {
        invokeMock.mockResolvedValue("/Applications/Gator.app/Contents/MacOS/Gator");

        await expect(Ipc.getBinaryPath()).resolves.toBe("/Applications/Gator.app/Contents/MacOS/Gator");
        expect(invokeMock).toHaveBeenCalledWith("get-binary-path");
    });

});

describe("Find My key status shared-contract wrapper", () => {
    it("uses the typed REST-only GET route and returns its detached exact result", async () => {
        const mutable = structuredClone(FIND_MY_KEYS_STATUS_FIXTURE);
        requestMock.mockResolvedValue(mutable);

        const result = await Ipc.getFindMyKeysStatus();
        mutable.FMF.present = true;

        expect(result).toEqual(FIND_MY_KEYS_STATUS_FIXTURE);
        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "GET",
            "/api/v1/admin/findmy/keys/status"
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects impossible or private response fields through one fixed boundary", async () => {
        requestMock.mockResolvedValue({
            ...FIND_MY_KEYS_STATUS_FIXTURE,
            FMF: { present: false, valid: true },
            privatePath: "PRIVATE_FINDMY_RESPONSE_CANARY"
        });

        const rejection = (await Ipc.getFindMyKeysStatus().catch(reason => reason)) as Error;

        expect(rejection.message).toBe(
            "The server returned an invalid response for admin-get-findmy-key-status"
        );
        expect(String(rejection)).not.toContain("PRIVATE_FINDMY_RESPONSE_CANARY");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("LAN activation shared-contract wrapper", () => {
    it("uses one privileged typed route and returns the detached exact result", async () => {
        requestMock.mockResolvedValue(ACTIVATE_LAN_SUCCESS_FIXTURE);

        await expect(Ipc.activateLan()).resolves.toEqual(ACTIVATE_LAN_SUCCESS_FIXTURE);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/network/lan/activate",
            {}
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects malformed success without exposing a backend canary", async () => {
        requestMock.mockResolvedValue({
            ...ACTIVATE_LAN_SUCCESS_FIXTURE,
            restartRequired: false,
            detail: "PRIVATE_LAN_RESPONSE_CANARY"
        });

        const error = await Ipc.activateLan().catch(reason => reason as Error);

        expect(error).toBeInstanceOf(Error);
        if (!(error instanceof Error)) throw new Error("expected LAN activation contract rejection");
        expect(error.message).toBe("The server returned an invalid response for admin-activate-lan");
        expect(error.message).not.toContain("PRIVATE_LAN_RESPONSE_CANARY");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("Firebase setup shared-contract wrappers", () => {
    it("saves OAuth credentials through the privileged typed route", async () => {
        requestMock.mockResolvedValue(SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE);

        await expect(Ipc.setFcmOAuthClient("cid", "secret")).resolves.toEqual(
            SET_FCM_OAUTH_CLIENT_SUCCESS_FIXTURE
        );

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "PUT",
            "/api/v1/admin/notifications/fcm/oauth-client",
            { clientId: "cid", clientSecret: "secret" }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("starts setup and reads status without the compatibility dispatcher", async () => {
        requestMock
            .mockResolvedValueOnce(START_FIREBASE_SETUP_SUCCESS_FIXTURE)
            .mockResolvedValueOnce(FIREBASE_SETUP_IDLE_FIXTURE);

        await expect(Ipc.startFirebaseSetup()).resolves.toEqual(START_FIREBASE_SETUP_SUCCESS_FIXTURE);
        await expect(Ipc.getFirebaseSetupStatus()).resolves.toEqual(FIREBASE_SETUP_IDLE_FIXTURE);

        expect(requestMock.mock.calls).toEqual([
            ["POST", "/api/v1/admin/notifications/fcm/setup", {}],
            ["GET", "/api/v1/admin/notifications/fcm/setup/status"]
        ]);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("discards provider error prose and returns one fixed public setup state", async () => {
        requestMock.mockResolvedValue({
            status: "error",
            error: "PRIVATE_FIREBASE_PROVIDER_CANARY"
        });

        const status = await Ipc.getFirebaseSetupStatus();

        expect(status).toEqual({ status: "error", error: FIREBASE_SETUP_PUBLIC_ERROR_MESSAGE });
        expect(JSON.stringify(status)).not.toContain("PRIVATE_FIREBASE_PROVIDER_CANARY");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe.each([
    {
        name: "macOS permissions",
        path: "/api/v1/system/permissions",
        read: Ipc.checkPermissions,
        valid: PERMISSIONS_SUCCESS_FIXTURE,
        malformed: [{ name: "Full Disk Access", pass: true, detail: "PRIVATE_PERMISSION_CANARY" }]
    },
    {
        name: "Private API requirements",
        path: "/api/v1/private-api/requirements",
        read: Ipc.getPrivateApiRequirements,
        valid: PRIVATE_API_REQUIREMENTS_SUCCESS_FIXTURE,
        malformed: [{ name: "Trusted helper available", pass: false }]
    },
    {
        name: "Private API status",
        path: "/api/v1/private-api/status",
        read: Ipc.getPrivateApiStatus,
        valid: PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
        malformed: { ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE, helperPath: "PRIVATE_HELPER_PATH_CANARY" }
    }
])("$name shared-contract operation", ({ path, read, valid, malformed }) => {
    it("uses the first-class GET route and returns its strict detached snapshot", async () => {
        requestMock.mockResolvedValue(valid);

        await expect(read()).resolves.toEqual(valid);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith("GET", path);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects malformed private fields with a fixed shared-contract error", async () => {
        requestMock.mockResolvedValue(malformed);

        const rejection = (await read().catch(reason => reason)) as Error;

        expect(rejection.message).toMatch(/The server returned an invalid response for admin-get-/);
        expect(String(rejection)).not.toMatch(/PRIVATE_PERMISSION_CANARY|PRIVATE_HELPER_PATH_CANARY/);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("preserves the exact route rejection", async () => {
        const rejection = new Error("ROUTE_REJECTION_PRIVATE_CANARY");
        requestMock.mockRejectedValue(rejection);

        await expect(read()).rejects.toBe(rejection);
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("helper reinjection shared-contract wrapper", () => {
    it("uses the exact privileged typed route without the compatibility dispatcher", async () => {
        requestMock.mockResolvedValue(REINJECT_HELPER_SUCCESS_FIXTURE);

        await expect(Ipc.reinjectHelper()).resolves.toEqual(REINJECT_HELPER_SUCCESS_FIXTURE);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/private-api/reinject",
            {}
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects malformed helper targets through one fixed browser boundary", async () => {
        requestMock.mockResolvedValue({
            success: true,
            injected: ["Messages", "Messages", "PRIVATE_HELPER_TARGET_CANARY"],
            skipped: ["Messages"],
            unavailable_reason: null
        });

        const rejection = (await Ipc.reinjectHelper().catch(reason => reason)) as Error;

        expect(rejection.message).toBe("The server returned an invalid response for admin-reinject-helper");
        expect(String(rejection)).not.toContain("PRIVATE_HELPER_TARGET_CANARY");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("shared status-contract wrappers", () => {
    it("delegates environment, FCM, and Web Push reads without using the unchecked REST client", async () => {
        getEnvironmentMock.mockResolvedValueOnce(ENVIRONMENT_INFO_FIXTURE);
        getFcmStatusMock.mockResolvedValueOnce(FCM_STATUS_CONFIGURED_FIXTURE);
        getWebPushStatusMock.mockResolvedValueOnce(WEBPUSH_STATUS_CONFIGURED_FIXTURE);

        await expect(Ipc.getEnv()).resolves.toEqual(ENVIRONMENT_INFO_FIXTURE);
        await expect(Ipc.getFcmStatus()).resolves.toEqual(FCM_STATUS_CONFIGURED_FIXTURE);
        await expect(Ipc.getVapidPublicKey()).resolves.toEqual(WEBPUSH_STATUS_CONFIGURED_FIXTURE);

        expect(getEnvironmentMock).toHaveBeenCalledOnce();
        expect(getFcmStatusMock).toHaveBeenCalledOnce();
        expect(getWebPushStatusMock).toHaveBeenCalledOnce();
        expect(requestMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

interface StatusReadCase {
    name: string;
    path: string;
    error: string;
    read: () => Promise<unknown>;
    valid: unknown;
    malformed: unknown[];
}

const statusReadCases: StatusReadCase[] = [
    {
        name: "environment status",
        path: "/api/v1/server/environment",
        error: "The server returned an invalid response for admin-get-environment",
        read: Ipc.getEnv,
        valid: {
            version: "2.0.15",
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: true,
            isMinMonterey: true
        },
        malformed: [
            { version: "2.0.15", platform: "darwin", findmyNeedsKeys: true, isMinMonterey: true },
            {
                version: "2.0.15",
                platform: "darwin",
                node: "24.4.1",
                findmyNeedsKeys: "true",
                isMinMonterey: true
            },
            {
                version: "2.0.15",
                platform: "darwin",
                node: "24.4.1",
                findmyNeedsKeys: true,
                isMinMonterey: true,
                environmentSecret: "ENVIRONMENT_SECRET_CANARY"
            }
        ]
    },
    {
        name: "FCM status",
        path: "/api/v1/notifications/fcm/status",
        error: "The server returned an invalid response for admin-get-fcm-status",
        read: Ipc.getFcmStatus,
        valid: {
            configured: true,
            projectId: "project-id",
            clientEmail: "firebase@example.test",
            oauthClientConfigured: true
        },
        malformed: [
            { projectId: null, clientEmail: null, oauthClientConfigured: false },
            { configured: false, projectId: 17, clientEmail: null, oauthClientConfigured: false },
            {
                configured: true,
                projectId: "project-id",
                clientEmail: "firebase@example.test",
                oauthClientConfigured: true,
                privateKey: "FCM_PRIVATE_KEY_CANARY"
            }
        ]
    },
    {
        name: "Web Push status",
        path: "/api/v1/notifications/webpush/status",
        error: "The server returned an invalid response for admin-get-vapid-status",
        read: Ipc.getVapidPublicKey,
        valid: {
            publicKey: "public-vapid-key",
            enabled: true,
            configured: true,
            subject: "mailto:push@example.test"
        },
        malformed: [
            { publicKey: null, enabled: false, configured: false },
            { publicKey: null, enabled: "false", configured: false, subject: "" },
            {
                publicKey: "public-vapid-key",
                enabled: true,
                configured: true,
                subject: "mailto:push@example.test",
                vapidPrivateKey: "VAPID_PRIVATE_KEY_CANARY"
            }
        ]
    }
];

describe.each(statusReadCases)("$name REST operation", ({ path, error, read, valid, malformed }) => {
    it("returns only a strict confirmed snapshot", async () => {
        requestMock.mockResolvedValue(valid);

        await expect(read()).resolves.toEqual(valid);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith("GET", path);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    for (const [index, result] of malformed.entries()) {
        it(`rejects malformed result ${index + 1}`, async () => {
            requestMock.mockResolvedValue(result);

            const rejection = (await read().catch(reason => reason)) as Error;

            expect(rejection).toBeInstanceOf(Error);
            expect(rejection.message).toBe(error);
            expect(String(rejection)).not.toMatch(/SECRET_CANARY|PRIVATE_KEY_CANARY/);
            expect(invokeMock).not.toHaveBeenCalled();
        });
    }

    it("preserves the exact route rejection", async () => {
        const rejection = new Error("ROUTE_REJECTION_PRIVATE_CANARY");
        requestMock.mockRejectedValue(rejection);

        await expect(read()).rejects.toBe(rejection);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith("GET", path);
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("status response snapshot ownership", () => {
    it("rejects a changing string accessor without evaluating it", async () => {
        let reads = 0;
        const result = {
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: true,
            isMinMonterey: true
        } as Record<string, unknown>;
        Object.defineProperty(result, "version", {
            enumerable: true,
            get: () => (++reads === 1 ? "2.0.15" : "CHANGING_STRING_PRIVATE_CANARY")
        });
        requestMock.mockResolvedValue(result);

        const rejection = (await Ipc.getEnv().catch(reason => reason)) as Error;

        expect(rejection.message).toBe(
            "The server returned an invalid response for admin-get-environment"
        );
        expect(reads).toBe(0);
        expect(String(rejection)).not.toContain("CHANGING_STRING_PRIVATE_CANARY");
    });

    it("rejects a changing boolean accessor without evaluating it", async () => {
        let reads = 0;
        const result = {
            projectId: "project-id",
            clientEmail: "firebase@example.test",
            oauthClientConfigured: true
        } as Record<string, unknown>;
        Object.defineProperty(result, "configured", {
            enumerable: true,
            get: () => (++reads === 1 ? true : "CHANGING_BOOLEAN_PRIVATE_CANARY")
        });
        requestMock.mockResolvedValue(result);

        const rejection = (await Ipc.getFcmStatus().catch(reason => reason)) as Error;

        expect(rejection.message).toBe(
            "The server returned an invalid response for admin-get-fcm-status"
        );
        expect(reads).toBe(0);
        expect(String(rejection)).not.toContain("CHANGING_BOOLEAN_PRIVATE_CANARY");
    });

    it.each([
        [
            "a throwing accessor",
            () => {
                const result = {
                    configured: false,
                    clientEmail: null,
                    oauthClientConfigured: false
                } as Record<string, unknown>;
                Object.defineProperty(result, "projectId", {
                    enumerable: true,
                    get: () => {
                        throw new Error("THROWING_ACCESSOR_PRIVATE_CANARY");
                    }
                });
                return result;
            }
        ],
        [
            "a hostile proxy",
            () =>
                new Proxy(
                    { configured: false, projectId: null, clientEmail: null, oauthClientConfigured: false },
                    {
                        ownKeys: () => {
                            throw new Error("HOSTILE_PROXY_PRIVATE_CANARY");
                        }
                    }
                )
        ]
    ])("contains %s behind the fixed FCM validation error", async (_name, makeResult) => {
        requestMock.mockResolvedValue(makeResult());

        const rejection = (await Ipc.getFcmStatus().catch(reason => reason)) as Error;

        expect(rejection).toBeInstanceOf(Error);
        expect(rejection.message).toBe("The server returned an invalid response for admin-get-fcm-status");
        expect(String(rejection)).not.toMatch(/THROWING_ACCESSOR_PRIVATE_CANARY|HOSTILE_PROXY_PRIVATE_CANARY/);
    });
});

describe("openLogLocation", () => {
    it("accepts only the exact empty-string acknowledgement", async () => {
        invokeMock.mockResolvedValue("");

        await expect(Ipc.openLogLocation()).resolves.toBe("");

        expect(invokeMock).toHaveBeenCalledExactlyOnceWith("open-log-location");
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("preserves the exact rejection from invoke", async () => {
        const rejection = new Error("PRIVATE_NATIVE_LOG_REJECTION_CANARY /Users/alice/Library/Logs");
        invokeMock.mockRejectedValue(rejection);

        await expect(Ipc.openLogLocation()).rejects.toBe(rejection);

        expect(invokeMock).toHaveBeenCalledExactlyOnceWith("open-log-location");
        expect(requestMock).not.toHaveBeenCalled();
    });
});

describe("config REST operation", () => {
    it("reads a detached strict configuration through the shared first-class route", async () => {
        const config = structuredClone(SANITIZED_CONFIG_FIXTURE);
        requestMock.mockResolvedValue(config);

        const result = await Ipc.getConfig();
        config.serverAddress = "PRIVATE_MUTATED_CONFIG_CANARY";

        expect(result).toEqual(SANITIZED_CONFIG_FIXTURE);
        expect(getConfigMock).toHaveBeenCalledExactlyOnceWith();
        expect(requestMock).toHaveBeenCalledExactlyOnceWith("GET", "/api/v1/config");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects extra response fields through the fixed shared boundary", async () => {
        requestMock.mockResolvedValue({
            ...SANITIZED_CONFIG_FIXTURE,
            privateConfigCanary: "must-not-cross-the-config-boundary"
        });

        const rejection = (await Ipc.getConfig().catch(reason => reason)) as Error;

        expect(rejection.message).toBe("The server returned an invalid response for get-config");
        expect(String(rejection)).not.toContain("must-not-cross-the-config-boundary");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("preserves the exact transport rejection", async () => {
        const rejection = new Error("config read rejected");
        requestMock.mockRejectedValue(rejection);

        await expect(Ipc.getConfig()).rejects.toBe(rejection);

        expect(getConfigMock).toHaveBeenCalledExactlyOnceWith();
        expect(requestMock).toHaveBeenCalledExactlyOnceWith("GET", "/api/v1/config");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("updateConfig", () => {
    it("uses the first-class route and returns its validated canonical-to-snake result", async () => {
        const patch: Ipc.ConfigPatch = {
            proxy_service: "Dynamic DNS",
            server_address: "https://example.test:1234"
        };
        requestMock.mockResolvedValue({
            ...SANITIZED_CONFIG_FIXTURE,
            configSchemaVersion: 1,
            setupState: "complete",
            proxyService: "Dynamic DNS",
            serverAddress: "https://example.test:1234"
        });

        await expect(Ipc.updateConfig(patch)).resolves.toMatchObject({
            config_schema_version: 1,
            setup_state: "complete",
            proxy_service: "Dynamic DNS",
            server_address: "https://example.test:1234"
        });

        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith(patch);
        expect(requestMock).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", patch);
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("normalizes reviewed historical aliases in an otherwise valid update confirmation", async () => {
        requestMock.mockResolvedValue({
            ...SANITIZED_CONFIG_FIXTURE,
            autoStartMethod: "unset",
            tunnelProvider: "lan",
            proxyService: "Zrok",
            auto_start_method: "launch-agent",
            tunnel_provider: "cloudflare",
            proxy_service: null
        });

        const result = await Ipc.updateConfig({ auto_caffeinate: true });

        expect(result).toMatchObject({
            auto_start_method: "login-item",
            tunnel_provider: "none",
            proxy_service: "Zrok"
        });
        expect(result).not.toHaveProperty("autoStartMethod");
        expect(result).not.toHaveProperty("tunnelProvider");
        expect(result).not.toHaveProperty("proxyService");
        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ auto_caffeinate: true });
        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/config",
            { auto_caffeinate: true }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("passes through the exact first-class route rejection", async () => {
        const rejection = new Error("native confirmation rejected");
        requestMock.mockRejectedValue(rejection);

        await expect(Ipc.updateConfig({ auto_caffeinate: true })).rejects.toBe(rejection);

        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ auto_caffeinate: true });
        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/config",
            { auto_caffeinate: true }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects unsupported response fields instead of returning false config truth", async () => {
        requestMock.mockResolvedValue({
            ...SANITIZED_CONFIG_FIXTURE,
            privateConfigCanary: "must-not-cross-the-config-boundary"
        });

        await expect(Ipc.updateConfig({ setup_state: "complete" })).rejects.toThrow(
            "The server returned an invalid response for admin-update-config"
        );

        expect(updateConfigMock).toHaveBeenCalledExactlyOnceWith({ setup_state: "complete" });
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("generateVapidKeys", () => {
    it("uses the strict first-class route and normalizes a provided subject", async () => {
        requestMock.mockResolvedValue(GENERATE_VAPID_KEYS_SUCCESS_FIXTURE);

        await expect(Ipc.generateVapidKeys("  mailto:a@b.test  ")).resolves.toEqual(
            GENERATE_VAPID_KEYS_SUCCESS_FIXTURE
        );

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/notifications/webpush/keys",
            { subject: "mailto:a@b.test" }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("uses an empty strict input when no subject is provided", async () => {
        requestMock.mockResolvedValue(GENERATE_VAPID_KEYS_SUCCESS_FIXTURE);

        await expect(Ipc.generateVapidKeys()).resolves.toEqual(GENERATE_VAPID_KEYS_SUCCESS_FIXTURE);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/notifications/webpush/keys",
            {}
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects a private response field behind the fixed shared-contract error", async () => {
        requestMock.mockResolvedValue({
            ...GENERATE_VAPID_KEYS_SUCCESS_FIXTURE,
            privateKey: "VAPID_PRIVATE_KEY_CANARY"
        });

        const rejection: unknown = await Ipc.generateVapidKeys().catch(reason => reason as unknown);

        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).message).toBe(
            "The server returned an invalid response for admin-generate-vapid-keys"
        );
        expect(String(rejection)).not.toContain("VAPID_PRIVATE_KEY_CANARY");
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("Web Push subject and disable mutations", () => {
    it("uses the strict first-class subject route", async () => {
        requestMock.mockResolvedValue(WEBPUSH_MUTATION_SUCCESS_FIXTURE);

        await expect(Ipc.setWebPushSubject("  https://example.test/contact  ")).resolves.toEqual(
            WEBPUSH_MUTATION_SUCCESS_FIXTURE
        );

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "PUT",
            "/api/v1/admin/notifications/webpush/subject",
            { subject: "https://example.test/contact" }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("uses the first-class disable route", async () => {
        requestMock.mockResolvedValue(WEBPUSH_MUTATION_SUCCESS_FIXTURE);

        await expect(Ipc.disableWebPush()).resolves.toEqual(WEBPUSH_MUTATION_SUCCESS_FIXTURE);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/notifications/webpush/disable"
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("activateZrokProfile", () => {
    const confirmSelectionAuthority = vi.fn();

    beforeEach(() => {
        confirmSelectionAuthority.mockClear();
    });

    const zrokConfigResponse = () => ({
        ...SANITIZED_CONFIG_FIXTURE,
        proxyService: "Zrok",
        tunnelProvider: "zrok" as const
    });
    const withoutConfirmationKey = (key: "proxyService" | "tunnelProvider"): Record<string, unknown> => {
        const response: Record<string, unknown> = { ...zrokConfigResponse() };
        delete response[key];
        return response;
    };

    it("saves the zrok selection in one config patch before starting the already-enrolled local profile", async () => {
        const order: string[] = [];
        requestMock.mockImplementationOnce(async () => {
            order.push("selection-saved");
            return zrokConfigResponse();
        });
        requestMock.mockImplementationOnce(async () => {
            order.push("start-requested");
            return START_ZROK_READY_FIXTURE;
        });

        await expect(Ipc.activateZrokProfile(() => {
            order.push("selection-mirrored");
        })).resolves.toEqual(START_ZROK_READY_FIXTURE);

        expect(requestMock.mock.calls).toEqual([
            ["POST", "/api/v1/admin/config", {
                proxy_service: "Zrok",
                tunnel_provider: "zrok"
            }],
            ["POST", "/api/v1/admin/network/zrok/start", {}]
        ]);
        expect(order).toEqual(["selection-saved", "selection-mirrored", "start-requested"]);
        expect(invokeMock).not.toHaveBeenCalledWith("start-zrok");
        expect(invokeMock).not.toHaveBeenCalledWith("set-zrok-token", expect.anything());
        expect(invokeMock).not.toHaveBeenCalledWith("register-zrok-email", expect.anything());
    });

    it.each([
        ["missing proxy selection", withoutConfirmationKey("proxyService")],
        ["missing tunnel provider", withoutConfirmationKey("tunnelProvider")],
        ["contradicting proxy selection", { ...zrokConfigResponse(), proxyService: "Dynamic DNS" }],
        ["contradicting tunnel provider", { ...zrokConfigResponse(), tunnelProvider: "lan" }],
        ["malformed proxy selection", { ...zrokConfigResponse(), proxyService: 17 }],
        ["malformed tunnel provider", { ...zrokConfigResponse(), tunnelProvider: "ZROK" }]
    ])("rejects a %s before mirroring or starting Zrok", async (_case, response) => {
        const onSelectionSaved = vi.fn();
        requestMock.mockResolvedValueOnce(response);

        await expect(Ipc.activateZrokProfile(onSelectionSaved)).rejects.toMatchObject({
            name: "ZrokActivationError",
            code: "selection_failed",
            message:
                "The Zrok selection could not be confirmed and may already be saved. " +
                "Review the connection settings before trying again."
        });

        expect(requestMock).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", {
            proxy_service: "Zrok",
            tunnel_provider: "zrok"
        });
        expect(onSelectionSaved).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it.each([
        new Error("ZROK_SELECTION_PATH_CANARY /Users/alice/.zrok/config.json"),
        "ZROK_SELECTION_STRING_CANARY token=private"
    ])("contains an untrusted selection failure and does not start zrok", async rejection => {
        requestMock.mockRejectedValueOnce(rejection);

        await expect(Ipc.activateZrokProfile(confirmSelectionAuthority)).rejects.toMatchObject({
            name: "ZrokActivationError",
            code: "selection_failed",
            message:
                "The Zrok selection could not be confirmed and may already be saved. " +
                "Review the connection settings before trying again."
        });

        expect(requestMock).toHaveBeenCalledTimes(1);
        expect(confirmSelectionAuthority).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalledWith("start-zrok");
    });

    it.each([
        new Error("ZROK_START_PATH_CANARY /Users/alice/.zrok/config.json"),
        "ZROK_START_STRING_CANARY token=private"
    ])("contains an untrusted start failure", async rejection => {
        requestMock.mockResolvedValueOnce(zrokConfigResponse());
        requestMock.mockRejectedValueOnce(rejection);

        await expect(Ipc.activateZrokProfile(confirmSelectionAuthority)).rejects.toMatchObject({
            name: "ZrokActivationError",
            code: "start_failed",
            message:
                "Zrok startup could not be confirmed. The saved Zrok selection may be active now or retry when " +
                "Gator restarts. Review the connection status before trying again."
        });

        expect(requestMock).toHaveBeenNthCalledWith(1, "POST", "/api/v1/admin/config", {
            proxy_service: "Zrok",
            tunnel_provider: "zrok"
        });
        expect(requestMock).toHaveBeenNthCalledWith(2, "POST", "/api/v1/admin/network/zrok/start", {});
        expect(confirmSelectionAuthority).toHaveBeenCalledTimes(1);
        expect(invokeMock).not.toHaveBeenCalledWith("start-zrok");
    });

    it.each([
        [
            "the binary is unavailable",
            { running: false, url: null, available: false, readiness: "unavailable" },
            "The zrok binary is not available"
        ],
        [
            "readiness times out",
            { running: false, url: null, available: true, readiness: "timed_out" },
            "did not provide a public URL before the deadline and was stopped"
        ],
        [
            "the share exits",
            { running: false, url: null, available: true, readiness: "exited" },
            "may retry and become public"
        ],
        [
            "the share reports an error",
            { running: true, url: null, available: true, readiness: "error" },
            "may retry and become public"
        ],
        [
            "the tunnel is disabled",
            { running: false, url: null, available: true, readiness: "disabled" },
            "Zrok is disabled"
        ],
        [
            "the tunnel stops during setup",
            { running: false, url: null, available: true, readiness: "stopped" },
            "Zrok stopped before it became ready"
        ],
    ])("rejects when %s", async (_case, status, message) => {
        requestMock.mockResolvedValueOnce(zrokConfigResponse());
        requestMock.mockResolvedValueOnce(status);

        await expect(Ipc.activateZrokProfile(confirmSelectionAuthority)).rejects.toMatchObject({
            name: "ZrokActivationError",
            message: expect.stringContaining(message)
        });

        expect(requestMock).toHaveBeenNthCalledWith(1, "POST", "/api/v1/admin/config", {
            proxy_service: "Zrok",
            tunnel_provider: "zrok"
        });
        expect(requestMock).toHaveBeenNthCalledWith(2, "POST", "/api/v1/admin/network/zrok/start", {});
        expect(confirmSelectionAuthority).toHaveBeenCalledTimes(1);
        expect(invokeMock).not.toHaveBeenCalledWith("start-zrok");
    });

    it("maps an unconfirmed timeout stop to one fixed public-exposure warning", async () => {
        requestMock.mockResolvedValueOnce(zrokConfigResponse());
        requestMock.mockRejectedValueOnce(new ApiError(
            "PRIVATE_ZROK_STOP_CANARY /Users/private/.zrok",
            503,
            "zrok_timeout_stop_unconfirmed"
        ));

        const error = await Ipc.activateZrokProfile(confirmSelectionAuthority)
            .catch(reason => reason as Error & { code?: string });
        expect(error).toMatchObject({
            name: "ZrokActivationError",
            code: "shutdown_unconfirmed",
            message: expect.stringContaining("may still be publicly reachable")
        });
        expect(String(error)).not.toContain("PRIVATE_ZROK_STOP_CANARY");
        expect(confirmSelectionAuthority).toHaveBeenCalledTimes(1);
    });

    it("does not trust a non-ApiError that spoofs the cleanup error type", async () => {
        requestMock.mockResolvedValueOnce(zrokConfigResponse());
        requestMock.mockRejectedValueOnce(Object.assign(new Error("PRIVATE_SPOOFED_ZROK_ERROR"), {
            type: "zrok_timeout_stop_unconfirmed"
        }));

        const error = await Ipc.activateZrokProfile(confirmSelectionAuthority)
            .catch(reason => reason as Error & { code?: string });
        expect(error).toMatchObject({ name: "ZrokActivationError", code: "start_failed" });
        expect(String(error)).not.toContain("PRIVATE_SPOOFED_ZROK_ERROR");
        expect(confirmSelectionAuthority).toHaveBeenCalledTimes(1);
    });
});

describe("attachment cache REST operations", () => {
    it("reads cache info through the strict shared client", async () => {
        getAttachmentCacheInfoMock.mockResolvedValueOnce(ATTACHMENT_CACHE_INFO_FIXTURE);

        await expect(Ipc.getAttachmentCacheInfo()).resolves.toEqual(ATTACHMENT_CACHE_INFO_FIXTURE);

        expect(getAttachmentCacheInfoMock).toHaveBeenCalledOnce();
        expect(requestMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("clears the cache through the strict shared client", async () => {
        clearAttachmentCacheMock.mockResolvedValueOnce(ATTACHMENT_CACHE_CLEAR_FIXTURE);

        await expect(Ipc.clearAttachmentCache()).resolves.toEqual(ATTACHMENT_CACHE_CLEAR_FIXTURE);

        expect(clearAttachmentCacheMock).toHaveBeenCalledOnce();
        expect(requestMock).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it.each([
        [
            "info",
            () => Ipc.getAttachmentCacheInfo(),
            { count: Number.MAX_SAFE_INTEGER + 1, size: 18, path: "PRIVATE_CACHE_PATH_CANARY" },
            "attachment-cache-info"
        ],
        [
            "clear",
            () => Ipc.clearAttachmentCache(),
            {
                removed: 2,
                bytesFreed: 18,
                remaining: { count: 0, size: 0 },
                file: "PRIVATE_CACHE_FILE_CANARY"
            },
            "attachment-cache-clear"
        ]
    ])("rejects malformed %s output behind a fixed private-safe error", async (_name, read, value, operation) => {
        requestMock.mockResolvedValueOnce(value);

        const rejection = await read().catch(reason => reason as Error);

        expect(rejection).toBeInstanceOf(Error);
        if (!(rejection instanceof Error)) throw new Error("expected cache contract rejection");
        expect(rejection.message).toBe(`The server returned an invalid response for ${operation}`);
        expect(String(rejection)).not.toContain("PRIVATE_CACHE");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects a cache accessor without evaluating it", async () => {
        let reads = 0;
        const result = Object.defineProperty({ size: 18 }, "count", {
            enumerable: true,
            get: () => {
                reads += 1;
                return 2;
            }
        });
        requestMock.mockResolvedValueOnce(result);

        const rejection = await Ipc.getAttachmentCacheInfo().catch(reason => reason as Error);

        expect(rejection).toBeInstanceOf(Error);
        if (!(rejection instanceof Error)) throw new Error("expected cache contract rejection");
        expect(rejection.message).toBe(
            "The server returned an invalid response for attachment-cache-info"
        );
        expect(reads).toBe(0);
    });

    it("preserves the exact cache transport rejection", async () => {
        const rejection = new Error("PRIVATE_CACHE_TRANSPORT_CANARY");
        requestMock.mockRejectedValueOnce(rejection);

        await expect(Ipc.clearAttachmentCache()).rejects.toBe(rejection);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/cache/attachments/clear"
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });
});

describe("device REST operations", () => {
    it("unwraps safe device summaries from the first-class list route", async () => {
        requestMock.mockResolvedValue(LIST_DEVICES_SUCCESS_FIXTURE);
        await expect(Ipc.getDevices()).resolves.toEqual(LIST_DEVICES_SUCCESS_FIXTURE.devices);
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/devices");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("purges devices through the local-admin route", async () => {
        requestMock.mockResolvedValue(PURGE_DEVICES_SUCCESS_FIXTURE);
        await expect(Ipc.clearDevices()).resolves.toEqual(PURGE_DEVICES_SUCCESS_FIXTURE);
        expect(requestMock).toHaveBeenCalledWith("POST", "/api/v1/admin/devices/purge");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("removes one notification registration through the typed admin contract", async () => {
        const id = "device-id-abc";
        requestMock.mockResolvedValue({ removed: id });

        await expect(Ipc.removeDevice(id)).resolves.toEqual({ removed: id });

        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/devices/remove",
            { id }
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("sends a test notification through the strict first-class route", async () => {
        requestMock.mockResolvedValue(SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE);

        await expect(Ipc.sendTestNotification()).resolves.toEqual(SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE);

        expect(requestMock).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/devices/test-notification");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects an arithmetically inconsistent test-notification result", async () => {
        requestMock.mockResolvedValue({ total: 3, sent: 1, failed: 1, configured: true });

        await expect(Ipc.sendTestNotification()).rejects.toThrow(
            "invalid response for admin-send-test-notification"
        );
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("surfaces a shared-contract error for an incompatible device response", async () => {
        requestMock.mockResolvedValue({
            devices: [{ ...LIST_DEVICES_SUCCESS_FIXTURE.devices[0], createdAt: "not-milliseconds" }]
        });
        await expect(Ipc.getDevices()).rejects.toThrow("invalid response for list-devices");
    });
});

describe("alert REST operation", () => {
    it("unwraps strict alerts from the first-class list route", async () => {
        requestMock.mockResolvedValue(LIST_ALERTS_SUCCESS_FIXTURE);

        await expect(Ipc.getAlerts()).resolves.toEqual(LIST_ALERTS_SUCCESS_FIXTURE.alerts);
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/alerts");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects malformed alert history instead of passing it into startup state", async () => {
        requestMock.mockResolvedValue({
            alerts: [{ ...LIST_ALERTS_SUCCESS_FIXTURE.alerts[0], created: "not-milliseconds" }]
        });

        await expect(Ipc.getAlerts()).rejects.toThrow("invalid response for get-alerts");
    });
});

describe("contacts REST operation", () => {
    it("unwraps the backend's string-array contact DTO", async () => {
        requestMock.mockResolvedValue(CONTACTS_SUCCESS_FIXTURE);
        await expect(Ipc.getContacts()).resolves.toEqual(CONTACTS_SUCCESS_FIXTURE.contacts);
        expect(requestMock).toHaveBeenCalledWith("GET", "/api/v1/contact");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects obsolete partial contact shapes instead of silently coercing them", async () => {
        requestMock.mockResolvedValue({ contacts: [{ id: 7, displayName: "Only a name" }] });
        await expect(Ipc.getContacts()).rejects.toThrow("invalid response for get-contacts");
    });

    it("reads and requests the typed permission status through first-class routes", async () => {
        requestMock
            .mockResolvedValueOnce({ ...CONTACT_PERMISSION_SUCCESS_FIXTURE, status: "denied" })
            .mockResolvedValueOnce(CONTACT_PERMISSION_SUCCESS_FIXTURE);

        await expect(Ipc.getContactPermissionStatus()).resolves.toBe("denied");
        await expect(Ipc.requestContactPermission()).resolves.toBe("authorized");
        expect(requestMock).toHaveBeenNthCalledWith(1, "GET", "/api/v1/contact/permission");
        expect(requestMock).toHaveBeenNthCalledWith(2, "POST", "/api/v1/contact/permission/request");
        expect(invokeMock).not.toHaveBeenCalled();
    });

    it("rejects malformed permission responses instead of coercing them into UI state", async () => {
        for (const malformed of [
            { permission: "authorized" },
            { status: "Authorized" },
            { status: "authorized", unexpected: true }
        ]) {
            requestMock.mockResolvedValueOnce(malformed);
            await expect(Ipc.getContactPermissionStatus()).rejects.toThrow(
                "invalid response for contact-permission-status"
            );
        }
    });
});

describe("importFindMyKeys", () => {
    it("returns canceled when the folder pick returns no path", async () => {
        invokeMock.mockResolvedValueOnce(null);
        const result = await Ipc.importFindMyKeys();
        expect(invokeMock).toHaveBeenCalledTimes(1);
        expect(invokeMock).toHaveBeenCalledWith("pick-folder");
        expect(requestMock).not.toHaveBeenCalled();
        expect(result).toEqual({ canceled: true, result: null });
    });

    it("imports the keys from the picked folder when a path is chosen", async () => {
        invokeMock.mockResolvedValueOnce("/keys/dir");
        requestMock.mockResolvedValueOnce({ LocalStorage: "imported", FMIP: "imported", FMF: "missing" });
        const result = await Ipc.importFindMyKeys();
        expect(invokeMock).toHaveBeenCalledExactlyOnceWith("pick-folder");
        expect(requestMock).toHaveBeenCalledExactlyOnceWith(
            "POST",
            "/api/v1/admin/findmy/keys/import",
            { sourceDir: "/keys/dir" }
        );
        expect(result).toEqual({
            canceled: false,
            result: { LocalStorage: "imported", FMIP: "imported", FMF: "missing" }
        });
    });

});
