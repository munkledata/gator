import fs from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { Logger } from "../core/logger";
import type { HealthStatus } from "../core/lifecycle";
import { minimalChildProcessEnv, type ChildProcessEnvSource } from "../core/childProcessEnv";
import { formatSafeErrorMetadata } from "../core/safeError";

export interface ZrokSettings {
    /** True when the user has selected zrok as the tunnel provider. */
    enabled: boolean;
    /**
     * Legacy saved account token. It is never passed to a child and is not required when the
     * local zrok profile was enrolled outside Gator.
     */
    token: string;
    /**
     * True when legacy configuration requests a reserved share. Reserved mode is temporarily
     * unsupported because an existing reservation can target the primary listener; callers must
     * fail closed instead of starting any child process.
     */
    reservedShareRequested?: boolean;
    /** Dedicated API-only listener target, or null when that listener is unavailable. */
    backendTarget: string | null;
}

/** Minimal child-process surface, so tests can inject a fake spawn. */
interface ChildDataStream {
    on(ev: "data", cb: (chunk: unknown) => void): void;
    off(ev: "data", cb: (chunk: unknown) => void): void;
}

export interface ChildHandle {
    stdout: ChildDataStream | null;
    stderr: ChildDataStream | null;
    on(ev: "exit" | "close" | "error", cb: (arg: unknown) => void): void;
    off(ev: "exit" | "close" | "error", cb: (arg: unknown) => void): void;
    kill(signal?: "SIGTERM" | "SIGKILL"): boolean | void;
}
export interface SpawnOptions {
    env: NodeJS.ProcessEnv;
}
export type SpawnLike = (cmd: string, args: string[], opts: SpawnOptions) => ChildHandle;

function adaptNodeDataStream(stream: Readable | null): ChildDataStream | null {
    if (!stream) return null;
    return {
        on(_event, callback) {
            stream.on("data", callback);
        },
        off(_event, callback) {
            stream.off("data", callback);
        }
    };
}

function spawnNodeChild(cmd: string, args: string[], opts: SpawnOptions): ChildHandle {
    const child = nodeSpawn(cmd, args, opts);
    return {
        stdout: adaptNodeDataStream(child.stdout),
        stderr: adaptNodeDataStream(child.stderr),
        on(event, callback) {
            if (event === "exit") child.on("exit", callback);
            else if (event === "close") child.on("close", callback);
            else child.on("error", callback);
        },
        off(event, callback) {
            if (event === "exit") child.off("exit", callback);
            else if (event === "close") child.off("close", callback);
            else child.off("error", callback);
        },
        kill(signal) {
            return child.kill(signal);
        }
    };
}

