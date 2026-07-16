import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Logger } from "../core/logger";

const execFileAsync = promisify(execFile);

/** Injected shell seam so the launcher is unit-testable without touching the real GUI. */
export type FindMyRunner = (cmd: string, args: string[]) => Promise<void>;

const realRunner: FindMyRunner = async (cmd, args) => {
    await execFileAsync(cmd, args);
};

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Launches Find My.app and hides it.
 *
 * On macOS 14.4+ Apple only rewrites the `fmipcore` caches (device/item coordinates) while
 * Find My.app is running — there is no Private-API "refresh devices" action. So the ONLY lever the
 * server has to force fresh coordinates is to briefly run the app. This backs both the
 * `open_findmy_on_startup` boot behavior and the on-demand `refresh-findmy-*` operations.
 *
 * Best-effort: a failure to launch/hide is logged, never thrown to the caller (the reader still
 * returns whatever coordinates Apple last wrote).
 */
export class FindMyLauncher {
    readonly #run: FindMyRunner;
    readonly #logger: Logger;
    /** How long to wait after launching before the caller re-reads the (hopefully refreshed) cache. */
    readonly #settleMs: number;

    constructor(logger: Logger, opts: { run?: FindMyRunner; settleMs?: number } = {}) {
        this.#run = opts.run ?? realRunner;
        this.#logger = logger.child({ component: "FindMyLauncher" });
        this.#settleMs = opts.settleMs ?? 2500;
    }

    /** Launch Find My (activating a coordinate refresh) then hide its window. */
    async launchAndHide(): Promise<void> {
        try {
            await this.#run("/usr/bin/open", ["-a", "FindMy"]);
        } catch (e) {
            this.#logger.warn("could not launch Find My.app (open -a FindMy failed)", e);
            return;
        }
        // Hide the window so the server box stays uncluttered (best-effort — needs Automation).
        await this.#run("/usr/bin/osascript", [
            "-e",
            'tell application "System Events" to set visible of (every process whose name is "FindMy") to false'
        ]).catch(() => undefined);
    }

    /** Launch to trigger a refresh, then wait a bounded settle window so fresh coords can land. */
    async refresh(): Promise<void> {
        await this.launchAndHide();
        await delay(this.#settleMs);
    }
}
