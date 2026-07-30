import fs from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";

/** The default loopback port the sidecar binds when none is configured. */
const DEFAULT_PORT = 8099;
/** How often we poll the sidecar's `GET /status` to confirm liveness. */
const HEALTH_POLL_MS = 15_000;

// ---- restart policy ----
//
// A LIFETIME restart cap is what turned a crash into a four-day silent outage: the old
// `#MAX_RESTARTS = 6` with exponential backoff burned its entire budget in ~62 seconds,
// logged one `warn` into an in-memory ring buffer, and never tried again for the life of
// the process — including across a full app restart three days later, because each boot
// re-burned the same 6 attempts against the same un-bootable session.
//
// The correct shape already exists one package over, in `packages/server/src/main.ts`
// (the daemon's own crash-respawn policy): a ROLLING WINDOW, not a lifetime budget. We
// copy it, and then add the piece even that lacks — instead of giving up when the burst
// budget is exhausted, we fall back to a slow ladder that NEVER stops while RCS is
// enabled. A dead RCS bridge is silent (iMessage keeps flowing), so "give up and wait for
// a human" is the one policy guaranteed to produce a multi-day outage.
/** Fast-burst window: at most {@link MAX_RESTARTS_IN_WINDOW} restarts per this long. */
const RESTART_WINDOW_MS = 60_000;
/** Fast-burst budget inside {@link RESTART_WINDOW_MS}. */
const MAX_RESTARTS_IN_WINDOW = 5;
/** Fast-burst backoff ladder (ms), indexed by attempts already made in the window. */
const BURST_BACKOFF_MS = [500, 1000, 2000, 5000, 10_000];
/** First slow-revival delay once the burst budget is spent. */
const SLOW_RETRY_BASE_MS = 5 * 60_000;
/** Slow-revival ceiling — we keep retrying at this cadence forever. */
const SLOW_RETRY_MAX_MS = 60 * 60_000;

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
    /**
     * Called when the supervisor's OWN observation says RCS is down — never from the
     * sidecar's event stream.
     *
     * This exists because the only user-facing "RCS is down" push used to be driven by an
     * `alert` line on the sidecar's `GET /events` stream, i.e. by the very process that
     * was down. That alert is structurally incapable of firing for the worst outage. The
     * supervisor is the one component that can always observe a dead child, so it owns the
     * announcement. Implementations must be non-throwing and cheap.
     */
    onFault?: (fault: RcsSidecarFault) => void;
    /** Injectable clock for tests (ms since epoch). Defaults to Date.now. */
    now?: () => number;
    /**
     * Apply staged Google cookies to a freshly-revived child. Injectable for tests; defaults
     * to a bearer `POST /reauth-cookies`. See {@link RcsSidecarService.stageCookies}.
     */
    cookieApply?: (url: string, secret: string, cookies: string) => Promise<void>;
}

/** What the supervisor observed, handed to {@link RcsSidecarServiceDeps.onFault}. */
export interface RcsSidecarFault {
    /**
     * `burst-exhausted` — the child crash-looped past the fast-burst budget; we are now on
     * the slow revival ladder. `restarting` — a routine crash inside the burst budget.
     * `spawn-failed` — the binary could not be executed at all.
     */
    kind: "burst-exhausted" | "restarting" | "spawn-failed";
    /** Human-readable detail, safe to surface. Never carries secrets. */
    detail: string;
    /** Restarts attempted inside the current rolling window. */
    restartsInWindow: number;
    /** Milliseconds until the next attempt. */
    nextRetryMs: number;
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

    readonly #deps: RcsSidecarServiceDeps;
    readonly #spawn: SpawnLike;
    readonly #statusProbe: StatusProbe;
    readonly #now: () => number;
    readonly #port: number;
    readonly #secret: string;
    #child: ChildHandle | null = null;
    #lastStatus: RcsSidecarStatus | null = null;
    #healthTimer: ReturnType<typeof setInterval> | null = null;
    // Auto-restart bookkeeping: the child can crash (libgm panic / OOM); we relaunch with
    // a rolling-window burst then a slow ladder that never stops — but NOT after stop().
    #stopped = false;
    /** Timestamps (ms) of restarts inside the rolling window; pruned on each schedule. */
    #restartTimes: number[] = [];
    /** How many slow-ladder revivals we have scheduled since the burst was exhausted. */
    #slowAttempts = 0;
    /** Last exit reason, surfaced through {@link health} and the status ops. */
    #lastExitReason: string | null = null;
    /** True once the burst budget is spent — i.e. we are on the slow ladder. */
    #onSlowLadder = false;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * Fresh Google cookies that arrived while the child was down, waiting to be applied the
     * moment it answers `/status` again. MEMORY ONLY — these are live Google account
     * credentials and must never touch disk here (the child owns the durable session file);
     * the refresh LaunchAgent re-delivers them every 15 min anyway, so losing them on a
     * daemon restart costs at most one cycle.
     */
    #pendingCookies: string | null = null;

