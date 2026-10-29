import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    dispatchRestoredCommand,
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendUnavailableError,
    isValidRestoredSubject,
    isValidRestoredText,
    restoredChatKind,
    restoredReplyToResult,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/** FP-006 "send-narrow-subject-message": a subject line plus text, one-to-one or group. */
export interface IMessageSubjectRequest {
    chatGuid: string;
    subject: string;
    message: string;
}

export interface IMessageSubjectSender {
    isConnected(): boolean;
    sendSubjectMessage(input: IMessageSubjectRequest): Promise<{ guid: string }>;
}

export class HelperIMessageSubjectSender implements IMessageSubjectSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_subject") && this.#transport.isConnected();
    }

    async sendSubjectMessage(input: IMessageSubjectRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,message,subject" ||
            restoredChatKind(input.chatGuid) === undefined ||
            !isValidRestoredSubject(input.subject) ||
            !isValidRestoredText(input.message)
        ) {
            throw new IMessageRestoredSendInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageRestoredSendUnavailableError();
        return restoredReplyToResult(
            await dispatchRestoredCommand(
                this.#transport,
                {
                    action: "send-narrow-subject-message",
                    data: { chatGuid: input.chatGuid, subject: input.subject, message: input.message }
                },
                5_000,
                input.chatGuid
            )
        );
    }
}
