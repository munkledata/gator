import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
    AdminDashboardEvents,
    MESSAGE_BACKUP_FAILURE_MESSAGE,
    parseMessageBackupStatusEvent,
    type MessageBackupStatusEvent
} from "@bluebubbles/admin-contract";
import type { HealthStatus } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { AppleScriptRunner } from "../messaging/appleScriptFallback";
import {
    INTERRUPTED_ERROR,
    RUN_HISTORY_LIMIT,
    intervalMs,
    type BackupInterval,
    type BackupRun,
    type BackupRunOutcome,
    type BackupRunStore,
    type BackupTrigger
} from "./BackupRun";
import { AttachmentCopier } from "./AttachmentCopier";
import { ChatDbSnapshotter, SnapshotIntegrityError, SourceAccessError } from "./ChatDbSnapshotter";
import { ConversationExporter } from "./ConversationExporter";
import { FolderMounter, SmbMounter, type Mounter } from "./SmbMounter";
import { loadManifest, probeBackupDestination, saveBackupInfo, saveManifest } from "./manifest";
import { pruneStalePartials } from "./destinationFs";

/** The backup-relevant slice of config, read live before every tick/run. */
export interface MessageBackupSettings {
    enabled: boolean;
    destinationType: "folder" | "smb";
    folderPath: string;
    smbUrl: string;
    smbUsername: string;
    smbPassword: string;
    interval: BackupInterval;
    retainSnapshots: number;
}

export interface MessageBackupDeps {
    settings: () => MessageBackupSettings;
    runStore: BackupRunStore;
    chatDbPath: string;
    attachmentRoot: string;
    /** Local scratch dir (under userData) for the intermediate snapshot. */
    tmpDir: string;
    emit: (event: string, data: unknown) => void;
    logger: Logger;
    /** Needed for the default SMB mounter; tests inject makeMounter instead. */
    runner?: AppleScriptRunner;
    /** Test seam: build the mounter from settings. */
    makeMounter?: (s: MessageBackupSettings) => Mounter;
    now?: () => number;
    tickIntervalMs?: number;
}

export interface RunStartResult {
    started: boolean;
    alreadyRunning?: boolean;
    busy?: "backup" | "connection-test";
    runId?: string;
    /** Resolves when the background run finishes (never rejects). NOT serialized on the wire. */
    completion?: Promise<void>;
}

export interface MessageBackupStatus {
    running: boolean;
    testing: boolean;
    runId: string | null;
    nextDueAt: number | null;
    runs: BackupRun[];
}

interface PendingOutcome {
    run: BackupRun;
    outcome: BackupRunOutcome;
    finishedAt: number;
}

interface ScheduledTickContext {
    owner: object;
    revision: number;
}

type MessageBackupTerminalStatusEvent = Extract<
    MessageBackupStatusEvent,
    { state: "success" | "failed" }
>;

/** Fixed label for the pipeline step a failed run was in. Logged only; run rows keep the fixed message. */
type BackupStep =
    | "mount"
    | "backup-folder"
    | "manifest-load"
    | "snapshot"
    | "open-messages-database"
    | "conversations"
    | "attachments"
    | "manifest-save"
    | "retention"
    | "backup-info";

/** A temporary conflict: a backup or destination probe already owns the shared mount lifecycle. */
export class MessageBackupBusyError extends Error {
    readonly status = 503;
    readonly type = "message_backup_busy";

    constructor(message: string) {
        super(message);
        this.name = "MessageBackupBusyError";
    }
}

/** A reviewed, user-correctable destination setting that is safe to return to the local UI. */
export class MessageBackupDestinationNotConfiguredError extends Error {
    readonly status = 400;
    readonly type = "message_backup_destination_not_configured";

    constructor(destinationType: "folder" | "smb") {
        super(
            destinationType === "folder"
                ? "No backup folder is configured."
                : "No SMB share address is configured."
        );
        this.name = "MessageBackupDestinationNotConfiguredError";
    }
}

