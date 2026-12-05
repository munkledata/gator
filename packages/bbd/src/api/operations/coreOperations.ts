import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_KEY_ROTATION_OVERLAP_MS,
    isCanonicalFcmPushUuidV4,
    type FcmPushEncryptionRegistrationResultV3,
    type ServerInfoV1
} from "@bluebubbles/protocol";
import {
    AdminDashboardOperations,
    ADMIN_CAPABILITY_MATRIX_FIXTURE,
    AdminCapabilityMatrixResultSchema,
    ConfigSnapshotResultSchema,
    DEVICE_SUMMARY_FIXTURE,
    ENVIRONMENT_INFO_FIXTURE,
    FCM_STATUS_CONFIGURED_FIXTURE,
    LIST_DEVICES_SUCCESS_FIXTURE,
    maxUtf16Units,
    PURGE_DEVICES_SUCCESS_FIXTURE,
    SanitizedConfigResultSchema,
    SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
    WEBPUSH_STATUS_CONFIGURED_FIXTURE
} from "@bluebubbles/admin-contract";
import {
    defineContractOperation,
    type Operation,
    type OperationContext,
    type OperationErrorContract
} from "../Operation";
import { SECRET_STORAGE_UNAVAILABLE_ERROR } from "../operationErrors";
import { exactUrl } from "./exactUrl";
import type { ConfigStore } from "../../data/config-db/ConfigStore";
import type { DeviceCredentialStore } from "../../data/config-db/DeviceCredentialStore";
import { toDeviceSummary, type Device } from "../../notifications/types";
import { DEFAULT_CONFIG } from "../../config/configSchema";
import type { ConfigService } from "../../config/ConfigService";
import { sanitizeConfig } from "../../config/sanitize";
import { isPublicHttpsUrl } from "../../networking/webhook";
import { detectMacOSVersion, macOSVersionString } from "../../host-platform/capabilities";
import { isValidWebPushAuth, isValidWebPushP256dh } from "../../notifications/webpush/encrypt";
import { parseServiceAccount } from "../../notifications/fcm/serviceAccount";
import {
    FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH,
    isCanonicalFcmPushEncryptionKey
} from "../../notifications/fcm/fcmPayloadCrypto";
import { isMinSonoma14_4 } from "../../findmy/macosVersion";
import { buildAdminCapabilityMatrix } from "../capabilityMatrix";
import { LEGACY_QUERY_AUTH_REMOVAL_DATE } from "../authCompatibility";
import { isRcsProviderEpoch } from "../../rcs/rcsProviderIdentity";
import { IMESSAGE_RESTORED_FEATURES, type IMessageRestoredFeature } from "../../private-api/IMessageRestoredFeatures";
import {
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES
} from "../../private-api/restoredAttachmentTypes";

/** Permissive "no meaningful input" schema. */
const NoInput = z.object({}).passthrough();

const PingResultSchema = z.object({ pong: z.literal(true) }).strict();
const ServerInfoResultSchema = z
    .object({
        version: z.string(),
        server_version: z.string(),
        os_version: z.string(),
        private_api: z.boolean(),
        proxy_service: z.string().nullable(),
        supports_header_auth: z.boolean(),
        supports_socket_auth: z.boolean(),
        supports_download_grants: z.boolean(),
        supports_url_preview_proxy: z.boolean(),
        supports_video_poster: z.boolean(),
        supports_live_photo: z.boolean(),
        supports_rcs_text_with_attachment: z.boolean(),
        supports_imessage_text_with_attachment: z.boolean(),
        supports_imessage_availability: z.boolean(),
        supports_imessage_account_status: z.boolean(),
        supports_imessage_alias_change: z.boolean(),
        supports_imessage_read_state: z.boolean(),
        supports_imessage_typing: z.boolean(),
        supports_imessage_new_chat: z.boolean(),
        supports_imessage_attachment_upload: z.boolean(),
        supports_imessage_voice_upload: z.boolean(),
        supports_imessage_pdf_attachment_upload: z.boolean(),
        supports_imessage_attachment_caption_upload: z.boolean(),
        supports_imessage_reactions: z.boolean(),
        supports_imessage_reaction_temp_guid: z.boolean(),
        supports_imessage_effects: z.boolean(),
        supports_imessage_mentions: z.boolean(),
        supports_imessage_formatted_messages: z.boolean(),
        supports_imessage_plain_text: z.boolean(),
        supports_imessage_group_rename: z.boolean(),
        supports_imessage_group_photo: z.boolean(),
        supports_imessage_group_participant_add: z.boolean(),
        supports_imessage_group_participant_remove: z.boolean(),
        supports_imessage_group_leave: z.boolean(),
        supports_facetime_link_creation: z.boolean(),
        supports_facetime_call_start: z.boolean(),
        supports_facetime_call_answer: z.boolean(),
        supports_facetime_call_leave: z.boolean(),
        supports_imessage_replies: z.boolean(),
        supports_imessage_edit: z.boolean(),
        supports_imessage_unsend: z.boolean(),
        supports_imessage_remote_delete: z.boolean(),
        supports_imessage_location: z.boolean(),
        supports_imessage_scheduled_attachment: z.boolean(),
        supports_imessage_group_reactions: z.boolean().optional(),
        supports_imessage_emoji_reactions: z.boolean().optional(),
        supports_imessage_part_reactions: z.boolean().optional(),
        supports_imessage_group_replies: z.boolean().optional(),
        supports_imessage_part_replies: z.boolean().optional(),
        supports_imessage_group_edit: z.boolean().optional(),
        supports_imessage_group_unsend: z.boolean().optional(),
        supports_imessage_group_effects: z.boolean().optional(),
        supports_imessage_group_read_state: z.boolean().optional(),
        supports_imessage_group_contact: z.boolean().optional(),
        supports_imessage_group_location: z.boolean().optional(),
        supports_imessage_attachments_v2: z.boolean().optional(),
        supports_imessage_group_attachment_upload: z.boolean().optional(),
        supports_imessage_subject: z.boolean().optional(),
        supports_imessage_group_name_clear: z.boolean().optional(),
        supports_imessage_group_create: z.boolean().optional(),
        imessage_restored_attachment_max_file_bytes: z.number().int().positive().optional(),
        imessage_restored_attachment_max_total_bytes: z.number().int().positive().optional(),
        supports_message_part_topology: z.boolean(),
        supports_repair_snapshot: z.boolean(),
        supports_message_state_sync: z.boolean().optional(),
        message_state_sync_version: z.literal(1).optional(),
        imessage_provider_epoch: z.guid().nullable().optional(),
        supports_provider_repair_snapshot: z.boolean().optional(),
        supports_message_state_presence: z.boolean().optional(),
        supports_rcs_send_attempt_ownership: z.boolean(),
        supports_rcs_epoch_qualified_ids: z.boolean(),
        supports_rcs_find_or_create_chat: z.boolean(),
        rcs_provider_epoch: z.string().refine(isRcsProviderEpoch).nullable(),
        supports_fcm_device_encryption: z.boolean(),
        supports_fcm_push_encryption_v3: z.boolean(),
        supports_fcm_push_key_rotation: z.boolean(),
        supports_scoped_device_credentials: z.boolean(),
        legacy_query_auth: z.boolean(),
        legacy_query_auth_deprecated: z.boolean(),
        legacy_query_auth_removal_date: z.literal(LEGACY_QUERY_AUTH_REMOVAL_DATE),
        supports_message_deleted: z.boolean(),
        supports_message_search: z.boolean(),
        supports_send_contact: z.boolean(),
        supports_icloud_account: z.boolean(),
        rcs: z.boolean(),
        supports_error_log_upload: z.boolean(),
        supports_apple_screening: z.boolean(),
        capabilities: z
            .object({
                imessage: z.object({ helper: z.boolean(), files: z.boolean(), extended: z.boolean() }).strict(),
                rcs: z
                    .object({
                        available: z.boolean(),
                        epoch: z.string().nullable(),
                        send_attempt_ownership: z.boolean()
                    })
                    .strict()
            })
            .strict()
            .optional()
    })
    .strict();
