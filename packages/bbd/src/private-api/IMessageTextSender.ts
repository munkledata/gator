import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

export const IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const HELPER_NOT_DISPATCHED_ERROR = "plain message was not dispatched";
const HELPER_OUTCOME_UNKNOWN_ERROR = "plain message dispatch outcome unknown";
const INVALID_TARGET_MESSAGE = "The plain iMessage target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "Plain iMessage sending is temporarily unavailable";
const REJECTED_MESSAGE = "The plain iMessage send was rejected";
const UNKNOWN_MESSAGE = "The plain iMessage send outcome is unknown";

export function isValidIMessageTextChatGuid(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length <= 1024 &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        /^(?:iMessage|any);-;.+$/s.test(value) &&
        value.trim() === value &&
        !/\p{Cc}/u.test(value) &&
        Buffer.from(value, "utf8").toString("utf8") === value
    );
}

export function isValidIMessageTextMessage(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length <= IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES &&
        value.trim().length > 0 &&
        !value.includes("\ufffc") &&
        !Array.from(value).some(character => {
            const codePoint = character.codePointAt(0)!;
            return (
                (codePoint <= 0x1f && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
                (codePoint >= 0x7f && codePoint <= 0x9f)
            );
        }) &&
        Buffer.from(value, "utf8").toString("utf8") === value
    );
}

/** The fixed native constructor generates a UUID, never an optimistic client identity. */
export function isValidIMessageTextAcknowledgement(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isExactFailure(response: TransportResponse, state: "not_dispatched" | "outcome_unknown"): boolean {
    return (
        Object.keys(response).sort().join(",") === "error,extra" &&
        response.error === (state === "not_dispatched" ? HELPER_NOT_DISPATCHED_ERROR : HELPER_OUTCOME_UNKNOWN_ERROR) &&
        response.extra !== undefined &&
        Object.keys(response.extra).join(",") === "dispatchState" &&
        response.extra["dispatchState"] === state
    );
}

export interface IMessageTextRequest {
    chatGuid: string;
    message: string;
}

export class IMessageTextInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_plain_text_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageTextInvalidTargetError";
    }
}

/** No native invocation occurred; a later caller can try the same narrow route. */
export class IMessageTextUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_plain_text_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageTextUnavailableError";
    }
}

/** The authenticated helper proved it stopped before the native send selector. */
export class IMessageTextRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_plain_text_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageTextRejectedError";
    }
}

/** The native send may have run; callers must not resend or fall back to AppleScript. */
export class IMessageTextOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_plain_text_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageTextOutcomeUnknownError";
    }
}

export interface IMessageTextSender {
    isConnected(): boolean;
    sendText(input: IMessageTextRequest): Promise<{ guid: string }>;
}

/** One reviewed plain-message action; never the broad MessageSender transport or fallback. */
export class HelperIMessageTextSender implements IMessageTextSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async sendText(input: IMessageTextRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,message" ||
            !isValidIMessageTextChatGuid(input.chatGuid) ||
            !isValidIMessageTextMessage(input.message)
        ) {
            throw new IMessageTextInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageTextUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "send-narrow-plain-message",
                    data: { chatGuid: input.chatGuid, message: input.message }
                },
                5_000
            );
            if (isExactFailure(response, "not_dispatched")) throw new IMessageTextRejectedError();
            if (isExactFailure(response, "outcome_unknown")) throw new IMessageTextOutcomeUnknownError();
            if (
                Object.keys(response).join(",") !== "identifier" ||
                !isValidIMessageTextAcknowledgement(response.identifier)
            ) {
                throw new IMessageTextOutcomeUnknownError();
            }
            return { guid: response.identifier };
        } catch (error) {
            if (error instanceof IMessageTextRejectedError || error instanceof IMessageTextOutcomeUnknownError)
                throw error;
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageTextUnavailableError();
            }
            throw new IMessageTextOutcomeUnknownError();
        }
    }
}