export const BACKUP_DIR_NAME = "GatorMessageBackup";
export const STATUS_EVENT = AdminDashboardEvents.messageBackupStatus.name;
export const BACKUP_FAILURE_MESSAGE = MESSAGE_BACKUP_FAILURE_MESSAGE;

function publicBackupFailure(error: string | undefined): string {
    return error === INTERRUPTED_ERROR ? INTERRUPTED_ERROR : BACKUP_FAILURE_MESSAGE;
}

function sanitizeBackupRun(run: BackupRun): BackupRun {
    if (run.status !== "failed") return run;
    const error = publicBackupFailure(run.error);
    return run.error === error ? run : { ...run, error };
}

/**
 * Orchestrates a backup run and owns the schedule. The whole pipeline per run:
 * mount destination → chat.db snapshot (full, dated) → per-conversation JSON export
 * (changed chats only) → incremental attachment copy → retention prune → run recorded.
 *
 * Scheduling is the repo's boring pattern (scheduled/Scheduler.ts): an unref'd
 * setInterval tick + persisted timestamps — a run is due when `latestRun.startedAt +
 * interval` has passed (or no run exists yet). Concurrency is a single in-process
 * flag: one daemon, one backup at a time; an overlapping request is reported as
 * already-running, never queued.
 *
 * NOTE: this module is "message-backup", DISTINCT from `backups/` (client
 * theme/settings sync blobs).
 */
export class MessageBackupService {
    readonly #deps: MessageBackupDeps;
    readonly #logger: Logger;
    readonly #now: () => number;
    readonly #tickIntervalMs: number;
    #timer: { handle: NodeJS.Timeout; owner: object } | undefined;
    #phase: "stopped" | "starting" | "ready" | "stopping" = "stopped";
    #running = false;
    #testing = false;
    #currentRunId: string | null = null;
    #stopping = false;
    #stopPromise: Promise<void> | undefined;
    readonly #activeWork = new Set<Promise<unknown>>();
    #startupMaintenanceFailed = false;
    #lastCompletedRunFailed: boolean | null = null;
    #nextScheduledTickRevision = 0;
    #scheduledTickFailureRevision: number | null = null;
    #lastSnapshotNameTimeMs = Number.NEGATIVE_INFINITY;
    /**
     * Terminal outcomes whose store update failed. Status overlays these on the stale
     * `running` row and retries persistence on every poll, so a transient DB failure
     * cannot leave the dashboard (or the persisted history) wedged forever.
     */
    readonly #pendingOutcomes = new Map<string, PendingOutcome>();

    constructor(deps: MessageBackupDeps) {
        this.#deps = deps;
        this.#logger = deps.logger.child({ component: "MessageBackup" });
        this.#now = deps.now ?? (() => Date.now());
        this.#tickIntervalMs = deps.tickIntervalMs ?? 60_000;
    }

