import type { ScheduledMessageScheduleInput } from '@bluebubbles/admin-contract';

type ScheduleType = ScheduledMessageScheduleInput['type'];
type IntervalType = Extract<
    ScheduledMessageScheduleInput,
    { type: 'recurring' }
>['intervalType'];
type LabeledOption<Value extends string> = { label: string; value: Value };

// The webhook events a user can subscribe to: the "*" wildcard plus every event that bbd really
// sends to webhooks. All webhook deliveries go through WebhookSubscriber.onEvent
// (packages/bbd/src/webhooks/WebhookSubscriber.ts), and its callers send exactly these:
//   new-message, updated-message: the chat.db watcher (bbd serialize/messageFanout.ts) and the
//     RCS listener (bbd rcs/RcsListener.ts);
//   message-deleted: the chat.db Recently Deleted watcher (bbd serialize/messageFanout.ts);
//   message-send-error: failed RCS sends (bbd rcs/composeRcsOutbound.ts);
//   chat-read-status-changed: a chat read on the Mac or another Apple device (bbd
//     data/imessage/IMessageListener.ts through serialize/messageFanout.ts);
//   typing-indicator: Messages helper and RCS typing (bbd private-api/composeHelperEventRelay.ts);
//   theme-/settings-backup-created/-updated/-deleted: backup saves and deletes
//     (bbd api/operations/backupOperations.ts).
// Group, participant and FaceTime events were removed because nothing sends them, and
// new-server because it reaches connected apps and phone push only, never webhooks. KNOWN_DEAD in
// constants.test.ts lists every removed value. To bring one back, wire its producer in bbd first,
// then re-add its entry here and move it to that test's live list.
export const webhookEventOptions = [
    {
        label: 'All Events',
        value: '*'
    },
    {
        label: 'New Messages',
        value: 'new-message'
    },
    {
        label: 'Message Updates',
        value: 'updated-message'
    },
    {
        label: 'Message Deletions',
        value: 'message-deleted'
    },
    {
        label: 'Message Send Errors',
        value: 'message-send-error'
    },
    {
        label: 'Read Status Changes',
        value: 'chat-read-status-changed'
    },
    {
        label: 'Typing Indicators',
        value: 'typing-indicator'
    },
    {
        label: 'Theme Backup Created',
        value: 'theme-backup-created'
    },
    {
        label: 'Theme Backup Updated',
        value: 'theme-backup-updated'
    },
    {
        label: 'Theme Backup Deleted',
        value: 'theme-backup-deleted'
    },
    {
        label: 'Settings Backup Created',
        value: 'settings-backup-created'
    },
    {
        label: 'Settings Backup Updated',
        value: 'settings-backup-updated'
    },
    {
        label: 'Settings Backup Deleted',
        value: 'settings-backup-deleted'
    }
];

export const scheduleTypeOptions = [
    {
        label: 'One-Time',
        value: 'once'
    },
    {
        label: 'Recurring',
        value: 'recurring'
    }
] satisfies ReadonlyArray<LabeledOption<ScheduleType>>;

export const intervalTypeOpts = [
    {
        label: 'Hour(s)',
        value: 'hourly'
    },
    {
        label: 'Day(s)',
        value: 'daily'
    },
    {
        label: 'Week(s)',
        value: 'weekly'
    },
    {
        label: 'Month(s)',
        value: 'monthly'
    },
    {
        label: 'Year(s)',
        value: 'yearly'
    }
] satisfies ReadonlyArray<LabeledOption<IntervalType>>;

export const intervalTypeToLabel = {
    'hourly': 'Hour(s)',
    'daily': 'Day(s)',
    'weekly': 'Week(s)',
    'monthly': 'Month(s)',
    'yearly': 'Year(s)'
} satisfies Record<IntervalType, string>;
