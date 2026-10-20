import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Every throwaway E2E folder is named gator-e2e-… and sits directly in the system temp folder. */
const E2E_TEMP_DIR_PREFIX = "gator-e2e-";

/**
 * Delete one throwaway E2E folder. It refuses (throws) for any path that is not a real folder
 * directly inside `tempRoot` whose name starts with gator-e2e-, so a mistake can never delete
 * anything else. A folder that is already gone is fine.
 */
export function removeE2eTempDir(target: string, tempRoot: string = os.tmpdir()): void {
    const resolved = path.resolve(target);
    const name = path.basename(resolved);
    if (
        path.dirname(resolved) !== path.resolve(tempRoot) ||
        !name.startsWith(E2E_TEMP_DIR_PREFIX) ||
        name.length === E2E_TEMP_DIR_PREFIX.length
    ) {
        throw new Error(
            `refusing to delete ${resolved}: not a ${E2E_TEMP_DIR_PREFIX}* folder directly inside ${tempRoot}`
        );
    }
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(resolved);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!stats.isDirectory()) throw new Error(`refusing to delete ${resolved}: not a real folder`);
    fs.rmSync(resolved, { recursive: true, force: true });
}

/**
 * Delete `dir` when this process exits. Normally bbd's own SIGTERM handler stops every service and
 * then calls process.exit. If tsx sends the signal a second time, tsx ends the process early instead.
 * Exit hooks still run then, and nothing is still writing: bbd uses no worker threads and writes its
 * logs and databases synchronously. Node also runs exit hooks when an uncaught error ends the
 * process. Nothing runs after a SIGKILL, so only a SIGKILL leaves the folder behind.
 */
export function removeE2eTempDirOnExit(dir: string): void {
    process.once("exit", () => {
        try {
            removeE2eTempDir(dir);
        } catch (error) {
            console.error(`e2e: could not delete ${dir}: ${error instanceof Error ? error.message : String(error)}`);
        }
    });
}
