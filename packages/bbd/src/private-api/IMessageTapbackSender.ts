import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    dispatchRestoredCommand,
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendOutcomeUnknownError,
    IMessageRestoredSendRejectedError,
    IMessageRestoredSendUnavailableError,
    isBoundedHelperString,
    isValidRestoredPartIndex,
    restoredChatKind,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/** FP-006 "send-narrow-tapback": tapbacks on any part, one-to-one or group, classic or emoji. */
const CLASSIC_TYPES = new Set(["love", "like", "dislike", "laugh", "emphasize", "question"]);
const EMOJI_MAX_UTF8_BYTES = 64;

export interface IMessageTapbackRequest {
    chatGuid: string;
    messageGuid: string;
    partIndex: number;
    reactionType: string;
    emoji?: string;
}

function isEmojiType(reactionType: string): boolean {
    return reactionType === "emoji" || reactionType === "-emoji";
}

function isClassicType(reactionType: string): boolean {
    return CLASSIC_TYPES.has(reactionType.startsWith("-") ? reactionType.slice(1) : reactionType);
}

/** Exactly one grapheme cluster, no controls, at most 64 UTF-8 bytes. */
export function isSingleTapbackEmoji(value: unknown): value is string {
    if (!isBoundedHelperString(value) || Buffer.byteLength(value, "utf8") > EMOJI_MAX_UTF8_BYTES) return false;
    const segments = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value));
    return segments.length === 1;
}

/**
 * The FP-006 switches one tapback needs. An empty list means the reviewed one-to-one, classic,
 * part-zero command already covers it and this sender is not used.
 */
export function tapbackFeaturesFor(input: {
    chatGuid: string;
    reactionType: string;
    partIndex?: number;
}): IMessageRestoredFeature[] {
    const features: IMessageRestoredFeature[] = [];
    if (restoredChatKind(input.chatGuid) === "group") features.push("supports_imessage_group_reactions");
    if (isEmojiType(input.reactionType)) features.push("supports_imessage_emoji_reactions");
    if ((input.partIndex ?? 0) > 0) features.push("supports_imessage_part_reactions");
    return features;
}

/** The exact FP-006 tapback input rules (shape aside), shared by the route and the sender. */
export function isValidTapbackInput(input: {
    chatGuid: unknown;
    messageGuid: unknown;
    partIndex?: unknown;
    reactionType: unknown;
    emoji?: unknown;
}): boolean {
    if (typeof input.reactionType !== "string") return false;
    const emoji = isEmojiType(input.reactionType);
    return (
        restoredChatKind(input.chatGuid) !== undefined &&
        isBoundedHelperString(input.messageGuid) &&
        isValidRestoredPartIndex(input.partIndex ?? 0) &&
        (emoji ? isSingleTapbackEmoji(input.emoji) : isClassicType(input.reactionType) && input.emoji === undefined)
    );
}

export interface IMessageTapbackSender {
    /** True when every switch this request needs is on (and it needs at least one). */
    canSend(input: { chatGuid: string; reactionType: string; partIndex?: number }): boolean;
    sendTapback(input: IMessageTapbackRequest): Promise<{ guid: string; chatGuid: string }>;
}

/** Fixed-command adapter; never accepts a caller-selected action. Dispatches at most once. */
export class HelperIMessageTapbackSender implements IMessageTapbackSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    canSend(input: { chatGuid: string; reactionType: string; partIndex?: number }): boolean {
        const features = tapbackFeaturesFor(input);
        return features.length > 0 && features.every(feature => this.#gate.isEnabled(feature));
    }

    async sendTapback(input: IMessageTapbackRequest): Promise<{ guid: string; chatGuid: string }> {
        const emoji = input?.reactionType !== undefined && isEmojiType(input.reactionType);
        const validShape =
            input != null &&
            Object.keys(input)
                .filter(key => key !== "emoji" || input.emoji !== undefined)
                .sort()
                .join(",") ===
                (emoji
                    ? "chatGuid,emoji,messageGuid,partIndex,reactionType"
                    : "chatGuid,messageGuid,partIndex,reactionType");
        if (!validShape || !isValidRestoredPartIndex(input.partIndex) || !isValidTapbackInput(input)) {
            throw new IMessageRestoredSendInvalidTargetError();
        }
        if (!this.canSend(input) || !this.#transport.isConnected()) {
            throw new IMessageRestoredSendUnavailableError();
        }
        const reply = await dispatchRestoredCommand(
            this.#transport,
            {
                action: "send-narrow-tapback",
                data: {
                    chatGuid: input.chatGuid,
                    selectedMessageGuid: input.messageGuid,
                    partIndex: input.partIndex,
                    reactionType: input.reactionType,
                    ...(emoji ? { reactionEmoji: input.emoji } : {})
                }
            },
            10_000,
            input.chatGuid,
            { forbiddenIdentifier: input.messageGuid }
        );
        if (reply.kind === "sent") return { guid: reply.identifier, chatGuid: reply.chatGuid };
        // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
        if (reply.kind === "invalid_target") throw new IMessageRestoredSendInvalidTargetError();
        // Typed answers the reaction route declares: 503 not sent (retryable), 409 refused (not sent),
        // and 409 outcome unknown, which may already have been sent and must never be retried.
        if (reply.kind === "unavailable") throw new IMessageRestoredSendUnavailableError();
        if (reply.kind === "refused") throw new IMessageRestoredSendRejectedError();
        throw new IMessageRestoredSendOutcomeUnknownError();
    }
}
