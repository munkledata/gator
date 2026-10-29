import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import {
    IMessageUnsendInvalidTargetError,
    IMessageUnsendOutcomeUnknownError,
    IMessageUnsendRejectedError,
    IMessageUnsendUnavailableError,
    type IMessageUnsendRequest
} from "./IMessageUnsendSender";
import { isBoundedHelperString, restoredChatKind, type IMessageRestoredFeatureGate } from "./IMessageRestoredFeatures";

const HELPER_OUTCOME_UNKNOWN_ERROR = "unsend dispatch outcome unknown";

/**
 * FP-006 "unsend-narrow-group-message". Answers exactly like the reviewed "unsend-narrow-message"
 * (success `{identifier: <target GUID>}`), so it uses the reviewed unsend error classes.
 */
export interface IMessageGroupUnsendSender {
    isConnected(): boolean;
    unsendMessage(input: IMessageUnsendRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupUnsendSender implements IMessageGroupUnsendSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_unsend") && this.#transport.isConnected();
    }

    async unsendMessage(input: IMessageUnsendRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,messageGuid,partIndex" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            !isBoundedHelperString(input.messageGuid) ||
            input.partIndex !== 0
        ) {
            throw new IMessageUnsendInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageUnsendUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "unsend-narrow-group-message",
                    data: { chatGuid: input.chatGuid, messageGuid: input.messageGuid, partIndex: 0 }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) throw new IMessageUnsendOutcomeUnknownError();
            if (response.extra?.["dispatchState"] === "outcome_unknown") throw new IMessageUnsendOutcomeUnknownError();
            if (response.error !== undefined) throw new IMessageUnsendRejectedError();
            if (response.identifier !== input.messageGuid) throw new IMessageUnsendOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (error instanceof IMessageUnsendRejectedError || error instanceof IMessageUnsendOutcomeUnknownError) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageUnsendInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageUnsendUnavailableError();
            }
            throw new IMessageUnsendOutcomeUnknownError();
        }
    }
}
