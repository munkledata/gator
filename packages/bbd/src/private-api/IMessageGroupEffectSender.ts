import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    IMESSAGE_EFFECT_IDS,
    IMessageEffectInvalidTargetError,
    IMessageEffectOutcomeUnknownError,
    IMessageEffectRejectedError,
    IMessageEffectUnavailableError,
    type IMessageEffectRequest
} from "./IMessageEffectSender";
import {
    dispatchRestoredCommand,
    isValidRestoredText,
    restoredChatKind,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";

const EFFECT_IDS = new Set<string>(IMESSAGE_EFFECT_IDS);

/** FP-006 "send-narrow-group-effect": plain text with one allowlisted effect to a proven iMessage group. */
export interface IMessageGroupEffectSender {
    isConnected(): boolean;
    sendEffect(input: IMessageEffectRequest): Promise<{ guid: string }>;
}

export class HelperIMessageGroupEffectSender implements IMessageGroupEffectSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(transport: Pick<PrivateApiTransport, "isConnected" | "send">, gate: IMessageRestoredFeatureGate) {
        this.#transport = transport;
        this.#gate = gate;
    }

    isConnected(): boolean {
        return this.#gate.isEnabled("supports_imessage_group_effects") && this.#transport.isConnected();
    }

    async sendEffect(input: IMessageEffectRequest): Promise<{ guid: string }> {
        if (
            input == null ||
            Object.keys(input).sort().join(",") !== "chatGuid,effectId,message" ||
            restoredChatKind(input.chatGuid) !== "group" ||
            !isValidRestoredText(input.message) ||
            !EFFECT_IDS.has(input.effectId)
        ) {
            throw new IMessageEffectInvalidTargetError();
        }
        if (!this.isConnected()) throw new IMessageEffectUnavailableError();
        const reply = await dispatchRestoredCommand(
            this.#transport,
            {
                action: "send-narrow-group-effect",
                data: { chatGuid: input.chatGuid, message: input.message, effectId: input.effectId }
            },
            5_000,
            input.chatGuid
        );
        if (reply.kind === "sent") return { guid: reply.identifier };
        // M1: chat.db did not prove one iMessage group for this target; nothing was sent.
        if (reply.kind === "invalid_target") throw new IMessageEffectInvalidTargetError();
        if (reply.kind === "unavailable") throw new IMessageEffectUnavailableError();
        if (reply.kind === "refused") throw new IMessageEffectRejectedError();
        throw new IMessageEffectOutcomeUnknownError();
    }
}
