/**
 * The UI transport to the daemon.
 *
 * Ordinary same-origin HTTP and Socket.IO traffic carries no JavaScript-readable
 * credential. In the packaged app Electron adds a short-lived, unprivileged session
 * header at its network boundary. The small set of local-admin calls goes through a
 * typed preload bridge; a plain remote browser has no such bridge and fails closed.
 */
import type { Socket } from 'socket.io-client';
import {
    ADMIN_SHELL_CHANNEL_VALUES,
    ADMIN_SHELL_VOID_RESULT_CHANNEL_VALUES,
    AdminDashboardEvents,
    isBoundedAbsoluteFindMyImportPath,
    type AdminContractMethod,
    type AdminDashboardEventName,
    type AdminShellChannel,
    type AdminShellEraseLocalDataResult,
    type AdminShellInputByChannel,
    type BridgeHttpResponse,
    type RendererLogEntry,
    type AdminShellOpenExternalResult,
    type AdminShellResultByChannel,
    type AdminShellResetAppResult,
    type AdminShellVoidResultChannel
} from '@bluebubbles/admin-contract';
import type { ResponseFormat, ValidStatus } from '@bluebubbles/protocol';

/** Preserve the transport's public names while deriving their shapes from shared wire contracts. */
export type Envelope<T> = ResponseFormat<T>;
export type ApiMethod = AdminContractMethod;

/** A daemon error that preserves the response status and stable machine-readable type. */
export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly type?: string
    ) {
        super(message);
        this.name = 'ApiError';
    }
}

export const SHELL_CHANNEL_VALUES = ADMIN_SHELL_CHANNEL_VALUES;
export type ShellChannel = AdminShellChannel;
export type ShellResetAppResult = AdminShellResetAppResult;
export type ShellEraseLocalDataResult = AdminShellEraseLocalDataResult;
export type ShellOpenExternalResult = AdminShellOpenExternalResult;
const SHELL_VOID_RESULT_CHANNEL_VALUES = ADMIN_SHELL_VOID_RESULT_CHANNEL_VALUES;
export type ShellVoidResultChannel = AdminShellVoidResultChannel;
const SHELL_CHANNELS: ReadonlySet<ShellChannel> = new Set(SHELL_CHANNEL_VALUES);
const SHELL_VOID_RESULT_CHANNELS: ReadonlySet<ShellVoidResultChannel> =
    new Set(SHELL_VOID_RESULT_CHANNEL_VALUES);
const MAX_OPEN_EXTERNAL_INPUT_CODE_UNITS = 2_048;
const MAX_OPEN_EXTERNAL_RESULT_MESSAGE_CODE_UNITS = 512;
const INVALID_SHELL_VOID_RESPONSE_MESSAGE = 'The desktop host returned an invalid action response';
const INVALID_PICK_FOLDER_RESPONSE_MESSAGE = 'invalid response for pick-folder';
const INVALID_OPEN_EXTERNAL_RESPONSE_MESSAGE = 'The desktop host returned an invalid URL action response';
const INVALID_RESET_APP_RESPONSE_MESSAGE = 'The desktop host did not confirm the configuration reset';
const INVALID_ERASE_LOCAL_DATA_RESPONSE_MESSAGE = 'The desktop host did not confirm the local-data erase';
const INVALID_OPEN_LOG_LOCATION_RESPONSE_MESSAGE = 'open-log-location failed';
const INVALID_BINARY_PATH_RESPONSE_MESSAGE = 'invalid path';

const isShellChannel = (value: unknown): value is ShellChannel =>
    typeof value === 'string' && SHELL_CHANNELS.has(value as ShellChannel);

const isShellVoidResultChannel = (value: ShellChannel): value is ShellVoidResultChannel =>
    SHELL_VOID_RESULT_CHANNELS.has(value as ShellVoidResultChannel);

const hasExactOpenExternalResultShape = (value: unknown): value is ShellOpenExternalResult => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    const success = Object.getOwnPropertyDescriptor(value, 'success');
    if (
        !success ||
        !success.enumerable ||
        !Object.hasOwn(success, 'value') ||
        typeof success.value !== 'boolean'
    ) return false;
    if (success.value) return keys.length === 1 && keys[0] === 'success';
    if (
        keys.length !== 2 ||
        !keys.includes('success') ||
        !keys.includes('message')
    ) return false;
    const message = Object.getOwnPropertyDescriptor(value, 'message');
    return Boolean(
        message &&
        message.enumerable &&
        Object.hasOwn(message, 'value') &&
        typeof message.value === 'string' &&
        message.value.length > 0 &&
        message.value.length <= MAX_OPEN_EXTERNAL_RESULT_MESSAGE_CODE_UNITS
    );
};

