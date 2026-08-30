/**
 * Fixed parent/daemon protocol used only when the Electron host is about to erase local data.
 * The random nonce binds a shutdown receipt to one request on one UtilityProcess generation.
 */
export const DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION = 1 as const;
export const DAEMON_PRIVACY_ERASE_SHUTDOWN_REQUEST_TYPE =
    "privacy-erase-shutdown" as const;
export const DAEMON_PRIVACY_ERASE_SHUTDOWN_RESULT_TYPE =
    "privacy-erase-shutdown-result" as const;

const PRIVACY_ERASE_NONCE_RE = /^[a-f0-9]{64}$/u;

export interface DaemonPrivacyEraseShutdownRequest {
    readonly type: typeof DAEMON_PRIVACY_ERASE_SHUTDOWN_REQUEST_TYPE;
    readonly version: typeof DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION;
    readonly nonce: string;
}

export interface DaemonPrivacyEraseShutdownResult {
    readonly type: typeof DAEMON_PRIVACY_ERASE_SHUTDOWN_RESULT_TYPE;
    readonly version: typeof DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION;
    readonly nonce: string;
    readonly outcome: "complete" | "failed";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === keys.length && actual.every(key => keys.includes(key));
}

function isPrivacyEraseNonce(value: unknown): value is string {
    return typeof value === "string" && PRIVACY_ERASE_NONCE_RE.test(value);
}

export function createDaemonPrivacyEraseShutdownRequest(
    nonce: string
): DaemonPrivacyEraseShutdownRequest {
    if (!isPrivacyEraseNonce(nonce)) throw new Error("daemon privacy shutdown nonce is invalid");
    return Object.freeze({
        type: DAEMON_PRIVACY_ERASE_SHUTDOWN_REQUEST_TYPE,
        version: DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION,
        nonce
    });
}

export function parseDaemonPrivacyEraseShutdownRequest(
    value: unknown
): DaemonPrivacyEraseShutdownRequest | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["type", "version", "nonce"]) ||
        value.type !== DAEMON_PRIVACY_ERASE_SHUTDOWN_REQUEST_TYPE ||
        value.version !== DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION ||
        !isPrivacyEraseNonce(value.nonce)
    ) {
        return undefined;
    }
    return {
        type: DAEMON_PRIVACY_ERASE_SHUTDOWN_REQUEST_TYPE,
        version: DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION,
        nonce: value.nonce
    };
}

export function createDaemonPrivacyEraseShutdownResult(
    nonce: string,
    outcome: DaemonPrivacyEraseShutdownResult["outcome"]
): DaemonPrivacyEraseShutdownResult {
    if (!isPrivacyEraseNonce(nonce)) throw new Error("daemon privacy shutdown nonce is invalid");
    return Object.freeze({
        type: DAEMON_PRIVACY_ERASE_SHUTDOWN_RESULT_TYPE,
        version: DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION,
        nonce,
        outcome
    });
}

export function parseDaemonPrivacyEraseShutdownResult(
    value: unknown
): DaemonPrivacyEraseShutdownResult | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["type", "version", "nonce", "outcome"]) ||
        value.type !== DAEMON_PRIVACY_ERASE_SHUTDOWN_RESULT_TYPE ||
        value.version !== DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION ||
        !isPrivacyEraseNonce(value.nonce) ||
        (value.outcome !== "complete" && value.outcome !== "failed")
    ) {
        return undefined;
    }
    return {
        type: DAEMON_PRIVACY_ERASE_SHUTDOWN_RESULT_TYPE,
        version: DAEMON_PRIVACY_ERASE_SHUTDOWN_VERSION,
        nonce: value.nonce,
        outcome: value.outcome
    };
}
