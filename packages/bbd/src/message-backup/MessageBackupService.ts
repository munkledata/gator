import Database from "better-sqlite3";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../core/logger";
import type { AppleScriptRunner } from "../messaging/appleScriptFallback";
import { intervalMs, type BackupInterval, type BackupRun, type BackupRunStore, type BackupTrigger } from "./BackupRun";
import { AttachmentCopier } from "./AttachmentCopier";
import { ChatDbSnapshotter } from "./ChatDbSnapshotter";
import { ConversationExporter } from "./ConversationExporter";
import { FolderMounter, SmbMounter, type Mounter } from "./SmbMounter";
import { loadManifest, saveManifest } from "./manifest";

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
    runId?: string;
    /** Resolves when the background run finishes (never rejects). NOT serialized on the wire. */
    completion?: Promise<void>;
}

export const BACKUP_DIR_NAME = "GatorMessageBackup";
export const STATUS_EVENT = "message-backup-status";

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
    #timer: NodeJS.Timeout | undefined;
    #running = false;
    #currentRunId: string | null = null;

    constructor(deps: MessageBackupDeps) {
        this.#deps = deps;
        this.#logger = deps.logger.child({ component: "MessageBackup" });
        this.#now = deps.now ?? (() => Date.now());
        this.#tickIntervalMs = deps.tickIntervalMs ?? 60_000;
    }

    async start(): Promise<void> {
        try {
            const recovered = await this.#deps.runStore.markInterrupted(this.#now());
            if (recovered > 0) this.#logger.info(`marked ${recovered} crash-orphaned backup run(s) as interrupted`);
        } catch (e) {
            this.#logger.error("failed to recover orphaned backup runs on startup", e);
        }
        this.#timer = setInterval(() => void this.tick(), this.#tickIntervalMs);
        this.#timer.unref?.();
    }

    stop(): void {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = undefined;
    }

    /** Kick off a scheduled run when one is due. Returns true when a run was started. */
    async tick(): Promise<boolean> {
        const settings = this.#deps.settings();
        if (!settings.enabled || this.#running) return false;
        const due = await this.nextDueAt();
        if (due == null || due > this.#now()) return false;
        const result = this.runNow("scheduled");
        return result.started;
    }

    /** When the next scheduled run is due (ms), or null when backups are disabled. */
    async nextDueAt(): Promise<number | null> {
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
    runNow(trigger: BackupTrigger): RunStartResult {
        if (this.#running) {
            return { started: false, alreadyRunning: true, ...(this.#currentRunId ? { runId: this.#currentRunId } : {}) };
        }
        this.#running = true;
        const completion = this.#run(trigger)
            .catch(e => this.#logger.error("backup run crashed outside the pipeline guard", e))
            .finally(() => {
                this.#running = false;
                this.#currentRunId = null;
            });
        return { started: true, completion };
    }

    async status(): Promise<{ running: boolean; runId: string | null; nextDueAt: number | null; runs: BackupRun[] }> {
        return {
            running: this.#running,
            runId: this.#currentRunId,
            nextDueAt: await this.nextDueAt(),
            runs: await this.#deps.runStore.list(10)
        };
    }

    /** Mount + write-probe the destination without running a backup. Throws on failure. */
    async testConnection(): Promise<{ ok: true; root: string }> {
        const settings = this.#deps.settings();
        const handle = await this.#mounter(settings).prepare();
        try {
            const backupRoot = path.join(handle.root, BACKUP_DIR_NAME);
            await fsp.mkdir(backupRoot, { recursive: true });
            const probe = path.join(backupRoot, ".gator-write-test");
            await fsp.writeFile(probe, String(this.#now()), "utf8");
            await fsp.rm(probe, { force: true });
            return { ok: true, root: handle.root };
        } finally {
            await handle.cleanup();
        }
    }

    #mounter(settings: MessageBackupSettings): Mounter {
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

    async #run(trigger: BackupTrigger): Promise<void> {
        const settings = this.#deps.settings();
        const run = await this.#deps.runStore.create(trigger, this.#now());
        this.#currentRunId = run.id;
        this.#emitStatus({ state: "running", phase: "mounting", runId: run.id, trigger });

        let handle: Awaited<ReturnType<Mounter["prepare"]>> | null = null;
        let chatDb: InstanceType<typeof Database> | null = null;
        try {
            handle = await this.#mounter(settings).prepare();
            const backupRoot = path.join(handle.root, BACKUP_DIR_NAME);
            await fsp.mkdir(backupRoot, { recursive: true });
            const manifest = await loadManifest(backupRoot);

            // 1. Full chat.db snapshot (dated, standalone).
            this.#emitStatus({ state: "running", phase: "snapshot", runId: run.id, trigger });
            const snapshotter = new ChatDbSnapshotter(this.#deps.chatDbPath, this.#deps.tmpDir);
            const snapshotName = `chat-${timestampName(this.#now())}.db`;
            const snapshot = await snapshotter.snapshot(path.join(backupRoot, "snapshots"), snapshotName);

            // Fresh dedicated read-only connection for the export/copy queries — never
            // the live read path's connection (a backup must not affect API reads).
            try {
                chatDb = new Database(this.#deps.chatDbPath, { readonly: true, fileMustExist: true });
            } catch (e) {
                throw new Error(
                    `Cannot open the Messages database — is Full Disk Access granted? (${(e as Error).message})`
                );
            }

            // 2. Readable JSON per changed conversation.
            this.#emitStatus({ state: "running", phase: "conversations", runId: run.id, trigger });
            const exporter = new ConversationExporter(chatDb);
            const exportResult = await exporter.exportChanged(backupRoot, manifest, { nowMs: this.#now() });

            // 3. Incremental attachment copy (throttled live progress).
            this.#emitStatus({ state: "running", phase: "attachments", runId: run.id, trigger });
            const copier = new AttachmentCopier(chatDb, this.#deps.attachmentRoot);
            let lastProgressEmit = 0;
            const copyResult = await copier.copyNew(backupRoot, manifest, {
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
            await saveManifest(backupRoot, manifest);

            // 4. Retention: keep the newest N snapshots (names sort lexically by date).
            await this.#pruneSnapshots(path.join(backupRoot, "snapshots"), settings.retainSnapshots);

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
            await fsp.writeFile(path.join(backupRoot, "backup-info.json"), JSON.stringify(summary, null, 2), "utf8");

            await this.#deps.runStore.finish(
                run.id,
                {
                    status: "success",
                    chatsExported: exportResult.exported,
                    attachmentsCopied: copyResult.copied,
                    bytesCopied: copyResult.bytesCopied,
                    snapshotName
                },
                this.#now()
            );
            this.#emitStatus({ state: "success", runId: run.id, trigger, ...summary });
            this.#logger.info(
                `backup ${run.id} (${trigger}) done: ${exportResult.exported} chat(s) exported, ` +
                    `${copyResult.copied} attachment(s) copied (${copyResult.bytesCopied} bytes), snapshot ${snapshotName}`
            );
        } catch (e) {
            const error = e instanceof Error ? e.message : String(e);
            this.#logger.error(`backup ${run.id} (${trigger}) failed: ${error}`);
            await this.#deps.runStore.finish(run.id, { status: "failed", error }, this.#now());
            this.#emitStatus({ state: "failed", runId: run.id, trigger, error });
        } finally {
            chatDb?.close();
            // Unmount (only if we mounted) even when the run failed.
            await handle?.cleanup().catch(() => {});
        }
    }

    async #pruneSnapshots(snapshotsDir: string, retain: number): Promise<void> {
        let names: string[];
        try {
            names = await fsp.readdir(snapshotsDir);
        } catch {
            return;
        }
        const snapshots = names.filter(n => /^chat-.*\.db$/.test(n)).sort();
        const excess = snapshots.slice(0, Math.max(0, snapshots.length - Math.max(1, retain)));
        for (const name of excess) {
            await fsp.rm(path.join(snapshotsDir, name), { force: true });
        }
    }

    #emitStatus(data: Record<string, unknown>): void {
        try {
            this.#deps.emit(STATUS_EVENT, data);
        } catch (e) {
            this.#logger.error("failed to emit backup status", e);
        }
    }
}

/** 2026-07-23T14-30-00 — filesystem-safe and lexically sortable by date. */
export function timestampName(nowMs: number): string {
    return new Date(nowMs).toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "");
}
