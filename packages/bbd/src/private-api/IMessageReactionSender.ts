import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";

/** The first reaction slice excludes emoji, groups, and ambiguous multipart targets. */
const CLASSIC_REACTION_TYPES = new Set([
    "love",
    "like",
    "dislike",
    "laugh",
    "emphasize",
    "question",
    "-love",
    "-like",
    "-dislike",
    "-laugh",
    "-emphasize",
    "-question"
]);
const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/;
const hasControlCharacter = (value: string): boolean =>
    Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);

/** How long a keyed (tempGuid) tapback replays its acknowledgement, like every other iMessage send. */
export const IMESSAGE_REACTION_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** The dedicated reaction command is disabled or disconnected; nothing was dispatched. */
export class IMessageReactionUnavailableError extends PrivateApiTransportError {
    readonly status = 503;
    readonly type = "imessage_reaction_unavailable";
    readonly retryable = true;

    constructor() {
        super("not_dispatched", "iMessage reactions are temporarily unavailable");
        this.name = "IMessageReactionUnavailableError";
    }
}

export interface IMessageReactionRequest {
    chatGuid: string;
    messageGuid: string;
    reactionType: string;
    partIndex: number;
    emoji?: string;
}

export interface IMessageReactionSender {
    isConnected(): boolean;
    sendReaction(input: IMessageReactionRequest): Promise<TransportResponse>;
}

/** A fixed-command view of the live Messages socket; never accepts a caller-selected action. */
export class HelperIMessageReactionSender implements IMessageReactionSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">) {
        this.#transport = transport;
    }

    isConnected(): boolean {
        return this.#transport.isConnected();
    }

    async sendReaction(input: IMessageReactionRequest): Promise<TransportResponse> {
        const validChat =
            typeof input.chatGuid === "string" &&
            ONE_TO_ONE_CHAT_GUID.test(input.chatGuid) &&
            !hasControlCharacter(input.chatGuid) &&
            Buffer.byteLength(input.chatGuid, "utf8") <= 1024 &&
            Buffer.from(input.chatGuid, "utf8").toString("utf8") === input.chatGuid;
        const validTarget =
            typeof input.messageGuid === "string" &&
            input.messageGuid.length > 0 &&
            input.messageGuid.trim() === input.messageGuid &&
            !hasControlCharacter(input.messageGuid) &&
            Buffer.byteLength(input.messageGuid, "utf8") <= 1024 &&
            Buffer.from(input.messageGuid, "utf8").toString("utf8") === input.messageGuid;
        if (
            !validChat ||
            !validTarget ||
            input.partIndex !== 0 ||
            !CLASSIC_REACTION_TYPES.has(input.reactionType) ||
            input.emoji !== undefined
        ) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage reaction input is invalid");
        }
        if (!this.#transport.isConnected()) throw new IMessageReactionUnavailableError();
        try {
            return await this.#transport.send({
                action: "send-narrow-reaction",
                data: {
                    chatGuid: input.chatGuid,
                    selectedMessageGuid: input.messageGuid,
                    partIndex: 0,
                    reactionType: input.reactionType
                }
            });
        } catch (error) {
            // The helper dropped between the check above and the write: nothing reached Messages.
            // The M1 group-target guard's refusal is a typed 400 of its own and passes through.
            if (
                error instanceof PrivateApiTransportError &&
                error.dispatchState === "not_dispatched" &&
                !(error instanceof PrivateApiGroupTargetRefusedError)
            ) {
                throw new IMessageReactionUnavailableError();
            }
            throw error;
        }
    }
}
