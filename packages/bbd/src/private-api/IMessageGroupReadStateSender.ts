import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    IMessageReadStateInvalidTargetError,
    IMessageReadStateOutcomeUnknownError,
    IMessageReadStateRejectedError,
    IMessageReadStateUnavailableError
} from "./IMessageReadStateSender";
import {
    dispatchRestoredCommand,
    restoredChatKind,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/**
 * FP-006 "mark-narrow-group-read" / "mark-narrow-group-unread". No message is sent; success echoes the
 * canonical chat GUID as both `identifier` and `chatGuid`. A failed read-back after the call is
 * `outcome_unknown`. Uses the reviewed read-state error classes.
 */
export interface IMessageGroupReadStateSender {
    isConnected(): boolean;
    setReadState(chatGuid: string, read: boolean): Promise<void>;
}

export class HelperIMessageGroupReadStateSender implements IMessageGroupReadStateSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_read_state") && this.#transport.isConnected();
    }

    async setReadState(chatGuid: string, read: boolean): Promise<void> {
        if (restoredChatKind(chatGuid) !== "group" || typeof read !== "boolean") {
            throw new IMessageReadStateInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageReadStateUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            { action: read ? "mark-narrow-group-read" : "mark-narrow-group-unread", data: { chatGuid } },
            5_000,
            chatGuid,
            { identifierMustBeChat: true }
        );
        if (reply.kind === "sent") return;
        // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
        if (reply.kind === "invalid_target") throw new IMessageReadStateInvalidTargetError();
        if (reply.kind === "unavailable") throw new IMessageReadStateUnavailableError();
        if (reply.kind === "refused") throw new IMessageReadStateRejectedError();
        throw new IMessageReadStateOutcomeUnknownError();
    }
}
