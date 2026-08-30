import { lstatSync, unlinkSync, type Stats } from "node:fs";
import path from "node:path";

/**
 * Delete journals and the cursor before the primary database, which acts as the reset's
 * commit point. If an unlink fails, the main configuration is therefore retained whenever
 * possible instead of reporting a half-completed reset as success.
 */
export const CONFIGURATION_RESET_FILES = [
    "config.db-wal",
    "config.db-shm",
    "cursor.json",
    "config.db"
] as const;

export const CONFIGURATION_RESET_BACKEND_TIMEOUT_MS = 5_000;

type ConfigurationResetStage = "stop" | "delete" | "restart";

const FAILURE_MESSAGES: Record<ConfigurationResetStage, string> = {
    stop: "Configuration reset could not safely stop the server. The configuration was not deleted.",
    delete: "Configuration reset could not delete the saved configuration. Restart Gator and try again.",
    restart: "Configuration reset finished, but Gator could not restart. Quit and reopen Gator."
};

/** A deliberately path-free error safe to return across the renderer bridge. */
export class ConfigurationResetError extends Error {
    readonly code = "CONFIGURATION_RESET_FAILED" as const;
    readonly stage: ConfigurationResetStage;

    constructor(stage: ConfigurationResetStage) {
        super(FAILURE_MESSAGES[stage]);
        this.name = "ConfigurationResetError";
        this.stage = stage;
    }
}

interface ConfigurationResetStats {
    readonly dev: Stats["dev"];
    readonly ino: Stats["ino"];
    readonly nlink: Stats["nlink"];
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
}

export interface ConfigurationResetFileSystem {
    lstatSync(target: string): ConfigurationResetStats;
    unlinkSync(target: string): void;
}

const nodeFileSystem: ConfigurationResetFileSystem = { lstatSync, unlinkSync };

export interface ConfigurationResetBackend {
    readonly pid: number | undefined;
    kill(): boolean;
    once(event: "exit", listener: (code: number) => void): unknown;
    removeListener(event: "exit", listener: (code: number) => void): unknown;
}

function hasCode(error: unknown, code: string): boolean {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function deleteFailure(): ConfigurationResetError {
    return new ConfigurationResetError("delete");
}

function readRootIdentity(userDataPath: string, fileSystem: ConfigurationResetFileSystem): ConfigurationResetStats {
    let root: ConfigurationResetStats;
    try {
        root = fileSystem.lstatSync(userDataPath);
    } catch {
        throw deleteFailure();
    }
    if (root.isSymbolicLink() || !root.isDirectory()) throw deleteFailure();
    return root;
}

function assertSameRoot(
    userDataPath: string,
    expected: Pick<ConfigurationResetStats, "dev" | "ino">,
    fileSystem: ConfigurationResetFileSystem
): void {
    const current = readRootIdentity(userDataPath, fileSystem);
    if (current.dev !== expected.dev || current.ino !== expected.ino) throw deleteFailure();
}

/**
 * Remove exactly the configuration database, its journals, and the message cursor.
 *
 * Final-component symlinks and non-regular files are rejected, and the directory identity is
 * rechecked immediately before every unlink. Node does not expose an `unlinkat` API bound to an
 * already-open directory descriptor, so a malicious same-user process could still swap the parent
 * directory in the small interval between that check and unlink. This narrows that race honestly;
 * it does not claim to provide the stronger primitive required by a future full privacy erase.
 */
export function deleteConfigurationState(
    userDataPath: string,
    fileSystem: ConfigurationResetFileSystem = nodeFileSystem
): void {
    const root = readRootIdentity(userDataPath, fileSystem);
    const targets: string[] = [];

    // Validate every present target before deleting any of them. Missing exact files are the only
    // ignored filesystem condition; permission, I/O, and malformed-target failures stop the reset.
    for (const name of CONFIGURATION_RESET_FILES) {
        assertSameRoot(userDataPath, root, fileSystem);
        const target = path.join(userDataPath, name);
        let stats: ConfigurationResetStats;
        try {
            stats = fileSystem.lstatSync(target);
        } catch (error) {
            if (hasCode(error, "ENOENT")) continue;
            throw deleteFailure();
        }
        if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) throw deleteFailure();
        targets.push(target);
    }
    // This is load-bearing when every target is absent: a removed or swapped root must not turn
    // four ENOENT results into an apparently successful reset.
    assertSameRoot(userDataPath, root, fileSystem);

    for (const target of targets) {
        assertSameRoot(userDataPath, root, fileSystem);
        try {
            fileSystem.unlinkSync(target);
        } catch (error) {
            // A file can disappear between lstat and unlink; that is already the desired state.
            if (hasCode(error, "ENOENT")) continue;
            throw deleteFailure();
        }
    }
}

/** Ask the Electron utility child to stop and wait for its real exit before touching SQLite. */
export function waitForBackendExitForConfigurationReset(
    backend: ConfigurationResetBackend,
    timeoutMs = CONFIGURATION_RESET_BACKEND_TIMEOUT_MS
): Promise<void> {
    try {
        if (backend.pid === undefined) return Promise.resolve();
    } catch {
        return Promise.reject(new ConfigurationResetError("stop"));
    }

    const delay = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : CONFIGURATION_RESET_BACKEND_TIMEOUT_MS;

    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = (): void => {
            if (timer) clearTimeout(timer);
            try {
                backend.removeListener("exit", onExit);
            } catch {
                // Listener cleanup cannot make a completed stop unsafe.
            }
        };
        const finish = (error?: ConfigurationResetError): void => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error);
            else resolve();
        };
        const onExit = (): void => finish();

        try {
            backend.once("exit", onExit);
            if (!backend.kill()) {
                finish(new ConfigurationResetError("stop"));
                return;
            }
        } catch {
            finish(new ConfigurationResetError("stop"));
            return;
        }

        // `kill()` may synchronously trigger a test double's exit event.
        if (!settled) timer = setTimeout(() => finish(new ConfigurationResetError("stop")), delay);
    });
}

export interface PerformConfigurationResetOptions {
    backend: ConfigurationResetBackend | null;
    userDataPath: string;
    relaunch(): void;
    timeoutMs?: number;
    fileSystem?: ConfigurationResetFileSystem;
}

/** Execute the reset in the only safe order: child exit, exact deletion, then relaunch. */
export async function performConfigurationReset(options: PerformConfigurationResetOptions): Promise<void> {
    if (options.backend) {
        await waitForBackendExitForConfigurationReset(options.backend, options.timeoutMs);
    }
    deleteConfigurationState(options.userDataPath, options.fileSystem);
    try {
        options.relaunch();
    } catch {
        throw new ConfigurationResetError("restart");
    }
}
