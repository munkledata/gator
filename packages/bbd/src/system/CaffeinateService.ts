import { spawn as nodeSpawn } from "node:child_process";
import type { Logger } from "../core/logger";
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

export interface CaffeinateSettings {
    /** True when the user enabled "Keep macOS Awake" (config `autoCaffeinate`). */
    enabled: boolean;
}

/** Minimal child surface so tests can inject a fake spawn (mirrors {@link RcsSidecarService}). */
export interface CaffeinateChild {
    on(ev: "exit" | "error", cb: (arg: unknown) => void): void;
    kill(signal?: string): void;
}
export type SpawnLike = (cmd: string, args: readonly string[]) => CaffeinateChild;

export interface CaffeinateServiceDeps {
    /** Live setting accessor (re-read on every apply, like ZrokTunnel/RcsSidecarService). */
    settings: () => CaffeinateSettings;
    logger: Logger;
    /** Injectable for tests; defaults to `child_process.spawn` of {@link CAFFEINATE_BIN}. */
    spawn?: SpawnLike;
    /** Path to the caffeinate binary; injectable for tests. */
    caffeinatePath?: string;
    /** Restart backoff (ms) after an unexpected death; injectable for tests. */
    restartDelayMs?: number;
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
    #child: CaffeinateChild | null = null;
    // True between start() and stop(): refresh()/relaunch only act while the service is live, so a
    // config toggle before boot or after shutdown is a no-op.
    #live = false;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(deps: CaffeinateServiceDeps) {
        this.#deps = deps;
        this.#bin = deps.caffeinatePath ?? CAFFEINATE_BIN;
        this.#restartMs = deps.restartDelayMs ?? DEFAULT_RESTART_MS;
        this.#spawn =
            deps.spawn ??
            ((cmd, args) => nodeSpawn(cmd, args as string[], { stdio: "ignore" }) as unknown as CaffeinateChild);
    }

    start(): void {
        this.#live = true;
        this.#apply();
    }

    stop(): void {
        this.#live = false;
        this.#clearTimer();
        this.#kill();
    }

    /** Re-evaluate the setting and start/stop `caffeinate` — call when `autoCaffeinate` toggles. */
    refresh(): void {
        if (this.#live) this.#apply();
    }

    /** True while a `caffeinate` process is running (the keep-awake assertion is held). */
    isRunning(): boolean {
        return this.#child != null;
    }

    /** Start caffeinate when enabled + not already running; stop it when disabled. */
    #apply(): void {
        const enabled = this.#deps.settings().enabled;
        if (enabled && !this.#child) {
            this.#launch();
        } else if (!enabled && this.#child) {
            this.#deps.logger.info("keep-awake disabled — releasing caffeinate assertion");
            this.#clearTimer();
            this.#kill();
        }
    }

    #launch(): void {
        this.#deps.logger.info(
            `keep-awake enabled — preventing macOS sleep (${this.#bin} ${CAFFEINATE_ARGS.join(" ")})`
        );
        let child: CaffeinateChild;
        try {
            child = this.#spawn(this.#bin, CAFFEINATE_ARGS);
        } catch (e) {
            // A synchronous spawn failure (rare — ENOENT surfaces as an async 'error' event
            // instead). Log and give up until the next toggle/restart; do NOT hot-loop.
            this.#deps.logger.warn(`failed to spawn caffeinate: ${(e as Error)?.message ?? e}`);
            return;
        }
        this.#child = child;
        child.on("error", err => {
            // e.g. ENOENT (no caffeinate on this host). Drop the handle; do NOT relaunch — that
            // would hot-loop on a permanently-missing binary. The next toggle/restart retries.
            this.#child = null;
            this.#deps.logger.warn(`caffeinate process error: ${(err as Error)?.message ?? err}`);
        });
        child.on("exit", code => {
            // Intentional (we disabled or stopped) → no relaunch. Unexpected death while still
            // enabled + live → relaunch so the Mac doesn't silently start sleeping again.
            const intentional = !this.#live || !this.#deps.settings().enabled;
            this.#child = null;
            if (!intentional) {
                this.#deps.logger.warn(`caffeinate exited (code ${String(code)}); relaunching to keep macOS awake`);
                this.#scheduleRestart();
            }
        });
    }

    #scheduleRestart(): void {
        if (this.#restartTimer) return;
        this.#restartTimer = setTimeout(() => {
            this.#restartTimer = null;
            if (this.#live && this.#deps.settings().enabled && !this.#child) this.#launch();
        }, this.#restartMs);
        this.#restartTimer.unref?.();
    }

    #clearTimer(): void {
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
    }

    #kill(): void {
        if (this.#child) {
            this.#child.kill("SIGTERM");
            this.#child = null;
        }
    }

    health(): HealthStatus {
        if (!this.#deps.settings().enabled) return { ok: true, detail: "keep-awake disabled" };
        return this.#child
            ? { ok: true, detail: "keep-awake on (caffeinate running)" }
            : { ok: false, detail: "keep-awake on but caffeinate not running" };
    }
}
