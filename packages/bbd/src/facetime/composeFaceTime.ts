import type { Operation } from "../api/Operation";
import { buildFaceTimeOperations } from "../api/operations/facetimeOperations";
import type { IdempotencyCache } from "../messaging/IdempotencyCache";
import type { FaceTimeCallAnswerer, FaceTimeCallLeaver } from "../private-api/FaceTimeCallController";
import type { FaceTimeCallStarter } from "../private-api/FaceTimeCallStarter";
import type { FaceTimeLinkCreator } from "../private-api/FaceTimeLinkCreator";

export interface FaceTimeCompositionOptions {
    /** Borrowed fixed plain-link adapter; its gate and transport remain with the private-API owner. */
    linkCreator: FaceTimeLinkCreator;
    /** Borrowed fixed call-start adapter; its independent gate remains with the private-API owner. */
    callStarter: FaceTimeCallStarter;
    /** Borrowed fixed call-answer adapter; its independent gate remains with the private-API owner. */
    callAnswerer: FaceTimeCallAnswerer;
    /** Borrowed fixed call-leave adapter; its independent gate remains with the private-API owner. */
    callLeaver: FaceTimeCallLeaver;
    /** Borrowed durable mutation ledger; FaceTime mutations fail closed when it is unavailable. */
    idempotency: IdempotencyCache<unknown>;
}

export interface FaceTimeComposition {
    operations: Operation[];
}

/** Own one FaceTime command service and its authenticated operation set. */
export function composeFaceTime(options: FaceTimeCompositionOptions): FaceTimeComposition {
    return {
        operations: buildFaceTimeOperations({
            linkCreator: options.linkCreator,
            callStarter: options.callStarter,
            callAnswerer: options.callAnswerer,
            callLeaver: options.callLeaver,
            idempotency: options.idempotency
        })
    };
}
