import type { FastifyInstance } from "fastify";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import {
    RCS_MEDIA_DISPATCH_QUEUE_MAX_WAITERS,
    RCS_MEDIA_DISPATCH_QUEUE_MAX_WAIT_MS,
    RcsMediaDispatchGate
} from "../rcs/rcsMediaDispatchGate";
import { mountAttachmentUploadRoute, type AttachmentUploadDeps } from "./attachmentUploadRoutes";
import { mountGroupIconRoute, type GroupIconRoutesDeps } from "./groupIconRoutes";
import { mountRestoredAttachmentsRoute } from "./restoredAttachmentsRoute";
import {
    SecureBufferedAttachmentStager,
    stagingSweepAgeMsForUploadTimeout,
    UploadConcurrencyGate,
    UploadStagingSweeper
} from "./uploadStaging";

export interface AttachmentWriteCompositionOptions {
    /** Messages-container directory readable by the sandboxed helper. */
    stagingDirectory: string;
    uploadConcurrency: number;
    uploadTimeoutMs: number;
    logger: Logger;
}

export type AttachmentWriteRouteOptions = Pick<
    AttachmentUploadDeps,
    | "sender"
    | "isExistingOneToOneIMessageChat"
    | "allowNarrowIMessagePdf"
    | "allowNarrowIMessageCaption"
    | "rcsSender"
    | "rcsActive"
    | "rcsReady"
    | "rcsProviderEpoch"
    | "onRcsSendError"
    | "idempotency"
    | "auth"
> &
    // Required here, unlike in the route's own options: without them picture sends would quietly use
    // the long tmp id again, which Google's copy does not carry back, or report a failure for a
    // picture Google already has, and every test would still pass.
    Required<Pick<AttachmentUploadDeps, "mintRcsTmpId" | "rcsCopyStored">> &
    Pick<GroupIconRoutesDeps, "groupPhoto" | "chatReader" | "acceptsAnyGroupPrefix">;

export interface AttachmentWriteComposition {
    stager: SecureBufferedAttachmentStager;
    rcsMediaDispatchGate: RcsMediaDispatchGate;
    sweeperService: Service;
    mountRoutes(app: FastifyInstance, options: AttachmentWriteRouteOptions): void;
}

/** Own the shared staging and dispatch limits used by every attachment-write surface. */
export function composeAttachmentWrites(options: AttachmentWriteCompositionOptions): AttachmentWriteComposition {
    const uploadGate = new UploadConcurrencyGate(options.uploadConcurrency);
    const stager = new SecureBufferedAttachmentStager(options.stagingDirectory, uploadGate);
    // Uploads of one multi-file share wait their turn for the single media slot instead of being
    // refused while the previous file is still being relayed to Google.
    const rcsMediaDispatchGate = new RcsMediaDispatchGate({
        maxWaiters: RCS_MEDIA_DISPATCH_QUEUE_MAX_WAITERS,
        maxWaitMs: RCS_MEDIA_DISPATCH_QUEUE_MAX_WAIT_MS
    });
    const sweeper = new UploadStagingSweeper({
        directory: options.stagingDirectory,
        maxAgeMs: stagingSweepAgeMsForUploadTimeout(options.uploadTimeoutMs),
        uploadGate,
        logger: options.logger
    });
    const sweeperService: Service = {
        name: "upload-staging-sweeper",
        start: () => sweeper.start(),
        stop: () => sweeper.stop(),
        health: () => {
            if (!sweeper.isActive()) {
                return {
                    ok: false,
                    detail: "Upload staging cleanup scheduling is inactive",
                    classification: { state: "unhealthy", requirement: "required" }
                };
            }
            if (sweeper.uploadsBlocked) {
                return {
                    ok: false,
                    detail: "upload staging check failed; attachment sends may be refused until the staging folder is fixed",
                    classification: { state: "degraded", requirement: "required" }
                };
            }
            return {
                ok: true,
                detail: "Upload staging cleanup scheduling is active",
                classification: { state: "healthy", requirement: "required" }
            };
        }
    };

    return {
        stager,
        rcsMediaDispatchGate,
        sweeperService,
        mountRoutes(app, routeOptions) {
            mountAttachmentUploadRoute(app, {
                ...routeOptions,
                logger: options.logger,
                uploadGate,
                rcsMediaDispatchGate,
                uploadTimeoutMs: options.uploadTimeoutMs,
                imessageStagingDir: options.stagingDirectory
            });
            // FP-006 multi-file route; answers 503 unless its switch is on.
            mountRestoredAttachmentsRoute(app, {
                sender: routeOptions.sender,
                chatReader: routeOptions.chatReader,
                idempotency: routeOptions.idempotency,
                auth: routeOptions.auth,
                logger: options.logger,
                uploadGate,
                uploadTimeoutMs: options.uploadTimeoutMs,
                imessageStagingDir: options.stagingDirectory
            });
            mountGroupIconRoute(app, {
                groupPhoto: routeOptions.groupPhoto,
                chatReader: routeOptions.chatReader,
                ...(routeOptions.acceptsAnyGroupPrefix
                    ? { acceptsAnyGroupPrefix: routeOptions.acceptsAnyGroupPrefix }
                    : {}),
                idempotency: routeOptions.idempotency,
                auth: routeOptions.auth,
                logger: options.logger,
                uploadGate,
                uploadTimeoutMs: options.uploadTimeoutMs,
                imessageStagingDir: options.stagingDirectory
            });
        }
    };
}
