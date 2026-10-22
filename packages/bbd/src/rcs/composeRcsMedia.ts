import type { FastifyInstance } from "fastify";
import type { AuthConfig } from "../api/execute";
import type { Operation } from "../api/Operation";
import { buildCacheOperations } from "../api/operations/cacheOperations";
import { mountRcsAttachmentRoutes } from "../api/rcsAttachmentRoutes";
import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { RcsCacheStore } from "./RcsCacheStore";
import { RcsMediaCache, type RcsMediaSource } from "./RcsMediaCache";
import { RcsRetentionService } from "./RcsRetentionService";

export interface RcsMediaCompositionOptions {
    /** Borrowed metadata cache; its database lifecycle remains with the backend data owner. */
    cache: RcsCacheStore;
    /** Borrowed loopback source; its process lifecycle remains with the sidecar owner. */
    sidecar: RcsMediaSource;
    /** Live bridge gate shared with the rest of the RCS runtime. */
    enabled: () => boolean;
    /** Exact pairing epoch currently admitted by the process-local identity gate. */
    currentProviderEpoch: () => string | undefined;
    /** Owner-only directory containing decrypted, bounded media bytes. */
    cacheDir: string;
    logger: Logger;
}

export interface RcsMediaComposition {
    mediaCache: RcsMediaCache;
    service: Service;
    retentionService: RcsRetentionService;
    operations: Operation[];
    mountRoutes(app: FastifyInstance, auth: AuthConfig): void;
}

/** Own one decrypted-media cache shared by downloads, ingestion, controls, and retention. */
export function composeRcsMedia(options: RcsMediaCompositionOptions): RcsMediaComposition {
    const mediaCache = new RcsMediaCache({
        cacheDir: options.cacheDir,
        sidecar: options.sidecar,
        lookup: (messageId, mediaID) => options.cache.getAttachment(messageId, mediaID),
        logger: options.logger
    });
    const retentionService = new RcsRetentionService({
        database: options.cache,
        media: mediaCache,
        logger: options.logger
    });
    const service: Service = {
        name: "rcs-media-cache",
        start() {},
        stop: () => mediaCache.stop()
    };

    return {
        mediaCache,
        service,
        retentionService,
        operations: buildCacheOperations({ attachmentCache: mediaCache }),
        mountRoutes: (app, auth) =>
            mountRcsAttachmentRoutes(app, {
                cache: options.cache,
                mediaCache,
                enabled: options.enabled,
                currentProviderEpoch: options.currentProviderEpoch,
                auth,
                logger: options.logger
            })
    };
}
