import path from "node:path";
import type { PrivateApiTransport } from "./PrivateApiTransport";
import {
    assertOwnedStagedUpload,
    dispatchRestoredCommand,
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendUnavailableError,
    isValidRestoredText,
    restoredChatKind,
    restoredReplyToResult,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "./IMessageRestoredFeatures";
import {
    assertRestoredAttachmentFile,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES
} from "./restoredAttachmentTypes";

/**
 * FP-006 "send-narrow-attachments": 1-10 staged files (images, video, audio files, documents) plus
 * an optional caption, one-to-one or group, as one message. Every file is proved here and again by
 * the helper before any transfer exists, so a refusal has no side effect.
 */
export interface IMessageAttachmentsRequest {
    chatGuid: string;
    filePaths: string[];
    message?: string;
}

export function attachmentsFeaturesFor(chatGuid: string): IMessageRestoredFeature[] {
    return restoredChatKind(chatGuid) === "group"
        ? ["supports_imessage_attachments_v2", "supports_imessage_group_attachment_upload"]
        : ["supports_imessage_attachments_v2"];
}

export interface IMessageAttachmentsSender {
    canSend(chatGuid: string): boolean;
    sendAttachments(input: IMessageAttachmentsRequest): Promise<{ guid: string }>;
}

export class HelperIMessageAttachmentsSender implements IMessageAttachmentsSender {
    readonly #transport: Pick<PrivateApiTransport, "isConnected" | "send">;
    readonly #stagingRoot: string;
    readonly #gate: IMessageRestoredFeatureGate;

    constructor(
        transport: Pick<PrivateApiTransport, "isConnected" | "send">,
        stagingRoot: string,
        gate: IMessageRestoredFeatureGate
    ) {
        this.#transport = transport;
        this.#stagingRoot = path.resolve(stagingRoot);
        this.#gate = gate;
    }

    canSend(chatGuid: string): boolean {
        return (
            restoredChatKind(chatGuid) !== undefined &&
            attachmentsFeaturesFor(chatGuid).every(feature => this.#gate.isEnabled(feature)) &&
            this.#transport.isConnected()
        );
    }

    async sendAttachments(input: IMessageAttachmentsRequest): Promise<{ guid: string }> {
        const keys =
            input == null ? "" : Object.keys(input).filter(key => key !== "message" || input.message !== undefined);
        if (
            input == null ||
            (keys as string[]).sort().join(",") !==
                (input.message === undefined ? "chatGuid,filePaths" : "chatGuid,filePaths,message") ||
            restoredChatKind(input.chatGuid) === undefined ||
            !Array.isArray(input.filePaths) ||
            input.filePaths.length < 1 ||
            input.filePaths.length > IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES ||
            new Set(input.filePaths).size !== input.filePaths.length ||
            (input.message !== undefined && !isValidRestoredText(input.message))
        ) {
            throw new IMessageRestoredSendInvalidTargetError();
        }
        let total = 0;
        try {
            for (const filePath of input.filePaths) {
                const size = await assertOwnedStagedUpload(
                    this.#stagingRoot,
                    filePath,
                    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES
                );
                await assertRestoredAttachmentFile(filePath, size);
                total += size;
            }
        } catch {
            throw new IMessageRestoredSendInvalidTargetError();
        }
        if (total > IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES) throw new IMessageRestoredSendInvalidTargetError();
        if (!this.canSend(input.chatGuid)) throw new IMessageRestoredSendUnavailableError();
        return restoredReplyToResult(
            await dispatchRestoredCommand(
                this.#transport,
                {
                    action: "send-narrow-attachments",
                    data: {
                        chatGuid: input.chatGuid,
                        filePaths: [...input.filePaths],
                        ...(input.message === undefined ? {} : { message: input.message })
                    }
                },
                60_000,
                input.chatGuid
            )
        );
    }
}
