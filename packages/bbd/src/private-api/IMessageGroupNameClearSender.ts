import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import { restoredChatKind, type IMessageRestoredFeatureGate } from "./IMessageRestoredFeatures";

/** The helper's fixed reply when it tried to clear the name but cannot prove the result. */
const HELPER_OUTCOME_UNKNOWN_ERROR = "group name clear dispatch outcome unknown";

export interface IMessageGroupNameClearRequest {
    chatGuid: string;
}

export class IMessageGroupNameClearInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_group_name_clear_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage group name-removal target is invalid or unavailable");
        this.name = "IMessageGroupNameClearInvalidTargetError";
    }
}

export class IMessageGroupNameClearUnavailableError extends Error {
    readonly status = 503;
    readonly type = "imessage_group_name_clear_unavailable";
    readonly retryable = true;

    constructor() {
        super("iMessage group name removal is temporarily unavailable");
        this.name = "IMessageGroupNameClearUnavailableError";
    }
}

export class IMessageGroupNameClearRejectedError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_name_clear_rejected";
    readonly retryable = false;

    constructor() {
        super("The iMessage group name removal was rejected");
        this.name = "IMessageGroupNameClearRejectedError";
    }
}

export class IMessageGroupNameClearOutcomeUnknownError extends Error {
    readonly status = 409;
    readonly type = "imessage_group_name_clear_outcome_unknown";
    readonly retryable = false;

    constructor() {
        super("The iMessage group name removal outcome is unknown");
        this.name = "IMessageGroupNameClearOutcomeUnknownError";
    }
}

/**
 * FP-006 "clear-narrow-group-name": remove one exact existing iMessage group's name. The helper
 * answers `{identifier: <the requested group>}` once the name reads back as cleared (also when the
 * group already had no name), a refusal `{error}` when it did nothing, or the fixed
 * "group name clear dispatch outcome unknown" after it tried. It is a separate command, so a blank
 * or malformed rename can never be read as a request to clear a name.
 */
export interface IMessageGroupNameClearSender {
    isConnected(): boolean;
    clearGroupName(input: IMessageGroupNameClearRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupNameClearSender implements IMessageGroupNameClearSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_name_clear") && this.#transport.isConnected();
    }

    async clearGroupName(input: IMessageGroupNameClearRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).join(",") !== "chatGuid" ||
            restoredChatKind(input.chatGuid) !== "group"
        ) {
            throw new IMessageGroupNameClearInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageGroupNameClearUnavailableError();

        try {
            const response = await this.#transport.send(
                { action: "clear-narrow-group-name", data: { chatGuid: input.chatGuid } },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) {
                throw new IMessageGroupNameClearOutcomeUnknownError();
            }
            if (response.error !== undefined) throw new IMessageGroupNameClearRejectedError();
            if (response.identifier !== input.chatGuid) throw new IMessageGroupNameClearOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (
                error instanceof IMessageGroupNameClearRejectedError ||
                error instanceof IMessageGroupNameClearOutcomeUnknownError
            ) {
                throw error;
            }
            // chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) {
                throw new IMessageGroupNameClearInvalidTargetError();
            }
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageGroupNameClearUnavailableError();
            }
            throw new IMessageGroupNameClearOutcomeUnknownError();
        }
    }
}
