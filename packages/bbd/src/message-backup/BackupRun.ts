/**
 * Message-backup run history: domain types, the store contract, and an in-memory
 * store for tests. One row per backup attempt (manual or scheduled) so the dashboard
 * can show "last backup: when / outcome / how much" and the scheduler can compute
 * when the next run is due from persisted timestamps (no cron state to lose).
 *
 * Distinct from `backups/` (client theme/settings sync blobs) — see the module README
 * note in MessageBackupService.ts.
 */

export type BackupTrigger = "manual" | "scheduled";
export type BackupRunStatus = "running" | "success" | "failed";
export type BackupInterval = "hourly" | "daily" | "weekly";

export interface BackupRun {
    id: string;
    trigger: BackupTrigger;
    status: BackupRunStatus;
    startedAt: number;
    finishedAt?: number;
    error?: string;
    chatsExported?: number;
    attachmentsCopied?: number;
    bytesCopied?: number;
    snapshotName?: string;
}

/** Stats recorded when a run completes (success or failure). */
export interface BackupRunOutcome {
    status: Extract<BackupRunStatus, "success" | "failed">;
    error?: string;
    chatsExported?: number;
    attachmentsCopied?: number;
    bytesCopied?: number;
    snapshotName?: string;
}

/** Rows kept in history; older rows are pruned on insert. */
export const RUN_HISTORY_LIMIT = 50;

export interface BackupRunStore {
    /** Insert a new `running` row (and prune history beyond {@link RUN_HISTORY_LIMIT}). */
    create(trigger: BackupTrigger, nowMs?: number): Promise<BackupRun>;
    /** Complete a run with its outcome. No-op if the id is unknown. */
    finish(id: string, outcome: BackupRunOutcome, nowMs?: number): Promise<void>;
    /** Newest-first history. */
    list(limit?: number): Promise<BackupRun[]>;
    /** The most recently started run, if any. */
    latest(): Promise<BackupRun | undefined>;
    /**
     * Startup recovery: any row still `running` was orphaned by a crash/restart —
     * mark it failed so it can't wedge the "is a backup in progress" picture.
     * Returns the number of rows recovered.
     */
    markInterrupted(nowMs?: number): Promise<number>;
}

export function intervalMs(interval: BackupInterval): number {
    switch (interval) {
        case "hourly":
            return 60 * 60 * 1000;
        case "daily":
            return 24 * 60 * 60 * 1000;
        case "weekly":
            return 7 * 24 * 60 * 60 * 1000;
    }
}

export const INTERRUPTED_ERROR = "interrupted by restart";

/** Test double mirroring the Drizzle store's semantics. */
export class InMemoryBackupRunStore implements BackupRunStore {
    #runs: BackupRun[] = [];
    #seq = 0;

    async create(trigger: BackupTrigger, nowMs: number = Date.now()): Promise<BackupRun> {
        const run: BackupRun = { id: `run-${++this.#seq}`, trigger, status: "running", startedAt: nowMs };
        this.#runs.push(run);
        this.#runs.sort((a, b) => a.startedAt - b.startedAt);
        while (this.#runs.length > RUN_HISTORY_LIMIT) this.#runs.shift();
        return { ...run };
    }

    async finish(id: string, outcome: BackupRunOutcome, nowMs: number = Date.now()): Promise<void> {
        const run = this.#runs.find(r => r.id === id);
        if (!run) return;
        Object.assign(run, outcome, { finishedAt: nowMs });
    }

    async list(limit = RUN_HISTORY_LIMIT): Promise<BackupRun[]> {
        return [...this.#runs]
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, limit)
            .map(r => ({ ...r }));
    }

    async latest(): Promise<BackupRun | undefined> {
        const [first] = await this.list(1);
        return first;
    }

    async markInterrupted(nowMs: number = Date.now()): Promise<number> {
        let n = 0;
        for (const run of this.#runs) {
            if (run.status !== "running") continue;
            run.status = "failed";
            run.error = INTERRUPTED_ERROR;
            run.finishedAt = nowMs;
            n++;
        }
        return n;
    }
}
