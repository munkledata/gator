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
export * from "./v1/pushEncryption";
export * from "./messageState";
export {
    FCM_PUSH_ENCRYPTION_TYPE,
    MESSAGE_ATTRIBUTED_BODY_MAX_RUNS,
    MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES,
    MESSAGE_ATTRIBUTED_BODY_MENTION_KEY,
    MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS,
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    MESSAGE_SUMMARY_MAX_REVISIONS_PER_PART,
    MESSAGE_SUMMARY_MAX_TOTAL_REVISIONS,
    MESSAGE_SUMMARY_REVISION_TEXT_MAX_UTF8_BYTES,
    REPAIR_SNAPSHOT_HEADER,
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "./v1/entities";
export type {
    MessageV1,
    MessageAttributedBodyV1,
    MessagePartKindV1,
    MessagePartTopologyV1,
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
    FcmPushEncryptionRegistrationV2,
    RepairSnapshotRequestV1,
    RepairSnapshotResultV1
} from "./v1/entities";
export type { StatsRangeV1, StatsSnapshotV1 } from "./v1/statistics";

// bb-helper-proto — the daemon <-> injected dylib contract (Phase 5 / H1).
export * as helper from "./helper/index";
export { HELPER_PROTOCOL_VERSION } from "./helper/index";
export type { HelperHandshake, HelperRequest, HelperMessage } from "./helper/index";
