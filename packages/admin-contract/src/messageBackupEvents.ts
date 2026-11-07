/**
 * The message-backup-status socket event. The daemon runs this parser on every event before it
 * sends it (packages/bbd/src/message-backup/MessageBackupService.ts), and the dashboard runs it
 * again on what it receives.
 */
import {
    hasExactOwnKeys,
    isBoundedString,
    isNonNegativeSafeInteger,
    isRecord,
    isString,
    PLAIN_DATA_REJECTED,
    snapshotPlainDataGraph,
    type RuntimeGuard
} from "./guards";
import {
    MESSAGE_BACKUP_ID_MAX_LENGTH,
    MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX,
    MESSAGE_BACKUP_STRING_MAX_LENGTH
} from "./routes";

const isMessageBackupId = (value: unknown): value is string =>
    isBoundedString(value, MESSAGE_BACKUP_ID_MAX_LENGTH) && value.length >= 1 && value.trim().length > 0;

const isMessageBackupString = (value: unknown): value is string =>
    isString(value) && value.length <= MESSAGE_BACKUP_STRING_MAX_LENGTH;

const isMessageBackupTimestamp = (value: unknown): value is number =>
    isNonNegativeSafeInteger(value) && value <= MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX;

export const MESSAGE_BACKUP_FAILURE_MESSAGE = "Backup failed. Check the destination settings and try again.";

type MessageBackupEventIdentity = {
    runId: string;
    trigger: "manual" | "scheduled";
};

type MessageBackupRunningStatusEvent = MessageBackupEventIdentity & {
    state: "running";
} & (
        | {
              phase: "mounting" | "snapshot" | "conversations";
              copied?: never;
              total?: never;
          }
        | {
              phase: "attachments";
              copied?: never;
              total?: never;
          }
        | {
              phase: "attachments";
              copied: number;
              total: number;
          }
    );

type MessageBackupSuccessStatusEvent = MessageBackupEventIdentity & {
    state: "success";
    finishedAt: number;
    snapshotName: string;
    snapshotBytes: number;
    chatsExported: number;
    chatsSkipped: number;
    attachmentsCopied: number;
    attachmentsMissing: number;
    bytesCopied: number;
};

type MessageBackupFailedStatusEvent = MessageBackupEventIdentity & {
    state: "failed";
    error: typeof MESSAGE_BACKUP_FAILURE_MESSAGE;
};

export type MessageBackupStatusEvent =
    MessageBackupRunningStatusEvent | MessageBackupSuccessStatusEvent | MessageBackupFailedStatusEvent;

const isMessageBackupEventIdentity = (
    value: Record<string, unknown>
): value is Record<string, unknown> & MessageBackupEventIdentity =>
    isMessageBackupId(value.runId) && (value.trigger === "manual" || value.trigger === "scheduled");

const isMessageBackupStatusEvent: RuntimeGuard<MessageBackupStatusEvent> = (
    value
): value is MessageBackupStatusEvent => {
    if (!isRecord(value) || !isMessageBackupEventIdentity(value)) return false;

    if (value.state === "running") {
        if (
            value.phase !== "mounting" &&
            value.phase !== "snapshot" &&
            value.phase !== "conversations" &&
            value.phase !== "attachments"
        )
            return false;

        const hasProgress = Object.hasOwn(value, "copied") || Object.hasOwn(value, "total");
        if (!hasProgress) {
            return hasExactOwnKeys(value, ["state", "phase", "runId", "trigger"]);
        }
        return (
            value.phase === "attachments" &&
            hasExactOwnKeys(value, ["state", "phase", "runId", "trigger", "copied", "total"]) &&
            isNonNegativeSafeInteger(value.copied) &&
            isNonNegativeSafeInteger(value.total)
        );
    }

    if (value.state === "success") {
        return (
            hasExactOwnKeys(value, [
                "state",
                "runId",
                "trigger",
                "finishedAt",
                "snapshotName",
                "snapshotBytes",
                "chatsExported",
                "chatsSkipped",
                "attachmentsCopied",
                "attachmentsMissing",
                "bytesCopied"
            ]) &&
            isMessageBackupTimestamp(value.finishedAt) &&
            isMessageBackupString(value.snapshotName) &&
            isNonNegativeSafeInteger(value.snapshotBytes) &&
            isNonNegativeSafeInteger(value.chatsExported) &&
            isNonNegativeSafeInteger(value.chatsSkipped) &&
            isNonNegativeSafeInteger(value.attachmentsCopied) &&
            isNonNegativeSafeInteger(value.attachmentsMissing) &&
            isNonNegativeSafeInteger(value.bytesCopied)
        );
    }

    return (
        value.state === "failed" &&
        hasExactOwnKeys(value, ["state", "runId", "trigger", "error"]) &&
        value.error === MESSAGE_BACKUP_FAILURE_MESSAGE
    );
};

/** Validate and detach one untrusted message-backup socket event. */
export function parseMessageBackupStatusEvent(value: unknown): MessageBackupStatusEvent | null {
    try {
        const detached = snapshotPlainDataGraph(value);
        if (detached === PLAIN_DATA_REJECTED) return null;
        return isMessageBackupStatusEvent(detached) ? detached : null;
    } catch {
        // Hostile reflection failures and malformed/cyclic graphs fail closed.
        return null;
    }
}
