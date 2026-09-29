import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const HELPER_OUTCOME_UNKNOWN_ERROR = "unsend dispatch outcome unknown";
const INVALID_TARGET_MESSAGE = "The iMessage unsend target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "iMessage unsend is temporarily unavailable";
const REJECTED_MESSAGE = "The iMessage unsend command was rejected";
const UNKNOWN_MESSAGE = "The iMessage unsend outcome is unknown";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

function isBoundedIdentifier(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

export interface IMessageUnsendRequest {
    chatGuid: string;
    messageGuid: string;
    partIndex: number;
}

export class IMessageUnsendInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_unsend_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageUnsendInvalidTargetError";
    }
}

/** Nothing was dispatched; a later request may retry after the helper becomes live. */
export class IMessageUnsendUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_unsend_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageUnsendUnavailableError";
    }
}

/** The helper definitely rejected the request before performing the mutation. */
export class IMessageUnsendRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_unsend_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageUnsendRejectedError";
    }
}

/** The mutation may have run. Callers must reconcile instead of automatically retrying. */
export class IMessageUnsendOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_unsend_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageUnsendOutcomeUnknownError";
    }
}

export interface IMessageUnsendSender {
    isConnected(): boolean;
    unsendMessage(input: IMessageUnsendRequest): Promise<{ guid: string }>;
}

/** Fixed, part-zero unsend adapter. It never exposes the retired generic helper action. */
export class HelperIMessageUnsendSender implements IMessageUnsendSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async unsendMessage(input: IMessageUnsendRequest): Promise<{ guid: string }> {
        const validChat =
            typeof input?.chatGuid === "string" &&
            ONE_TO_ONE_CHAT_GUID.test(input.chatGuid) &&
            !hasControlCharacter(input.chatGuid) &&
            Buffer.byteLength(input.chatGuid, "utf8") <= 1024 &&
            isRoundTripUtf8(input.chatGuid);
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,messageGuid,partIndex" ||
            !validChat ||
            !isBoundedIdentifier(input.messageGuid) ||
            input.partIndex !== 0
        ) {
            throw new IMessageUnsendInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageUnsendUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "unsend-narrow-message",
                    data: {
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid,
                        partIndex: 0
                    }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) throw new IMessageUnsendOutcomeUnknownError();
            if (response.error !== undefined) throw new IMessageUnsendRejectedError();
            if (response.identifier !== input.messageGuid) throw new IMessageUnsendOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (
                error instanceof IMessageUnsendRejectedError ||
                error instanceof IMessageUnsendOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageUnsendUnavailableError();
            }
            throw new IMessageUnsendOutcomeUnknownError();
        }
    }
}
