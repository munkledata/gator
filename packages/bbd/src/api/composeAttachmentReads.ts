import type DatabaseType from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import type { Logger } from "../core/logger";
import { AttachmentDimensionService } from "../data/imessage/attachmentDimensions";
import { AttachmentStreamer } from "../data/imessage/AttachmentStreamer";
import { CafAudioConverter } from "../data/imessage/cafAudioConversion";
import { ImageProcessor } from "../data/imessage/imageProcessing";
import { mountAttachmentRoutes } from "./attachmentRoutes";
import type { AuthConfig } from "./execute";

export interface AttachmentReadCompositionOptions {
    /** Borrowed read-only chat database; its lifecycle remains with the backend data owner. */
    database: DatabaseType.Database;
    /** Canonical attachment root paired with the backend's selected Messages directory. */
    attachmentRoot: string;
    /** Owner-only scratch root under this daemon's userData directory. */
    privateTemporaryDirectory: string;
    /** Owner-only cache of voice messages converted from CAF to .m4a, under userData/cache. */
    audioCacheDirectory: string;
    logger: Logger;
}

export interface AttachmentReadComposition {
    dimensions: AttachmentDimensionService;
    mountRoutes(app: FastifyInstance, auth: AuthConfig): void;
}

/** Own one attachment resolver and image-processing authority shared by reads and binary routes. */
export function composeAttachmentReads(options: AttachmentReadCompositionOptions): AttachmentReadComposition {
    const streamer = new AttachmentStreamer(options.database, options.attachmentRoot);
    const imageProcessor = new ImageProcessor(options.logger, options.privateTemporaryDirectory);
    const dimensions = new AttachmentDimensionService(streamer, imageProcessor);
    const audioConverter = new CafAudioConverter(options.logger, options.audioCacheDirectory);

    return {
        dimensions,
        mountRoutes: (app, auth) => mountAttachmentRoutes(app, { streamer, imageProcessor, audioConverter, auth })
    };
}
