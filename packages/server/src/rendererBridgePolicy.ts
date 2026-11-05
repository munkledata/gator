/**
 * Pure policy for the Electron renderer boundary.
 *
 * Keep this file free of Electron imports so the security decisions can be exercised
 * directly by Node tests. The main process remains the enforcement point: TypeScript
 * unions make honest callers easy to review, while these runtime checks reject a
 * compromised renderer that sends arbitrary IPC values.
 */

import {
    ADMIN_SHELL_CHANNEL_VALUES,
    type AdminShellChannel
} from "@bluebubbles/admin-contract/shell";
import {
    parseRendererLogEntry,
    type RendererLogEntry
} from "./rendererLogPolicy";

export const UI_SESSION_HEADER = "x-bbd-ui-session";

export const SHELL_CHANNELS = ADMIN_SHELL_CHANNEL_VALUES;
export type ShellChannel = AdminShellChannel;

export type PrivilegedRouteMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface PrivilegedRouteRequest {
    method: PrivilegedRouteMethod;
    path: string;
    data?: unknown;
}

export type { BridgeHttpResponse } from "@bluebubbles/admin-contract/shell";

/** Accept only the zero-field plain record used by strict privileged no-input operations. */
export function isExactEmptyBridgeRecord(value: unknown): value is Record<string, never> {
    try {
        return Boolean(
            value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            Object.getPrototypeOf(value) === Object.prototype &&
            Reflect.ownKeys(value).length === 0
        );
    } catch {
        return false;
    }
}

export interface AuthorityBoundTaskOptions<T> {
    assertAuthority(): void;
    confirm(): Promise<void>;
    assertOwner(): void;
    perform(): Promise<T>;
}

/** Keep authorization, one physical effect, and its parsed result inside one mutable-authority fence. */
export async function runAuthorityBoundTask<T>(options: AuthorityBoundTaskOptions<T>): Promise<T> {
    const rethrowAfterFence = (error: unknown): never => {
        options.assertAuthority();
        options.assertOwner();
        throw error;
    };
    options.assertAuthority();
    try {
        await options.confirm();
    } catch (error) {
        rethrowAfterFence(error);
    }
    options.assertAuthority();
    options.assertOwner();
    let result: T;
    try {
        result = await options.perform();
    } catch (error) {
        return rethrowAfterFence(error);
    }
    options.assertAuthority();
    options.assertOwner();
    return result;
}

export const PRIVILEGED_REQUEST_DEADLINE_MS = 15 * 60 * 1_000;
export const PRIVILEGED_REQUEST_TIMEOUT_MESSAGE =
    "Local administrator request timed out; its outcome could not be confirmed.";

export interface PrivilegedRequestTimers {
    set(callback: () => void, timeoutMs: number): unknown;
    clear(handle: unknown): void;
}

const defaultPrivilegedRequestTimers: PrivilegedRequestTimers = {
    set(callback, timeoutMs) {
        const timer = setTimeout(callback, timeoutMs);
        timer.unref?.();
        return timer;
    },
    clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

function fixedPrivilegedRequestAbortError(authoritySignal: AbortSignal, deadlineSignal: AbortSignal): Error {
    if (authoritySignal.aborted) return new Error("backend authority changed");
    if (deadlineSignal.aborted) return new Error(PRIVILEGED_REQUEST_TIMEOUT_MESSAGE);
    return new Error("local administrator request was cancelled");
}

/**
 * Give one already-confirmed administrator request a hard wall-clock boundary. The explicit race
 * settles the renderer even if a transport ignores AbortSignal; the physical promise remains
 * observed because Promise.race retains both settlement handlers. A timeout cannot prove whether
 * a mutating daemon handler completed, so its fixed error deliberately reports an unknown outcome.
 */
export async function runPrivilegedRequestWithDeadline<T>(
    authoritySignal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
    timers: PrivilegedRequestTimers = defaultPrivilegedRequestTimers
): Promise<T> {
    const deadlineController = new AbortController();
    const deadlineSignal = deadlineController.signal;
    const requestSignal = AbortSignal.any([authoritySignal, deadlineSignal]);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(fixedPrivilegedRequestAbortError(authoritySignal, deadlineSignal));
        if (requestSignal.aborted) onAbort();
        else requestSignal.addEventListener("abort", onAbort, { once: true });
    });

    let timerHandle: unknown;
    let timerArmed = false;
    try {
        timerHandle = timers.set(
            () => deadlineController.abort(new Error(PRIVILEGED_REQUEST_TIMEOUT_MESSAGE)),
            PRIVILEGED_REQUEST_DEADLINE_MS
        );
        timerArmed = true;
    } catch {
        // Without a reliable deadline, do not admit the physical administrator request.
        deadlineController.abort(new Error(PRIVILEGED_REQUEST_TIMEOUT_MESSAGE));
    }

    const physical = Promise.resolve().then(async () => {
        if (requestSignal.aborted) throw fixedPrivilegedRequestAbortError(authoritySignal, deadlineSignal);
        try {
            return await operation(requestSignal);
        } catch (error) {
            if (requestSignal.aborted) throw fixedPrivilegedRequestAbortError(authoritySignal, deadlineSignal);
            throw error;
        }
    });

    try {
        return await Promise.race([physical, cancelled]);
    } finally {
        requestSignal.removeEventListener("abort", onAbort);
        if (timerArmed) {
            try {
                timers.clear(timerHandle);
            } catch {
                // Settlement is already authoritative; late cancellation has no caller to affect.
            }
        }
    }
}