const parseOpenExternalResponse = (value: unknown): ShellOpenExternalResult => {
    try {
        if (!hasExactOpenExternalResultShape(value)) throw new Error();
        const detached = structuredClone(value);
        if (hasExactOpenExternalResultShape(detached)) return detached;
    } catch {
        // Collapse malformed native responses into one fixed URL-free error below.
    }
    throw new Error(INVALID_OPEN_EXTERNAL_RESPONSE_MESSAGE);
};

const hasExactResetAppResultShape = (value: unknown): value is ShellResetAppResult => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 1 || keys[0] !== 'success') return false;
    const success = Object.getOwnPropertyDescriptor(value, 'success');
    return Boolean(
        success &&
        success.enumerable &&
        Object.hasOwn(success, 'value') &&
        success.value === true
    );
};

const parseResetAppResponse = (value: unknown): ShellResetAppResult => {
    try {
        if (!hasExactResetAppResultShape(value)) throw new Error();
        const detached = structuredClone(value);
        if (hasExactResetAppResultShape(detached)) return detached;
    } catch {
        // Collapse malformed native responses into one fixed configuration-free error below.
    }
    throw new Error(INVALID_RESET_APP_RESPONSE_MESSAGE);
};

const parseEraseLocalDataResponse = (value: unknown): ShellEraseLocalDataResult => {
    try {
        if (!hasExactResetAppResultShape(value)) throw new Error();
        const detached = structuredClone(value);
        if (hasExactResetAppResultShape(detached)) return detached;
    } catch {
        // Collapse malformed native responses into one fixed local-data-free error below.
    }
    throw new Error(INVALID_ERASE_LOCAL_DATA_RESPONSE_MESSAGE);
};

const parseOpenLogLocationResponse = (value: unknown): '' => {
    if (value !== '') throw new Error(INVALID_OPEN_LOG_LOCATION_RESPONSE_MESSAGE);
    return value;
};

const parseBinaryPathResponse = (value: unknown): string => {
    if (
        typeof value !== 'string' ||
        value.length > 4_096 ||
        !isBoundedAbsoluteFindMyImportPath(value)
    ) {
        throw new Error(INVALID_BINARY_PATH_RESPONSE_MESSAGE);
    }
    return value;
};

const parsePickedFolderResponse = (value: unknown): string | null => {
    try {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) throw new Error();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== 1 || keys[0] !== 'path') throw new Error();
        const descriptor = Object.getOwnPropertyDescriptor(value, 'path');
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error();
        const rawPath = descriptor.value;
        // Prove the only nested value is a small primitive before cloning the envelope. This keeps
        // structuredClone from traversing hostile objects or duplicating an oversized string.
        if (
            rawPath !== null &&
            (
                typeof rawPath !== 'string' ||
                rawPath.length > 4_096 ||
                !isBoundedAbsoluteFindMyImportPath(rawPath)
            )
        ) throw new Error();
        const detached = structuredClone(value) as { path: unknown };
        if (detached.path === null) return null;
        if (isBoundedAbsoluteFindMyImportPath(detached.path)) return detached.path;
    } catch {
        // Collapse malformed native responses into one fixed, path-free error below.
    }
    throw new Error(INVALID_PICK_FOLDER_RESPONSE_MESSAGE);
};

