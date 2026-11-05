import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function transpileModuleSource(source) {
    return ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
    }).outputText;
}

function moduleDataUrl(javaScript) {
    return `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
}

function replaceModuleSpecifier(javaScript, specifier, replacement) {
    const replaced = javaScript
        .replaceAll(`"${specifier}"`, JSON.stringify(replacement))
        .replaceAll(`'${specifier}'`, JSON.stringify(replacement));
    assert.notEqual(replaced, javaScript, `missing transpiled module specifier: ${specifier}`);
    assert.equal(replaced.includes(specifier), false, `unresolved transpiled module specifier: ${specifier}`);
    return replaced;
}

const shellContractSource = readFileSync(new URL("../../admin-contract/src/shell.ts", import.meta.url), "utf8");
const shellContractUrl = moduleDataUrl(transpileModuleSource(shellContractSource));
const shellContract = await import(shellContractUrl);

const rendererBridgeChannelsSource = readFileSync(new URL("../src/rendererBridgeChannels.ts", import.meta.url), "utf8");
const rendererBridgeChannels = await import(moduleDataUrl(transpileModuleSource(rendererBridgeChannelsSource)));

const rendererLogSource = readFileSync(new URL("../src/rendererLogPolicy.ts", import.meta.url), "utf8");
const rendererLogUrl = moduleDataUrl(transpileModuleSource(rendererLogSource));

const policySource = readFileSync(new URL("../src/rendererBridgePolicy.ts", import.meta.url), "utf8");
let policyJavaScript = transpileModuleSource(policySource);
policyJavaScript = replaceModuleSpecifier(policyJavaScript, "@bluebubbles/admin-contract/shell", shellContractUrl);
policyJavaScript = replaceModuleSpecifier(policyJavaScript, "./rendererLogPolicy", rendererLogUrl);
const policyUrl = moduleDataUrl(policyJavaScript);
const policy = await import(policyUrl);

const openExternalUrlSource = readFileSync(new URL("../src/openExternalUrl.ts", import.meta.url), "utf8");
const openExternalUrlUrl = moduleDataUrl(transpileModuleSource(openExternalUrlSource));
const navigationSource = readFileSync(new URL("../src/navigationPolicy.ts", import.meta.url), "utf8");
let navigationJavaScript = transpileModuleSource(navigationSource);
navigationJavaScript = replaceModuleSpecifier(navigationJavaScript, "./openExternalUrl", openExternalUrlUrl);
const navigationUrl = moduleDataUrl(navigationJavaScript);
const navigation = await import(navigationUrl);

const expectedShellChannels = [
    "open-log-location",
    "open-app-location",
    "open-fulldisk-preferences",
    "open-accessibility-preferences",
    "open-contacts-preferences",
    "open-automation-preferences",
    "open-notification-preferences",
    "restart-via-terminal",
    "hot-restart",
    "full-restart",
    "reset-app",
    "erase-all-local-data",
    "get-binary-path",
    "open-external",
    "pick-folder"
];

const expectedRoutes = [
    "GET /api/v1/cache/attachments",
    "POST /api/v1/cache/attachments/clear",
    "POST /api/v1/contact/permission/request",
    "POST /api/v1/devices/test-notification",
    "POST /api/v1/admin/config",
    "POST /api/v1/admin/devices/purge",
    "POST /api/v1/admin/devices/remove",
    "GET /api/v1/admin/device-credentials",
    "GET /api/v1/admin/health",
    "POST /api/v1/admin/device-credentials/issue",
    "POST /api/v1/admin/device-credentials/revoke",
    "POST /api/v1/admin/notifications/webpush/keys",
    "PUT /api/v1/admin/notifications/webpush/subject",
    "POST /api/v1/admin/notifications/webpush/disable",
    "POST /api/v1/admin/notifications/fcm/service-account",
    "DELETE /api/v1/admin/notifications/fcm/service-account",
    "PUT /api/v1/admin/notifications/fcm/oauth-client",
    "POST /api/v1/admin/notifications/fcm/setup",
    "POST /api/v1/admin/network/cloudflare-ddns/sync",
    "POST /api/v1/admin/network/lan/activate",
    "POST /api/v1/admin/network/zrok/start",
    "POST /api/v1/admin/tls/letsencrypt/issue",
    "POST /api/v1/admin/private-api/reinject",
    "POST /api/v1/admin/system/auto-start/reconcile",
    "POST /api/v1/admin/system/keep-awake/reconcile",
    "POST /api/v1/admin/findmy/keys/import",
    "DELETE /api/v1/diagnostics/logs",
    "GET /api/v1/message-backup/status",
    "POST /api/v1/message-backup/run",
    "POST /api/v1/message-backup/test-connection",
    "GET /api/v1/rcs/status",
    "GET /api/v1/rcs/pair/status",
    "POST /api/v1/rcs/pair/start",
    "POST /api/v1/rcs/reauth-cookies",
    "POST /api/v1/rcs/unpair",
    "GET /api/v1/webhook",
    "POST /api/v1/webhook",
    "PUT /api/v1/webhook/:id",
    "DELETE /api/v1/webhook/:id",
    "GET /api/v1/openapi.json"
];

test("the pure policy exposes exactly the reviewed closed bridge inventories", () => {
    assert.deepEqual([...shellContract.ADMIN_SHELL_CHANNEL_VALUES], expectedShellChannels);
    assert.deepEqual([...policy.SHELL_CHANNELS], expectedShellChannels);
    for (const channel of expectedShellChannels.filter(value => value.endsWith("-preferences"))) {
        assert.equal(shellContract.ADMIN_SHELL_VOID_RESULT_CHANNEL_VALUES.includes(channel), true, channel);
    }
    assert.deepEqual([...policy.PRIVILEGED_ROUTE_PATTERNS], expectedRoutes);
    assert.equal(new Set(policy.SHELL_CHANNELS).size, expectedShellChannels.length);
    assert.equal("PRIVILEGED_ADMIN_COMMANDS" in policy, false);
    assert.equal("isPrivilegedAdminCommand" in policy, false);
    assert.equal(new Set(policy.PRIVILEGED_ROUTE_PATTERNS).size, expectedRoutes.length);
});

test("only exact reviewed routes and bounded one-segment webhook IDs pass", () => {
    for (const pattern of expectedRoutes) {
        const split = pattern.indexOf(" ");
        const method = pattern.slice(0, split);
        const path = pattern.slice(split + 1).replace(":id", "842b9cf8-4278-4ed1-98d8-c085bdb7874e");
        assert.equal(policy.isPrivilegedRoute(method, path), true, pattern);
    }
    for (const [method, path] of [
        ["GET", "/api/v1/admin/config"],
        ["GET", "/api/v1/admin/network/public-ip"],
        ["GET", "/api/v1/admin/devices/remove"],
        ["DELETE", "/api/v1/admin/devices/remove"],
        ["POST", "/api/v1/admin/devices/remove?deviceId=device-id"],
        ["POST", "/api/v1/admin/devices/remove#device-id"],
        ["POST", "/api/v1/admin/devices/remove/device-id"],
        ["POST", "https://attacker.example/api/v1/admin/devices/remove"],
        ["GET", "/api/v1/admin/system/keep-awake/reconcile"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile?force=true"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile#force"],
        ["POST", "/api/v1/admin/system/keep-awake/reconcile/now"],
        ["POST", "https://attacker.example/api/v1/admin/system/keep-awake/reconcile"],
        ["GET", "/api/v1/admin/system/auto-start/reconcile"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile?force=true"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile#force"],
        ["POST", "/api/v1/admin/system/auto-start/reconcile/now"],
        ["POST", "https://attacker.example/api/v1/admin/system/auto-start/reconcile"],
        ["GET", "/api/v1/webhook?all=true"],
        ["PUT", "/api/v1/webhook/hook%2Fid"],
        ["PUT", "/api/v1/webhook/%E2%80%AEtxt.exe"],
        ["DELETE", "/api/v1/webhook/../diagnostics/logs"],
        ["PATCH", "/api/v1/webhook/id"],
        ["GET", "https://attacker.example/api/v1/openapi.json"]
    ]) {
        assert.equal(policy.isPrivilegedRoute(method, path), false, `${method} ${path}`);
    }
});

test("IPC payloads are finite, plain, acyclic, depth-bounded, and byte-bounded", () => {
    assert.equal(policy.isBoundedBridgePayload({ nested: [1, true, null, "ok"] }), true);
    assert.equal(policy.isBoundedBridgePayload({ value: Number.POSITIVE_INFINITY }), false);
    assert.equal(policy.isBoundedBridgePayload(new Date()), false);
    assert.equal(policy.isBoundedBridgePayload("x".repeat(policy.MAX_BRIDGE_PAYLOAD_BYTES + 1)), false);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(policy.isBoundedBridgePayload(cyclic), false);
    let deep = {};
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    assert.equal(policy.isBoundedBridgePayload(deep), false);
});

test("strict no-input bridge operations accept only an exact empty plain record", () => {
    assert.equal(policy.isExactEmptyBridgeRecord({}), true);
    const nonEnumerable = {};
    Object.defineProperty(nonEnumerable, "hidden", { value: true });
    const symbolRecord = { [Symbol("hidden")]: true };
    const throwingProxy = new Proxy(
        {},
        {
            getPrototypeOf: () => {
                throw new Error("PRIVATE_EMPTY_RECORD_CANARY");
            }
        }
    );
    for (const value of [
        undefined,
        null,
        [],
        { extra: true },
        Object.create(null),
        nonEnumerable,
        symbolRecord,
        throwingProxy
    ]) {
        assert.equal(policy.isExactEmptyBridgeRecord(value), false);
    }
});

const requestBase = {
    url: "http://localhost:4321/api/v1/ping",
    requestHeaders: { Accept: "application/json", "X-Bbd-Ui-Session": "forged" },
    expectedOrigin: "http://localhost:4321",
    expectedWebContentsId: 17,
    requestWebContentsId: 17,
    requesterMatchesWindow: true,
    windowAlive: true,
    frameIsMain: true,
    frameUrl: "http://localhost:4321/settings#network",
    uiSessionToken: "real-session"
};

test("the network policy strips forged headers, then injects only for the exact genuine frame", () => {
    const accepted = policy.applyRendererSessionHeader(requestBase);
    assert.equal(accepted.injected, true);
    assert.deepEqual(accepted.requestHeaders, {
        Accept: "application/json",
        "x-bbd-ui-session": "real-session"
    });
    assert.deepEqual(
        policy.stripRendererSessionHeader({
            "x-bbd-ui-session": "forged-lower",
            "X-BBD-UI-SESSION": "forged-upper",
            Accept: "application/json"
        }),
        { Accept: "application/json" }
    );

    const socket = policy.applyRendererSessionHeader({
        ...requestBase,
        url: "http://localhost:4321/socket.io/?EIO=4&transport=websocket"
    });
    assert.equal(socket.injected, true);

    const deniedVariants = [
        { url: "https://attacker.example/api/v1/ping" },
        { url: "http://localhost:9999/api/v1/ping" },
        { url: "http://localhost:4321/ordinary-page" },
        { requestWebContentsId: 18 },
        { requesterMatchesWindow: false },
        { windowAlive: false },
        { frameIsMain: false },
        { frameUrl: "http://localhost:4321/api/v1/ping" },
        { frameUrl: "https://attacker.example/" }
    ];
    for (const changes of deniedVariants) {
        const result = policy.applyRendererSessionHeader({ ...requestBase, ...changes });
        assert.equal(result.injected, false, JSON.stringify(changes));
        assert.equal(
            Object.keys(result.requestHeaders).some(key => key.toLowerCase() === "x-bbd-ui-session"),
            false
        );
    }
});

test("sender validation requires a live matching main frame on a safe exact-origin SPA URL", () => {
    const accepted = {
        expectedOrigin: "http://localhost:4321",
        windowAlive: true,
        senderMatchesWindow: true,
        senderDestroyed: false,
        frameExists: true,
        frameIsMain: true,
        frameUrl: "http://localhost:4321/settings"
    };
    assert.equal(policy.isTrustedRendererSender(accepted), true);
    for (const changes of [
        { windowAlive: false },
        { senderMatchesWindow: false },
        { senderDestroyed: true },
        { frameExists: false },
        { frameIsMain: false },
        { frameUrl: "http://localhost:4321/api/v1/openapi.json" },
        { frameUrl: "https://attacker.example/settings" }
    ]) {
        assert.equal(policy.isTrustedRendererSender({ ...accepted, ...changes }), false, JSON.stringify(changes));
    }
});

test("the daemon origin names 127.0.0.1, so a listener on [::1] never receives the session header", () => {
    const origin = policy.daemonOrigin(4321);
    assert.equal(origin, "http://127.0.0.1:4321");
    // The session header goes only to that exact origin. "localhost" can resolve to [::1], where any
    // other local program could listen, so a request that names it gets no header.
    const genuine = { ...requestBase, expectedOrigin: origin, frameUrl: `${origin}/settings` };
    assert.equal(policy.applyRendererSessionHeader({ ...genuine, url: `${origin}/api/v1/ping` }).injected, true);
    for (const url of ["http://localhost:4321/api/v1/ping", "http://[::1]:4321/api/v1/ping"]) {
        assert.equal(policy.applyRendererSessionHeader({ ...genuine, url }).injected, false, url);
    }
});

test("main builds the window, session and admin-proxy origin with daemonOrigin, never with localhost", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    assert.doesNotMatch(mainSource, /\/\/localhost/i, "no http:// or ws:// URL in main may name localhost");
    const daemonOriginCalls = mainSource.match(/daemonOrigin\(port\)/g) ?? [];
    assert.ok(daemonOriginCalls.length >= 2, "first start and crash respawn must both use daemonOrigin(port)");
});

test("navigation guards consult the mutable backend origin after a daemon respawn", () => {
    const listeners = new Map();
    const external = [];
    let openHandler;
    let currentOrigin = "http://localhost:4321";
    navigation.installRendererNavigationGuards(
        {
            on: (name, listener) => listeners.set(name, listener),
            setWindowOpenHandler: handler => {
                openHandler = handler;
            }
        },
        () => currentOrigin,
        url => external.push(url)
    );

    const attempt = url => {
        let prevented = false;
        listeners.get("will-navigate")({
            url,
            isMainFrame: true,
            preventDefault: () => {
                prevented = true;
            }
        });
        return prevented;
    };
    assert.equal(attempt("http://localhost:4321/settings"), false);
    currentOrigin = "http://localhost:5432";
    assert.equal(attempt("http://localhost:5432/settings"), false);
    assert.equal(attempt("http://localhost:4321/settings"), true);
    assert.deepEqual(external, ["http://localhost:4321/settings"]);
    assert.deepEqual(openHandler({ url: "http://localhost:5432/help" }), { action: "deny" });
    assert.deepEqual(openHandler({ url: "  https://example.test/help  " }), { action: "deny" });
    assert.deepEqual(external, [
        "http://localhost:4321/settings",
        "http://localhost:5432/help",
        "https://example.test/help"
    ]);
});

test("navigation rejects credential-bearing and oversized external URLs before opening the browser", () => {
    const trustedOrigin = "http://localhost:4321";
    const oversized = `https://example.test/${"a".repeat(2_048)}`;

    for (const target of [
        "https://user:secret@example.test/private",
        "http://user@localhost:4321/settings",
        oversized
    ]) {
        assert.equal(navigation.rendererNavigationAction(target, trustedOrigin, "top-level"), "deny");
        assert.equal(navigation.rendererNavigationAction(target, trustedOrigin, "new-window"), "deny");
    }
    assert.equal(
        navigation.rendererNavigationAction("https://example.test/help", trustedOrigin, "new-window"),
        "open-external"
    );
});