export interface GenerationScopedSingleFlight<T> {
    run(generation: number, start: () => Promise<T>): Promise<T>;
}

/**
 * Retain one pending task for the current backend authority. Acquisition is synchronous, while the
 * task starts in a microtask, so same-stack callers cannot open duplicate prompts. A newer authority
 * may start independently; an older settlement can never release that newer lease.
 */
export function createGenerationScopedSingleFlight<T>(): GenerationScopedSingleFlight<T> {
    let latestGeneration = 0;
    let active: { generation: number; task: Promise<T>; identity: object } | null = null;

    return {
        run(generation, start) {
            if (!Number.isSafeInteger(generation) || generation < 1) {
                throw new Error("invalid task generation");
            }
            if (generation < latestGeneration) throw new Error("stale task generation");
            if (generation === latestGeneration && active?.generation === generation) return active.task;

            latestGeneration = generation;
            let begin!: () => void;
            const identity = {};
            const task = new Promise<T>((resolve, reject) => {
                begin = () => {
                    if (active?.identity !== identity || latestGeneration !== generation) {
                        reject(new Error("superseded task generation"));
                        return;
                    }
                    try {
                        void start().then(resolve, reject);
                    } catch (error) {
                        reject(error);
                    }
                };
            });
            const entry = { generation, task, identity };
            active = entry;
            queueMicrotask(begin);

            const release = (): void => {
                if (active === entry) active = null;
            };
            void task.then(release, release);
            return task;
        }
    };
}

export const PRIVILEGED_ROUTE_PATTERNS = [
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
] as const;

const STATIC_PRIVILEGED_ROUTES = new Set<string>(
    PRIVILEGED_ROUTE_PATTERNS.filter(pattern => !pattern.endsWith("/:id"))
);

const SHELL_CHANNEL_SET: ReadonlySet<string> = new Set(SHELL_CHANNELS);
const HTTP_METHOD_SET: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "DELETE"]);

export const MAX_BRIDGE_PAYLOAD_BYTES = 1024 * 1024;
export const MAX_BRIDGE_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_DEPTH = 16;
const MAX_PAYLOAD_NODES = 10_000;
const MAX_DYNAMIC_ID_BYTES = 256;

export function isShellChannel(value: unknown): value is ShellChannel {
    return typeof value === "string" && SHELL_CHANNEL_SET.has(value);
}

/**
 * Match only the reviewed local-admin routes. Queries, fragments, dot-segments,
 * credentials, and extra path components are rejected. The sole dynamic value is a
 * bounded webhook identifier kept inside one encoded path segment.
 */
