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
 * then calls process.exit, so this hook runs; Node also runs it when an uncaught error ends the process.
 * The folder is left behind when the process is killed instead: by a SIGKILL (Playwright's after 15 s,
 * or tsx's when the process is too busy to answer tsx's signal check within about 60 ms), or by a
 * second SIGTERM after bbd's one-time handler has run (tsx hides its own SIGTERM listener, so Node
 * then stops catching the signal). A delete that the guard refuses or that fails also leaves it, and
 * the error is printed below.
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
