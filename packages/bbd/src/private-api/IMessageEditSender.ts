import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

export const IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES = 64 * 1024;

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const HELPER_OUTCOME_UNKNOWN_ERROR = "edit dispatch outcome unknown";
const INVALID_TARGET_MESSAGE = "The iMessage edit target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "iMessage editing is temporarily unavailable";
const REJECTED_MESSAGE = "The iMessage edit command was rejected";
const UNKNOWN_MESSAGE = "The iMessage edit outcome is unknown";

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

export interface IMessageEditRequest {
    chatGuid: string;
    messageGuid: string;
    partIndex: number;
    editedText: string;
}

export class IMessageEditInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_edit_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageEditInvalidTargetError";
    }
}

/** Nothing was dispatched; a later request may retry after the helper becomes live. */
export class IMessageEditUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_edit_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageEditUnavailableError";
    }
}

/** The helper definitely rejected the request before performing the mutation. */
export class IMessageEditRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_edit_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageEditRejectedError";
    }
}

/** The mutation may have run. Callers must reconcile instead of automatically retrying. */
export class IMessageEditOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_edit_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageEditOutcomeUnknownError";
    }
}

export interface IMessageEditSender {
    isConnected(): boolean;
    editMessage(input: IMessageEditRequest): Promise<{ guid: string }>;
}

/** Fixed, part-zero edit adapter. It never exposes the retired generic helper action. */
export class HelperIMessageEditSender implements IMessageEditSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async editMessage(input: IMessageEditRequest): Promise<{ guid: string }> {
        const validChat =
            typeof input?.chatGuid === "string" &&
            ONE_TO_ONE_CHAT_GUID.test(input.chatGuid) &&
            !hasControlCharacter(input.chatGuid) &&
            Buffer.byteLength(input.chatGuid, "utf8") <= 1024 &&
            isRoundTripUtf8(input.chatGuid);
        const validText =
            typeof input?.editedText === "string" &&
            input.editedText.trim().length > 0 &&
            !input.editedText.includes("\0") &&
            Buffer.byteLength(input.editedText, "utf8") <= IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES &&
            isRoundTripUtf8(input.editedText);
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,editedText,messageGuid,partIndex" ||
            !validChat ||
            !isBoundedIdentifier(input.messageGuid) ||
            input.partIndex !== 0 ||
            !validText
        ) {
            throw new IMessageEditInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageEditUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "edit-narrow-message",
                    data: {
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid,
                        editedMessage: input.editedText,
                        // This compatibility string is not caller-controlled. Keeping it identical
                        // to the admitted edit prevents a second, wider content channel.
                        backwardsCompatibilityMessage: input.editedText,
                        partIndex: 0
                    }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) throw new IMessageEditOutcomeUnknownError();
            if (response.error !== undefined) throw new IMessageEditRejectedError();
            if (response.identifier !== input.messageGuid) throw new IMessageEditOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (
                error instanceof IMessageEditRejectedError ||
                error instanceof IMessageEditOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageEditUnavailableError();
            }
            // The frame was written, or an injected transport did not prove otherwise.
            throw new IMessageEditOutcomeUnknownError();
        }
    }
}
