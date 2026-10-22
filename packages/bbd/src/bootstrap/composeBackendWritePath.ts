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
        attachmentStagingDirectory: options.attachmentStagingDirectory,
        attachmentStager: attachmentWrites.stager,
        appleScriptRunner: options.appleScriptRunner,
        logger: options.logger
    });

    return { attachmentWrites, privateApi };
}
