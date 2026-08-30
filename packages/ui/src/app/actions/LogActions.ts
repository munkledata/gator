import type { ClearLogsResult } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';

export type { ClearLogsResult } from '@bluebubbles/admin-contract';

/** Purge daemon memory logs, explicitly owned disk logs, and stored client error reports. */
export const clearServerLogs = (): Promise<ClearLogsResult> =>
    adminContractClient.clearLogs();
