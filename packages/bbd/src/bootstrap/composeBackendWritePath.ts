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
    verifiedFaceTimeNarrowHelper?: PrivateApiRuntimeCompositionOptions["verifiedFaceTimeNarrowHelper"];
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
        verifiedFaceTimeNarrowHelper: options.verifiedFaceTimeNarrowHelper,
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
        // A generated VCF uses its own fixed helper action and never widens generic attachments.
        enableIMessageContact: true,
        // Existing-chat replies use only the fixed plain-text part-zero helper command.
        enableIMessageReplies: true,
        // Location sharing accepts only coordinates and dispatches one server-generated canonical card.
        enableIMessageLocation: true,
        // Account status and vetted alias change are separate fixed commands. Neither reopens the
        // retired iCloud mutation transport or broad Private API authority.
        enableIMessageAccountStatus: true,
        enableIMessageAliasChange: true,
        // Typing and voice each require the exact manifest-pinned helper and authenticated socket.
        enableIMessageTyping: true,
        // Read/unread is a separate fixed-command path; it does not reopen generic mutations.
        enableIMessageReadState: true,
        // Editing admits only the reviewed recent, sent, plain-text part-zero command.
        enableIMessageEdit: true,
        // Remote unsend is a separate, shorter-window part-zero command.
        enableIMessageUnsend: true,
        // Whole-message deletion requires an exact chat/message membership proof before dispatch.
        enableIMessageRemoteDelete: true,
        // Effects are limited to the reviewed allowlist in an exact one-to-one iMessage chat.
        enableIMessageEffects: true,
        // Mentions require an exact loaded style-43 group and a current roster member.
        enableIMessageMentions: true,
        // Formatted messages use the admitted bounded style-run command.
        enableIMessageFormattedMessages: true,
        // Only the exact newly admitted helper may return native IDs for unstyled one-to-one sends.
        enableIMessagePlainText: true,
        // Group rename uses only the dedicated exact-group helper command.
        enableIMessageGroupRename: true,
        // Group photos accept only privately staged JPEG/PNG bytes through fixed set/remove commands.
        enableIMessageGroupPhoto: true,
        // Participant addition requires exact before/after roster agreement.
        enableIMessageGroupParticipantAdd: true,
        // Participant removal requires exact old-roster-minus-target confirmation.
        enableIMessageGroupParticipantRemove: true,
        // Group leave is one-shot and reports post-dispatch uncertainty as non-retryable.
        enableIMessageGroupLeave: true,
        // FaceTime has no admitted artifact or authenticated role transport. Keep the new plain-link
        // source slice inert until its separate native review and packaging work is complete.
        enableFaceTimeLinkCreation: false,
        // Call start shares only the authenticated narrow FaceTime transport, with an independent
        // source gate. No FaceTime helper artifact is admitted in production yet.
        enableFaceTimeCallStart: false,
        // Answer and leave use separate fixed commands but helper lineage 693647 can report only
        // outcome-unknown after dispatch. Keep both source gates false in production.
        enableFaceTimeCallAnswer: false,
        enableFaceTimeCallLeave: false,
        enableIMessageVoiceUpload: true,
        attachmentStagingDirectory: options.attachmentStagingDirectory,
        configStore: options.configStore,
        attachmentStager: attachmentWrites.stager,
        appleScriptRunner: options.appleScriptRunner,
        logger: options.logger
    });

    return { attachmentWrites, privateApi };
}
