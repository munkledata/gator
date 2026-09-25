import { composeAttachmentWrites, type AttachmentWriteComposition } from "../api/composeAttachmentWrites";
import type { Logger } from "../core/logger";
import {
    composePrivateApiRuntime,
    type PrivateApiRuntimeComposition,
    type PrivateApiRuntimeCompositionOptions
} from "../private-api/composePrivateApiRuntime";

export interface BackendWritePathOptions {
    attachmentStagingDirectory: string;
    uploadConcurrency: number;
    uploadTimeoutMs: number;
    messagesContainer: string;
    faceTimeContainer: string;
    privateApiOwnershipReceiptRoot: string;
    verifiedMessagesHelper?: PrivateApiRuntimeCompositionOptions["verifiedMessagesHelper"];
    configStore: PrivateApiRuntimeCompositionOptions["configStore"];
    appleScriptRunner?: PrivateApiRuntimeCompositionOptions["appleScriptRunner"];
    logger: Logger;
}

export interface BackendWritePathComposition {
    attachmentWrites: AttachmentWriteComposition;
    privateApi: PrivateApiRuntimeComposition;
}

/** Compose attachment staging before the Private API sender that borrows its exact stager. */
export function composeBackendWritePath(options: BackendWritePathOptions): BackendWritePathComposition {
    const attachmentWrites = composeAttachmentWrites({
        stagingDirectory: options.attachmentStagingDirectory,
        uploadConcurrency: options.uploadConcurrency,
        uploadTimeoutMs: options.uploadTimeoutMs,
        logger: options.logger
    });

    const privateApi = composePrivateApiRuntime({
        messagesContainer: options.messagesContainer,
        faceTimeContainer: options.faceTimeContainer,
        privateApiOwnershipReceiptRoot: options.privateApiOwnershipReceiptRoot,
        verifiedMessagesHelper: options.verifiedMessagesHelper,
        // POST-01 local acceptance: this admits only one-to-one plain new-chat, not the broad
        // Messages mutation transport. Runtime reporting still requires a live authenticated helper.
        enableIMessageNewChat: true,
        // POST-01 source gate: separately checked existing-chat attachment path.
        // Runtime reporting still requires the exact manifest-pinned helper to be connected.
        enableIMessageAttachmentUpload: true,
        // PDF remains a distinct capability and is admitted only with the newly pinned helper.
        enableIMessagePdfAttachmentUpload: true,
        // Plain captions are admitted only with the exact caption-capable helper now pinned above.
        // The broad text-with-attachment and generic mutation transports stay disabled.
        enableIMessageAttachmentCaptionUpload: true,
        // Classic part-zero tapbacks use only the manifest-pinned v2 narrow reaction command.
        // The generic Messages mutation transport stays permanently disconnected.
        enableIMessageReactions: true,
        // The scheduler borrows the same already-admitted one-file helper command. Its runtime
        // capability still requires the manifest-pinned artifact and authenticated socket.
        enableIMessageScheduledAttachment: true,
        // Account status is a separate read-only command; alias mutation stays on the closed transport.
        enableIMessageAccountStatus: true,
        // Typing and voice each require the exact manifest-pinned helper and authenticated socket.
        // Alias mutation remains off until the owner chooses a target.
        enableIMessageTyping: true,
        // Read/unread is a separate fixed-command path; it does not reopen generic mutations.
        enableIMessageReadState: true,
        enableIMessageVoiceUpload: true,
        attachmentStagingDirectory: options.attachmentStagingDirectory,
        configStore: options.configStore,
        attachmentStager: attachmentWrites.stager,
        appleScriptRunner: options.appleScriptRunner,
        logger: options.logger
    });

    return { attachmentWrites, privateApi };
}