const CanonicalFcmPushUuidV4Schema = z.string().refine(isCanonicalFcmPushUuidV4, {
    message: "identity must be a canonical lowercase UUIDv4"
});
const RegisterDeviceResultSchema = z
    .object({
        id: z.string().min(1).max(256),
        pushEncryptionType: z
            .union([z.literal(FCM_PUSH_ENCRYPTION_TYPE), z.literal(FCM_PUSH_ENCRYPTION_TYPE_V3)])
            .optional(),
        pushEncryptionIdentity: z
            .object({
                serverInstallationId: CanonicalFcmPushUuidV4Schema,
                principalId: CanonicalFcmPushUuidV4Schema,
                deviceId: CanonicalFcmPushUuidV4Schema
            })
            .strict()
            .optional(),
        pushEncryptionKeyVersion: z.number().int().positive().safe().optional(),
        pushEncryptionRotationId: CanonicalFcmPushUuidV4Schema.optional(),
        pushEncryptionPreviousKeyExpiresAt: z.number().int().nonnegative().safe().optional()
    })
    .strict()
    .superRefine((value, context) => {
        const identity = value.pushEncryptionIdentity;
        const hasRotationId = value.pushEncryptionRotationId !== undefined;
        const hasPreviousExpiry = value.pushEncryptionPreviousKeyExpiresAt !== undefined;
        if (value.pushEncryptionType === FCM_PUSH_ENCRYPTION_TYPE_V3) {
            if (identity === undefined) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "V3 registration requires its authenticated identity"
                });
            } else if (value.id !== identity.deviceId) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "registration id must match the authenticated device identity"
                });
            }
            if (value.pushEncryptionKeyVersion === undefined) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "V3 registration requires its key version"
                });
            }
            if (hasRotationId !== hasPreviousExpiry) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "V3 rotation acknowledgement fields must be paired"
                });
            }
        } else if (
            identity !== undefined ||
            value.pushEncryptionKeyVersion !== undefined ||
            hasRotationId ||
            hasPreviousExpiry
        ) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                message: "registration V3 metadata requires the V3 encryption type"
            });
        }
    });
const RemoveDeviceResultSchema = z.object({ removed: z.string().min(1).max(256) }).strict();

const GetConfigExampleOutput = SanitizedConfigResultSchema.parse(sanitizeConfig(DEFAULT_CONFIG));
const GetConfigSnapshotExampleOutput = ConfigSnapshotResultSchema.parse({
    authority: {
        generation: "00000000-0000-4000-8000-000000000000",
        revision: 0
    },
    config: GetConfigExampleOutput
});

const DASHBOARD_ONLY_MESSAGE = "this configuration read is available only to the local dashboard";
const DASHBOARD_ONLY_ERROR = {
    status: 403,
    description:
        "The shared server password authenticates, but the configuration read carries file paths, share " +
        "addresses and hostnames that only the local dashboard needs. Phones use GET /api/v1/server/info.",
    type: "dashboard_only",
    retryable: false,
    exampleMessage: DASHBOARD_ONLY_MESSAGE,
    fallbackMessage: DASHBOARD_ONLY_MESSAGE
} as const satisfies OperationErrorContract;

class DashboardOnlyError extends Error {
    readonly status = 403;
    readonly type = "dashboard_only";

    constructor() {
        super(DASHBOARD_ONLY_MESSAGE);
        this.name = "DashboardOnlyError";
    }
}

/** The shared password may authenticate, but these answers belong to the dashboard session or Electron main. */
function rejectSharedPasswordPrincipal(ctx: OperationContext): void {
    if (ctx.principal?.kind === "shared-password") throw new DashboardOnlyError();
}

const MAX_REGISTERED_DEVICES = 256;
const DEVICE_REGISTRATION_LIMIT_MESSAGE =
    "registered device limit reached; remove an existing device before adding another";
