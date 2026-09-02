/**
 * @bluebubbles/protocol — shared wire contracts.
 *
 * This holds the compatibility-frozen v1 client envelope/DTOs and the versioned,
 * dependency-free helper framing types shared with the injected Obj-C dylib.
 */
export * as v1 from "./v1/index";
export type { ResponseFormat, ResponseError, ResponseMetadata, ValidStatus } from "./v1/envelope";
export { ResponseMessage, success, failure } from "./v1/envelope";
export { STATS_RANGES } from "./v1/statistics";
export { FCM_PUSH_ENCRYPTION_TYPE } from "./v1/entities";
export type {
    MessageV1,
    MessageDeletedV1,
    MessageDeletedPageV1,
    ChatV1,
    HandleV1,
    AttachmentV1,
    ServerInfoV1,
    ScheduledMessageV1,
    ContactCardV1,
    ContactPhoneV1,
    ContactEmailV1,
    FcmPushEncryptionRegistrationV2
} from "./v1/entities";
export type { StatsRangeV1, StatsSnapshotV1 } from "./v1/statistics";

// bb-helper-proto — the daemon <-> injected dylib contract (Phase 5 / H1).
export * as helper from "./helper/index";
export { HELPER_PROTOCOL_VERSION } from "./helper/index";
export type { HelperHandshake, HelperRequest, HelperMessage } from "./helper/index";
