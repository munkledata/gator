import fs from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";

/** The default loopback port the sidecar binds when none is configured. */
const DEFAULT_PORT = 8099;
/** How often we poll the sidecar's `GET /status` to confirm liveness. */
const HEALTH_POLL_MS = 15_000;

export interface RcsSettings {
    /** True when the user has enabled the RCS bridge (config `rcsEnabled`). */
    enabled: boolean;
    /** libgm liveness-ping cadence in minutes (config `rcsPingMinutes`); handed to the child. */
    pingMinutes: number;
}

/** The `/status` payload the sidecar answers with (subset we care about for health). */
export interface RcsSidecarStatus {
    paired: boolean;
    connected: boolean;
    state: string;
    phoneID?: string;
    phoneResponding?: boolean;
    browserActive?: boolean;
}

/** Minimal child-process surface, so tests can inject a fake spawn (mirrors ZrokTunnel). */
export interface ChildHandle {
    stdout: { on(ev: "data", cb: (chunk: unknown) => void): void } | null;
    stderr: { on(ev: "data", cb: (chunk: unknown) => void): void } | null;
    on(ev: "exit" | "error", cb: (arg: unknown) => void): void;
    kill(signal?: string): void;
}
export interface SpawnOptions {
    env: NodeJS.ProcessEnv;
    cwd?: string;
}
export type SpawnLike = (cmd: string, args: string[], opts: SpawnOptions) => ChildHandle;

/** Injected status probe, so the health poll is unit-testable without a real socket. */
export type StatusProbe = (url: string, secret: string) => Promise<RcsSidecarStatus | null>;

export interface RcsSidecarServiceDeps {
    /**
     * Path to the sidecar binary (per-arch bundle under `appResources/macos/daemons/`, passed by
     * the shell via `BBD_RCS_BIN`). When unset AND `devRepoDir` is provided we fall back to
     * `go run .` for dev machines.
     */
    binPath?: string;
    /**
     * The `packages/rcs-sidecar/` module dir. When there is no bundled binary this enables the
     * `go run .` dev fallback so a checkout runs the sidecar without a build step.
     */
    devRepoDir?: string;
    /** Loopback port the sidecar binds (BBD_RCS_PORT). Defaults to {@link DEFAULT_PORT}. */
    port?: number;
    /** Absolute path to the AuthData session JSON (beside config.db). May be absent = unpaired. */
    sessionFile: string;
    /** libgm log level handed to the child (BBD_RCS_LOG_LEVEL). Default "info". */
    logLevel?: string;
    /** Live settings accessor (read from config each start, like ZrokTunnel). */
    settings: () => RcsSettings;
    logger: Logger;
    /** Injectable for tests; defaults to child_process.spawn. */
    spawn?: SpawnLike;
    /** Injectable for tests; defaults to a bearer `GET /status` fetch. */
    statusProbe?: StatusProbe;
    /** Health-poll interval (ms); injectable for tests. Default {@link HEALTH_POLL_MS}. */
    healthPollMs?: number;
    /** Restart backoff (ms) for attempt N; injectable for tests. Default: capped exponential. */
    restartDelayMs?: (attempt: number) => number;
}

/**
 * Supervises the `gator-rcs` sidecar (the standalone AGPL Go binary that embeds libgm and
 * bridges Google Messages RCS/SMS). Modeled directly on {@link ZrokTunnel}: it spawns the
 * child, scrubs unrelated `BBD_*` secrets from its environment (only the RCS contract is
 * passed), tails stdout/stderr into the logger, health-polls `GET /status` to confirm
 * liveness, and relaunches a crashed child with capped exponential backoff — but never after
 * an intentional `stop()`. The per-boot bearer `secret` and the chosen `port` are exposed via
 * getters so later prompts (pairing ops, the RcsListener) can reach the sidecar's HTTP API.
 *
 * Gated on config `rcsEnabled`: when disabled `start()` is a no-op and `health()` reports
 * skipped, exactly like the tunnel's "does nothing when disabled" path. The sidecar answers
 * `/status` with 200 even while unpaired/disconnected, so `connected` is informational only —
 * only a dead child triggers a restart, never a `connected:false`.
 */
export class RcsSidecarService implements Service {
    readonly name = "rcs-sidecar";

