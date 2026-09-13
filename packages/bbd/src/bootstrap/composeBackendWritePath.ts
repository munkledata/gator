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
        configStore: options.configStore,
        attachmentStager: attachmentWrites.stager,
        appleScriptRunner: options.appleScriptRunner,
        logger: options.logger
    });

    return { attachmentWrites, privateApi };
}
