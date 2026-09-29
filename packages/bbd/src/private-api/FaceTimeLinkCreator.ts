import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

export const FACETIME_LINK_MAX_UTF8_BYTES = 2_048;
export const FACETIME_LINK_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const FACETIME_LINK_ACTION = "create-narrow-facetime-link";
const FACETIME_LINK_TIMEOUT_MS = 5_000;
const HELPER_INVALID_REQUEST_ERROR = "invalid facetime link helper request";
const HELPER_UNAVAILABLE_ERROR = "facetime link creation unavailable";
const HELPER_OUTCOME_UNKNOWN_ERROR = "facetime link creation outcome unknown";
const HELPER_NOT_DISPATCHED_STATE = "not_dispatched";
const HELPER_OUTCOME_UNKNOWN_STATE = "outcome_unknown";
const FACETIME_LINK_PSEUDONYM_BYTES = 16;
const FACETIME_LINK_PUBLIC_KEY_BYTES = 32;

/** Nonsecret durable proof that a link was created; the bearer URL must never enter the replay store. */
export const FACETIME_LINK_SUCCESS_MARKER = Object.freeze({ faceTimeLinkCreated: true } as const);

const INVALID_MESSAGE = "The FaceTime link request is invalid";
const UNAVAILABLE_MESSAGE = "FaceTime link creation is temporarily unavailable";
const REJECTED_MESSAGE = "The FaceTime link request was rejected";
const UNKNOWN_MESSAGE = "The FaceTime link creation outcome is unknown";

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

function isCanonicalBase64UrlToken(value: string, decodedBytes: number): boolean {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
    const decoded = Buffer.from(value, "base64url");
    return decoded.length === decodedBytes && decoded.toString("base64url") === value;
}

export function isFaceTimeLinkSuccessMarker(value: unknown): value is typeof FACETIME_LINK_SUCCESS_MARKER {
    if (!isPlainRecord(value) || !hasExactKeys(value, ["faceTimeLinkCreated"])) return false;
    try {
        const descriptor = Object.getOwnPropertyDescriptor(value, "faceTimeLinkCreated");
        return descriptor?.enumerable === true && "value" in descriptor && descriptor.value === true;
    } catch {
        return false;
    }
}

/** A bounded, canonical Apple FaceTime HTTPS join URL with the exact v1 join fragment. */
export function isFaceTimeJoinUrl(value: unknown): value is string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.trim() !== value ||
        /\p{Cc}/u.test(value) ||
        Buffer.byteLength(value, "utf8") > FACETIME_LINK_MAX_UTF8_BYTES ||
        Buffer.from(value, "utf8").toString("utf8") !== value
    ) {
        return false;
    }

    try {
        const parsed = new URL(value);
        const fragment = /^#v=1&p=([A-Za-z0-9_-]+)&k=([A-Za-z0-9_-]+)$/.exec(parsed.hash);
        return (
            parsed.href === value &&
            parsed.protocol === "https:" &&
            parsed.origin === "https://facetime.apple.com" &&
            parsed.host === "facetime.apple.com" &&
            parsed.hostname === "facetime.apple.com" &&
            parsed.port === "" &&
            parsed.username === "" &&
            parsed.password === "" &&
            parsed.pathname === "/join" &&
            parsed.search === "" &&
            fragment !== null &&
            isCanonicalBase64UrlToken(fragment[1]!, FACETIME_LINK_PSEUDONYM_BYTES) &&
            isCanonicalBase64UrlToken(fragment[2]!, FACETIME_LINK_PUBLIC_KEY_BYTES)
        );
    } catch {
        return false;
    }
}

export class FaceTimeLinkInvalidRequestError extends Error {
    readonly status = 400;
    readonly type = "facetime_link_invalid";
    readonly retryable = false;

    constructor() {
        super(INVALID_MESSAGE);
        this.name = "FaceTimeLinkInvalidRequestError";
    }
}

/** No request reached an authenticated FaceTime helper, so a later user action may retry. */
export class FaceTimeLinkUnavailableError extends Error {
    readonly status = 503;
    readonly type = "facetime_link_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "FaceTimeLinkUnavailableError";
    }
}

/** The helper explicitly refused the request without claiming that it created a link. */
export class FaceTimeLinkRejectedError extends Error {
    readonly status = 409;
    readonly type = "facetime_link_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "FaceTimeLinkRejectedError";
    }
}

/** A link may have been created. Callers must retain the idempotency tombstone and never retry automatically. */
export class FaceTimeLinkOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "facetime_link_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "FaceTimeLinkOutcomeUnknownError";
    }
}

export interface FaceTimeLinkCreator {
    isConnected(): boolean;
    createLink(input: Record<string, never>): Promise<{ link: string }>;
}

/** Fixed plain-link adapter. It never exposes invitees, call binding, dialing, or FaceTime events. */
export class HelperFaceTimeLinkCreator implements FaceTimeLinkCreator {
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

    async createLink(input: Record<string, never>): Promise<{ link: string }> {
        if (!isPlainRecord(input) || !hasExactKeys(input, [])) {
            throw new FaceTimeLinkInvalidRequestError();
        }
        if (!this.isConnected()) throw new FaceTimeLinkUnavailableError();

        let response: TransportResponse;
        try {
            response = await this.#transport.send({ action: FACETIME_LINK_ACTION, data: {} }, FACETIME_LINK_TIMEOUT_MS);
        } catch (error) {
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new FaceTimeLinkUnavailableError();
            }
            throw new FaceTimeLinkOutcomeUnknownError();
        }

        try {
            if (isPlainRecord(response) && hasExactKeys(response, ["error", "extra"])) {
                const extra = response.extra;
                if (!isPlainRecord(extra) || !hasExactKeys(extra, ["dispatchState"])) {
                    throw new FaceTimeLinkOutcomeUnknownError();
                }
                const dispatchState = extra["dispatchState"];
                if (dispatchState === HELPER_NOT_DISPATCHED_STATE) {
                    if (response.error === HELPER_INVALID_REQUEST_ERROR) throw new FaceTimeLinkRejectedError();
                    if (response.error === HELPER_UNAVAILABLE_ERROR) throw new FaceTimeLinkUnavailableError();
                    throw new FaceTimeLinkOutcomeUnknownError();
                }
                if (dispatchState === HELPER_OUTCOME_UNKNOWN_STATE && response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                    throw new FaceTimeLinkOutcomeUnknownError();
                }
                throw new FaceTimeLinkOutcomeUnknownError();
            }
            if (!isPlainRecord(response) || !hasExactKeys(response, ["data"])) {
                throw new FaceTimeLinkOutcomeUnknownError();
            }
            const data = response.data;
            if (!isPlainRecord(data) || !hasExactKeys(data, ["link"]) || !isFaceTimeJoinUrl(data["link"])) {
                throw new FaceTimeLinkOutcomeUnknownError();
            }
            return { link: data["link"] };
        } catch (error) {
            if (
                error instanceof FaceTimeLinkUnavailableError ||
                error instanceof FaceTimeLinkRejectedError ||
                error instanceof FaceTimeLinkOutcomeUnknownError
            ) {
                throw error;
            }
            throw new FaceTimeLinkOutcomeUnknownError();
        }
    }
}
