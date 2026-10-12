import { z } from "zod";
import { MESSAGE_PART_INDEX_MAX, type ContactCardV1 } from "@bluebubbles/protocol";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import { BridgeUnavailableError } from "../execute";
import {
    messageDispatchMayHaveOccurred,
    type MessageSender,
    type MultipartPart,
    type SendResult
} from "../../messaging/MessageSender";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../../messaging/idempotencyFingerprint";
import {
    createMessagingGateway,
    type MessagingAttachmentAdmission,
    type MessagingIMessageOnlyResult,
    type MessagingMutationResult,
    type MessagingNewChatAdmission,
    type MessagingReactionResult,
    type MessagingTextSendAdmission,
    type UnsupportedRcsActionName
} from "../../messaging/MessagingGateway";
import { buildVCard, contactFileName } from "../../messaging/vcard";
import { buildVLocation, VLOCATION_FILE_NAME } from "../../messaging/vlocation";
import type { RcsSender } from "../../rcs/RcsSender";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid, rcsChatGuid } from "../../rcs/rcsMapping";
import { isRcsProviderEpoch, RCS_MESSAGE_GUID_PREFIX } from "../../rcs/rcsProviderIdentity";
import type { RcsSidecarConversation } from "../../rcs/rcsTypes";
import type { RcsMediaDispatchGate } from "../../rcs/rcsMediaDispatchGate";
import { RcsUnavailableError } from "./rcsOperations";
import { IMessageNewChatInputSchema } from "../../private-api/IMessageNewChatCreator";
import {
    IMessageReadStateInvalidTargetError,
    IMessageReadStateUnavailableError,
    isValidIMessageReadStateGuid,
    type IMessageReadStateSender
} from "../../private-api/IMessageReadStateSender";
import {
    IMessageTypingInvalidTargetError,
    IMessageTypingUnavailableError,
    isValidIMessageTypingGuid,
    type IMessageTypingSender
} from "../../private-api/IMessageTypingSender";
import {
    IMESSAGE_CONTACT_MAX_BYTES,
    IMESSAGE_CONTACT_REPLAY_TTL_MS,
    IMessageContactUnavailableError
} from "../../private-api/IMessageContactSender";
import {
    IMESSAGE_REPLY_REPLAY_TTL_MS,
    IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES,
    IMessageReplyUnavailableError
} from "../../private-api/IMessageReplySender";
import {
    IMESSAGE_LOCATION_REPLAY_TTL_MS,
    IMessageLocationUnavailableError
} from "../../private-api/IMessageLocationSender";
import {
    IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES,
    IMessageEditInvalidTargetError,
    IMessageEditUnavailableError,
    type IMessageEditSender
} from "../../private-api/IMessageEditSender";
import {
    IMessageUnsendInvalidTargetError,
    IMessageUnsendUnavailableError,
    type IMessageUnsendSender
} from "../../private-api/IMessageUnsendSender";
import {
    isValidIMessageRemoteDeleteChatGuid,
    isValidIMessageRemoteDeleteMessageGuid,
    IMessageRemoteDeleteInvalidTargetError,
    IMessageRemoteDeleteUnavailableError,
    type IMessageRemoteDeleteSender
} from "../../private-api/IMessageRemoteDeleteSender";
import {
    IMESSAGE_EFFECT_IDS,
    IMESSAGE_EFFECT_REPLAY_TTL_MS,
    IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES,
    IMessageEffectInvalidTargetError,
    IMessageEffectOutcomeUnknownError,
    IMessageEffectUnavailableError,
    type IMessageEffectSender
} from "../../private-api/IMessageEffectSender";
import {
    areValidIMessageMentionRanges,
    IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES,
    IMESSAGE_MENTION_MAX_RANGES,
    IMESSAGE_MENTION_REPLAY_TTL_MS,
    IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES,
    isValidIMessageMentionAddress,
    isValidIMessageMentionChatGuid,
    isValidIMessageMentionMessage,
    IMessageMentionInvalidTargetError,
    IMessageMentionOutcomeUnknownError,
    IMessageMentionUnavailableError,
    type IMessageMentionSender
} from "../../private-api/IMessageMentionSender";
import {
    areValidIMessageFormattedRanges,
    IMESSAGE_FORMATTED_MAX_RANGES,
    IMESSAGE_FORMATTED_REPLAY_TTL_MS,
    IMESSAGE_FORMATTED_STYLES,
    IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES,
    isValidIMessageFormattedChatGuid,
    isValidIMessageFormattedMessage,
    IMessageFormattedInvalidTargetError,
    IMessageFormattedOutcomeUnknownError,
    IMessageFormattedUnavailableError,
    type IMessageFormattedSender
} from "../../private-api/IMessageFormattedSender";
import {
    IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES,
    IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS,
    isValidIMessageTextAcknowledgement,
    isValidIMessageTextChatGuid,
    isValidIMessageTextMessage,
    IMessageTextInvalidTargetError,
    IMessageTextOutcomeUnknownError,
    IMessageTextRejectedError,
    IMessageTextUnavailableError,
    type IMessageTextSender
} from "../../private-api/IMessageTextSender";
import {
    IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES,
    IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS,
    IMessageGroupRenameInvalidTargetError,
    IMessageGroupRenameOutcomeUnknownError,
    IMessageGroupRenameUnavailableError,
    type IMessageGroupRenameSender
} from "../../private-api/IMessageGroupRenameSender";
import {
    assertExistingIMessageGroupPhotoTarget,
    IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS,
    IMessageGroupPhotoOutcomeUnknownError,
    IMessageGroupPhotoUnavailableError,
    type IMessageGroupPhotoSender
} from "../../private-api/IMessageGroupPhotoSender";
import {
    assertIMessageGroupParticipantCandidate,
    IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS,
    IMessageGroupParticipantAddInvalidTargetError,
    IMessageGroupParticipantAddOutcomeUnknownError,
    IMessageGroupParticipantAddUnavailableError,
    IMessageGroupParticipantAddressSchema,
    proveExistingIMessageGroupParticipantRoster,
    type IMessageGroupParticipantAdder
} from "../../private-api/IMessageGroupParticipantAdder";
import {
    assertIMessageGroupParticipantRemovalCandidate,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS,
    IMessageGroupParticipantRemoveOutcomeUnknownError,
    IMessageGroupParticipantRemoveUnavailableError,
    proveExistingIMessageGroupParticipantRemovalRoster,
    type IMessageGroupParticipantRemover
} from "../../private-api/IMessageGroupParticipantRemover";
import {
    IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS,
    IMessageGroupLeaveOutcomeUnknownError,
    IMessageGroupLeaveUnavailableError,
    proveExistingIMessageGroupLeaveRoster,
    type IMessageGroupLeaver
} from "../../private-api/IMessageGroupLeaver";
import type { IMessageAvailabilityReader } from "../../private-api/IMessageAvailabilityReader";
import type { IMessageAccountStatusReader } from "../../private-api/IMessageAccountStatusReader";

const RCS_EXAMPLE_CHAT_GUID = rcsChatGuid("example-conversation", "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4");

const RcsAttemptGuidSchema = z
    .string()
    .uuid()
    .max(RCS_ATTEMPT_GUID_MAX_CHARS)
    .describe("Server-owned UUID for the admitted RCS physical send attempt; omitted for iMessage results.");
const RcsClientAttemptGenerationSchema = z
    .number()
    .int()
    .min(1)
    .max(RCS_CLIENT_ATTEMPT_GENERATION_MAX)
    .describe("App-owned retry generation; requires a nonempty tempGuid and is round-tripped for RCS.");
const isBoundedTempGuid = (value: string): boolean =>
    Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
    Buffer.from(value, "utf8").toString("utf8") === value;
const ContactVCardValueSchema = z
    .string()
    .max(1024)
    // CR/LF are escaped by the vCard builder; other control bytes are never valid contact data.
    // eslint-disable-next-line no-control-regex -- Explicitly reject forbidden control bytes at this boundary.
    .refine(value => !/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value), {
        message: "contact fields cannot contain control characters"
    });
const ContactVCardRequiredValueSchema = z
    .string()
    .min(1)
    .max(1024)
    // eslint-disable-next-line no-control-regex -- Explicitly reject forbidden control bytes at this boundary.
    .refine(value => !/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value), {
        message: "contact fields cannot contain control characters"
    });
const TempGuidInputSchema = z
    .string()
    .describe(`Logical send identity; well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes.`);
const RcsTempGuidResultSchema = z
    .string()
    .min(1)
    .refine(isBoundedTempGuid, {
        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
    });
const SendResultSchema = z
    .object({
        guid: z.string().min(1).optional(),
        viaPrivateApi: z.boolean()
    })
    .strict();
const IMessageTextResultSchema = z
    .object({
        guid: z
            .string()
            .refine(isValidIMessageTextAcknowledgement, { message: "guid must be a canonical native UUID" }),
        tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid),
        viaPrivateApi: z.literal(true)
    })
    .strict();
const IMessageEffectResultSchema = z
    .object({
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    value.trim() === value &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must be a bounded exact identifier" }
            ),
        viaPrivateApi: z.literal(true)
    })
    .strict();
const IMessageMentionResultSchema = z
    .object({
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    value.trim() === value &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must be a bounded exact identifier" }
            ),
        viaPrivateApi: z.literal(true)
    })
    .strict();
const IMessageFormattedResultSchema = z
    .object({
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    value.trim() === value &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must be a bounded exact identifier" }
            ),
        viaPrivateApi: z.literal(true)
    })
    .strict();
const IMessageGroupRenameResultSchema = z
    .object({
        renamed: z.literal(true),
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    /^iMessage;\+;.+$/s.test(value) &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must identify one bounded iMessage group" }
            ),
        displayName: z
            .string()
            .refine(value => value.trim().length > 0 && !/\p{Cc}/u.test(value))
            .refine(
                value =>
                    Buffer.byteLength(value, "utf8") <= IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES &&
                    Buffer.from(value, "utf8").toString("utf8") === value
            )
    })
    .strict();
const IMessageGroupPhotoRemoveResultSchema = z
    .object({
        removed: z.literal(true),
        guid: z.string().min(1),
        operation: z.literal("remove")
    })
    .strict();
const IMessageGroupParticipantAddResultSchema = z
    .object({
        added: z.literal(true),
        guid: z.string().min(1),
        address: IMessageGroupParticipantAddressSchema
    })
    .strict();
const IMessageGroupParticipantRemoveResultSchema = z
    .object({
        removed: z.literal(true),
        guid: z.string().min(1),
        address: IMessageGroupParticipantAddressSchema
    })
    .strict();
const IMessageGroupLeaveResultSchema = z
    .object({
        left: z.literal(true),
        guid: z.string().min(1)
    })
    .strict();
