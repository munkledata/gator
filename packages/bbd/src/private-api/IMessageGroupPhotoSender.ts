import path from "node:path";
import { isExactIMessageChat, readChatRowOrThrow } from "../data/imessage/exactIMessageChat";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportResponse
} from "./PrivateApiTransport";
import { matchesReviewedGroupGuidPrefix } from "./IMessageRestoredFeatures";

export const IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const HELPER_OUTCOME_UNKNOWN_ERROR = "group photo dispatch outcome unknown";
const HELPER_REJECTION_CODE = "INVALID_HELPER_REQUEST";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

export function isValidIMessageGroupPhotoGuid(value: unknown, acceptAnyGroupPrefix = false): value is string {
    return (
        typeof value === "string" &&
        matchesReviewedGroupGuidPrefix(value, acceptAnyGroupPrefix) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

export interface IMessageGroupPhotoTargetReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
}

/** Reprove one exact Messages group and its unambiguous iMessage participant roster. */
export function assertExistingIMessageGroupPhotoTarget(
    reader: IMessageGroupPhotoTargetReader,
    chatGuid: string,
    acceptAnyGroupPrefix = false
): void {
    if (!isValidIMessageGroupPhotoGuid(chatGuid, acceptAnyGroupPrefix))
        throw new IMessageGroupPhotoInvalidTargetError();

    const chat = readChatRowOrThrow(reader, chatGuid, () => new IMessageGroupPhotoUnavailableError());
    if (!isExactIMessageChat(chat, chatGuid, "group")) {
        throw new IMessageGroupPhotoInvalidTargetError();
    }

    const rowId = chat.ROWID;
    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
        throw new IMessageGroupPhotoUnavailableError();
    }

    try {
        const participantRows = reader.getParticipants([rowId]).get(rowId);
        if (!Array.isArray(participantRows)) throw new IMessageGroupPhotoUnavailableError();
        const addresses = new Set<string>();
        for (const participant of participantRows) {
            const address = participant?.id;
            if (
                typeof address !== "string" ||
                address.length === 0 ||
                address.trim() !== address ||
                hasControlCharacter(address) ||
                Buffer.byteLength(address, "utf8") > 512 ||
                !isRoundTripUtf8(address) ||
                participant.service !== "iMessage" ||
                addresses.has(address)
            ) {
                throw new IMessageGroupPhotoUnavailableError();
            }
            addresses.add(address);
        }
        if (addresses.size < 2) throw new IMessageGroupPhotoUnavailableError();
    } catch (error) {
        if (error instanceof IMessageGroupPhotoUnavailableError) throw error;
        throw new IMessageGroupPhotoUnavailableError();
    }
}

function isValidStagedPhotoPath(value: unknown): value is string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        !path.isAbsolute(value) ||
        path.normalize(value) !== value ||
        hasControlCharacter(value) ||
        Buffer.byteLength(value, "utf8") > 4096 ||
        !isRoundTripUtf8(value)
    ) {
        return false;
    }
    if (path.basename(value) !== "group-icon.jpg" && path.basename(value) !== "group-icon.png") return false;
    return /^gator-icon-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
        path.basename(path.dirname(value))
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
        extra.errorCode === HELPER_REJECTION_CODE
    );
}

function isExactDispatchState(
    response: TransportResponse,
    dispatchState: "not_dispatched" | "outcome_unknown"
): boolean {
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
        Object.keys(extra).join(",") === "dispatchState" &&
        extra.dispatchState === dispatchState
    );
}

function isExactAcknowledgement(response: TransportResponse, chatGuid: string, operation: "set" | "remove"): boolean {
    return (
        Object.keys(response).sort().join(",") === "extra,identifier" &&
        response.identifier === chatGuid &&
        response.extra !== null &&
        typeof response.extra === "object" &&
        !Array.isArray(response.extra) &&
        Object.keys(response.extra).join(",") === "operation" &&
        response.extra.operation === operation
    );
}

export class IMessageGroupPhotoInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_photo_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group photo target is invalid or unavailable");
        this.name = "IMessageGroupPhotoInvalidTargetError";
    }
}

export class IMessageGroupPhotoUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_photo_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group photos are temporarily unavailable");
        this.name = "IMessageGroupPhotoUnavailableError";
    }
}

export class IMessageGroupPhotoRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_photo_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group photo change was rejected");
        this.name = "IMessageGroupPhotoRejectedError";
    }
}

export class IMessageGroupPhotoOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_photo_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group photo change outcome is unknown");
        this.name = "IMessageGroupPhotoOutcomeUnknownError";
    }
}

export interface IMessageGroupPhotoSender {
    isConnected(): boolean;
    setGroupPhoto(input: { chatGuid: string; filePath: string }): Promise<{ guid: string; operation: "set" }>;
    removeGroupPhoto(input: { chatGuid: string }): Promise<{ guid: string; operation: "remove" }>;
}

/** Fixed exact-group photo adapter. It never exposes the retired generic group mutation command. */
export class HelperIMessageGroupPhotoSender implements IMessageGroupPhotoSender {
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

    async setGroupPhoto(input: { chatGuid: string; filePath: string }): Promise<{ guid: string; operation: "set" }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,filePath" ||
            !isValidIMessageGroupPhotoGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidStagedPhotoPath(input.filePath)
        ) {
            throw new IMessageGroupPhotoInvalidTargetError();
        }
        return await this.#dispatch("set", input.chatGuid, { chatGuid: input.chatGuid, filePath: input.filePath });
    }

    async removeGroupPhoto(input: { chatGuid: string }): Promise<{ guid: string; operation: "remove" }> {
        if (
            input == null ||
            Object.keys(input).join(",") !== "chatGuid" ||
            !isValidIMessageGroupPhotoGuid(input.chatGuid, this.#acceptsAnyGroupPrefix())
        ) {
            throw new IMessageGroupPhotoInvalidTargetError();
        }
        return await this.#dispatch("remove", input.chatGuid, { chatGuid: input.chatGuid });
    }

    async #dispatch<Operation extends "set" | "remove">(
        operation: Operation,
        chatGuid: string,
        data: Record<string, unknown>
    ): Promise<{ guid: string; operation: Operation }> {
        if (!this.isConnected()) throw new IMessageGroupPhotoUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: operation === "set" ? "set-narrow-group-photo" : "remove-narrow-group-photo",
                    data
                },
                5_000
            );
            if (Object.keys(response).join(",") === "error" && response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageGroupPhotoOutcomeUnknownError();
            }
            if (isExactDispatchState(response, "not_dispatched")) {
                throw new IMessageGroupPhotoUnavailableError();
            }
            if (isExactDispatchState(response, "outcome_unknown")) {
                throw new IMessageGroupPhotoOutcomeUnknownError();
            }
            if (isExactHelperRejection(response)) throw new IMessageGroupPhotoRejectedError();
            if (!isExactAcknowledgement(response, chatGuid, operation)) {
                throw new IMessageGroupPhotoOutcomeUnknownError();
            }
            return { guid: chatGuid, operation };
        } catch (error) {
            if (
                error instanceof IMessageGroupPhotoRejectedError ||
                error instanceof IMessageGroupPhotoOutcomeUnknownError ||
                error instanceof IMessageGroupPhotoUnavailableError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageGroupPhotoInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupPhotoUnavailableError();
            }
            throw new IMessageGroupPhotoOutcomeUnknownError();
        }
    }
}