export const PRIVILEGED_ROUTE_PATTERNS = [
    'GET /api/v1/cache/attachments',
    'POST /api/v1/cache/attachments/clear',
    'POST /api/v1/contact/permission/request',
    'POST /api/v1/devices/test-notification',
    'POST /api/v1/admin/config',
    'POST /api/v1/admin/devices/purge',
    'POST /api/v1/admin/devices/remove',
    'GET /api/v1/admin/device-credentials',
    'GET /api/v1/admin/health',
    'POST /api/v1/admin/device-credentials/issue',
    'POST /api/v1/admin/device-credentials/revoke',
    'POST /api/v1/admin/notifications/webpush/keys',
    'PUT /api/v1/admin/notifications/webpush/subject',
    'POST /api/v1/admin/notifications/webpush/disable',
    'POST /api/v1/admin/notifications/fcm/service-account',
    'DELETE /api/v1/admin/notifications/fcm/service-account',
    'PUT /api/v1/admin/notifications/fcm/oauth-client',
    'POST /api/v1/admin/notifications/fcm/setup',
    'POST /api/v1/admin/network/cloudflare-ddns/sync',
    'POST /api/v1/admin/network/lan/activate',
    'POST /api/v1/admin/network/zrok/start',
    'POST /api/v1/admin/tls/letsencrypt/issue',
    'POST /api/v1/admin/private-api/reinject',
    'POST /api/v1/admin/system/auto-start/reconcile',
    'POST /api/v1/admin/system/keep-awake/reconcile',
    'POST /api/v1/admin/findmy/keys/import',
    'DELETE /api/v1/diagnostics/logs',
    'GET /api/v1/message-backup/status',
    'POST /api/v1/message-backup/run',
    'POST /api/v1/message-backup/test-connection',
    'GET /api/v1/rcs/status',
    'GET /api/v1/rcs/pair/status',
    'POST /api/v1/rcs/pair/start',
    'POST /api/v1/rcs/reauth-cookies',
    'POST /api/v1/rcs/unpair',
    'GET /api/v1/webhook',
    'POST /api/v1/webhook',
    'PUT /api/v1/webhook/:id',
    'DELETE /api/v1/webhook/:id',
    'GET /api/v1/openapi.json'
] as const;

/**
 * Production lookup for the literal reviewed inventory above. Paths are grouped by method and by
 * whether the shared `/api/v1/admin/` prefix is present. The transport test sends every literal
 * inventory entry through this lookup, and an exact-set test rejects either omissions or additions.
 */
const frozenRouteSuffixes = (admin: string, other: string): readonly [admin: string, other: string] =>
    Object.freeze([admin, other]);

export const PRIVILEGED_ROUTE_SUFFIXES = Object.freeze({
    GET: frozenRouteSuffixes(
        'device-credentials health',
        'cache/attachments message-backup/status rcs/status rcs/pair/status webhook openapi.json'
    ),
    POST: frozenRouteSuffixes(
        'config devices/purge devices/remove notifications/webpush/keys notifications/webpush/disable ' +
            'device-credentials/issue device-credentials/revoke ' +
            'notifications/fcm/service-account notifications/fcm/setup network/cloudflare-ddns/sync ' +
            'network/lan/activate network/zrok/start tls/letsencrypt/issue private-api/reinject ' +
            'system/auto-start/reconcile system/keep-awake/reconcile findmy/keys/import',
        'cache/attachments/clear contact/permission/request message-backup/run ' +
            'message-backup/test-connection devices/test-notification rcs/pair/start ' +
            'rcs/reauth-cookies rcs/unpair webhook'
    ),
    PUT: frozenRouteSuffixes('notifications/webpush/subject notifications/fcm/oauth-client', ''),
    DELETE: frozenRouteSuffixes('notifications/fcm/service-account', 'diagnostics/logs')
} satisfies Record<ApiMethod, readonly [admin: string, other: string]>);

interface BbShell {
    shell<Channel extends ShellChannel>(
        channel: Channel,
        data: AdminShellInputByChannel[Channel]
    ): Promise<AdminShellResultByChannel[Channel]>;
    adminRoute(method: ApiMethod, path: string, data?: unknown): Promise<unknown>;
    onLog(listener: (data: RendererLogEntry) => void): void;
    offLog(listener: (data: RendererLogEntry) => void): void;
}

declare global {
    interface Window {
        bbShell?: BbShell;
    }
}

function bridgeUnavailable(kind: string): Error {
    return new Error(`${kind} unavailable outside the trusted Electron host`);
}

/** Whether this renderer can offer an action that requires the desktop host's admin bridge. */
export const isAdminRouteBridgeAvailable = (): boolean =>
    typeof window !== 'undefined' && typeof window.bbShell?.adminRoute === 'function';

