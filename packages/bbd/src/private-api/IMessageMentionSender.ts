import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";
import { matchesReviewedGroupGuidPrefix } from "./IMessageRestoredFeatures";

export const IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES = 512;
export const IMESSAGE_MENTION_MAX_RANGES = 64;
export const IMESSAGE_MENTION_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const HELPER_OUTCOME_UNKNOWN_ERROR = "mention dispatch outcome unknown";
const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";
const INVALID_TARGET_MESSAGE = "The iMessage mention target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "iMessage mentions are temporarily unavailable";
const REJECTED_MESSAGE = "The iMessage mention send was rejected";
const UNKNOWN_MESSAGE = "The iMessage mention send outcome is unknown";
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;
const hasDisallowedTextControl = (value: string): boolean =>
    Array.from(value).some(character => {
        const codePoint = character.codePointAt(0)!;
        return (
            (codePoint <= 0x1f && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
            (codePoint >= 0x7f && codePoint <= 0x9f)
        );
    });

export function isValidIMessageMentionChatGuid(value: unknown, acceptAnyGroupPrefix = false): value is string {
    return (
        typeof value === "string" &&
        matchesReviewedGroupGuidPrefix(value, acceptAnyGroupPrefix) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

export function isValidIMessageMentionMessage(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        !hasDisallowedTextControl(value) &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
}

export function isValidIMessageMentionAddress(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
}

function graphemeBoundaries(message: string): Set<number> {
    const boundaries = new Set<number>([0, message.length]);
    for (const segment of GRAPHEME_SEGMENTER.segment(message)) {
        boundaries.add(segment.index);
        boundaries.add(segment.index + segment.segment.length);
    }
    return boundaries;
}

export interface IMessageMentionRange {
    start: number;
    length: number;
    address: string;
}

export function areValidIMessageMentionRanges(message: string, mentions: unknown): mentions is IMessageMentionRange[] {
    if (!Array.isArray(mentions) || mentions.length < 1 || mentions.length > IMESSAGE_MENTION_MAX_RANGES) {
        return false;
    }

    const boundaries = graphemeBoundaries(message);
    let previousEnd = 0;
    for (const mention of mentions) {
        if (
            mention === null ||
            typeof mention !== "object" ||
            Array.isArray(mention) ||
            Object.keys(mention).sort().join(",") !== "address,length,start"
        ) {
            return false;
        }
        const range = mention as Record<string, unknown>;
        const start = range["start"];
        const length = range["length"];
        if (
            typeof start !== "number" ||
            !Number.isSafeInteger(start) ||
            start < previousEnd ||
            typeof length !== "number" ||
            !Number.isSafeInteger(length) ||
            length < 1
        ) {
            return false;
        }
        const end = start + length;
        if (
            !Number.isSafeInteger(end) ||
            end > message.length ||
            !boundaries.has(start) ||
            !boundaries.has(end) ||
            message.slice(start, end).trim().length === 0 ||
            !isValidIMessageMentionAddress(range["address"])
        ) {
            return false;
        }
        previousEnd = end;
    }
    return true;
}

function isValidAcknowledgement(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.trim() === value &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

function isExactHelperRejection(response: TransportResponse): boolean {
    if (Object.keys(response).sort().join(",") !== "error,extra") return false;
    const error = response["error"];
    const extra = response["extra"];
    return (
        typeof error === "string" &&
        error.length > 0 &&
        error.trim() === error &&
        !hasControlCharacter(error) &&
        Buffer.byteLength(error, "utf8") <= 1024 &&
        isRoundTripUtf8(error) &&
        extra !== null &&
        typeof extra === "object" &&
        !Array.isArray(extra) &&
        Object.keys(extra).join(",") === "errorCode" &&
        (extra as Record<string, unknown>)["errorCode"] === HELPER_REJECTION_CODE
    );
}

export interface IMessageMentionRequest {
    chatGuid: string;
    message: string;
    mentions: IMessageMentionRange[];
}

export class IMessageMentionInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_mention_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageMentionInvalidTargetError";
    }
}

/** Nothing was dispatched; a later user-initiated request may retry after the helper is live. */
export class IMessageMentionUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_mention_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageMentionUnavailableError";
    }
}

/** The helper explicitly rejected the request without an ambiguous dispatch result. */
export class IMessageMentionRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_mention_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageMentionRejectedError";
    }
}

/** The message may have been sent. Callers must reconcile instead of automatically retrying. */
export class IMessageMentionOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_mention_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageMentionOutcomeUnknownError";
    }
}

export interface IMessageMentionSender {
    isConnected(): boolean;
    sendMention(input: IMessageMentionRequest): Promise<{ guid: string }>;
}

/** Fixed group-mention adapter. It never exposes the retired generic multipart command. */
export class HelperIMessageMentionSender implements IMessageMentionSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;
    /** `any;+;` only while the running helper accepts it (an FP-006 build); never with the pinned 49514a1. */
    readonly #acceptsAnyGroupPrefix: () => boolean;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        enabled: boolean,
        acceptsAnyGroupPrefix: () => boolean = () => false
    ) {
        this.#transport = transport;
        this.#enabled = enabled;
        this.#acceptsAnyGroupPrefix = acceptsAnyGroupPrefix;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async sendMention(input: IMessageMentionRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,mentions,message" ||
            !isValidIMessageMentionChatGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidIMessageMentionMessage(input.message) ||
            !areValidIMessageMentionRanges(input.message, input.mentions)
        ) {
            throw new IMessageMentionInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageMentionUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "send-narrow-mention",
                    data: {
                        chatGuid: input.chatGuid,
                        message: input.message,
                        mentions: input.mentions.map(mention => ({
                            start: mention.start,
                            length: mention.length,
                            address: mention.address
                        }))
                    }
                },
                5_000
            );
            if (Object.keys(response).join(",") === "error" && response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageMentionOutcomeUnknownError();
            }
            if (isExactHelperRejection(response)) throw new IMessageMentionRejectedError();
            if (
                Object.keys(response).sort().join(",") !== "identifier" ||
                !isValidAcknowledgement(response.identifier)
            ) {
                throw new IMessageMentionOutcomeUnknownError();
            }
            return { guid: response.identifier };
        } catch (error) {
            if (error instanceof IMessageMentionRejectedError || error instanceof IMessageMentionOutcomeUnknownError) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageMentionInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageMentionUnavailableError();
            }
            throw new IMessageMentionOutcomeUnknownError();
        }
    }
}