export function isPrivilegedRoute(method: unknown, pathValue: unknown): method is PrivilegedRouteMethod {
    if (typeof method !== "string" || !HTTP_METHOD_SET.has(method)) return false;
    if (typeof pathValue !== "string" || !pathValue.startsWith("/") || pathValue.length > 1024) return false;
    if (pathValue.includes("?") || pathValue.includes("#") || pathValue.includes("\\")) return false;

    let parsed: URL;
    try {
        parsed = new URL(pathValue, "http://renderer-bridge.invalid");
    } catch {
        return false;
    }
    if (parsed.origin !== "http://renderer-bridge.invalid" || parsed.pathname !== pathValue) return false;
    if (STATIC_PRIVILEGED_ROUTES.has(`${method} ${parsed.pathname}`)) return true;

    if (method !== "PUT" && method !== "DELETE") return false;
    const prefix = "/api/v1/webhook/";
    if (!parsed.pathname.startsWith(prefix)) return false;
    const encodedId = parsed.pathname.slice(prefix.length);
    if (!encodedId || encodedId.includes("/")) return false;

    try {
        const id = decodeURIComponent(encodedId);
        return (
            id.length > 0 &&
            new TextEncoder().encode(id).byteLength <= MAX_DYNAMIC_ID_BYTES &&
            /^[A-Za-z0-9._~-]+$/u.test(id)
        );
    } catch {
        return false;
    }
}

/** Bound IPC values before serializing or proxying them into the privileged daemon channel. */
export function isBoundedBridgePayload(value: unknown): boolean {
    let bytes = 0;
    let nodes = 0;
    const ancestors = new Set<object>();
    const encoder = new TextEncoder();

    const addString = (input: string): boolean => {
        bytes += encoder.encode(input).byteLength;
        return bytes <= MAX_BRIDGE_PAYLOAD_BYTES;
    };

    const visit = (input: unknown, depth: number): boolean => {
        nodes += 1;
        if (nodes > MAX_PAYLOAD_NODES || depth > MAX_PAYLOAD_DEPTH) return false;
        if (input === null || input === undefined || typeof input === "boolean") return true;
        if (typeof input === "string") return addString(input);
        if (typeof input === "number") return Number.isFinite(input);
        if (typeof input !== "object" || ancestors.has(input)) return false;

        const prototype = Object.getPrototypeOf(input);
        if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
        ancestors.add(input);
        try {
            if (Array.isArray(input)) {
                if (input.length > MAX_PAYLOAD_NODES) return false;
                return input.every(item => visit(item, depth + 1));
            }

            const entries = Object.entries(input as Record<string, unknown>);
            if (entries.length > MAX_PAYLOAD_NODES) return false;
            for (const [key, child] of entries) {
                if (["__proto__", "prototype", "constructor"].includes(key)) return false;
                if (!addString(key) || !visit(child, depth + 1)) return false;
            }
            return true;
        } finally {
            ancestors.delete(input);
        }
    };

    return visit(value, 0);
}

interface BoundedBodyReader {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
}

interface BoundedReadableBody {
    getReader(): BoundedBodyReader;
}

/** Bound per-response object/iteration overhead independently of the byte ceiling. */
const MAX_BOUNDED_RESPONSE_CHUNKS = 4_096;

/**
 * Read a response incrementally so an absent or dishonest Content-Length cannot
 * allocate an unbounded ArrayBuffer before the limit is enforced.
 */
export async function readBoundedResponseBytes(
    body: BoundedReadableBody | null,
    declaredLength: number | null,
    maximumBytes = MAX_BRIDGE_RESPONSE_BYTES
): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw new Error("invalid response size limit");
    if (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength < 0)) {
        throw new Error("invalid response content length");
    }
    if (declaredLength !== null && declaredLength > maximumBytes) {
        throw new Error("privileged response exceeded the size limit");
    }
    if (!body) return new Uint8Array();

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let next = await reader.read();
    while (!next.done) {
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array)) {
            try {
                await reader.cancel("invalid response chunk");
            } catch {
                // Cancellation is best-effort; the invalid response is still rejected.
            }
            throw new Error("privileged response contained an invalid chunk");
        }
        if (chunk.byteLength === 0 || chunks.length >= MAX_BOUNDED_RESPONSE_CHUNKS) {
            try {
                await reader.cancel("response made no bounded progress");
            } catch {
                // Cancellation is best-effort; the invalid response is still rejected.
            }
            throw new Error("privileged response contained an invalid chunk");
        }
        total += chunk.byteLength;
        if (total > maximumBytes) {
            try {
                await reader.cancel("response size limit exceeded");
            } catch {
                // The byte cap has already fired; preserve that stable rejection.
            }
            throw new Error("privileged response exceeded the size limit");
        }
        chunks.push(chunk);
        next = await reader.read();
    }

    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return joined;
}

