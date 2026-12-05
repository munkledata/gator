import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    areValidIMessageFormattedRanges,
    isValidIMessageFormattedMessage,
    IMessageFormattedInvalidTargetError,
    IMessageFormattedOutcomeUnknownError,
    IMessageFormattedRejectedError,
    IMessageFormattedUnavailableError,
    type IMessageFormattedRequest,
    type IMessageFormattedSender
} from "./IMessageFormattedSender";
import {
    dispatchRestoredCommand,
    restoredChatKind,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

/** "send-narrow-group-formatted-message": bounded formatted text to a proven iMessage group. */
export class HelperIMessageGroupFormattedSender implements IMessageFormattedSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_formatting") && this.#transport.isConnected();
    }

    async sendFormatted(input: IMessageFormattedRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,message,textFormatting" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            !isValidIMessageFormattedMessage(input.message) ||
            !areValidIMessageFormattedRanges(input.message, input.textFormatting)
        ) {
            throw new IMessageFormattedInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageFormattedUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            {
                action: "send-narrow-group-formatted-message",
                data: {
                    chatGuid: input.chatGuid,
                    message: input.message,
                    textFormatting: input.textFormatting.map(range => ({
                        start: range.start,
                        length: range.length,
                        styles: [...range.styles]
                    }))
                }
            },
            5_000,
            input.chatGuid
        );
        if (reply.kind === "sent") return { guid: reply.identifier };
        // chat.db did not prove one iMessage group for this target; nothing was sent.
        if (reply.kind === "invalid_target") throw new IMessageFormattedInvalidTargetError();
        if (reply.kind === "unavailable") throw new IMessageFormattedUnavailableError();
        if (reply.kind === "refused") throw new IMessageFormattedRejectedError();
        throw new IMessageFormattedOutcomeUnknownError();
    }
}