const DEVICE_REGISTRATION_LIMIT_ERROR = {
    status: 409,
    description: "The installation already has the maximum number of distinct push delivery targets.",
    type: "device_registration_limit",
    retryable: false,
    exampleMessage: DEVICE_REGISTRATION_LIMIT_MESSAGE,
    fallbackMessage: DEVICE_REGISTRATION_LIMIT_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_TARGET_ALREADY_OWNED_MESSAGE = "push delivery target is already owned by another device";
const DEVICE_TARGET_ALREADY_OWNED_ERROR = {
    status: 409,
    description: "A scoped device tried to claim a push target already bound to another row.",
    type: "device_target_owned",
    retryable: false,
    exampleMessage: DEVICE_TARGET_ALREADY_OWNED_MESSAGE,
    fallbackMessage: DEVICE_TARGET_ALREADY_OWNED_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_ADOPTION_CLEANUP_INCOMPLETE_MESSAGE =
    "push registration adoption is incomplete; retry the same registration";
const DEVICE_ADOPTION_CLEANUP_INCOMPLETE_ERROR = {
    status: 503,
    description: "A scoped device was saved before its unmanaged legacy push row could be removed.",
    type: "device_adoption_cleanup_incomplete",
    retryable: true,
    exampleMessage: DEVICE_ADOPTION_CLEANUP_INCOMPLETE_MESSAGE,
    fallbackMessage: DEVICE_ADOPTION_CLEANUP_INCOMPLETE_MESSAGE
} as const satisfies OperationErrorContract;
const DEVICE_SELF_ONLY_MESSAGE = "device credential may remove only its own push registration";
const DEVICE_SELF_ONLY_ERROR = {
    status: 403,
    description: "A scoped device tried to remove another device's push registration.",
    type: "device_self_only",
    retryable: false,
    exampleMessage: DEVICE_SELF_ONLY_MESSAGE,
    fallbackMessage: DEVICE_SELF_ONLY_MESSAGE
} as const satisfies OperationErrorContract;
const FCM_V3_SCOPED_PRINCIPAL_REQUIRED_MESSAGE = "FCM V3 encryption requires an active scoped device credential";
const FCM_V3_SCOPED_PRINCIPAL_REQUIRED_ERROR = {
    status: 403,
    description: "FCM V3 enrollment was attempted without its durable scoped device principal.",
    type: "fcm_v3_scoped_principal_required",
    retryable: false,
    exampleMessage: FCM_V3_SCOPED_PRINCIPAL_REQUIRED_MESSAGE,
    fallbackMessage: FCM_V3_SCOPED_PRINCIPAL_REQUIRED_MESSAGE
} as const satisfies OperationErrorContract;
const FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_MESSAGE = "scoped FCM registration cannot select V2 encryption";
const FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_ERROR = {
    status: 409,
    description: "A scoped FCM principal tried to replace its identity-bound scheme with V2.",
    type: "fcm_scoped_v2_downgrade_forbidden",
    retryable: false,
    exampleMessage: FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_MESSAGE,
    fallbackMessage: FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_MESSAGE
} as const satisfies OperationErrorContract;
const FCM_PUSH_KEY_ROTATION_CONFLICT_MESSAGE = "FCM push key rotation conflicts with the active key version";
const FCM_PUSH_KEY_ROTATION_CONFLICT_ERROR = {
    status: 409,
    description:
        "A V3 key replacement named an older key version than the saved one, or a new key arrived without rotation metadata.",
    type: "fcm_push_key_rotation_conflict",
    retryable: false,
    exampleMessage: FCM_PUSH_KEY_ROTATION_CONFLICT_MESSAGE,
    fallbackMessage: FCM_PUSH_KEY_ROTATION_CONFLICT_MESSAGE
} as const satisfies OperationErrorContract;

class DeviceRegistrationLimitError extends Error {
    readonly status = DEVICE_REGISTRATION_LIMIT_ERROR.status;
    readonly type = DEVICE_REGISTRATION_LIMIT_ERROR.type;

    constructor() {
        super(DEVICE_REGISTRATION_LIMIT_MESSAGE);
        this.name = "DeviceRegistrationLimitError";
    }
}

class DeviceTargetAlreadyOwnedError extends Error {
    readonly status = DEVICE_TARGET_ALREADY_OWNED_ERROR.status;
    readonly type = DEVICE_TARGET_ALREADY_OWNED_ERROR.type;

    constructor() {
        super(DEVICE_TARGET_ALREADY_OWNED_MESSAGE);
        this.name = "DeviceTargetAlreadyOwnedError";
    }
}

class DeviceAdoptionCleanupIncompleteError extends Error {
    readonly status = DEVICE_ADOPTION_CLEANUP_INCOMPLETE_ERROR.status;
    readonly type = DEVICE_ADOPTION_CLEANUP_INCOMPLETE_ERROR.type;

    constructor() {
        super(DEVICE_ADOPTION_CLEANUP_INCOMPLETE_MESSAGE);
        this.name = "DeviceAdoptionCleanupIncompleteError";
    }
}

class DeviceSelfOnlyError extends Error {
    readonly status = DEVICE_SELF_ONLY_ERROR.status;
    readonly type = DEVICE_SELF_ONLY_ERROR.type;

    constructor() {
        super(DEVICE_SELF_ONLY_MESSAGE);
        this.name = "DeviceSelfOnlyError";
    }
}

class FcmV3ScopedPrincipalRequiredError extends Error {
    readonly status = FCM_V3_SCOPED_PRINCIPAL_REQUIRED_ERROR.status;
    readonly type = FCM_V3_SCOPED_PRINCIPAL_REQUIRED_ERROR.type;

    constructor() {
        super(FCM_V3_SCOPED_PRINCIPAL_REQUIRED_MESSAGE);
        this.name = "FcmV3ScopedPrincipalRequiredError";
    }
}

class FcmScopedV2DowngradeForbiddenError extends Error {
    readonly status = FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_ERROR.status;
    readonly type = FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_ERROR.type;

    constructor() {
        super(FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_MESSAGE);
        this.name = "FcmScopedV2DowngradeForbiddenError";
    }
}

class FcmPushKeyRotationConflictError extends Error {
    readonly status = FCM_PUSH_KEY_ROTATION_CONFLICT_ERROR.status;
    readonly type = FCM_PUSH_KEY_ROTATION_CONFLICT_ERROR.type;

    constructor() {
        super(FCM_PUSH_KEY_ROTATION_CONFLICT_MESSAGE);
        this.name = "FcmPushKeyRotationConflictError";
    }
}

/** A rotated key gets the number after the phone's previous key, with the usual overlap for the old one. */
function rotationResult(rotation: { id: string; previousKeyVersion: number }, nowMs: number) {
    const previousKeyExpiresAt = nowMs + FCM_PUSH_KEY_ROTATION_OVERLAP_MS;
    if (
        rotation.previousKeyVersion >= Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(previousKeyExpiresAt) ||
        previousKeyExpiresAt < 0
    ) {
        throw new FcmPushKeyRotationConflictError();
    }
    return { keyVersion: rotation.previousKeyVersion + 1, rotationId: rotation.id, previousKeyExpiresAt };
}

/** Device registration — the pluggable-provider model surfaces here as a
 *  discriminated union, so validation enforces the right field per provider. The FCM token and
 *  the Web Push endpoint also keep their limit in UTF-16 units, because the device store checks
 *  them again that way each time it reads a device back. */
const RegisterDeviceInput = z.discriminatedUnion("provider", [
    z.object({
        name: z.string().min(1).max(256),
        provider: z.literal("fcm"),
        token: z.string().min(1).max(4096).check(maxUtf16Units(4096)),
        pushEncryption: z
            .discriminatedUnion("type", [
                z
                    .object({
                        type: z.literal(FCM_PUSH_ENCRYPTION_TYPE),
                        key: z
                            .string()
                            .length(FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH)
                            .refine(isCanonicalFcmPushEncryptionKey, {
                                message: "key must be canonical base64url for exactly 32 bytes"
                            })
                    })
                    .strict(),
                z
                    .object({
                        type: z.literal(FCM_PUSH_ENCRYPTION_TYPE_V3),
                        key: z
                            .string()
                            .length(FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH)
                            .refine(isCanonicalFcmPushEncryptionKey, {
                                message: "key must be canonical base64url for exactly 32 bytes"
                            }),
                        rotation: z
                            .object({
                                id: CanonicalFcmPushUuidV4Schema,
                                previousKeyVersion: z.number().int().positive().safe()
                            })
                            .strict()
                            .optional()
                    })
                    .strict()
            ])
            .optional()
    }),
    z.object({
        name: z.string().min(1).max(256),
        provider: z.literal("webpush"),
        subscription: z.object({
            // The endpoint is fetched server-side on every push, so it's an SSRF sink: a
            // device could register an endpoint pointed at the daemon's own admin API or a
            // cloud metadata IP (169.254.169.254). Require a public HTTPS host (audit F16).
            endpoint: z
                .string()
                .max(4096)
                .check(maxUtf16Units(4096))
                .check(exactUrl())
                .refine(isPublicHttpsUrl, { message: "endpoint must be a public HTTPS host" }),
            keys: z.object({
                p256dh: z
                    .string()
                    .max(1024)
                    .refine(isValidWebPushP256dh, { message: "p256dh must be a valid P-256 public key" }),
                auth: z
                    .string()
                    .max(1024)
                    .refine(isValidWebPushAuth, { message: "auth must be a 16-byte Web Push secret" })
            })
        })
    })
]);
type RegisterDeviceInputValue = z.infer<typeof RegisterDeviceInput>;

function hasSameDeliveryTarget(device: Device, input: RegisterDeviceInputValue): boolean {
    if (input.provider === "fcm") return device.provider === "fcm" && device.token === input.token;
    return device.provider === "webpush" && device.subscription.endpoint === input.subscription.endpoint;
}

function hasVersionedFcmPushState(device: Device): boolean {
    return (
        device.provider === "fcm" &&
        (device.pushEncryptionType === FCM_PUSH_ENCRYPTION_TYPE_V3 ||
            device.pushEncryptionKeyVersion !== undefined ||
            device.pushEncryptionRotationId !== undefined ||
            device.pushEncryptionPreviousKeyExpiresAt !== undefined)
    );
}

function deliveryTargetKey(device: Device): string {
    return device.provider === "fcm" ? `fcm:${device.token}` : `webpush:${device.subscription.endpoint}`;
}

function compareDeviceSurvivors(left: Device, right: Device): number {
    if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

interface EnvironmentSnapshot {
    platform: string;
    node: string;
    findmyNeedsKeys: boolean;
    isMinMonterey: boolean;
}

export interface CoreOperationDeps {
    configStore: ConfigStore;
    configService: Pick<ConfigService, "snapshot">;
    /** Durable ownership and installation identity for scoped adoption and V3 enrollment. */
    deviceCredentials?: Pick<DeviceCredentialStore, "pushDeviceAuthority" | "authorize" | "serverInstallationId">;
    version: string;
    now?: () => number;
    /**
     * Whether this installation can resolve an RCS sidecar launch command. Defaults to false so
     * builds that do not wire the sidecar never advertise a capability they cannot provide.
     */
    rcsAvailable?: () => boolean;
    /** Exact pairing epoch admitted by the process-local RCS identity gate, when ready. */
    rcsProviderEpoch?: () => string | undefined;
    /** True only while send-attempt reservations are backed by the crash-safe persistence owner. */
    supportsRcsSendAttemptOwnership?: () => boolean;
    /** Injectable only so the environment contract can be tested without depending on the host OS. */
    environmentSnapshot?: () => EnvironmentSnapshot;
    /** Current product capability snapshot, derived by the composition root from runtime/build facts. */
    capabilityMatrix?: () => z.input<typeof AdminCapabilityMatrixResultSchema>;
    /** Shared test-push pipeline. Optional for composition/tests without a notification registry. */
    testPush?: () => Promise<{
        total: number;
        sent: number;
        failed: number;
        errors: string[];
        configured: boolean;
    }>;
    /**
     * Whether deletion detection is active (the DeletedMessageReader is enabled = this macOS has
     * the `chat_recoverable_message_join` table). Surfaced as `supports_message_deleted` so the app
     * can gate its `message-deleted` handling (schema-gaps P6). Optional/defaults to false — a
     * degraded read path or an older macOS reports the capability off.
     */
    supportsMessageDeleted?: boolean;
    /** Available only with a verified local source and durable, writable synchronization authority. */
    messageStateProviderEpoch?: () => string | null;
    /** Whether the live chat.db schema can return routable bounded message text hits. */
    supportsMessageSearch?: boolean;
    /**
     * Whether this run can make video previews (GET /api/v1/attachment/:guid/poster): the Electron
     * shell checked the bundled gator-video-poster and passed it to the daemon. Defaults to false.
     */
    supportsVideoPoster?: boolean;
    /** True only while the exact read-only Messages helper is authenticated. */
    supportsIMessageAvailability?: () => boolean;
    /** True only while the separately admitted read-only account helper command is live. */
    supportsIMessageAccountStatus?: () => boolean;
    /** True only while the independently gated, vetted alias mutation is live. */
    supportsIMessageAliasChange?: () => boolean;
    /** True only while the separately gated one-to-one iMessage read-state helper is live. */
    supportsIMessageReadState?: () => boolean;
    /** True only while the separately gated one-to-one iMessage typing helper is live. */
    supportsIMessageTyping?: () => boolean;
    /** True only for the separately admitted, authenticated one-to-one new-chat command. */
    supportsIMessageNewChat?: () => boolean;
    /** True only for the separately admitted one-to-one attachment-only helper command. */
    supportsIMessageAttachmentUpload?: () => boolean;
    /** True only while the independently gated, fixed-command M4A voice path is live. */
    supportsIMessageVoiceUpload?: () => boolean;
    /** True only while the separately gated PDF-capable attachment helper is live. */
    supportsIMessagePdfAttachmentUpload?: () => boolean;
    /** True only while the separately gated caption-capable attachment helper is live. */
    supportsIMessageAttachmentCaptionUpload?: () => boolean;
    /** True only for the separately gated, authenticated classic iMessage tapback command. */
    supportsIMessageReactions?: () => boolean;
    /** True only for the fixed plain-text expressive iMessage send command. */
    supportsIMessageEffects?: () => boolean;
    /** True only for the fixed bounded mention command targeting a proven iMessage group. */
    supportsIMessageMentions?: () => boolean;
    /** True only for bounded formatting in a proven existing one-to-one iMessage chat. */
    supportsIMessageFormattedMessages?: () => boolean;
    /** True only for the fixed exact-existing-group rename command. */
    supportsIMessageGroupRename?: () => boolean;
    /** True only for the fixed exact-existing-group photo set/remove commands. */
    supportsIMessageGroupPhoto?: () => boolean;
    /** True only for exact-roster addition of one reachable non-local group participant. */
    supportsIMessageGroupParticipantAdd?: () => boolean;
    /** True only for exact-roster removal of one existing non-local group participant. */
    supportsIMessageGroupParticipantRemove?: () => boolean;
    /** True only for leaving one exact existing iMessage group through the narrow helper command. */
    supportsIMessageGroupLeave?: () => boolean;
    /** FP-006: true only for a listed helper build, the owner setting on, and a connected helper. */
    supportsIMessageRestoredFeature?: (feature: IMessageRestoredFeature) => boolean;
    /** True only for the separately gated plain FaceTime-link command. */
    supportsFaceTimeLinkCreation?: () => boolean;
    /** True only for the separately gated one-target FaceTime call-start command. */
    supportsFaceTimeCallStart?: () => boolean;
    /** True only for the separately gated exact-call FaceTime answer command. */
    supportsFaceTimeCallAnswer?: () => boolean;
    /** True only for the separately gated exact-call FaceTime leave command. */
    supportsFaceTimeCallLeave?: () => boolean;
    /** True only for the fixed existing-chat plain-text part-zero reply command. */
    supportsIMessageReplies?: () => boolean;
    /** True only for the fixed recent, sent, plain-text part-zero edit command. */
    supportsIMessageEdit?: () => boolean;
    /** True only for the fixed short-window, sent, plain-text part-zero unsend command. */
    supportsIMessageUnsend?: () => boolean;
    /** True only while the fixed canonical-GUID plain-message helper command is live. */
    supportsIMessagePlainText?: () => boolean;
    /** True only for the dedicated exact whole-message deletion command. */
    supportsIMessageRemoteDelete?: () => boolean;
    /** True only for the dedicated server-generated location-card command. */
    supportsIMessageLocation?: () => boolean;
    /** True only while the separately enabled scheduler can use the live narrow file command. */
    supportsIMessageScheduledAttachment?: () => boolean;
    /** True only while the dedicated generated-vCard command is live. */
    supportsIMessageContact?: () => boolean;
}

/**
 * A representative slice of operations, each defined once and exposed on both
 * transports. The full ~39-handler surface is migrated incrementally by adding
 * operations here; the adapters and auth never change.
 */
export function buildCoreOperations(deps: CoreOperationDeps): Operation[] {
    const now = deps.now ?? (() => Date.now());
    const environmentSnapshot =
        deps.environmentSnapshot ??
        (() => ({
            platform: process.platform,
            node: process.versions.node,
            findmyNeedsKeys: isMinSonoma14_4(),
            isMinMonterey: detectMacOSVersion().major >= 12
        }));
    const capabilityMatrix =
        deps.capabilityMatrix ??
        (() =>
            buildAdminCapabilityMatrix({
                platform: process.platform,
                architecture: process.arch,
                deploymentMode: "headless",
                primaryListener: "loopback",
                localAdminAvailable: false,
                readPathAvailable: false,
                privateApiAvailable: false,
                rcsAvailable: false,
                zrokAvailable: false,
                autoStartAvailable: false
            }));
    const listDevicesContract = AdminDashboardOperations.listDevices;
    const sendTestNotificationContract = AdminDashboardOperations.sendTestNotification;
    const removeDeviceContract = AdminDashboardOperations.removeDevice;
    const purgeDevicesContract = AdminDashboardOperations.purgeDevices;
    let registerDeviceTail: Promise<void> = Promise.resolve();
    const serializeDeviceRegistration = <T>(work: () => Promise<T>): Promise<T> => {
        const admitted = registerDeviceTail.then(work);
        // Keep this registry's next admission usable even when the current store mutation rejects.
        registerDeviceTail = admitted.then(
            () => undefined,
            () => undefined
        );
        return admitted;
    };
    return [
        defineContractOperation({
            name: "ping",
            method: "GET",
            path: "/api/v1/ping",
            auth: false,
            input: NoInput,
            outputSchema: PingResultSchema,
            examples: [{ name: "alive", input: {}, output: { pong: true } }],
            summary: "Liveness check",
            handler: () => ({ pong: true as const })
        }),
        defineContractOperation({
            name: "server-info",
            method: "GET",
            path: "/api/v1/server/info",
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            outputSchema: ServerInfoResultSchema,
            examples: [
                {
                    name: "base-capabilities",
                    input: {},
                    output: {
                        version: "2.0.15",
                        server_version: "2.0.15",
                        os_version: "Sequoia 15.5",
                        private_api: false,
                        proxy_service: null,
                        supports_header_auth: true,
                        supports_socket_auth: true,
                        supports_download_grants: true,
                        supports_url_preview_proxy: true,
                        supports_video_poster: false,
                        supports_live_photo: true,
                        supports_rcs_text_with_attachment: true,
                        supports_imessage_text_with_attachment: false,
                        supports_imessage_availability: false,
                        supports_imessage_account_status: false,
                        supports_imessage_alias_change: false,
                        supports_imessage_read_state: false,
                        supports_imessage_typing: false,
                        supports_imessage_new_chat: false,
                        supports_imessage_attachment_upload: false,
                        supports_imessage_voice_upload: false,
                        supports_imessage_pdf_attachment_upload: false,
                        supports_imessage_attachment_caption_upload: false,
                        supports_imessage_reactions: false,
                        supports_imessage_reaction_temp_guid: true,
                        supports_imessage_effects: false,
                        supports_imessage_mentions: false,
                        supports_imessage_formatted_messages: false,
                        supports_imessage_plain_text: false,
                        supports_imessage_group_rename: false,
                        supports_imessage_group_photo: false,
                        supports_imessage_group_participant_add: false,
                        supports_imessage_group_participant_remove: false,
                        supports_imessage_group_leave: false,
                        supports_facetime_link_creation: false,
                        supports_facetime_call_start: false,
                        supports_facetime_call_answer: false,
                        supports_facetime_call_leave: false,
                        supports_imessage_replies: false,
                        supports_imessage_edit: false,
                        supports_imessage_unsend: false,
                        supports_imessage_remote_delete: false,
                        supports_imessage_location: false,
                        supports_imessage_scheduled_attachment: false,
                        supports_message_part_topology: true,
                        supports_repair_snapshot: true,
                        supports_rcs_send_attempt_ownership: false,
                        supports_rcs_epoch_qualified_ids: true,
                        supports_rcs_find_or_create_chat: true,
                        rcs_provider_epoch: null,
                        supports_fcm_device_encryption: true,
                        supports_fcm_push_encryption_v3: true,
                        supports_fcm_push_key_rotation: true,
                        supports_scoped_device_credentials: true,
                        legacy_query_auth: false,
                        legacy_query_auth_deprecated: true,
                        legacy_query_auth_removal_date: LEGACY_QUERY_AUTH_REMOVAL_DATE,
                        supports_message_deleted: true,
                        supports_message_search: true,
                        supports_send_contact: false,
                        supports_icloud_account: false,
                        rcs: false,
                        supports_error_log_upload: false,
                        supports_apple_screening: false,
                        capabilities: {
                            imessage: { helper: false, files: false, extended: false },
                            rcs: { available: false, epoch: null, send_attempt_ownership: false }
                        }
                    }
                }
            ],
            summary: "Server version and metadata",
            handler: () => {
                const cfg = deps.configStore.getConfig();
                // A probe that throws reads as "not available", like every per-feature switch.
                const live = (probe: () => boolean | undefined): boolean => {
                    try {
                        return probe() === true;
                    } catch {
                        return false;
                    }
                };
                const info = {
                    version: deps.version,
                    server_version: deps.version, // the field name upstream/the app reads
                    os_version: macOSVersionString(), // e.g. "Sequoia 15.5" for the app's macOS row
                    // The opaque helper is retired; no runtime dependency may promote this flag.
                    private_api: false,
                    proxy_service: cfg.tunnelProvider === "none" ? null : cfg.tunnelProvider,
                    // REST accepts Authorization: Bearer. Socket.IO uses its reviewed handshake
                    // auth/query fields; it does not claim to consume the HTTP Authorization header.
                    supports_header_auth: true,
                    supports_socket_auth: true,
                    supports_download_grants: true,
                    // The authenticated REST operation fetches only through the pinned outbound
                    // transport and returns image bytes inline instead of exposing remote URLs.
                    supports_url_preview_proxy: true,
                    // Video previews come from the bundled gator-video-poster, which runs sandboxed. The
                    // app asks for /attachment/:guid/poster only when this is true.
                    supports_video_poster: deps.supportsVideoPoster ?? false,
                    // Live Photos: attachments carry hasLivePhoto, and /attachment/:guid/live streams
                    // the clip. Plain file reads only, so every run supports it.
                    supports_live_photo: true,
                    // The reviewed RCS sidecar's single /send-media mutation carries one media part
                    // plus optional text. Clients must also require the live `rcs` capability.
                    supports_rcs_text_with_attachment: true,
                    // Broad text-with-attachment fidelity remains retired. The separately gated
                    // plain-caption upload does not promote this broad capability or `private_api`.
                    supports_imessage_text_with_attachment: false,
                    // This narrow live flag grants only POST /handle/availability/imessage. It must
                    // never promote the broad `private_api` mutation authority above.
                    supports_imessage_availability: (() => {
                        try {
                            return deps.supportsIMessageAvailability?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    // This grants only GET /imessage/account/status, never the retired iCloud
                    // alias mutation or broad Private API authority.
                    supports_imessage_account_status: (() => {
                        try {
                            return deps.supportsIMessageAccountStatus?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_alias_change: (() => {
                        try {
                            return deps.supportsIMessageAliasChange?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_read_state: (() => {
                        try {
                            return deps.supportsIMessageReadState?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_typing: (() => {
                        try {
                            return deps.supportsIMessageTyping?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_new_chat: (() => {
                        try {
                            return deps.supportsIMessageNewChat?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_attachment_upload: (() => {
                        try {
                            return deps.supportsIMessageAttachmentUpload?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_voice_upload: (() => {
                        try {
                            return deps.supportsIMessageVoiceUpload?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_pdf_attachment_upload: (() => {
                        try {
                            return (
                                deps.supportsIMessageAttachmentUpload?.() === true &&
                                deps.supportsIMessagePdfAttachmentUpload?.() === true
                            );
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_attachment_caption_upload: (() => {
                        try {
                            return (
                                deps.supportsIMessageAttachmentUpload?.() === true &&
                                deps.supportsIMessageAttachmentCaptionUpload?.() === true
                            );
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_reactions: (() => {
                        try {
                            return deps.supportsIMessageReactions?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    // POST /message/react takes an optional tempGuid retry key for iMessage tapbacks. It is
                    // an API shape only; whether a tapback can be sent is the reaction flags' job.
                    supports_imessage_reaction_temp_guid: true,
                    supports_imessage_effects: (() => {
                        try {
                            return deps.supportsIMessageEffects?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_mentions: (() => {
                        try {
                            return deps.supportsIMessageMentions?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_formatted_messages: (() => {
                        try {
                            return deps.supportsIMessageFormattedMessages?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_group_rename: (() => {
                        try {
                            return deps.supportsIMessageGroupRename?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_group_photo: (() => {
                        try {
                            return deps.supportsIMessageGroupPhoto?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_group_participant_add: (() => {
                        try {
                            return deps.supportsIMessageGroupParticipantAdd?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_group_participant_remove: (() => {
                        try {
                            return deps.supportsIMessageGroupParticipantRemove?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_group_leave: (() => {
                        try {
                            return deps.supportsIMessageGroupLeave?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_facetime_link_creation: (() => {
                        try {
                            return deps.supportsFaceTimeLinkCreation?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_facetime_call_start: (() => {
                        try {
                            return deps.supportsFaceTimeCallStart?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_facetime_call_answer: (() => {
                        try {
                            return deps.supportsFaceTimeCallAnswer?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_facetime_call_leave: (() => {
                        try {
                            return deps.supportsFaceTimeCallLeave?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_replies: (() => {
                        try {
                            return deps.supportsIMessageReplies?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_edit: (() => {
                        try {
                            return deps.supportsIMessageEdit?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_unsend: (() => {
                        try {
                            return deps.supportsIMessageUnsend?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_plain_text: (() => {
                        try {
                            return deps.supportsIMessagePlainText?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_remote_delete: (() => {
                        try {
                            return deps.supportsIMessageRemoteDelete?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_location: (() => {
                        try {
                            return deps.supportsIMessageLocation?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    supports_imessage_scheduled_attachment: (() => {
                        try {
                            return (
                                deps.supportsIMessageAttachmentUpload?.() === true &&
                                deps.supportsIMessageScheduledAttachment?.() === true
                            );
                        } catch {
                            return false;
                        }
                    })(),
                    // Current serializers emit bounded Apple part identity and explicit
                    // `complete:false` when a lean/malformed row cannot prove it.
                    supports_message_part_topology: true,
                    // This advertises protocol availability. A begin request can still return a
                    // typed 409/503 when RCS is active or Apple chat.db is temporarily unavailable.
                    supports_repair_snapshot: true,
                    // Exact attempt correlation is safe to advertise only while the reservation
                    // ledger survives process restart. Missing or failed discovery stays closed.
                    supports_rcs_send_attempt_ownership: (() => {
                        try {
                            return deps.supportsRcsSendAttemptOwnership?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    // Every app-facing RCS identity emitted by this build is pairing-qualified.
                    supports_rcs_epoch_qualified_ids: true,
                    // POST /rcs/chat/find-or-create exists; the route itself refuses while RCS is off.
                    supports_rcs_find_or_create_chat: true,
                    rcs_provider_epoch: (() => {
                        try {
                            const providerEpoch = deps.rcsProviderEpoch?.();
                            return isRcsProviderEpoch(providerEpoch) ? providerEpoch : null;
                        } catch {
                            return null;
                        }
                    })(),
                    // A key-aware client must see this capability and the matching registration
                    // acknowledgement. Stripping the optional registration extension can therefore
                    // produce only a detectable metadata-only result, never a legacy ciphertext.
                    supports_fcm_device_encryption: true,
                    supports_fcm_push_encryption_v3: true,
                    supports_fcm_push_key_rotation: true,
                    supports_scoped_device_credentials: true,
                    // Retained as a protocol-compatibility field. Runtime support was removed.
                    legacy_query_auth: false,
                    legacy_query_auth_deprecated: true,
                    legacy_query_auth_removal_date: LEGACY_QUERY_AUTH_REMOVAL_DATE,
                    // Deletion detection active (Recently-Deleted table present + reader enabled),
                    // so clients may subscribe to `message-deleted` (schema-gaps P6).
                    supports_message_deleted: deps.supportsMessageDeleted ?? false,
                    ...(() => {
                        if (!deps.messageStateProviderEpoch) return {};
                        let epoch: string | null = null;
                        try {
                            epoch = deps.messageStateProviderEpoch();
                        } catch {
                            /* fail closed */
                        }
                        return {
                            supports_message_state_sync: epoch !== null,
                            message_state_sync_version: 1 as const,
                            imessage_provider_epoch: epoch,
                            supports_provider_repair_snapshot: epoch !== null,
                            supports_message_state_presence: epoch !== null
                        };
                    })(),
                    // Search is advertised only when the live schema supports message identity,
                    // portable ordering, visibility filtering, and mandatory chat routing.
                    supports_message_search: deps.supportsMessageSearch ?? false,
                    // RCS contact cards remain gated by `rcs`; this live flag grants only the
                    // dedicated generated-vCard command for an existing one-to-one iMessage chat.
                    // FP-006 switches: each false unless the running helper is a listed FP-006
                    // build AND the owner turned on imessageRestoredFeaturesEnabled.
                    ...Object.fromEntries(
                        IMESSAGE_RESTORED_FEATURES.map(feature => {
                            try {
                                return [feature, deps.supportsIMessageRestoredFeature?.(feature) === true];
                            } catch {
                                return [feature, false];
                            }
                        })
                    ),
                    // The multi-file upload route's limits, so the app follows the server instead of a
                    // hard-coded number (older servers omit them: 100 MiB per file, 200 MiB per message).
                    imessage_restored_attachment_max_file_bytes: IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
                    imessage_restored_attachment_max_total_bytes: IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES,
                    supports_send_contact: (() => {
                        try {
                            return deps.supportsIMessageContact?.() === true;
                        } catch {
                            return false;
                        }
                    })(),
                    // The `icloud/account` endpoints require the retired Private API helper, so this
                    // build cannot advertise account info or send-from alias discovery.
                    supports_icloud_account: false,
                    // RCS is a usable client capability only when the operator enabled it AND this
                    // ARM64 installation can actually launch its reviewed sidecar.
                    rcs: cfg.rcsEnabled && (deps.rcsAvailable?.() ?? false),
                    // Live capability: the app uploads client error reports only when the operator
                    // has turned ingestion on.
                    supports_error_log_upload: cfg.errorLogIngestionEnabled,
                    // Live capability: chats carry `isFiltered` and messages `isSpam` only while the
                    // operator has turned `exposeAppleScreening` on.
                    supports_apple_screening: cfg.exposeAppleScreening === true,
                    // The compact live state behind every per-feature `supports_*` switch above. App
                    // and server ship together, so a client needs only these facts, not one flag per
                    // route. The per-feature switches stay until the app stops reading them.
                    capabilities: {
                        imessage: {
                            helper: live(() => deps.supportsIMessageNewChat?.()),
                            files: live(() => deps.supportsIMessageAttachmentUpload?.()),
                            extended: live(() => deps.supportsIMessageRestoredFeature?.(IMESSAGE_RESTORED_FEATURES[0]))
                        },
                        rcs: {
                            available: cfg.rcsEnabled && live(() => deps.rcsAvailable?.()),
                            epoch: (() => {
                                try {
                                    const providerEpoch = deps.rcsProviderEpoch?.();
                                    return isRcsProviderEpoch(providerEpoch) ? providerEpoch : null;
                                } catch {
                                    return null;
                                }
                            })(),
                            send_attempt_ownership: live(() => deps.supportsRcsSendAttemptOwnership?.())
                        }
                    }
                } satisfies ServerInfoV1;
                return info;
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getEnvironment,
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            examples: [
                {
                    name: "macos-environment",
                    input: {},
                    output: ENVIRONMENT_INFO_FIXTURE
                }
            ],
            summary: "Server runtime and macOS feature-gate status",
            handler: () => ({ version: deps.version, ...environmentSnapshot() })
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getCapabilityMatrix,
            auth: true,
            deviceScopes: ["server:read"],
            input: NoInput,
            examples: [
                {
                    name: "packaged-arm64",
                    input: {},
                    output: ADMIN_CAPABILITY_MATRIX_FIXTURE
                }
            ],
            summary: "Product capability maturity, scope, and current runtime availability",
            handler: capabilityMatrix
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getFcmStatus,
            auth: true,
            input: NoInput,
            examples: [
                {
                    name: "configured",
                    input: {},
                    output: FCM_STATUS_CONFIGURED_FIXTURE
                }
            ],
            summary: "Firebase Cloud Messaging configuration status",
            handler: () => {
                const fcm = deps.configStore.getConfig().notifications.fcm;
                const account = parseServiceAccount(fcm.serviceAccount ?? null);
                return {
                    configured: Boolean(account) && fcm.enabled,
                    projectId: account?.projectId ?? null,
                    clientEmail: account?.clientEmail ?? null,
                    oauthClientConfigured: Boolean(fcm.oauthClientId)
                };
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getWebPushStatus,
            auth: true,
            input: NoInput,
            examples: [
                {
                    name: "configured",
                    input: {},
                    output: WEBPUSH_STATUS_CONFIGURED_FIXTURE
                }
            ],
            summary: "Web Push VAPID configuration status",
            handler: () => {
                const webpush = deps.configStore.getConfig().notifications.webpush;
                return {
                    publicKey: webpush.vapidPublicKey || null,
                    enabled: webpush.enabled,
                    configured: Boolean(webpush.vapidPublicKey && webpush.vapidPrivateKey),
                    subject: webpush.vapidSubject ?? ""
                };
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getConfig,
            auth: true,
            errors: [DASHBOARD_ONLY_ERROR],
            input: AdminDashboardOperations.getConfig.inputSchema,
            outputSchema: AdminDashboardOperations.getConfig.outputSchema,
            examples: [{ name: "default-config", input: {}, output: GetConfigExampleOutput }],
            summary: "Current configuration (secrets stripped); dashboard only",
            handler: ctx => {
                rejectSharedPasswordPrincipal(ctx);
                return sanitizeConfig(deps.configStore.getConfig()) as z.input<typeof SanitizedConfigResultSchema>;
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.getConfigSnapshot,
            auth: true,
            errors: [DASHBOARD_ONLY_ERROR],
            input: NoInput,
            outputSchema: AdminDashboardOperations.getConfigSnapshot.outputSchema,
            examples: [{ name: "initial-config", input: {}, output: GetConfigSnapshotExampleOutput }],
            summary: "Current configuration with boot-scoped commit authority (secrets stripped); dashboard only",
            handler: ctx => {
                rejectSharedPasswordPrincipal(ctx);
                const snapshot = deps.configService.snapshot();
                return {
                    authority: snapshot.authority,
                    config: sanitizeConfig(snapshot.config)
                } as z.input<typeof ConfigSnapshotResultSchema>;
            }
        }),
        defineContractOperation({
            name: listDevicesContract.name,
            method: listDevicesContract.method,
            path: listDevicesContract.path,
            auth: true,
            input: NoInput,
            outputSchema: listDevicesContract.outputSchema,
            examples: [
                {
                    name: "registered-devices",
                    input: {},
                    output: LIST_DEVICES_SUCCESS_FIXTURE
                }
            ],
            summary: "Registered push devices (safe metadata only)",
            handler: async () => ({ devices: (await deps.configStore.listDevices()).map(toDeviceSummary) })
        }),
        defineContractOperation({
            name: sendTestNotificationContract.name,
            method: sendTestNotificationContract.method,
            path: sendTestNotificationContract.path,
            auth: true,
            adminOnly: true,
            input: NoInput,
            outputSchema: sendTestNotificationContract.outputSchema,
            examples: [
                {
                    name: "delivery-counts",
                    input: {},
                    output: SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE
                }
            ],
            summary: "Send one test notification to each registered delivery target",
            handler: async () => {
                const result = deps.testPush
                    ? await deps.testPush()
                    : { total: 0, sent: 0, failed: 0, errors: [], configured: false };
                return {
                    total: result.total,
                    sent: result.sent,
                    failed: result.failed,
                    configured: result.configured
                };
            }
        }),
        defineContractOperation({
            name: "register-device",
            method: "POST",
            path: "/api/v1/devices",
            auth: true,
            deviceScopes: ["push:self"],
            input: RegisterDeviceInput,
            outputSchema: RegisterDeviceResultSchema,
            errors: [
                DEVICE_REGISTRATION_LIMIT_ERROR,
                DEVICE_TARGET_ALREADY_OWNED_ERROR,
                DEVICE_ADOPTION_CLEANUP_INCOMPLETE_ERROR,
                FCM_V3_SCOPED_PRINCIPAL_REQUIRED_ERROR,
                FCM_SCOPED_V2_DOWNGRADE_FORBIDDEN_ERROR,
                FCM_PUSH_KEY_ROTATION_CONFLICT_ERROR,
                SECRET_STORAGE_UNAVAILABLE_ERROR
            ],
            examples: [
                {
                    name: "fcm-device",
                    input: { name: "Example phone", provider: "fcm", token: "example-registration-token" },
                    output: { id: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Register a device for push (any provider)",
            handler: async (ctx, input) =>
                await serializeDeviceRegistration(async () => {
                    const devices = await deps.configStore.listDevices();
                    const principal = ctx.principal;
                    const requestsV3 =
                        input.provider === "fcm" && input.pushEncryption?.type === FCM_PUSH_ENCRYPTION_TYPE_V3;
                    const requestsV2 =
                        input.provider === "fcm" && input.pushEncryption?.type === FCM_PUSH_ENCRYPTION_TYPE;
                    if (requestsV3 && principal?.kind !== "device") {
                        throw new FcmV3ScopedPrincipalRequiredError();
                    }
                    if (
                        requestsV2 &&
                        (principal?.kind === "device" ||
                            devices.some(
                                device => hasSameDeliveryTarget(device, input) && hasVersionedFcmPushState(device)
                            ))
                    ) {
                        // A compatibility administrator may create a new V2 target, but can never
                        // replace an already-migrated token and erase its V3 generation metadata.
                        throw new FcmScopedV2DowngradeForbiddenError();
                    }
                    if (principal?.kind === "device") {
                        const durableV3Principal = requestsV3
                            ? deps.deviceCredentials?.authorize(principal, ["push:self"])
                            : undefined;
                        if (
                            requestsV3 &&
                            (durableV3Principal?.result !== "ok" ||
                                durableV3Principal.credential.credentialId !== principal.credentialId ||
                                durableV3Principal.credential.deviceId !== principal.deviceId)
                        ) {
                            throw new FcmV3ScopedPrincipalRequiredError();
                        }
                        const v3RegistrationIdentity =
                            requestsV3 && durableV3Principal?.result === "ok"
                                ? {
                                      serverInstallationId: deps.deviceCredentials!.serverInstallationId(),
                                      principalId: durableV3Principal.credential.credentialId,
                                      deviceId: durableV3Principal.credential.deviceId
                                  }
                                : undefined;
                        if (
                            v3RegistrationIdentity !== undefined &&
                            (!isCanonicalFcmPushUuidV4(v3RegistrationIdentity.serverInstallationId) ||
                                !isCanonicalFcmPushUuidV4(v3RegistrationIdentity.principalId) ||
                                !isCanonicalFcmPushUuidV4(v3RegistrationIdentity.deviceId))
                        ) {
                            throw new Error("FCM V3 registration identity is invalid");
                        }
                        const owned = devices.find(device => device.id === principal.deviceId);
                        const matchingOtherRows = devices
                            .filter(device => device.id !== principal.deviceId && hasSameDeliveryTarget(device, input))
                            .sort(compareDeviceSurvivors);
                        if (matchingOtherRows.length > 0) {
                            // A matching row may be the same phone's old shared-password registration.
                            // Adopt it only when the complete durable credential inventory proves that
                            // every old row is unmanaged. Revoked credentials remain in managedDeviceIds,
                            // so restoring a stale push row cannot transfer their former authority.
                            const authority = deps.deviceCredentials?.pushDeviceAuthority(["push:self"]);
                            if (
                                authority === undefined ||
                                matchingOtherRows.some(device => authority.managedDeviceIds.has(device.id))
                            ) {
                                throw new DeviceTargetAlreadyOwnedError();
                            }
                        }
                        if (
                            owned === undefined &&
                            matchingOtherRows.length === 0 &&
                            new Set(devices.map(device => deliveryTargetKey(device))).size >= MAX_REGISTERED_DEVICES
                        ) {
                            throw new DeviceRegistrationLimitError();
                        }
                        // Prefer an explicit versioned rotation. During an id-only adoption, carry
                        // forward only a V2 key: V3 authenticates its old principal/device identity
                        // and therefore must never be silently rebound under a different credential.
                        const adoptionSource =
                            input.provider === "fcm" && input.pushEncryption === undefined
                                ? (matchingOtherRows.find(
                                      device =>
                                          device.provider === "fcm" &&
                                          device.pushEncryptionKey !== undefined &&
                                          (device.pushEncryptionType ?? FCM_PUSH_ENCRYPTION_TYPE) ===
                                              FCM_PUSH_ENCRYPTION_TYPE
                                  ) ?? matchingOtherRows[0])
                                : matchingOtherRows[0];
                        const inheritedPushEncryptionKey =
                            input.provider === "fcm" &&
                            input.pushEncryption === undefined &&
                            (owned === undefined || !hasVersionedFcmPushState(owned)) &&
                            adoptionSource?.provider === "fcm" &&
                            (adoptionSource.pushEncryptionType ?? FCM_PUSH_ENCRYPTION_TYPE) === FCM_PUSH_ENCRYPTION_TYPE
                                ? adoptionSource.pushEncryptionKey
                                : undefined;
                        const inheritedPushEncryptionType =
                            inheritedPushEncryptionKey === undefined ? undefined : FCM_PUSH_ENCRYPTION_TYPE;
                        const pushEncryptionKey =
                            input.provider === "fcm"
                                ? (input.pushEncryption?.key ?? inheritedPushEncryptionKey)
                                : undefined;
                        const pushEncryptionType =
                            input.provider === "fcm"
                                ? (input.pushEncryption?.type ?? inheritedPushEncryptionType)
                                : undefined;
                        const prior = owned ?? adoptionSource;
                        let pushEncryptionKeyVersion: number | undefined;
                        let pushEncryptionRotationId: string | undefined;
                        let pushEncryptionPreviousKeyExpiresAt: number | undefined;
                        let acknowledgedRotation: { id: string; previousKeyExpiresAt: number } | undefined;
                        if (requestsV3 && input.provider === "fcm") {
                            const registration = input.pushEncryption;
                            if (registration?.type !== FCM_PUSH_ENCRYPTION_TYPE_V3) {
                                throw new FcmPushKeyRotationConflictError();
                            }
                            const currentV3 =
                                owned?.provider === "fcm" &&
                                owned.pushEncryptionKey !== undefined &&
                                owned.pushEncryptionType === FCM_PUSH_ENCRYPTION_TYPE_V3
                                    ? owned
                                    : undefined;
                            if (currentV3 === undefined) {
                                // The push row can disappear (dashboard Remove or Purge, a dead FCM
                                // token, or a key that can no longer be unsealed) while the phone
                                // keeps its own key numbering. The server keeps no previous key, so
                                // the number is only a counter shared with the phone. Accepting the
                                // phone's number invents nothing: pushes use only the new key.
                                // Refusing would leave the phone's encrypted push stuck until it re-pairs.
                                if (registration.rotation === undefined) {
                                    pushEncryptionKeyVersion = 1;
                                } else {
                                    const rotated = rotationResult(registration.rotation, now());
                                    pushEncryptionKeyVersion = rotated.keyVersion;
                                    pushEncryptionRotationId = rotated.rotationId;
                                    pushEncryptionPreviousKeyExpiresAt = rotated.previousKeyExpiresAt;
                                    acknowledgedRotation = {
                                        id: rotated.rotationId,
                                        previousKeyExpiresAt: rotated.previousKeyExpiresAt
                                    };
                                }
                            } else {
                                const currentVersion = currentV3.pushEncryptionKeyVersion ?? 1;
                                if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
                                    throw new FcmPushKeyRotationConflictError();
                                }
                                if (registration.key === currentV3.pushEncryptionKey) {
                                    if (registration.rotation === undefined) {
                                        // Ordinary token/name refresh: preserve the durable generation
                                        // and its last overlap metadata, but do not make this response look
                                        // like an acknowledgement for a rotation the request did not carry.
                                        pushEncryptionKeyVersion = currentVersion;
                                        pushEncryptionRotationId = currentV3.pushEncryptionRotationId;
                                        pushEncryptionPreviousKeyExpiresAt =
                                            currentV3.pushEncryptionPreviousKeyExpiresAt;
                                    } else if (
                                        currentV3.pushEncryptionRotationId === registration.rotation.id &&
                                        currentVersion === registration.rotation.previousKeyVersion + 1 &&
                                        currentV3.pushEncryptionPreviousKeyExpiresAt !== undefined
                                    ) {
                                        // The first commit succeeded but its response was lost.
                                        // Returning the exact persisted result makes the retry safe
                                        // across a process restart without advancing twice.
                                        pushEncryptionKeyVersion = currentVersion;
                                        pushEncryptionRotationId = currentV3.pushEncryptionRotationId;
                                        pushEncryptionPreviousKeyExpiresAt =
                                            currentV3.pushEncryptionPreviousKeyExpiresAt;
                                        acknowledgedRotation = {
                                            id: currentV3.pushEncryptionRotationId,
                                            previousKeyExpiresAt: currentV3.pushEncryptionPreviousKeyExpiresAt
                                        };
                                    } else {
                                        throw new FcmPushKeyRotationConflictError();
                                    }
                                } else {
                                    // A previous version older than the saved one is a stale retry.
                                    // An equal one gives the usual currentVersion + 1. A higher one
                                    // means the row was re-created at version 1 after a removal while
                                    // the phone kept counting, so follow the phone.
                                    if (
                                        registration.rotation === undefined ||
                                        registration.rotation.previousKeyVersion < currentVersion
                                    ) {
                                        throw new FcmPushKeyRotationConflictError();
                                    }
                                    const rotated = rotationResult(registration.rotation, now());
                                    pushEncryptionKeyVersion = rotated.keyVersion;
                                    pushEncryptionRotationId = rotated.rotationId;
                                    pushEncryptionPreviousKeyExpiresAt = rotated.previousKeyExpiresAt;
                                    acknowledgedRotation = {
                                        id: rotated.rotationId,
                                        previousKeyExpiresAt: rotated.previousKeyExpiresAt
                                    };
                                }
                            }
                        } else if (
                            input.provider === "fcm" &&
                            input.pushEncryption === undefined &&
                            prior?.provider === "fcm"
                        ) {
                            // A metadata-only refresh must not erase the durable generation used
                            // to make a later V3 rotation version-bound and idempotent.
                            pushEncryptionKeyVersion = prior.pushEncryptionKeyVersion;
                            pushEncryptionRotationId = prior.pushEncryptionRotationId;
                            pushEncryptionPreviousKeyExpiresAt = prior.pushEncryptionPreviousKeyExpiresAt;
                        }
                        const base = {
                            id: principal.deviceId,
                            name: input.name,
                            createdAt: prior?.createdAt ?? now(),
                            ...(prior === undefined ? {} : { lastActiveAt: now() })
                        };
                        const device: Device =
                            input.provider === "fcm"
                                ? {
                                      ...base,
                                      provider: "fcm",
                                      token: input.token,
                                      ...(pushEncryptionKey === undefined
                                          ? {}
                                          : { pushEncryptionKey, pushEncryptionType }),
                                      ...(pushEncryptionKeyVersion === undefined ? {} : { pushEncryptionKeyVersion }),
                                      ...(pushEncryptionRotationId === undefined ? {} : { pushEncryptionRotationId }),
                                      ...(pushEncryptionPreviousKeyExpiresAt === undefined
                                          ? {}
                                          : { pushEncryptionPreviousKeyExpiresAt })
                                  }
                                : { ...base, provider: "webpush", subscription: input.subscription };
                        await deps.configStore.upsertDevice(device);
                        if (matchingOtherRows.length > 0) {
                            // ConfigStore has no cross-row transaction. Publish the credential-owned
                            // row first so a cleanup failure can temporarily duplicate delivery but can
                            // never erase the phone's only target. The same request is an idempotent retry.
                            try {
                                for (const legacy of matchingOtherRows) {
                                    await deps.configStore.removeDevice(legacy.id);
                                }
                                const remaining = await deps.configStore.listDevices();
                                if (
                                    remaining.some(candidate => matchingOtherRows.some(row => row.id === candidate.id))
                                ) {
                                    throw new Error("legacy push registration remained after cleanup");
                                }
                            } catch {
                                throw new DeviceAdoptionCleanupIncompleteError();
                            }
                        }
                        if (requestsV3 && v3RegistrationIdentity !== undefined) {
                            const acknowledgement: FcmPushEncryptionRegistrationResultV3 = {
                                id: device.id,
                                pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                                pushEncryptionIdentity: v3RegistrationIdentity,
                                pushEncryptionKeyVersion: pushEncryptionKeyVersion!,
                                ...(acknowledgedRotation === undefined
                                    ? {}
                                    : {
                                          pushEncryptionRotationId: acknowledgedRotation.id,
                                          pushEncryptionPreviousKeyExpiresAt: acknowledgedRotation.previousKeyExpiresAt
                                      })
                            };
                            return acknowledgement;
                        }
                        return {
                            id: device.id,
                            ...(input.provider === "fcm" && input.pushEncryption !== undefined
                                ? { pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE }
                                : {})
                        };
                    }
                    const matches = devices
                        .filter(device => hasSameDeliveryTarget(device, input))
                        .sort(compareDeviceSurvivors);
                    // A legacy refresh has no replacement key. If a restored/legacy database has
                    // duplicate rows for one FCM target, retain an already-enrolled row instead of
                    // deleting its key merely because an older metadata-only duplicate sorts first.
                    const keep =
                        input.provider === "fcm" && input.pushEncryption === undefined
                            ? (matches.find(hasVersionedFcmPushState) ??
                              matches.find(
                                  device => device.provider === "fcm" && device.pushEncryptionKey !== undefined
                              ) ??
                              matches[0])
                            : matches[0];
                    if (
                        keep === undefined &&
                        new Set(devices.map(device => deliveryTargetKey(device))).size >= MAX_REGISTERED_DEVICES
                    ) {
                        throw new DeviceRegistrationLimitError();
                    }
                    const base = {
                        id: keep?.id ?? randomUUID(),
                        name: input.name,
                        createdAt: keep?.createdAt ?? now(),
                        ...(keep === undefined ? {} : { lastActiveAt: now() })
                    };
                    const pushEncryptionKey = input.provider === "fcm" ? input.pushEncryption?.key : undefined;
                    const pushEncryptionType = input.provider === "fcm" ? input.pushEncryption?.type : undefined;
                    const retainedV3Metadata =
                        input.provider === "fcm" && input.pushEncryption === undefined && keep?.provider === "fcm"
                            ? {
                                  pushEncryptionKeyVersion: keep.pushEncryptionKeyVersion,
                                  pushEncryptionRotationId: keep.pushEncryptionRotationId,
                                  pushEncryptionPreviousKeyExpiresAt: keep.pushEncryptionPreviousKeyExpiresAt
                              }
                            : undefined;
                    const device: Device =
                        input.provider === "fcm"
                            ? {
                                  ...base,
                                  provider: "fcm",
                                  token: input.token,
                                  ...(pushEncryptionKey === undefined ? {} : { pushEncryptionKey, pushEncryptionType }),
                                  ...(retainedV3Metadata?.pushEncryptionKeyVersion === undefined
                                      ? {}
                                      : { pushEncryptionKeyVersion: retainedV3Metadata.pushEncryptionKeyVersion }),
                                  ...(retainedV3Metadata?.pushEncryptionRotationId === undefined
                                      ? {}
                                      : { pushEncryptionRotationId: retainedV3Metadata.pushEncryptionRotationId }),
                                  ...(retainedV3Metadata?.pushEncryptionPreviousKeyExpiresAt === undefined
                                      ? {}
                                      : {
                                            pushEncryptionPreviousKeyExpiresAt:
                                                retainedV3Metadata.pushEncryptionPreviousKeyExpiresAt
                                        })
                              }
                            : { ...base, provider: "webpush", subscription: input.subscription };

                    // The store has no multi-row transaction. Commit the deterministic survivor
                    // first, then surface any duplicate-cleanup failure so a later registration can
                    // retry cleanup without ever deleting the one valid delivery target.
                    await deps.configStore.upsertDevice(device);
                    for (const duplicate of matches) {
                        if (duplicate.id !== device.id) await deps.configStore.removeDevice(duplicate.id);
                    }
                    return {
                        id: device.id,
                        ...(pushEncryptionKey === undefined ? {} : { pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE })
                    };
                })
        }),
        defineContractOperation({
            name: removeDeviceContract.name,
            method: removeDeviceContract.method,
            path: removeDeviceContract.path,
            auth: true,
            adminOnly: true,
            input: removeDeviceContract.inputSchema,
            outputSchema: removeDeviceContract.outputSchema,
            examples: [
                {
                    name: "removed-device",
                    input: { id: DEVICE_SUMMARY_FIXTURE.id },
                    output: { removed: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Remove one registered push device as a local administrator",
            handler: async (_ctx, input) => {
                await deps.configStore.removeDevice(input.id);
                return { removed: input.id };
            }
        }),
        defineContractOperation({
            name: purgeDevicesContract.name,
            method: purgeDevicesContract.method,
            path: purgeDevicesContract.path,
            auth: true,
            adminOnly: true,
            input: NoInput,
            outputSchema: purgeDevicesContract.outputSchema,
            examples: [{ name: "purged", input: {}, output: PURGE_DEVICES_SUCCESS_FIXTURE }],
            summary: "Remove every registered push device",
            handler: async () => ({ removed: await deps.configStore.purgeDevices() })
        }),
        defineContractOperation({
            name: "remove-device",
            method: "DELETE",
            path: "/api/v1/devices/:id",
            auth: true,
            deviceScopes: ["push:self"],
            input: z.object({ id: z.string().min(1) }),
            outputSchema: RemoveDeviceResultSchema,
            errors: [DEVICE_SELF_ONLY_ERROR],
            examples: [
                {
                    name: "removed-device",
                    input: { id: DEVICE_SUMMARY_FIXTURE.id },
                    output: { removed: DEVICE_SUMMARY_FIXTURE.id }
                }
            ],
            summary: "Remove a registered device",
            handler: async (ctx, input) => {
                if (ctx.principal?.kind === "device" && input.id !== ctx.principal.deviceId) {
                    throw new DeviceSelfOnlyError();
                }
                await deps.configStore.removeDevice(input.id);
                return { removed: input.id };
            }
        })
    ];
}