/**
 * The daemon's origin: what the window loads and the admin proxy calls. bbd listens on IPv4 only
 * (127.0.0.1, or 0.0.0.0 in LAN mode), so always name it by 127.0.0.1, which reaches it in both cases.
 * With "localhost", Chromium tries the IPv6 address [::1] first, where any other local program could
 * listen and would then receive the dashboard, its session header and the local-admin token.
 * In LAN mode macOS still lets another program bind the more specific 127.0.0.1:<port> ahead of
 * bbd's 0.0.0.0 listener, so this protection is complete only with LAN mode off.
 */
export function daemonOrigin(port: number): string {
    return `http://127.0.0.1:${port}`;
}

/** A normal SPA document on the exact current backend origin. */
export function isSafeRendererUrl(value: unknown, expectedOrigin: unknown): boolean {
    if (typeof value !== "string" || typeof expectedOrigin !== "string") return false;
    try {
        const url = new URL(value);
        const origin = new URL(expectedOrigin);
        if (
            origin.href !== `${origin.origin}/` ||
            url.origin !== origin.origin ||
            url.username ||
            url.password ||
            (url.protocol !== "http:" && url.protocol !== "https:")
        ) {
            return false;
        }
        return !isPrivilegedDocumentPath(url.pathname);
    } catch {
        return false;
    }
}

function isPrivilegedDocumentPath(pathname: string): boolean {
    let decoded = pathname;
    for (let i = 0; i < 4; i += 1) {
        try {
            const next = decodeURIComponent(decoded);
            if (next === decoded) break;
            decoded = next;
        } catch {
            return true;
        }
        if (i === 3) return true;
    }
    const segments = decoded.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
    if (segments[0] === "api") return true;
    if (["attachment", "attachments", "download", "downloads"].includes(segments[0] ?? "")) return true;
    return (
        segments.some(segment => segment === "attachment" || segment === "attachments") &&
        segments.some(segment => segment === "download" || segment === "downloads")
    );
}

export interface RendererSenderPolicyInput {
    expectedOrigin: string | null;
    windowAlive: boolean;
    senderMatchesWindow: boolean;
    senderDestroyed: boolean;
    frameExists: boolean;
    frameIsMain: boolean;
    frameUrl: string | null;
}

export function isTrustedRendererSender(input: RendererSenderPolicyInput): boolean {
    return Boolean(
        input.expectedOrigin &&
            input.windowAlive &&
            input.senderMatchesWindow &&
            !input.senderDestroyed &&
            input.frameExists &&
            input.frameIsMain &&
            isSafeRendererUrl(input.frameUrl, input.expectedOrigin)
    );
}

export interface RendererRequestPolicyInput {
    url: string;
    requestHeaders: Record<string, string>;
    expectedOrigin: string | null;
    expectedWebContentsId: number | null;
    requestWebContentsId: number | null;
    requesterMatchesWindow: boolean;
    windowAlive: boolean;
    frameIsMain: boolean;
    frameUrl: string | null;
    uiSessionToken: string;
}

export interface RendererRequestPolicyResult {
    requestHeaders: Record<string, string>;
    injected: boolean;
}

export function stripRendererSessionHeader(headers: Record<string, string>): Record<string, string> {
    const stripped: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() !== UI_SESSION_HEADER) stripped[name] = value;
    }
    return stripped;
}

