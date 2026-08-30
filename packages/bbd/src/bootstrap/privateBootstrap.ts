/**
 * Child half of the Electron shell's one-shot private bootstrap protocol.
 * This module deliberately depends only on small structural port interfaces so
 * the otherwise-headless daemon never imports Electron.
 */
export const DAEMON_BOOTSTRAP_VERSION = 1 as const;
export const DAEMON_BOOTSTRAP_TIMEOUT_MS = 10_000;

export interface DaemonPrivateBootstrap {
    localAuthToken: string;
    uiSessionToken: string;
}

interface DaemonBootstrapAccepted {
    type: "private-bootstrap-accepted";
    version: typeof DAEMON_BOOTSTRAP_VERSION;
}

export type DaemonPrivateBootstrapErrorCode =
    | "BOOTSTRAP_TIMEOUT"
    | "BOOTSTRAP_TRANSFER_INVALID"
    | "BOOTSTRAP_MESSAGE_INVALID"
    | "BOOTSTRAP_PORT_FAILED";

export class DaemonPrivateBootstrapError extends Error {
    constructor(readonly code: DaemonPrivateBootstrapErrorCode) {
        super(
            code === "BOOTSTRAP_TIMEOUT"
                ? "private daemon bootstrap timed out"
                : code === "BOOTSTRAP_TRANSFER_INVALID"
                  ? "private daemon bootstrap transfer was invalid"
                  : code === "BOOTSTRAP_MESSAGE_INVALID"
                    ? "private daemon bootstrap message was invalid"
                    : "private daemon bootstrap port failed"
        );
        this.name = "DaemonPrivateBootstrapError";
    }
}

interface StructuralMessageEvent {
    data?: unknown;
    ports?: unknown;
}

type MessageListener = (event: StructuralMessageEvent) => void;
type CloseListener = () => void;

export interface StructuralParentPort {
    on(event: "message", listener: MessageListener): unknown;
    off(event: "message", listener: MessageListener): unknown;
}

export interface StructuralPrivatePort {
    on(event: "message", listener: MessageListener): unknown;
    on(event: "close", listener: CloseListener): unknown;
    off(event: "message", listener: MessageListener): unknown;
    off(event: "close", listener: CloseListener): unknown;
    postMessage(message: DaemonBootstrapAccepted): void;
    start(): void;
    close(): void;
}

export interface BootstrapTimers {
    set(callback: () => void, timeoutMs: number): unknown;
    clear(handle: unknown): void;
}

const defaultTimers: BootstrapTimers = {
    set: (callback, timeoutMs) => setTimeout(callback, timeoutMs),
    clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function isRecordLike(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecordLike(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === expected.length && actual.every(key => expected.includes(key));
}

export function isDaemonBootstrapPortTransfer(value: unknown): boolean {
    return (
        isPlainRecord(value) &&
        hasExactKeys(value, ["type", "version"]) &&
        value.type === "private-bootstrap-port" &&
        value.version === DAEMON_BOOTSTRAP_VERSION
    );
}

export function isDaemonBootstrapComplete(value: unknown): boolean {
    return (
        isPlainRecord(value) &&
        hasExactKeys(value, ["type", "version"]) &&
        value.type === "private-bootstrap-complete" &&
        value.version === DAEMON_BOOTSTRAP_VERSION
    );
}

export function parseDaemonPrivateBootstrap(value: unknown): DaemonPrivateBootstrap | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["type", "version", "localAuthToken", "uiSessionToken"]) ||
        value.type !== "private-bootstrap" ||
        value.version !== DAEMON_BOOTSTRAP_VERSION ||
        typeof value.localAuthToken !== "string" ||
        typeof value.uiSessionToken !== "string" ||
        !TOKEN_PATTERN.test(value.localAuthToken) ||
        !TOKEN_PATTERN.test(value.uiSessionToken)
    ) {
        return undefined;
    }
    return {
        localAuthToken: value.localAuthToken,
        uiSessionToken: value.uiSessionToken
    };
}

function isStructuralPrivatePort(value: unknown): value is StructuralPrivatePort {
    if (!isRecordLike(value)) return false;
    return (
        typeof value.on === "function" &&
        typeof value.off === "function" &&
        typeof value.postMessage === "function" &&
        typeof value.start === "function" &&
        typeof value.close === "function"
    );
}

function transferredPrivatePort(event: StructuralMessageEvent): StructuralPrivatePort | undefined {
    if (!Array.isArray(event.ports) || event.ports.length !== 1) return undefined;
    const candidate: unknown = event.ports[0];
    return isStructuralPrivatePort(candidate) ? candidate : undefined;
}

function hasNoTransferredPorts(event: StructuralMessageEvent): boolean {
    return Array.isArray(event.ports) && event.ports.length === 0;
}

