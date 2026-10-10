import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type {
    KeepAwakeRuntimeState,
    KeepAwakeRuntimeStatus
} from "@bluebubbles/admin-contract";
import { minimalChildProcessEnv, type ChildProcessEnvSource } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { HealthStatus, Service } from "../core/lifecycle";

/**
 * The `caffeinate` flags. We keep the SYSTEM (and disk) awake so the headless server keeps
 * running, but deliberately DO NOT pass `-d` — letting the display sleep saves power and panel
 * wear on a server nobody is looking at. `-s` prevents system sleep while on AC (correct for an
 * always-plugged-in server); `-i` covers idle system sleep on battery too; `-m` keeps the disk
 * spun up. Holding the assertion = the `caffeinate` process staying alive.
 */
const CAFFEINATE_ARGS = ["-i", "-m", "-s"] as const;

/** Default path to the system `caffeinate` binary (macOS). */
const CAFFEINATE_BIN = "/usr/bin/caffeinate";

/** Backoff before relaunching a `caffeinate` that died unexpectedly (while still enabled). */
const DEFAULT_RESTART_MS = 2000;
/** `caffeinate` normally exits immediately; allow a short graceful window before escalation. */
const DEFAULT_STOP_GRACE_MS = 2_000;
/** Final bounded wait after forced termination. */
const DEFAULT_STOP_KILL_TIMEOUT_MS = 1_000;
const MAX_PROCESS_DEADLINE_MS = 60_000;
const STOP_FAILED_MESSAGE = "caffeinate did not exit after forced termination";

export interface CaffeinateSettings {
    /** True when the user enabled "Keep macOS Awake" (config `autoCaffeinate`). */
    enabled: boolean;
}

export type CaffeinateRuntimeState = KeepAwakeRuntimeState;

/** A non-sensitive snapshot of saved intent and the supervised process lifecycle. */
export type CaffeinateRuntimeStatus = Readonly<KeepAwakeRuntimeStatus>;

/** Minimal child surface so tests can inject a fake spawn (mirrors {@link RcsSidecarService}). */
export interface CaffeinateChild {
    on(ev: "spawn", cb: () => void): void;
    on(ev: "exit" | "close" | "error", cb: (arg: unknown) => void): void;
    kill(signal?: "SIGTERM" | "SIGKILL"): boolean | void;
}
export interface CaffeinateSpawnOptions {
    env: NodeJS.ProcessEnv;
}
export type SpawnLike = (cmd: string, args: readonly string[], options: CaffeinateSpawnOptions) => CaffeinateChild;

type CaffeinateListenerRegistration =
    | [event: "spawn", callback: () => void]
    | [event: "exit" | "close" | "error", callback: (arg: unknown) => void];

class NodeCaffeinateChild implements CaffeinateChild {
    constructor(private readonly child: ChildProcess) {}

    on(event: "spawn", callback: () => void): void;
    on(event: "exit" | "close" | "error", callback: (arg: unknown) => void): void;
    on(...[event, callback]: CaffeinateListenerRegistration): void {
        if (event === "spawn") this.child.on("spawn", callback);
        else if (event === "exit") this.child.on("exit", callback);
        else if (event === "close") this.child.on("close", callback);
        else this.child.on("error", callback);
    }

    kill(signal?: "SIGTERM" | "SIGKILL"): boolean {
        return this.child.kill(signal);
    }
}

function spawnNodeCaffeinate(
    cmd: string,
    args: readonly string[],
    options: CaffeinateSpawnOptions
): CaffeinateChild {
    const child = nodeSpawn(cmd, [...args], { ...options, stdio: "ignore" });
    return new NodeCaffeinateChild(child);
}

export interface CaffeinateServiceDeps {
    /** Live setting accessor (re-read on every apply, like ZrokTunnel/RcsSidecarService). */
    settings: () => CaffeinateSettings;
    logger: Logger;
    /** Injectable for tests; defaults to `child_process.spawn` of {@link CAFFEINATE_BIN}. */
    spawn?: SpawnLike;
    /** Injectable environment source for containment tests; defaults to `process.env`. */
    environment?: ChildProcessEnvSource;
    /** Path to the caffeinate binary; injectable for tests. */
    caffeinatePath?: string;
    /** Restart backoff (ms) after an unexpected death; injectable for tests. */
    restartDelayMs?: number;
    /** Graceful SIGTERM wait; injectable for deterministic tests. */
    stopGraceMs?: number;
    /** Final bounded wait after SIGKILL; injectable for deterministic tests. */
    stopKillTimeoutMs?: number;
}

