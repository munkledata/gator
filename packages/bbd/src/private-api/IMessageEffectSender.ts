import { PrivateApiTransportError, type PrivateApiTransport } from "./PrivateApiTransport";

export const IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES = 64 * 1024;
export const IMESSAGE_EFFECT_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const IMESSAGE_EFFECT_IDS = [
    "com.apple.MobileSMS.expressivesend.impact",
    "com.apple.MobileSMS.expressivesend.loud",
    "com.apple.MobileSMS.expressivesend.gentle",
    "com.apple.MobileSMS.expressivesend.invisibleink",
    "com.apple.messages.effect.CKEchoEffect",
    "com.apple.messages.effect.CKSpotlightEffect",
    "com.apple.messages.effect.CKHappyBirthdayEffect",
    "com.apple.messages.effect.CKConfettiEffect",
    "com.apple.messages.effect.CKHeartEffect",
    "com.apple.messages.effect.CKLasersEffect",
    "com.apple.messages.effect.CKFireworksEffect",
    "com.apple.messages.effect.CKSparklesEffect"
] as const;

export type IMessageEffectId = (typeof IMESSAGE_EFFECT_IDS)[number];

const EFFECT_IDS = new Set<string>(IMESSAGE_EFFECT_IDS);
const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const HELPER_OUTCOME_UNKNOWN_ERROR = "effect dispatch outcome unknown";
const INVALID_TARGET_MESSAGE = "The iMessage effect target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "iMessage effects are temporarily unavailable";
const REJECTED_MESSAGE = "The iMessage effect send was rejected";
const UNKNOWN_MESSAGE = "The iMessage effect send outcome is unknown";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

function isValidChatGuid(value: unknown): value is string {
    return (
        typeof value === "string" &&
        ONE_TO_ONE_CHAT_GUID.test(value) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

function isValidMessage(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        !value.includes("\0") &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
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

export interface IMessageEffectRequest {
    chatGuid: string;
    message: string;
    effectId: IMessageEffectId;
}

export class IMessageEffectInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_effect_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageEffectInvalidTargetError";
    }
}

/** Nothing was dispatched; a later user-initiated request may try again after the helper is live. */
export class IMessageEffectUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_effect_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageEffectUnavailableError";
    }
}

/** The helper definitely rejected the request before dispatching the message. */
export class IMessageEffectRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_effect_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageEffectRejectedError";
    }
}

/** The message may have been sent. Callers must reconcile instead of automatically retrying. */
export class IMessageEffectOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_effect_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageEffectOutcomeUnknownError";
    }
}

export interface IMessageEffectSender {
    isConnected(): boolean;
    sendEffect(input: IMessageEffectRequest): Promise<{ guid: string }>;
}

/** Fixed expressive-send adapter. It never exposes the retired generic send-message command. */
export class HelperIMessageEffectSender implements IMessageEffectSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #enabled: boolean;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, enabled: boolean) {
        this.#transport = transport;
        this.#enabled = enabled;
    }

    isConnected(): boolean {
        return this.#enabled && this.#transport.isConnected();
    }

    async sendEffect(input: IMessageEffectRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,effectId,message" ||
            !isValidChatGuid(input.chatGuid) ||
            !isValidMessage(input.message) ||
            !EFFECT_IDS.has(input.effectId)
        ) {
            throw new IMessageEffectInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageEffectUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "send-narrow-effect",
                    data: {
                        chatGuid: input.chatGuid,
                        message: input.message,
                        effectId: input.effectId
                    }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) throw new IMessageEffectOutcomeUnknownError();
            if (response.error !== undefined) throw new IMessageEffectRejectedError();
            if (!isValidAcknowledgement(response.identifier)) throw new IMessageEffectOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (
                error instanceof IMessageEffectRejectedError ||
                error instanceof IMessageEffectOutcomeUnknownError
            ) {
                throw error;
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageEffectUnavailableError();
            }
            throw new IMessageEffectOutcomeUnknownError();
        }
    }
}
