import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import { matchesReviewedGroupGuidPrefix } from "./IMessageRestoredFeatures";

export const IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES = 256;
export const IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const HELPER_OUTCOME_UNKNOWN_ERROR = "group rename dispatch outcome unknown";

const hasControlCharacter = (value: string): boolean => /\p{Cc}/u.test(value);
const isRoundTripUtf8 = (value: string): boolean => Buffer.from(value, "utf8").toString("utf8") === value;

function isValidGroupGuid(value: unknown, acceptAnyGroupPrefix = false): value is string {
    return (
        typeof value === "string" &&
        matchesReviewedGroupGuidPrefix(value, acceptAnyGroupPrefix) &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= 1024 &&
        isRoundTripUtf8(value)
    );
}

function isValidGroupName(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        !hasControlCharacter(value) &&
        Buffer.byteLength(value, "utf8") <= IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES &&
        isRoundTripUtf8(value)
    );
}

export interface IMessageGroupRenameRequest {
    chatGuid: string;
    displayName: string;
}

export class IMessageGroupRenameInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_rename_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group rename target is invalid or unavailable");
        this.name = "IMessageGroupRenameInvalidTargetError";
    }
}

export class IMessageGroupRenameUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_rename_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group rename is temporarily unavailable");
        this.name = "IMessageGroupRenameUnavailableError";
    }
}

export class IMessageGroupRenameRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_rename_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group rename was rejected");
        this.name = "IMessageGroupRenameRejectedError";
    }
}

export class IMessageGroupRenameOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_rename_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group rename outcome is unknown");
        this.name = "IMessageGroupRenameOutcomeUnknownError";
    }
}

export interface IMessageGroupRenameSender {
    isConnected(): boolean;
    renameGroup(input: IMessageGroupRenameRequest): Promise<{ guid: string; displayName: string }>;
}

/** Fixed exact-group rename adapter. It never exposes the retired generic set-display-name action. */
export class HelperIMessageGroupRenameSender implements IMessageGroupRenameSender {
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

    async renameGroup(input: IMessageGroupRenameRequest): Promise<{ guid: string; displayName: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,displayName" ||
            !isValidGroupGuid(input.chatGuid, this.#acceptsAnyGroupPrefix()) ||
            !isValidGroupName(input.displayName)
        ) {
            throw new IMessageGroupRenameInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupRenameUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "rename-narrow-group",
                    data: { chatGuid: input.chatGuid, newName: input.displayName }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageGroupRenameOutcomeUnknownError();
            }
            if (response.error !== undefined) throw new IMessageGroupRenameRejectedError();
            if (response.identifier !== input.chatGuid || response.extra?.["displayName"] !== input.displayName) {
                throw new IMessageGroupRenameOutcomeUnknownError();
            }
            return { guid: response.identifier, displayName: input.displayName };
        } catch (error) {
            if (
                error instanceof IMessageGroupRenameRejectedError ||
                error instanceof IMessageGroupRenameOutcomeUnknownError
            ) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageGroupRenameInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupRenameUnavailableError();
            }
            throw new IMessageGroupRenameOutcomeUnknownError();
        }
    }
}
