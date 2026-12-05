/**
 * Fixed definitions for the action operations that actionOperations.ts builds: input and result
 * schemas, error tables, small error classes and the helpers that go with them. They live in this
 * file so the operation files can start with their code.
 */
import { z } from "zod";
import type { OperationErrorContract } from "../Operation";
import type { UnsupportedRcsActionName } from "../../messaging/MessagingGateway";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../../rcs/rcsAttemptCorrelation";
import { rcsChatGuid } from "../../rcs/rcsMapping";
import { isValidIMessageTextAcknowledgement } from "../../private-api/IMessageTextSender";
import { IMESSAGE_GROUP_NAME_MAX_UTF8_BYTES } from "../../private-api/IMessageGroupRenameSender";
import { IMessageGroupParticipantAddressSchema } from "../../private-api/IMessageGroupParticipantAdder";

const RCS_EXAMPLE_CHAT_GUID = rcsChatGuid("example-conversation", "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4");

const RcsAttemptGuidSchema = z
    .guid()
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
/**
 * A required tempGuid, shared by nine narrow iMessage commands. send-location keeps its own copy
 * without the description above, because sharing this one would change the published API document.
 */
const RequiredTempGuidSchema = TempGuidInputSchema.min(1).refine(isBoundedTempGuid, {
    message: `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
});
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
/** The result of send-imessage-effect, send-imessage-mention and send-imessage-formatted-message. */
const NarrowSendResultSchema = z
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
                    // `any;+;` is admitted only while an FP-006 helper build runs (the input side enforces
                    // that); the result must then echo it rather than fail after the rename happened.
                    /^(?:iMessage|any);\+;.+$/s.test(value) &&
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
const IMessageGroupNameClearResultSchema = z
    .object({
        cleared: z.literal(true),
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    // FP-006 only, so both group spellings are admitted; the result echoes the request.
                    /^(?:iMessage|any);\+;.+$/s.test(value) &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must identify one bounded iMessage group" }
            )
    })
    .strict();
const IMessageGroupCreateResultSchema = z
    .object({
        guid: z
            .string()
            .min(1)
            .refine(
                value =>
                    /^(?:iMessage|any);\+;.+$/s.test(value) &&
                    !/\p{Cc}/u.test(value) &&
                    Buffer.byteLength(value, "utf8") <= 1024 &&
                    Buffer.from(value, "utf8").toString("utf8") === value,
                { message: "guid must identify one bounded iMessage group" }
            ),
        messageGuid: z.string().min(1).max(256),
        existing: z.boolean()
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
const IMESSAGE_GROUP_CREATE_ERRORS = [
    {
        status: 400,
        type: "imessage_group_create_invalid_target",
        retryable: false,
        description: "The addresses or the first message are invalid; nothing was sent.",
        fallbackMessage: "The iMessage group members or first message are invalid"
    },
    {
        status: 503,
        type: "imessage_group_create_unavailable",
        retryable: true,
        description:
            "Nothing was sent because the restored helper command or the availability check is off or disconnected.",
        fallbackMessage: "iMessage group creation is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_create_rejected",
        retryable: false,
        description: "The helper definitely refused the fixed group-create command; nothing was sent.",
        fallbackMessage: "The iMessage group creation was rejected"
    },
    {
        status: 409,
        type: "imessage_group_create_recipient_unavailable",
        retryable: false,
        description: "At least one requested person cannot receive iMessage; nothing was sent. No address is named.",
        fallbackMessage: "At least one requested person cannot receive iMessage"
    },
    {
        status: 409,
        type: "imessage_group_create_outcome_unknown",
        retryable: false,
        description: "The group may have been created and its first message sent; retry only with the same tempGuid.",
        fallbackMessage: "The iMessage group may have been created and its first message sent; the outcome is unknown"
    }
] as const satisfies readonly OperationErrorContract[];
const IMESSAGE_GROUP_NAME_CLEAR_ERRORS = [
    {
        status: 400,
        type: "imessage_group_name_clear_invalid_target",
        retryable: false,
        description: "The target is not an exact existing iMessage group.",
        fallbackMessage: "The iMessage group name-removal target is invalid or unavailable"
    },
    {
        status: 503,
        type: "imessage_group_name_clear_unavailable",
        retryable: true,
        description: "Nothing was dispatched because the restored helper command is off or disconnected.",
        fallbackMessage: "iMessage group name removal is temporarily unavailable"
    },
    {
        status: 409,
        type: "imessage_group_name_clear_rejected",
        retryable: false,
        description: "The helper definitely refused the fixed group name-removal command.",
        fallbackMessage: "The iMessage group name removal was rejected"
    },
    {
        status: 409,
        type: "imessage_group_name_clear_outcome_unknown",
        retryable: false,
        description: "The name may have been removed, but its exact acknowledgement was lost or invalid.",
        fallbackMessage: "The iMessage group name removal outcome is unknown"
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
    "remove-group-icon": UNSUPPORTED_RCS_MUTATION_ERROR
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
 * Inventory of action handlers that can use the bridge-readiness or idempotency helpers
 * (actionOperationErrors below, withIdempotency in actionOperationHelpers.ts).
 * Helper arguments are narrowed from this map, while operation metadata is generated from the
 * same source. A newly capable action therefore cannot compile until it joins this inventory, and
 * the contract regression test verifies that every inventoried action publishes the matching
 * runtime/OpenAPI errors.
 */
export const ACTION_OPERATION_ERROR_CAPABILITIES = {
    "send-message": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "new-chat": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "find-or-create-rcs-chat": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "send-attachment": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-contact": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "send-location": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-effect": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-mention": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-formatted-message": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-imessage-text": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "rename-imessage-group": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "clear-imessage-group-name": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "create-imessage-group": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "remove-group-icon": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "add-imessage-group-participant": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "remove-imessage-group-participant": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "leave-chat": { rcsUnavailable: false, bridgeUnavailable: false, idempotency: true },
    "send-reaction": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: true },
    "start-typing": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "mark-chat-read": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false },
    "remote-delete-message": { rcsUnavailable: true, bridgeUnavailable: true, idempotency: false }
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

/** The AppleScript text path proved that Messages did nothing, so the same request may be retried. */
const IMESSAGE_TEXT_NOT_SENT_ERRORS = [
    {
        status: 503,
        type: "imessage_text_not_sent",
        retryable: true,
        description:
            "osascript exited with an error before Messages performed the send, or could not start at all. Nothing was sent; the same request and tempGuid may be retried.",
        fallbackMessage: "Messages did not send this text; nothing was sent, so the request may be retried"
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

/** FP-006 subject and multi-file sends (private-api/IMessageRestoredFeatures.ts error classes). */
const IMESSAGE_RESTORED_SEND_ERRORS = [
    {
        status: 400,
        description: "The target or input is outside the restored iMessage command's contract; nothing was sent.",
        type: "imessage_restored_send_invalid_target",
        retryable: false,
        exampleMessage: "The iMessage target or input is invalid"
    },
    {
        status: 409,
        description: "The helper refused the restored iMessage command before sending; nothing was sent.",
        type: "imessage_restored_send_rejected",
        retryable: false,
        exampleMessage: "The iMessage send was refused; nothing was sent"
    },
    {
        status: 409,
        description:
            "The restored iMessage command (for example an FP-006 tapback) was handed to the helper but its outcome is unknown; the message may already have been sent, so it must never be retried. Sends that go through the retry ledger report this as idempotency_outcome_unknown instead.",
        type: "imessage_restored_send_outcome_unknown",
        retryable: false,
        exampleMessage: "The iMessage send outcome is unknown; this request was not sent again"
    },
    {
        status: 503,
        description: "The restored iMessage command is switched off or the helper is disconnected; nothing was sent.",
        type: "imessage_restored_send_unavailable",
        retryable: true,
        exampleMessage: "This iMessage feature is unavailable"
    }
] as const satisfies readonly OperationErrorContract[];

const IMESSAGE_REACTION_ERRORS = [
    {
        status: 400,
        description: "The reaction target is not an exact message in an existing one-to-one iMessage chat.",
        type: "imessage_reaction_invalid_target",
        retryable: false,
        exampleMessage: "The iMessage reaction target is invalid or unavailable"
    },
    {
        status: 503,
        description: "No reaction was dispatched because the dedicated helper command is disabled or disconnected.",
        type: "imessage_reaction_unavailable",
        retryable: true,
        exampleMessage: "iMessage reactions are temporarily unavailable"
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

class IMessageReactionInvalidTargetError extends Error {
    readonly status = 400;
    readonly type = "imessage_reaction_invalid_target";
    readonly retryable = false;

    constructor() {
        super("The iMessage reaction target is invalid or unavailable");
        this.name = "IMessageReactionInvalidTargetError";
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
 * Everything the six action files use from this file, apart from UNSUPPORTED_RCS_ACTION_ERRORS and
 * ACTION_OPERATION_ERROR_CAPABILITIES, which are exported where they are defined above. The six are
 * actionOperations.ts, actionOperationHelpers.ts and the four feature files (sendOperations.ts,
 * imessageSendOperations.ts, chatOperations.ts and messageChangeOperations.ts).
 */
export {
    RCS_EXAMPLE_CHAT_GUID,
    RcsClientAttemptGenerationSchema,
    isBoundedTempGuid,
    ContactVCardValueSchema,
    ContactVCardRequiredValueSchema,
    TempGuidInputSchema,
    RequiredTempGuidSchema,
    SendResultSchema,
    IMessageTextResultSchema,
    NarrowSendResultSchema,
    IMessageGroupRenameResultSchema,
    IMessageGroupNameClearResultSchema,
    IMessageGroupCreateResultSchema,
    IMessageGroupPhotoRemoveResultSchema,
    IMessageGroupParticipantAddResultSchema,
    IMessageGroupParticipantRemoveResultSchema,
    IMessageGroupLeaveResultSchema,
    RcsAttemptAwareSendResultSchema,
    NewChatResultSchema,
    IMESSAGE_NEW_CHAT_UNAVAILABLE_ERROR,
    StartedTypingResultSchema,
    StoppedTypingResultSchema,
    IMESSAGE_TYPING_ERRORS,
    IMESSAGE_READ_STATE_ERRORS,
    IMESSAGE_EDIT_ERRORS,
    IMESSAGE_UNSEND_ERRORS,
    IMESSAGE_REMOTE_DELETE_ERRORS,
    IMESSAGE_EFFECT_ERRORS,
    IMESSAGE_MENTION_ERRORS,
    IMESSAGE_FORMATTED_MESSAGE_ERRORS,
    IMESSAGE_PLAIN_TEXT_ERRORS,
    IMESSAGE_GROUP_RENAME_ERRORS,
    IMESSAGE_GROUP_NAME_CLEAR_ERRORS,
    IMESSAGE_GROUP_CREATE_ERRORS,
    IMESSAGE_GROUP_PHOTO_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_ADD_ERRORS,
    IMESSAGE_GROUP_PARTICIPANT_REMOVE_ERRORS,
    IMESSAGE_GROUP_LEAVE_ERRORS,
    ReadResultSchema,
    UnsentResultSchema,
    IMessageRemoteDeleteResultSchema,
    UnreadResultSchema,
    DeletedResultSchema,
    UNSUPPORTED_RCS_REACTION_ERROR,
    RCS_UNAVAILABLE_OPERATION_ERROR,
    actionOperationErrors,
    UnsupportedRcsReactionError,
    UnsupportedRcsActionError,
    ATTACHMENT_STAGING_ERRORS,
    ATTACHMENT_DISPATCH_ERRORS,
    IMESSAGE_CONTACT_ERRORS,
    IMESSAGE_REPLY_ERRORS,
    IMESSAGE_TEXT_NOT_SENT_ERRORS,
    IMESSAGE_REACTION_ERRORS,
    IMESSAGE_LOCATION_ERRORS,
    IMESSAGE_RESTORED_SEND_ERRORS,
    IMessageContactInvalidTargetError,
    IMessageContactTooLargeError,
    IMessageReactionInvalidTargetError,
    IMessageReplyInvalidTargetError,
    IMessageLocationInvalidTargetError,
    type IdempotentActionName
};
