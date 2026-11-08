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
    ADMIN_BRIDGE_ROUTE_PATTERNS,
    ADMIN_SHELL_CHANNEL_VALUES,
    AdminDashboardEvents,
    type AdminContractMethod,
    type AdminDashboardEventName,
    type AdminShellChannel,
    type AdminShellEraseLocalDataResult,
    type AdminShellInputByChannel,
    type AdminShellPickedFolderResult,
    type BridgeHttpResponse,
    type RendererLogEntry,
    type AdminShellOpenExternalResult,
    type AdminShellResultByChannel,
    type AdminShellResetAppResult,
    type AdminShellVoidResultChannel
} from '@bluebubbles/admin-contract';
import type { ResponseFormat, ValidStatus } from '@bluebubbles/protocol';
import { daemonConnected, daemonDisconnected } from './daemonConnection';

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
export type ShellVoidResultChannel = AdminShellVoidResultChannel;
const SHELL_CHANNELS: ReadonlySet<ShellChannel> = new Set(SHELL_CHANNEL_VALUES);
const MAX_OPEN_EXTERNAL_INPUT_CODE_UNITS = 2_048;

const isShellChannel = (value: unknown): value is ShellChannel =>
    typeof value === 'string' && SHELL_CHANNELS.has(value as ShellChannel);

/** Exact `METHOD /path` lookup for the static entries of the shared privileged-route list. */
const STATIC_PRIVILEGED_ROUTES: ReadonlySet<string> = new Set(
    ADMIN_BRIDGE_ROUTE_PATTERNS.filter(pattern => !pattern.endsWith('/:id'))
);

/** The list's `/:id` entries as `METHOD /prefix/`: the last path segment names one item. */
const ITEM_PRIVILEGED_ROUTE_PREFIXES: ReadonlySet<string> = new Set(
    ADMIN_BRIDGE_ROUTE_PATTERNS.filter(pattern => pattern.endsWith('/:id')).map(pattern =>
        pattern.slice(0, -':id'.length)
    )
);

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
    if (STATIC_PRIVILEGED_ROUTES.has(`${method} ${url.pathname}`)) return true;
    // The list's dynamic entries end in `/:id` (webhooks, scheduled-message changes): one bounded ID segment.
    const idStart = url.pathname.lastIndexOf('/') + 1;
    if (!ITEM_PRIVILEGED_ROUTE_PREFIXES.has(`${method} ${url.pathname.slice(0, idStart)}`)) return false;
    const encodedId = url.pathname.slice(idStart);
    if (!encodedId) return false;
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
/** Types of the optional fields of the envelope's error and metadata objects. */
const ERROR_FIELDS = { message: '', type: '', retryable: false, requestId: '' };
const METADATA_FIELDS = { offset: 0, limit: 0, total: 0, count: 0 };
const INVALID_BRIDGE_HTTP_RESPONSE_MESSAGE = 'The desktop host returned an invalid response';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether each field of `shape` that `value` has is of the same type (numbers also finite). */
function hasFieldTypes(value: Record<string, unknown>, shape: Record<string, unknown>): boolean {
    return Object.entries(shape).every(([key, sample]) => {
        if (!Object.hasOwn(value, key)) return true;
        const field = value[key];
        return typeof field === typeof sample && (typeof field !== 'number' || Number.isFinite(field));
    });
}

const isEnvelopeError = (value: unknown): value is { message: string; type?: string } =>
    isRecord(value) && typeof value.message === 'string' && hasFieldTypes(value, ERROR_FIELDS);

/** The preload passes on Electron main's `{ status, body }` answer (main.ts proxyPrivilegedRequest). */
function bridgeHttpResponseFrom(value: unknown): BridgeHttpResponse {
    if (
        isRecord(value) &&
        typeof value.status === 'number' &&
        Number.isInteger(value.status) &&
        value.status >= 100 &&
        value.status <= 599
    ) {
        return { status: value.status, body: value.body };
    }
    throw new ApiError(INVALID_BRIDGE_HTTP_RESPONSE_MESSAGE, 500);
}

/** Read the v1 envelope: its data, or the error it reports. Unknown extra fields are ignored. */
function envelopeFrom(value: unknown, httpStatus: number): ParsedEnvelope | undefined {
    if (!isRecord(value)) return undefined;
    const { status, message, error, metadata } = value;
    if (typeof status !== 'number' || !Object.hasOwn(VALID_STATUSES, status) || typeof message !== 'string') {
        return undefined;
    }
    if (Object.hasOwn(value, 'error') && !isEnvelopeError(error)) return undefined;
    if (Object.hasOwn(value, 'metadata') && !(isRecord(metadata) && hasFieldTypes(metadata, METADATA_FIELDS))) {
        return undefined;
    }
    if (httpStatus < 400 && status < 400) return [value.data];
    const reported = isEnvelopeError(error) ? error : undefined;
    return [
        value.data,
        new ApiError(reported?.message ?? message, status >= 400 ? status : httpStatus, reported?.type)
    ];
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
            // For the connection badge, and the re-reads after a reconnect (daemonConnection.ts).
            socket.on('connect', daemonConnected);
            socket.on('disconnect', daemonDisconnected);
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
        if (event === AdminDashboardEvents.newLog.name) {
            if (typeof window !== 'undefined' && window.bbShell) window.bbShell.onLog(cb);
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
        if (event === AdminDashboardEvents.newLog.name) {
            if (cb && typeof window !== 'undefined' && window.bbShell) window.bbShell.offLog(cb);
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
            const result = bridge.shell(channel, data as AdminShellInputByChannel[typeof channel]);
            // The folder picker answers { path }; callers want the path itself, or null when cancelled.
            request = channel === 'pick-folder'
                ? (result as Promise<AdminShellPickedFolderResult>).then(picked => picked.path ?? null)
                : result;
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