interface CaffeinateRun {
    readonly generation: number;
    readonly child: CaffeinateChild;
    readonly terminal: Promise<void>;
    resolveTerminal(): void;
    settled: boolean;
    spawnObserved: boolean;
    intentionalStop: boolean;
    stopFailed: boolean;
    errorMetadata: string | null;
}

class CaffeinateStopError extends Error {
    constructor() {
        super(STOP_FAILED_MESSAGE);
        this.name = "CaffeinateStopError";
    }
}

function finiteProcessDeadline(value: number | undefined, fallback: number): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 0) return fallback;
    return Math.min(value, MAX_PROCESS_DEADLINE_MS);
}

/**
 * Implements the "Keep macOS Awake" toggle (config `autoCaffeinate`). When enabled it runs the
 * system `caffeinate` binary — which holds a power assertion that prevents the Mac from sleeping
 * for as long as the process lives — and supervises it (relaunch on an UNEXPECTED death). When
 * disabled (or on stop) it kills `caffeinate`, releasing the assertion.
 *
 * The toggle is LIVE: `refresh()` (wired to the `config-changed` bus in backend.ts) starts/stops
 * `caffeinate` the moment the switch flips — no daemon restart needed. Modeled on the
 * supervised-child pattern of {@link RcsSidecarService}/`ZrokTunnel`: injectable spawn for tests,
 * a relaunch that NEVER fires after an intentional stop or a disable.
 */
export class CaffeinateService implements Service {
    readonly name = "caffeinate";

