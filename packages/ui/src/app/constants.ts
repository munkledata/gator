import type { ScheduledMessageScheduleInput } from '@bluebubbles/admin-contract';

type ScheduleType = ScheduledMessageScheduleInput['type'];
type IntervalType = Extract<
    ScheduledMessageScheduleInput,
    { type: 'recurring' }
>['intervalType'];
type LabeledOption<Value extends string> = { label: string; value: Value };

// The webhook events a user can subscribe to. This list is HONEST: every value below is
// actually emitted by the server today — either from the chat.db watcher (new-message /
// updated-message / message-deleted), an explicit backend emit (message-send-error / new-server),
// or a live Private-API helper event forwarded to socket + webhook sinks (group / participant / typing /
// read-status / FaceTime). Events with no producer were removed so the UI can't advertise a
// subscription that never fires. When a new producer lands (e.g. theme/settings backups in a
// later batch), add its event back here alongside the emitter — see the guard in
// constants.test.ts, which fails if a producer-less value creeps back in.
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
        label: 'Group Name Changes',
        value: 'group-name-change'
    },
    {
        label: 'Group Icon Changes',
        value: 'group-icon-changed'
    },
    {
        label: 'Group Icon Removal',
        value: 'group-icon-removed'
    },
    {
        label: 'Participant Removed',
        value: 'participant-removed'
    },
    {
        label: 'Participant Added',
        value: 'participant-added'
    },
    {
        label: 'Participant Left',
        value: 'participant-left'
    },
    {
        label: 'Chat Read Status Change',
        value: 'chat-read-status-changed'
    },
    {
        label: 'Typing Indicators',
        value: 'typing-indicator'
    },
    {
        label: 'New Server URL',
        value: 'new-server'
    },
    {
        label: 'Incoming Facetime Call',
        value: 'incoming-facetime'
    },
    {
        label: 'FaceTime Call Status Changed (Experimental)',
        value: 'ft-call-status-changed'
    },
    // Producers added in Batch 8 (backup save/delete emit these via buildBackupOperations).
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
