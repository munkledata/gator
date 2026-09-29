import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

const ANSWER_ACTION = "answer-narrow-facetime-call";
const LEAVE_ACTION = "leave-narrow-facetime-call";
const CONTROL_TIMEOUT_MS = 5_000;
const INVALID_REQUEST_ERROR = "invalid facetime call control helper request";
const ANSWER_UNAVAILABLE_ERROR = "facetime call answer unavailable";
const ANSWER_REJECTED_ERROR = "facetime call answer rejected";
const ANSWER_OUTCOME_UNKNOWN_ERROR = "facetime call answer outcome unknown";
const LEAVE_UNAVAILABLE_ERROR = "facetime call leave unavailable";
const LEAVE_REJECTED_ERROR = "facetime call leave rejected";
const LEAVE_OUTCOME_UNKNOWN_ERROR = "facetime call leave outcome unknown";
const NOT_DISPATCHED_STATE = "not_dispatched";
const OUTCOME_UNKNOWN_STATE = "outcome_unknown";
const CALL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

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

export function isCanonicalFaceTimeCallUuid(value: unknown): value is string {
    return typeof value === "string" && CALL_UUID_PATTERN.test(value);
}

abstract class FaceTimeCallControlError extends Error {
    abstract readonly status: 400 | 409 | 503;
    abstract readonly type: string;
    abstract readonly retryable: boolean;
}

export class FaceTimeCallAnswerInvalidRequestError extends FaceTimeCallControlError {
    readonly status = 400;
    readonly type = "facetime_call_answer_invalid";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call answer request is invalid");
        this.name = "FaceTimeCallAnswerInvalidRequestError";
    }
}

export class FaceTimeCallAnswerUnavailableError extends FaceTimeCallControlError {
    readonly status = 503;
    readonly type = "facetime_call_answer_unavailable";
    readonly retryable = true;

    constructor() {
        super("FaceTime call answer is temporarily unavailable");
        this.name = "FaceTimeCallAnswerUnavailableError";
    }
}

export class FaceTimeCallAnswerRejectedError extends FaceTimeCallControlError {
    readonly status = 409;
    readonly type = "facetime_call_answer_rejected";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call answer request was rejected");
        this.name = "FaceTimeCallAnswerRejectedError";
    }
}

export class FaceTimeCallAnswerOutcomeUnknownError extends FaceTimeCallControlError {
    readonly status = 409;
    readonly type = "facetime_call_answer_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call answer outcome is unknown");
        this.name = "FaceTimeCallAnswerOutcomeUnknownError";
    }
}

export class FaceTimeCallLeaveInvalidRequestError extends FaceTimeCallControlError {
    readonly status = 400;
    readonly type = "facetime_call_leave_invalid";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call leave request is invalid");
        this.name = "FaceTimeCallLeaveInvalidRequestError";
    }
}

export class FaceTimeCallLeaveUnavailableError extends FaceTimeCallControlError {
    readonly status = 503;
    readonly type = "facetime_call_leave_unavailable";
    readonly retryable = true;

    constructor() {
        super("FaceTime call leave is temporarily unavailable");
        this.name = "FaceTimeCallLeaveUnavailableError";
    }
}

export class FaceTimeCallLeaveRejectedError extends FaceTimeCallControlError {
    readonly status = 409;
    readonly type = "facetime_call_leave_rejected";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call leave request was rejected");
        this.name = "FaceTimeCallLeaveRejectedError";
    }
}

export class FaceTimeCallLeaveOutcomeUnknownError extends FaceTimeCallControlError {
    readonly status = 409;
    readonly type = "facetime_call_leave_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The FaceTime call leave outcome is unknown");
        this.name = "FaceTimeCallLeaveOutcomeUnknownError";
    }
}

interface ControlContract {
    action: typeof ANSWER_ACTION | typeof LEAVE_ACTION;
    unavailableError: string;
    rejectedError: string;
    outcomeUnknownError: string;
    invalid(): Error;
    unavailable(): Error;
    rejected(): Error;
    outcomeUnknown(): Error;
}

const ANSWER_CONTRACT: ControlContract = {
    action: ANSWER_ACTION,
    unavailableError: ANSWER_UNAVAILABLE_ERROR,
    rejectedError: ANSWER_REJECTED_ERROR,
    outcomeUnknownError: ANSWER_OUTCOME_UNKNOWN_ERROR,
    invalid: () => new FaceTimeCallAnswerInvalidRequestError(),
    unavailable: () => new FaceTimeCallAnswerUnavailableError(),
    rejected: () => new FaceTimeCallAnswerRejectedError(),
    outcomeUnknown: () => new FaceTimeCallAnswerOutcomeUnknownError()
};

