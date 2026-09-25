import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/;
const UNAVAILABLE_MESSAGE = "iMessage typing is temporarily unavailable";
const INVALID_TARGET_MESSAGE = "The iMessage typing target is invalid or unavailable";
const REJECTED_MESSAGE = "The iMessage typing command was rejected";
const UNKNOWN_MESSAGE = "The iMessage typing outcome is unknown";

/** A wire-safe one-to-one GUID; chat.db and the helper must separately prove existence. */
export function isValidIMessageTypingGuid(value: unknown): value is string {
    if (typeof value !== "string" || !ONE_TO_ONE_CHAT_GUID.test(value)) return false;
    const bytes = Buffer.from(value, "utf8");
    return bytes.length <= 1024 && bytes.toString("utf8") === value && !/\p{Cc}/u.test(value);
}

export class IMessageTypingInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_typing_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageTypingInvalidTargetError";
    }
}

export class IMessageTypingUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_typing_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageTypingUnavailableError";
    }
}

export class IMessageTypingRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_typing_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageTypingRejectedError";
    }
}

export class IMessageTypingOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_typing_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageTypingOutcomeUnknownError";
    }
}

export interface IMessageTypingSender {
    isConnected(): boolean;
    setTyping(chatGuid: string, active: boolean): Promise<void>;
}

/** Only two fixed actions can cross the authenticated helper socket. */
export class HelperIMessageTypingSender implements IMessageTypingSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async setTyping(chatGuid: string, active: boolean): Promise<void> {
        if (!isValidIMessageTypingGuid(chatGuid)) throw new IMessageTypingInvalidTargetError();
        if (!this.isConnected()) throw new IMessageTypingUnavailableError();

        try {
            const response = await this.#transport.send({
                action: active ? "start-typing" : "stop-typing",
                data: { chatGuid }
            }, 5_000);
            if (response.error) throw new IMessageTypingRejectedError();
        } catch (error) {
            if (error instanceof IMessageTypingRejectedError) throw error;
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageTypingUnavailableError();
            }
            // A written command may have run even when the acknowledgement was lost.
            throw new IMessageTypingOutcomeUnknownError();
        }
    }
}
