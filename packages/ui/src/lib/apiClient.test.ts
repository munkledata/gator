import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    ApiError,
    PRIVILEGED_ROUTE_PATTERNS,
    PRIVILEGED_ROUTE_SUFFIXES,
    SHELL_CHANNEL_VALUES,
    apiClient,
    isAdminRouteBridgeAvailable,
    invoke
} from "./apiClient";

const { ioMock, fakeSocket, socketModuleLoaded } = vi.hoisted(() => {
    const fakeSocket = { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: true };
    return { ioMock: vi.fn(() => fakeSocket), fakeSocket, socketModuleLoaded: vi.fn() };
});
vi.mock("socket.io-client", () => {
    socketModuleLoaded();
    return { io: ioMock };
});

function envelopeResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" }
    });
}

function installBridge() {
    const bridge = {
        shell: vi.fn().mockResolvedValue({ success: true }),
        adminRoute: vi.fn().mockResolvedValue({
            status: 200,
            body: { status: 200, message: "OK", data: { allowed: true } }
        }),
        onLog: vi.fn(),
        offLog: vi.fn()
    };
    window.bbShell = bridge;
    return bridge;
}

// Runtime rejection tests intentionally cross the typed shell boundary with unsupported strings,
// while the production overloads remain closed to reviewed channels and their exact inputs.
const invokeUntrustedForTest = invoke as unknown as (channel: string, data?: unknown) => Promise<unknown>;

const exactShellCase = (channel: (typeof SHELL_CHANNEL_VALUES)[number]) => {
    switch (channel) {
        case "open-log-location":
            return { data: undefined, physical: "", logical: "" };
        case "open-app-location":
        case "open-fulldisk-preferences":
        case "open-accessibility-preferences":
        case "open-contacts-preferences":
        case "open-automation-preferences":
        case "open-notification-preferences":
        case "restart-via-terminal":
        case "hot-restart":
        case "full-restart":
            return { data: undefined, physical: undefined, logical: undefined };
        case "reset-app":
        case "erase-all-local-data":
            return { data: undefined, physical: { success: true }, logical: { success: true } };
        case "get-binary-path":
            return {
                data: undefined,
                physical: "/Applications/Gator.app",
                logical: "/Applications/Gator.app"
            };
        case "open-external":
            return {
                data: "https://example.test/",
                physical: { success: true },
                logical: { success: true }
            };
        case "pick-folder":
            return {
                data: undefined,
                physical: { path: "/Users/example/Documents" },
                logical: "/Users/example/Documents"
            };
    }

    const unreviewedChannel: never = channel;
    throw new Error(`missing exact shell fixture for ${unreviewedChannel}`);
};

const ENVELOPE_TRANSPORTS = ["ordinary fetch", "privileged bridge"] as const;
type EnvelopeTransport = (typeof ENVELOPE_TRANSPORTS)[number];

function requestEnvelope(transport: EnvelopeTransport, body: unknown, status = 200): Promise<unknown> {
    if (transport === "privileged bridge") {
        const bridge = installBridge();
        bridge.adminRoute.mockResolvedValueOnce({ status, body });
        return apiClient.request("POST", "/api/v1/admin/config", {});
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ status, json: async () => body }));
    return apiClient.request("GET", "/api/v1/chat/query");
}

beforeEach(() => {
    delete window.bbShell;
});

afterEach(() => {
    vi.unstubAllGlobals();
    delete window.bbShell;
});