const LEAVE_CONTRACT: ControlContract = {
    action: LEAVE_ACTION,
    unavailableError: LEAVE_UNAVAILABLE_ERROR,
    rejectedError: LEAVE_REJECTED_ERROR,
    outcomeUnknownError: LEAVE_OUTCOME_UNKNOWN_ERROR,
    invalid: () => new FaceTimeCallLeaveInvalidRequestError(),
    unavailable: () => new FaceTimeCallLeaveUnavailableError(),
    rejected: () => new FaceTimeCallLeaveRejectedError(),
    outcomeUnknown: () => new FaceTimeCallLeaveOutcomeUnknownError()
};

class HelperFaceTimeCallControl {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;
    readonly #contract: ControlContract;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        enabled: boolean,
        contract: ControlContract
    ) {
        this.#transport = transport;
        this.#enabled = enabled;
        this.#contract = contract;
    }

    isConnected(): boolean {
        if (!this.#enabled) return false;
        try {
            return this.#transport.isConnected();
        } catch {
            return false;
        }
    }

    async dispatch(input: { callUuid: string }): Promise<never> {
        if (
            !isPlainRecord(input) ||
            !hasExactKeys(input, ["callUuid"]) ||
            !isCanonicalFaceTimeCallUuid(input["callUuid"])
        ) {
            throw this.#contract.invalid();
        }
        if (!this.isConnected()) throw this.#contract.unavailable();

        let response: TransportResponse;
        try {
            response = await this.#transport.send(
                { action: this.#contract.action, data: { callUuid: input.callUuid } },
                CONTROL_TIMEOUT_MS
            );
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw this.#contract.unavailable();
            }
            throw this.#contract.outcomeUnknown();
        }

        try {
            if (isPlainRecord(response) && hasExactKeys(response, ["error", "extra"])) {
                const extra = response.extra;
                if (!isPlainRecord(extra) || !hasExactKeys(extra, ["dispatchState"])) {
                    throw this.#contract.outcomeUnknown();
                }
                const dispatchState = extra["dispatchState"];
                if (dispatchState === NOT_DISPATCHED_STATE) {
                    if (response.error === INVALID_REQUEST_ERROR || response.error === this.#contract.rejectedError) {
                        throw this.#contract.rejected();
                    }
                    if (response.error === this.#contract.unavailableError) {
                        throw this.#contract.unavailable();
                    }
                    throw this.#contract.outcomeUnknown();
                }
                if (dispatchState === OUTCOME_UNKNOWN_STATE && response.error === this.#contract.outcomeUnknownError) {
                    throw this.#contract.outcomeUnknown();
                }
                throw this.#contract.outcomeUnknown();
            }
            // Helper lineage 693647 has no proof-capable success acknowledgement. Even an
            // exact-looking data envelope is untrusted until a later artifact/protocol review.
            throw this.#contract.outcomeUnknown();
        } catch (error) {
            if (error instanceof FaceTimeCallControlError) throw error;
            throw this.#contract.outcomeUnknown();
        }
    }
}

export interface FaceTimeCallAnswerer {
    isConnected(): boolean;
    answerCall(input: { callUuid: string }): Promise<never>;
}

export class HelperFaceTimeCallAnswerer implements FaceTimeCallAnswerer {
    readonly #control: HelperFaceTimeCallControl;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#control = new HelperFaceTimeCallControl(transport, enabled, ANSWER_CONTRACT);
    }

    isConnected(): boolean {
        return this.#control.isConnected();
    }

    answerCall(input: { callUuid: string }): Promise<never> {
        return this.#control.dispatch(input);
    }
}

export interface FaceTimeCallLeaver {
    isConnected(): boolean;
    leaveCall(input: { callUuid: string }): Promise<never>;
}

export class HelperFaceTimeCallLeaver implements FaceTimeCallLeaver {
    readonly #control: HelperFaceTimeCallControl;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#control = new HelperFaceTimeCallControl(transport, enabled, LEAVE_CONTRACT);
    }

    isConnected(): boolean {
        return this.#control.isConnected();
    }

    leaveCall(input: { callUuid: string }): Promise<never> {
        return this.#control.dispatch(input);
    }
}
