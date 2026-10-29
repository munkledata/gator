import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport
} from "./PrivateApiTransport";
import { IMessageReplyUnavailableError } from "./IMessageReplySender";
import {
    dispatchRestoredCommand,
    isBoundedHelperString,
    isValidRestoredPartIndex,
    isValidRestoredText,
    restoredChatKind,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/**
 * FP-006 "send-narrow-part-reply": a text reply to an exact part, one-to-one or group. The optional
 * `filePath` (reply with one file) is not wired on this server yet, so it is never sent.
 */
export interface IMessagePartReplyRequest {
    chatGuid: string;
    messageGuid: string;
    partIndex: number;
    text: string;
}

/** The FP-006 switches one reply needs; empty means the reviewed one-to-one part-zero reply covers it. */
export function partReplyFeaturesFor(input: { chatGuid: string; partIndex?: number }): IMessageRestoredFeature[] {
    const features: IMessageRestoredFeature[] = [];
    if (restoredChatKind(input.chatGuid) === "group") features.push("supports_imessage_group_replies");
    if ((input.partIndex ?? 0) > 0) features.push("supports_imessage_part_replies");
    return features;
}

export interface IMessagePartReplySender {
    canSend(input: { chatGuid: string; partIndex?: number }): boolean;
    sendPartReply(input: IMessagePartReplyRequest): Promise<{ guid: string; chatGuid: string }>;
}

export class HelperIMessagePartReplySender implements IMessagePartReplySender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    canSend(input: { chatGuid: string; partIndex?: number }): boolean {
        const features = partReplyFeaturesFor(input);
        return features.length > 0 && features.every(feature => this.#gate.isEnabled(feature));
    }

    async sendPartReply(input: IMessagePartReplyRequest): Promise<{ guid: string; chatGuid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,messageGuid,partIndex,text" ||
            restoredChatKind(input.chatGuid) === undefined ||
            !isBoundedHelperString(input.messageGuid) ||
            !isValidRestoredPartIndex(input.partIndex) ||
            !isValidRestoredText(input.text)
        ) {
            throw new PrivateApiTransportError("not_dispatched", "iMessage reply input is invalid");
        }
        if (!this.canSend(input) || !this.#transport.isConnected()) throw new IMessageReplyUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            {
                action: "send-narrow-part-reply",
                data: {
                    chatGuid: input.chatGuid,
                    selectedMessageGuid: input.messageGuid,
                    partIndex: input.partIndex,
                    message: input.text
                }
            },
            10_000,
            input.chatGuid,
            { forbiddenIdentifier: input.messageGuid }
        );
        if (reply.kind === "sent") return { guid: reply.identifier, chatGuid: reply.chatGuid };
        // M1: nothing was sent; the reply route answers its own 400 invalid-target error for this.
        if (reply.kind === "invalid_target") throw new PrivateApiGroupTargetRefusedError();
        if (reply.kind === "refused" || reply.kind === "unavailable") throw new IMessageReplyUnavailableError();
        throw new PrivateApiTransportError("outcome_unknown", "iMessage reply outcome is unknown");
    }
}
