import { PrivateApiTransportError, type PrivateApiTransport, type TransportResponse } from "./PrivateApiTransport";

export const IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_FORMATTED_MAX_RANGES = 64;
export const IMESSAGE_FORMATTED_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const IMESSAGE_FORMATTED_STYLES = ["bold", "italic", "underline", "strikethrough"] as const;

export type IMessageFormattedStyle = (typeof IMESSAGE_FORMATTED_STYLES)[number];

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const HELPER_OUTCOME_UNKNOWN_ERROR = "formatted message dispatch outcome unknown";
const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";
const INVALID_TARGET_MESSAGE = "The formatted iMessage target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "Formatted iMessages are temporarily unavailable";
const REJECTED_MESSAGE = "The formatted iMessage send was rejected";
const UNKNOWN_MESSAGE = "The formatted iMessage send outcome is unknown";
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const STYLE_INDEX: ReadonlyMap<string, number> = new Map(
    IMESSAGE_FORMATTED_STYLES.map((style, index) => [style, index])
);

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

export function isValidIMessageFormattedChatGuid(value: unknown): value is string {
    return (
        typeof value === "string" &&
        ONE_TO_ONE_CHAT_GUID.test(value) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

export function isValidIMessageFormattedMessage(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        !hasDisallowedTextControl(value) &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES &&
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

export interface IMessageFormattedRange {
    start: number;
    length: number;
    styles: IMessageFormattedStyle[];
}

export function areValidIMessageFormattedRanges(
    message: string,
    textFormatting: unknown
): textFormatting is IMessageFormattedRange[] {
    if (
        !Array.isArray(textFormatting) ||
        textFormatting.length < 1 ||
        textFormatting.length > IMESSAGE_FORMATTED_MAX_RANGES
    ) {
        return false;
    }

    const boundaries = graphemeBoundaries(message);
    let previousEnd = 0;
    for (const candidate of textFormatting) {
        if (
            candidate === null ||
            typeof candidate !== "object" ||
            Array.isArray(candidate) ||
            Object.keys(candidate).sort().join(",") !== "length,start,styles"
        ) {
            return false;
        }

        const range = candidate as Record<string, unknown>;
        const start = range["start"];
        const length = range["length"];
        const styles = range["styles"];
        if (
            typeof start !== "number" ||
            !Number.isSafeInteger(start) ||
            start < previousEnd ||
            typeof length !== "number" ||
            !Number.isSafeInteger(length) ||
            length < 1 ||
            !Array.isArray(styles) ||
            styles.length < 1 ||
            styles.length > IMESSAGE_FORMATTED_STYLES.length
        ) {
            return false;
        }

        let previousStyleIndex = -1;
        for (const style of styles) {
            if (typeof style !== "string") return false;
            const styleIndex = STYLE_INDEX.get(style);
            if (styleIndex === undefined || styleIndex <= previousStyleIndex) return false;
            previousStyleIndex = styleIndex;
        }

        const end = start + length;
        if (!Number.isSafeInteger(end) || end > message.length || !boundaries.has(start) || !boundaries.has(end)) {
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
    const error = response.error;
    const extra = response.extra;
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
        extra["errorCode"] === HELPER_REJECTION_CODE
    );
}

export interface IMessageFormattedRequest {
    chatGuid: string;
    message: string;
    textFormatting: IMessageFormattedRange[];
}

export class IMessageFormattedInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_formatted_message_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageFormattedInvalidTargetError";
    }
}

/** Nothing was dispatched; a later user-initiated request may retry after the helper is live. */
export class IMessageFormattedUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_formatted_message_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageFormattedUnavailableError";
    }
}

/** The helper explicitly rejected the request without an ambiguous dispatch result. */
export class IMessageFormattedRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_formatted_message_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageFormattedRejectedError";
    }
}

/** The message may have been sent. Callers must reconcile instead of automatically retrying. */
export class IMessageFormattedOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_formatted_message_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageFormattedOutcomeUnknownError";
    }
}

export interface IMessageFormattedSender {
    isConnected(): boolean;
    sendFormatted(input: IMessageFormattedRequest): Promise<{ guid: string }>;
}

/** Fixed one-to-one formatting adapter. It never exposes the retired generic attributed-body send. */
export class HelperIMessageFormattedSender implements IMessageFormattedSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async sendFormatted(input: IMessageFormattedRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,message,textFormatting" ||
            !isValidIMessageFormattedChatGuid(input.chatGuid) ||
            !isValidIMessageFormattedMessage(input.message) ||
            !areValidIMessageFormattedRanges(input.message, input.textFormatting)
        ) {
            throw new IMessageFormattedInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageFormattedUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "send-narrow-formatted-message",
                    data: {
                        chatGuid: input.chatGuid,
                        message: input.message,
                        textFormatting: input.textFormatting.map(range => ({
                            start: range.start,
                            length: range.length,
                            styles: [...range.styles]
                        }))
                    }
                },
                5_000
            );
            if (Object.keys(response).join(",") === "error" && response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageFormattedOutcomeUnknownError();
            }
            if (isExactHelperRejection(response)) throw new IMessageFormattedRejectedError();
            if (
                Object.keys(response).sort().join(",") !== "identifier" ||
                !isValidAcknowledgement(response.identifier)
            ) {
                throw new IMessageFormattedOutcomeUnknownError();
            }
            return { guid: response.identifier };
        } catch (error) {
            if (
                error instanceof IMessageFormattedRejectedError ||
                error instanceof IMessageFormattedOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageFormattedUnavailableError();
            }
            throw new IMessageFormattedOutcomeUnknownError();
        }
    }
}
