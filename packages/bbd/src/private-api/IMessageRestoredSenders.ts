import type { IMessageRestoredFeatureGate } from "./IMessageRestoredFeatures";
import type { IMessageTapbackSender } from "./IMessageTapbackSender";
import type { IMessagePartReplySender } from "./IMessagePartReplySender";
import type { IMessageGroupEditSender } from "./IMessageGroupEditSender";
import type { IMessageGroupUnsendSender } from "./IMessageGroupUnsendSender";
import type { IMessageGroupEffectSender } from "./IMessageGroupEffectSender";
import type { IMessageFormattedSender } from "./IMessageFormattedSender";
import type { IMessageGroupReadStateSender } from "./IMessageGroupReadStateSender";
import type { IMessageGroupContactSender } from "./IMessageGroupContactSender";
import type { IMessageGroupLocationSender } from "./IMessageGroupLocationSender";
import type { IMessageAttachmentsSender } from "./IMessageAttachmentsSender";
import type { IMessageSubjectSender } from "./IMessageSubjectSender";
import type { IMessageGroupNameClearSender } from "./IMessageGroupNameClearSender";
import type { IMessageGroupCreateSender } from "./IMessageGroupCreateSender";

/** The FP-006 senders and their shared gate. Absent members are simply unavailable. */
export interface IMessageRestoredSenders {
    gate: IMessageRestoredFeatureGate;
    tapback?: IMessageTapbackSender;
    partReply?: IMessagePartReplySender;
    groupEdit?: IMessageGroupEditSender;
    groupUnsend?: IMessageGroupUnsendSender;
    groupEffect?: IMessageGroupEffectSender;
    groupFormatted?: IMessageFormattedSender;
    groupReadState?: IMessageGroupReadStateSender;
    groupContact?: IMessageGroupContactSender;
    groupLocation?: IMessageGroupLocationSender;
    attachments?: IMessageAttachmentsSender;
    subject?: IMessageSubjectSender;
    groupNameClear?: IMessageGroupNameClearSender;
    groupCreate?: IMessageGroupCreateSender;
}