/** Strip a forged UI-session header globally, then inject only for the genuine app frame. */
export function applyRendererSessionHeader(input: RendererRequestPolicyInput): RendererRequestPolicyResult {
    const requestHeaders = stripRendererSessionHeader(input.requestHeaders);

    let requestUrl: URL;
    try {
        requestUrl = new URL(input.url);
    } catch {
        return { requestHeaders, injected: false };
    }
    const eligiblePath = requestUrl.pathname.startsWith("/api/") || requestUrl.pathname.startsWith("/socket.io/");
    const eligible = Boolean(
        input.expectedOrigin &&
            input.uiSessionToken &&
            input.windowAlive &&
            input.requesterMatchesWindow &&
            input.expectedWebContentsId !== null &&
            input.requestWebContentsId === input.expectedWebContentsId &&
            input.frameIsMain &&
            isSafeRendererUrl(input.frameUrl, input.expectedOrigin) &&
            requestUrl.origin === input.expectedOrigin &&
            !requestUrl.username &&
            !requestUrl.password &&
            eligiblePath
    );
    if (eligible) requestHeaders[UI_SESSION_HEADER] = input.uiSessionToken;
    return { requestHeaders, injected: eligible };
}

export type PrivilegedCall =
    | { kind: "shell"; channel: ShellChannel; data?: unknown }
    | { kind: "admin-route"; method: PrivilegedRouteMethod; path: string; data?: unknown };

export interface NativeConfirmation {
    title: string;
    message: string;
    detail: string;
    confirmLabel: string;
}

const CONFIRM_SHELL = new Set<ShellChannel>([
    "restart-via-terminal",
    "hot-restart",
    "full-restart",
    "reset-app",
    "erase-all-local-data"
]);

const CONFIG_RESET_CONFIRMATION: NativeConfirmation = {
    title: "Reset Gator configuration?",
    message: "Delete saved configuration and return to first-run setup?",
    detail:
        "This deletes the configuration database and its SQLite journals, removing the server password, saved " +
        "settings, registered notification devices, scheduled messages, webhooks, saved client themes/settings, " +
        "and message-backup run history. It also deletes the message cursor. Other local data remains, including " +
        "logs, error reports, cached RCS conversations and decrypted media, generated certificates, imported Find My " +
        "keys, exported message-backup files, and Gator's Keychain data key. This cannot be undone.",
    confirmLabel: "Reset configuration and restart"
};

const PRIVACY_ERASE_CONFIRMATION: NativeConfirmation = {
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
};

const RCS_UNPAIR_CONFIRMATION: NativeConfirmation = {
    title: "Unpair RCS?",
    message: "Remove this Mac's RCS pairing and cached RCS data?",
    detail:
        "This removes the saved Google Messages session, cached RCS conversations and messages, attachment keys, " +
        "reactions, sync history, and decrypted RCS media from this Mac. Other Gator settings and non-RCS data " +
        "remain. Pairing must be completed again before RCS can be used.",
    confirmLabel: "Unpair and clear RCS data"
};

const ZROK_START_CONFIRMATION: NativeConfirmation = {
    title: "Start public Zrok share?",
    message: "Start a public tunnel to this server?",
    detail:
        "Starting Zrok can make this server's JSON API and Socket.IO endpoint public behind the server password. " +
        "The admin dashboard and OAuth callback stay local. Continue only if you intended to expose the API.",
    confirmLabel: "Start public share"
};

const LAN_ACTIVATE_CONFIRMATION: NativeConfirmation = {
    title: "Expose the API on the local network?",
    message: "Switch the server to LAN mode?",
    detail:
        "LAN mode makes this server's JSON API and Socket.IO endpoint reachable by every device on your local " +
        "network, behind the server password, from the next daemon start. The admin dashboard stays local. " +
        "Continue only if you intended to expose the API on the network.",
    confirmLabel: "Enable LAN mode"
};

const FIND_MY_IMPORT_CONFIRMATION: NativeConfirmation = {
    title: "Import Find My decryption keys?",
    message: "Read and import keys from the selected extractor folder?",
    detail:
        "This reads the selected extractor folder. Valid matching keys are replaced independently; " +
        "missing or invalid keys are skipped.",
    confirmLabel: "Import valid keys"
};

const TLS_ISSUANCE_CONFIRMATION: NativeConfirmation = {
    title: "Issue Let's Encrypt certificate?",
    message: "Request and install a certificate now?",
    detail:
        "This saves the entered TLS settings, uses the configured Cloudflare DNS credentials to complete a " +
        "DNS-01 challenge, and may replace the certificate served by HTTPS.",
    confirmLabel: "Issue certificate"
};