describe("closed privilege inventories", () => {
    it("contains the reviewed 15 shell and 40 privileged route entries", () => {
        expect(SHELL_CHANNEL_VALUES).toHaveLength(15);
        expect(new Set(SHELL_CHANNEL_VALUES).size).toBe(15);
        expect(PRIVILEGED_ROUTE_PATTERNS).toHaveLength(40);
        expect(new Set(PRIVILEGED_ROUTE_PATTERNS).size).toBe(40);
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/tls/letsencrypt/issue");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/findmy/keys/import");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/private-api/reinject");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/devices/remove");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/system/auto-start/reconcile");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/system/keep-awake/reconcile");
        expect(PRIVILEGED_ROUTE_PATTERNS).toContain("POST /api/v1/admin/network/zrok/start");

        const lookupPatterns = Object.entries(PRIVILEGED_ROUTE_SUFFIXES).flatMap(([method, [admin, other]]) => [
            ...admin
                .split(" ")
                .filter(Boolean)
                .map(path => `${method} /api/v1/admin/${path}`),
            ...other
                .split(" ")
                .filter(Boolean)
                .map(path => `${method} /api/v1/${path}`)
        ]);
        lookupPatterns.push("PUT /api/v1/webhook/:id", "DELETE /api/v1/webhook/:id");
        expect(new Set(lookupPatterns)).toEqual(new Set(PRIVILEGED_ROUTE_PATTERNS));
        expect(Object.isFrozen(PRIVILEGED_ROUTE_SUFFIXES)).toBe(true);
        expect(Object.values(PRIVILEGED_ROUTE_SUFFIXES).every(Object.isFrozen)).toBe(true);
    });

    it("reports admin bridge availability without treating a plain browser as capable", () => {
        expect(isAdminRouteBridgeAvailable()).toBe(false);
        installBridge();
        expect(isAdminRouteBridgeAvailable()).toBe(true);
    });
});

