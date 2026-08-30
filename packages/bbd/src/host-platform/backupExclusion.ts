import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../core/safeError";

const execFileAsync = promisify(execFile);
const TMUTIL_PATH = "/usr/bin/tmutil";
const TMUTIL_TIMEOUT_MS = 5_000;

export type BackupExclusionRunner = (
    command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeout: number }
) => Promise<void>;

export type BackupExcluder = (directories: readonly string[], logger: Logger) => Promise<void>;

export interface BackupExclusionDeps {
    platform?: () => NodeJS.Platform;
    run?: BackupExclusionRunner;
}

const runTmutil: BackupExclusionRunner = async (command, args, options) => {
    await execFileAsync(command, args, options);
};

function containsPath(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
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
 * exclusions require root and Full Disk Access. Reapplying on every boot covers a directory that
 * was deleted and recreated with a new inode. Every path and command failure is isolated and
 * logged without the private path; backup configuration must never block boot.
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
            logger.warn(
                `sensitive runtime backup exclusion failed; non-fatal; ${formatSafeErrorMetadata(error)}`
            );
        }
    }

    const run = deps.run ?? runTmutil;
    await Promise.all(
        withoutNestedDirectories(prepared).map(async directory => {
            try {
                // Recheck the descriptor-captured identity immediately around the path-only tmutil
                // boundary. tmutil cannot accept an already-open directory descriptor.
                assertOwnerOnlyDirectory(directory);
                await run(TMUTIL_PATH, ["addexclusion", directory.path], {
                    env: minimalChildProcessEnv(),
                    timeout: TMUTIL_TIMEOUT_MS
                });
                assertOwnerOnlyDirectory(directory);
                logger.debug("excluded sensitive runtime directory from Time Machine backups");
            } catch (error) {
                logger.warn(
                    `sensitive runtime backup exclusion failed; non-fatal; ${formatSafeErrorMetadata(error)}`
                );
            }
        })
    );
}