    constructor(deps: RcsSidecarServiceDeps) {
        this.#deps = deps;
        this.#port = deps.port ?? DEFAULT_PORT;
        // A fresh per-boot bearer the child requires on every request. Never persisted.
        this.#secret = randomBytes(24).toString("hex");
        this.#spawn =
            deps.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as unknown as ChildHandle);
        this.#statusProbe = deps.statusProbe ?? defaultStatusProbe;
        this.#now = deps.now ?? (() => Date.now());
    }

    /** Restarts recorded inside the current rolling window (diagnostics + status ops). */
    get restartsInWindow(): number {
        return this.#restartTimes.length;
    }

    /**
     * True when the fast-burst budget is spent and we are on the slow revival ladder.
     * Surfaced so the dashboard/app can say "RCS is down, retrying" instead of "starting".
     */
    get onSlowLadder(): boolean {
        return this.#onSlowLadder;
    }

    /** Why the child last exited (null if it never has). Never carries secrets. */
    get lastExitReason(): string | null {
        return this.#lastExitReason;
    }

    /** True when fresh cookies are waiting for the child to come back up. */
    get hasStagedCookies(): boolean {
        return this.#pendingCookies != null;
    }

    /**
     * Hold fresh Google cookies until the child is alive enough to accept them.
     *
     * The cookie-refresh LaunchAgent fires every 15 minutes regardless of the sidecar's
     * state, and `POST /reauth-cookies` is gated on the child being up — so during the
     * 2026-07-23 outage 388 perfectly good cookie sets were rejected with a 500 and thrown
     * away. Staging turns each of those into a repair that lands the moment the child
     * revives, instead of a discarded delivery.
     *
     * NEVER log the value.
     */
    stageCookies(cookies: string): void {
        this.#pendingCookies = cookies;
        this.#deps.logger.info("rcs sidecar is down — staged fresh cookies to apply on revival (value redacted)");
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
            const detail = `rcs sidecar unavailable: no BBD_RCS_BIN binary and no dev repo (${this.#deps.devRepoDir ?? "unset"}); cannot start`;
            this.#deps.logger.warn(detail);
            this.#lastExitReason = detail;
            this.#emitFault({ kind: "spawn-failed", detail, restartsInWindow: this.#restartTimes.length, nextRetryMs: 0 });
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
            if (!line) return;
            // Route the child's own FATAL/ERROR/WARN lines to warn so they survive a `persistLogs`
            // filter that drops info — the sidecar's fatal error from the 2026-07-23 outage was
            // logged at info and died with the process's in-memory ring buffer.
            //
            // `WRN` matters as much as the other two: zerolog emits the sidecar's auth-retry and
            // reconnect diagnostics ("hit an auth error — refreshing token and retrying once") at
            // WARN, so omitting it sent every explanation of the recurring 502s to info, where
            // persistLogs=false dropped them. `grep -c "rcs-sidecar" bbd.log` was literally 0 on
            // prod while the daemon logged hundreds of its OWN warnings about those same failures.
            if (/\bFTL\b|\bERR\b|\bWRN\b|\bfatal\b/i.test(line)) this.#deps.logger.warn(`[rcs-sidecar] ${line}`);
            else this.#deps.logger.info(`[rcs-sidecar] ${line}`);
        };
        child.stdout?.on("data", onOut);
        child.stderr?.on("data", onOut);

        // ONE settle path for both `error` and `exit`. Node emits `error` WITHOUT a following
        // `exit` when the binary cannot be executed at all (ENOENT/EACCES) — the old code only
        // logged there and left `#child` non-null forever, so `isRunning()` reported a running
        // sidecar that had never existed and no restart was ever scheduled.
        let settled = false;
        const settle = (reason: string): void => {
            if (settled) return;
            settled = true;
            this.#lastExitReason = reason;
            this.#deps.logger.warn(`rcs sidecar ${reason}`);
            if (this.#child === child) {
                this.#child = null;
                this.#lastStatus = null;
            }
            if (!this.#stopped) this.#scheduleRestart();
        };
        child.on("error", err => settle(`process error: ${(err as Error)?.message ?? String(err)}`));
        child.on("exit", code => settle(`exited (code ${String(code)})`));

        this.#startHealthPoll();
    }

    /**
     * Apply cookies staged while the child was down, once it answers `/status` again.
     * Cleared BEFORE the await so a slow apply can't be replayed by the next poll tick; on
     * failure we re-stage only if nothing newer arrived meanwhile.
     */
    #replayStagedCookies(): void {
        const cookies = this.#pendingCookies;
        if (!cookies) return;
        this.#pendingCookies = null;
        const apply = this.#deps.cookieApply ?? defaultCookieApply;
        void apply(this.baseUrl(), this.#secret, cookies)
            .then(() => this.#deps.logger.info("rcs sidecar revived — applied the staged cookies"))
            .catch(e => {
                this.#deps.logger.warn(`rcs sidecar staged-cookie apply failed: ${(e as Error)?.message ?? e}`);
                if (this.#pendingCookies == null) this.#pendingCookies = cookies;
            });
    }

    /** Announce a supervisor-observed fault. Never lets a sink throw into the lifecycle. */
    #emitFault(fault: RcsSidecarFault): void {
        try {
            this.#deps.onFault?.(fault);
        } catch (e) {
            this.#deps.logger.debug(`rcs sidecar onFault sink threw: ${(e as Error)?.message ?? e}`);
        }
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
                    // A live /status means the child is genuinely up — clear the rolling window
                    // AND the slow ladder, so the next unrelated crash gets a full fast burst.
                    if (this.#restartTimes.length || this.#slowAttempts || this.#onSlowLadder) {
                        this.#deps.logger.info("rcs sidecar answered /status — restart budget reset");
                    }
                    this.#restartTimes = [];
                    this.#slowAttempts = 0;
                    this.#onSlowLadder = false;
                    this.#replayStagedCookies();
                })
                .catch(e => this.#deps.logger.debug(`rcs sidecar /status poll failed: ${(e as Error)?.message ?? e}`));
        };
        this.#healthTimer = setInterval(tick, this.#deps.healthPollMs ?? HEALTH_POLL_MS);
        this.#healthTimer.unref?.();
    }

    /**
     * Relaunch a crashed child (no-op after stop()). Two regimes:
     *
     *  1. FAST BURST — up to {@link MAX_RESTARTS_IN_WINDOW} restarts inside a rolling
     *     {@link RESTART_WINDOW_MS}, on the {@link BURST_BACKOFF_MS} ladder. This covers the
     *     common case: a transient crash that a prompt relaunch fixes.
     *  2. SLOW LADDER — once the burst budget is spent, back off to 5min → 10 → 20 → 40 →
     *     60min and stay there. We NEVER stop. A deterministic startup failure (an expired
     *     credential, a port collision) is exactly the case the old lifetime cap abandoned
     *     forever, and it is also the case that a periodic external repair — the cookie
     *     LaunchAgent, a dashboard re-pair, the network coming back — can fix at any moment.
     *     Retrying hourly costs nothing and turns a four-day outage into a one-hour one.
     */
    #scheduleRestart(): void {
        if (this.#stopped || this.#restartTimer) return;

        const now = this.#now();
        this.#restartTimes = this.#restartTimes.filter(t => now - t < RESTART_WINDOW_MS);

        // ONCE ON THE SLOW LADDER, STAY THERE until a live /status proves the child is healthy.
        // Without the `#onSlowLadder ||` term this oscillates instead of escalating: the first
        // slow delay (5 min) outlives the 60s rolling window, so by the time that retry fires
        // every timestamp has been pruned, the burst budget looks untouched, and we drop back
        // into 500ms respawns — ~72 doomed spawns an hour, and `#slowAttempts` never advances
        // past 1, so the 10/20/40/60-minute escalation never happens.
        const burstSpent = this.#onSlowLadder || this.#restartTimes.length >= MAX_RESTARTS_IN_WINDOW;
        let delay: number;
        if (burstSpent) {
            const wasFast = !this.#onSlowLadder;
            this.#onSlowLadder = true;
            delay = Math.min(SLOW_RETRY_MAX_MS, SLOW_RETRY_BASE_MS * 2 ** this.#slowAttempts);
            this.#slowAttempts += 1;
            const detail =
                `rcs sidecar crash-looped ${this.#restartTimes.length}x in ${RESTART_WINDOW_MS / 1000}s ` +
                `(last: ${this.#lastExitReason ?? "unknown"}); backing off to slow retries — next in ${Math.round(delay / 60_000)}min`;
            this.#deps.logger.warn(detail);
            // Announce ONCE per descent into the slow ladder, not on every slow tick.
            if (wasFast) {
                this.#emitFault({
                    kind: "burst-exhausted",
                    detail,
                    restartsInWindow: this.#restartTimes.length,
                    nextRetryMs: delay
                });
            }
        } else {
            const idx = Math.min(this.#restartTimes.length, BURST_BACKOFF_MS.length - 1);
            delay = (this.#deps.restartDelayMs ?? (n => BURST_BACKOFF_MS[Math.min(n, BURST_BACKOFF_MS.length - 1)] ?? 10_000))(
                this.#restartTimes.length
            );
            this.#restartTimes.push(now);
            this.#deps.logger.info(
                `restarting rcs sidecar in ${delay}ms (attempt ${this.#restartTimes.length}/${MAX_RESTARTS_IN_WINDOW} in window, ladder idx ${idx})`
            );
        }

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
        // An intentional stop clears the crash budget: a later start() (config toggle,
        // refresh()) must get a full fast burst, not inherit a spent one.
        this.#restartTimes = [];
        this.#slowAttempts = 0;
        this.#onSlowLadder = false;
    }

    /**
     * Restart the child to pick up changed settings, or start/stop it when `rcsEnabled`
     * flips. Wired to the config-changed hook in backend.ts — without it, the operator's
     * most natural remedy ("toggle RCS off and on again") silently did nothing, because
     * `start()` had exactly one call site and it was boot.
     */
    async refresh(): Promise<void> {
        const enabled = this.#deps.settings().enabled;
        if (!enabled) {
            if (this.#child || this.#restartTimer) {
                this.#deps.logger.info("rcs disabled — stopping sidecar");
                await this.stop();
            }
            return;
        }
        this.#deps.logger.info("rcs settings changed — restarting sidecar");
        await this.stop();
        this.#stopped = false;
        await this.start();
    }

    health(): HealthStatus {
        if (!this.#deps.settings().enabled) return { ok: true, detail: "rcs disabled" };
        if (!this.#child) {
            // Distinguish "coming up" from "crash-looping" — reporting a crash-looping
            // sidecar as "starting" is what told the operator to keep waiting for four days.
            if (this.#onSlowLadder) {
                return {
                    ok: false,
                    detail: `rcs sidecar failing to start (${this.#lastExitReason ?? "unknown"}) — retrying on a slow schedule`
                };
            }
            return { ok: false, detail: `rcs sidecar not running${this.#lastExitReason ? ` (${this.#lastExitReason})` : ""}` };
        }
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

/** Default staged-cookie apply: the same loopback route the LaunchAgent's POST reaches. */
const defaultCookieApply = async (url: string, secret: string, cookies: string): Promise<void> => {
    const res = await (globalThis.fetch as typeof fetch)(`${url}/reauth-cookies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cookies })
    });
    // Never include the response body in the error: it echoes nothing secret today, but this
    // route's request body is live Google credentials and the two are easy to confuse later.
    if (!res.ok) throw new Error(`reauth-cookies returned ${res.status}`);
};

/** Default `GET /status` probe with the bearer; returns null on any non-200 / parse failure. */
const defaultStatusProbe: StatusProbe = async (url, secret) => {
    const res = await (globalThis.fetch as typeof fetch)(`${url}/status`, {
        headers: { Authorization: `Bearer ${secret}` }
    });
    if (!res.ok) return null;
    return (await res.json()) as RcsSidecarStatus;
};