describe("shell-only invoke compatibility", () => {
    it("rejects a misspelled command before a success callback can run", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        const onSuccess = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(invokeUntrustedForTest("get-enviroment").then(onSuccess)).rejects.toThrow(
            "renderer command is not supported"
        );
        expect(onSuccess).not.toHaveBeenCalled();
        expect(bridge.shell).not.toHaveBeenCalled();
        expect(bridge.adminRoute).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a removed backend command without fetch or a privileged bridge", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(invokeUntrustedForTest("get-env")).rejects.toThrow("renderer command is not supported");
        expect(Object.keys(bridge)).not.toContain("adminCommand");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("preserves typed daemon errors returned through the bridge", async () => {
        const bridge = installBridge();
        bridge.adminRoute.mockResolvedValueOnce({
            status: 403,
            body: {
                status: 403,
                message: "Forbidden",
                error: { message: "local admin required", type: "local_admin_required" }
            }
        });
        const error = await apiClient
            .request("DELETE", "/api/v1/admin/notifications/fcm/service-account")
            .catch(reason => reason);
        expect(error).toEqual(
            expect.objectContaining<ApiError>({
                name: "ApiError",
                message: "local admin required",
                status: 403,
                type: "local_admin_required"
            })
        );
    });
});

describe("REST transport", () => {
    it("routes typed Let's Encrypt issuance through the local-admin route bridge", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const input = { email: "owner@example.test", domain: "bb.example.test", staging: false };

        await expect(apiClient.request("POST", "/api/v1/admin/tls/letsencrypt/issue", input)).resolves.toEqual({
            allowed: true
        });
        expect(bridge.adminRoute).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/tls/letsencrypt/issue", input);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("routes helper reinjection through the local-admin bridge", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request("POST", "/api/v1/admin/private-api/reinject", {})).resolves.toEqual({
            allowed: true
        });
        expect(bridge.adminRoute).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/private-api/reinject", {});
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps an ordinary route on same-origin fetch with no body or credential for GET", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(envelopeResponse({ status: 200, message: "OK", data: { messages: [] } }));
        vi.stubGlobal("fetch", fetchMock);

        await apiClient.request("GET", "/api/v1/chat/query");
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(new URL("/api/v1/chat/query", window.location.origin).toString());
        expect(init).toEqual({ method: "GET", headers: {}, redirect: "error" });
    });

    it("keeps the public-IP admin-prefix read on ordinary authenticated fetch", async () => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(envelopeResponse({ status: 200, message: "OK", data: { ip: "8.8.8.8" } }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request("GET", "/api/v1/admin/network/public-ip")).resolves.toEqual({
            ip: "8.8.8.8"
        });
        expect(fetchMock).toHaveBeenCalledWith(
            new URL("/api/v1/admin/network/public-ip", window.location.origin).toString(),
            { method: "GET", headers: {}, redirect: "error" }
        );
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it("keeps keep-awake status on ordinary authenticated fetch", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn().mockResolvedValue(
            envelopeResponse({
                status: 200,
                message: "OK",
                data: { configuredEnabled: true, state: "running" }
            })
        );
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request("GET", "/api/v1/system/keep-awake/status")).resolves.toEqual({
            configuredEnabled: true,
            state: "running"
        });
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
            new URL("/api/v1/system/keep-awake/status", window.location.origin).toString(),
            { method: "GET", headers: {}, redirect: "error" }
        );
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it.each([
        ["Auto Start", "/api/v1/admin/system/auto-start/reconcile"],
        ["keep-awake", "/api/v1/admin/system/keep-awake/reconcile"]
    ] as const)(
        "routes exact empty-body %s reconciliation through the local-admin bridge",
        async (_name, routePath) => {
            const bridge = installBridge();
            const fetchMock = vi.fn();
            vi.stubGlobal("fetch", fetchMock);

            await expect(apiClient.request("POST", routePath, {})).resolves.toEqual({ allowed: true });
            expect(bridge.adminRoute).toHaveBeenCalledExactlyOnceWith("POST", routePath, {});
            expect(fetchMock).not.toHaveBeenCalled();
        }
    );

    it.each([
        ["GET", "/api/v1/admin/system/auto-start/reconcile"],
        ["PUT", "/api/v1/admin/system/auto-start/reconcile"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile?force=true"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile#force"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile/now"],
        ["GET", "/api/v1/admin/system/keep-awake/reconcile"],
        ["PUT", "/api/v1/admin/system/keep-awake/reconcile"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile?force=true"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile#force"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile/now"]
    ] as const)("does not bridge no-input reconcile variant %s %s", async (method, routePath) => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request(method, routePath, {})).rejects.toThrow("denied");
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it.each([
        ["GET", "/api/v1/admin/devices/remove"],
        ["DELETE", "/api/v1/admin/devices/remove"],
        ["POST", "/api/v1/admin/devices/remove?deviceId=device-id"],
        ["POST", "/api/v1/admin/devices/remove#device-id"],
        ["POST", "/api/v1/admin/devices/remove/device-id"]
    ] as const)("does not bridge an individual-device removal near miss: %s %s", async (method, routePath) => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request(method, routePath, {})).rejects.toThrow("denied");
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it("does not bridge a same-origin absolute individual-device removal URL", async () => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);
        const routePath = "/api/v1/admin/devices/remove";

        await expect(
            apiClient.request("POST", new URL(routePath, window.location.origin).toString(), {})
        ).rejects.toThrow("denied");
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it.each([
        ["GET", "/api/v1/admin/"],
        ["PUT", "/api/v1/"]
    ] as const)("does not bridge an empty compact-lookup bucket: %s %s", async (method, routePath) => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request(method, routePath)).rejects.toThrow("denied");
        const hasJsonBody = method === "PUT";
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(new URL(routePath, window.location.origin).toString(), {
            method,
            headers: hasJsonBody ? { "Content-Type": "application/json" } : {},
            redirect: "error",
            ...(hasJsonBody ? { body: "{}" } : {})
        });
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it.each([
        "/api/v1/admin/system/keep-awake/../auto-start/reconcile",
        "/api/v1/admin/system/keep-awake/%2e%2e/auto-start/reconcile",
        "/api/v1/admin/system/auto-start/../keep-awake/reconcile",
        "/api/v1/admin/system/auto-start/%2e%2e/keep-awake/reconcile"
    ])("does not bridge a reconcile path that canonicalizes to an allowlisted route: %s", async routePath => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);

        await expect(apiClient.request("POST", routePath, {})).rejects.toThrow("denied");
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it.each(["/api/v1/admin/system/auto-start/reconcile", "/api/v1/admin/system/keep-awake/reconcile"])(
        "does not bridge a same-origin absolute reconcile URL: %s",
        async routePath => {
            const bridge = installBridge();
            const fetchMock = vi
                .fn()
                .mockResolvedValue(
                    envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
                );
            vi.stubGlobal("fetch", fetchMock);

            await expect(
                apiClient.request("POST", new URL(routePath, window.location.origin).toString(), {})
            ).rejects.toThrow("denied");
            expect(bridge.adminRoute).not.toHaveBeenCalled();
        }
    );

    it("serializes an ordinary POST body without adding a credential", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(envelopeResponse({ status: 200, message: "OK", data: { scheduled: true } }));
        vi.stubGlobal("fetch", fetchMock);

        await apiClient.request("POST", "/api/v1/scheduled-message", { text: "hello" });
        const init = fetchMock.mock.calls[0][1];
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(init.body)).toEqual({ text: "hello" });
    });

    it.each(
        PRIVILEGED_ROUTE_PATTERNS.filter(
            pattern =>
                pattern !== "GET /api/v1/openapi.json" &&
                pattern !== "POST /api/v1/admin/system/auto-start/reconcile" &&
                pattern !== "POST /api/v1/admin/system/keep-awake/reconcile"
        )
    )("routes reviewed local-admin endpoint %s through preload", async pattern => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const separator = pattern.indexOf(" ");
        const method = pattern.slice(0, separator) as "GET" | "POST" | "PUT" | "DELETE";
        const routePath = pattern.slice(separator + 1).replace(":id", "842b9cf8-4278-4ed1-98d8-c085bdb7874e");
        const data = method === "POST" || method === "PUT" ? { value: true } : undefined;

        await expect(apiClient.request(method, routePath, data)).resolves.toEqual({ allowed: true });
        expect(bridge.adminRoute).toHaveBeenCalledWith(method, routePath, data);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not send an encoded path-separator webhook ID through the privileged bridge", async () => {
        const bridge = installBridge();
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                envelopeResponse({ status: 403, message: "Forbidden", error: { message: "denied" } }, 403)
            );
        vi.stubGlobal("fetch", fetchMock);
        await expect(apiClient.request("DELETE", "/api/v1/webhook/hook%2Fid")).rejects.toThrow("denied");
        expect(bridge.adminRoute).not.toHaveBeenCalled();
    });

    it("routes the reviewed admin/config operation through the closed bridge", async () => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const patch = { setup_state: "complete" };

        await expect(apiClient.request("POST", "/api/v1/admin/config", patch)).resolves.toEqual({ allowed: true });
        expect(bridge.adminRoute).toHaveBeenCalledExactlyOnceWith("POST", "/api/v1/admin/config", patch);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when a privileged route has no Electron bridge", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await expect(apiClient.request("POST", "/api/v1/rcs/unpair")).rejects.toThrow(
            "admin route POST /api/v1/rcs/unpair unavailable outside the trusted Electron host"
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        "https://attacker.example/api/v1/rcs/status",
        "//attacker.example/api/v1/rcs/status",
        `http://user@${window.location.host}/api/v1/rcs/status`
    ])("rejects an off-origin route before either transport sees it: %s", async routePath => {
        const bridge = installBridge();
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        await expect(apiClient.request("GET", routePath)).rejects.toThrow(
            "API paths must stay on the configured daemon origin"
        );
        expect(bridge.adminRoute).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("generic envelope runtime boundary", () => {
    const privateCanary = "PRIVATE_INVALID_ENVELOPE_CANARY";

    it.each(ENVELOPE_TRANSPORTS)("accepts valid frozen envelopes over %s", async transport => {
        const additiveReads = { top: 0, error: 0, metadata: 0 };
        const metadata = Object.defineProperty({ offset: -1, limit: 25, total: 50, count: 2 }, "futureMetadata", {
            enumerable: true,
            get: () => {
                additiveReads.metadata += 1;
                return privateCanary;
            }
        });
        const success = Object.defineProperty(
            { status: 200, message: "Success", data: { value: "ok" }, metadata },
            "futureEnvelope",
            {
                enumerable: true,
                get: () => {
                    additiveReads.top += 1;
                    return privateCanary;
                }
            }
        );
        await expect(requestEnvelope(transport, success)).resolves.toEqual({ value: "ok" });
        await expect(
            requestEnvelope(
                transport,
                {
                    status: 201,
                    message: "Created",
                    data: { value: "created" }
                },
                201
            )
        ).resolves.toEqual({ value: "created" });

        const error = Object.defineProperty(
            {
                message: "retry later",
                type: "temporarily_unavailable",
                retryable: true,
                requestId: "request-1"
            },
            "futureError",
            {
                enumerable: true,
                get: () => {
                    additiveReads.error += 1;
                    return privateCanary;
                }
            }
        );
        await expect(
            requestEnvelope(
                transport,
                {
                    status: 503,
                    message: "Service Unavailable",
                    error
                },
                503
            )
        ).rejects.toEqual(
            expect.objectContaining<ApiError>({
                name: "ApiError",
                message: "retry later",
                status: 503,
                type: "temporarily_unavailable"
            })
        );
        await expect(
            requestEnvelope(
                transport,
                {
                    status: 403,
                    message: "Forbidden"
                },
                403
            )
        ).rejects.toEqual(
            expect.objectContaining<ApiError>({
                name: "ApiError",
                message: "Forbidden",
                status: 403
            })
        );
        expect(additiveReads).toEqual({ top: 0, error: 0, metadata: 0 });
    });

    it.each(ENVELOPE_TRANSPORTS)("preserves HTTP-versus-envelope error precedence over %s", async transport => {
        await expect(
            requestEnvelope(
                transport,
                {
                    status: 200,
                    message: "Gateway failure",
                    data: { ignored: true }
                },
                503
            )
        ).rejects.toEqual(
            expect.objectContaining<ApiError>({
                name: "ApiError",
                message: "Gateway failure",
                status: 503
            })
        );
        await expect(
            requestEnvelope(transport, {
                status: 503,
                message: "Service Unavailable",
                error: { message: "daemon failure" }
            })
        ).rejects.toEqual(
            expect.objectContaining<ApiError>({
                name: "ApiError",
                message: "daemon failure",
                status: 503
            })
        );
    });

    const invalidEnvelopes: ReadonlyArray<readonly [string, () => unknown]> = [
        ["null", () => null],
        ["array", () => []],
        ["non-plain top level", () => new Date()],
        [
            "inherited required field",
            () =>
                Object.assign(Object.create({ status: 200 }), {
                    message: "Success",
                    data: null
                })
        ],
        ["unknown status", () => ({ status: 299, message: "Success", data: null })],
        ["string status", () => ({ status: "200", message: "Success", data: null })],
        ["missing message", () => ({ status: 200, data: null })],
        ["non-string message", () => ({ status: 200, message: 1, data: null })],
        [
            "accessor data",
            () =>
                Object.defineProperty({ status: 200, message: "Success" }, "data", {
                    enumerable: true,
                    get: () => {
                        throw new Error(privateCanary);
                    }
                })
        ],
        ["undefined error", () => ({ status: 500, message: "Server Error", error: undefined })],
        ["array error", () => ({ status: 500, message: "Server Error", error: [] })],
        ["missing error message", () => ({ status: 500, message: "Server Error", error: {} })],
        [
            "non-string error message",
            () => ({
                status: 500,
                message: "Server Error",
                error: { message: 1 }
            })
        ],
        [
            "non-string error type",
            () => ({
                status: 500,
                message: "Server Error",
                error: { message: "failed", type: 1 }
            })
        ],
        [
            "non-boolean retryable",
            () => ({
                status: 500,
                message: "Server Error",
                error: { message: "failed", retryable: "yes" }
            })
        ],
        [
            "non-string request ID",
            () => ({
                status: 500,
                message: "Server Error",
                error: { message: "failed", requestId: 1 }
            })
        ],
        ["undefined metadata", () => ({ status: 200, message: "Success", data: null, metadata: undefined })],
        ["array metadata", () => ({ status: 200, message: "Success", data: null, metadata: [] })],
        [
            "non-finite metadata",
            () => ({
                status: 200,
                message: "Success",
                data: null,
                metadata: { total: Number.POSITIVE_INFINITY }
            })
        ],
        [
            "accessor metadata field",
            () => ({
                status: 200,
                message: "Success",
                data: null,
                metadata: Object.defineProperty({}, "count", {
                    enumerable: true,
                    get: () => {
                        throw new Error(privateCanary);
                    }
                })
            })
        ],
        [
            "throwing proxy",
            () =>
                new Proxy(
                    {},
                    {
                        ownKeys: () => {
                            throw new Error(privateCanary);
                        }
                    }
                )
        ]
    ];

    it.each(ENVELOPE_TRANSPORTS)("rejects malformed envelopes safely over %s", async transport => {
        for (const [scenario, create] of invalidEnvelopes) {
            const reason = await requestEnvelope(transport, create()).catch(error => error);
            expect(reason, scenario).toEqual(
                expect.objectContaining<ApiError>({
                    name: "ApiError",
                    message: "The server returned an invalid response (200)",
                    status: 200
                })
            );
            expect(String(reason), scenario).not.toContain(privateCanary);
        }
    });

    it.each(ENVELOPE_TRANSPORTS)("never invokes envelope or nested getters over %s", async transport => {
        let getterCalls = 0;
        const accessor = () => {
            getterCalls += 1;
            throw new Error(privateCanary);
        };
        const cases = [
            Object.defineProperty({ message: "Success", data: null }, "status", {
                enumerable: true,
                get: accessor
            }),
            Object.defineProperty({ status: 200, data: null }, "message", {
                enumerable: true,
                get: accessor
            }),
            {
                status: 500,
                message: "Server Error",
                error: Object.defineProperty({}, "message", { enumerable: true, get: accessor })
            }
        ];
        for (const body of cases) {
            await expect(requestEnvelope(transport, body)).rejects.toThrow(
                "The server returned an invalid response (200)"
            );
        }
        expect(getterCalls).toBe(0);
    });

    it.each(ENVELOPE_TRANSPORTS)("uses one descriptor snapshot for changing proxies over %s", async transport => {
        let statusDescriptors = 0;
        const body = new Proxy(
            { status: 200, message: "Success", data: { stable: true } },
            {
                // Promise resolution probes `then` before the ordinary-fetch fake can yield this object.
                get: (_target, key) => {
                    if (key === "then") return undefined;
                    throw new Error(privateCanary);
                },
                getOwnPropertyDescriptor: (target, key) => {
                    const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
                    if (key !== "status" || !descriptor) return descriptor;
                    statusDescriptors += 1;
                    return { ...descriptor, value: statusDescriptors === 1 ? 200 : 500 };
                }
            }
        );
        await expect(requestEnvelope(transport, body)).resolves.toEqual({ stable: true });
        expect(statusDescriptors).toBe(1);
    });
});

describe("binary and raw JSON transport", () => {
    it("fetches ordinary avatar bytes without a JavaScript-readable credential", async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response("avatar-bytes", { status: 200 }));
        vi.stubGlobal("fetch", fetchMock);
        const blob = await apiClient.requestBlob("/api/v1/contact/c1/avatar?size=thumb");
        expect(await blob.text()).toBe("avatar-bytes");
        expect(fetchMock).toHaveBeenCalledWith(
            new URL("/api/v1/contact/c1/avatar?size=thumb", window.location.origin).toString(),
            { method: "GET", headers: {}, redirect: "error" }
        );
    });

    it("turns a failed binary request into a typed error", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                envelopeResponse(
                    {
                        status: 404,
                        message: "Not Found",
                        error: { message: "avatar unavailable", type: "not_found" }
                    },
                    404
                )
            )
        );
        await expect(apiClient.requestBlob("/api/v1/contact/missing/avatar")).rejects.toEqual(
            expect.objectContaining({ status: 404, type: "not_found", message: "avatar unavailable" })
        );
    });

    it("loads the local OpenAPI document only through the bridge", async () => {
        const bridge = installBridge();
        bridge.adminRoute.mockResolvedValueOnce({
            status: 200,
            body: { openapi: "3.0.3", paths: {} }
        });
        await expect(apiClient.requestJsonDocument("/api/v1/openapi.json")).resolves.toEqual({
            openapi: "3.0.3",
            paths: {}
        });
        expect(bridge.adminRoute).toHaveBeenCalledWith("GET", "/api/v1/openapi.json");
    });
});

