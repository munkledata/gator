import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";
import { matchesReviewedGroupGuidPrefix } from "./IMessageRestoredFeatures";

const ONE_TO_ONE_CHAT_GUID = /^(?:iMessage|any);-;.+$/s;
const INVALID_TARGET_MESSAGE = "The iMessage remote-delete target is invalid or unavailable";
const UNAVAILABLE_MESSAGE = "iMessage remote deletion is temporarily unavailable";
const REJECTED_MESSAGE = "The iMessage remote-delete command was rejected";
const UNKNOWN_MESSAGE = "The iMessage remote-delete outcome is unknown";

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

export function isValidIMessageRemoteDeleteChatGuid(value: unknown, acceptAnyGroupPrefix = false): value is string {
    return (
        isBoundedIdentifier(value) &&
        (ONE_TO_ONE_CHAT_GUID.test(value) || matchesReviewedGroupGuidPrefix(value, acceptAnyGroupPrefix))
    );
}

export function isValidIMessageRemoteDeleteMessageGuid(value: unknown): value is string {
    return isBoundedIdentifier(value);
}

function hasExactDispatchState(
    response: TransportResponse,
    dispatchState: "not_dispatched" | "outcome_unknown"
): boolean {
    return (
        Object.keys(response).sort().join(",") === "error,extra" &&
        isBoundedIdentifier(response.error) &&
        response.extra !== undefined &&
        Object.keys(response.extra).join(",") === "dispatchState" &&
        response.extra["dispatchState"] === dispatchState
    );
}

function isExactDeleteAcknowledgement(response: TransportResponse, messageGuid: string): boolean {
    return (
        Object.keys(response).sort().join(",") === "data,identifier" &&
        response.identifier === messageGuid &&
        response.data !== undefined &&
        Object.keys(response.data).join(",") === "deleted" &&
        response.data["deleted"] === true
    );
}

export interface IMessageRemoteDeleteRequest {
    chatGuid: string;
    messageGuid: string;
}

export class IMessageRemoteDeleteInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_remote_delete_invalid_target";
    readonly retryable = false;

    constructor() {
        super(INVALID_TARGET_MESSAGE);
        this.name = "IMessageRemoteDeleteInvalidTargetError";
    }
}

/** No helper frame was dispatched. A later user-initiated request may try again. */
export class IMessageRemoteDeleteUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_remote_delete_unavailable";
    readonly retryable = true;

    constructor() {
        super(UNAVAILABLE_MESSAGE);
        this.name = "IMessageRemoteDeleteUnavailableError";
    }
}

/** The helper proved it rejected the request before invoking the destructive API. */
export class IMessageRemoteDeleteRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_remote_delete_rejected";
    readonly retryable = false;

    constructor() {
        super(REJECTED_MESSAGE);
        this.name = "IMessageRemoteDeleteRejectedError";
    }
}

/** The deletion may have run. Callers must reconcile instead of automatically retrying. */
export class IMessageRemoteDeleteOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_remote_delete_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super(UNKNOWN_MESSAGE);
        this.name = "IMessageRemoteDeleteOutcomeUnknownError";
    }
}

export interface IMessageRemoteDeleteSender {
    isConnected(): boolean;
    deleteMessage(input: IMessageRemoteDeleteRequest): Promise<{ guid: string }>;
}

/** Whole-message-only deletion adapter. It never exposes part or whole-chat deletion. */
export class HelperIMessageRemoteDeleteSender implements IMessageRemoteDeleteSender {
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

    async deleteMessage(input: IMessageRemoteDeleteRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,messageGuid" ||
            !isValidIMessageRemoteDeleteChatGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidIMessageRemoteDeleteMessageGuid(input.messageGuid)
        ) {
            throw new IMessageRemoteDeleteInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageRemoteDeleteUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "delete-narrow-whole-message",
                    data: {
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid
                    }
                },
                5_000
            );
            if (hasExactDispatchState(response, "not_dispatched")) {
                throw new IMessageRemoteDeleteRejectedError();
            }
            if (hasExactDispatchState(response, "outcome_unknown")) {
                throw new IMessageRemoteDeleteOutcomeUnknownError();
            }
            if (!isExactDeleteAcknowledgement(response, input.messageGuid)) {
                throw new IMessageRemoteDeleteOutcomeUnknownError();
            }
            return { guid: input.messageGuid };
        } catch (error) {
            if (
                error instanceof IMessageRemoteDeleteRejectedError ||
                error instanceof IMessageRemoteDeleteOutcomeUnknownError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageRemoteDeleteInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageRemoteDeleteUnavailableError();
            }
            throw new IMessageRemoteDeleteOutcomeUnknownError();
        }
    }
}