    static readonly #MAX_RESTARTS = 6;
    readonly #deps: RcsSidecarServiceDeps;
    readonly #spawn: SpawnLike;
    readonly #statusProbe: StatusProbe;
    readonly #port: number;
    readonly #secret: string;
    #child: ChildHandle | null = null;
    #lastStatus: RcsSidecarStatus | null = null;
    #healthTimer: ReturnType<typeof setInterval> | null = null;
    // Auto-restart bookkeeping: the child can crash (libgm panic / OOM); we relaunch with
    // capped exponential backoff, but NOT after an intentional stop().
    #stopped = false;
    #restarts = 0;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(deps: RcsSidecarServiceDeps) {
        this.#deps = deps;
        this.#port = deps.port ?? DEFAULT_PORT;
        // A fresh per-boot bearer the child requires on every request. Never persisted.
        this.#secret = randomBytes(24).toString("hex");
        this.#spawn =
            deps.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as unknown as ChildHandle);
        this.#statusProbe = deps.statusProbe ?? defaultStatusProbe;
    }

    /** The loopback port the sidecar binds — later prompts build `http://127.0.0.1:${port}`. */
    get port(): number {
        return this.#port;
    }

    /** The per-boot bearer secret every request to the sidecar must carry. */
    get secret(): string {
        return this.#secret;
    }

    /** Base URL for the sidecar's HTTP API (loopback only). */
    baseUrl(): string {
        return `http://127.0.0.1:${this.#port}`;
    }

    isRunning(): boolean {
        return this.#child != null;
    }

    /** The last `GET /status` we observed (null before the first successful poll). */
    lastStatus(): RcsSidecarStatus | null {
        return this.#lastStatus;
    }

    /**
     * Resolve the command + args to launch. Prefers the bundled binary; falls back to
     * `go run .` in the sidecar repo for dev machines (gated + logged). Returns null when
     * neither is available.
     */
    #resolveCommand(): { cmd: string; args: string[]; cwd?: string } | null {
        const bin = this.#deps.binPath;
        if (bin && (bin === "gator-rcs" || fs.existsSync(bin))) {
            return { cmd: bin, args: [] };
        }
        if (this.#deps.devRepoDir && fs.existsSync(this.#deps.devRepoDir)) {
            this.#deps.logger.warn(
                `rcs sidecar binary not bundled (BBD_RCS_BIN unset); DEV FALLBACK: running "go run ." in ${this.#deps.devRepoDir}`
            );
            return { cmd: "go", args: ["run", "."], cwd: this.#deps.devRepoDir };
        }
        return null;
    }

    /**
     * Build the child environment: scrub every `BBD_*` var (server password, private-API
     * secret, etc.) the way HelperInjector does, then inject ONLY the sidecar's contract.
     */
    #childEnv(): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("BBD_")) env[k] = v;
        env.BBD_RCS_PORT = String(this.#port);
        env.BBD_RCS_SECRET = this.#secret;
        env.BBD_RCS_SESSION_FILE = this.#deps.sessionFile;
        env.BBD_RCS_LOG_LEVEL = this.#deps.logLevel ?? "info";
        // Liveness-ping cadence (libgm NotifyDittoActivity). Advisory for the child.
        env.BBD_RCS_PING_MINUTES = String(this.#deps.settings().pingMinutes);
        return env;
    }

    async start(): Promise<void> {
        if (!this.#deps.settings().enabled) return;
        if (this.#child) return; // already running

        const command = this.#resolveCommand();
        if (!command) {
            this.#deps.logger.warn(
                `rcs sidecar unavailable: no BBD_RCS_BIN binary and no dev repo (${this.#deps.devRepoDir ?? "unset"}); cannot start`
            );
            return;
        }

        this.#stopped = false;
        this.#deps.logger.info(
            `starting rcs sidecar: ${command.cmd} ${command.args.join(" ")} (port ${this.#port}, session ${this.#deps.sessionFile})`
        );
        const child = this.#spawn(command.cmd, command.args, { env: this.#childEnv(), cwd: command.cwd });
        this.#child = child;

        const onOut = (chunk: unknown): void => {
            const line = String(chunk).trimEnd();
            if (line) this.#deps.logger.info(`[rcs-sidecar] ${line}`);
        };
        child.stdout?.on("data", onOut);
        child.stderr?.on("data", onOut);
        child.on("error", err =>
            this.#deps.logger.warn(`rcs sidecar process error: ${(err as Error)?.message ?? err}`)
        );
        child.on("exit", code => {
            this.#deps.logger.warn(`rcs sidecar exited (code ${String(code)})`);
            this.#child = null;
            this.#lastStatus = null;
            if (!this.#stopped) this.#scheduleRestart();
        });

        this.#startHealthPoll();
    }

    /**
     * Poll `GET /status` on an interval to confirm the child is answering. A 200 (paired or not)
     * means alive → reset the restart backoff. `connected:false` is NOT a fault (expired cookies
     * still answer 200). A failed probe is logged but does NOT restart — only a dead child does.
     */
    #startHealthPoll(): void {
        if (this.#healthTimer) return;
        const tick = (): void => {
            if (!this.#child) return;
            void this.#statusProbe(this.baseUrl(), this.#secret)
                .then(status => {
                    if (!status) return;
                    this.#lastStatus = status;
                    this.#restarts = 0; // a live /status means the child is healthy — reset backoff
                })
                .catch(e => this.#deps.logger.debug(`rcs sidecar /status poll failed: ${(e as Error)?.message ?? e}`));
        };
        this.#healthTimer = setInterval(tick, this.#deps.healthPollMs ?? HEALTH_POLL_MS);
        this.#healthTimer.unref?.();
    }

    /** Relaunch a crashed child with capped exponential backoff (no-op after stop()). */
    #scheduleRestart(): void {
        if (this.#stopped || this.#restartTimer) return;
        if (this.#restarts >= RcsSidecarService.#MAX_RESTARTS) {
            this.#deps.logger.warn(`rcs sidecar gave up after ${this.#restarts} restart attempts`);
            return;
        }
        const delay = (this.#deps.restartDelayMs ?? (n => Math.min(30_000, 1000 * 2 ** n)))(this.#restarts);
        this.#restarts += 1;
        this.#deps.logger.info(`restarting rcs sidecar in ${delay}ms (attempt ${this.#restarts})`);
        this.#restartTimer = setTimeout(() => {
            this.#restartTimer = null;
            if (this.#stopped) return;
            void this.start().catch(e =>
                this.#deps.logger.warn(`rcs sidecar restart failed: ${(e as Error)?.message ?? e}`)
            );
        }, delay);
        this.#restartTimer.unref?.();
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
        if (this.#healthTimer) {
            clearInterval(this.#healthTimer);
            this.#healthTimer = null;
        }
        this.#child?.kill("SIGTERM");
        this.#child = null;
        this.#lastStatus = null;
    }

    health(): HealthStatus {
        if (!this.#deps.settings().enabled) return { ok: true, detail: "rcs disabled" };
        if (!this.#child) return { ok: false, detail: "rcs sidecar not running" };
        const s = this.#lastStatus;
        if (!s) return { ok: true, detail: "rcs sidecar starting (no /status yet)" };
        // A sticky logged-out bridge (Google Messages cookies expired → bridge set state="failed")
        // keeps the child alive and answering 200, but every send/receive silently fails until
        // someone re-authenticates. Surface it as a real FAULT so the dashboard/health check flags
        // it (instead of reporting "healthy" while RCS is dead) — it auto-recovers to "paired" once
        // the cookies are refreshed (reconnectForAuth / ReauthCookies reset the state). `connected:
        // false` is still NOT a fault: an expired TOKEN answers 200 and self-heals via withReauthRetry.
        if (s.state === "failed") {
            return { ok: false, detail: "rcs bridge logged out (state=failed) — re-authenticate/re-pair Google Messages on the dashboard" };
        }
        return {
            ok: true,
            detail: `paired=${s.paired} connected=${s.connected} state=${s.state}`
        };
    }
}

/** Default `GET /status` probe with the bearer; returns null on any non-200 / parse failure. */
const defaultStatusProbe: StatusProbe = async (url, secret) => {
    const res = await (globalThis.fetch as typeof fetch)(`${url}/status`, {
        headers: { Authorization: `Bearer ${secret}` }
    });
    if (!res.ok) return null;
    return (await res.json()) as RcsSidecarStatus;
};