describe("shell bridge", () => {
    it.each(SHELL_CHANNEL_VALUES)("routes reviewed shell action %s through preload", async channel => {
        const bridge = installBridge();
        const { data, physical, logical } = exactShellCase(channel);
        bridge.shell.mockResolvedValueOnce(physical);

        await expect(invokeUntrustedForTest(channel, data)).resolves.toEqual(logical);
        expect(bridge.shell).toHaveBeenCalledWith(channel, data);
    });

    it("fails closed without the Electron bridge", async () => {
        await expect(invoke("pick-folder")).rejects.toThrow(
            "shell action pick-folder unavailable outside the trusted Electron host"
        );
    });

    it.each([undefined, "", "relative/path", "/Applications/Gator\0private"])(
        "rejects an invalid executable path at the shared shell boundary",
        async value => {
            const bridge = installBridge();
            bridge.shell.mockResolvedValueOnce(value);

            await expect(invoke("get-binary-path")).rejects.toThrow("invalid path");
        }
    );

    it.each([
        ["a nonempty private error string", "PRIVATE_LOG_PATH_CANARY /Users/alice/Library/Logs/Gator.log"],
        ["undefined", undefined],
        ["null", null],
        ["an object", { error: "PRIVATE_LOG_OBJECT_CANARY token=secret" }],
        ["a number", 17]
    ])("rejects %s with one fixed log-location error", async (_case, value) => {
        const bridge = installBridge();
        bridge.shell.mockResolvedValueOnce(value);

        const rejection = await invoke("open-log-location").catch(error => error as Error);

        expect(rejection).toBeInstanceOf(Error);
        expect(String(rejection)).toBe("Error: open-log-location failed");
    });

    it("maps an exact null folder path to cancellation", async () => {
        const bridge = installBridge();
        bridge.shell.mockResolvedValueOnce({ path: null });

        await expect(invoke("pick-folder")).resolves.toBeNull();
    });

    it("rejects a hostile folder-picker result without evaluating its path", async () => {
        const bridge = installBridge();
        const privateCanary = "PRIVATE_PICKED_FINDMY_PATH /Users/private/keys";
        let reads = 0;
        const picked = {};
        Object.defineProperty(picked, "path", {
            enumerable: true,
            get: () => {
                reads += 1;
                throw new Error(privateCanary);
            }
        });
        bridge.shell.mockResolvedValueOnce(picked);

        const rejection: unknown = await invoke("pick-folder").catch(error => error as unknown);

        expect(reads).toBe(0);
        expect(rejection).toBeInstanceOf(Error);
        expect((rejection as Error).message).toBe("invalid response for pick-folder");
        expect(String(rejection)).not.toContain(privateCanary);
    });

    it("rejects non-exact, proxied, or invalid picked paths", async () => {
        const bridge = installBridge();
        const customPrototype = Object.assign(Object.create({ path: "/private/inherited" }), {
            path: "/keys/dir"
        });
        const symbolPath = { path: "/keys/dir" };
        Object.assign(symbolPath, { [Symbol("PRIVATE_PICKER_SYMBOL")]: true });
        for (const picked of [
            {},
            { path: "relative/keys" },
            { path: "/keys/dir\0private" },
            { path: "/keys/dir", extra: true },
            new Proxy({ path: "/keys/dir" }, {}),
            customPrototype,
            symbolPath
        ]) {
            bridge.shell.mockResolvedValueOnce(picked);
            await expect(invoke("pick-folder")).rejects.toThrow("invalid response for pick-folder");
        }
    });
});