function isPrivilegedRoute(method: ApiMethod, url: URL): boolean {
    const apiRoot = '/api/v1/';
    if (!url.pathname.startsWith(apiRoot)) return false;
    let path = url.pathname.slice(apiRoot.length);
    const isAdmin = path.startsWith('admin/');
    if (isAdmin) path = path.slice('admin/'.length);
    const routes = PRIVILEGED_ROUTE_SUFFIXES[method][isAdmin ? 0 : 1];
    if (path && routes && ` ${routes} `.includes(` ${path} `)) return true;
    if (isAdmin || (method !== 'PUT' && method !== 'DELETE') || !path.startsWith('webhook/')) return false;
    const encodedId = path.slice('webhook/'.length);
    if (!encodedId || encodedId.includes('/')) return false;
    try {
        const id = decodeURIComponent(encodedId);
        // The accepted alphabet is ASCII-only, so character length and UTF-8 byte length are equal.
        return id.length <= 256 && /^[A-Za-z0-9._~-]+$/u.test(id);
    } catch {
        return false;
    }
}

/** Only a caller-supplied exact root-relative pathname may enter the privileged preload bridge. */
function isExactPrivilegedRoute(method: ApiMethod, path: string, url: URL): boolean {
    return path === url.pathname && isPrivilegedRoute(method, url);
}

const VALID_STATUSES = {
    200: true,
    201: true,
    400: true,
    401: true,
    403: true,
    404: true,
    409: true,
    413: true,
    500: true,
    503: true
} as const satisfies Record<ValidStatus, true>;
type ParsedEnvelope = readonly [data: unknown, error?: ApiError];
const ENVELOPE_FIELDS = { status: 0, message: '', data: null, error: null, metadata: null };
const ERROR_FIELDS = { message: '', type: '', retryable: false, requestId: '' };
const METADATA_FIELDS = { offset: 0, limit: 0, total: 0, count: 0 };
const BRIDGE_HTTP_RESPONSE_FIELDS = { status: 0, body: null };
const INVALID_BRIDGE_HTTP_RESPONSE_MESSAGE = 'The desktop host returned an invalid response';

/**
 * Snapshot one plain object's descriptors and validate only frozen known fields. `null` in a shape
 * means any data value is allowed. Unknown additive fields stay unread, including getter-backed ones.
 */
function descriptors(value: unknown, shape: Record<string, unknown>): PropertyDescriptorMap | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value);
    // The null prototype makes every later descriptor-map lookup own-only even if Object.prototype
    // was polluted. Descriptor records separately require their own data `value` member below.
    Object.setPrototypeOf(fields, null);
    for (const key of Object.keys(shape)) {
        const field = fields[key];
        const expected = shape[key];
        if (
            field &&
            (!Object.hasOwn(field, 'value') ||
                (expected !== null && typeof field.value !== typeof expected) ||
                (typeof expected === 'number' && !Number.isFinite(field.value)))
        ) return undefined;
    }
    return fields;
}

/** Admit the untyped preload result before either privileged transport consumes it. */
function bridgeHttpResponseFrom(value: unknown): BridgeHttpResponse {
    try {
        const fields = descriptors(value, BRIDGE_HTTP_RESPONSE_FIELDS);
        const status = fields?.status;
        const body = fields?.body;
        if (
            status &&
            body &&
            Number.isInteger(status.value) &&
            status.value >= 100 &&
            status.value <= 599
        ) {
            // Retain the already IPC-detached body identity; never traverse its graph here.
            return { status: status.value, body: body.value };
        }
    } catch {
        // Proxy traps and other hostile reflection failures share the fixed error below.
    }
    throw new ApiError(INVALID_BRIDGE_HTTP_RESPONSE_MESSAGE, 500);
}

/** Validate and detach the envelope fields consumed by this generic transport. */
function envelopeFrom(value: unknown, httpStatus: number): ParsedEnvelope | undefined {
    try {
        const fields = descriptors(value, ENVELOPE_FIELDS);
        const status = fields?.status;
        const message = fields?.message;
        const error = fields?.error && descriptors(fields.error.value, ERROR_FIELDS);
        const metadata = fields?.metadata && descriptors(fields.metadata.value, METADATA_FIELDS);
        if (
            !status || !Object.hasOwn(VALID_STATUSES, status.value) || !message ||
            (fields?.error && !error?.message) || (fields?.metadata && !metadata)
        ) return undefined;
        return [
            fields.data?.value,
            httpStatus >= 400 || status.value >= 400
                ? new ApiError(
                    error?.message.value ?? message.value,
                    status.value >= 400 ? status.value : httpStatus,
                    error?.type?.value
                )
                : undefined
        ];
    } catch {
        return undefined;
    }
}

