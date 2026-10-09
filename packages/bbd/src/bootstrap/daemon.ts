import {
    LifecycleShutdownIncompleteError,
    Supervisor,
    type HealthStatus,
    type Service
} from "../core/lifecycle";
import { isErr } from "../core/result";
import { createConsoleLogger, type Logger } from "../core/logger";
import { HeadlessHostPlatform, type HostPlatform } from "../host-platform/electron-adapter";
import type { ShellSettings } from "../host-platform/shellSettings";
import type { BackendRendererLogEntry } from "./composeBackendLogging";
import { formatStartupCause, startupFailureDetails } from "./startupFailure";
import type { DaemonPrivacyEraseShutdownResult, DaemonStartupPart } from "@bluebubbles/admin-contract";

export const DAEMON_STARTUP_ERROR_MESSAGE = "backend failed to start";

export type DaemonEntryParentMessage =
    | { type: "ready"; port: number; shellSettings: ShellSettings }
    | { type: "error"; message: typeof DAEMON_STARTUP_ERROR_MESSAGE; part: DaemonStartupPart }
    | { type: "new-log"; entry: BackendRendererLogEntry }
    | DaemonPrivacyEraseShutdownResult;

export interface DaemonEntryReporter {
    logger: Pick<Logger, "info" | "error">;
    postMessage?: (message: DaemonEntryParentMessage) => void;
}

/** Keep the real listener details on the parent IPC seam, never in retained diagnostics. */
export function reportDaemonEntryReady(
    reporter: DaemonEntryReporter,
    ready: { port: number; shellSettings: ShellSettings }
): void {
    reporter.logger.info("bbd backend ready; result=listening");
    reporter.postMessage?.({
        type: "ready",
        port: ready.port,
        shellSettings: ready.shellSettings
    });
}

/** Send only the reviewed renderer log fields across the daemon parent boundary. */
export function reportDaemonEntryLog(
    reporter: Pick<DaemonEntryReporter, "postMessage">,
    entry: BackendRendererLogEntry
): void {
    reporter.postMessage?.({
        type: "new-log",
        entry: { message: entry.message, type: entry.type }
    });
}

/**
 * Write which part of startup failed (plus reviewed metadata) to bbd.log, tell the parent the same
 * fixed part id, and retain exit status 1.
 */
export function reportDaemonEntryStartupFailure(
    error: unknown,
    reporter: DaemonEntryReporter,
    exit: (code: number) => void
): void {
    const { part, cause } = startupFailureDetails(error);
    reporter.logger.error(`bbd backend failed to start; result=exiting; part=${part}; ${formatStartupCause(cause)}`);
    reporter.postMessage?.({ type: "error", message: DAEMON_STARTUP_ERROR_MESSAGE, part });
    exit(1);
}

export interface DaemonOptions {
    /** The ordered services the daemon supervises (HTTP, socket, transport, listener, …). */
    services: readonly Service[];
    /** Defaults to the production headless implementation — i.e. no Electron. */
    hostPlatform?: HostPlatform;
    logger?: Logger;
    /** Quiesce accepted cross-service work before any supervised dependency stops. */
    beforeServicesStop?: () => Promise<void> | void;
}

/**
 * Lifecycle boundary for the headless daemon.
 *
 * It supervises explicitly supplied services with ordered start and rollback,
 * and wires graceful shutdown through the host platform. The production
 * headless host translates that hook to SIGTERM/SIGINT; tests can inject a
 * deterministic host without changing daemon behavior.
 */
export class Daemon {
    readonly #supervisor: Supervisor;
    readonly #host: HostPlatform;
    readonly #logger: Logger;
    #lifecycleTail = Promise.resolve();
    #startTask: Promise<void> | undefined;
    #removeQuitHandler: (() => void) | undefined;
    #running = false;
    #restartBlocked = false;

    constructor(options: DaemonOptions) {
        this.#logger = (options.logger ?? createConsoleLogger("bbd")).child({ component: "Daemon" });
        this.#host = options.hostPlatform ?? new HeadlessHostPlatform();
        this.#supervisor = new Supervisor(options.services, this.#logger, {
            beforeStop: options.beforeServicesStop
        });
    }

    #enqueueLifecycle(work: () => Promise<void>): Promise<void> {
        const task = this.#lifecycleTail.then(work, work);
        this.#lifecycleTail = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    /** Start every service once; concurrent callers share one serialized attempt. */
    start(): Promise<void> {
        if (this.#startTask) return this.#startTask;
        const task = this.#enqueueLifecycle(() => this.#startNow());
        this.#startTask = task;
        void task.then(
            () => {
                if (this.#startTask === task) this.#startTask = undefined;
            },
            () => {
                if (this.#startTask === task) this.#startTask = undefined;
            }
        );
        return task;
    }

    async #startNow(): Promise<void> {
        if (this.#running) return;
        if (this.#restartBlocked) throw new LifecycleShutdownIncompleteError();
        const result = await this.#supervisor.start();
        if (isErr(result)) {
            try {
                await this.#supervisor.stopStrict();
            } catch {
                this.#restartBlocked = true;
            }
            throw result.error;
        }
        try {
            this.#removeQuitHandler = this.#host.onBeforeQuit(() => this.stop());
            this.#logger.info("daemon started; result=ready");
            this.#running = true;
        } catch (error) {
            let incomplete = false;
            const removeQuitHandler = this.#removeQuitHandler;
            this.#removeQuitHandler = undefined;
            try {
                removeQuitHandler?.();
            } catch {
                incomplete = true;
            }
            try {
                await this.#supervisor.stopStrict();
            } catch {
                incomplete = true;
            }
            if (incomplete) this.#restartBlocked = true;
            throw error;
        }
    }

    #beginStop(): Promise<void> {
        // A start requested after this call gets its own task behind this queued stop instead of
        // accidentally sharing the pre-stop start attempt.
        this.#startTask = undefined;
        return this.#enqueueLifecycle(() => this.#stopNow());
    }

    async #stopNow(): Promise<void> {
        if (!this.#running) {
            if (this.#restartBlocked) throw new LifecycleShutdownIncompleteError();
            return;
        }
        this.#running = false;
        let incomplete = false;
        const removeQuitHandler = this.#removeQuitHandler;
        this.#removeQuitHandler = undefined;
        try {
            removeQuitHandler?.();
        } catch {
            incomplete = true;
        }
        try {
            this.#logger.info("daemon stopping; result=shutdown_requested");
        } catch {
            // Diagnostics are best-effort and never control resource teardown.
        }
        try {
            await this.#supervisor.stopStrict();
        } catch {
            incomplete = true;
        }
        if (incomplete) {
            this.#restartBlocked = true;
            throw new LifecycleShutdownIncompleteError();
        }
    }

    /** Ordinary process shutdown remains best-effort after every service has been attempted. */
    async stop(): Promise<void> {
        await this.#beginStop().catch(() => undefined);
    }

    /** Privacy erase uses this stronger boundary and receives no success on partial teardown. */
    stopStrict(): Promise<void> {
        return this.#beginStop();
    }

    async health(): Promise<Record<string, HealthStatus>> {
        return this.#supervisor.health();
    }
}