describe("Socket.IO and dedicated log subscription", () => {
    beforeEach(() => {
        vi.resetModules();
        ioMock.mockReset();
        ioMock.mockImplementation(() => fakeSocket);
        fakeSocket.on.mockClear();
        fakeSocket.off.mockClear();
        socketModuleLoaded.mockClear();
    });

    it("creates ordinary socket traffic without a renderer credential payload", async () => {
        const mod = await import("./apiClient");
        mod.onEvent("config-update", vi.fn());
        await vi.waitFor(() => {
            expect(ioMock).toHaveBeenCalledWith(window.location.origin, {
                transports: ["websocket", "polling"],
                autoConnect: true
            });
        });
    });

    it("uses only the dedicated preload subscription for local live logs", async () => {
        const bridge = installBridge();
        const mod = await import("./apiClient");
        const cb = vi.fn();
        mod.onEvent("new-log", cb);
        mod.offEvent("new-log", cb);
        await vi.dynamicImportSettled();
        expect(bridge.onLog).toHaveBeenCalledWith(cb);
        expect(bridge.offLog).toHaveBeenCalledWith(cb);
        expect(socketModuleLoaded).not.toHaveBeenCalled();
        expect(ioMock).not.toHaveBeenCalled();
    });

    it("does not create a remote-browser socket subscription for local-only logs", async () => {
        const mod = await import("./apiClient");
        const cb = vi.fn();
        mod.onEvent("new-log", cb);
        mod.offEvent("new-log", cb);
        await vi.dynamicImportSettled();

        expect(socketModuleLoaded).not.toHaveBeenCalled();
        expect(ioMock).not.toHaveBeenCalled();
        expect(fakeSocket.on).not.toHaveBeenCalledWith("new-log", cb);
        expect(fakeSocket.off).not.toHaveBeenCalledWith("new-log", cb);
    });

    it("preserves an immediate unsubscribe while the socket module is loading", async () => {
        const mod = await import("./apiClient");
        const cb = vi.fn();
        mod.onEvent("scheduled-message-update", cb);
        mod.offEvent("scheduled-message-update", cb);

        await vi.waitFor(() => expect(ioMock).toHaveBeenCalledOnce());
        expect(fakeSocket.on).not.toHaveBeenCalledWith("scheduled-message-update", cb);
        expect(fakeSocket.off).not.toHaveBeenCalledWith("scheduled-message-update", cb);
    });

    it("restores retained listeners when socket initialization succeeds on retry", async () => {
        ioMock
            .mockImplementationOnce(() => {
                throw new Error("socket constructor unavailable");
            })
            .mockImplementation(() => fakeSocket);
        const mod = await import("./apiClient");
        const configListener = vi.fn();
        const alertListener = vi.fn();

        mod.onEvent("config-update", configListener);
        await vi.waitFor(() => expect(ioMock).toHaveBeenCalledTimes(1));
        expect(fakeSocket.on).not.toHaveBeenCalled();

        mod.onEvent("new-alert", alertListener);
        await vi.waitFor(() => expect(ioMock).toHaveBeenCalledTimes(2));
        expect(fakeSocket.on).toHaveBeenCalledWith("config-update", configListener);
        expect(fakeSocket.on).toHaveBeenCalledWith("new-alert", alertListener);
    });

    it("shares one socket across subscriptions and can remove every listener for an event", async () => {
        const mod = await import("./apiClient");
        const first = vi.fn();
        const second = vi.fn();
        mod.onEvent("config-update", first);
        mod.onEvent("config-update", second);

        await vi.waitFor(() => expect(fakeSocket.on).toHaveBeenCalledTimes(2));
        expect(ioMock).toHaveBeenCalledOnce();

        mod.offEvent("config-update");
        expect(fakeSocket.off).toHaveBeenCalledWith("config-update");
    });
});
