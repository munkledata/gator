import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/;
const UNAVAILABLE_MESSAGE = "iMessage read state is temporarily unavailable";
const INVALID_TARGET_MESSAGE = "The iMessage read-state target is invalid or unavailable";
const REJECTED_MESSAGE = "The iMessage read-state command was rejected";
const UNKNOWN_MESSAGE = "The iMessage read-state outcome is unknown";
// The pinned helper emits this only after invoking the mutation and then failing its readback.
// Treating it as a definite rejection could invite a duplicate mutation after an uncertain result.
const HELPER_OUTCOME_UNKNOWN_ERROR = "Read-state was not confirmed";

/** A wire-safe one-to-one GUID; chat.db and the helper must separately prove existence. */
export function isValidIMessageReadStateGuid(value: unknown): value is string {
    if (typeof value !== "string" || !ONE_TO_ONE_CHAT_GUID.test(value)) return false;
    const bytes = Buffer.from(value, "utf8");
    return bytes.length <= 1024 && bytes.toString("utf8") === value && !/\p{Cc}/u.test(value);
}

export class IMessageReadStateInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_read_state_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageReadStateInvalidTargetError";
    }
}

export class IMessageReadStateUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_read_state_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageReadStateUnavailableError";
    }
}

export class IMessageReadStateRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_read_state_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageReadStateRejectedError";
    }
}

export class IMessageReadStateOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_read_state_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageReadStateOutcomeUnknownError";
    }
}

export interface IMessageReadStateSender {
    isConnected(): boolean;
    setReadState(chatGuid: string, read: boolean): Promise<void>;
}

/** Only the two fixed read-state actions can cross the authenticated helper socket. */
export class HelperIMessageReadStateSender implements IMessageReadStateSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async setReadState(chatGuid: string, read: boolean): Promise<void> {
        if (!isValidIMessageReadStateGuid(chatGuid)) throw new IMessageReadStateInvalidTargetError();
        if (!this.isConnected()) throw new IMessageReadStateUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: read ? "mark-chat-read" : "mark-chat-unread",
                    data: { chatGuid }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageReadStateOutcomeUnknownError();
            }
            if (response.error !== undefined) throw new IMessageReadStateRejectedError();
        } catch (error) {
            if (
                error instanceof IMessageReadStateRejectedError ||
                error instanceof IMessageReadStateOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageReadStateUnavailableError();
            }
            // A written command may have changed Messages even when its acknowledgement was lost.
            throw new IMessageReadStateOutcomeUnknownError();
        }
    }
}
