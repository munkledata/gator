import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { MessageBackupService } from "../../message-backup/MessageBackupService";

export interface MessageBackupOperationDeps {
    service: MessageBackupService;
}

/**
 * Message-backup control ops. All `adminOnly` — backups are an operator feature
 * driven from the trusted local dashboard, not something remote app clients can
 * trigger. (Distinct from backupOperations.ts, the client theme/settings sync.)
 */
export function buildMessageBackupOperations({ service }: MessageBackupOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "message-backup-run-now",
            method: "POST",
            path: "/api/v1/message-backup/run",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "Start a message backup now (returns immediately; progress streams over message-backup-status)",
            handler: async () => {
                const r = service.runNow("manual");
                return { started: r.started, alreadyRunning: r.alreadyRunning ?? false };
            }
        }),
        defineOperation({
            name: "message-backup-status",
            method: "GET",
            path: "/api/v1/message-backup/status",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "Backup status: in-progress flag, next due time, recent run history",
            handler: () => service.status()
        }),
        defineOperation({
            name: "message-backup-test-connection",
            method: "POST",
            path: "/api/v1/message-backup/test-connection",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "Mount and write-probe the configured backup destination without backing up",
            handler: () => service.testConnection()
        })
    ];
}