function unwrapEnvelope(value: unknown, httpStatus: number): unknown {
    const envelope = envelopeFrom(value, httpStatus);
    if (!envelope) throw new ApiError(`The server returned an invalid response (${httpStatus})`, httpStatus);
    if (envelope[1]) throw envelope[1];
    return envelope[0];
}

function responseError(value: unknown, httpStatus: number): ApiError {
    return envelopeFrom(value, httpStatus)?.[1] ?? new ApiError(`Request failed (${httpStatus})`, httpStatus);
}

class ApiClient {
    readonly #baseUrl: string;
    #socketPromise: Promise<Socket> | null = null;
    #socket: Socket | null = null;
    readonly #socketListeners = new Map<AdminDashboardEventName, Set<(data: unknown) => void>>();

    constructor(baseUrl: string = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:1234') {
        this.#baseUrl = baseUrl;
    }

    /** Resolve a daemon path without allowing an authenticated bridge request off-origin. */
    #sameOriginUrl(path: string): URL {
        const base = new URL(this.#baseUrl);
        const resolved = new URL(path, base);
        if (resolved.origin !== base.origin || resolved.username || resolved.password) {
            throw new Error('API paths must stay on the configured daemon origin');
        }
        return resolved;
    }

    /** Call a first-class REST operation. Reviewed local-admin routes use the closed bridge. */
    async request(method: ApiMethod, path: string, data?: unknown): Promise<unknown> {
        const resolved = this.#sameOriginUrl(path);
        const hasJsonBody = method === 'POST' || method === 'PUT';
        if (isExactPrivilegedRoute(method, path, resolved)) {
            const bridge = typeof window !== 'undefined' ? window.bbShell : undefined;
            if (!bridge) throw bridgeUnavailable(`admin route ${method} ${resolved.pathname}`);
            const response = bridgeHttpResponseFrom(await bridge.adminRoute(method, resolved.pathname, data));
            return unwrapEnvelope(response.body, response.status);
        }

        const res = await fetch(resolved.toString(), {
            method,
            headers: hasJsonBody ? { 'Content-Type': 'application/json' } : {},
            redirect: 'error',
            ...(hasJsonBody ? { body: JSON.stringify(data ?? {}) } : {})
        });
        return unwrapEnvelope(await res.json(), res.status);
    }

    /** Fetch an ordinary authenticated binary response, such as a contact avatar. */
    async requestBlob(path: string): Promise<Blob> {
        const res = await fetch(this.#sameOriginUrl(path).toString(), {
            method: 'GET',
            headers: {},
            redirect: 'error'
        });
        if (!res.ok) {
            let body: unknown;
            try {
                body = await res.json();
            } catch {
                body = null;
            }
            throw responseError(body, res.status);
        }
        return await res.blob();
    }

    /** Fetch a raw JSON document that does not use the v1 response envelope. */
    async requestJsonDocument(path: string): Promise<unknown> {
        const resolved = this.#sameOriginUrl(path);
        if (isExactPrivilegedRoute('GET', path, resolved)) {
            const bridge = typeof window !== 'undefined' ? window.bbShell : undefined;
            if (!bridge) throw bridgeUnavailable(`admin route GET ${resolved.pathname}`);
            const response = bridgeHttpResponseFrom(await bridge.adminRoute('GET', resolved.pathname));
            if (response.status >= 400) throw responseError(response.body, response.status);
            return response.body;
        }

        const res = await fetch(resolved.toString(), { method: 'GET', headers: {}, redirect: 'error' });
        const body: unknown = await res.json();
        if (!res.ok) throw responseError(body, res.status);
        return body;
    }

    #ensureSocket(): Promise<Socket> {
        if (this.#socketPromise) return this.#socketPromise;

        const pending = import('socket.io-client').then(({ io }) => {
            const socket = io(this.#baseUrl, {
                transports: ['websocket', 'polling'],
                autoConnect: true
            });
            this.#socket = socket;
            for (const [event, listeners] of this.#socketListeners) {
                for (const listener of listeners) socket.on(event, listener);
            }
            return socket;
        });
        this.#socketPromise = pending;
        // Retain the listener registry when a chunk load or constructor fails. A later subscription
        // can retry initialization and attach both the old lifetime listeners and the new one.
        void pending.catch(() => {
            if (this.#socketPromise === pending) this.#socketPromise = null;
        });
        return pending;
    }

    on(event: AdminDashboardEventName, cb: (data: unknown) => void): void {
        if (event === AdminDashboardEvents.newLog.name && typeof window !== 'undefined' && window.bbShell) {
            window.bbShell.onLog(cb);
            return;
        }
        let listeners = this.#socketListeners.get(event);
        if (!listeners) {
            listeners = new Set();
            this.#socketListeners.set(event, listeners);
        }
        if (listeners.has(cb)) return;
        listeners.add(cb);
        if (this.#socket) {
            this.#socket.on(event, cb);
            return;
        }
        void this.#ensureSocket().catch(() => undefined);
    }

    off(event: AdminDashboardEventName, cb?: (data: unknown) => void): void {
        if (event === AdminDashboardEvents.newLog.name && typeof window !== 'undefined' && window.bbShell) {
            if (cb) window.bbShell.offLog(cb);
            return;
        }
        const listeners = this.#socketListeners.get(event);
        if (cb) {
            listeners?.delete(cb);
            if (listeners?.size === 0) this.#socketListeners.delete(event);
        } else {
            this.#socketListeners.delete(event);
        }
        if (!this.#socket) return;
        if (cb) this.#socket.off(event, cb);
        else this.#socket.off(event);
    }
}