function bodyReader(chunks) {
    let index = 0;
    let cancelled = false;
    return {
        body: {
            getReader: () => ({
                read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
                cancel: async () => {
                    cancelled = true;
                }
            })
        },
        wasCancelled: () => cancelled
    };
}

test("response streaming enforces the cap with missing and dishonest Content-Length", async () => {
    const within = bodyReader([new Uint8Array([1, 2]), new Uint8Array([3])]);
    assert.deepEqual(await policy.readBoundedResponseBytes(within.body, null, 4), new Uint8Array([1, 2, 3]));
    assert.equal(within.wasCancelled(), false);

    for (const declaredLength of [null, 1]) {
        const oversized = bodyReader([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
        await assert.rejects(
            policy.readBoundedResponseBytes(oversized.body, declaredLength, 4),
            /exceeded the size limit/
        );
        assert.equal(oversized.wasCancelled(), true);
    }
    const neverRead = bodyReader([new Uint8Array([1])]);
    await assert.rejects(policy.readBoundedResponseBytes(neverRead.body, 5, 4), /exceeded the size limit/);
    assert.equal(neverRead.wasCancelled(), false);
});

test("response streaming rejects no-progress and excessively fragmented streams", async () => {
    const stalled = bodyReader([new Uint8Array(0)]);
    await assert.rejects(
        policy.readBoundedResponseBytes(stalled.body, null, 1),
        /contained an invalid chunk/
    );
    assert.equal(stalled.wasCancelled(), true);

    const fragmented = bodyReader(Array.from({ length: 4_097 }, () => new Uint8Array([1])));
    await assert.rejects(
        policy.readBoundedResponseBytes(fragmented.body, null, 8 * 1_024),
        /contained an invalid chunk/
    );
    assert.equal(fragmented.wasCancelled(), true);
});

test("native confirmations cover destructive, public-exposure, and unknown config actions", () => {
    const zrok = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/network/zrok/start"
    });
    assert.ok(zrok);
    assert.match(zrok.detail, /JSON API and Socket\.IO endpoint public/);
    assert.match(zrok.detail, /admin dashboard and OAuth callback stay local/);
    const lan = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/network/lan/activate"
    });
    assert.ok(lan);
    assert.match(lan.detail, /reachable by every device on your local network/);
    assert.equal(lan.confirmLabel, "Enable LAN mode");
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/private-api/reinject"
        })
    );
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "DELETE",
            path: "/api/v1/admin/notifications/fcm/service-account"
        })
    );
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/devices/remove"
        })
    );

    for (const key of [
        "password",
        "socket_port",
        "socketPort",
        "proxy_service",
        "server_address",
        "tunnel_provider",
        "zrok_reserved_name",
        "cloudflare_ddns_enabled",
        "tls_enabled",
        "acme_email",
        "encrypt_coms",
        "use_custom_certificate",
        "enable_private_api",
        "rcs_enabled",
        "message_backup_enabled",
        "message_backup_destination_type",
        "message_backup_smb_password",
        "future_unknown_setting"
    ]) {
        assert.ok(
            policy.nativeConfirmationFor({
                kind: "admin-route",
                method: "POST",
                path: "/api/v1/admin/config",
                data: { [key]: true }
            }),
            key
        );
    }
    for (const key of ["start_minimized", "hide_dock_icon", "open_findmy_on_startup"]) {
        assert.equal(
            policy.nativeConfirmationFor({
                kind: "admin-route",
                method: "POST",
                path: "/api/v1/admin/config",
                data: { [key]: true }
            }),
            null,
            key
        );
    }
    for (const [key, value] of [
        ["setup_state", "complete"],
        ["setup_state", "required"],
        ["setupState", "complete"],
        ["setupState", "required"]
    ]) {
        assert.equal(
            policy.nativeConfirmationFor({
                kind: "admin-route",
                method: "POST",
                path: "/api/v1/admin/config",
                data: { [key]: value }
            }),
            null,
            `${key}=${value}`
        );
    }
    for (const data of [
        { setup_state: "complete", password: "replacement" },
        { setupState: "required", future_unknown_setting: true }
    ]) {
        assert.ok(
            policy.nativeConfirmationFor({
                kind: "admin-route",
                method: "POST",
                path: "/api/v1/admin/config",
                data
            })
        );
    }
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/config",
            data: null
        })
    );
    assert.ok(policy.nativeConfirmationFor({ kind: "admin-route", method: "POST", path: "/api/v1/rcs/unpair" }));
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/network/cloudflare-ddns/sync"
        })
    );
    assert.ok(
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "PUT",
            path: "/api/v1/admin/notifications/webpush/subject"
        })
    );
    assert.equal(
        policy.nativeConfirmationFor({ kind: "admin-route", method: "GET", path: "/api/v1/rcs/status" }),
        null
    );
});