function isExecutableFile(filePath: string): boolean {
    try {
        if (!fs.statSync(filePath).isFile()) return false;
        fs.accessSync(filePath, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function resolveExecutableFile(
    command: string,
    environment: ChildProcessEnvSource | undefined
): string | null {
    if (!command) return null;
    if (path.isAbsolute(command)) return isExecutableFile(command) ? command : null;
    // Relative paths containing a separator are ambiguous and can change with cwd. A bare
    // command is allowed only when it resolves through an absolute PATH entry; returning the
    // exact path ensures the later spawn cannot select different bytes from another PATH entry.
    if (command.includes(path.sep)) return null;
    const searchPath = (environment ?? process.env).PATH;
    if (!searchPath) return null;
    for (const directory of searchPath.split(path.delimiter)) {
        if (!path.isAbsolute(directory)) continue;
        const candidate = path.join(directory, command);
        if (isExecutableFile(candidate)) return candidate;
    }
    return null;
}

export interface ZrokTunnelDeps {
    /** Path to the zrok binary (bundled in the app, passed by the shell). */
    binPath: string;
    /** Live settings accessor (read from config each start). */
    settings: () => ZrokSettings;
    /** Persist the acquired public URL as the server address. Abort cooperatively on exit/stop. */
    onUrl: (url: string, context: { signal: AbortSignal }) => void | Promise<void>;
    logger: Logger;
    /** Injectable for tests; defaults to child_process.spawn. */
    spawn?: SpawnLike;
    /** Injectable environment source for containment tests; defaults to `process.env`. */
    environment?: ChildProcessEnvSource;
    /** Restart backoff (ms) for attempt N; injectable for tests. Default: capped exponential. */
    restartDelayMs?: (attempt: number) => number;
    /** Maximum wait for the first public URL. Startup itself remains non-fatal and returns after spawn. */
    readinessTimeoutMs?: number;
    /** Time allowed for SIGTERM to produce an exit before escalating to SIGKILL. */
    stopGraceMs?: number;
    /** Final wait for an exit after SIGKILL. Shutdown returns when this finite deadline expires. */
    stopKillTimeoutMs?: number;
    /** Finite shutdown budget for already-started URL persistence work. */
    urlCallbackDrainMs?: number;
}

export type ZrokReadinessStatus =
    | "idle"
    | "disabled"
    | "unavailable"
    | "pending"
    | "ready"
    | "timed_out"
    | "exited"
    | "error"
    | "stopped";

export interface ZrokReadinessResult {
    status: Exclude<ZrokReadinessStatus, "pending">;
}

// Bundled zrok v2.0.4 emits these reviewed headless-mode signals. Arbitrary HTTPS
// text (for example a request path or error document) is not a readiness signal.
const PUBLIC_ENDPOINT_HEADER = "access your zrok share at the following endpoints:";
const ENDPOINT_URL = /https:\/\/[^\s'"<>]+/;
const MAX_OUTPUT_LINE_CHARS = 8 * 1024;
const MAX_LOGGED_RESTART_DELAY_MS = 30_000;
const DEFAULT_READINESS_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_STOP_KILL_TIMEOUT_MS = 2_000;
const DEFAULT_URL_CALLBACK_DRAIN_MS = 2_000;
const MAX_PROCESS_DEADLINE_MS = 60_000;

interface ActiveRun {
    readonly generation: number;
    readonly child: ChildHandle;
    intentionalStop: boolean;
    terminalSettled: boolean;
    stopSettled: boolean;
    stopPromise: Promise<void> | null;
    readonly exit: Promise<void>;
    resolveExit(): void;
    readonly readiness: Promise<ZrokReadinessResult>;
    resolveReadiness(result: ZrokReadinessResult): void;
    readinessSettled: boolean;
    readinessTimer: ReturnType<typeof setTimeout> | null;
    readonly onStdoutData: (chunk: unknown) => void;
    readonly onStderrData: (chunk: unknown) => void;
    readonly onError: (error: unknown) => void;
    readonly onExit: (code: unknown) => void;
    readonly onClose: (code: unknown) => void;
    readonly attached: { exit: boolean; close: boolean; error: boolean; stdout: boolean; stderr: boolean };
    readonly urlControllers: Set<AbortController>;
    readonly outputBuffer: { stdout: string; stderr: string };
    readonly discardingLine: { stdout: boolean; stderr: boolean };
    readonly awaitingEndpoint: { stdout: boolean; stderr: boolean };
    endpointAccepted: boolean;
}

function finiteDeadline(value: number | undefined, fallback: number): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 0) return fallback;
    return Math.min(value, MAX_PROCESS_DEADLINE_MS);
}

function finiteRestartDelay(value: unknown, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
    return Math.min(value, MAX_PROCESS_DEADLINE_MS);
}

function reviewedHttpsEndpoint(line: string): string | null {
    const match = line.match(ENDPOINT_URL);
    if (!match) return null;
    try {
        const parsed = new URL(match[0]);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) return null;
        return match[0];
    } catch {
        return null;
    }
}

function formatRestartDelay(delay: unknown): string {
    return typeof delay === "number" &&
        Number.isSafeInteger(delay) &&
        delay >= 0 &&
        delay <= MAX_LOGGED_RESTART_DELAY_MS
        ? String(delay)
        : "omitted";
}

function formatExitMetadata(code: unknown): string {
    const exitCode =
        typeof code === "number" && Number.isSafeInteger(code) && code >= 0 && code <= 255 ? code : undefined;
    return formatSafeErrorMetadata({ exitCode });
}

class ZrokShutdownIncompleteError extends Error {
    constructor() {
        super("zrok tunnel shutdown is incomplete");
        this.name = "ZrokShutdownIncompleteError";
    }
}

/**
 * Runs the zrok tunnel for real (audit: zrok was advertised "Recommended" in the UI but
 * the daemon only stored the token and never created a tunnel). On start it spawns `zrok
 * share` against the local API, scrapes the public https URL from zrok's output, and persists
 * it as the server address. The child is the tunnel — it is killed on stop.
 *
 * Automatic enrollment is deliberately disabled. Bundled zrok v2.0.4 still accepts its enable
 * token only as the positional `zrok2 enable <token>` argument, which exposes the credential in
 * the process table. It also uses a separate `~/.zrok2` profile instead of reusing `~/.zrok`.
 * The user must therefore enroll v2 locally before starting this service; an unenrolled share
 * fails closed without Gator putting the configured legacy token in argv or env.
 */
export class ZrokTunnel {
    static readonly #MAX_RESTARTS = 6;
    readonly #deps: ZrokTunnelDeps;
    readonly #spawn: SpawnLike;
    #run: ActiveRun | null = null;
    #url: string | null = null;
    #generation = 0;
    #intentGeneration = 0;
    #readinessStatus: ZrokReadinessStatus = "idle";
    #readinessPromise: Promise<ZrokReadinessResult> = Promise.resolve({ status: "idle" });
    #urlCallbackQueue: Promise<void> = Promise.resolve();
    #pendingUrlCallbacks = 0;
    #stopPromise: Promise<void> | null = null;
    #stopOwner: ActiveRun | null = null;
    // Auto-restart bookkeeping: a share can drop (network blip / frontend restart); we relaunch
    // with capped exponential backoff, but NOT after an intentional stop().
    #stopped = false;
    #restarts = 0;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(deps: ZrokTunnelDeps) {
        this.#deps = deps;
        this.#spawn = deps.spawn ?? spawnNodeChild;
    }

    isRunning(): boolean {
        return this.#run != null;
    }

    currentUrl(): string | null {
        return this.#url;
    }

    /** Current non-secret readiness state for status surfaces and health checks. */
    readinessStatus(): ZrokReadinessStatus {
        return this.#readinessStatus;
    }

    /** Classify one non-secret snapshot of configured intent and owned tunnel state. */
    health(): HealthStatus {
        const enabled = this.#deps.settings().enabled;
        const requirement = enabled ? "required" : "optional";
        const run = this.#run;
        const readiness = this.#readinessStatus;
        const restartPending = this.#restartTimer !== null;
        const stopPending = this.#stopPromise !== null;
        const urlCallbackPending = this.#pendingUrlCallbacks > 0;
        const stopping = stopPending || run?.intentionalStop === true;

        if (!enabled) {
            if (!run && !restartPending && !stopPending && !urlCallbackPending) {
                return {
                    ok: true,
                    detail: "zrok tunnel disabled",
                    classification: { state: "healthy", requirement }
                };
            }
            if (stopping && readiness === "error") {
                return {
                    ok: false,
                    detail: "zrok tunnel shutdown failed",
                    classification: { state: "unhealthy", requirement }
                };
            }
            return {
                ok: false,
                detail: "zrok tunnel disabled but cleanup is incomplete",
                classification: { state: "degraded", requirement }
            };
        }

        if (stopping) {
            return readiness === "error"
                ? {
                      ok: false,
                      detail: "zrok tunnel shutdown failed",
                      classification: { state: "unhealthy", requirement }
                  }
                : {
                      ok: false,
                      detail: "zrok tunnel shutdown is incomplete",
                      classification: { state: "degraded", requirement }
                  };
        }
        if (!run) {
            if (restartPending) {
                return {
                    ok: false,
                    detail: "zrok tunnel restart is pending",
                    classification: { state: "degraded", requirement }
                };
            }
            return readiness === "unavailable"
                ? {
                      ok: false,
                      detail: "zrok tunnel is unavailable",
                      classification: { state: "unhealthy", requirement }
                  }
                : {
                      ok: false,
                      detail: "zrok tunnel is not running",
                      classification: { state: "unhealthy", requirement }
                  };
        }

        if (readiness === "ready") {
            return {
                ok: true,
                detail: "zrok tunnel is ready",
                classification: { state: "healthy", requirement }
            };
        }
        if (readiness === "pending") {
            return {
                ok: false,
                detail: "zrok tunnel startup is pending",
                classification: { state: "degraded", requirement }
            };
        }
        if (readiness === "timed_out") {
            return {
                ok: false,
                detail: "zrok tunnel readiness timed out",
                classification: { state: "unhealthy", requirement }
            };
        }
        if (readiness === "error") {
            return {
                ok: false,
                detail: "zrok tunnel failed",
                classification: { state: "unhealthy", requirement }
            };
        }
        return {
            ok: false,
            detail: "zrok tunnel state is inconsistent",
            classification: { state: "unhealthy", requirement }
        };
    }

    /**
     * Observe the first-URL outcome for the current launch. This always settles within the
     * configured readiness deadline (or earlier on ready/error/exit/stop). `start()` deliberately
     * returns after spawn so an optional public tunnel cannot make the whole daemon fail startup.
     */
    waitForReadiness(): Promise<ZrokReadinessResult> {
        return this.#readinessPromise;
    }

    /** Whether the zrok binary is present (the feature is unavailable without it). */
    isAvailable(): boolean {
        return resolveExecutableFile(this.#deps.binPath, this.#deps.environment) !== null;
    }

    start(): Promise<void> {
        return this.#start(false);
    }

    async #start(isRestart: boolean): Promise<void> {
        const intentGeneration = isRestart ? this.#intentGeneration : ++this.#intentGeneration;
        // An explicit start racing an in-progress stop waits for the old generation to be fully
        // bounded and detached before creating a replacement.
        if (this.#stopPromise) await this.#stopPromise;
        if (this.#intentGeneration !== intentGeneration || (isRestart && this.#stopped)) return;

        if (this.#run) return; // already running
        const s = this.#deps.settings();
        if (!s.enabled) {
            this.#setInactiveReadiness("disabled");
            return;
        }
        if (s.reservedShareRequested) {
            this.#setInactiveReadiness("error");
            this.#deps.logger.warn("zrok tunnel start skipped; mode=reserved result=unsupported");
            return;
        }
        if (s.backendTarget === null) {
            this.#setInactiveReadiness("error");
            this.#deps.logger.warn("zrok tunnel start skipped; mode=public result=backend_unavailable");
            return;
        }
        const executable = resolveExecutableFile(this.#deps.binPath, this.#deps.environment);
        if (executable === null) {
            this.#setInactiveReadiness("unavailable");
            this.#deps.logger.warn("zrok tunnel start skipped; result=binary_missing");
            return;
        }

        if (!isRestart) this.#restarts = 0;
        this.#stopped = false;
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
        // zrok v2 defaults public shares to closed access. `--open` preserves Gator's public-tunnel
        // behavior, while `--force-local` keeps this exact child as the share owner even when a
        // separately managed zrok agent is running, so stop() can prove the public share exited.
        const args = ["share", "public", s.backendTarget, "--headless", "--open", "--force-local"];
        this.#deps.logger.info("zrok tunnel start requested; mode=public result=spawn_requested");
        let child: ChildHandle;
        try {
            child = this.#spawn(executable, args, {
                env: minimalChildProcessEnv(this.#deps.environment)
            });
        } catch (error) {
            this.#deps.logger.warn(
                `zrok tunnel start failed; mode=public result=not_running; ${formatSafeErrorMetadata(error)}`
            );
            this.#setInactiveReadiness("error");
            throw error;
        }

        const run = this.#createRun(child, ++this.#generation);
        this.#run = run;
        this.#readinessStatus = "pending";
        this.#readinessPromise = run.readiness;
        run.readinessTimer = setTimeout(() => {
            if (this.#run !== run) return;
            this.#settleReadiness(run, "timed_out");
            this.#deps.logger.warn("zrok tunnel readiness expired; result=timeout");
        }, finiteDeadline(this.#deps.readinessTimeoutMs, DEFAULT_READINESS_TIMEOUT_MS));

        try {
            this.#attachRunListeners(run);
        } catch (error) {
            this.#deps.logger.warn(
                `zrok tunnel start failed; mode=public result=listener_setup_failed; ${formatSafeErrorMetadata(error)}`
            );
            this.#settleReadiness(run, "error");
            this.#stopped = true;
            await this.#beginRunStop(run);
            throw error;
        }
    }

    #createRun(child: ChildHandle, generation: number): ActiveRun {
        let resolveExit!: () => void;
        const exit = new Promise<void>(resolve => {
            resolveExit = resolve;
        });
        let resolveReadiness!: (result: ZrokReadinessResult) => void;
        const readiness = new Promise<ZrokReadinessResult>(resolve => {
            resolveReadiness = resolve;
        });
        const run: ActiveRun = {
            generation,
            child,
            intentionalStop: false,
            terminalSettled: false,
            stopSettled: false,
            stopPromise: null,
            exit,
            resolveExit,
            readiness,
            resolveReadiness,
            readinessSettled: false,
            readinessTimer: null,
            onStdoutData: chunk => this.#handleData(run, "stdout", chunk),
            onStderrData: chunk => this.#handleData(run, "stderr", chunk),
            onError: error => this.#handleError(run, error),
            onExit: code => this.#handleTerminal(run, code),
            onClose: code => this.#handleTerminal(run, code),
            attached: { exit: false, close: false, error: false, stdout: false, stderr: false },
            urlControllers: new Set(),
            outputBuffer: { stdout: "", stderr: "" },
            discardingLine: { stdout: false, stderr: false },
            awaitingEndpoint: { stdout: false, stderr: false },
            endpointAccepted: false
        };
        return run;
    }

    #attachRunListeners(run: ActiveRun): void {
        run.child.on("exit", run.onExit);
        run.attached.exit = true;
        run.child.on("close", run.onClose);
        run.attached.close = true;
        run.child.on("error", run.onError);
        run.attached.error = true;
        if (run.child.stdout) {
            run.child.stdout.on("data", run.onStdoutData);
            run.attached.stdout = true;
        }
        if (run.child.stderr) {
            run.child.stderr.on("data", run.onStderrData);
            run.attached.stderr = true;
        }
    }

    #detachRunListeners(run: ActiveRun): void {
        const detach = (attached: boolean, fn: () => void): void => {
            if (!attached) return;
            try {
                fn();
            } catch (error) {
                this.#deps.logger.warn(
                    `zrok tunnel listener cleanup failed; result=contained; ${formatSafeErrorMetadata(error)}`
                );
            }
        };
        detach(run.attached.stdout, () => run.child.stdout?.off("data", run.onStdoutData));
        detach(run.attached.stderr, () => run.child.stderr?.off("data", run.onStderrData));
        detach(run.attached.error, () => run.child.off("error", run.onError));
        detach(run.attached.close, () => run.child.off("close", run.onClose));
        detach(run.attached.exit, () => run.child.off("exit", run.onExit));
        run.attached.stdout = false;
        run.attached.stderr = false;
        run.attached.error = false;
        run.attached.close = false;
        run.attached.exit = false;
    }

    #handleData(run: ActiveRun, stream: "stdout" | "stderr", chunk: unknown): void {
        if (this.#run !== run || this.#stopped) return;
        let output: string;
        try {
            if (typeof chunk === "string") output = chunk;
            else if (Buffer.isBuffer(chunk)) output = chunk.toString("utf8");
            else return;
        } catch (error) {
            this.#deps.logger.warn(
                `zrok tunnel output ignored; result=unreadable; ${formatSafeErrorMetadata(error)}`
            );
            return;
        }
        this.#consumeOutput(run, stream, output);
    }

    #consumeOutput(run: ActiveRun, stream: "stdout" | "stderr", output: string): void {
        if (run.discardingLine[stream]) {
            const newline = output.indexOf("\n");
            if (newline < 0) return;
            output = output.slice(newline + 1);
            run.discardingLine[stream] = false;
        }

        let buffered = run.outputBuffer[stream] + output;
        run.outputBuffer[stream] = "";
        while (true) {
            const newline = buffered.indexOf("\n");
            if (newline < 0) {
                if (buffered.length > MAX_OUTPUT_LINE_CHARS) run.discardingLine[stream] = true;
                else run.outputBuffer[stream] = buffered;
                return;
            }
            const line = buffered.slice(0, newline).replace(/\r$/, "");
            buffered = buffered.slice(newline + 1);
            if (line.length <= MAX_OUTPUT_LINE_CHARS) this.#handleOutputLine(run, stream, line);
        }
    }

    #handleOutputLine(run: ActiveRun, stream: "stdout" | "stderr", line: string): void {
        if (run.endpointAccepted || this.#run !== run || this.#stopped) return;

        const publicHeader = line.indexOf(PUBLIC_ENDPOINT_HEADER);
        if (publicHeader >= 0) {
            const endpoint = reviewedHttpsEndpoint(line.slice(publicHeader + PUBLIC_ENDPOINT_HEADER.length));
            if (endpoint) this.#acceptEndpoint(run, endpoint);
            else run.awaitingEndpoint[stream] = true;
            return;
        }

        if (!run.awaitingEndpoint[stream] || line.trim() === "") return;
        run.awaitingEndpoint[stream] = false;
        const endpoint = reviewedHttpsEndpoint(line);
        if (endpoint) this.#acceptEndpoint(run, endpoint);
    }

    #acceptEndpoint(run: ActiveRun, endpoint: string): void {
        if (run.endpointAccepted || this.#run !== run || this.#stopped) return;
        run.endpointAccepted = true;
        this.#url = endpoint;
        this.#restarts = 0; // a live URL means the tunnel is healthy — reset backoff
        this.#settleReadiness(run, "ready");
        this.#deps.logger.info("zrok tunnel ready; result=public_url_observed");
        this.#enqueueUrlCallback(run, endpoint);
    }

    #handleError(run: ActiveRun, error: unknown): void {
        // ChildProcess `error` is diagnostic metadata, not proof that the operating-system process
        // reached a terminal state. Only exit/close may release this run's ownership fence.
        if (this.#run !== run) return;
        this.#deps.logger.warn(`zrok tunnel process error; result=reported; ${formatSafeErrorMetadata(error)}`);
        this.#settleReadiness(run, "error");
    }

    #handleTerminal(run: ActiveRun, code: unknown): void {
        if (run.terminalSettled) return;
        run.terminalSettled = true;
        run.resolveExit();
        if (this.#run !== run) {
            this.#detachRunListeners(run);
            if (run.stopSettled) this.#clearStopFence(run);
            return;
        }
        const result = run.intentionalStop ? "stopped" : "restart_pending";
        this.#deps.logger.warn(`zrok tunnel process exited; result=${result}; ${formatExitMetadata(code)}`);
        this.#settleReadiness(run, run.intentionalStop ? "stopped" : "exited");
        this.#abortUrlCallbacks(run);
        this.#detachRunListeners(run);
        this.#run = null;
        this.#url = null;
        if (run.stopSettled) this.#clearStopFence(run);
        if (!run.intentionalStop && !this.#stopped) this.#scheduleRestart(run.generation);
    }

    #settleReadiness(run: ActiveRun, status: ZrokReadinessResult["status"]): void {
        if (run.readinessTimer) {
            clearTimeout(run.readinessTimer);
            run.readinessTimer = null;
        }
        if (!run.readinessSettled) {
            run.readinessSettled = true;
            run.resolveReadiness({ status });
        }
        if (this.#run === run) {
            this.#readinessStatus = status;
            // If the original deadline already settled, later state (for example a URL observed
            // after timeout) is exposed to new observers without changing their earlier result.
            this.#readinessPromise = Promise.resolve({ status });
        }
    }

    #setInactiveReadiness(status: ZrokReadinessResult["status"]): void {
        this.#readinessStatus = status;
        this.#readinessPromise = Promise.resolve({ status });
    }

    #enqueueUrlCallback(run: ActiveRun, url: string): void {
        this.#pendingUrlCallbacks += 1;
        const task = this.#urlCallbackQueue.then(async () => {
            if (this.#run !== run || this.#stopped) return;
            const controller = new AbortController();
            run.urlControllers.add(controller);
            try {
                await this.#deps.onUrl(url, { signal: controller.signal });
            } catch (error) {
                if (!controller.signal.aborted) {
                    this.#deps.logger.warn(
                        `zrok tunnel URL callback failed; result=contained; ${formatSafeErrorMetadata(error)}`
                    );
                }
            } finally {
                run.urlControllers.delete(controller);
            }
        });
        // The outer containment also covers a hostile logger implementation. A new generation
        // remains ordered behind older in-flight work without creating an unhandled rejection.
        this.#urlCallbackQueue = task
            .catch(() => undefined)
            .finally(() => {
                this.#pendingUrlCallbacks -= 1;
            });
    }

    #abortUrlCallbacks(run: ActiveRun): void {
        for (const controller of run.urlControllers) {
            try {
                controller.abort();
            } catch (error) {
                this.#deps.logger.warn(
                    `zrok tunnel URL callback cancellation failed; result=contained; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
    }

    /** Relaunch a dropped tunnel with capped exponential backoff (no-op after stop()). */
    #scheduleRestart(generation: number): void {
        if (this.#stopped || this.#restartTimer) return;
        if (this.#restarts >= ZrokTunnel.#MAX_RESTARTS) {
            this.#deps.logger.warn(
                `zrok tunnel restart stopped; attempts=${ZrokTunnel.#MAX_RESTARTS} result=failure_cap`
            );
            return;
        }
        let delay: number;
        try {
            const candidate = (this.#deps.restartDelayMs ?? (n => Math.min(30_000, 1000 * 2 ** n)))(
                this.#restarts
            );
            delay = finiteRestartDelay(candidate, Math.min(30_000, 1000 * 2 ** this.#restarts));
        } catch (error) {
            delay = Math.min(30_000, 1000 * 2 ** this.#restarts);
            this.#deps.logger.warn(
                `zrok tunnel restart delay failed; result=defaulted; ${formatSafeErrorMetadata(error)}`
            );
        }
        this.#restarts += 1;
        this.#deps.logger.info(
            `zrok tunnel restart scheduled; attempt=${this.#restarts} delay_ms=${formatRestartDelay(
                delay
            )} result=pending`
        );
        this.#restartTimer = setTimeout(() => {
            this.#restartTimer = null;
            if (this.#stopped || this.#generation !== generation || this.#run) return;
            void this.#start(true).catch(error => {
                this.#deps.logger.warn(
                    `zrok tunnel restart failed; attempt=${
                        this.#restarts
                    } result=not_running; ${formatSafeErrorMetadata(error)}`
                );
                if (!this.#stopped && this.#generation === generation && !this.#run) {
                    this.#scheduleRestart(generation);
                }
            });
        }, delay);
        this.#restartTimer.unref?.();
    }

    stop(): Promise<void> {
        this.#intentGeneration += 1;
        if (this.#stopPromise) return this.#stopPromise;
        this.#stopped = true;
        this.#generation += 1; // invalidate every queued restart from an older generation
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
        const run = this.#run;
        if (!run) {
            this.#url = null;
            this.#setInactiveReadiness("stopped");
            const stopping = this.#waitForUrlCallbacks(
                this.#urlCallbackQueue,
                finiteDeadline(this.#deps.urlCallbackDrainMs, DEFAULT_URL_CALLBACK_DRAIN_MS)
            ).finally(() => {
                if (this.#stopPromise === stopping) this.#stopPromise = null;
            });
            this.#stopPromise = stopping;
            return stopping;
        }
        return this.#beginRunStop(run);
    }

    #beginRunStop(run: ActiveRun): Promise<void> {
        if (run.stopPromise) return run.stopPromise;
        if (this.#stopPromise) return this.#stopPromise;

        run.intentionalStop = true;
        // Defer the first signal until after the shared promise/fence is installed. Test children
        // and real ChildProcess implementations may emit `exit` synchronously from kill().
        const stopping = Promise.resolve().then(() => this.#stopRun(run));
        run.stopPromise = stopping;
        this.#stopOwner = run;
        this.#stopPromise = stopping;
        void stopping.then(
            () => this.#finishRunStop(run),
            () => this.#finishRunStop(run)
        );
        return stopping;
    }

    #finishRunStop(run: ActiveRun): void {
        run.stopSettled = true;
        // A successful stop has terminal evidence and has already released #run. A failed stop
        // deliberately retains the exact rejected promise until a later exit/close releases it.
        if (this.#run !== run || run.terminalSettled) this.#clearStopFence(run);
    }

    #clearStopFence(run: ActiveRun): void {
        const stopping = run.stopPromise;
        if (!stopping) return;
        if (this.#stopOwner === run && this.#stopPromise === stopping) {
            this.#stopOwner = null;
            this.#stopPromise = null;
        }
        run.stopPromise = null;
    }

    async #stopRun(run: ActiveRun): Promise<void> {
        const urlQueueAtStop = this.#urlCallbackQueue;
        this.#abortUrlCallbacks(run);
        const callbackDrain = this.#waitForUrlCallbacks(
            urlQueueAtStop,
            finiteDeadline(this.#deps.urlCallbackDrainMs, DEFAULT_URL_CALLBACK_DRAIN_MS)
        );
        if (this.#run !== run || run.terminalSettled) {
            await callbackDrain;
            return;
        }

        this.#signal(run.child, "SIGTERM");
        let exited = await this.#waitForExit(run, finiteDeadline(this.#deps.stopGraceMs, DEFAULT_STOP_GRACE_MS));
        if (!exited) {
            this.#deps.logger.warn("zrok tunnel stop escalating; signal=SIGKILL result=grace_expired");
            this.#signal(run.child, "SIGKILL");
            exited = await this.#waitForExit(
                run,
                finiteDeadline(this.#deps.stopKillTimeoutMs, DEFAULT_STOP_KILL_TIMEOUT_MS)
            );
        }
        await callbackDrain;
        if (exited || this.#run !== run || run.terminalSettled) return;

        this.#settleReadiness(run, "error");
        this.#deps.logger.warn("zrok tunnel stop deadline expired; result=shutdown_incomplete");
        throw new ZrokShutdownIncompleteError();
    }

    #signal(child: ChildHandle, signal: "SIGTERM" | "SIGKILL"): boolean {
        try {
            return child.kill(signal) !== false;
        } catch (error) {
            this.#deps.logger.warn(
                `zrok tunnel stop signal failed; signal=${signal} result=contained; ${formatSafeErrorMetadata(error)}`
            );
            return false;
        }
    }

    async #waitForExit(run: ActiveRun, timeoutMs: number): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
            run.exit.then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        return outcome;
    }

    async #waitForUrlCallbacks(queue: Promise<void>, timeoutMs: number): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([
            queue.then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        if (!drained) {
            this.#deps.logger.warn("zrok tunnel URL callback drain expired; result=detached");
            throw new ZrokShutdownIncompleteError();
        }
    }
}