    #logSafely(level: "debug" | "info" | "error", buildMessage: () => string): void {
        try {
            const message = buildMessage();
            if (level === "debug") this.#logger.debug(message);
            else if (level === "info") this.#logger.info(message);
            else this.#logger.error(message);
        } catch {
            // Diagnostics are best-effort: formatter or sink failure must not control backup state.
        }
    }

    start(): Promise<void> {
        if (this.#stopping) return Promise.resolve();
        this.#phase = "starting";
        this.#startupMaintenanceFailed = false;
        this.#lastCompletedRunFailed = null;
        this.#scheduledTickFailureRevision = null;
        const starting = this.#trackWork(this.#start());
        void starting.catch(() => {
            if (!this.#stopping && this.#phase === "starting") this.#phase = "stopped";
        });
        return starting;
    }

    async #start(): Promise<void> {
        try {
            const recovered = await this.#deps.runStore.markInterrupted(this.#now());
            if (recovered > 0) {
                this.#logSafely(
                    "info",
                    () => `message-backup: startup recovery complete; interruptedRuns=${recovered}`
                );
            }
        } catch (e) {
            this.#startupMaintenanceFailed = true;
            this.#logSafely(
                "error",
                () => `message-backup: startup recovery failed; ${formatSafeErrorMetadata(e)}`
            );
        }
        try {
            const history = await this.#scrubHistoricalErrors();
            this.#startupMaintenanceFailed ||= history.scrubFailed;
            this.#lastCompletedRunFailed = history.lastCompletedRunFailed;
        } catch (error) {
            this.#startupMaintenanceFailed = true;
            this.#logSafely(
                "error",
                () => `message-backup: historical error scan failed; ${formatSafeErrorMetadata(error)}`
            );
        }
        // A concurrent stop() drains this accepted startup, but it must not leave a new timer
        // installed after the shutdown admission gate has closed.
        if (this.#stopping) return;
        const owner = {};
        const timer = setInterval(() => {
            if (this.#stopping || this.#phase !== "ready" || this.#timer?.owner !== owner) return;
            const revision = ++this.#nextScheduledTickRevision;
            void this.#admitTick({ owner, revision });
        }, this.#tickIntervalMs);
        this.#timer = { handle: timer, owner };
        this.#phase = "ready";
        timer.unref?.();
    }

    async #scrubHistoricalErrors(): Promise<{
        scrubFailed: boolean;
        lastCompletedRunFailed: boolean | null;
    }> {
        const runs = await this.#deps.runStore.list(RUN_HISTORY_LIMIT);
        let scrubFailed = false;
        for (const run of runs) {
            if (run.status !== "failed") continue;
            const error = publicBackupFailure(run.error);
            if (run.error === error) continue;
            try {
                await this.#deps.runStore.finish(
                    run.id,
                    {
                        status: "failed",
                        error,
                        ...(run.chatsExported !== undefined ? { chatsExported: run.chatsExported } : {}),
                        ...(run.attachmentsCopied !== undefined
                            ? { attachmentsCopied: run.attachmentsCopied }
                            : {}),
                        ...(run.bytesCopied !== undefined ? { bytesCopied: run.bytesCopied } : {}),
                        ...(run.snapshotName !== undefined ? { snapshotName: run.snapshotName } : {})
                    },
                    run.finishedAt ?? this.#now()
                );
            } catch (error) {
                scrubFailed = true;
                this.#logSafely(
                    "error",
                    () => `message-backup: historical error scrub failed; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
        const latestCompleted = runs.find(run => run.status === "success" || run.status === "failed");
        return {
            scrubFailed,
            lastCompletedRunFailed: latestCompleted ? latestCompleted.status === "failed" : null
        };
    }

    stop(): Promise<void> {
        if (this.#stopPromise) return this.#stopPromise;
        this.#stopping = true;
        this.#phase = "stopping";
        if (this.#timer) clearInterval(this.#timer.handle);
        this.#timer = undefined;
        this.#stopPromise = this.#drainActiveWork().finally(() => {
            this.#phase = "stopped";
        });
        return this.#stopPromise;
    }

    health(): HealthStatus {
        const settings = this.#deps.settings();
        const requirement = settings.enabled ? "required" : "optional";
        if (this.#phase === "starting") {
            return {
                ok: false,
                detail: "message backup is starting",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#phase === "stopping") {
            return {
                ok: false,
                detail: "message backup is stopping",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#phase !== "ready" || this.#timer === undefined) {
            return {
                ok: false,
                detail: "message backup scheduler is not running",
                classification: {
                    state: settings.enabled ? "unhealthy" : "degraded",
                    requirement
                }
            };
        }

        const destinationConfigured = settings.destinationType === "folder"
            ? settings.folderPath.trim().length > 0
            : settings.smbUrl.trim().length > 0;
        if (settings.enabled && !destinationConfigured) {
            return {
                ok: false,
                detail: "message backup destination is not configured",
                classification: { state: "unhealthy", requirement }
            };
        }

        if (!settings.enabled) {
            if (this.#running || this.#testing) {
                return {
                    ok: false,
                    detail: "message backup is disabled but work is still active",
                    classification: { state: "degraded", requirement }
                };
            }
            if (this.#pendingOutcomes.size > 0) {
                return {
                    ok: false,
                    detail: "message backup is disabled with terminal persistence pending",
                    classification: { state: "degraded", requirement }
                };
            }
            return {
                ok: true,
                detail: "message backup is disabled",
                classification: { state: "healthy", requirement }
            };
        }

        if (this.#pendingOutcomes.size > 0) {
            return {
                ok: false,
                detail: "message backup terminal persistence is pending",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#startupMaintenanceFailed) {
            return {
                ok: false,
                detail: "message backup startup maintenance failed",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#scheduledTickFailureRevision !== null) {
            return {
                ok: false,
                detail: "message backup scheduled tick failed; automatic retry is active",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#lastCompletedRunFailed) {
            return {
                ok: false,
                detail: "last message backup failed",
                classification: { state: "degraded", requirement }
            };
        }
        if (this.#testing) {
            return {
                ok: false,
                detail: "message backup destination test is active",
                classification: { state: "degraded", requirement }
            };
        }
        return {
            ok: true,
            detail: this.#running ? "message backup is running" : "message backup is ready",
            classification: { state: "healthy", requirement }
        };
    }

    #trackWork<T>(work: Promise<T>): Promise<T> {
        this.#activeWork.add(work);
        void work.then(
            () => this.#activeWork.delete(work),
            () => this.#activeWork.delete(work)
        );
        return work;
    }

    async #drainActiveWork(): Promise<void> {
        // An accepted tick can start a separately tracked background run. Keep draining fresh
        // snapshots until both the parent work and every child it accepted have settled.
        while (this.#activeWork.size > 0) {
            await Promise.allSettled([...this.#activeWork]);
        }
    }

    /** Kick off a scheduled run when one is due. Returns true when a run was started. */
    tick(): Promise<boolean> {
        return this.#admitTick();
    }

    #admitTick(context?: ScheduledTickContext): Promise<boolean> {
        if (this.#stopping) return Promise.resolve(false);
        return this.#trackWork(this.#tick(context));
    }

    async #tick(context?: ScheduledTickContext): Promise<boolean> {
        let failed = false;
        try {
            // Retry any terminal write that failed during a previous run even when no
            // dashboard is open to poll status().
            await this.#flushPendingOutcomes();
            const settings = this.#deps.settings();
            if (!settings.enabled || this.#running || this.#testing) return false;
            const due = await this.#nextDueAt();
            if (due == null || due > this.#now()) return false;
            const result = await this.#runNow("scheduled");
            return result.started;
        } catch (error) {
            failed = true;
            // The timer intentionally discards tick()'s promise. Contain storage/config
            // failures here so one failed start cannot become an unhandled rejection.
            this.#logSafely(
                "error",
                () => `message-backup: scheduled tick failed; ${formatSafeErrorMetadata(error)}`
            );
            return false;
        } finally {
            if (context) this.#recordScheduledTickSettlement(context, failed);
        }
    }

    #recordScheduledTickSettlement(context: ScheduledTickContext, failed: boolean): void {
        if (
            this.#stopping ||
            this.#phase !== "ready" ||
            this.#timer?.owner !== context.owner
        ) {
            return;
        }
        if (failed) {
            this.#scheduledTickFailureRevision = Math.max(
                this.#scheduledTickFailureRevision ?? context.revision,
                context.revision
            );
            return;
        }
        if (
            this.#scheduledTickFailureRevision !== null &&
            context.revision > this.#scheduledTickFailureRevision
        ) {
            this.#scheduledTickFailureRevision = null;
        }
    }

    /** When the next scheduled run is due (ms), or null when backups are disabled. */
    nextDueAt(): Promise<number | null> {
        if (this.#stopping) return Promise.resolve(null);
        return this.#trackWork(this.#nextDueAt());
    }

    async #nextDueAt(): Promise<number | null> {
        const settings = this.#deps.settings();
        if (!settings.enabled) return null;
        const latest = await this.#deps.runStore.latest();
        if (!latest) return this.#now(); // never backed up → due now
        return latest.startedAt + intervalMs(settings.interval);
    }

    /**
     * Start a backup in the background. Returns immediately (a first backup can copy
     * many GB); progress and the outcome stream over the {@link STATUS_EVENT} socket
     * event and land in the run store.
     */
    runNow(trigger: BackupTrigger): Promise<RunStartResult> {
        if (this.#stopping) return Promise.resolve({ started: false, alreadyRunning: false });
        return this.#trackWork(this.#runNow(trigger));
    }

    async #runNow(trigger: BackupTrigger): Promise<RunStartResult> {
        if (this.#running) {
            return {
                started: false,
                alreadyRunning: true,
                busy: "backup",
                ...(this.#currentRunId ? { runId: this.#currentRunId } : {})
            };
        }
        if (this.#testing) return { started: false, alreadyRunning: false, busy: "connection-test" };

        // Reserve the shared destination lifecycle before the first await. This makes
        // concurrent HTTP calls deterministic even while the start row is being written.
        this.#running = true;
        let run: BackupRun;
        try {
            // Do not tell the caller the run was accepted until its running row exists.
            run = await this.#deps.runStore.create(trigger, this.#now());
        } catch (error) {
            this.#running = false;
            throw error;
        }

        this.#currentRunId = run.id;
        this.#emitStatus({
            state: "running",
            phase: "mounting",
            runId: run.id,
            trigger
        });
        const completion = this.#trackWork(
            this.#run(run)
                .catch(async error => {
                    // Defensive last boundary: the normal pipeline converts all expected failures
                    // below, but an unexpected programming/store error must still become terminal.
                    this.#logSafely(
                        "error",
                        () =>
                            `message-backup: outer pipeline failed; trigger=${trigger}; ${formatSafeErrorMetadata(error)}`
                    );
                    await this.#publishTerminal(
                        run,
                        { status: "failed", error: BACKUP_FAILURE_MESSAGE },
                        {
                            state: "failed",
                            runId: run.id,
                            trigger,
                            error: BACKUP_FAILURE_MESSAGE
                        }
                    );
                })
                .finally(() => {
                    this.#running = false;
                    this.#currentRunId = null;
                })
        );
        return { started: true, runId: run.id, completion };
    }

    status(): Promise<MessageBackupStatus> {
        if (this.#stopping) {
            return Promise.resolve({
                running: this.#running,
                testing: this.#testing,
                runId: this.#currentRunId,
                nextDueAt: null,
                runs: []
            });
        }
        return this.#trackWork(this.#status());
    }

    async #status(): Promise<MessageBackupStatus> {
        // A failed finish is retried here because the UI polls this endpoint. Until the
        // retry succeeds, merge the in-memory terminal result over the stale running row.
        await this.#flushPendingOutcomes();
        const persisted = await this.#deps.runStore.list(10);
        const byId = new Map(persisted.map(run => [run.id, run]));
        for (const pending of this.#pendingOutcomes.values()) {
            byId.set(pending.run.id, {
                ...pending.run,
                ...pending.outcome,
                finishedAt: pending.finishedAt
            });
        }
        const runs = [...byId.values()]
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, 10)
            .map(sanitizeBackupRun);
        return {
            running: this.#running,
            testing: this.#testing,
            runId: this.#currentRunId,
            nextDueAt: await this.#nextDueAt(),
            runs
        };
    }

    /** Mount + write-probe the destination without running a backup. Throws on failure. */
    testConnection(): Promise<{ ok: true; root: string }> {
        if (this.#stopping) {
            return Promise.reject(new MessageBackupBusyError("The backup service is stopping"));
        }
        return this.#trackWork(this.#testConnection());
    }

    async #testConnection(): Promise<{ ok: true; root: string }> {
        if (this.#running) throw new MessageBackupBusyError("A backup is already running");
        if (this.#testing) throw new MessageBackupBusyError("A connection test is already running");

        // Reserve the same lifecycle used by runNow before prepare() can yield. In
        // particular, a test-owned SMB mount cannot be reused and then unmounted by a run.
        this.#testing = true;
        let handle: Awaited<ReturnType<Mounter["prepare"]>> | null = null;
        try {
            const settings = this.#deps.settings();
            handle = await this.#mounter(settings).prepare();
            const backupRoot = path.join(handle.root, BACKUP_DIR_NAME);
            await probeBackupDestination(backupRoot);
            return { ok: true, root: handle.root };
        } finally {
            try {
                await handle?.cleanup();
            } finally {
                this.#testing = false;
            }
        }
    }

    #mounter(settings: MessageBackupSettings): Mounter {
        if (settings.destinationType === "folder" && settings.folderPath.trim().length === 0) {
            throw new MessageBackupDestinationNotConfiguredError("folder");
        }
        if (settings.destinationType === "smb" && settings.smbUrl.trim().length === 0) {
            throw new MessageBackupDestinationNotConfiguredError("smb");
        }
        if (this.#deps.makeMounter) return this.#deps.makeMounter(settings);
        if (settings.destinationType === "smb") {
            if (!this.#deps.runner) throw new Error("SMB destination requires an AppleScript runner");
            return new SmbMounter({
                url: settings.smbUrl,
                username: settings.smbUsername,
                password: settings.smbPassword,
                runner: this.#deps.runner
            });
        }
        return new FolderMounter(settings.folderPath);
    }

    async #run(run: BackupRun): Promise<void> {
        const { trigger } = run;
        let handle: Awaited<ReturnType<Mounter["prepare"]>> | null = null;
        let chatDb: InstanceType<typeof Database> | null = null;
        let outcome: BackupRunOutcome;
        let terminalEvent: MessageBackupTerminalStatusEvent;
        let step: BackupStep = "mount";
        try {
            const settings = this.#deps.settings();
            handle = await this.#mounter(settings).prepare();
            const backupRoot = path.join(handle.root, BACKUP_DIR_NAME);
            step = "backup-folder";
            await fsp.mkdir(backupRoot, { recursive: true });
            // Partial files that an earlier run left when it was cut short (crash, sleep, unmount)
            // are never renamed, so remove the ones older than one backup interval. Attachment
            // folders are swept by the copier as it writes into them.
            const stalePartials = { maxAgeMs: intervalMs(settings.interval), nowMs: this.#now() };
            let stalePartialsRemoved = 0;
            for (const folder of [backupRoot, path.join(backupRoot, "snapshots"), path.join(backupRoot, "conversations")]) {
                stalePartialsRemoved += await pruneStalePartials(folder, stalePartials.maxAgeMs, stalePartials.nowMs);
            }
            if (stalePartialsRemoved > 0) {
                this.#logSafely(
                    "info",
                    () => `message-backup: removed stale partial files; count=${stalePartialsRemoved}`
                );
            }
            step = "manifest-load";
            const manifest = await loadManifest(backupRoot);

            // 1. Full chat.db snapshot (dated, standalone).
            step = "snapshot";
            this.#emitStatus({
                state: "running",
                phase: "snapshot",
                runId: run.id,
                trigger
            });
            const snapshotter = new ChatDbSnapshotter(this.#deps.chatDbPath, this.#deps.tmpDir);
            // The service serializes runs. Preserve that order in the filename even if the wall
            // clock has millisecond ties or moves backward, so lexical retention remains correct.
            const observedSnapshotTimeMs = Math.trunc(this.#now());
            const snapshotTimeMs = Math.max(
                observedSnapshotTimeMs,
                this.#lastSnapshotNameTimeMs + 1
            );
            this.#lastSnapshotNameTimeMs = snapshotTimeMs;
            const snapshotName = messageBackupSnapshotName(snapshotTimeMs, run.id);
            const snapshot = await snapshotter.snapshot(path.join(backupRoot, "snapshots"), snapshotName);

            // Fresh dedicated read-only connection for the export/copy queries — never
            // the live read path's connection (a backup must not affect API reads).
            step = "open-messages-database";
            try {
                chatDb = new Database(this.#deps.chatDbPath, {
                    readonly: true,
                    fileMustExist: true
                });
            } catch (_error) {
                // Do not retain sensitive SQLite or filesystem details.
                throw new SourceAccessError(
                    "Cannot open the Messages database — verify that Full Disk Access is granted."
                );
            }

            // 2. Readable JSON per changed conversation.
            step = "conversations";
            this.#emitStatus({
                state: "running",
                phase: "conversations",
                runId: run.id,
                trigger
            });
            const exporter = new ConversationExporter(chatDb);
            const exportResult = await exporter.exportChanged(backupRoot, manifest, {
                nowMs: this.#now()
            });

            // 3. Incremental attachment copy (throttled live progress).
            step = "attachments";
            this.#emitStatus({
                state: "running",
                phase: "attachments",
                runId: run.id,
                trigger
            });
            const copier = new AttachmentCopier(chatDb, this.#deps.attachmentRoot);
            let lastProgressEmit = 0;
            const copyResult = await copier.copyNew(backupRoot, manifest, {
                stalePartials,
                flush: m => saveManifest(backupRoot, m),
                onProgress: p => {
                    const now = this.#now();
                    if (now - lastProgressEmit >= 2000) {
                        lastProgressEmit = now;
                        this.#emitStatus({
                            state: "running",
                            phase: "attachments",
                            runId: run.id,
                            trigger,
                            copied: p.copied,
                            total: p.total
                        });
                    }
                }
            });
            step = "manifest-save";
            await saveManifest(backupRoot, manifest);

            // 4. Retention: keep the newest N snapshots (names sort lexically by date).
            step = "retention";
            await this.#pruneSnapshots(path.join(backupRoot, "snapshots"), settings.retainSnapshots);

            step = "backup-info";
            const summary = {
                finishedAt: this.#now(),
                snapshotName,
                snapshotBytes: snapshot.bytes,
                chatsExported: exportResult.exported,
                chatsSkipped: exportResult.skipped,
                attachmentsCopied: copyResult.copied,
                attachmentsMissing: copyResult.missing,
                bytesCopied: copyResult.bytesCopied
            };
            await saveBackupInfo(backupRoot, summary);

            outcome = {
                status: "success",
                chatsExported: exportResult.exported,
                attachmentsCopied: copyResult.copied,
                bytesCopied: copyResult.bytesCopied,
                snapshotName
            };
            terminalEvent = { state: "success", runId: run.id, trigger, ...summary };
            this.#logSafely(
                "info",
                () =>
                    `message-backup: pipeline complete; trigger=${trigger}; chatsExported=${exportResult.exported}; ` +
                    `attachmentsCopied=${copyResult.copied}; bytesCopied=${copyResult.bytesCopied}`
            );
        } catch (e) {
            // The step and a reviewed reason or error code go to the log only. The run row and the
            // status event keep the one fixed failure message that the admin contract requires.
            this.#logSafely(
                "error",
                () =>
                    `message-backup: pipeline failed; trigger=${trigger}; step=${step}; ` +
                    (e instanceof SourceAccessError
                        ? "reason=messages-database-unreadable"
                        : e instanceof SnapshotIntegrityError
                          ? "reason=snapshot-integrity-check-failed"
                          : formatSafeErrorMetadata(e))
            );
            outcome = { status: "failed", error: BACKUP_FAILURE_MESSAGE };
            terminalEvent = {
                state: "failed",
                runId: run.id,
                trigger,
                error: BACKUP_FAILURE_MESSAGE
            };
        } finally {
            try {
                chatDb?.close();
            } catch (error) {
                this.#logSafely(
                    "error",
                    () => `message-backup: read connection close failed; ${formatSafeErrorMetadata(error)}`
                );
            } finally {
                // Unmount (only if we mounted) even when the run failed or close itself failed.
                await handle?.cleanup().catch(() => {});
            }
        }

        await this.#publishTerminal(run, outcome, terminalEvent);
    }

    /** Record a terminal result, but never let a store outage suppress the terminal event/status. */
    async #publishTerminal(
        run: BackupRun,
        outcome: BackupRunOutcome,
        event: MessageBackupTerminalStatusEvent
    ): Promise<void> {
        this.#lastCompletedRunFailed = outcome.status === "failed";
        const pending: PendingOutcome = { run, outcome, finishedAt: this.#now() };
        this.#pendingOutcomes.set(run.id, pending);
        await this.#persistPendingOutcome(pending, true);

        // Cleanup and the first persistence attempt are complete. Clear the activity before
        // emitting so an event-driven status refresh cannot observe a stale running=true.
        this.#running = false;
        this.#currentRunId = null;
        this.#emitStatus(event);
    }

    async #flushPendingOutcomes(): Promise<void> {
        for (const pending of [...this.#pendingOutcomes.values()]) {
            await this.#persistPendingOutcome(pending, false);
        }
    }

    async #persistPendingOutcome(pending: PendingOutcome, logFailure: boolean): Promise<void> {
        try {
            await this.#deps.runStore.finish(pending.run.id, pending.outcome, pending.finishedAt);
            if (this.#pendingOutcomes.get(pending.run.id) === pending) {
                this.#pendingOutcomes.delete(pending.run.id);
            }
        } catch (error) {
            if (logFailure) {
                this.#logSafely(
                    "error",
                    () => `message-backup: terminal persistence failed; ${formatSafeErrorMetadata(error)}`
                );
            } else {
                this.#logSafely(
                    "debug",
                    () => `message-backup: terminal persistence retry pending; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
    }

    async #pruneSnapshots(snapshotsDir: string, retain: number): Promise<void> {
        let directory: Awaited<ReturnType<typeof fsp.opendir>>;
        try {
            directory = await fsp.opendir(snapshotsDir, { bufferSize: 1 });
        } catch {
            return;
        }
        const candidates: string[] = [];
        let enumerationFailed = false;
        try {
            while (true) {
                const entry = await directory.read();
                if (!entry) break;
                if (/^chat-.*\.db$/.test(entry.name)) candidates.push(entry.name);
            }
        } catch {
            enumerationFailed = true;
        }
        try {
            await directory.close();
        } catch {
            enumerationFailed = true;
        }
        if (enumerationFailed) return;

        // Only regular files are snapshots. A folder or a link with a snapshot-like name is neither
        // counted nor removed (removing a folder without `recursive` used to fail the whole run with
        // EISDIR). lstat, not the directory entry's type, because some network filesystems report
        // no entry types at all.
        const snapshots: string[] = [];
        for (const name of candidates) {
            try {
                if ((await fsp.lstat(path.join(snapshotsDir, name))).isFile()) snapshots.push(name);
            } catch {
                // Gone since it was listed: nothing to keep or remove.
            }
        }

        snapshots.sort();
        const excessCount = Math.trunc(Math.max(0, snapshots.length - Math.max(1, retain)));
        for (let index = 0; index < excessCount; index += 1) {
            const name = snapshots[index];
            if (name === undefined) break;
            await fsp.rm(path.join(snapshotsDir, name), { force: true });
        }
    }

    #emitStatus(data: MessageBackupStatusEvent): void {
        const event = parseMessageBackupStatusEvent(data);
        if (event === null) {
            this.#logSafely("error", () => "message-backup: invalid status event suppressed");
            return;
        }
        try {
            this.#deps.emit(STATUS_EVENT, event);
        } catch (e) {
            this.#logSafely(
                "error",
                () => `message-backup: status emit failed; ${formatSafeErrorMetadata(e)}`
            );
        }
    }
}

/** 2026-07-23T14-30-00.123 — filesystem-safe and lexically sortable by millisecond. */
export function timestampName(nowMs: number): string {
    return new Date(nowMs)
        .toISOString()
        .replace(/:/g, "-")
        .replace(/Z$/, "");
}

/**
 * Include an opaque run suffix so two accepted runs in the same second cannot overwrite
 * one another. Hashing keeps internal run identifiers out of user-visible filenames.
 */
export function messageBackupSnapshotName(nowMs: number, runId: string): string {
    const runSuffix = createHash("sha256").update(runId, "utf8").digest("hex").slice(0, 16);
    return `chat-${timestampName(nowMs)}-${runSuffix}.db`;
}