test("Find My key import uses a static path-free native warning", () => {
    const privateCanary = "/Users/private/PRIVATE_FINDMY_PICKED_FOLDER";
    const confirmation = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/findmy/keys/import",
        data: { sourceDir: privateCanary }
    });

    assert.ok(confirmation);
    assert.match(confirmation.detail, /selected extractor folder/i);
    assert.match(confirmation.detail, /valid matching keys.*replaced independently/i);
    assert.match(confirmation.detail, /missing or invalid.*skipped/i);
    assert.doesNotMatch(JSON.stringify(confirmation), /PRIVATE_FINDMY_PICKED_FOLDER|Users\/private/);
});

test("Let's Encrypt issuance uses a static domain-free native warning", () => {
    const privateCanary = "PRIVATE_TLS_DOMAIN.example.test";
    const confirmation = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/tls/letsencrypt/issue",
        data: { email: "private@example.test", domain: privateCanary, staging: false }
    });

    assert.deepEqual(confirmation, {
        title: "Issue Let's Encrypt certificate?",
        message: "Request and install a certificate now?",
        detail:
            "This saves the entered TLS settings, uses the configured Cloudflare DNS credentials to complete a " +
            "DNS-01 challenge, and may replace the certificate served by HTTPS.",
        confirmLabel: "Issue certificate"
    });
    assert.doesNotMatch(JSON.stringify(confirmation), /PRIVATE_TLS_DOMAIN|private@example/);
});

