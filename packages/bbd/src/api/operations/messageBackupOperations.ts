import {
    AdminDashboardOperations,
    MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE,
    MESSAGE_BACKUP_STATUS_FIXTURE,
    MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { MessageBackupService } from "../../message-backup/MessageBackupService";

export interface MessageBackupOperationDeps {
    service: MessageBackupService;
}

/**
 * Message-backup control ops. All `adminOnly` — Electron main's closed privileged proxy owns
 * these operator actions; password and renderer-session clients cannot trigger them. (Distinct
 * from backupOperations.ts, the client theme/settings sync.)
 */
export function buildMessageBackupOperations({ service }: MessageBackupOperationDeps): Operation[] {
    const runNowContract = AdminDashboardOperations.runMessageBackupNow;
    const statusContract = AdminDashboardOperations.getMessageBackupStatus;
    const testConnectionContract = AdminDashboardOperations.testMessageBackupConnection;
    return [
        defineContractOperation({
            ...runNowContract,
            auth: true,
            adminOnly: true,
            input: runNowContract.inputSchema,
            outputSchema: runNowContract.outputSchema,
            summary: "Start a message backup now (returns immediately; progress streams over message-backup-status)",
            examples: [
                {
                    name: "backup-started",
                    input: {},
                    output: MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE
                }
            ],
            handler: async () => {
                const r = await service.runNow("manual");
                return {
                    started: r.started,
                    alreadyRunning: r.alreadyRunning ?? false,
                    ...(r.busy ? { busy: r.busy } : {}),
                    ...(r.runId ? { runId: r.runId } : {})
                };
            }
        }),
        defineContractOperation({
            ...statusContract,
            auth: true,
            adminOnly: true,
            input: statusContract.inputSchema,
            outputSchema: statusContract.outputSchema,
            summary: "Backup status: in-progress flag, next due time, recent run history",
            examples: [
                {
                    name: "idle-backup-service",
                    input: {},
                    output: MESSAGE_BACKUP_STATUS_FIXTURE
                }
            ],
            handler: () => service.status()
        }),
        defineContractOperation({
            ...testConnectionContract,
            auth: true,
            adminOnly: true,
            input: testConnectionContract.inputSchema,
            outputSchema: testConnectionContract.outputSchema,
            errors: [
                {
                    status: 400,
                    description: "The selected backup destination has not been configured.",
                    type: "message_backup_destination_not_configured",
                    retryable: false,
                    exampleMessage: "No backup folder is configured.",
                    additionalPublicMessages: ["No SMB share address is configured."]
                },
                {
                    status: 503,
                    description: "A backup run or another destination test currently owns the backup mount.",
                    type: "message_backup_busy",
                    retryable: true,
                    exampleMessage: "A backup is already running"
                }
            ],
            summary: "Mount and write-probe the configured backup destination without backing up",
            examples: [
                {
                    name: "destination-ready",
                    input: {},
                    output: MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
                }
            ],
            handler: () => service.testConnection()
        })
    ];
}