function closeTransferredPorts(event: StructuralMessageEvent, except?: StructuralPrivatePort): void {
    if (!Array.isArray(event.ports)) return;
    for (const candidate of event.ports) {
        if (!isStructuralPrivatePort(candidate) || candidate === except) continue;
        try {
            candidate.close();
        } catch {
            // The handshake will fail with a fixed public error below.
        }
    }
}

/**
 * Wait for one transferred port and finish the bounded, two-way capability
 * handshake on it. A standalone invocation has no Electron parent and therefore
 * intentionally receives no local capability. The child closes its dedicated port
 * synchronously before this function resolves, so descendants cannot inherit it.
 */
export function receiveDaemonPrivateBootstrap(
    parentPort: StructuralParentPort | undefined,
    options: { timeoutMs?: number; timers?: BootstrapTimers } = {}
): Promise<DaemonPrivateBootstrap | undefined> {
    if (!parentPort) return Promise.resolve(undefined);
    const requiredParentPort = parentPort;

    const timeoutMs = options.timeoutMs ?? DAEMON_BOOTSTRAP_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
        return Promise.reject(new DaemonPrivateBootstrapError("BOOTSTRAP_TIMEOUT"));
    }
    const timers = options.timers ?? defaultTimers;

    return new Promise((resolve, reject) => {
        let settled = false;
        let timerArmed = false;
        let timerHandle: unknown;
        let privatePort: StructuralPrivatePort | undefined;
        let bootstrap: DaemonPrivateBootstrap | undefined;
        let phase: "awaiting-private" | "awaiting-complete" = "awaiting-private";

        const cleanup = (): boolean => {
            let succeeded = true;
            if (timerArmed) {
                try {
                    timers.clear(timerHandle);
                } catch {
                    succeeded = false;
                }
                timerArmed = false;
            }
            try {
                requiredParentPort.off("message", onPortTransfer);
            } catch {
                succeeded = false;
            }
            if (privatePort) {
                try {
                    privatePort.off("message", onPrivateMessage);
                } catch {
                    succeeded = false;
                }
                try {
                    privatePort.off("close", onPrivateClose);
                } catch {
                    succeeded = false;
                }
                try {
                    privatePort.close();
                } catch {
                    succeeded = false;
                }
            }
            return succeeded;
        };

        const finishFailure = (code: DaemonPrivateBootstrapErrorCode): void => {
            if (settled) return;
            settled = true;
            bootstrap = undefined;
            cleanup();
            reject(new DaemonPrivateBootstrapError(code));
        };

        const finishSuccess = (): void => {
            if (settled) return;
            if (!bootstrap) {
                finishFailure("BOOTSTRAP_MESSAGE_INVALID");
                return;
            }
            settled = true;
            const result = bootstrap;
            bootstrap = undefined;
            if (!cleanup()) {
                reject(new DaemonPrivateBootstrapError("BOOTSTRAP_PORT_FAILED"));
                return;
            }
            resolve(result);
        };

        function onPrivateMessage(event: StructuralMessageEvent): void {
            if (phase === "awaiting-private") {
                const parsed = hasNoTransferredPorts(event)
                    ? parseDaemonPrivateBootstrap(event.data)
                    : undefined;
                if (!parsed || !privatePort) {
                    finishFailure("BOOTSTRAP_MESSAGE_INVALID");
                    return;
                }
                bootstrap = parsed;
                phase = "awaiting-complete";
                try {
                    privatePort.postMessage({
                        type: "private-bootstrap-accepted",
                        version: DAEMON_BOOTSTRAP_VERSION
                    });
                } catch {
                    finishFailure("BOOTSTRAP_PORT_FAILED");
                }
                return;
            }

            if (!hasNoTransferredPorts(event) || !isDaemonBootstrapComplete(event.data)) {
                finishFailure("BOOTSTRAP_MESSAGE_INVALID");
                return;
            }
            finishSuccess();
        }

        function onPrivateClose(): void {
            finishFailure("BOOTSTRAP_PORT_FAILED");
        }

        function onPortTransfer(event: StructuralMessageEvent): void {
            if (privatePort) {
                closeTransferredPorts(event, privatePort);
                finishFailure("BOOTSTRAP_TRANSFER_INVALID");
                return;
            }
            const transferred = isDaemonBootstrapPortTransfer(event.data)
                ? transferredPrivatePort(event)
                : undefined;
            if (!transferred) {
                closeTransferredPorts(event);
                finishFailure("BOOTSTRAP_TRANSFER_INVALID");
                return;
            }
            privatePort = transferred;
            try {
                privatePort.on("message", onPrivateMessage);
                privatePort.on("close", onPrivateClose);
                privatePort.start();
            } catch {
                finishFailure("BOOTSTRAP_PORT_FAILED");
            }
        }

        try {
            timerHandle = timers.set(() => finishFailure("BOOTSTRAP_TIMEOUT"), timeoutMs);
            timerArmed = true;
            requiredParentPort.on("message", onPortTransfer);
        } catch {
            finishFailure("BOOTSTRAP_PORT_FAILED");
        }
    });
}
