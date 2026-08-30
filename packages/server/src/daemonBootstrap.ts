/**
 * One-shot protocol used to hand per-child capabilities to the Electron utility
 * process without placing them in argv, the environment, or the long-lived
 * parentPort message stream.
 */
export const DAEMON_BOOTSTRAP_VERSION = 1 as const;
export const DAEMON_BOOTSTRAP_TIMEOUT_MS = 10_000;

export interface DaemonPrivateBootstrap {
    type: "private-bootstrap";
    version: typeof DAEMON_BOOTSTRAP_VERSION;
    localAuthToken: string;
    uiSessionToken: string;
}

export interface DaemonBootstrapPortTransfer {
    type: "private-bootstrap-port";
    version: typeof DAEMON_BOOTSTRAP_VERSION;
}

export interface DaemonBootstrapAccepted {
    type: "private-bootstrap-accepted";
    version: typeof DAEMON_BOOTSTRAP_VERSION;
}

export interface DaemonBootstrapComplete {
    type: "private-bootstrap-complete";
    version: typeof DAEMON_BOOTSTRAP_VERSION;
}

export type DaemonBootstrapHandshakeErrorCode =
    | "BOOTSTRAP_TIMEOUT"
    | "BOOTSTRAP_ACK_INVALID"
    | "BOOTSTRAP_PORT_FAILED";

export class DaemonBootstrapHandshakeError extends Error {
    constructor(readonly code: DaemonBootstrapHandshakeErrorCode) {
        super(
            code === "BOOTSTRAP_TIMEOUT"
                ? "private daemon bootstrap timed out"
                : code === "BOOTSTRAP_ACK_INVALID"
                  ? "private daemon bootstrap acknowledgement was invalid"
                  : "private daemon bootstrap port failed"
        );
        this.name = "DaemonBootstrapHandshakeError";
    }
}

interface StructuralMessageEvent {
    data?: unknown;
    ports?: unknown;
}

type MessageListener = (event: StructuralMessageEvent) => void;
type CloseListener = () => void;

/** Adapter boundary that keeps the state machine testable without importing Electron. */
export interface DaemonBootstrapTransport {
    addMessageListener(listener: MessageListener): void;
    removeMessageListener(listener: MessageListener): void;
    addCloseListener(listener: CloseListener): void;
    removeCloseListener(listener: CloseListener): void;
    start(): void;
    postMessage(message: DaemonPrivateBootstrap | DaemonBootstrapComplete): void;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === expected.length && actual.every(key => expected.includes(key));
}

function hasNoTransferredPorts(event: StructuralMessageEvent): boolean {
    return Array.isArray(event.ports) && event.ports.length === 0;
}

export function createDaemonPrivateBootstrap(
    localAuthToken: string,
    uiSessionToken: string
): DaemonPrivateBootstrap {
    if (!TOKEN_PATTERN.test(localAuthToken) || !TOKEN_PATTERN.test(uiSessionToken)) {
        throw new Error("daemon bootstrap capability was not a 256-bit lowercase hexadecimal value");
    }
    return {
        type: "private-bootstrap",
        version: DAEMON_BOOTSTRAP_VERSION,
        localAuthToken,
        uiSessionToken
    };
}

export function createDaemonBootstrapPortTransfer(): DaemonBootstrapPortTransfer {
    return { type: "private-bootstrap-port", version: DAEMON_BOOTSTRAP_VERSION };
}

export function createDaemonBootstrapComplete(): DaemonBootstrapComplete {
    return { type: "private-bootstrap-complete", version: DAEMON_BOOTSTRAP_VERSION };
}

/** Only this exact, fixed, non-secret object is accepted on the dedicated port. */
export function isDaemonBootstrapAccepted(value: unknown): value is DaemonBootstrapAccepted {
    return (
        isPlainRecord(value) &&
        hasExactKeys(value, ["type", "version"]) &&
        value.type === "private-bootstrap-accepted" &&
        value.version === DAEMON_BOOTSTRAP_VERSION
    );
}

/**
 * Complete the parent half of the private bootstrap handshake. The caller transfers
 * the peer port separately using the fixed transfer notice; every later protocol
 * message, including acknowledgements, stays on this dedicated port.
 *
 * `onAccepted` runs synchronously before the completion message is sent. The child
 * cannot start until it receives that completion message and closes its end; the
 * parent waits for the corresponding close event before resolving. The shell can
 * therefore safely reject any `ready` message observed before this callback.
 */
export function runDaemonPrivateBootstrapHandshake(
    transport: DaemonBootstrapTransport,
    localAuthToken: string,
    uiSessionToken: string,
    options: {
        timeoutMs?: number;
        timers?: BootstrapTimers;
        onAccepted?: () => void;
    } = {}
): Promise<void> {
    const timeoutMs = options.timeoutMs ?? DAEMON_BOOTSTRAP_TIMEOUT_MS;
    let privateMessage: DaemonPrivateBootstrap;
    try {
        privateMessage = createDaemonPrivateBootstrap(localAuthToken, uiSessionToken);
    } catch {
        try {
            transport.close();
        } catch {
            // The original bounded-input failure remains the useful fixed error.
        }
        return Promise.reject(new DaemonBootstrapHandshakeError("BOOTSTRAP_PORT_FAILED"));
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
        try {
            transport.close();
        } catch {
            // The port is already unusable, which is the desired fail-closed state.
        }
        return Promise.reject(new DaemonBootstrapHandshakeError("BOOTSTRAP_TIMEOUT"));
    }
    const timers = options.timers ?? defaultTimers;

    return new Promise((resolve, reject) => {
        let settled = false;
        let accepted = false;
        let timerArmed = false;
        let timerHandle: unknown;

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
                transport.removeMessageListener(onMessage);
            } catch {
                succeeded = false;
            }
            try {
                transport.removeCloseListener(onClose);
            } catch {
                succeeded = false;
            }
            try {
                transport.close();
            } catch {
                succeeded = false;
            }
            return succeeded;
        };

        const finishFailure = (code: DaemonBootstrapHandshakeErrorCode): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new DaemonBootstrapHandshakeError(code));
        };

        const finishSuccess = (): void => {
            if (settled) return;
            settled = true;
            if (!cleanup()) {
                reject(new DaemonBootstrapHandshakeError("BOOTSTRAP_PORT_FAILED"));
                return;
            }
            resolve();
        };

        function onMessage(event: StructuralMessageEvent): void {
            if (
                accepted ||
                !hasNoTransferredPorts(event) ||
                !isDaemonBootstrapAccepted(event.data)
            ) {
                finishFailure("BOOTSTRAP_ACK_INVALID");
                return;
            }
            accepted = true;
            try {
                options.onAccepted?.();
                transport.postMessage(createDaemonBootstrapComplete());
            } catch {
                finishFailure("BOOTSTRAP_PORT_FAILED");
            }
        }

        function onClose(): void {
            if (accepted) finishSuccess();
            else finishFailure("BOOTSTRAP_PORT_FAILED");
        }

        try {
            timerHandle = timers.set(() => finishFailure("BOOTSTRAP_TIMEOUT"), timeoutMs);
            timerArmed = true;
            transport.addMessageListener(onMessage);
            transport.addCloseListener(onClose);
            transport.start();
            transport.postMessage(privateMessage);
        } catch {
            finishFailure("BOOTSTRAP_PORT_FAILED");
        }
    });
}