    readonly #deps: CaffeinateServiceDeps;
    readonly #spawn: SpawnLike;
    readonly #bin: string;
    readonly #restartMs: number;
    #run: CaffeinateRun | null = null;
    #generation = 0;
    /** Shared admission fence for every stop/refresh/start waiting on the owned run. */
    #stopPromise: Promise<void> | null = null;
    /** Shared lease for user-requested recovery only; ordinary config refreshes remain independent. */
    #reconcilePromise: Promise<CaffeinateRuntimeStatus> | null = null;
    // True between start() and stop(): refresh()/relaunch only act while the service is live, so a
    // config toggle before boot or after shutdown is a no-op.
    #live = false;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(deps: CaffeinateServiceDeps) {
        this.#deps = deps;
        this.#bin = deps.caffeinatePath ?? CAFFEINATE_BIN;
        this.#restartMs = deps.restartDelayMs ?? DEFAULT_RESTART_MS;
        this.#spawn = deps.spawn ?? spawnNodeCaffeinate;
    }

    async start(): Promise<void> {
        this.#live = true;
        await this.#apply();
    }

    stop(): Promise<void> {
        this.#live = false;
        this.#clearTimer();
        return this.#stopOwnedRun();
    }

    /** Re-evaluate the setting and start/stop `caffeinate` — call when `autoCaffeinate` toggles. */
    async refresh(): Promise<void> {
        if (!this.#live) {
            // A refresh accepted concurrently with final shutdown observes the same finite stop
            // result, but can never make the service live or launch a replacement behind stop().
            const stopping = this.#stopPromise;
            if (stopping) await stopping;
            return;
        }
        await this.#apply();
    }

    /**
     * Re-apply the saved preference without rewriting it. Concurrent callers share one attempt.
     * Expected finite stop failures become a truthful snapshot instead of leaking process details.
     */
    reconcile(): Promise<CaffeinateRuntimeStatus> {
        if (this.#reconcilePromise) return this.#reconcilePromise;
        // Defer physical work until after the lease is installed. This also makes re-entrant and
        // same-stack callers observe exactly the same Promise before a fake child can settle.
        const operation = Promise.resolve()
            .then(() => this.#reconcileOnce())
            .catch(error => {
                if (error instanceof CaffeinateStopError) return this.status();
                throw error;
            });
        this.#reconcilePromise = operation;
        void operation.then(
            () => {
                if (this.#reconcilePromise === operation) this.#reconcilePromise = null;
            },
            () => {
                if (this.#reconcilePromise === operation) this.#reconcilePromise = null;
            }
        );
        return operation;
    }

    /**
     * True only after the currently owned child emitted `spawn` and before any error, stop, or
     * terminal event. This confirms process startup, not macOS power-assertion effectiveness.
     */
    isRunning(): boolean {
        const run = this.#run;
        return Boolean(
            run && run.spawnObserved && !run.errorMetadata && !run.intentionalStop && !run.settled
        );
    }

    /** Side-effect-free saved-intent and supervised-process snapshot. */
    status(): CaffeinateRuntimeStatus {
        const configuredEnabled = this.#deps.settings().enabled;
        const run = this.#run;
        let state: CaffeinateRuntimeState;
        if (run?.intentionalStop) {
            state = run.stopFailed ? "termination_unconfirmed" : "stopping";
        } else if (run?.errorMetadata) {
            state = "termination_unconfirmed";
        } else if (run) {
            state = run.spawnObserved ? "running" : "starting";
        } else if (!this.#live) {
            state = "service_stopped";
        } else if (!configuredEnabled) {
            state = "disabled";
        } else if (this.#restartTimer) {
            state = "restart_pending";
        } else {
            state = "failed";
        }
        return { configuredEnabled, state };
    }

    async #reconcileOnce(): Promise<CaffeinateRuntimeStatus> {
        // An errored child may still exist. Stop that exact owner before refresh is allowed to
        // launch a replacement; a finite stop failure retains the ownership fence.
        const run = this.#run;
        if (this.#live && this.#deps.settings().enabled && run?.errorMetadata && !run.intentionalStop) {
            await this.#stopOwnedRun();
        }
        await this.refresh();
        return this.status();
    }

    /** Start caffeinate when enabled + not already running; stop it when disabled. */
    async #apply(): Promise<void> {
        const enabled = this.#deps.settings().enabled;
        if (!enabled) {
            this.#clearTimer();
            if (this.#run && !this.#run.intentionalStop) {
                this.#deps.logger.info("keep-awake disabled — releasing caffeinate assertion");
            }
            if (this.#run || this.#stopPromise) await this.#stopOwnedRun();
            return;
        }

        // An off→on toggle may arrive while the old process is still terminating. Wait for that
        // exact owner, then re-read both lifecycle and config intent before launching B.
        const stopping = this.#stopPromise;
        if (stopping) await stopping;
        if (!this.#live || !this.#deps.settings().enabled || this.#run) return;
        // An explicit refresh is an immediate retry. Retire any older crash timer first so its
        // callback cannot shorten the full backoff of a later failure from this new run.
        this.#clearTimer();
        this.#launch();
    }

    #launch(): void {
        this.#deps.logger.info("keep-awake enabled — starting the reviewed caffeinate assertion");
        let child: CaffeinateChild;
        try {
            // -w ties caffeinate to this daemon: it exits and drops its no-sleep assertions as soon
            // as the daemon process exits, even after a crash or SIGKILL.
            child = this.#spawn(this.#bin, [...CAFFEINATE_ARGS, "-w", String(process.pid)], {
                env: minimalChildProcessEnv(this.#deps.environment)
            });
        } catch (e) {
            // A synchronous spawn failure (rare — ENOENT surfaces as an async 'error' event
            // instead). Log and give up until the next toggle/restart; do NOT hot-loop.
            this.#deps.logger.warn(`caffeinate spawn failed; ${formatSafeErrorMetadata(e)}`);
            return;
        }
        const run = this.#createRun(child);
        this.#run = run;
        // An `error` event alone is not OS-process termination evidence. Node follows a failed
        // spawn with `close`; failed kill/abort operations can leave a process alive. Only the
        // first `exit`/`close` releases ownership, and the duplicate terminal event is harmless.
        child.on("spawn", () => this.#handleRunSpawn(run));
        child.on("error", error => this.#handleRunError(run, error));
        child.on("exit", code => this.#settleRun(run, formatSafeErrorMetadata({ exitCode: code })));
        child.on("close", code => this.#settleRun(run, formatSafeErrorMetadata({ exitCode: code })));
    }

    #createRun(child: CaffeinateChild): CaffeinateRun {
        let resolveTerminal!: () => void;
        const terminal = new Promise<void>(resolve => {
            resolveTerminal = resolve;
        });
        return {
            generation: ++this.#generation,
            child,
            terminal,
            resolveTerminal,
            settled: false,
            spawnObserved: false,
            intentionalStop: false,
            stopFailed: false,
            errorMetadata: null
        };
    }

    #ownsRun(run: CaffeinateRun): boolean {
        return this.#run === run && this.#generation === run.generation;
    }

    #handleRunSpawn(run: CaffeinateRun): void {
        if (run.settled || !this.#ownsRun(run) || run.intentionalStop || run.errorMetadata) return;
        run.spawnObserved = true;
    }

    #handleRunError(run: CaffeinateRun, error: unknown): void {
        if (run.settled || !this.#ownsRun(run)) return;
        run.errorMetadata = formatSafeErrorMetadata(error);
        this.#deps.logger.warn(`caffeinate process failed; ${run.errorMetadata}`);
    }

    #settleRun(run: CaffeinateRun, terminalMetadata: string): void {
        if (run.settled) return;
        run.settled = true;
        run.resolveTerminal();
        if (!this.#ownsRun(run)) return;

        this.#run = null;
        if (run.intentionalStop) {
            // A rejected stop stays sticky only while the process may still exist. A real late
            // terminal event releases the fence so an explicit later action can recover.
            this.#stopPromise = null;
            return;
        }
        if (!this.#live || !this.#deps.settings().enabled) return;
        if (run.errorMetadata) {
            // Preserve the existing missing-binary policy: error+close releases ownership but does
            // not hot-loop on a permanently unavailable executable. A later toggle/start retries.
            return;
        }
        this.#deps.logger.warn(`caffeinate exited unexpectedly; ${terminalMetadata}; restart pending`);
        this.#scheduleRestart();
    }

    #scheduleRestart(): void {
        if (this.#restartTimer) return;
        this.#restartTimer = setTimeout(() => {
            this.#restartTimer = null;
            if (this.#live && this.#deps.settings().enabled && !this.#run && !this.#stopPromise) this.#launch();
        }, this.#restartMs);
        this.#restartTimer.unref?.();
    }

    #clearTimer(): void {
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
    }

    #stopOwnedRun(): Promise<void> {
        if (this.#stopPromise) return this.#stopPromise;
        const run = this.#run;
        if (!run) return Promise.resolve();
        run.intentionalStop = true;
        const stopping = this.#stopRun(run);
        this.#stopPromise = stopping;
        // Retain a rejection while this exact run remains owned. Clear on success, or when a
        // terminal event raced the deadline and already released it. Observe both branches so the
        // internal cleanup never creates an unhandled rejecting promise.
        void stopping.then(
            () => {
                if (this.#stopPromise === stopping && !this.#ownsRun(run)) this.#stopPromise = null;
            },
            () => {
                if (this.#stopPromise === stopping && !this.#ownsRun(run)) this.#stopPromise = null;
            }
        );
        return stopping;
    }

    async #stopRun(run: CaffeinateRun): Promise<void> {
        const termSent = this.#signal(run.child, "SIGTERM");
        let exited = termSent
            ? await this.#waitForTerminal(
                  run,
                  finiteProcessDeadline(this.#deps.stopGraceMs, DEFAULT_STOP_GRACE_MS)
              )
            : run.settled;
        if (!exited) {
            this.#deps.logger.warn("caffeinate stop escalating; signal=SIGKILL result=grace_expired");
            this.#signal(run.child, "SIGKILL");
            exited = await this.#waitForTerminal(
                run,
                finiteProcessDeadline(this.#deps.stopKillTimeoutMs, DEFAULT_STOP_KILL_TIMEOUT_MS)
            );
        }
        if (exited) return;
        run.stopFailed = true;
        this.#deps.logger.error("caffeinate stop deadline expired; result=ownership_retained");
        throw new CaffeinateStopError();
    }

    #signal(child: CaffeinateChild, signal: "SIGTERM" | "SIGKILL"): boolean {
        try {
            return child.kill(signal) !== false;
        } catch (error) {
            this.#deps.logger.warn(
                `caffeinate stop signal failed; signal=${signal} result=contained; ${formatSafeErrorMetadata(error)}`
            );
            return false;
        }
    }

    async #waitForTerminal(run: CaffeinateRun, timeoutMs: number): Promise<boolean> {
        if (run.settled) return true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exited = await Promise.race([
            run.terminal.then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        return exited;
    }

    health(): HealthStatus {
        const status = this.status();
        const requirement = status.configuredEnabled ? "required" : "optional";
        if (status.state === "disabled") {
            if (status.configuredEnabled) {
                return {
                    ok: false,
                    detail: "keep-awake on but caffeinate process is not running",
                    classification: { state: "unhealthy", requirement }
                };
            }
            return {
                ok: true,
                detail: "keep-awake disabled",
                classification: { state: "healthy", requirement }
            };
        }
        if (status.state === "running" && status.configuredEnabled) {
            return {
                ok: true,
                detail: "keep-awake on (caffeinate process running)",
                classification: { state: "healthy", requirement }
            };
        }
        if (status.state === "running") {
            return {
                ok: false,
                detail: "keep-awake disabled but caffeinate process is still running",
                classification: { state: "degraded", requirement }
            };
        }
        const detail: Record<Exclude<CaffeinateRuntimeState, "disabled" | "running">, string> = {
            service_stopped: "keep-awake service stopped",
            starting: "keep-awake process startup is unconfirmed",
            restart_pending: "keep-awake process restart pending",
            stopping: "keep-awake process stop is pending",
            termination_unconfirmed: "keep-awake process termination is unconfirmed",
            failed: "keep-awake on but caffeinate process is not running"
        };
        const state =
            status.state === "starting" || status.state === "restart_pending" || status.state === "stopping"
                ? "degraded"
                : "unhealthy";
        return {
            ok: false,
            detail: detail[status.state],
            classification: { state, requirement }
        };
    }
}