export const apiClient = new ApiClient();

/** Request/response compatibility wrapper for former ipcRenderer.invoke call sites. */
export function invoke(channel: 'reset-app'): Promise<ShellResetAppResult>;
export function invoke(channel: 'erase-all-local-data'): Promise<ShellEraseLocalDataResult>;
export function invoke(channel: 'open-log-location'): Promise<''>;
export function invoke(channel: 'get-binary-path'): Promise<string>;
export function invoke(channel: 'pick-folder'): Promise<string | null>;
export function invoke(channel: ShellVoidResultChannel): Promise<void>;
export function invoke(channel: 'open-external', data: string): Promise<ShellOpenExternalResult>;
export function invoke(channel: ShellChannel, data?: unknown): Promise<unknown> {
    let request: Promise<unknown>;
    if (!isShellChannel(channel)) {
        request = Promise.reject(new Error('renderer command is not supported'));
    } else if (
        channel === 'open-external'
            ? typeof data !== 'string' || data.length > MAX_OPEN_EXTERNAL_INPUT_CODE_UNITS
            : data !== undefined
    ) {
        request = Promise.reject(new Error('renderer command payload is not supported'));
    } else {
        const bridge = typeof window !== 'undefined' ? window.bbShell : undefined;
        if (!bridge) {
            request = Promise.reject(bridgeUnavailable(`shell action ${channel}`));
        } else {
            const physicalRequest = bridge.shell(
                channel,
                data as AdminShellInputByChannel[typeof channel]
            );
            if (channel === 'pick-folder') {
                request = physicalRequest.then(parsePickedFolderResponse);
            } else if (channel === 'open-external') {
                request = physicalRequest.then(parseOpenExternalResponse);
            } else if (channel === 'reset-app') {
                request = physicalRequest.then(parseResetAppResponse);
            } else if (channel === 'erase-all-local-data') {
                request = physicalRequest.then(parseEraseLocalDataResponse);
            } else if (channel === 'open-log-location') {
                request = physicalRequest.then(parseOpenLogLocationResponse);
            } else if (channel === 'get-binary-path') {
                request = physicalRequest.then(parseBinaryPathResponse);
            } else if (isShellVoidResultChannel(channel)) {
                request = physicalRequest.then(value => {
                    if (value !== undefined) throw new Error(INVALID_SHELL_VOID_RESPONSE_MESSAGE);
                });
            } else {
                const unsupportedChannel: never = channel;
                void unsupportedChannel;
                request = Promise.reject(new Error('renderer command is not supported'));
            }
        }
    }
    // Several legacy Redux reducers intentionally fire-and-forget config writes. Attach
    // an observer so a native-dialog cancellation cannot become an unhandled rejection;
    // callers that await/return this same promise still receive the rejection normally.
    void request.catch(() => undefined);
    return request;
}

export function onEvent(event: AdminDashboardEventName, cb: (data: unknown) => void): void {
    apiClient.on(event, cb);
}

export function offEvent(event: AdminDashboardEventName, cb?: (data: unknown) => void): void {
    apiClient.off(event, cb);
}
