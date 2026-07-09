import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { generateLaunchAgentPlist } from "./launchd";
import type { Logger } from "../core/logger";

/** The values the "Auto Start Method" dropdown persists (config `autoStartMethod`). */
export type AutoStartMethod = "unset" | "login-item";

/**
 * The LaunchAgent label / plist filename stem. Matches the app bundle id (electron-builder
 * `appId: "com.gator.server"`) so it's stable and recognizable in ~/Library/LaunchAgents.
 */
export const AUTO_START_LABEL = "com.gator.server";

/** Tiny filesystem surface so tests can inject a fake instead of touching ~/Library/LaunchAgents. */
export interface AutoStartFs {
    mkdir(dir: string): Promise<void>;
    writeFile(file: string, content: string): Promise<void>;
    remove(file: string): Promise<void>;
    exists(file: string): Promise<boolean>;
}

const nodeFs: AutoStartFs = {
    mkdir: dir => fsp.mkdir(dir, { recursive: true }).then(() => undefined),
    writeFile: (file, content) => fsp.writeFile(file, content, { mode: 0o644 }),
    remove: file => fsp.rm(file, { force: true }),
    exists: file => fsp.access(file).then(() => true, () => false)
};

export interface AutoStartServiceDeps {
    /**
     * Absolute path to the program launchd should run at login — the Gator.app executable, which
     * the Electron shell passes to the daemon as `BBD_APP_EXE` (`app.getPath("exe")`). A headless
     * or dev run has none, which simply disables the feature (there's nothing to launch).
     */
    programPath: string | undefined;
    logger: Logger;
    /** Defaults to ~/Library/LaunchAgents; injectable for tests. */
    agentDir?: string;
    /** The plist label / filename stem; injectable for tests. */
    label?: string;
    /** Optional log file paths for the launched process (aids debugging a silent startup). */
    stdoutPath?: string;
    stderrPath?: string;
    /** Injectable filesystem for tests. */
    fs?: AutoStartFs;
}

/**
 * Implements the "Auto Start Method" setting by placing (or removing) a per-user launchd
 * LaunchAgent plist in ~/Library/LaunchAgents. macOS auto-loads that folder at login, so the
 * setting takes effect at the NEXT login.
 *
 * Why file-only (no live `launchctl bootstrap`/`bootout`): the agent supervises the very app this
 * daemon runs inside. Booting it out live would kill the running app; a `bootstrap` with
 * `RunAtLoad` while an instance is already running would start a second copy that the app's
 * single-instance lock immediately quits. Writing/removing the plist file is safe, sufficient,
 * and future-proof for the headless model.
 *
 * The plist deliberately does NOT set KeepAlive: it starts the app at login but does not relaunch
 * it when the user quits — so quitting the app actually quits it.
 *
 *  - "login-item":  write the plist  -> starts at login (no crash-restart).
 *  - "unset"/other: remove the plist -> does not auto-start.
 */
export class AutoStartService {
    readonly #programPath: string | undefined;
    readonly #logger: Logger;
    readonly #agentDir: string;
    readonly #label: string;
    readonly #stdoutPath: string | undefined;
    readonly #stderrPath: string | undefined;
    readonly #fs: AutoStartFs;

    constructor(deps: AutoStartServiceDeps) {
        this.#programPath = deps.programPath;
        this.#logger = deps.logger.child({ component: "AutoStartService" });
        this.#agentDir = deps.agentDir ?? path.join(os.homedir(), "Library", "LaunchAgents");
        this.#label = deps.label ?? AUTO_START_LABEL;
        this.#stdoutPath = deps.stdoutPath;
        this.#stderrPath = deps.stderrPath;
        this.#fs = deps.fs ?? nodeFs;
    }

    plistPath(): string {
        return path.join(this.#agentDir, `${this.#label}.plist`);
    }

    /** Reconcile the on-disk LaunchAgent to `method`. Idempotent and best-effort (never throws). */
    async apply(method: AutoStartMethod | string | undefined): Promise<void> {
        try {
            if (method !== "login-item") {
                await this.#disable();
                return;
            }
            if (!this.#programPath) {
                this.#logger.warn(
                    `cannot enable auto-start (${method}): no program path — BBD_APP_EXE is unset (headless/dev run)`
                );
                return;
            }
            const xml = generateLaunchAgentPlist({
                label: this.#label,
                programPath: this.#programPath,
                // No KeepAlive: start at login, but don't relaunch when the user quits.
                keepAlive: false,
                runAtLoad: true,
                ...(this.#stdoutPath ? { stdoutPath: this.#stdoutPath } : {}),
                ...(this.#stderrPath ? { stderrPath: this.#stderrPath } : {})
            });
            await this.#fs.mkdir(this.#agentDir);
            await this.#fs.writeFile(this.plistPath(), xml);
            this.#logger.info(`auto-start enabled (${method}); effective at next login -> ${this.plistPath()}`);
        } catch (err) {
            this.#logger.warn(`auto-start apply failed (${String(method)}): ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    async #disable(): Promise<void> {
        const p = this.plistPath();
        // Only act when something is installed, so a fresh/off server stays quiet on every boot.
        if (!(await this.#fs.exists(p))) return;
        await this.#fs.remove(p);
        this.#logger.info(`auto-start disabled; removed ${p} (an already-running instance is unaffected until next login)`);
    }
}