test("keep-awake reconciliation uses a static outcome-limited native warning", () => {
    const confirmation = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/system/keep-awake/reconcile",
        data: { privateCanary: "PRIVATE_KEEP_AWAKE_CONFIRMATION_CANARY" }
    });

    assert.deepEqual(confirmation, {
        title: "Apply keep-awake preference?",
        message: "Reconcile Gator's keep-awake process now?",
        detail:
            "Gator will start or stop its supervised keep-awake process as needed to match the saved preference. " +
            "Success confirms only the process state Gator observed; it does not guarantee macOS will stay awake, " +
            "and closing the lid may still allow sleep.",
        confirmLabel: "Apply preference"
    });
    assert.doesNotMatch(JSON.stringify(confirmation), /PRIVATE_KEEP_AWAKE_CONFIRMATION_CANARY/);
});

test("Auto Start reconciliation uses a static next-login outcome warning", () => {
    const confirmation = policy.nativeConfirmationFor({
        kind: "admin-route",
        method: "POST",
        path: "/api/v1/admin/system/auto-start/reconcile",
        data: { privateCanary: "PRIVATE_AUTO_START_CONFIRMATION_CANARY" }
    });

    assert.deepEqual(confirmation, {
        title: "Apply Auto Start preference?",
        message: "Reconcile Gator's next-login startup file now?",
        detail:
            "Gator will create or remove its per-user LaunchAgent file as needed to match the saved Auto Start " +
            "preference. A returned status describes only the latest attempt; even a confirmed file result does not " +
            "start or stop Gator now, prove that launchd accepted the file, or guarantee a future launch.",
        confirmLabel: "Apply preference"
    });
    assert.doesNotMatch(JSON.stringify(confirmation), /PRIVATE_AUTO_START_CONFIRMATION_CANARY/);
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

test("privileged request deadline settles timeout, authority abort, and fast-success cleanup", async () => {
    assert.equal(policy.PRIVILEGED_REQUEST_DEADLINE_MS, 15 * 60 * 1_000);
    const controlledTimers = () => {
        let timer = null;
        let clearCalls = 0;
        return {
            timers: {
                set(callback, timeoutMs) {
                    timer = { callback, timeoutMs, active: true };
                    return timer;
                },
                clear(handle) {
                    assert.equal(handle, timer);
                    clearCalls += 1;
                    timer.active = false;
                }
            },
            timeoutMs: () => timer?.timeoutMs,
            clearCalls: () => clearCalls,
            fire() {
                if (!timer?.active) return false;
                timer.active = false;
                timer.callback();
                return true;
            }
        };
    };

    const timeoutAuthority = new AbortController();
    const timeoutPhysical = deferred();
    const timeoutTimers = controlledTimers();
    let timeoutSignal;
    const timedOut = policy.runPrivilegedRequestWithDeadline(
        timeoutAuthority.signal,
        signal => {
            timeoutSignal = signal;
            return timeoutPhysical.promise;
        },
        timeoutTimers.timers
    );
    await Promise.resolve();
    assert.equal(timeoutTimers.timeoutMs(), policy.PRIVILEGED_REQUEST_DEADLINE_MS);
    assert.equal(timeoutTimers.fire(), true);
    await assert.rejects(
        timedOut,
        error => error instanceof Error && error.message === policy.PRIVILEGED_REQUEST_TIMEOUT_MESSAGE
    );
    assert.equal(timeoutSignal.aborted, true, "the physical transport receives deadline cancellation");
    assert.equal(timeoutTimers.clearCalls(), 1);
    timeoutPhysical.reject(new Error("PRIVATE_LATE_PHYSICAL_FAILURE"));
    await new Promise(resolve => setImmediate(resolve));

    const privateAuthorityReason = "PRIVATE_AUTHORITY_ABORT_REASON";
    const abortedAuthority = new AbortController();
    const abortPhysical = deferred();
    const abortTimers = controlledTimers();
    let abortSignal;
    const aborted = policy.runPrivilegedRequestWithDeadline(
        abortedAuthority.signal,
        signal => {
            abortSignal = signal;
            return abortPhysical.promise;
        },
        abortTimers.timers
    );
    await Promise.resolve();
    abortedAuthority.abort(new Error(privateAuthorityReason));
    await assert.rejects(
        aborted,
        error =>
            error instanceof Error &&
            error.message === "backend authority changed" &&
            !error.message.includes(privateAuthorityReason)
    );
    assert.equal(abortSignal.aborted, true, "backend revocation reaches the physical transport");
    assert.equal(abortTimers.clearCalls(), 1);
    abortPhysical.resolve("late ignored authority result");

    const successAuthority = new AbortController();
    const successTimers = controlledTimers();
    let successSignal;
    assert.equal(
        await policy.runPrivilegedRequestWithDeadline(
            successAuthority.signal,
            async signal => {
                successSignal = signal;
                return "completed";
            },
            successTimers.timers
        ),
        "completed"
    );
    assert.equal(successTimers.clearCalls(), 1);
    assert.equal(successTimers.fire(), false, "successful settlement clears the deadline");
    assert.equal(successSignal.aborted, false);
});

test("Keep Awake and Auto Start use independent physical-task leases", async () => {
    const keepAwakeLease = policy.createGenerationScopedSingleFlight();
    const autoStartLease = policy.createGenerationScopedSingleFlight();
    const pending = deferred();
    const starts = [];
    const keepAwake = keepAwakeLease.run(1, async () => {
        starts.push("keep-awake");
        return await pending.promise;
    });
    const autoStart = autoStartLease.run(1, async () => {
        starts.push("auto-start");
        return await pending.promise;
    });

    assert.notEqual(keepAwake, autoStart, "different reconcile routes cannot share one physical task");
    await Promise.resolve();
    assert.deepEqual(starts, ["keep-awake", "auto-start"]);
    pending.resolve("completed");
    assert.equal(await keepAwake, "completed");
    assert.equal(await autoStart, "completed");
});

test("reload-surviving task lease admits one same-generation physical attempt and releases on success", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    const pending = deferred();
    let starts = 0;
    const first = lease.run(1, async () => {
        starts += 1;
        return await pending.promise;
    });
    const joined = lease.run(1, async () => {
        starts += 1;
        return "duplicate";
    });

    assert.equal(first, joined, "same-generation callers share the exact pending promise");
    assert.equal(starts, 0, "the lease is acquired before the physical task starts");
    await Promise.resolve();
    assert.equal(starts, 1);
    const joinedAfterStart = lease.run(1, async () => {
        starts += 1;
        return "late duplicate";
    });
    assert.equal(joinedAfterStart, first, "a reload-time caller joins the already-running physical task");

    pending.resolve("completed");
    assert.equal(await first, "completed");
    assert.equal(await joined, "completed");
    assert.equal(await joinedAfterStart, "completed");

    const retry = lease.run(1, async () => {
        starts += 1;
        return "retried";
    });
    assert.notEqual(retry, first, "settlement releases only the completed lease");
    assert.equal(await retry, "retried");
    assert.equal(starts, 2);
});

test("reload-surviving task lease releases rejected attempts for a deliberate retry", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    const pending = deferred();
    const privateCanary = "PRIVATE_KEEP_AWAKE_TASK_FAILURE";
    let starts = 0;
    const first = lease.run(3, async () => {
        starts += 1;
        return await pending.promise;
    });
    const joined = lease.run(3, async () => {
        starts += 1;
        return "duplicate";
    });

    await Promise.resolve();
    pending.reject(new Error(privateCanary));
    await assert.rejects(first, error => error instanceof Error && error.message === privateCanary);
    await assert.rejects(joined, error => error instanceof Error && error.message === privateCanary);

    assert.equal(
        await lease.run(3, async () => {
            starts += 1;
            return "fresh";
        }),
        "fresh"
    );
    assert.equal(starts, 2);
});