const RcsAttemptAwareSendResultSchema = z.union([
    SendResultSchema,
    z
        .object({
            guid: z.string().min(1),
            viaPrivateApi: z.literal(false),
            attemptGuid: RcsAttemptGuidSchema,
            clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
        })
        .strict()
]);
const NewChatResultSchema = z.union([
    z.object({ guid: z.string().min(1) }).strict(),
    z
        .object({
            guid: z.string().min(1),
            tempGuid: RcsTempGuidResultSchema,
            attemptGuid: RcsAttemptGuidSchema,
            clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
        })
        .strict()
]);
const IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR = {
    status: 503,
    type: "imessage_new_chat_unavailable",
    retryable: true,
    description: "The narrow iMessage new-chat helper is not admitted or is disconnected.",
    exampleMessage: "iMessage new-chat helper is temporarily unavailable",
    fallbackMessage: "iMessage new-chat helper is temporarily unavailable"
} as const satisfies OperationErrorContract;
const StartedTypingResultSchema = z.object({ typing: z.literal(true) }).strict();
const StoppedTypingResultSchema = z.object({ typing: z.literal(false) }).strict();
const IMESSAGE_TYPING_ERRORS = [
    {
        status: 400,
        type: "imessage_typing_invalid_target",
        retryable: false,
        description: "The target is not an existing one-to-one iMessage chat or its GUID is malformed.",
        fallbackMessage: "The iMessage typing target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_typing_unavailable",
        retryable: true,
        description: "No typing command was dispatched because the narrow helper is disabled or disconnected.",
        fallbackMessage: "iMessage typing is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_typing_rejected",
        retryable: false,
        description: "The helper rejected the fixed typing command.",
        fallbackMessage: "The iMessage typing command was rejected"
    },
    {
        status: 409,
        type: "imessage_typing_outcome_unknown",
        retryable: false,
        description: "A typing command may have run, but its acknowledgement was lost.",
        fallbackMessage: "The iMessage typing outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_READ_STATE_ERRORS = [
    {
        status: 400,
        type: "imessage_read_state_invalid_target",
        retryable: false,
        description: "The target is not an existing one-to-one iMessage chat or its GUID is malformed.",
        fallbackMessage: "The iMessage read-state target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_read_state_unavailable",
        retryable: true,
        description: "No read-state command was dispatched because the narrow helper is disabled or disconnected.",
        fallbackMessage: "iMessage read state is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_read_state_rejected",
        retryable: false,
        description: "The helper rejected the fixed read-state command.",
        fallbackMessage: "The iMessage read-state command was rejected"
    },
    {
        status: 409,
        type: "imessage_read_state_outcome_unknown",
        retryable: false,
        description: "A read-state command may have run, but its acknowledgement was lost.",
        fallbackMessage: "The iMessage read-state outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_EDIT_ERRORS = [
    {
        status: 400,
        type: "imessage_edit_invalid_target",
        retryable: false,
        description:
            "The target is not an exact recent, sent, non-retracted part-zero text message in a one-to-one iMessage chat.",
        fallbackMessage: "The iMessage edit target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_edit_unavailable",
        retryable: true,
        description: "No edit was dispatched because the dedicated helper command is disabled or disconnected.",
        fallbackMessage: "iMessage editing is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_edit_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed edit command.",
        fallbackMessage: "The iMessage edit command was rejected"
    },
    {
        status: 409,
        type: "imessage_edit_outcome_unknown",
        retryable: false,
        description: "The edit may have run, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage edit outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_UNSEND_ERRORS = [
    {
        status: 400,
        type: "imessage_unsend_invalid_target",
        retryable: false,
        description:
            "The target is not an exact recent, sent, non-retracted part-zero plain-text message in a one-to-one iMessage chat.",
        fallbackMessage: "The iMessage unsend target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_unsend_unavailable",
        retryable: true,
        description: "No unsend was dispatched because the dedicated helper command is disabled or disconnected.",
        fallbackMessage: "iMessage unsend is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_unsend_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed unsend command.",
        fallbackMessage: "The iMessage unsend command was rejected"
    },
    {
        status: 409,
        type: "imessage_unsend_outcome_unknown",
        retryable: false,
        description: "The unsend may have run, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage unsend outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_REMOTE_DELETE_ERRORS = [
    {
        status: 400,
        type: "imessage_remote_delete_invalid_target",
        retryable: false,
        description: "The target is not one exact visible message in an existing iMessage chat.",
        fallbackMessage: "The iMessage remote-delete target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_remote_delete_unavailable",
        retryable: true,
        description: "No deletion was dispatched because the dedicated helper command is disabled or disconnected.",
        fallbackMessage: "iMessage remote deletion is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_remote_delete_rejected",
        retryable: false,
        description: "The helper proved it rejected the exact whole-message deletion before invoking it.",
        fallbackMessage: "The iMessage remote-delete command was rejected"
    },
    {
        status: 409,
        type: "imessage_remote_delete_outcome_unknown",
        retryable: false,
        description: "The whole-message deletion may have run, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage remote-delete outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_EFFECT_ERRORS = [
    {
        status: 400,
        type: "imessage_effect_invalid_target",
        retryable: false,
        description:
            "The target is not an exact existing one-to-one iMessage chat, or the plain text/effect is invalid.",
        fallbackMessage: "The iMessage effect target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_effect_unavailable",
        retryable: true,
        description:
            "No effect message was dispatched because the dedicated helper command is disabled or disconnected.",
        fallbackMessage: "iMessage effects are temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_effect_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed effect command before dispatch.",
        fallbackMessage: "The iMessage effect send was rejected"
    },
    {
        status: 409,
        type: "imessage_effect_outcome_unknown",
        retryable: false,
        description: "The effect message may have been sent, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage effect send outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_MENTION_ERRORS = [
    {
        status: 400,
        type: "imessage_mention_invalid_target",
        retryable: false,
        description:
            "The target is not an exact existing iMessage group, a requested address is not a participant, or the mention payload is invalid.",
        fallbackMessage: "The iMessage mention target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_mention_unavailable",
        retryable: true,
        description:
            "No mention message was dispatched because the participant proof or dedicated helper command is unavailable.",
        fallbackMessage: "iMessage mentions are temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_mention_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed mention command before dispatch.",
        fallbackMessage: "The iMessage mention send was rejected"
    },
    {
        status: 409,
        type: "imessage_mention_outcome_unknown",
        retryable: false,
        description: "The mention message may have been sent, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage mention send outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_FORMATTED_MESSAGE_ERRORS = [
    {
        status: 400,
        type: "imessage_formatted_message_invalid_target",
        retryable: false,
        description:
            "The target is not an exact existing one-to-one iMessage chat, or the bounded formatting payload is invalid.",
        fallbackMessage: "The formatted iMessage target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_formatted_message_unavailable",
        retryable: true,
        description:
            "No formatted message was dispatched because durable retry protection or the dedicated helper command is unavailable.",
        fallbackMessage: "Formatted iMessages are temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_formatted_message_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed formatted-message command before dispatch.",
        fallbackMessage: "The formatted iMessage send was rejected"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_PLAIN_TEXT_ERRORS = [
    {
        status: 400,
        type: "imessage_plain_text_invalid_target",
        retryable: false,
        description:
            "The target is not an exact existing one-to-one iMessage chat or the bounded plain text is invalid.",
        fallbackMessage: "The plain iMessage target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_plain_text_unavailable",
        retryable: true,
        description:
            "No plain message was dispatched because the dedicated helper or durable retry protection is unavailable.",
        fallbackMessage: "Plain iMessage sending is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_plain_text_rejected",
        retryable: false,
        description: "The authenticated helper proved the plain-message command stopped before native dispatch.",
        fallbackMessage: "The plain iMessage send was rejected"
    },
    {
        status: 409,
        type: "imessage_plain_text_outcome_unknown",
        retryable: false,
        description: "The plain message may have been sent, so this request must not be replayed or downgraded.",
        fallbackMessage: "The plain iMessage send outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_RENAME_ERRORS = [
    {
        status: 400,
        type: "imessage_group_rename_invalid_target",
        retryable: false,
        description: "The target is not an exact existing iMessage group, or the new name is invalid.",
        fallbackMessage: "The iMessage group rename target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_rename_unavailable",
        retryable: true,
        description: "No rename was dispatched because the dedicated helper command is disabled or disconnected.",
        fallbackMessage: "iMessage group rename is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_rename_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed group rename command.",
        fallbackMessage: "The iMessage group rename was rejected"
    },
    {
        status: 409,
        type: "imessage_group_rename_outcome_unknown",
        retryable: false,
        description: "The group may have been renamed, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage group rename outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_PHOTO_ERRORS = [
    {
        status: 400,
        type: "imessage_group_photo_invalid_target",
        retryable: false,
        description: "The target is not one exact existing iMessage group with a proven participant roster.",
        fallbackMessage: "The iMessage group photo target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_photo_unavailable",
        retryable: true,
        description: "No photo mutation was dispatched because durable retry protection or the helper is unavailable.",
        fallbackMessage: "iMessage group photos are temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_photo_rejected",
        retryable: false,
        description: "The helper definitely rejected the fixed group-photo command before mutation.",
        fallbackMessage: "The iMessage group photo change was rejected"
    },
    {
        status: 409,
        type: "imessage_group_photo_outcome_unknown",
        retryable: false,
        description: "The group photo may have changed, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage group photo change outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS = [
    {
        status: 400,
        type: "imessage_group_participant_add_invalid_target",
        retryable: false,
        description:
            "The target is not a reachable canonical phone/email outside the exact group's participants and local aliases.",
        fallbackMessage: "The iMessage group participant target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_participant_add_unavailable",
        retryable: true,
        description:
            "No invitation was dispatched because an exact roster, alias, availability, durable-ledger, or helper proof is unavailable.",
        fallbackMessage: "iMessage group participant addition is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_participant_add_rejected",
        retryable: false,
        description: "The helper definitely refused the exact participant invitation before invoking the mutation.",
        fallbackMessage: "The iMessage group participant addition was rejected"
    },
    {
        status: 409,
        type: "imessage_group_participant_add_outcome_unknown",
        retryable: false,
        description: "The participant may have been invited, but exact confirmation was lost or invalid.",
        fallbackMessage: "The iMessage group participant addition outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS = [
    {
        status: 400,
        type: "imessage_group_participant_remove_invalid_target",
        retryable: false,
        description:
            "The target is not an existing non-local canonical participant in an eligible exact iMessage group.",
        fallbackMessage: "The iMessage group participant removal target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_participant_remove_unavailable",
        retryable: true,
        description:
            "No removal was dispatched because an exact roster, alias, durable-ledger, or helper proof is unavailable.",
        fallbackMessage: "iMessage group participant removal is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_participant_remove_rejected",
        retryable: false,
        description: "The helper definitely refused the exact participant removal before invoking the mutation.",
        fallbackMessage: "The iMessage group participant removal was rejected"
    },
    {
        status: 409,
        type: "imessage_group_participant_remove_outcome_unknown",
        retryable: false,
        description: "The participant may have been removed, but exact confirmation was lost or invalid.",
        fallbackMessage: "The iMessage group participant removal outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_LEAVE_ERRORS = [
    {
        status: 400,
        type: "imessage_group_leave_invalid_target",
        retryable: false,
        description: "The target is not an exact existing leave-eligible iMessage group.",
        fallbackMessage: "The iMessage group leave target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_leave_unavailable",
        retryable: true,
        description:
            "No leave was dispatched because an exact roster, durable ledger, or dedicated helper proof is unavailable.",
        fallbackMessage: "iMessage group leave is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_leave_rejected",
        retryable: false,
        description: "The helper definitely refused the exact group leave before invoking the mutation.",
        fallbackMessage: "The iMessage group leave was rejected"
    },
    {
        status: 409,
        type: "imessage_group_leave_outcome_unknown",
        retryable: false,
        description: "The group may have been left, but the reviewed helper cannot confirm that outcome exactly.",
        fallbackMessage: "The iMessage group leave outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const ReadResultSchema = z.object({ read: z.literal(true) }).strict();
const UnsentResultSchema = z.object({ unsent: z.literal(true), guid: z.string().min(1) }).strict();
const IMessageRemoteDeleteResultSchema = z.object({ deleted: z.literal(true), guid: z.string().min(1) }).strict();
const UnreadResultSchema = z.object({ unread: z.literal(true) }).strict();
const DeletedResultSchema = z.object({ deleted: z.literal(true) }).strict();
const UNSUPPORTED_RCS_REACTION_ERROR = {
    status: 400,
    type: "unsupported_rcs_reaction",
    retryable: false,
    description: "The selected tapback has no representation supported by RCS.",
    exampleMessage: "This tapback is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_STOP_TYPING_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no stop-typing capability.",
    exampleMessage: "Stopping typing is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_MARK_UNREAD_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no mark-unread capability.",
    exampleMessage: "Marking a chat unread is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

const UNSUPPORTED_RCS_MUTATION_ERROR = {
    status: 400,
    type: "unsupported_rcs_action",
    retryable: false,
    description: "The RCS sidecar has no edit, unsend, group-management, or delete capability for this action.",
    exampleMessage: "This action is not supported for RCS.",
    fallbackMessage: "This action is not supported for RCS."
} as const satisfies OperationErrorContract;

/**
 * Complete inventory of action operations that must reject an RCS chat/message before any
 * iMessage-helper dispatch. The operation descriptors, gateway result adapter, and OpenAPI
 * regression share its exported action union so a newly classified unsupported action cannot
 * silently omit its public error contract.
 */
export const UNSUPPORTED_RCS_ACTION_ERRORS = {
    "stop-typing": UNSUPPORTED_RCS_STOP_TYPING_ERROR,
    "mark-chat-unread": UNSUPPORTED_RCS_MARK_UNREAD_ERROR,
    "edit-message": UNSUPPORTED_RCS_MUTATION_ERROR,
    "unsend-message": UNSUPPORTED_RCS_MUTATION_ERROR,
    "leave-chat": UNSUPPORTED_RCS_MUTATION_ERROR,
    "remove-group-icon": UNSUPPORTED_RCS_MUTATION_ERROR,
    "delete-chat": UNSUPPORTED_RCS_MUTATION_ERROR,
    "delete-message": UNSUPPORTED_RCS_MUTATION_ERROR
} as const satisfies Record<UnsupportedRcsActionName, OperationErrorContract>;

const RCS_UNAVAILABLE_OPERATION_ERROR = {
    status: 503,
    type: "rcs_unavailable",
    retryable: true,
    description: "The RCS bridge is disabled, unavailable, or not wired for this action.",
    exampleMessage: "The RCS bridge is temporarily unavailable. Try again in a moment.",
    fallbackMessage: "The RCS bridge is temporarily unavailable. Try again in a moment."
} as const satisfies OperationErrorContract;

const BRIDGE_UNAVAILABLE_OPERATION_ERROR = {
    status: 503,
    type: "bridge_unavailable",
    retryable: true,
    description: "The RCS bridge is restarting and cannot accept this action yet.",
    exampleMessage: "the RCS bridge is restarting — retry shortly",
    fallbackMessage: "the RCS bridge is restarting — retry shortly"
} as const satisfies OperationErrorContract;

const IDEMPOTENCY_OPERATION_ERRORS = [
    {
        status: 400,
        type: "idempotency_key_invalid",
        retryable: false,
        description: "The supplied idempotency key is oversized or malformed, or a retry generation lacks a key.",
        exampleMessage: "the idempotency key is invalid",
        fallbackMessage: "the idempotency key is invalid"
    },
    {
        status: 409,
        type: "idempotency_key_reused",
        retryable: false,
        description: "The idempotency key was already reserved for a different request.",
        exampleMessage: "the idempotency key was already used for a different request",
        fallbackMessage: "the idempotency key was already used for a different request"
    },
    {
        status: 503,
        type: "idempotency_capacity_exhausted",
        retryable: true,
        description: "The bounded idempotency ledger has no capacity for another send.",
        exampleMessage: "idempotency capacity is temporarily exhausted",
        fallbackMessage: "idempotency capacity is temporarily exhausted"
    },
    {
        status: 503,
        type: "idempotency_persistence_unavailable",
        retryable: true,
        description: "The durable idempotency ledger is temporarily unavailable.",
        exampleMessage: "idempotency persistence is temporarily unavailable",
        fallbackMessage: "idempotency persistence is temporarily unavailable"
    },
    {
        status: 500,
        type: "idempotency_outcome_unknown",
        retryable: false,
        description: "The original send may have occurred, so this idempotency key is held fail-closed.",
        exampleMessage: "the original send outcome is unknown; the same idempotency key was not dispatched again",
        fallbackMessage: "the original send outcome is unknown; the same idempotency key was not dispatched again"
    }
] as const satisfies readonly OperationErrorContract[];

/**
 * Inventory of action handlers that can use the bridge-readiness or idempotency helpers below.
 * Helper arguments are narrowed from this map, while operation metadata is generated from the
 * same source. A newly capable action therefore cannot compile until it joins this inventory, and
 * the contract regression test verifies that every inventoried action publishes the matching
 * runtime/OpenAPI errors.
 */
export const ACTION_OPERATION_ERROR_CAPABILITIES = {
    "send-message": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "new-chat": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-attachment": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-contact": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-location": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-effect": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-mention": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-formatted-message": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-text": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "rename-imessage-group": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "remove-group-icon": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "add-imessage-group-participant": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "remove-imessage-group-participant": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "leave-chat": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-reaction": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "start-typing": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "mark-chat-read": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false }
} as const satisfies Record<string, { rcsUnavailable: boolean; bridgeUnavailable: boolean; idempotency: boolean }>;

type ActionErrorCapabilityName = keyof typeof ACTION_OPERATION_ERROR_CAPABILITIES;
type ActionNameWithCapability<Capability extends "rcsUnavailable" | "bridgeUnavailable" | "idempotency"> = {
    [Name in ActionErrorCapabilityName]: (typeof ACTION_OPERATION_ERROR_CAPABILITIES)[Name][Capability] extends true
        ? Name
        : never;
}[ActionErrorCapabilityName];
type IdempotentActionName = ActionNameWithCapability<"idempotency">;

function actionOperationErrors(
    name: ActionErrorCapabilityName,
    additional: readonly OperationErrorContract[] = []
): readonly OperationErrorContract[] {
    const capabilities = ACTION_OPERATION_ERROR_CAPABILITIES[name];
    return [
        ...(capabilities.rcsUnavailable ? [RCS_UNAVAILABLE_OPERATION_ERROR] : []),
        ...(capabilities.bridgeUnavailable ? [BRIDGE_UNAVAILABLE_OPERATION_ERROR] : []),
        ...(capabilities.idempotency ? IDEMPOTENCY_OPERATION_ERRORS : []),
        ...additional
    ];
}

class UnsupportedRcsReactionError extends Error {
    readonly status = UNSUPPORTED_RCS_REACTION_ERROR.status;
    readonly type = UNSUPPORTED_RCS_REACTION_ERROR.type;

    constructor() {
        super(UNSUPPORTED_RCS_REACTION_ERROR.exampleMessage);
        this.name = "UnsupportedRcsReactionError";
    }
}

class UnsupportedRcsActionError extends Error {
    readonly status = 400;
    readonly type = "unsupported_rcs_action";

    constructor(action: UnsupportedRcsActionName) {
        super(UNSUPPORTED_RCS_ACTION_ERRORS[action].exampleMessage);
        this.name = "UnsupportedRcsActionError";
    }
}

const ATTACHMENT_STAGING_ERRORS = [
    {
        status: 413,
        description: "The decoded attachment exceeds the bounded staging request capacity.",
        type: "staging_request_too_large",
        retryable: false,
        exampleMessage: "upload exceeds the maximum staging capacity"
    },
    {
        status: 503,
        description: "The aggregate attachment staging quota is temporarily exhausted.",
        type: "staging_quota_exceeded",
        retryable: true,
        exampleMessage: "upload staging capacity is temporarily exhausted"
    },
    {
        status: 503,
        description: "The attachment staging object-count limit is temporarily exhausted.",
        type: "staging_object_limit",
        retryable: true,
        exampleMessage: "too many attachment uploads are already in progress"
    },
    {
        status: 503,
        description: "Attachment staging cannot reserve enough free disk space.",
        type: "staging_space_low",
        retryable: true,
        exampleMessage: "attachment staging disk has insufficient free space"
    },
    {
        status: 503,
        description: "Attachment staging capacity could not be checked safely.",
        type: "staging_check_failed",
        retryable: true,
        exampleMessage: "upload staging capacity check failed"
    }
] as const satisfies readonly OperationErrorContract[];

const RCS_ATTACHMENT_DISPATCH_ERRORS = [
    {
        status: 413,
        description: "The RCS attachment exceeds the bounded background-dispatch byte budget.",
        type: "rcs_dispatch_too_large",
        retryable: false,
        exampleMessage: "RCS media exceeds the background dispatch byte budget"
    },
    {
        status: 503,
        description: "RCS background attachment-dispatch capacity is temporarily exhausted.",
        type: "rcs_dispatch_busy",
        retryable: true,
        exampleMessage: "RCS media dispatch capacity is temporarily exhausted"
    }
] as const satisfies readonly OperationErrorContract[];

const ATTACHMENT_DISPATCH_ERRORS = [
    ...ATTACHMENT_STAGING_ERRORS,
    ...RCS_ATTACHMENT_DISPATCH_ERRORS
] as const satisfies readonly OperationErrorContract[];

const IMESSAGE_CONTACT_ERRORS = [
    {
        status: 400,
        description: "The contact target is not an existing one-to-one iMessage chat.",
        type: "imessage_contact_invalid_target",
        retryable: false,
        exampleMessage: "The iMessage contact target is invalid or unavailable"
    },
    {
        status: 413,
        description: "The generated iMessage contact card exceeds the dedicated helper limit.",
        type: "imessage_contact_too_large",
        retryable: false,
        exampleMessage: "The generated iMessage contact card is too large"
    },
    {
        status: 503,
        description: "The dedicated iMessage contact helper command is not currently available.",
        type: "imessage_contact_unavailable",
        retryable: true,
        exampleMessage: "iMessage contact cards are temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const IMESSAGE_REPLY_ERRORS = [
    {
        status: 400,
        description: "The reply target is not an exact message in an existing one-to-one iMessage chat.",
        type: "imessage_reply_invalid_target",
        retryable: false,
        exampleMessage: "The iMessage reply target is invalid or unavailable"
    },
    {
        status: 503,
        description: "No reply was dispatched because the dedicated helper command is disabled or disconnected.",
        type: "imessage_reply_unavailable",
        retryable: true,
        exampleMessage: "iMessage replies are temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const IMESSAGE_LOCATION_ERRORS = [
    {
        status: 400,
        description: "The location target is not an existing one-to-one iMessage chat.",
        type: "imessage_location_invalid_target",
        retryable: false,
        exampleMessage: "The iMessage location target is invalid or unavailable"
    },
    {
        status: 503,
        description: "The dedicated iMessage location helper command is not currently available.",
        type: "imessage_location_unavailable",
        retryable: true,
        exampleMessage: "iMessage location sharing is temporarily unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

class IMessageContactInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_contact_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage contact target is invalid or unavailable");
        this.name = "IMessageContactInvalidTargetError";
    }
}

class IMessageContactTooLargeError extends Error {
    readonly status = 413;
    readonly type = "imessage_contact_too_large";
    readonly retryable = false;

    constructor() {
        super("The generated iMessage contact card is too large");
        this.name = "IMessageContactTooLargeError";
    }
}

class IMessageReplyInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_reply_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage reply target is invalid or unavailable");
        this.name = "IMessageReplyInvalidTargetError";
    }
}

class IMessageLocationInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_location_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage location target is invalid or unavailable");
        this.name = "IMessageLocationInvalidTargetError";
    }
}

/**
 * The narrow {@link ChatReader} slice used to prove exact chat/message targets immediately before
 * dedicated helper dispatch. The concrete reader satisfies it structurally and tests can fake it.
 */
export interface ChatBackReader {
    getChatByGuid(guid: string): Record<string, unknown> | undefined;
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]>;
    /** Optional for compatibility compositions; narrow replies fail closed when this proof is absent. */
    hasMessageInChat?(chatGuid: string, messageGuid: string): boolean;
    /** Optional for compatibility compositions; narrow edits fail closed when this proof is absent. */
    isMessageEligibleForEdit?(chatGuid: string, messageGuid: string, nowUnixMs: number): boolean;
    /** Optional for compatibility compositions; narrow unsends fail closed when this proof is absent. */
    isMessageEligibleForUnsend?(chatGuid: string, messageGuid: string, nowUnixMs: number): boolean;
}

/** The narrow cache slice `new-chat` needs to persist a freshly created RCS conversation. */
export interface RcsChatCache {
    upsertConversation(conv: RcsSidecarConversation): void;
}

export interface ActionOperationDeps {
    sender: MessageSender;
    /** Independently gated fixed-action iMessage edit command; never the broad MessageSender. */
    imessageEdit?: IMessageEditSender;
    /** Independently gated fixed-action iMessage unsend command; never the broad MessageSender. */
    imessageUnsend?: IMessageUnsendSender;
    /** Independently gated whole-message deletion; never part deletion or whole-chat deletion. */
    imessageRemoteDelete?: IMessageRemoteDeleteSender;
    /** Independently gated fixed-action expressive iMessage send; never the broad MessageSender. */
    imessageEffect?: IMessageEffectSender;
    /** Independently gated bounded mention send to one exact existing iMessage group. */
    imessageMention?: IMessageMentionSender;
    /** Independently gated bounded formatting send to one exact existing one-to-one iMessage chat. */
    imessageFormatted?: IMessageFormattedSender;
    /** Explicit canonical-GUID plain-text send; never changes the AppleScript route's semantics. */
    imessageText?: IMessageTextSender;
    /** Independently gated fixed-action exact iMessage group rename. */
    imessageGroupRename?: IMessageGroupRenameSender;
    /** Independently gated exact-group photo set/remove commands. */
    imessageGroupPhoto?: IMessageGroupPhotoSender;
    /** Independently gated exact-roster addition of one canonical iMessage group participant. */
    imessageGroupParticipantAdd?: IMessageGroupParticipantAdder;
    /** Independently gated exact-roster removal of one canonical iMessage group participant. */
    imessageGroupParticipantRemove?: IMessageGroupParticipantRemover;
    /** Independently gated exact-roster leave of one existing iMessage group. */
    imessageGroupLeave?: IMessageGroupLeaver;
    /** Read-only exact target reachability proof used before participant mutation. */
    imessageAvailability?: IMessageAvailabilityReader;
    /** Read-only vetted local aliases used to prevent inviting the signed-in account. */
    imessageAccountStatus?: IMessageAccountStatusReader;
    /** Independently gated fixed-action iMessage read/unread command; never the broad MessageSender. */
    imessageReadState?: IMessageReadStateSender;
    /** Independently gated fixed-action iMessage typing command; never the broad MessageSender. */
    imessageTyping?: IMessageTypingSender;
    /** Read-only chat.db reader — used to return the updated chat after a group mutation. */
    chatReader: ChatBackReader;
    /**
     * The RCS outbound router. RCS identities are classified before this dependency is checked:
     * when present and enabled they go through the sidecar; when absent or disabled they fail with
     * a typed unavailable result and can never fall through to the iMessage {@link MessageSender}.
     */
    rcsSender?: RcsSender;
    /** Cache written when `new-chat` creates an RCS conversation, so the read path sees it. */
    rcsCache?: RcsChatCache;
    /** Live `rcsEnabled` gate — the master switch for all RCS routing below. */
    rcsEnabled?: () => boolean;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Enables the immediate-ack path in `send-attachment` (mirrors the streamed
     * upload route): reply the moment the send is dispatched, relay in the background, and surface a
     * send-phase failure asynchronously instead of holding the request open. Optional — when absent
     * (or no tempGuid) `send-attachment` stays synchronous so a failure still 500s.
     */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
    /**
     * Shared capacity for every in-memory RCS media relay, including the streamed upload route.
     * RCS attachment dispatch fails closed when this is absent so a custom composition cannot
     * silently restore unbounded background retention.
     */
    rcsMediaDispatchGate?: Pick<RcsMediaDispatchGate, "acquire">;
    /**
     * Dedup cache for outbound sends, keyed by the client `tempGuid`. When present, a retried
     * `send-message`/`send-attachment` carrying a tempGuid the server has already handled replays
     * the first ack instead of sending the message twice. Optional — absent (or a request with no
     * tempGuid) behaves exactly as before (no dedup).
     */
    idempotency?: IdempotencyCache<unknown>;
    /**
     * Live "is the sidecar CHILD PROCESS up" probe (`RcsSidecarService.isRunning`). The send
     * paths check it before dialing the sidecar so a send during a supervisor restart window
     * fails FAST with a typed {@link BridgeUnavailableError} (→ 503 retryable) instead of an
     * ECONNREFUSED "fetch failed" 500. Optional — absent skips the pre-flight (tests, or a
     * dev wiring without the supervisor); the transport-level wrap in RcsSender still catches
     * the refusal, just with a less specific message.
     */
    rcsReady?: () => boolean;
    /** Exact provider epoch accepted by the process-local RCS identity gate. */
    rcsProviderEpoch?: () => string | undefined;
    /** Injectable wall clock for the bounded iMessage edit-window proof. */
    now?: () => number;
}

/**
 * Wrap a send handler body so a retried request with the same `tempGuid` replays the first ack
 * rather than sending twice. No tempGuid (or no cache wired) → run the body directly, unchanged.
 */
function withIdempotency<T>(
    deps: ActionOperationDeps,
    tempGuid: string | undefined,
    operation: IdempotentActionName,
    payload: unknown,
    run: (lease?: IdempotencyLease) => Promise<T>
): Promise<T> {
    if (!tempGuid || !deps.idempotency) return run(undefined);
    const semanticPayload =
        payload !== null && typeof payload === "object" && !Array.isArray(payload)
            ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "clientAttemptGeneration"))
            : payload;
    return deps.idempotency.run(
        tempGuid,
        idempotencyFingerprint(operation, semanticPayload),
        run as (lease: IdempotencyLease) => Promise<unknown>
    ) as Promise<T>;
}

function validateSendAttemptInput(tempGuid: string | undefined, clientAttemptGeneration: number | undefined): void {
    if (tempGuid && !isBoundedTempGuid(tempGuid)) {
        throw new IdempotencyCacheError(
            "idempotency_key_invalid",
            `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
        );
    }
    if (clientAttemptGeneration !== undefined && !tempGuid) {
        throw new IdempotencyCacheError(
            "idempotency_key_invalid",
            "clientAttemptGeneration requires a non-empty tempGuid"
        );
    }
}

/** A single mention range: `[start, start + length)` indices into the message `text` (UTF-16). */
export interface MentionRange {
    start: number;
    length: number;
    /** The mentioned handle's address retained by the retired helper protocol. */
    address: string;
}

/**
 * Split `text` into the `send-multipart` parts that render @mentions. Mentions are sorted by
 * `start`, then the string is walked emitting a plain-text run for each non-mention gap and a
 * mention run (`mention: address`) for each range; empty gaps are skipped. Ranges are UTF-16
 * string indices into `text`. Pure — unit-tested in isolation.
 */
export function buildMentionParts(text: string, mentions: MentionRange[]): MultipartPart[] {
    const sorted = [...mentions].sort((a, b) => a.start - b.start);
    const parts: MultipartPart[] = [];
    let cursor = 0;
    for (const m of sorted) {
        // The plain-text gap before this mention (skip if the mention starts at/behind the cursor).
        if (m.start > cursor) {
            const gap = text.slice(cursor, m.start);
            if (gap.length > 0) parts.push({ partIndex: 0, text: gap });
        }
        parts.push({ partIndex: 0, text: text.slice(m.start, m.start + m.length), mention: m.address });
        cursor = Math.max(cursor, m.start + m.length);
    }
    // The trailing remainder after the last mention.
    if (cursor < text.length) parts.push({ partIndex: 0, text: text.slice(cursor) });
    return parts;
}

/**
 * The write/action operations — send, react, typing, mark-read, edit, unsend —
 * the legacy `actions.ts` / socket handlers, defined once on the Phase 4 layer and
 * routed through the messaging gateway. Production supports AppleScript for plain iMessage text,
 * dedicated narrow edit/unsend adapters, and the reviewed RCS sidecar where applicable. Other
 * retained helper-only compatibility actions fail closed because the broad transport is retired.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    const now = deps.now ?? (() => Date.now());
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender,
        rcsEnabled: () => deps.rcsEnabled?.() ?? false,
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        cacheRcsConversation: conversation => deps.rcsCache?.upsertConversation(conversation),
        mediaDispatchGate: deps.rcsMediaDispatchGate,
        onRcsSendError: deps.onRcsSendError
    });
    const setIMessageTyping = async (chatGuid: string, active: boolean): Promise<void> => {
        if (!isValidIMessageTypingGuid(chatGuid)) throw new IMessageTypingInvalidTargetError();
        const typing = deps.imessageTyping;
        if (!typing?.isConnected()) throw new IMessageTypingUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper must repeat exact-existing-chat validation at dispatch time.
        const chat = deps.chatReader.getChatByGuid(chatGuid);
        if (chat?.["guid"] !== chatGuid || chat["service_name"] !== "iMessage" || Number(chat["style"]) !== 45) {
            throw new IMessageTypingInvalidTargetError();
        }
        await typing.setTyping(chatGuid, active);
    };
    const setIMessageReadState = async (chatGuid: string, read: boolean): Promise<void> => {
        if (!isValidIMessageReadStateGuid(chatGuid)) throw new IMessageReadStateInvalidTargetError();
        const readState = deps.imessageReadState;
        if (!readState?.isConnected()) throw new IMessageReadStateUnavailableError();
        // The read-only chat.db preflight avoids dispatching to unknown, SMS, or group chats.
        // The native helper repeats exact-existing-chat validation before changing Messages.
        let chat: Record<string, unknown> | undefined;
        try {
            chat = deps.chatReader.getChatByGuid(chatGuid);
        } catch {
            // A failed read cannot prove the exact target, so nothing is dispatched.
            throw new IMessageReadStateUnavailableError();
        }
        if (chat?.["guid"] !== chatGuid || chat["service_name"] !== "iMessage" || Number(chat["style"]) !== 45) {
            throw new IMessageReadStateInvalidTargetError();
        }
        await readState.setReadState(chatGuid, read);
    };
    const requirePerformedMessagingMutation = (result: MessagingMutationResult): void => {
        if (result.kind === "performed") return;
        if (result.kind === "unsupported") {
            throw new UnsupportedRcsActionError(result.action);
        }
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requirePerformedMessagingReaction = (result: MessagingReactionResult): SendResult => {
        if (result.kind === "performed") return result.result;
        if (result.kind === "unsupported") throw new UnsupportedRcsReactionError();
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingTextSend = (
        result: MessagingTextSendAdmission
    ): Extract<MessagingTextSendAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingNewChat = (
        result: MessagingNewChatAdmission
    ): Extract<MessagingNewChatAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requireAdmittedMessagingAttachment = (
        result: MessagingAttachmentAdmission
    ): Extract<MessagingAttachmentAdmission, { kind: "ready" }> => {
        if (result.kind === "ready") return result;
        if (result.reason === "rcs-bridge-unavailable") {
            throw new BridgeUnavailableError();
        }
        throw new RcsUnavailableError(RCS_UNAVAILABLE_OPERATION_ERROR.exampleMessage);
    };
    const requirePerformedIMessageOnlyMutation = (result: MessagingIMessageOnlyResult): void => {
        if (result.kind === "performed") return;
        throw new UnsupportedRcsActionError(result.action);
    };
    return [
        defineContractOperation({
            name: "send-message",
            method: "POST",
            path: "/api/v1/message/text",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    text: z.string().optional(),
                    subject: z.string().optional(),
                    effectId: z.string().optional(),
                    selectedMessageGuid: z.string().optional(),
                    partIndex: z.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                    ddScan: z.coerce.boolean().optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    attributedBody: z.unknown().optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional(),
                    // "private-api" remains a compatibility spelling that returns the fixed unavailable
                    // failure in this retired-helper build. "apple-script" forces supported plain text.
                    method: z.enum(["private-api", "apple-script"]).optional(),
                    // @mention ranges over `text` (UTF-16 indices). Non-RCS mentions retain the old
                    // multipart request shape but fail at the retired Private API transport.
                    mentions: z
                        .array(
                            z.object({
                                start: z.coerce.number().int().min(0),
                                length: z.coerce.number().int().min(1),
                                address: z.string().min(1)
                            })
                        )
                        .optional()
                })
                .superRefine((input, context) => {
                    // Only the retired Private API used this field. Refusing it here, before the
                    // handler, also keeps a deeply nested value away from the idempotency fingerprint.
                    if (input.attributedBody !== undefined) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["attributedBody"],
                            message:
                                "attributedBody is no longer supported; send plain text or use /api/v1/message/formatted"
                        });
                        return;
                    }
                    const hasTarget = input.selectedMessageGuid !== undefined;
                    const hasPart = input.partIndex !== undefined;
                    if (hasTarget !== hasPart) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: hasTarget ? ["partIndex"] : ["selectedMessageGuid"],
                            message: "selectedMessageGuid and partIndex must be supplied together"
                        });
                        return;
                    }
                    if (!hasTarget) return;

                    const target = input.selectedMessageGuid!;
                    if (
                        target.length === 0 ||
                        target.trim() !== target ||
                        Array.from(target).some(
                            character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                        ) ||
                        Buffer.byteLength(target, "utf8") > 1024 ||
                        Buffer.from(target, "utf8").toString("utf8") !== target
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["selectedMessageGuid"],
                            message: "selectedMessageGuid must be a bounded exact message GUID"
                        });
                    }
                    if (input.partIndex !== 0) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["partIndex"],
                            message: "narrow iMessage replies require exact partIndex 0"
                        });
                    }
                    if (
                        typeof input.text !== "string" ||
                        input.text.trim().length === 0 ||
                        input.text.includes("\0") ||
                        Buffer.byteLength(input.text, "utf8") > IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES ||
                        Buffer.from(input.text, "utf8").toString("utf8") !== input.text
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["text"],
                            message: `narrow iMessage replies require nonblank UTF-8 text up to ${IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES} bytes`
                        });
                    }
                    if (
                        typeof input.tempGuid !== "string" ||
                        input.tempGuid.trim().length === 0 ||
                        !isBoundedTempGuid(input.tempGuid)
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["tempGuid"],
                            message: "narrow iMessage replies require a bounded non-empty tempGuid"
                        });
                    }
                    for (const key of [
                        "subject",
                        "effectId",
                        "ddScan",
                        "attributedBody",
                        "clientAttemptGeneration",
                        "method",
                        "mentions"
                    ] as const) {
                        if (input[key] !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: [key],
                                message: `${key} is not admitted for narrow iMessage replies`
                            });
                        }
                    }
                }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-message", IMESSAGE_REPLY_ERRORS),
            examples: [
                {
                    name: "sent-text",
                    input: { chatGuid: "iMessage;-;example-chat", text: "Hello", method: "apple-script" },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                },
                {
                    name: "replied-imessage-text",
                    input: {
                        chatGuid: "iMessage;-;+15551234567",
                        text: "Plain reply",
                        selectedMessageGuid: "target-message-guid",
                        partIndex: 0,
                        tempGuid: "client-generated-reply-id"
                    },
                    output: { guid: "new-message-guid", viaPrivateApi: true }
                },
                {
                    name: "sent-rcs-text",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        text: "Hello",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000000",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send plain text, including a narrowly gated reply to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                if (input.selectedMessageGuid !== undefined) {
                    if (!input.tempGuid) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            "iMessage replies require a non-empty tempGuid"
                        );
                    }
                    if (!deps.idempotency) throw new IMessageReplyUnavailableError();
                    return withIdempotency(deps, input.tempGuid, "send-message", input, async lease => {
                        if (!deps.sender.canSendNarrowReply()) throw new IMessageReplyUnavailableError();
                        let row: Record<string, unknown> | undefined;
                        let targetBelongsToChat: boolean;
                        try {
                            row = deps.chatReader.getChatByGuid(input.chatGuid);
                            targetBelongsToChat =
                                deps.chatReader.hasMessageInChat?.(input.chatGuid, input.selectedMessageGuid!) === true;
                        } catch {
                            throw new IMessageReplyUnavailableError();
                        }
                        if (
                            !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                            Array.from(input.chatGuid).some(
                                character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                            ) ||
                            Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                            Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid ||
                            row?.["guid"] !== input.chatGuid ||
                            row?.["service_name"] !== "iMessage" ||
                            Number(row["style"]) !== 45 ||
                            !targetBelongsToChat
                        ) {
                            throw new IMessageReplyInvalidTargetError();
                        }
                        try {
                            lease?.retainSuccessFor(IMESSAGE_REPLY_REPLAY_TTL_MS);
                            return await deps.sender.sendNarrowReply({
                                chatGuid: input.chatGuid,
                                messageGuid: input.selectedMessageGuid!,
                                partIndex: 0,
                                text: input.text!
                            });
                        } catch (error) {
                            if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                            throw error;
                        }
                    });
                }
                const text = input.text;
                const mentions = input.mentions;
                const multipartParts =
                    mentions && mentions.length > 0 && text ? () => buildMentionParts(text, mentions) : undefined;
                // Classify and admit RCS before reserving the durable tempGuid. The returned
                // dispatch is already bound to one transport and owns its uncertain-outcome rule.
                const admitted = requireAdmittedMessagingTextSend(
                    messagingGateway.admitTextSend(input, multipartParts)
                );
                // Dedup a retried send by tempGuid so the same message isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-message", input, lease => admitted.dispatch(lease));
            }
        }),
        defineContractOperation({
            name: "new-chat",
            method: "POST",
            path: "/api/v1/chat/new",
            auth: true,
            input: z
                .object({
                    addresses: z.array(z.string().min(1)).min(1),
                    message: z.string().min(1),
                    service: z.string().optional(),
                    providerEpoch: z.string().refine(isRcsProviderEpoch).optional(),
                    method: z.string().optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
                })
                .superRefine((input, context) => {
                    if ((input.service ?? "").toUpperCase() === "RCS" && input.addresses.length !== 1) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["addresses"],
                            message: "RCS chat creation requires exactly one address"
                        });
                    } else if ((input.service ?? "").toUpperCase() === "RCS" && input.providerEpoch === undefined) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["providerEpoch"],
                            message: "RCS chat creation requires the current provider epoch"
                        });
                    } else if ((input.service ?? "").toUpperCase() !== "RCS") {
                        const parsed = IMessageNewChatInputSchema.safeParse({
                            addresses: input.addresses,
                            service: input.service,
                            message: input.message,
                            tempGuid: input.tempGuid
                        });
                        if (!parsed.success) {
                            for (const issue of parsed.error.issues) {
                                context.addIssue({
                                    code: z.ZodIssueCode.custom,
                                    path: issue.path,
                                    message: issue.message
                                });
                            }
                        }
                        if (input.method !== undefined && input.method !== "private-api") {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["method"],
                                message: "iMessage new-chat supports only the reviewed helper method"
                            });
                        }
                        if (input.clientAttemptGeneration !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["clientAttemptGeneration"],
                                message: "clientAttemptGeneration is reserved for RCS"
                            });
                        }
                        if (input.providerEpoch !== undefined) {
                            context.addIssue({
                                code: z.ZodIssueCode.custom,
                                path: ["providerEpoch"],
                                message: "providerEpoch is reserved for RCS"
                            });
                        }
                    }
                }),
            outputSchema: NewChatResultSchema,
            errors: actionOperationErrors("new-chat", [IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR]),
            examples: [
                {
                    name: "created-rcs-chat",
                    input: {
                        addresses: ["+15551234567"],
                        message: "Hello",
                        service: "RCS",
                        providerEpoch: "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: RCS_EXAMPLE_CHAT_GUID,
                        tempGuid: "client-generated-id",
                        attemptGuid: "00000000-0000-4000-8000-000000000001",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Create an RCS chat or, when separately admitted, one plain one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const isRcs = (input.service ?? "").toUpperCase() === "RCS";
                // Admission remains first for RCS so a disabled, unwired, or stale pairing cannot
                // be mistaken for an idempotency outage. Once admitted, every iMessage creation
                // and every attempt-aware SHARE RCS creation requires a crash-safe reservation
                // before either transport can create a conversation or send its initial message.
                const admitted = requireAdmittedMessagingNewChat(messagingGateway.admitNewChat(input));
                if (
                    (!isRcs || input.clientAttemptGeneration !== undefined) &&
                    !deps.idempotency?.hasDurablePersistence()
                ) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable new-chat retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "new-chat", input, lease => admitted.dispatch(lease));
            }
        }),
        defineContractOperation({
            name: "send-attachment",
            method: "POST",
            path: "/api/v1/message/attachment",
            auth: true,
            input: z.object({
                chatGuid: z.string().min(1),
                name: z.string().min(1),
                // Base64-encoded file bytes (kept on the JSON envelope — no extra dep).
                data: z.string().min(1),
                isAudioMessage: z.coerce.boolean().optional(),
                subject: z.string().optional(),
                effectId: z.string().optional(),
                selectedMessageGuid: z.string().optional(),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                tempGuid: TempGuidInputSchema.optional(),
                clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
            }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-attachment", ATTACHMENT_DISPATCH_ERRORS),
            examples: [
                {
                    name: "sent-rcs-attachment",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        name: "example.txt",
                        data: "SGVsbG8=",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000002",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send an RCS attachment; iMessage attachments require the retired Private API",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const admitted = requireAdmittedMessagingAttachment(
                    messagingGateway.admitAttachmentSend(input.chatGuid)
                );
                // Dedup a retried attachment send by tempGuid so the same file isn't sent twice.
                return withIdempotency(deps, input.tempGuid, "send-attachment", input, lease =>
                    admitted.dispatch(
                        {
                            name: input.name,
                            dataBase64: input.data,
                            isAudioMessage: input.isAudioMessage,
                            subject: input.subject,
                            effectId: input.effectId,
                            selectedMessageGuid: input.selectedMessageGuid,
                            partIndex: input.partIndex,
                            tempGuid: input.tempGuid,
                            clientAttemptGeneration: input.clientAttemptGeneration
                        },
                        lease
                    )
                );
            }
        }),
        defineContractOperation({
            name: "send-contact",
            method: "POST",
            path: "/api/v1/message/contact",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    firstName: ContactVCardValueSchema.optional(),
                    lastName: ContactVCardValueSchema.optional(),
                    organization: ContactVCardValueSchema.optional(),
                    phones: z
                        .array(
                            z.object({
                                number: ContactVCardRequiredValueSchema,
                                label: z.string().max(128).optional()
                            })
                        )
                        .max(32)
                        .optional(),
                    emails: z
                        .array(
                            z.object({
                                address: ContactVCardRequiredValueSchema,
                                label: z.string().max(128).optional()
                            })
                        )
                        .max(32)
                        .optional(),
                    // RCS keeps the existing media-send fidelity fields; iMessage rejects them below.
                    subject: z.string().optional(),
                    effectId: z.string().optional(),
                    selectedMessageGuid: z.string().min(1).optional(),
                    partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional(),
                    tempGuid: TempGuidInputSchema.optional(),
                    clientAttemptGeneration: RcsClientAttemptGenerationSchema.optional()
                })
                // A contact must carry SOMETHING — a name, an org, a phone, or an email — else the
                // generated card would be an empty "Contact" placeholder. Reject with a clear 400.
                .refine(
                    v =>
                        Boolean(
                            (v.firstName ?? "").trim() ||
                            (v.lastName ?? "").trim() ||
                            (v.organization ?? "").trim() ||
                            (v.phones?.length ?? 0) > 0 ||
                            (v.emails?.length ?? 0) > 0
                        ),
                    { message: "a contact needs at least a name, organization, phone, or email" }
                )
                .superRefine((input, context) => {
                    const hasSelectedMessageGuid = input.selectedMessageGuid !== undefined;
                    const hasPartIndex = input.partIndex !== undefined;
                    if (hasSelectedMessageGuid !== hasPartIndex) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: hasSelectedMessageGuid ? ["partIndex"] : ["selectedMessageGuid"],
                            message: "selectedMessageGuid and partIndex must be supplied together"
                        });
                    }
                    if (hasSelectedMessageGuid && isRcsChatGuid(input.chatGuid)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["selectedMessageGuid"],
                            message: "threaded contact replies are not supported for RCS"
                        });
                    }
                    if (
                        !isRcsChatGuid(input.chatGuid) &&
                        (input.subject !== undefined ||
                            input.effectId !== undefined ||
                            hasSelectedMessageGuid ||
                            input.clientAttemptGeneration !== undefined)
                    ) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["chatGuid"],
                            message:
                                "iMessage contact cards do not support captions, effects, replies, or RCS retry generations"
                        });
                    }
                }),
            outputSchema: RcsAttemptAwareSendResultSchema,
            errors: actionOperationErrors("send-contact", [...ATTACHMENT_DISPATCH_ERRORS, ...IMESSAGE_CONTACT_ERRORS]),
            examples: [
                {
                    name: "sent-rcs-contact",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        firstName: "Example",
                        lastName: "Person",
                        tempGuid: "client-generated-id",
                        clientAttemptGeneration: 1
                    },
                    output: {
                        guid: "client-generated-id",
                        viaPrivateApi: false,
                        attemptGuid: "00000000-0000-4000-8000-000000000003",
                        clientAttemptGeneration: 1
                    }
                }
            ],
            summary: "Send an RCS contact card or a generated card to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, input.clientAttemptGeneration);
                const contact: ContactCardV1 = {
                    firstName: input.firstName,
                    lastName: input.lastName,
                    organization: input.organization,
                    phones: input.phones,
                    emails: input.emails
                };
                const vCard = Buffer.from(buildVCard(contact), "utf8");
                const name = contactFileName(contact);
                if (isRcsChatGuid(input.chatGuid)) {
                    const admitted = requireAdmittedMessagingAttachment(
                        messagingGateway.admitAttachmentSend(input.chatGuid)
                    );
                    return withIdempotency(deps, input.tempGuid, "send-contact", input, lease =>
                        admitted.dispatch(
                            {
                                name,
                                dataBase64: vCard.toString("base64"),
                                subject: input.subject,
                                effectId: input.effectId,
                                tempGuid: input.tempGuid,
                                clientAttemptGeneration: input.clientAttemptGeneration
                            },
                            lease
                        )
                    );
                }

                if (!input.tempGuid) {
                    throw new IdempotencyCacheError(
                        "idempotency_key_invalid",
                        "iMessage contact cards require a non-empty tempGuid"
                    );
                }
                if (vCard.length > IMESSAGE_CONTACT_MAX_BYTES) throw new IMessageContactTooLargeError();
                if (!deps.idempotency || !deps.sender.canSendNarrowContact()) {
                    throw new IMessageContactUnavailableError();
                }
                let row: Record<string, unknown> | undefined;
                try {
                    row = deps.chatReader.getChatByGuid(input.chatGuid);
                } catch {
                    throw new IMessageContactUnavailableError();
                }
                if (
                    !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                    input.chatGuid.includes("\0") ||
                    input.chatGuid.includes("\r") ||
                    input.chatGuid.includes("\n") ||
                    Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                    row?.["guid"] !== input.chatGuid ||
                    row?.["service_name"] !== "iMessage" ||
                    Number(row["style"]) !== 45
                ) {
                    throw new IMessageContactInvalidTargetError();
                }

                return withIdempotency(deps, input.tempGuid, "send-contact", input, async lease => {
                    try {
                        lease?.retainSuccessFor(IMESSAGE_CONTACT_REPLAY_TTL_MS);
                        return await deps.sender.sendNarrowContact({
                            chatGuid: input.chatGuid,
                            name,
                            data: vCard
                        });
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-location",
            method: "POST",
            path: "/api/v1/message/location",
            auth: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    latitude: z.number().finite().min(-90).max(90),
                    longitude: z.number().finite().min(-180).max(180),
                    tempGuid: z
                        .string()
                        .min(1)
                        .refine(isBoundedTempGuid, {
                            message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                        })
                })
                .strict(),
            outputSchema: SendResultSchema,
            errors: actionOperationErrors("send-location", [...ATTACHMENT_STAGING_ERRORS, ...IMESSAGE_LOCATION_ERRORS]),
            examples: [
                {
                    name: "sent-current-location",
                    input: {
                        chatGuid: "iMessage;-;+15551234567",
                        latitude: 37.7749,
                        longitude: -122.4194,
                        tempGuid: "client-generated-location-id"
                    },
                    output: { guid: "server-message-guid", viaPrivateApi: true }
                }
            ],
            summary: "Send one current-location card to an existing one-to-one iMessage chat",
            handler: (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage location retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-location", input, async lease => {
                    if (!deps.sender.canSendNarrowLocation()) throw new IMessageLocationUnavailableError();

                    let row: Record<string, unknown> | undefined;
                    try {
                        row = deps.chatReader.getChatByGuid(input.chatGuid);
                    } catch {
                        throw new IMessageLocationUnavailableError();
                    }
                    if (
                        !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                        input.chatGuid.includes("\0") ||
                        input.chatGuid.includes("\r") ||
                        input.chatGuid.includes("\n") ||
                        Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                        row?.["guid"] !== input.chatGuid ||
                        row?.["service_name"] !== "iMessage" ||
                        Number(row["style"]) !== 45
                    ) {
                        throw new IMessageLocationInvalidTargetError();
                    }

                    const data = Buffer.from(buildVLocation(input.latitude, input.longitude), "utf8");
                    try {
                        lease?.retainSuccessFor(IMESSAGE_LOCATION_REPLAY_TTL_MS);
                        return await deps.sender.sendNarrowLocation({
                            chatGuid: input.chatGuid,
                            name: VLOCATION_FILE_NAME,
                            data
                        });
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-reaction",
            method: "POST",
            path: "/api/v1/message/react",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    // Classic tapback name or the emoji selector "emoji"/"-emoji" (macOS 15+).
                    reactionType: z.string().min(1),
                    messageGuid: z.string().min(1),
                    // The emoji glyph, required when reactionType is "emoji"/"-emoji".
                    reactionEmoji: z.string().min(1).optional(),
                    partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
                })
                // An emoji tapback needs a glyph; a classic tapback must not carry one (else the
                // glyph would silently override the named type into an emoji tapback).
                .refine(v => !/^-?emoji$/i.test(v.reactionType) || (v.reactionEmoji?.length ?? 0) > 0, {
                    message: 'reactionEmoji is required when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                })
                .refine(v => /^-?emoji$/i.test(v.reactionType) || v.reactionEmoji === undefined, {
                    message: 'reactionEmoji is only valid when reactionType is "emoji" or "-emoji"',
                    path: ["reactionEmoji"]
                })
                .refine(
                    v =>
                        isRcsChatGuid(v.chatGuid) ||
                        (/^(?:iMessage|any);-;.+$/.test(v.chatGuid) &&
                            !Array.from(v.chatGuid).some(
                                character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
                            ) &&
                            v.partIndex === 0 &&
                            v.reactionEmoji === undefined &&
                            /^(?:-?)(?:love|like|dislike|laugh|emphasize|question)$/.test(v.reactionType)),
                    {
                        message: "iMessage reactions require a one-to-one chat, exact part zero, and a classic tapback",
                        path: ["reactionType"]
                    }
                ),
            outputSchema: SendResultSchema,
            errors: actionOperationErrors("send-reaction", [UNSUPPORTED_RCS_REACTION_ERROR]),
            examples: [
                {
                    name: "sent-rcs-reaction",
                    input: {
                        chatGuid: RCS_EXAMPLE_CHAT_GUID,
                        reactionType: "love",
                        messageGuid: "example-message-guid"
                    },
                    output: { guid: "example-message-guid", viaPrivateApi: false }
                }
            ],
            summary: "Send an RCS reaction or a separately gated classic iMessage tapback on exact part zero",
            handler: async (_ctx, input) => {
                return requirePerformedMessagingReaction(
                    await messagingGateway.sendReaction({
                        chatGuid: input.chatGuid,
                        messageGuid: input.messageGuid,
                        reactionType: input.reactionType,
                        reactionEmoji: input.reactionEmoji,
                        partIndex: input.partIndex
                    })
                );
            }
        }),
        defineContractOperation({
            name: "send-imessage-effect",
            method: "POST",
            path: "/api/v1/message/effect",
            auth: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z
                        .string()
                        .refine(value => value.trim().length > 0 && !value.includes("\0"), {
                            message: "message must contain non-NUL text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `message must be valid UTF-8 up to ${IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    effectId: z.enum(IMESSAGE_EFFECT_IDS),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageEffectResultSchema,
            errors: actionOperationErrors("send-imessage-effect", IMESSAGE_EFFECT_ERRORS),
            summary: "Send plain text with one allowlisted effect through the dedicated existing-chat iMessage helper",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage effect retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-imessage-effect", input, async lease => {
                    if (
                        !/^(?:iMessage|any);-;.+$/s.test(input.chatGuid) ||
                        /\p{Cc}/u.test(input.chatGuid) ||
                        Buffer.byteLength(input.chatGuid, "utf8") > 1024 ||
                        Buffer.from(input.chatGuid, "utf8").toString("utf8") !== input.chatGuid
                    ) {
                        throw new IMessageEffectInvalidTargetError();
                    }

                    let chat: Record<string, unknown> | undefined;
                    try {
                        chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    } catch {
                        throw new IMessageEffectUnavailableError();
                    }
                    if (
                        chat?.["guid"] !== input.chatGuid ||
                        chat["service_name"] !== "iMessage" ||
                        chat["style"] !== 45
                    ) {
                        throw new IMessageEffectInvalidTargetError();
                    }

                    const effects = deps.imessageEffect;
                    if (!effects?.isConnected()) throw new IMessageEffectUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_EFFECT_REPLAY_TTL_MS);
                        const result = await effects.sendEffect({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            effectId: input.effectId
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageEffectOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-mention",
            method: "POST",
            path: "/api/v1/message/mention",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageMentionMessage, {
                        message: `message must be nonblank UTF-8 up to ${IMESSAGE_MENTION_TEXT_MAX_UTF8_BYTES} bytes and contain no disallowed controls`
                    }),
                    mentions: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().safe().min(0),
                                    length: z.number().int().safe().min(1),
                                    address: z.string().refine(isValidIMessageMentionAddress, {
                                        message: `address must be exact control-free UTF-8 up to ${IMESSAGE_MENTION_ADDRESS_MAX_UTF8_BYTES} bytes`
                                    })
                                })
                                .strict()
                        )
                        .min(1)
                        .max(IMESSAGE_MENTION_MAX_RANGES),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict()
                .superRefine((input, context) => {
                    if (!areValidIMessageMentionRanges(input.message, input.mentions)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["mentions"],
                            message:
                                "mentions must be sorted, non-overlapping UTF-16 ranges on complete grapheme boundaries"
                        });
                    }
                }),
            outputSchema: IMessageMentionResultSchema,
            errors: actionOperationErrors("send-imessage-mention", IMESSAGE_MENTION_ERRORS),
            summary: "Send bounded mentions to one proven existing iMessage group through the dedicated helper",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage mention retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-imessage-mention", input, async lease => {
                    if (!isValidIMessageMentionChatGuid(input.chatGuid)) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    let chat: Record<string, unknown> | undefined;
                    try {
                        chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    } catch {
                        throw new IMessageMentionUnavailableError();
                    }
                    if (
                        chat?.["guid"] !== input.chatGuid ||
                        chat["service_name"] !== "iMessage" ||
                        chat["style"] !== 43
                    ) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    const rowId = chat["ROWID"];
                    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
                        throw new IMessageMentionUnavailableError();
                    }

                    let participantAddresses: Set<string>;
                    try {
                        const participantMap = deps.chatReader.getParticipants([rowId]);
                        const participantRows = participantMap instanceof Map ? participantMap.get(rowId) : undefined;
                        if (!Array.isArray(participantRows)) throw new IMessageMentionUnavailableError();

                        participantAddresses = new Set<string>();
                        for (const participant of participantRows) {
                            if (
                                participant === null ||
                                typeof participant !== "object" ||
                                Array.isArray(participant) ||
                                !isValidIMessageMentionAddress(participant["id"]) ||
                                participant["service"] !== "iMessage" ||
                                participantAddresses.has(participant["id"])
                            ) {
                                throw new IMessageMentionUnavailableError();
                            }
                            participantAddresses.add(participant["id"]);
                        }
                        if (participantAddresses.size < 2) throw new IMessageMentionUnavailableError();
                    } catch (error) {
                        if (error instanceof IMessageMentionUnavailableError) throw error;
                        throw new IMessageMentionUnavailableError();
                    }

                    if (input.mentions.some(mention => !participantAddresses.has(mention.address))) {
                        throw new IMessageMentionInvalidTargetError();
                    }

                    const mentions = deps.imessageMention;
                    if (!mentions?.isConnected()) throw new IMessageMentionUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_MENTION_REPLAY_TTL_MS);
                        const result = await mentions.sendMention({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            mentions: input.mentions
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageMentionOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-formatted-message",
            method: "POST",
            path: "/api/v1/message/formatted",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageFormattedMessage, {
                        message: `message must be nonblank UTF-8 up to ${IMESSAGE_FORMATTED_TEXT_MAX_UTF8_BYTES} bytes and contain no disallowed controls`
                    }),
                    textFormatting: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().safe().min(0),
                                    length: z.number().int().safe().min(1),
                                    styles: z
                                        .array(z.enum(IMESSAGE_FORMATTED_STYLES))
                                        .min(1)
                                        .max(IMESSAGE_FORMATTED_STYLES.length)
                                })
                                .strict()
                        )
                        .min(1)
                        .max(IMESSAGE_FORMATTED_MAX_RANGES),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict()
                .superRefine((input, context) => {
                    if (!areValidIMessageFormattedRanges(input.message, input.textFormatting)) {
                        context.addIssue({
                            code: z.ZodIssueCode.custom,
                            path: ["textFormatting"],
                            message:
                                "textFormatting must contain sorted, non-overlapping UTF-16 ranges on complete grapheme boundaries with unique canonical styles"
                        });
                    }
                }),
            outputSchema: IMessageFormattedResultSchema,
            errors: actionOperationErrors("send-imessage-formatted-message", IMESSAGE_FORMATTED_MESSAGE_ERRORS),
            summary: "Send bounded formatted text to one proven existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable formatted iMessage retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-imessage-formatted-message", input, async lease => {
                    if (!isValidIMessageFormattedChatGuid(input.chatGuid)) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    let chat: Record<string, unknown> | undefined;
                    try {
                        chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    } catch {
                        throw new IMessageFormattedUnavailableError();
                    }
                    if (
                        chat?.["guid"] !== input.chatGuid ||
                        chat["service_name"] !== "iMessage" ||
                        chat["style"] !== 45
                    ) {
                        throw new IMessageFormattedInvalidTargetError();
                    }

                    const formatted = deps.imessageFormatted;
                    if (!formatted?.isConnected()) throw new IMessageFormattedUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_FORMATTED_REPLAY_TTL_MS);
                        const result = await formatted.sendFormatted({
                            chatGuid: input.chatGuid,
                            message: input.message,
                            textFormatting: input.textFormatting
                        });
                        return { guid: result.guid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (error instanceof IMessageFormattedOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
            }
        }),
        defineContractOperation({
            name: "send-imessage-text",
            method: "POST",
            path: "/api/v1/message/imessage-text",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            input: z
                .object({
                    chatGuid: z.string().min(1),
                    message: z.string().refine(isValidIMessageTextMessage, {
                        message: `message must be nonblank plain UTF-8 up to ${IMESSAGE_PLAIN_TEXT_MAX_UTF8_BYTES} bytes`
                    }),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageTextResultSchema,
            errors: actionOperationErrors("send-imessage-text", IMESSAGE_PLAIN_TEXT_ERRORS),
            summary: "Send plain text to one proven existing one-to-one iMessage chat and acknowledge its native UUID",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable plain iMessage retry protection is unavailable"
                    );
                }
                return withIdempotency(deps, input.tempGuid, "send-imessage-text", input, async lease => {
                    if (!isValidIMessageTextChatGuid(input.chatGuid)) throw new IMessageTextInvalidTargetError();
                    let chat: Record<string, unknown> | undefined;
                    try {
                        chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    } catch {
                        throw new IMessageTextUnavailableError();
                    }
                    if (
                        chat?.["guid"] !== input.chatGuid ||
                        chat["service_name"] !== "iMessage" ||
                        chat["style"] !== 45
                    ) {
                        throw new IMessageTextInvalidTargetError();
                    }
                    const plainText = deps.imessageText;
                    if (!plainText?.isConnected()) throw new IMessageTextUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_PLAIN_TEXT_REPLAY_TTL_MS);
                        const result = await plainText.sendText({ chatGuid: input.chatGuid, message: input.message });
                        // A malformed adapter acknowledgement is still post-dispatch uncertainty.
                        if (!isValidIMessageTextAcknowledgement(result.guid) || result.guid === input.tempGuid) {
                            throw new IMessageTextOutcomeUnknownError();
                        }
                        return { guid: result.guid, tempGuid: input.tempGuid, viaPrivateApi: true as const };
                    } catch (error) {
                        if (
                            error instanceof IMessageTextInvalidTargetError ||
                            error instanceof IMessageTextUnavailableError ||
                            error instanceof IMessageTextRejectedError
                        )
                            throw error;
                        // Only the reviewed pre-dispatch classes above may release this key. A
                        // future adapter fault or malformed result can occur after native send.
                        lease?.retainRejection();
                        throw error instanceof IMessageTextOutcomeUnknownError
                            ? error
                            : new IMessageTextOutcomeUnknownError();
                    }
                });
            }
        }),
        defineContractOperation({
            name: "start-typing",
            method: "POST",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: StartedTypingResultSchema,
            errors: actionOperationErrors("start-typing", IMESSAGE_TYPING_ERRORS),
            examples: [
                {
                    name: "rcs-typing-started",
                    input: { guid: RCS_EXAMPLE_CHAT_GUID },
                    output: { typing: true }
                }
            ],
            summary: "Start RCS typing or separately gated typing in an existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setTyping(input.guid, true));
                } else {
                    await setIMessageTyping(input.guid, true);
                }
                return { typing: true as const };
            }
        }),
        defineContractOperation({
            name: "stop-typing",
            method: "DELETE",
            path: "/api/v1/chat/:guid/typing",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: StoppedTypingResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["stop-typing"], ...IMESSAGE_TYPING_ERRORS],
            summary: "Stop separately gated typing in an existing one-to-one iMessage chat; RCS stop is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setTyping(input.guid, false));
                } else {
                    await setIMessageTyping(input.guid, false);
                }
                return { typing: false as const };
            }
        }),
        defineContractOperation({
            name: "mark-chat-read",
            method: "POST",
            path: "/api/v1/chat/:guid/read",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: ReadResultSchema,
            errors: actionOperationErrors("mark-chat-read", IMESSAGE_READ_STATE_ERRORS),
            examples: [
                {
                    name: "rcs-marked-read",
                    input: { guid: RCS_EXAMPLE_CHAT_GUID },
                    output: { read: true }
                }
            ],
            summary:
                "Mark an RCS chat read or use the separately gated read state of an existing one-to-one iMessage chat",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setReadState(input.guid, true));
                } else {
                    await setIMessageReadState(input.guid, true);
                }
                return { read: true as const };
            }
        }),
        defineContractOperation({
            name: "edit-message",
            method: "POST",
            path: "/api/v1/message/:guid/edit",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1),
                    editedText: z
                        .string()
                        .refine(value => value.trim().length > 0 && !value.includes("\0"), {
                            message: "editedText must contain non-NUL text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `editedText must be valid UTF-8 up to ${IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    partIndex: z.literal(0).optional()
                })
                .strict(),
            outputSchema: SendResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["edit-message"], ...IMESSAGE_EDIT_ERRORS],
            summary:
                "Edit one recent part-zero plain-text message through the dedicated iMessage helper; RCS is unsupported",
            handler: async (_ctx, input) => {
                if (
                    isRcsChatGuid(input.chatGuid) ||
                    input.guid.slice(0, RCS_MESSAGE_GUID_PREFIX.length).toLowerCase() === RCS_MESSAGE_GUID_PREFIX
                ) {
                    throw new UnsupportedRcsActionError("edit-message");
                }
                const edit = deps.imessageEdit;
                if (!edit?.isConnected()) throw new IMessageEditUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible = deps.chatReader.isMessageEligibleForEdit?.(input.chatGuid, input.guid, now()) === true;
                } catch {
                    throw new IMessageEditUnavailableError();
                }
                if (
                    chat?.["guid"] !== input.chatGuid ||
                    chat["service_name"] !== "iMessage" ||
                    chat["style"] !== 45 ||
                    !eligible
                ) {
                    throw new IMessageEditInvalidTargetError();
                }

                const result = await edit.editMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    editedText: input.editedText,
                    partIndex: 0
                });
                return { guid: result.guid, viaPrivateApi: true as const };
            }
        }),
        defineContractOperation({
            name: "unsend-message",
            method: "POST",
            path: "/api/v1/message/:guid/unsend",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1),
                    partIndex: z.literal(0).optional()
                })
                .strict(),
            outputSchema: UnsentResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["unsend-message"], ...IMESSAGE_UNSEND_ERRORS],
            summary:
                "Unsend one recent part-zero plain-text message through the dedicated iMessage helper; RCS is unsupported",
            handler: async (_ctx, input) => {
                if (
                    isRcsChatGuid(input.chatGuid) ||
                    input.guid.slice(0, RCS_MESSAGE_GUID_PREFIX.length).toLowerCase() === RCS_MESSAGE_GUID_PREFIX
                ) {
                    throw new UnsupportedRcsActionError("unsend-message");
                }
                const unsend = deps.imessageUnsend;
                if (!unsend?.isConnected()) throw new IMessageUnsendUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let eligible: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    eligible = deps.chatReader.isMessageEligibleForUnsend?.(input.chatGuid, input.guid, now()) === true;
                } catch {
                    throw new IMessageUnsendUnavailableError();
                }
                if (
                    chat?.["guid"] !== input.chatGuid ||
                    chat["service_name"] !== "iMessage" ||
                    chat["style"] !== 45 ||
                    !eligible
                ) {
                    throw new IMessageUnsendInvalidTargetError();
                }

                const result = await unsend.unsendMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid,
                    partIndex: 0
                });
                return { unsent: true as const, guid: result.guid };
            }
        }),
        defineContractOperation({
            name: "remote-delete-message",
            method: "POST",
            path: "/api/v1/message/:guid/remote-delete",
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    chatGuid: z.string().min(1)
                })
                .strict(),
            outputSchema: IMessageRemoteDeleteResultSchema,
            errors: IMESSAGE_REMOTE_DELETE_ERRORS,
            summary:
                "Delete one whole message from Mac Messages history; this is not unsend and may sync through Messages in iCloud",
            handler: async (_ctx, input) => {
                if (
                    !isValidIMessageRemoteDeleteChatGuid(input.chatGuid) ||
                    !isValidIMessageRemoteDeleteMessageGuid(input.guid) ||
                    isRcsChatGuid(input.chatGuid) ||
                    input.guid.slice(0, RCS_MESSAGE_GUID_PREFIX.length).toLowerCase() === RCS_MESSAGE_GUID_PREFIX
                ) {
                    throw new IMessageRemoteDeleteInvalidTargetError();
                }

                const remoteDelete = deps.imessageRemoteDelete;
                if (!remoteDelete?.isConnected()) throw new IMessageRemoteDeleteUnavailableError();

                let chat: Record<string, unknown> | undefined;
                let exactMessageInChat: boolean;
                try {
                    chat = deps.chatReader.getChatByGuid(input.chatGuid);
                    exactMessageInChat = deps.chatReader.hasMessageInChat?.(input.chatGuid, input.guid) === true;
                } catch {
                    throw new IMessageRemoteDeleteUnavailableError();
                }
                if (
                    chat?.["guid"] !== input.chatGuid ||
                    chat["service_name"] !== "iMessage" ||
                    (chat["style"] !== 43 && chat["style"] !== 45) ||
                    !exactMessageInChat
                ) {
                    throw new IMessageRemoteDeleteInvalidTargetError();
                }

                const result = await remoteDelete.deleteMessage({
                    chatGuid: input.chatGuid,
                    messageGuid: input.guid
                });
                return { deleted: true as const, guid: result.guid };
            }
        }),
        defineContractOperation({
            name: "rename-imessage-group",
            method: "POST",
            path: "/api/v1/chat/:guid/rename",
            auth: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    displayName: z
                        .string()
                        .refine(value => value.trim().length > 0 && !/\p{Cc}/u.test(value), {
                            message: "displayName must contain non-control text"
                        })
                        .refine(
                            value =>
                                Buffer.byteLength(value, "utf8") <= IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES &&
                                Buffer.from(value, "utf8").toString("utf8") === value,
                            {
                                message: `displayName must be valid UTF-8 up to ${IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES} bytes`
                            }
                        ),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageGroupRenameResultSchema,
            errors: actionOperationErrors("rename-imessage-group", IMESSAGE_GROUP_RENAME_ERRORS),
            summary: "Rename one exact existing iMessage group through the dedicated helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-rename retry protection is unavailable"
                    );
                }
                await withIdempotency(deps, input.tempGuid, "rename-imessage-group", input, async lease => {
                    if (
                        !/^iMessage;\+;.+$/s.test(input.guid) ||
                        /\p{Cc}/u.test(input.guid) ||
                        Buffer.byteLength(input.guid, "utf8") > 1024 ||
                        Buffer.from(input.guid, "utf8").toString("utf8") !== input.guid
                    ) {
                        throw new IMessageGroupRenameInvalidTargetError();
                    }

                    let chat: Record<string, unknown> | undefined;
                    try {
                        chat = deps.chatReader.getChatByGuid(input.guid);
                    } catch {
                        throw new IMessageGroupRenameUnavailableError();
                    }
                    if (chat?.["guid"] !== input.guid || chat["service_name"] !== "iMessage" || chat["style"] !== 43) {
                        throw new IMessageGroupRenameInvalidTargetError();
                    }

                    const rename = deps.imessageGroupRename;
                    if (!rename?.isConnected()) throw new IMessageGroupRenameUnavailableError();
                    try {
                        lease?.retainSuccessFor(IMESSAGE_GROUP_RENAME_REPLAY_TTL_MS);
                        const result = await rename.renameGroup({
                            chatGuid: input.guid,
                            displayName: input.displayName
                        });
                        if (result.guid !== input.guid || result.displayName !== input.displayName) {
                            throw new IMessageGroupRenameOutcomeUnknownError();
                        }
                        return { groupRenameAccepted: true as const };
                    } catch (error) {
                        if (error instanceof IMessageGroupRenameOutcomeUnknownError) lease?.retainRejection();
                        throw error;
                    }
                });
                // Persist only a non-sensitive operation marker. The request fingerprint proves
                // the exact guid/name pair, so a replay can safely rebuild the public ack without
                // retaining the user's group name in the send ledger.
                return {
                    renamed: true as const,
                    guid: input.guid,
                    displayName: input.displayName
                };
            }
        }),
        defineContractOperation({
            name: "add-imessage-group-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participants/add",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    address: IMessageGroupParticipantAddressSchema,
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageGroupParticipantAddResultSchema,
            errors: actionOperationErrors("add-imessage-group-participant", IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS),
            summary: "Add one reachable non-local participant to an exact existing iMessage group",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-participant retry protection is unavailable"
                    );
                }

                try {
                    await withIdempotency(
                        deps,
                        input.tempGuid,
                        "add-imessage-group-participant",
                        input,
                        async lease => {
                            const adder = deps.imessageGroupParticipantAdd;
                            const availability = deps.imessageAvailability;
                            const accountStatus = deps.imessageAccountStatus;
                            if (
                                !adder?.isConnected() ||
                                !availability?.isConnected() ||
                                !accountStatus?.isConnected()
                            ) {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }

                            const expectedParticipants = proveExistingIMessageGroupParticipantRoster(
                                deps.chatReader,
                                input.guid
                            );
                            let vettedAliases: string[];
                            try {
                                vettedAliases = (await accountStatus.read()).vettedAliases;
                            } catch {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }
                            assertIMessageGroupParticipantCandidate(input.address, expectedParticipants, vettedAliases);

                            let available: boolean;
                            try {
                                available = await availability.check(input.address);
                            } catch {
                                throw new IMessageGroupParticipantAddUnavailableError();
                            }
                            if (!available) throw new IMessageGroupParticipantAddInvalidTargetError();

                            try {
                                lease?.retainSuccessFor(IMESSAGE_GROUP_PARTICIPANT_ADD_REPLAY_TTL_MS);
                                const result = await adder.addParticipant({
                                    chatGuid: input.guid,
                                    address: input.address,
                                    expectedParticipants
                                });
                                if (result.guid !== input.guid || result.address !== input.address) {
                                    throw new IMessageGroupParticipantAddOutcomeUnknownError();
                                }
                                return { viaPrivateApi: true as const };
                            } catch (error) {
                                if (error instanceof IMessageGroupParticipantAddOutcomeUnknownError) {
                                    lease?.retainRejection();
                                }
                                throw error;
                            }
                        }
                    );
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupParticipantAddOutcomeUnknownError();
                    }
                    throw error;
                }

                return { added: true as const, guid: input.guid, address: input.address };
            }
        }),
        defineContractOperation({
            name: "remove-imessage-group-participant",
            method: "POST",
            path: "/api/v1/chat/:guid/participants/remove",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    address: IMessageGroupParticipantAddressSchema,
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageGroupParticipantRemoveResultSchema,
            errors: actionOperationErrors(
                "remove-imessage-group-participant",
                IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS
            ),
            summary: "Remove one existing non-local participant from an exact iMessage group",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-participant retry protection is unavailable"
                    );
                }

                try {
                    await withIdempotency(
                        deps,
                        input.tempGuid,
                        "remove-imessage-group-participant",
                        input,
                        async lease => {
                            const remover = deps.imessageGroupParticipantRemove;
                            const accountStatus = deps.imessageAccountStatus;
                            if (!remover?.isConnected() || !accountStatus?.isConnected()) {
                                throw new IMessageGroupParticipantRemoveUnavailableError();
                            }

                            const expectedParticipants = proveExistingIMessageGroupParticipantRemovalRoster(
                                deps.chatReader,
                                input.guid
                            );
                            let vettedAliases: string[];
                            try {
                                vettedAliases = (await accountStatus.read()).vettedAliases;
                            } catch {
                                throw new IMessageGroupParticipantRemoveUnavailableError();
                            }
                            assertIMessageGroupParticipantRemovalCandidate(
                                input.address,
                                expectedParticipants,
                                vettedAliases
                            );

                            try {
                                lease?.retainSuccessFor(IMESSAGE_GROUP_PARTICIPANT_REMOVE_REPLAY_TTL_MS);
                                const result = await remover.removeParticipant({
                                    chatGuid: input.guid,
                                    address: input.address,
                                    expectedParticipants
                                });
                                if (result.guid !== input.guid || result.address !== input.address) {
                                    throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
                                }
                                return { viaPrivateApi: true as const };
                            } catch (error) {
                                if (error instanceof IMessageGroupParticipantRemoveOutcomeUnknownError) {
                                    lease?.retainRejection();
                                }
                                throw error;
                            }
                        }
                    );
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupParticipantRemoveOutcomeUnknownError();
                    }
                    throw error;
                }

                return { removed: true as const, guid: input.guid, address: input.address };
            }
        }),
        // ── Narrow exact-group leave replacement ──────────────────────────────────
        defineContractOperation({
            name: "leave-chat",
            method: "POST",
            path: "/api/v1/chat/:guid/leave",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageGroupLeaveResultSchema,
            errors: actionOperationErrors("leave-chat", [
                UNSUPPORTED_RCS_ACTION_ERRORS["leave-chat"],
                ...IMESSAGE_GROUP_LEAVE_ERRORS
            ]),
            summary: "Leave one exact existing iMessage group through the dedicated helper command",
            handler: async (_ctx, input) => {
                validateSendAttemptInput(input.tempGuid, undefined);
                // Retain the explicit public RCS refusal even when the durable iMessage ledger is absent.
                if (isRcsChatGuid(input.guid)) throw new UnsupportedRcsActionError("leave-chat");
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-leave retry protection is unavailable"
                    );
                }

                try {
                    await withIdempotency(deps, input.tempGuid, "leave-chat", input, async lease => {
                        const leaver = deps.imessageGroupLeave;
                        if (!leaver?.isConnected()) throw new IMessageGroupLeaveUnavailableError();
                        const expectedParticipants = proveExistingIMessageGroupLeaveRoster(deps.chatReader, input.guid);

                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_LEAVE_REPLAY_TTL_MS);
                            const result = await leaver.leaveGroup({
                                chatGuid: input.guid,
                                expectedParticipants
                            });
                            if (result.guid !== input.guid) throw new IMessageGroupLeaveOutcomeUnknownError();
                            // The request fingerprint binds this marker to the exact path guid and tempGuid.
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupLeaveOutcomeUnknownError) lease?.retainRejection();
                            throw error;
                        }
                    });
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupLeaveOutcomeUnknownError();
                    }
                    throw error;
                }

                return { left: true as const, guid: input.guid };
            }
        }),
        defineContractOperation({
            // The SET counterpart is the bounded multipart route in `groupIconRoutes.ts`.
            name: "remove-group-icon",
            method: "DELETE",
            path: "/api/v1/chat/:guid/icon",
            auth: true,
            restOnly: true,
            rejectHttpQuery: true,
            rejectHttpBodyPathParams: true,
            input: z
                .object({
                    guid: z.string().min(1),
                    tempGuid: TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
                        message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                    })
                })
                .strict(),
            outputSchema: IMessageGroupPhotoRemoveResultSchema,
            errors: [
                UNSUPPORTED_RCS_ACTION_ERRORS["remove-group-icon"],
                ...actionOperationErrors("remove-group-icon", IMESSAGE_GROUP_PHOTO_ERRORS)
            ],
            summary: "Remove the photo from one proven existing iMessage group through the dedicated helper",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) throw new UnsupportedRcsActionError("remove-group-icon");
                validateSendAttemptInput(input.tempGuid, undefined);
                if (!deps.idempotency?.hasDurablePersistence()) {
                    throw new IdempotencyCacheError(
                        "idempotency_persistence_unavailable",
                        "durable iMessage group-photo retry protection is unavailable"
                    );
                }
                try {
                    await withIdempotency(deps, input.tempGuid, "remove-group-icon", input, async lease => {
                        assertExistingIMessageGroupPhotoTarget(deps.chatReader, input.guid);
                        const groupPhoto = deps.imessageGroupPhoto;
                        if (!groupPhoto?.isConnected()) throw new IMessageGroupPhotoUnavailableError();
                        try {
                            lease?.retainSuccessFor(IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS);
                            const result = await groupPhoto.removeGroupPhoto({ chatGuid: input.guid });
                            if (result.guid !== input.guid || result.operation !== "remove") {
                                throw new IMessageGroupPhotoOutcomeUnknownError();
                            }
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupPhotoOutcomeUnknownError) lease?.retainRejection();
                            throw error;
                        }
                    });
                } catch (error) {
                    if (error instanceof IdempotencyOutcomeUnknownError) {
                        throw new IMessageGroupPhotoOutcomeUnknownError();
                    }
                    throw error;
                }
                return { removed: true as const, guid: input.guid, operation: "remove" as const };
            }
        }),
        defineContractOperation({
            name: "mark-chat-unread",
            method: "POST",
            path: "/api/v1/chat/:guid/unread",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: UnreadResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["mark-chat-unread"], ...IMESSAGE_READ_STATE_ERRORS],
            summary: "Mark an existing one-to-one iMessage chat unread; RCS mark-unread is unsupported",
            handler: async (_ctx, input) => {
                if (isRcsChatGuid(input.guid)) {
                    requirePerformedMessagingMutation(await messagingGateway.setReadState(input.guid, false));
                } else {
                    await setIMessageReadState(input.guid, false);
                }
                return { unread: true as const };
            }
        }),
        // ── Retired destructive Private API compatibility routes ────────────
        defineContractOperation({
            name: "delete-chat",
            method: "DELETE",
            path: "/api/v1/chat/:guid",
            auth: true,
            input: z.object({ guid: z.string().min(1) }),
            outputSchema: DeletedResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["delete-chat"]],
            summary: "Retired Private API compatibility route for deleting an iMessage chat",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(await messagingGateway.deleteChat(input.guid));
                return { deleted: true as const };
            }
        }),
        defineContractOperation({
            name: "delete-message",
            method: "DELETE",
            path: "/api/v1/message/:guid",
            auth: true,
            // chatGuid remains required by the frozen legacy route contract.
            // The client sends it in the body or as ?chatGuid= — the router merges both into input.
            input: z.object({
                guid: z.string().min(1),
                chatGuid: z.string().min(1),
                partIndex: z.coerce.number().int().min(0).max(MESSAGE_PART_INDEX_MAX).optional()
            }),
            outputSchema: DeletedResultSchema,
            errors: [UNSUPPORTED_RCS_ACTION_ERRORS["delete-message"]],
            summary: "Retired Private API compatibility route for deleting an iMessage message",
            handler: async (_ctx, input) => {
                requirePerformedIMessageOnlyMutation(
                    await messagingGateway.deleteMessage({
                        chatGuid: input.chatGuid,
                        messageGuid: input.guid,
                        partIndex: input.partIndex
                    })
                );
                return { deleted: true as const };
            }
        })
    ];
}