const KEEP_AWAKE_RECONCILE_CONFIRMATION: NativeConfirmation = {
    title: "Apply keep-awake preference?",
    message: "Reconcile Gator's keep-awake process now?",
    detail:
        "Gator will start or stop its supervised keep-awake process as needed to match the saved preference. " +
        "Success confirms only the process state Gator observed; it does not guarantee macOS will stay awake, " +
        "and closing the lid may still allow sleep.",
    confirmLabel: "Apply preference"
};

const AUTO_START_RECONCILE_CONFIRMATION: NativeConfirmation = {
    title: "Apply Auto Start preference?",
    message: "Reconcile Gator's next-login startup file now?",
    detail:
        "Gator will create or remove its per-user LaunchAgent file as needed to match the saved Auto Start " +
        "preference. A returned status describes only the latest attempt; even a confirmed file result does not " +
        "start or stop Gator now, prove that launchd accepted the file, or guarantee a future launch.",
    confirmLabel: "Apply preference"
};

/** Identify reviewed destructive/high-impact calls; harmless reads never prompt. */
export function nativeConfirmationFor(call: PrivilegedCall): NativeConfirmation | null {
    if (call.kind === "shell" && call.channel === "reset-app") {
        return CONFIG_RESET_CONFIRMATION;
    }
    if (call.kind === "shell" && call.channel === "erase-all-local-data") {
        return PRIVACY_ERASE_CONFIRMATION;
    }
    if (call.kind === "admin-route" && call.method === "POST" && call.path === "/api/v1/rcs/unpair") {
        return RCS_UNPAIR_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/network/zrok/start"
    ) {
        return ZROK_START_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/network/lan/activate"
    ) {
        return LAN_ACTIVATE_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/findmy/keys/import"
    ) {
        return FIND_MY_IMPORT_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/tls/letsencrypt/issue"
    ) {
        return TLS_ISSUANCE_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/system/keep-awake/reconcile"
    ) {
        return KEEP_AWAKE_RECONCILE_CONFIRMATION;
    }
    if (
        call.kind === "admin-route" &&
        call.method === "POST" &&
        call.path === "/api/v1/admin/system/auto-start/reconcile"
    ) {
        return AUTO_START_RECONCILE_CONFIRMATION;
    }

    let action: string | null = null;
    if (call.kind === "shell" && CONFIRM_SHELL.has(call.channel)) action = call.channel;
    if (isConfigUpdateCall(call) && hasHighImpactConfigKey(call.data)) {
        action = "change sensitive server settings";
    }
    if (call.kind === "admin-route" && !isConfigUpdateCall(call)) {
        if (call.method !== "GET") action = `${call.method} ${call.path}`;
    }
    if (!action) return null;

    return {
        title: "Confirm local administrator action",
        message: "Allow this administrator action?",
        detail: `Gator is about to ${action}. Continue only if you initiated this action.`,
        confirmLabel: "Continue"
    };
}

function isConfigUpdateCall(
    call: PrivilegedCall
): call is { kind: "admin-route"; method: "POST"; path: "/api/v1/admin/config"; data?: unknown } {
    return call.kind === "admin-route" && call.method === "POST" && call.path === "/api/v1/admin/config";
}

function hasHighImpactConfigKey(value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return true;
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length === 0) return true;

    // Deliberately small and exact. Unknown future settings prompt by default instead
    // of silently creating a new way around the native confirmation boundary.
    const clearlyHarmless = new Set([
        "start_minimized",
        "hide_dock_icon",
        "open_findmy_on_startup",
        "setup_state",
        "setupState"
    ]);
    return keys.some(key => !clearlyHarmless.has(key));
}

export interface DaemonLogMessage {
    type: "new-log";
    entry: RendererLogEntry;
}

/** Do not forward arbitrary daemon IPC objects into the renderer. */
export function parseDaemonLogMessage(value: unknown): DaemonLogMessage | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const message = value as Record<string, unknown>;
    if (message.type !== "new-log") return null;
    const entry = parseRendererLogEntry(message.entry);
    return entry ? { type: "new-log", entry } : null;
}