test("reload-surviving task lease fences backend generations and stale settlement", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    const oldPending = deferred();
    const newPending = deferred();
    const starts = [];
    const oldTask = lease.run(7, async () => {
        starts.push(7);
        return await oldPending.promise;
    });
    await Promise.resolve();
    const newTask = lease.run(8, async () => {
        starts.push(8);
        return await newPending.promise;
    });
    await Promise.resolve();

    assert.deepEqual(starts, [7, 8], "a replacement backend does not adopt the old physical task");
    await assert.rejects(async () => await lease.run(7, async () => "stale"), /stale task generation/);

    oldPending.resolve("old completed");
    assert.equal(await oldTask, "old completed");
    const joinedNewTask = lease.run(8, async () => "duplicate newer task");
    assert.equal(joinedNewTask, newTask, "old settlement cannot clear the newer generation's lease");

    newPending.resolve("new completed");
    assert.equal(await newTask, "new completed");
    assert.equal(await joinedNewTask, "new completed");
    assert.throws(() => lease.run(0, async () => "invalid"), /invalid task generation/);
});

test("reload-surviving task lease suppresses an older generation superseded before start", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    const starts = [];
    const superseded = lease.run(9, async () => {
        starts.push(9);
        return "superseded";
    });
    const current = lease.run(10, async () => {
        starts.push(10);
        return "current";
    });

    await assert.rejects(superseded, /superseded task generation/);
    assert.equal(await current, "current");
    assert.deepEqual(starts, [10]);
});

test("authority-bound leased task loses owner during confirmation before any physical effect", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    let ownerTrusted = true;
    let confirmations = 0;
    let effects = 0;
    const assertOwner = () => {
        if (!ownerTrusted) throw new Error("renderer owner changed");
    };
    const first = lease.run(12, () =>
        policy.runAuthorityBoundTask({
            assertAuthority: () => undefined,
            confirm: async () => {
                confirmations += 1;
                assertOwner();
                await Promise.resolve();
                ownerTrusted = false;
                assertOwner();
            },
            assertOwner,
            perform: async () => {
                effects += 1;
                return "applied";
            }
        })
    );
    const joined = lease.run(12, async () => "duplicate");

    await assert.rejects(first, /renderer owner changed/);
    await assert.rejects(joined, /renderer owner changed/);
    assert.equal(confirmations, 1);
    assert.equal(effects, 0, "lost confirmation ownership cannot reach the proxy effect");
});

test("authority-bound leased task rejects every waiter after owner loss following one physical effect", async () => {
    const lease = policy.createGenerationScopedSingleFlight();
    let ownerTrusted = true;
    let effects = 0;
    const assertOwner = () => {
        if (!ownerTrusted) throw new Error("renderer owner changed");
    };
    const run = () =>
        policy.runAuthorityBoundTask({
            assertAuthority: () => undefined,
            confirm: async () => undefined,
            assertOwner,
            perform: async () => {
                effects += 1;
                ownerTrusted = false;
                return "possibly applied";
            }
        });
    const first = lease.run(13, run);
    const joined = lease.run(13, async () => "duplicate");

    await assert.rejects(first, /renderer owner changed/);
    await assert.rejects(joined, /renderer owner changed/);
    assert.equal(effects, 1, "response loss cannot duplicate the admitted physical effect");

    ownerTrusted = true;
    assert.equal(
        await lease.run(13, () =>
            policy.runAuthorityBoundTask({
                assertAuthority: () => undefined,
                confirm: async () => undefined,
                assertOwner,
                perform: async () => {
                    effects += 1;
                    return "fresh retry";
                }
            })
        ),
        "fresh retry"
    );
    assert.equal(effects, 2, "a settled ambiguous attempt permits one deliberate fresh retry");
});

test("authority-bound task fences generation changes before and after its physical effect", async () => {
    for (const changePhase of ["confirmation", "effect"]) {
        let generation = 21;
        let effects = 0;
        const assertAuthority = () => {
            if (generation !== 21) throw new Error("backend authority changed");
        };
        await assert.rejects(
            policy.runAuthorityBoundTask({
                assertAuthority,
                confirm: async () => {
                    if (changePhase === "confirmation") generation += 1;
                },
                assertOwner: () => undefined,
                perform: async () => {
                    effects += 1;
                    if (changePhase === "effect") generation += 1;
                    return "result";
                }
            }),
            /backend authority changed/,
            changePhase
        );
        assert.equal(effects, changePhase === "confirmation" ? 0 : 1, changePhase);
    }
});

test("authority-bound task fences rejected settlements before propagating private failure detail", async () => {
    const privateCanary = "PRIVATE_REJECTED_KEEP_AWAKE_TASK_CANARY";
    for (const changePhase of ["confirmation", "effect"]) {
        for (const changedFence of ["authority", "owner"]) {
            let authorityCurrent = true;
            let ownerCurrent = true;
            let effects = 0;
            const changeFence = () => {
                if (changedFence === "authority") authorityCurrent = false;
                else ownerCurrent = false;
            };
            await assert.rejects(
                policy.runAuthorityBoundTask({
                    assertAuthority: () => {
                        if (!authorityCurrent) throw new Error("backend authority changed");
                    },
                    confirm: async () => {
                        if (changePhase !== "confirmation") return;
                        changeFence();
                        throw new Error(privateCanary);
                    },
                    assertOwner: () => {
                        if (!ownerCurrent) throw new Error("renderer owner changed");
                    },
                    perform: async () => {
                        effects += 1;
                        changeFence();
                        throw new Error(privateCanary);
                    }
                }),
                error =>
                    error instanceof Error &&
                    error.message ===
                        (changedFence === "authority" ? "backend authority changed" : "renderer owner changed") &&
                    !error.message.includes(privateCanary),
                `${changePhase}/${changedFence}`
            );
            assert.equal(effects, changePhase === "confirmation" ? 0 : 1, `${changePhase}/${changedFence}`);
        }
    }
});

