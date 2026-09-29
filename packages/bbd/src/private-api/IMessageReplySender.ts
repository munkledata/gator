import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

export const IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_REPLY_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const hasControlCharacter = (value: string): boolean =>
    Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

export interface IMessageReplyRequest {
    chatGuid: string;
    messageGuid: string;
    partIndex: number;
    text: string;
}

/** The dedicated reply command is disabled or disconnected; nothing was dispatched. */
export class IMessageReplyUnavailableError extends PrivateApiTransportError {
    readonly status = 503;
    readonly type = "imessage_reply_unavailable";
    readonly retryable = true;

    constructor() {
        super("not_dispatched", "iMessage replies are temporarily unavailable");
        this.name = "IMessageReplyUnavailableError";
    }
}

/** Fixed existing-chat reply command; callers cannot select a helper action or rich-message options. */
export interface IMessageReplySender {
    isConnected(): boolean;
    sendReply(input: IMessageReplyRequest): Promise<TransportResponse>;
}

/** Validates the complete narrow request before invoking the dedicated helper action. */
export class HelperIMessageReplySender implements IMessageReplySender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">) {
        this.#transport = transport;
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendReply(input: IMessageReplyRequest): Promise<TransportResponse> {
        const invalid = () => new PrivateApiTransportError("not_dispatched", "iMessage reply input is invalid");
        const validChat =
            typeof input?.chatGuid === "string" &&
            ONE_TO_ONE_CHAT_GUID.test(input.chatGuid) &&
            !hasControlCharacter(input.chatGuid) &&
            Buffer.byteLength(input.chatGuid, "utf8") <= 1024 &&
            isRoundTripUtf8(input.chatGuid);
        const validTarget =
            typeof input?.messageGuid === "string" &&
            input.messageGuid.length > 0 &&
            input.messageGuid.trim() === input.messageGuid &&
            !hasControlCharacter(input.messageGuid) &&
            Buffer.byteLength(input.messageGuid, "utf8") <= 1024 &&
            isRoundTripUtf8(input.messageGuid);
        const validText =
            typeof input?.text === "string" &&
            input.text.trim().length > 0 &&
            !input.text.includes("\0") &&
            Buffer.byteLength(input.text, "utf8") <= IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES &&
            isRoundTripUtf8(input.text);
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,messageGuid,partIndex,text" ||
            !validChat ||
            !validTarget ||
            input.partIndex !== 0 ||
            !validText
        ) {
            throw invalid();
        }
        if (!this.#transport.isConnected()) throw new IMessageReplyUnavailableError();
        return this.#transport.send({
            action: "send-narrow-reply",
            data: {
                chatGuid: input.chatGuid,
                selectedMessageGuid: input.messageGuid,
                partIndex: 0,
                message: input.text
            }
        });
    }
}
