import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import { assertOwnerOnlyDirectory, ensureOwnerOnlyDirectory, type OwnerOnlyDirectory } from "../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../core/safeError";

const execFileAsync = promisify(execFile);
const TMUTIL_PATH = "/usr/bin/tmutil";
const TMUTIL_TIMEOUT_MS = 5_000;
const TMUTIL_STATUS_TIMEOUT_MS = 2_000;

export type BackupExclusionRunner = (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeout: number }
) => Promise<void>;
export type BackupExclusionStatusChecker = (directory: string) => Promise<boolean>;

export type BackupExcluder = (directories: readonly string[], logger: Logger) => Promise<void>;

export interface BackupExclusionDeps {
    platform?: () => NodeJS.Platform;
    run?: BackupExclusionRunner;
    isExcluded?: BackupExclusionStatusChecker;
}

const runTmutil: BackupExclusionRunner = async (command, args, options) => {
    await execFileAsync(command, args, options);
};

const isExcludedByTmutil: BackupExclusionStatusChecker = async directory => {
    const { stdout } = await execFileAsync(TMUTIL_PATH, ["isexcluded", directory], {
        env: minimalChildProcessEnv(process.env, { LANG: "C", LC_ALL: "C" }),
        timeout: TMUTIL_STATUS_TIMEOUT_MS
    });
    return typeof stdout === "string" && stdout.startsWith("[Excluded]");
};

function ownDataProperty(value: unknown, key: string): unknown {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
    try {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch {
        return undefined;
    }
}

function formatBackupExclusionError(error: unknown): string {
    // Node reports an execFile timeout as code=null, killed=true, signal=SIGTERM. Preserve the
    // path-free logging boundary while making that common failure distinguishable from an unknown.
    if (
        ownDataProperty(error, "killed") === true &&
        ownDataProperty(error, "signal") === "SIGTERM" &&
        (ownDataProperty(error, "code") === null || ownDataProperty(error, "code") === undefined)
    ) {
        return "code=ETIMEDOUT";
    }
    return formatSafeErrorMetadata(error);
}

function containsPath(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return (
        relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
}

function withoutNestedDirectories(directories: readonly OwnerOnlyDirectory[]): OwnerOnlyDirectory[] {
    const result: OwnerOnlyDirectory[] = [];
    for (const candidate of directories) {
        if (result.some(parent => containsPath(parent.path, candidate.path))) continue;
        for (let index = result.length - 1; index >= 0; index -= 1) {
            if (containsPath(candidate.path, result[index]!.path)) result.splice(index, 1);
        }
        result.push(candidate);
    }
    return result;
}

/**
 * Best-effort: exclude sensitive runtime directories from Time Machine and local snapshots via
 * `tmutil addexclusion` (audit F18). Owner-only modes stop other local users, but do not protect
 * plaintext secrets after those files have been copied onto backup media.
 *
 * macOS-only. Deliberately omit `-p`: tmutil's default is a location-independent ("sticky")
 * exclusion that can be applied to a current user's own directories, while fixed-path `-p`
 * exclusions require root and Full Disk Access. Checking and reapplying when needed on every boot
 * covers a directory that was deleted and recreated with a new inode. Every path and command
 * failure is isolated and logged without the private path; backup configuration must never block
 * boot.
 */
export async function excludeFromBackups(
    directories: readonly string[],
    logger: Logger,
    deps: BackupExclusionDeps = {}
): Promise<void> {
    if ((deps.platform ?? os.platform)() !== "darwin") return;

    const prepared: OwnerOnlyDirectory[] = [];
    for (const directory of directories) {
        try {
            prepared.push(ensureOwnerOnlyDirectory(directory));
        } catch (error) {
            logger.warn(`sensitive runtime backup exclusion failed; non-fatal; ${formatBackupExclusionError(error)}`);
        }
    }

    const run = deps.run ?? runTmutil;
    const isExcluded = deps.isExcluded ?? isExcludedByTmutil;
    // tmutil delegates to a shared macOS service. Serialize independent roots so concurrent XPC
    // requests cannot contend until one crosses the otherwise adequate per-root timeout.
    for (const directory of withoutNestedDirectories(prepared)) {
        try {
            // Recheck the descriptor-captured identity immediately around the path-only tmutil
            // boundary. tmutil cannot accept an already-open directory descriptor.
            assertOwnerOnlyDirectory(directory);
            let alreadyExcluded = false;
            try {
                alreadyExcluded = await isExcluded(directory.path);
            } catch {
                // A status-query failure is not authoritative. Fall through to the existing
                // bounded add operation instead of silently leaving an included directory alone.
            }
            if (!alreadyExcluded) {
                await run(TMUTIL_PATH, ["addexclusion", directory.path], {
                    env: minimalChildProcessEnv(),
                    timeout: TMUTIL_TIMEOUT_MS
                });
            }
            assertOwnerOnlyDirectory(directory);
            logger.debug("excluded sensitive runtime directory from Time Machine backups");
        } catch (error) {
            logger.warn(`sensitive runtime backup exclusion failed; non-fatal; ${formatBackupExclusionError(error)}`);
        }
    }
}
