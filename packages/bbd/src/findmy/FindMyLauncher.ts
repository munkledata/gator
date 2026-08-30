import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

const execFileAsync = promisify(execFile);

export interface FindMyRunnerOptions {
    signal?: AbortSignal;
}

/** Injected shell seam so the launcher is unit-testable without touching the real GUI. */
export type FindMyRunner = (cmd: string, args: string[], options?: FindMyRunnerOptions) => Promise<void>;

const realRunner: FindMyRunner = async (cmd, args, options) => {
    await execFileAsync(cmd, args, {
        env: minimalChildProcessEnv(),
        ...(options?.signal ? { signal: options.signal } : {})
    });
};

const delay = (ms: number, signal?: AbortSignal): Promise<boolean> =>
    new Promise(resolve => {
        if (signal?.aborted) {
            resolve(false);
            return;
        }
        const settle = (completed: boolean): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(completed);
        };
        const onAbort = (): void => settle(false);
        const timer = setTimeout(() => settle(true), ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
const DEFAULT_STARTUP_STOP_TIMEOUT_MS = 1_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
const STARTUP_STOP_TIMEOUT_LOG = "Find My startup task; phase=stop; outcome=timed-out-detached";
const REFRESH_TIMEOUT_LOG = "Find My manual refresh; outcome=timed-out-unconfirmed";

interface StartupLaunchOwner {
    readonly generation: number;
    readonly controller: AbortController;
    work: Promise<void>;
}

interface OwnedLaunchOptions {
    signal?: AbortSignal;
    isCurrent?: () => boolean;
}

/**
 * Launches Find My.app and hides it.
 *
 * On macOS 14.4+ Apple only rewrites the `fmipcore` caches (device/item coordinates) while
 * Find My.app is running — there is no Private-API "refresh devices" action. So the ONLY lever the
 * server has to force fresh coordinates is to briefly run the app. This backs both the
 * `open_findmy_on_startup` boot behavior and the on-demand `refresh-findmy-*` operations.
 *
 * The public/startup launch remains best-effort and nonthrowing. Manual refresh separately uses
 * the private boolean result so an `open` failure cannot be mislabeled as fresh coordinates.
 */
export class FindMyLauncher {
    readonly #run: FindMyRunner;
    readonly #logger: Logger;
    /** How long to wait after launching before the caller re-reads the (hopefully refreshed) cache. */
    readonly #settleMs: number;
    /** Maximum shutdown wait for only the optional startup launch/hide task. */
    readonly #startupStopTimeoutMs: number;
    /** Overall request-owned launch, hide, and cache-settle budget. */
    readonly #refreshTimeoutMs: number;
    #startupGeneration = 0;
    #startupOwner: StartupLaunchOwner | null = null;
    #startupStop: Promise<void> | null = null;

    constructor(
        logger: Logger,
        opts: {
            run?: FindMyRunner;
            settleMs?: number;
            startupStopTimeoutMs?: number;
            refreshTimeoutMs?: number;
        } = {}
    ) {
        this.#run = opts.run ?? realRunner;
        this.#logger = logger.child({ component: "FindMyLauncher" });
        this.#settleMs = opts.settleMs ?? 2500;
        this.#startupStopTimeoutMs =
            typeof opts.startupStopTimeoutMs === "number" &&
            Number.isFinite(opts.startupStopTimeoutMs) &&
            opts.startupStopTimeoutMs > 0
                ? opts.startupStopTimeoutMs
                : DEFAULT_STARTUP_STOP_TIMEOUT_MS;
        this.#refreshTimeoutMs =
            typeof opts.refreshTimeoutMs === "number" &&
            Number.isFinite(opts.refreshTimeoutMs) &&
            opts.refreshTimeoutMs > 0
                ? opts.refreshTimeoutMs
                : DEFAULT_REFRESH_TIMEOUT_MS;
    }

    /** Launch Find My (activating a coordinate refresh) then hide its window. */
    async launchAndHide(): Promise<void> {
        await this.#launchAndHide();
    }

    /**
     * Admit the optional boot-time launch without making daemon startup wait for GUI automation.
     * Manual refresh calls remain request-owned and are deliberately not tracked here.
     */
    startStartupLaunch(): void {
        if (this.#startupOwner !== null || this.#startupStop !== null) return;

        const owner: StartupLaunchOwner = {
            generation: this.#startupGeneration + 1,
            controller: new AbortController(),
            work: Promise.resolve()
        };
        this.#startupGeneration = owner.generation;
        this.#startupOwner = owner;
        owner.work = this.#launchAndHide({
            signal: owner.controller.signal,
            isCurrent: () => this.#isCurrentStartupOwner(owner)
        })
            .then(
                () => undefined,
                () => undefined
            )
            .finally(() => {
                if (this.#isCurrentStartupOwner(owner)) this.#startupOwner = null;
            });
    }

    /** Cancel and finitely drain only the admitted boot-time launch. Concurrent stops share one barrier. */
    stopStartupLaunch(): Promise<void> {
        if (this.#startupStop !== null) return this.#startupStop;

        const operation = this.#stopStartupLaunchOnce().finally(() => {
            if (this.#startupStop === operation) this.#startupStop = null;
        });
        this.#startupStop = operation;
        return operation;
    }

    /** Return true only when `/usr/bin/open` was accepted for the exact current attempt. */
    async #launchAndHide(options: OwnedLaunchOptions = {}): Promise<boolean> {
        const isCurrent = options.isCurrent ?? (() => true);
        try {
            await this.#run("/usr/bin/open", ["-a", "FindMy"], { signal: options.signal });
        } catch (e) {
            if (!isCurrent()) return false;
            try {
                this.#logger.warn(`Find My launch failed; ${formatSafeErrorMetadata(e)}`);
            } catch {
                // Startup/public launch is explicitly best-effort, including diagnostics.
            }
            return false;
        }
        if (!isCurrent()) return false;

        // Hide the window so the server box stays uncluttered (best-effort — needs Automation).
        try {
            await this.#run(
                "/usr/bin/osascript",
                [
                    "-e",
                    'tell application "System Events" to set visible of (every process whose name is "FindMy") to false'
                ],
                { signal: options.signal }
            );
        } catch {
            // Hiding is best-effort. In startup mode, abort is expected during shutdown.
        }
        if (!isCurrent()) return false;
        return true;
    }

    /** Launch to trigger a refresh, then wait a bounded settle window so fresh coords can land. */
    refresh(): Promise<boolean> {
        const controller = new AbortController();
        let current = true;
        const isCurrent = (): boolean => current && !controller.signal.aborted;
        const work = (async (): Promise<boolean> => {
            const launched = await this.#launchAndHide({ signal: controller.signal, isCurrent });
            if (!launched || !isCurrent()) return false;
            const settled = await delay(this.#settleMs, controller.signal);
            return settled && isCurrent();
        })();

        return new Promise(resolve => {
            let finished = false;
            const timer = setTimeout(() => {
                if (finished) return;
                // Revoke logical ownership before aborting: an abort-aware runner may reject now.
                finished = true;
                current = false;
                clearTimeout(timer);
                try {
                    controller.abort();
                } catch {
                    // Logical ownership is already revoked even if an injected abort listener fails.
                }
                try {
                    this.#logger.warn(REFRESH_TIMEOUT_LOG);
                } catch {
                    // Diagnostics cannot extend or reject the bounded public refresh request.
                }
                resolve(false);
            }, this.#refreshTimeoutMs);
            const settle = (result: boolean): void => {
                if (finished) return;
                finished = true;
                current = false;
                clearTimeout(timer);
                resolve(result);
            };
            void work.then(settle, () => settle(false));
        });
    }

    #isCurrentStartupOwner(owner: StartupLaunchOwner): boolean {
        return (
            this.#startupOwner === owner &&
            this.#startupGeneration === owner.generation &&
            !owner.controller.signal.aborted
        );
    }

    async #stopStartupLaunchOnce(): Promise<void> {
        const owner = this.#startupOwner;

        // Invalidate before abort(): an AbortSignal listener may reject synchronously, and that
        // rejection must not log or continue hiding as though it still belonged to this service.
        this.#startupGeneration += 1;
        this.#startupOwner = null;
        if (owner === null) return;
        owner.controller.abort();

        if (!(await settlesWithin(owner.work, this.#startupStopTimeoutMs))) {
            this.#logger.warn(STARTUP_STOP_TIMEOUT_LOG);
            throw new Error("Find My startup shutdown did not complete");
        }
    }
}

function settlesWithin(work: Promise<void>, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        const settled = (): void => {
            clearTimeout(timer);
            resolve(true);
        };
        void work.then(settled, settled);
    });
}