test("retired Private API enable attempts stay behind the generic fail-safe confirmation", () => {
    const expected = {
        title: "Confirm local administrator action",
        message: "Allow this administrator action?",
        detail: "Gator is about to change sensitive server settings. Continue only if you initiated this action.",
        confirmLabel: "Continue"
    };

    const retiredKeys = ["enable_private_api", "enablePrivateApi", "enable_ft_private_api", "enableFtPrivateApi"];
    for (const key of retiredKeys) {
        const confirmation = policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/config",
            data: { [key]: true }
        });
        assert.deepEqual(confirmation, expected, key);
        assert.doesNotMatch(JSON.stringify(confirmation), /inject|SIP|AMFI|library-validation/i, key);
    }

    const adminOperationsSource = readFileSync(
        new URL("../../bbd/src/api/operations/adminOperations.ts", import.meta.url),
        "utf8"
    );
    assert.deepEqual(
        stringArrayInitializer(adminOperationsSource, "adminOperations.ts", "RETIRED_PRIVATE_API_CONFIG_KEYS"),
        ["enablePrivateApi", "enable_private_api", "enableFtPrivateApi", "enable_ft_private_api"]
    );
    const rejection = adminOperationsSource.indexOf("if (requestsRetiredPrivateApiEnablement(input))");
    const persistence = adminOperationsSource.indexOf("await deps.configService.update", rejection);
    assert.ok(rejection >= 0 && persistence > rejection, "retired enablement must fail before config persistence");
    assert.match(
        adminOperationsSource.slice(rejection, persistence),
        /throw Object\.assign\(new Error\(CONFIG_PATCH_VALIDATION_MESSAGE\)/
    );

    for (const data of [
        { enable_private_api: false },
        { enable_ft_private_api: "true" },
        { password: true },
        { future_unknown_setting: true },
        null
    ]) {
        const confirmation = policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/config",
            data
        });
        assert.ok(confirmation);
        assert.equal(confirmation.confirmLabel, "Continue");
    }
});

test("the config route preserves its reviewed native-confirmation policy", () => {
    const route = data =>
        policy.nativeConfirmationFor({
            kind: "admin-route",
            method: "POST",
            path: "/api/v1/admin/config",
            data
        });

    for (const data of [{ setup_state: "complete" }, { setupState: "required" }, { start_minimized: true }]) {
        assert.equal(route(data), null);
    }
    for (const data of [{ password: "replacement" }, { future_unknown_setting: true }, null, []]) {
        assert.ok(route(data));
    }
    for (const data of [{ enable_private_api: true }, { enableFtPrivateApi: true }]) {
        assert.equal(route(data)?.title, "Confirm local administrator action");
    }
});

test("RCS unpair uses a feature-specific native data-removal warning", () => {
    assert.deepEqual(
        policy.nativeConfirmationFor({ kind: "admin-route", method: "POST", path: "/api/v1/rcs/unpair" }),
        {
            title: "Unpair RCS?",
            message: "Remove this Mac's RCS pairing and cached RCS data?",
            detail:
                "This removes the saved Google Messages session, cached RCS conversations and messages, attachment keys, " +
                "reactions, sync history, and decrypted RCS media from this Mac. Other Gator settings and non-RCS data " +
                "remain. Pairing must be completed again before RCS can be used.",
            confirmLabel: "Unpair and clear RCS data"
        }
    );
    assert.equal(
        policy.nativeConfirmationFor({ kind: "admin-route", method: "GET", path: "/api/v1/rcs/status" }),
        null
    );
});

test("configuration reset states its exact boundary instead of claiming to erase all local data", () => {
    assert.deepEqual(policy.nativeConfirmationFor({ kind: "shell", channel: "reset-app" }), {
        title: "Reset Gator configuration?",
        message: "Delete saved configuration and return to first-run setup?",
        detail:
            "This deletes the configuration database and its SQLite journals, removing the server password, saved " +
            "settings, registered notification devices, scheduled messages, webhooks, saved client themes/settings, " +
            "and message-backup run history. It also deletes the message cursor. Other local data remains, including " +
            "logs, error reports, cached RCS conversations and decrypted media, generated certificates, imported Find My " +
            "keys, exported message-backup files, and Gator's Keychain data key. This cannot be undone.",
        confirmLabel: "Reset configuration and restart"
    });
    assert.deepEqual(policy.nativeConfirmationFor({ kind: "shell", channel: "hot-restart" }), {
        title: "Confirm local administrator action",
        message: "Allow this administrator action?",
        detail: "Gator is about to hot-restart. Continue only if you initiated this action.",
        confirmLabel: "Continue"
    });
});

test("the local-data erase warning says what happens to the shared helper files", () => {
    assert.deepEqual(policy.nativeConfirmationFor({ kind: "shell", channel: "erase-all-local-data" }), {
        title: "Erase all local Gator data?",
        message: "Permanently erase Gator's owned local data and quit?",
        detail:
            "This deletes Gator application state, configuration, RCS state and decrypted media, imported Find My " +
            "keys, generated certificates, caches, error reports, logs, browser session/crash/preferences data, " +
            "owned upload staging, the built-in Auto Start file, and Gator's exact com.gator.server Keychain items. " +
            "It does not delete Apple Messages/Find My data, BlueBubbles data or its legacy Keychain items, custom " +
            "certificate files, import sources, or message exports/backups that are outside Gator-owned roots, Zrok " +
            "enrollment, the Gator app, macOS privacy-permission grants, unproven or receipt-mismatched shared " +
            "Private API helper files, " +
            "legacy OS temporary remnants, or operator-installed watchdog/RCS-refresh jobs. An operator watchdog may " +
            "relaunch Gator and create fresh state. Gator's own helper sockets are removed when its server stops, before " +
            "the erase begins. A handshake.json left by an older Gator version is not removed. The retired runtime " +
            "launches no Messages or FaceTime process. After Gator quits, a separate eraser waits for its captured " +
            "processes to exit before finishing. This cannot be undone.",
        confirmLabel: "Erase local Gator data and quit"
    });
});

