import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import {
    IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES,
    IMessageEditInvalidTargetError,
    IMessageEditOutcomeUnknownError,
    IMessageEditRejectedError,
    IMessageEditUnavailableError,
    type IMessageEditRequest
} from "./IMessageEditSender";
import { isBoundedHelperString, restoredChatKind, type IMessageRestoredFeatureGate } from "./IMessageRestoredFeatures";

const HELPER_OUTCOME_UNKNOWN_ERROR = "edit dispatch outcome unknown";

/**
 * FP-006 "edit-narrow-group-message". The helper runs the reviewed one-to-one edit branch for a
 * proven existing iMessage group, so it answers exactly like "edit-narrow-message": success
 * `{identifier: <target GUID>}`, a refusal `{error[, errorCode]}`, and the fixed
 * "edit dispatch outcome unknown" after invocation. Uses the reviewed edit error classes.
 */
export interface IMessageGroupEditSender {
    isConnected(): boolean;
    editMessage(input: IMessageEditRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupEditSender implements IMessageGroupEditSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_edit") && this.#transport.isConnected();
    }

    async editMessage(input: IMessageEditRequest): Promise<{ guid: string }> {
        const validText =
            typeof input?.editedText === "string" &&
            input.editedText.trim().length > 0 &&
            !input.editedText.includes("\0") &&
            Buffer.byteLength(input.editedText, "utf8") <= IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES &&
            Buffer.from(input.editedText, "utf8").toString("utf8") === input.editedText;
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,editedText,messageGuid,partIndex" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            !isBoundedHelperString(input.messageGuid) ||
            input.partIndex !== 0 ||
            !validText
        ) {
            throw new IMessageEditInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageEditUnavailableError();

        try {
            const response = await this.#transport.send(
                {
                    action: "edit-narrow-group-message",
                    data: {
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid,
                        editedMessage: input.editedText,
                        backwardsCompatibilityMessage: input.editedText,
                        partIndex: 0
                    }
                },
                5_000
            );
            if (response.error === HELPER_OUTCOME_UNKNOWN_ERROR) throw new IMessageEditOutcomeUnknownError();
            if (response.extra?.["dispatchState"] === "outcome_unknown") throw new IMessageEditOutcomeUnknownError();
            if (response.error !== undefined) throw new IMessageEditRejectedError();
            if (response.identifier !== input.messageGuid) throw new IMessageEditOutcomeUnknownError();
            return { guid: response.identifier };
        } catch (error) {
            if (error instanceof IMessageEditRejectedError || error instanceof IMessageEditOutcomeUnknownError) {
                throw error;
            }
            // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
            if (error instanceof PrivateApiGroupTargetRefusedError) throw new IMessageEditInvalidTargetError();
            if (error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched") {
                throw new IMessageEditUnavailableError();
            }
            throw new IMessageEditOutcomeUnknownError();
        }
    }
}
