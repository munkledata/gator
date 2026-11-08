import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { constants, promises as fsp } from "node:fs";
import type { AutoStartRuntimeStatus as SharedAutoStartRuntimeStatus } from "@bluebubbles/admin-contract";
import { generateLaunchAgentPlist } from "./launchd";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

/** The values the "Auto Start Method" dropdown persists (config `autoStartMethod`). */
export type AutoStartMethod = "unset" | "login-item";

/** Non-sensitive latest-attempt truth; it does not claim launchd accepted or ran the agent. */
export type AutoStartRuntimeStatus = Readonly<SharedAutoStartRuntimeStatus>;

/** The LaunchAgent label and plist name. It matches the app bundle id (electron-builder `appId`). */
export const AUTO_START_LABEL = "com.gator.server";

/** Tiny filesystem surface so tests can inject a fake instead of touching ~/Library/LaunchAgents. */
export interface AutoStartFs {
    mkdir(dir: string): Promise<void>;
    writeFile(file: string, content: string): Promise<void>;
    /** Remove the login item, returning false only when it was already missing. */
    remove(file: string): Promise<boolean>;
}

const nodeFs: AutoStartFs = {
    mkdir: dir => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
    // Write a new hidden stage file, flush it to disk, then rename it over the plist, so launchd
    // never sees a half-written file. The rename replaces a file or symlink in its place (it never
    // writes through the link) and fails on a folder.
    async writeFile(file, content) {
        const stage = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.partial`);
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
        const handle = await fsp.open(stage, flags, 0o644);
        try {
            try {
                await handle.writeFile(content);
                await handle.sync();
            } finally {
                await handle.close();
            }
            await fsp.rename(stage, file);
        } catch (error) {
            await fsp.rm(stage, { force: true }).catch(() => undefined);
            throw error;
        }
    },
    // Delete the plist, but refuse a symlink, folder or other special entry in its place.
    async remove(file) {
        try {
            if (!(await fsp.lstat(file)).isFile()) throw new Error("Auto-start file is not a regular file.");
            await fsp.unlink(file);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }
};

export interface AutoStartServiceDeps {
    /**
     * The program launchd runs at login: the Gator.app executable, which the Electron shell passes
     * as `BBD_APP_EXE`. A headless or dev run has none, which disables the feature.
     */
    programPath: string | undefined;
    logger: Logger;
    /** Defaults to ~/Library/LaunchAgents; injectable for tests, like the label and `fs`. */
    agentDir?: string;
    label?: string;
    fs?: AutoStartFs;
}

/**
 * Implements the "Auto Start Method" setting with a per-user LaunchAgent plist in
 * ~/Library/LaunchAgents, which macOS loads at the NEXT login: "login-item" writes it, anything
 * else removes it. File only, no `launchctl`: booting the agent out live would kill this running
 * app, and bootstrapping it would start a second copy that the single-instance lock quits. The
 * plist sets KeepAlive false, so it starts the app at login but quitting the app really quits it.
 */
export class AutoStartService {
    readonly #programPath: string | undefined;
    readonly #logger: Logger;
    readonly #agentDir: string;
    readonly #label: string;
    readonly #fs: AutoStartFs;
    /** Serialize boot and live config reconciliation so an older filesystem write cannot land last. */
    #applyTail: Promise<void> = Promise.resolve();
    #statusGeneration = 0;
    #runtimeStatus: AutoStartRuntimeStatus = { configuredMethod: null, state: "not_reconciled" };

    constructor(deps: AutoStartServiceDeps) {
        this.#programPath = deps.programPath;
        this.#logger = deps.logger.child({ component: "AutoStartService" });
        this.#agentDir = deps.agentDir ?? path.join(os.homedir(), "Library", "LaunchAgents");
        this.#label = deps.label ?? AUTO_START_LABEL;
        this.#fs = deps.fs ?? nodeFs;
    }

    plistPath(): string {
        return path.join(this.#agentDir, `${this.#label}.plist`);
    }

    /** Return a detached snapshot so a caller cannot mutate the service's status authority. */
    status(): AutoStartRuntimeStatus {
        return { ...this.#runtimeStatus };
    }

    /** Reconcile the on-disk LaunchAgent to `method`; filesystem failures are contained and logged. */
    apply(method: AutoStartMethod | string | undefined): Promise<void> {
        const configuredMethod: AutoStartMethod = method === "login-item" ? "login-item" : "unset";
        // The newest call owns the status at once, even while older calls are still queued.
        const generation = ++this.#statusGeneration;
        this.#runtimeStatus = { configuredMethod, state: "reconciling" };
        const operation = this.#applyTail.then(() => this.#applyOnce(configuredMethod, generation));
        // Keep the queue usable even if one operation rejects: its caller still sees the rejection,
        // and later saved settings still run.
        this.#applyTail = operation.catch(() => undefined);
        return operation;
    }

    async #applyOnce(method: AutoStartMethod, generation: number): Promise<void> {
        let log: { level: "info" | "warn"; message: string } | undefined;
        try {
            if (method === "unset") {
                // remove() itself decides missing vs removed; a separate exists check would race.
                const removed = await this.#fs.remove(this.plistPath());
                this.#publishStatus(generation, { configuredMethod: "unset", state: "disabled_next_login" });
                if (removed) {
                    log = { level: "info", message: "auto-start: apply complete; method=disable; result=removed-next-login" };
                }
            } else if (!this.#programPath) {
                this.#publishStatus(generation, { configuredMethod: "login-item", state: "program_unavailable" });
                log = { level: "warn", message: "auto-start: apply skipped; method=login-item; result=program-unavailable" };
            } else {
                const xml = generateLaunchAgentPlist({
                    label: this.#label,
                    programPath: this.#programPath,
                    keepAlive: false,
                    runAtLoad: true
                });
                await this.#fs.mkdir(this.#agentDir);
                await this.#fs.writeFile(this.plistPath(), xml);
                this.#publishStatus(generation, { configuredMethod: "login-item", state: "enabled_next_login" });
                log = { level: "info", message: "auto-start: apply complete; method=login-item; result=enabled-next-login" };
            }
        } catch (err) {
            this.#publishStatus(generation, { configuredMethod: method, state: "failed" });
            log = {
                level: "warn",
                message:
                    `auto-start: apply failed; method=${method === "login-item" ? "login-item" : "disable"}; ` +
                    `outcome=not-confirmed; ${formatSafeErrorMetadata(err)}`
            };
        }
        // Log only after the status is settled, so a failing logger is never reported as a failed
        // reconciliation; its error reaches the caller instead.
        if (log?.level === "info") this.#logger.info(log.message);
        if (log?.level === "warn") this.#logger.warn(log.message);
    }

    #publishStatus(generation: number, status: AutoStartRuntimeStatus): void {
        if (generation === this.#statusGeneration) this.#runtimeStatus = status;
    }
}
