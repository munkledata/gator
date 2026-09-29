import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

export const FACETIME_CALL_START_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const FACETIME_CALL_START_ACTION = "start-narrow-facetime-call";
const FACETIME_CALL_START_TIMEOUT_MS = 5_000;
const HELPER_INVALID_REQUEST_ERROR = "invalid facetime call helper request";
const HELPER_UNAVAILABLE_ERROR = "facetime call start unavailable";
const HELPER_OUTCOME_UNKNOWN_ERROR = "facetime call start outcome unknown";
const HELPER_NOT_DISPATCHED_STATE = "not_dispatched";
const HELPER_OUTCOME_UNKNOWN_STATE = "outcome_unknown";
const EMAIL_MAX_BYTES = 254;
const EMAIL_LOCAL_MAX_BYTES = 64;
const EMAIL_DOMAIN_LABEL_MAX_BYTES = 63;
const EMAIL_LOCAL_PATTERN = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]+$/u;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;
const E164_PATTERN = /^\+[1-9][0-9]{1,14}$/u;

/** Nonsecret durable proof only; the target address and call media choice are never replay values. */
export const FACETIME_CALL_START_SUCCESS_MARKER = Object.freeze({ faceTimeCallStarted: true } as const);

const INVALID_MESSAGE = "The FaceTime call request is invalid";
const UNAVAILABLE_MESSAGE = "FaceTime call start is temporarily unavailable";
const REJECTED_MESSAGE = "The FaceTime call request was rejected";
const UNKNOWN_MESSAGE = "The FaceTime call start outcome is unknown";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    try {
        const prototype = Object.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
    } catch {
        return false;
    }
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    try {
        const ownKeys = Reflect.ownKeys(value);
        if (ownKeys.some(key => typeof key !== "string")) return false;
        const actual = (ownKeys as string[]).sort();
        const expected = [...keys].sort();
        return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
    } catch {
        return false;
    }
}

function isCanonicalEmail(value: string): boolean {
    if (
        value.length === 0 ||
        Buffer.byteLength(value, "utf8") > EMAIL_MAX_BYTES ||
        Buffer.from(value, "ascii").toString("ascii") !== value ||
        value !== value.toLowerCase()
    ) {
        return false;
    }

    const parts = value.split("@");
    if (parts.length !== 2) return false;
    const [local, domain] = parts;
    if (
        !local ||
        !domain ||
        Buffer.byteLength(local, "ascii") > EMAIL_LOCAL_MAX_BYTES ||
        local.startsWith(".") ||
        local.endsWith(".") ||
        local.includes("..") ||
        !EMAIL_LOCAL_PATTERN.test(local)
    ) {
        return false;
    }

    const labels = domain.split(".");
    return (
        labels.length >= 2 &&
        labels.every(
            label =>
                label.length > 0 &&
                Buffer.byteLength(label, "ascii") <= EMAIL_DOMAIN_LABEL_MAX_BYTES &&
                EMAIL_DOMAIN_LABEL_PATTERN.test(label)
        )
    );
}

/** The exact address grammar shared with the source-reviewed narrow FaceTime helper. */
export function isCanonicalFaceTimeCallAddress(value: unknown): value is string {
    return typeof value === "string" && (E164_PATTERN.test(value) || isCanonicalEmail(value));
}

export function isFaceTimeCallStartSuccessMarker(value: unknown): value is typeof FACETIME_CALL_START_SUCCESS_MARKER {
    if (!isPlainRecord(value) || !hasExactKeys(value, ["faceTimeCallStarted"])) return false;
    try {
        const descriptor = Object.getOwnPropertyDescriptor(value, "faceTimeCallStarted");
        return descriptor?.enumerable === true && "value" in descriptor && descriptor.value === true;
    } catch {
        return false;
    }
}

export class FaceTimeCallStartInvalidRequestError extends Error {
    readonly status = 400;
    readonly type = "facetime_call_start_invalid";
    readonly retryable = false;