test("daemon log messages use the one closed cross-process shape", () => {
    assert.deepEqual(policy.parseDaemonLogMessage({ type: "new-log", entry: { message: "ready", type: "info" } }), {
        type: "new-log",
        entry: { message: "ready", type: "info" }
    });
    assert.equal(policy.parseDaemonLogMessage({ type: "new-log", data: { message: "old", type: "info" } }), null);
    assert.equal(policy.parseDaemonLogMessage({ type: "new-log", entry: { message: "x", type: "INFO!" } }), null);

    const daemonSource = readFileSync(new URL("../../bbd/src/bootstrap/daemon.ts", import.meta.url), "utf8");
    assert.match(daemonSource, /type:\s*["']new-log["'];\s*entry:/s);
    assert.match(daemonSource, /postMessage\?\.\(\{\s*type:\s*["']new-log["],\s*entry/s);
});

function stringArrayInitializer(source, fileName, variableName) {
    const root = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let result = null;
    const visit = node => {
        if (ts.isVariableDeclaration(node) && node.name.getText(root) === variableName && node.initializer) {
            let initializer = node.initializer;
            if (ts.isAsExpression(initializer)) initializer = initializer.expression;
            if (ts.isArrayLiteralExpression(initializer)) {
                result = initializer.elements.map(element => {
                    assert.ok(ts.isStringLiteral(element), `${variableName} must contain only literals`);
                    return element.text;
                });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(root);
    assert.ok(result, `missing literal array ${variableName}`);
    return result;
}

function variableInitializerText(source, fileName, variableName) {
    const root = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const initializers = [];
    const visit = node => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === variableName &&
            node.initializer
        ) {
            initializers.push(node.initializer.getText(root));
        }
        ts.forEachChild(node, visit);
    };
    visit(root);
    assert.equal(initializers.length, 1, `${variableName} must have one initializer`);
    return initializers[0];
}

function ipcHandlerSource(source, fileName, channelExpression) {
    const root = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const handlers = [];
    const visit = node => {
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(root) === "ipcMain.handle" &&
            node.arguments[0]?.getText(root) === channelExpression &&
            node.arguments[1]
        ) {
            handlers.push(node.arguments[1].getText(root));
        }
        ts.forEachChild(node, visit);
    };
    visit(root);
    assert.equal(handlers.length, 1, `${channelExpression} must have one IPC handler`);
    return handlers[0];
}

test("AST/source guards keep preload closed and server/UI inventories synchronized", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const preloadSource = readFileSync(new URL("../src/preload.ts", import.meta.url), "utf8");
    const uiSource = readFileSync(new URL("../../ui/src/lib/apiClient.ts", import.meta.url), "utf8");

    assert.equal((mainSource.match(/\.onBeforeSendHeaders\s*\(/g) ?? []).length, 1);
    assert.match(
        mainSource,
        /let requestHeaders = stripRendererSessionHeader[\s\S]*try \{[\s\S]*frame\.parent[\s\S]*\} catch \{[\s\S]*callback\(\{ requestHeaders \}\)/
    );
    assert.doesNotMatch(mainSource, /additionalArguments/);
    assert.doesNotMatch(mainSource, /BBD_LOCAL_AUTH|BBD_UI_SESSION/);
    assert.match(mainSource, /new MessageChannelMain\(\)/);
    assert.match(mainSource, /runDaemonPrivateBootstrapHandshake\(/);
    assert.match(
        mainSource,
        /function forkBackend[\s\S]*localAuthToken = randomBytes[\s\S]*uiSessionToken = randomBytes/
    );
    assert.match(mainSource, /child\.on\("exit", code => \{[\s\S]*if \(!invalidateBackendAuthority\(child\)\) return;/);
    assert.match(
        mainSource,
        /function forwardDaemonLog[\s\S]*isSafeRendererUrl\(win\.webContents\.mainFrame\.url, backendOrigin\)/
    );
    assert.match(mainSource, /app\.on\("activate"[\s\S]*createWindow\(backendPort\)/);
    const traySource = mainSource.slice(mainSource.indexOf("function createTray"), mainSource.indexOf("const stopBackend"));
    assert.match(traySource, /label: "Open Gator"/);
    assert.doesNotMatch(traySource, /Open in Browser|shell\.openExternal\(backendOrigin\)/);
    assert.match(
        variableInitializerText(mainSource, "main.ts", "sysPref"),
        /^\(pane: string\): Promise<void> =>\s*shell\.openExternal\(`x-apple\.systempreferences:com\.apple\.preference\.security\?\$\{pane\}`\)$/
    );
    const shellHandlersSource = variableInitializerText(mainSource, "main.ts", "handlers");
    assert.match(shellHandlersSource, /"open-contacts-preferences": \(\) => sysPref\("Privacy_Contacts"\)/);
    assert.match(shellHandlersSource, /"open-automation-preferences": \(\) => sysPref\("Privacy_Automation"\)/);
    assert.match(
        shellHandlersSource,
        /"open-notification-preferences": \(\) =>\s*shell\.openExternal\("x-apple\.systempreferences:com\.apple\.preference\.notifications"\)/
    );
    const shellHandlerSource = ipcHandlerSource(mainSource, "main.ts", "RENDERER_BRIDGE_CHANNELS.shell");
    assert.match(
        shellHandlerSource,
        /assertTrustedRenderer\(event\);[\s\S]*if \(request\.channel === "open-external"\) \{[\s\S]*\} else if \(request\.data !== undefined\) \{\s*throw new Error\("shell payload denied"\);\s*\}[\s\S]*await confirmPrivilegedCall\(event, call, privacyEraseAuthority\);\s*assertTrustedRenderer\(event\);/
    );
    const confirmationStart = mainSource.indexOf("async function confirmPrivilegedCall");
    const proxyStart = mainSource.indexOf("async function proxyPrivilegedRequest");
    assert.ok(confirmationStart >= 0 && proxyStart > confirmationStart);
    const confirmationSource = mainSource.slice(confirmationStart, proxyStart);
    assert.match(confirmationSource, /const confirmation = nativeConfirmationFor\(call\)/);
    assert.match(
        confirmationSource,
        /const result = await dialog\.showMessageBox[\s\S]*buttons: \["Cancel", confirmation\.confirmLabel\][\s\S]*defaultId: 0[\s\S]*cancelId: 0[\s\S]*assertTrustedRenderer\(event\)[\s\S]*if \(result\.response !== 1\) throw new Error\("administrator action cancelled"\)/
    );
    const adminHandlerSource = ipcHandlerSource(mainSource, "main.ts", "RENDERER_BRIDGE_CHANNELS.adminRoute");
    assert.match(
        adminHandlerSource,
        /const authority = captureBackendAuthority\(\);[\s\S]*return await runAuthorityBoundTask\(\{[\s\S]*assertAuthority: \(\) => assertBackendAuthority\(authority\),[\s\S]*confirm: \(\) => confirmPrivilegedCall\(event, call, authority\),[\s\S]*assertOwner: \(\) => assertTrustedRenderer\(event\),[\s\S]*perform: \(\) => proxyPrivilegedRequest\(method, pathValue, request\.data, authority\)/
    );
    assert.doesNotMatch(preloadSource, /process\.argv|bbd-local-auth|localAuth/);
    assert.doesNotMatch(uiSource, /x-bbd-local-auth|auth\.localAuth|bbShell\?*\.localAuth/);
    assert.doesNotMatch(preloadSource, /invoke\(`shell:\$\{/);

    assert.equal(
        variableInitializerText(uiSource, "apiClient.ts", "SHELL_CHANNEL_VALUES"),
        "ADMIN_SHELL_CHANNEL_VALUES"
    );
    assert.doesNotMatch(uiSource, /PRIVILEGED_ADMIN_COMMAND|adminCommand|\/api\/v1\/admin\/command/);
    assert.doesNotMatch(preloadSource, /bridge:admin-command|adminCommand|PrivilegedAdminCommand/);
    assert.doesNotMatch(mainSource, /bridge:admin-command|isPrivilegedAdminCommand|PrivilegedAdminCommand/);
    assert.deepEqual(stringArrayInitializer(uiSource, "apiClient.ts", "PRIVILEGED_ROUTE_PATTERNS"), expectedRoutes);

    const preloadRoot = ts.createSourceFile(
        "preload.ts",
        preloadSource,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
    );
    const invokeChannels = [];
    const visit = node => {
        if (
            ts.isCallExpression(node) &&
            node.expression.getText(preloadRoot) === "ipcRenderer.invoke" &&
            node.arguments[0]
        ) {
            invokeChannels.push(node.arguments[0].getText(preloadRoot));
        }
        ts.forEachChild(node, visit);
    };
    visit(preloadRoot);
    assert.deepEqual(invokeChannels.sort(), ["RENDERER_BRIDGE_CHANNELS.adminRoute", "RENDERER_BRIDGE_CHANNELS.shell"]);
    assert.deepEqual(rendererBridgeChannels.RENDERER_BRIDGE_CHANNELS, {
        shell: "bridge:shell",
        adminRoute: "bridge:admin-route",
        newLog: "bridge:new-log"
    });
});

test("main keeps both reconcile routes separate inside one backend authority and sender trust boundary", () => {
    const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const forkStart = mainSource.indexOf("function forkBackend");
    const tokenStart = mainSource.indexOf("localAuthToken = randomBytes", forkStart);
    const generationStart = mainSource.indexOf("backendAuthorityGeneration += 1", forkStart);
    assert.ok(forkStart >= 0 && generationStart > forkStart && generationStart < tokenStart);
    assert.match(
        mainSource,
        /const keepAwakeReconcileTaskLease = createGenerationScopedSingleFlight<BridgeHttpResponse>\(\);[\s\S]*const autoStartReconcileTaskLease = createGenerationScopedSingleFlight<BridgeHttpResponse>\(\);/
    );
    assert.match(
        mainSource,
        /function invalidateBackendAuthority\(owner: UtilityProcess\)[\s\S]*if \(backend !== owner\) return false;[\s\S]*backend = null;[\s\S]*backendAuthorityGeneration \+= 1;[\s\S]*backendOrigin = null;[\s\S]*backendPort = null;[\s\S]*localAuthToken = "";[\s\S]*uiSessionToken = "";/
    );
    assert.match(
        mainSource,
        /child\.on\("exit", code => \{[\s\S]*if \(!invalidateBackendAuthority\(child\)\) return;[\s\S]*onUnexpectedExit\(code\);/
    );
    assert.match(
        mainSource,
        /function captureBackendAuthority[\s\S]*generation: backendAuthorityGeneration,[\s\S]*child: backend,[\s\S]*origin: backendOrigin,[\s\S]*localAuthToken,[\s\S]*uiSessionToken/
    );
    assert.match(
        mainSource,
        /function assertBackendAuthority[\s\S]*backendAuthorityGeneration !== expected\.generation[\s\S]*backend !== expected\.child[\s\S]*backendOrigin !== expected\.origin[\s\S]*localAuthToken !== expected\.localAuthToken[\s\S]*uiSessionToken !== expected\.uiSessionToken/
    );
    const confirmationStart = mainSource.indexOf("async function confirmPrivilegedCall");
    const proxyStart = mainSource.indexOf("async function proxyPrivilegedRequest", confirmationStart);
    assert.ok(confirmationStart >= 0 && proxyStart > confirmationStart);
    const confirmation = mainSource.slice(confirmationStart, proxyStart);
    assert.match(
        confirmation,
        /expectedBackendAuthority[\s\S]*assertCurrentBackendAuthority\(\);[\s\S]*assertTrustedRenderer\(event\);[\s\S]*assertCurrentBackendAuthority\(\);[\s\S]*dialog\.showMessageBox[\s\S]*assertCurrentBackendAuthority\(\);[\s\S]*assertTrustedRenderer\(event\);/
    );
    const proxy = mainSource.slice(proxyStart, mainSource.indexOf("registerRendererBridgeHandlers", proxyStart));
    assert.match(proxy, /expectedBackendAuthority: BackendAuthoritySnapshot/);
    assert.match(proxy, /assertBackendAuthority\(expectedBackendAuthority\)/);
    assert.match(proxy, /const origin = expectedBackendAuthority\.origin/);
    assert.match(proxy, /const requestLocalAuthToken = expectedBackendAuthority\.localAuthToken/);
    assert.match(
        proxy,
        /runPrivilegedRequestWithDeadline\([\s\S]*expectedBackendAuthority\.requestAbortController\.signal,[\s\S]*async requestSignal =>[\s\S]*signal: requestSignal/
    );
    assert.doesNotMatch(proxy, /\?\?\s*(?:backendOrigin|localAuthToken)/);

    const handler = ipcHandlerSource(mainSource, "main.ts", "RENDERER_BRIDGE_CHANNELS.adminRoute");
    assert.match(handler, /method === "POST" && pathValue === "\/api\/v1\/admin\/system\/keep-awake\/reconcile"/);
    assert.match(handler, /method === "POST" && pathValue === "\/api\/v1\/admin\/system\/auto-start\/reconcile"/);
    assert.match(
        handler,
        /const reconcileTaskLease = isKeepAwakeReconcile[\s\S]*\? keepAwakeReconcileTaskLease[\s\S]*: isAutoStartReconcile[\s\S]*\? autoStartReconcileTaskLease[\s\S]*: null;/
    );
    assert.match(handler, /reconcileTaskLease && !isExactEmptyBridgeRecord\(request\.data\)/);
    const exactPayloadCheck = handler.indexOf("reconcileTaskLease && !isExactEmptyBridgeRecord(request.data)");
    const reconcilerAdmission = handler.indexOf("if (reconcileTaskLease) {");
    assert.ok(
        exactPayloadCheck >= 0 && reconcilerAdmission > exactPayloadCheck,
        "malformed no-input calls must fail before confirmation or task admission"
    );
    assert.match(
        handler,
        /const authority = captureBackendAuthority\(\);[\s\S]*try \{[\s\S]*return await reconcileTaskLease\.run\([\s\S]*authority\.generation,[\s\S]*runAuthorityBoundTask\(\{[\s\S]*assertAuthority: \(\) => assertBackendAuthority\(authority\),[\s\S]*confirm: \(\) => confirmPrivilegedCall\(event, call, authority\),[\s\S]*assertOwner: \(\) => assertTrustedRenderer\(event\),[\s\S]*perform: \(\) => proxyPrivilegedRequest\(method, pathValue, request\.data, authority\)[\s\S]*\}\)[\s\S]*\);[\s\S]*\} finally \{[\s\S]*assertBackendAuthority\(authority\);[\s\S]*assertTrustedRenderer\(event\);/
    );
    assert.doesNotMatch(
        handler,
        /activeKeepAwakeReconcileTask|configuredEnabled|KeepAwakeRuntimeStatus|activeAutoStartReconcileTask|configuredMethod|AutoStartRuntimeStatus/
    );
});
