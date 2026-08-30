import type { Operation } from "../api/Operation";
import { buildFaceTimeOperations } from "../api/operations/facetimeOperations";
import type { Logger } from "../core/logger";
import type { PrivateApiTransport } from "../private-api/PrivateApiTransport";
import { FaceTimeService } from "./FaceTimeService";

export interface FaceTimeCompositionOptions {
    /** Borrowed FaceTime helper transport; its lifecycle remains with the private-API owner. */
    transport: PrivateApiTransport;
    logger: Logger;
}

export interface FaceTimeComposition {
    operations: Operation[];
}

/** Own one FaceTime command service and its authenticated operation set. */
export function composeFaceTime(options: FaceTimeCompositionOptions): FaceTimeComposition {
    const service = new FaceTimeService(options.transport, options.logger);
    return {
        operations: buildFaceTimeOperations({ facetime: service })
    };
}