    constructor() {
        super(INVALID_MESSAGE);
        this.name = "FaceTimeCallStartInvalidRequestError";
    }
}

/** Nothing reached an authenticated FaceTime helper, so a later explicit user action may retry. */
export class FaceTimeCallStartUnavailableError extends Error {
    readonly status = 503;
    readonly type = "facetime_call_start_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "FaceTimeCallStartUnavailableError";
    }
}

/** The helper rejected the fixed request before the private call mutation. */
export class FaceTimeCallStartRejectedError extends Error {
    readonly status = 409;
    readonly type = "facetime_call_start_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "FaceTimeCallStartRejectedError";
    }
}

/** The call may have started; callers must not retry automatically. */
export class FaceTimeCallStartOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "facetime_call_start_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "FaceTimeCallStartOutcomeUnknownError";
    }
}

export interface FaceTimeCallStarter {
    isConnected(): boolean;
    startCall(input: { address: string; video: boolean }): Promise<{ started: true }>;
}

/** One target, one media choice, and no alias, group, event, answer, or leave authority. */
export class HelperFaceTimeCallStarter implements FaceTimeCallStarter {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        if (!this.#enabled) return false;
        try {
            return this.#transport.isConnected();
        } catch {
            return false;
        }
    }

    async startCall(input: { address: string; video: boolean }): Promise<{ started: true }> {
        if (
            !isPlainRecord(input) ||
            !hasExactKeys(input, ["address", "video"]) ||
            !isCanonicalFaceTimeCallAddress(input["address"]) ||
            typeof input["video"] !== "boolean"
        ) {
            throw new FaceTimeCallStartInvalidRequestError();
        }
        if (!this.isConnected()) throw new FaceTimeCallStartUnavailableError();

        let response: TransportResponse;
        try {
            response = await this.#transport.send(
                {
                    action: FACETIME_CALL_START_ACTION,
                    data: { address: input.address, video: input.video }
                },
                FACETIME_CALL_START_TIMEOUT_MS
            );
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new FaceTimeCallStartUnavailableError();
            }
            throw new FaceTimeCallStartOutcomeUnknownError();
        }

        try {
            if (isPlainRecord(response) && hasExactKeys(response, ["error", "extra"])) {
                const extra = response.extra;
                if (!isPlainRecord(extra) || !hasExactKeys(extra, ["dispatchState"])) {
                    throw new FaceTimeCallStartOutcomeUnknownError();
                }
                const dispatchState = extra["dispatchState"];
                if (dispatchState === HELPER_NOT_DISPATCHED_STATE) {
                    if (response.error === HELPER_INVALID_REQUEST_ERROR) {
                        throw new FaceTimeCallStartRejectedError();
                    }
                    if (response.error === HELPER_UNAVAILABLE_ERROR) {
                        throw new FaceTimeCallStartUnavailableError();
                    }
                    throw new FaceTimeCallStartOutcomeUnknownError();
                }
                if (dispatchState === HELPER_OUTCOME_UNKNOWN_STATE && response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                    throw new FaceTimeCallStartOutcomeUnknownError();
                }
                throw new FaceTimeCallStartOutcomeUnknownError();
            }
            if (
                !isPlainRecord(response) ||
                !hasExactKeys(response, ["data"]) ||
                !isPlainRecord(response.data) ||
                !hasExactKeys(response.data, ["started"]) ||
                response.data["started"] !== true
            ) {
                throw new FaceTimeCallStartOutcomeUnknownError();
            }
            return { started: true };
        } catch (error) {
            if (
                error instanceof FaceTimeCallStartUnavailableError ||
                error instanceof FaceTimeCallStartRejectedError ||
                error instanceof FaceTimeCallStartOutcomeUnknownError
            ) {
                throw error;
            }
            throw new FaceTimeCallStartOutcomeUnknownError();
        }
    }
}
